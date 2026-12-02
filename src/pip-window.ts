import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/**
 * Pack a JPEG frame + JSON metadata into a compact WebSocket Binary frame:
 * [4-byte UInt32BE metaByteLen][UTF-8 JSON meta][raw JPEG bytes]
 * Eliminates 33% Base64 wire inflation and frontend string-decoding GC churn.
 */
export function encodeBinaryPipFrame(
  meta: { tabId?: string; width: number; height: number; fps: number; timestamp: number },
  base64Jpeg: string
): Buffer {
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8')
  const jpegBuf = Buffer.from(base64Jpeg, 'base64')
  const out = Buffer.allocUnsafe(4 + metaBuf.length + jpegBuf.length)
  out.writeUInt32BE(metaBuf.length, 0)
  metaBuf.copy(out, 4)
  jpegBuf.copy(out, 4 + metaBuf.length)
  return out
}

function isOwnedPipProcess(pid: number): boolean {
  if (process.platform !== 'darwin') return false
  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'comm='], {
      encoding: 'utf8',
      timeout: 800
    }).trim()
    return out.includes('chrome-stage-pip')
  } catch {
    return false
  }
}

export class MacOsPipManager {
  private child: ChildProcess | null = null
  private openingPromise: Promise<boolean> | null = null
  private openEpoch = 0
  private readonly pidFile = path.join(os.homedir(), '.orca-chrome-stage-pip', 'pip.pid')
  private onStateChange: (open: boolean) => void
  private onLog: (msg: string) => void

  constructor(options: { onStateChange: (open: boolean) => void; onLog: (msg: string) => void }) {
    this.onStateChange = options.onStateChange
    this.onLog = options.onLog
  }

  get isOpen(): boolean {
    return this.child !== null && !this.child.killed && this.child.exitCode === null
  }

  get isOpeningOrOpen(): boolean {
    return this.isOpen || this.openingPromise !== null
  }

  get supported(): boolean {
    return process.platform === 'darwin'
  }

  cleanupStalePid(): void {
    try {
      if (!fs.existsSync(this.pidFile)) return
      const raw = fs.readFileSync(this.pidFile, 'utf8').trim()
      const pid = Number(raw)
      if (Number.isInteger(pid) && pid > 1 && pid !== this.child?.pid && isOwnedPipProcess(pid)) {
        try {
          process.kill(pid, 'SIGTERM')
        } catch {
          // already exited
        }
      }
      fs.rmSync(this.pidFile, { force: true })
    } catch {
      // ignore
    }
  }

  private writePid(pid: number | undefined): void {
    if (!pid) return
    try {
      fs.mkdirSync(path.dirname(this.pidFile), { recursive: true })
      fs.writeFileSync(this.pidFile, String(pid), 'utf8')
    } catch {
      // ignore
    }
  }

  private clearPid(expectedPid?: number): void {
    try {
      if (!fs.existsSync(this.pidFile)) return
      if (expectedPid) {
        const cur = Number(fs.readFileSync(this.pidFile, 'utf8').trim())
        if (cur !== expectedPid) return
      }
      fs.rmSync(this.pidFile, { force: true })
    } catch {
      // ignore
    }
  }

  private resolveSwiftSource(): string {
    const dir = path.dirname(fileURLToPath(import.meta.url))
    return path.resolve(dir, '../native/macos-pip/main.swift')
  }

  async ensureBinary(): Promise<string> {
    if (process.platform !== 'darwin') {
      throw new Error('原生桌面悬浮画中画小窗目前仅支持 macOS')
    }
    const srcPath = this.resolveSwiftSource()
    if (!fs.existsSync(srcPath)) {
      throw new Error(`未找到悬浮窗源码：${srcPath}`)
    }
    const src = fs.readFileSync(srcPath, 'utf8')
    const hash = crypto.createHash('sha256').update(src).digest('hex').slice(0, 12)
    const cacheDir = path.join(os.homedir(), '.orca-chrome-stage-pip')
    fs.mkdirSync(cacheDir, { recursive: true })
    const binPath = path.join(cacheDir, `chrome-stage-pip-${hash}`)
    if (fs.existsSync(binPath)) return binPath

    this.onLog('首次编译 macOS 原生悬浮 PiP 小窗（约 2 秒，后续秒开）…')
    await execFileAsync('swiftc', ['-O', srcPath, '-o', binPath], { timeout: 45_000 })
    return binPath
  }

  async open(pipUrl: string): Promise<boolean> {
    if (this.isOpen) return true
    if (this.openingPromise) return await this.openingPromise
    const epoch = ++this.openEpoch
    const task = (async (): Promise<boolean> => {
      const binPath = await this.ensureBinary()
      // If close() was called while ensureBinary() was in flight, abort immediately.
      if (epoch !== this.openEpoch) return false
      this.cleanupStalePid()
      const proc = spawn(binPath, [pipUrl], {
        stdio: 'ignore'
      })
      this.child = proc
      this.writePid(proc.pid)
      proc.on('exit', () => {
        this.clearPid(proc.pid)
        if (this.child === proc) {
          this.child = null
          this.onStateChange(false)
        }
      })
      proc.on('error', (err) => {
        this.clearPid(proc.pid)
        this.onLog(`PiP window error: ${err.message}`)
        if (this.child === proc) {
          this.child = null
          this.onStateChange(false)
        }
      })
      this.onStateChange(true)
      return true
    })()
    this.openingPromise = task
    try {
      return await task
    } finally {
      if (this.openingPromise === task) {
        this.openingPromise = null
      }
    }
  }

  close(): void {
    // Always bump epoch so any in-flight open() aborts instead of spawning an orphan window.
    this.openEpoch += 1
    const hadChild = Boolean(this.child)
    if (this.child) {
      const proc = this.child
      this.child = null
      try {
        proc.kill('SIGTERM')
      } catch {
        // ignore
      }
      this.clearPid(proc.pid)
    }
    this.cleanupStalePid()
    if (hadChild) {
      this.onStateChange(false)
    }
  }
}

export function renderPipHtml(mcpPort: number, token = ''): string {
  const wsUrl = token
    ? `ws://127.0.0.1:${mcpPort}/pip?token=${encodeURIComponent(token)}`
    : `ws://127.0.0.1:${mcpPort}/pip`
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width,initial-scale=1.0" />
<title>Chrome Live Stage · PiP</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%; height: 100%; overflow: hidden;
    background: #0d1016; color: #f3f4f6;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif;
    user-select: none;
  }
  button:focus-visible { outline: 2px solid #60a5fa; outline-offset: 1px; }
  .pip-shell {
    position: relative; width: 100vw; height: 100vh;
    display: flex; flex-direction: column;
    padding: 3px; border-radius: 14px; overflow: hidden;
    background: #171c26;
    transition: background 0.25s ease;
  }
  .pip-shell.ai-busy {
    background: linear-gradient(125deg, #3b82f6, #8b5cf6, #06b6d4, #3b82f6);
    background-size: 300% 300%;
    animation: glow 2.2s ease infinite;
  }
  .pip-shell.paused {
    background: linear-gradient(125deg, #f59e0b, #fbbf24, #d97706);
  }
  .pip-inner {
    position: relative; flex: 1; min-height: 0;
    border-radius: 11px; overflow: hidden;
    background: #0b0e14;
    display: flex; flex-direction: column;
  }

  /* Native Draggable Codex Top Strip */
  .top-bar {
    height: 28px; flex-shrink: 0;
    display: flex; align-items: center; gap: 5px;
    padding: 0 7px;
    background: rgba(15, 20, 30, 0.96);
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    cursor: grab;
  }
  .top-bar:active { cursor: grabbing; }
  .grip {
    font-size: 11px; color: rgba(148, 163, 184, 0.65);
    letter-spacing: -1px; flex-shrink: 0;
  }
  .hdr-dot {
    width: 7px; height: 7px; border-radius: 50%; background: #10b981; flex-shrink: 0;
  }
  .hdr-dot.busy { background: #3b82f6; animation: pulse 1s infinite; }
  .hdr-dot.paused { background: #f59e0b; }
  .profile-badge {
    display: none; align-items: center; gap: 3px;
    max-width: 84px; padding: 1px 6px; border-radius: 999px;
    background: rgba(59, 130, 246, 0.18); border: 1px solid rgba(96, 165, 250, 0.35);
    color: #bfdbfe; font-size: 9.5px; font-weight: 600;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex-shrink: 0;
  }
  .profile-badge.show { display: inline-flex; }
  .profile-badge.warn {
    background: rgba(245, 158, 11, 0.2); border-color: rgba(245, 158, 11, 0.5); color: #fde68a;
  }
  .tab-chip {
    flex: 1; min-width: 0;
    font-size: 11px; font-weight: 600; color: #e2e8f0;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .hbtn {
    border: 1px solid rgba(255,255,255,0.12);
    background: rgba(255,255,255,0.06);
    color: #e2e8f0; border-radius: 6px;
    height: 20px; padding: 0 6px;
    font-size: 10px; font-weight: 600;
    cursor: pointer; flex-shrink: 0;
    display: inline-flex; align-items: center; gap: 3px;
    transition: background 0.14s ease, border-color 0.14s ease;
  }
  .hbtn:hover:not(:disabled) { background: rgba(59, 130, 246, 0.35); border-color: rgba(96, 165, 250, 0.6); color: #fff; }
  .hbtn:disabled { opacity: 0.38; cursor: not-allowed; }
  .hbtn.active { background: #2563eb; border-color: #3b82f6; color: #fff; }
  .hbtn.close-btn:hover { background: rgba(239, 68, 68, 0.45); border-color: rgba(248, 113, 113, 0.7); }

  /* Main Live Stage: mathematically aspect-fitted, zero vertical clipping */
  .stage-area {
    position: relative; flex: 1; min-height: 0;
    display: flex; align-items: center; justify-content: center;
    background: #0b0e14; overflow: hidden;
    padding: 6px 6px 40px 6px;
  }
  .stage {
    position: relative;
    display: flex; align-items: center; justify-content: center;
    border-radius: 7px; overflow: hidden;
    cursor: grab;
    max-width: 100%; max-height: 100%;
    box-shadow: 0 4px 18px rgba(0, 0, 0, 0.45);
  }
  .stage.is-empty { box-shadow: none; width: 100% !important; height: 100% !important; }
  .pip-shell.paused .stage { cursor: default; }
  #frameImg, #frameCanvas {
    display: block; width: 100%; height: 100%;
    object-fit: contain; pointer-events: none;
    border-radius: 7px;
  }
  .empty {
    font-size: 11.5px; color: #94a3b8; text-align: center; padding: 14px; line-height: 1.55;
    white-space: pre-line;
  }

  /* Codex Multi-Tab Wall (Overlay when ⊞ toggled) */
  .wall-area {
    display: none; flex: 1; min-height: 0; overflow-y: auto;
    padding: 8px; gap: 8px;
    grid-template-columns: repeat(auto-fill, minmax(128px, 1fr));
    align-content: start;
    background: #0b0e14;
  }
  .wall-area.show { display: grid; }
  .stage-area.hidden { display: none; }

  /* Codex Mini-Tab Strip (shown ONLY when >=2 AI-operated tabs exist) */
  .tab-rail {
    display: none; flex-shrink: 0;
    gap: 6px; padding: 4px 7px 5px;
    background: rgba(15, 20, 30, 0.94);
    border-top: 1px solid rgba(255,255,255,0.08);
    overflow-x: auto; align-items: center;
  }
  .tab-rail.show { display: flex; }
  .tab-rail::-webkit-scrollbar { height: 3px; }
  .tab-rail::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.18); border-radius: 99px; }

  .mini-card {
    position: relative; flex-shrink: 0;
    width: 104px; border-radius: 8px; padding: 1.5px;
    background: rgba(255,255,255,0.12);
    cursor: pointer; transition: transform 0.14s ease, box-shadow 0.14s ease;
  }
  .wall-area .mini-card { width: 100%; }
  .mini-card:hover { transform: translateY(-1px); background: rgba(96,165,250,0.55); }
  .mini-card.active {
    background: linear-gradient(125deg, #3b82f6, #8b5cf6, #06b6d4);
    box-shadow: 0 3px 12px rgba(59, 130, 246, 0.35);
  }
  .mini-card-in {
    border-radius: 6.5px; overflow: hidden;
    background: #111622; display: flex; flex-direction: column;
  }
  .mini-thumb {
    position: relative; width: 100%; aspect-ratio: 16/10;
    background: #0b0e14; overflow: hidden;
    display: flex; align-items: center; justify-content: center;
    font-size: 9.5px; color: #64748b;
  }
  .mini-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .mini-acts {
    position: absolute; top: 3px; right: 3px; display: flex; gap: 3px;
    opacity: 0; transition: opacity 0.12s ease;
  }
  .mini-card:hover .mini-acts { opacity: 1; }
  .mini-jump {
    border: none; border-radius: 4px; padding: 1px 4px;
    background: rgba(15, 23, 42, 0.85); color: #f8fafc;
    font-size: 9px; font-weight: 700; cursor: pointer;
  }
  .mini-jump:hover { background: #2563eb; }
  .mini-close:hover { background: rgba(239, 68, 68, 0.85); }
  .mini-meta {
    display: flex; align-items: center; gap: 4px;
    padding: 3px 5px; font-size: 9.5px; font-weight: 600; color: #cbd5e1;
  }
  .mini-dot { width: 5px; height: 5px; border-radius: 50%; background: #475569; flex-shrink: 0; }
  .mini-card.active .mini-dot { background: #38bdf8; }
  .mini-card.ai-active .mini-dot { background: #60a5fa; animation: pulse 1s infinite; box-shadow: 0 0 6px rgba(96, 165, 250, 0.9); }
  .mini-card.ai-active { box-shadow: 0 0 0 1px rgba(96, 165, 250, 0.45); }
  .mini-title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .mini-task-tag {
    position: absolute; bottom: 3px; left: 3px; max-width: calc(100% - 6px);
    padding: 1px 5px; border-radius: 999px;
    background: rgba(15, 23, 42, 0.84); border: 1px solid rgba(255,255,255,0.16);
    color: #f8fafc; font-size: 8.5px; font-weight: 600;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    pointer-events: none;
  }

  /* Compact single-row tab pill rail on short PiP heights (<300px) so viewport always gets >=75% height */
  @media (max-height: 300px) {
    .stage-area { padding: 4px 4px 34px 4px; }
    .tab-rail { padding: 3px 6px; }
    .tab-rail .mini-card { width: auto; max-width: 118px; border-radius: 999px; }
    .tab-rail .mini-card-in { border-radius: 999px; }
    .tab-rail .mini-thumb { display: none; }
    .tab-rail .mini-meta { padding: 2px 7px; font-size: 9.5px; }
    .pill { bottom: 5px; padding: 3px 6px 3px 8px; }
  }
  @media (max-width: 340px) {
    .hbtn .lbl-full { display: none; }
  }

  .ai-box {
    position: absolute; pointer-events: none;
    border: 2px solid #3b82f6; background: rgba(59,130,246,0.18);
    border-radius: 4px; opacity: 0; transition: opacity 0.2s; z-index: 18;
  }
  .ai-box.show { opacity: 1; }
  .ai-dot {
    position: absolute; pointer-events: none; transform: translate(-5px,-5px);
    opacity: 0; transition: left 0.2s ease, top 0.2s ease, opacity 0.2s; z-index: 20;
  }
  .ai-dot.show { opacity: 1; }
  .ai-dot-c {
    width: 11px; height: 11px; border-radius: 50%;
    background: #3b82f6; border: 2px solid #fff;
    box-shadow: 0 2px 10px rgba(59,130,246,0.9);
  }
  .ai-dot-lbl {
    position: absolute; left: 14px; top: -4px; white-space: nowrap;
    padding: 2px 7px; border-radius: 999px;
    background: rgba(15,23,42,0.92); color: #f8fafc;
    border: 1px solid rgba(96,165,250,0.7); font-size: 10px; font-weight: 600;
  }
  .pill {
    position: absolute; bottom: 7px; left: 50%; transform: translateX(-50%);
    z-index: 25; display: flex; align-items: center; gap: 5px;
    max-width: calc(100% - 14px);
    padding: 4px 7px 4px 9px; border-radius: 999px;
    background: rgba(15, 23, 42, 0.9);
    border: 1px solid rgba(255, 255, 255, 0.14);
    backdrop-filter: blur(12px);
    box-shadow: 0 6px 20px rgba(0, 0, 0, 0.45);
    font-size: 10.5px; cursor: grab;
  }
  .pill.hidden { display: none; }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: #10b981; flex-shrink: 0; }
  .dot.paused { background: #f59e0b; }
  .dot.busy { background: #3b82f6; animation: pulse 1s infinite; }
  .pill-text {
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    min-width: 0; flex: 1; font-weight: 500; color: #f8fafc;
  }
  .pbtn {
    border: 1px solid rgba(255,255,255,0.18); background: rgba(255,255,255,0.1);
    color: #fff; border-radius: 999px; padding: 2.5px 8px;
    font-size: 10px; font-weight: 600; cursor: pointer; white-space: nowrap; flex-shrink: 0;
  }
  .pbtn:hover { background: rgba(59,130,246,0.45); border-color: rgba(96,165,250,0.65); }
  .pbtn.resume { background: #10b981; border-color: #059669; }
  .pbtn.warn { background: rgba(245,158,11,0.25); border-color: #f59e0b; color: #fde68a; }
  .toast {
    position: absolute; top: 34px; left: 50%; transform: translateX(-50%);
    z-index: 35; padding: 4px 10px; border-radius: 999px;
    background: rgba(15, 23, 42, 0.94); border: 1px solid rgba(96,165,250,0.45);
    color: #f8fafc; font-size: 10px; font-weight: 600;
    opacity: 0; pointer-events: none; transition: opacity 0.18s ease;
    white-space: nowrap;
  }
  .toast.show { opacity: 1; }
  #ime { position: absolute; left: 0; bottom: 0; width: 1px; height: 1px; opacity: 0; }

  /* Collapsed Floating Icon Orb Mode (52x52) */
  .orb-btn {
    display: none;
    position: relative;
    width: 100%; height: 100%;
    border-radius: 13px;
    border: none;
    background: radial-gradient(circle at 30% 25%, #1e293b, #0b0e14 75%);
    color: #f8fafc;
    cursor: pointer;
    align-items: center; justify-content: center;
    flex-direction: column;
    gap: 1px;
    transition: transform 0.14s ease, filter 0.14s ease;
  }
  .orb-btn:hover { filter: brightness(1.14); }
  .orb-btn:active { transform: scale(0.95); }
  .orb-glyph { font-size: 20px; line-height: 1; pointer-events: none; }
  .orb-dot {
    position: absolute; top: 5px; right: 5px;
    width: 7px; height: 7px; border-radius: 50%;
    background: #10b981; border: 1.5px solid #0b0e14;
    pointer-events: none;
  }
  .pip-shell.ai-busy .orb-dot { background: #3b82f6; animation: pulse 1s infinite; }
  .pip-shell.paused .orb-dot { background: #f59e0b; animation: pulse 1s infinite; }
  .orb-count {
    position: absolute; bottom: 3px; right: 4px;
    min-width: 14px; height: 14px; padding: 0 3px;
    border-radius: 999px;
    background: rgba(59, 130, 246, 0.92); color: #fff;
    font-size: 9px; font-weight: 700; line-height: 14px; text-align: center;
    display: none; pointer-events: none;
  }
  .orb-count.show { display: inline-block; }
  body.is-minimized .pip-shell { padding: 2.5px; border-radius: 16px; }
  body.is-minimized .pip-inner { display: none; }
  body.is-minimized .orb-btn { display: flex; }

  @keyframes glow {
    0% { background-position: 0% 50%; }
    50% { background-position: 100% 50%; }
    100% { background-position: 0% 50%; }
  }
  @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:0.35} }
</style>
</head>
<body>
<div id="shell" class="pip-shell">
  <button id="orbBtn" class="orb-btn" aria-label="展开 Chrome Live Stage 悬浮小窗" title="点击展开悬浮小窗 · 按住可拖动">
    <span id="orbGlyph" class="orb-glyph">🌐</span>
    <span class="orb-dot"></span>
    <span id="orbCount" class="orb-count"></span>
  </button>
  <div class="pip-inner">
    <div id="topBar" class="top-bar" title="按住此处拖动悬浮小窗，双击标题跳转真实 Chrome">
      <span class="grip" aria-hidden="true">⋮⋮</span>
      <span id="hdrDot" class="hdr-dot"></span>
      <span id="profileBadge" class="profile-badge"></span>
      <span id="tabChip" class="tab-chip">Chrome Live Stage</span>
      <button id="btnWall" class="hbtn" aria-label="切换多标签小窗视图" title="切换多标签小窗平铺视图" style="display:none">⊞ 0</button>
      <button id="btnJumpTop" class="hbtn" aria-label="跳转到真实 Chrome 标签页" title="跳转到真实 Chrome 中正在操作的标签页" disabled>↗<span class="lbl-full"> 跳转</span></button>
      <button id="btnMinimize" class="hbtn" aria-label="收缩成悬浮小图标" title="收缩成悬浮小图标按钮">−</button>
      <button id="btnExpand" class="hbtn" aria-label="放大或还原悬浮小窗" title="放大 / 还原小窗尺寸">⤢</button>
      <button id="btnClose" class="hbtn close-btn" aria-label="关闭悬浮小窗" title="关闭悬浮小窗（空闲时自动释放 Chrome 调试标记）">×</button>
    </div>

    <div id="toast" class="toast"></div>

    <div id="stageArea" class="stage-area">
      <div id="stage" class="stage is-empty" title="观看态：拖拽挪动小窗，双击跳转 Chrome，滚轮只读滚动">
        <canvas id="frameCanvas" style="display:none"></canvas>
        <img id="frameImg" style="display:none" decoding="async" alt="Chrome Live Stage" />
        <div id="empty" class="empty">正在连接 Orca Chrome Live Stage…</div>
        <div id="aiBox" class="ai-box"></div>
        <div id="aiDot" class="ai-dot">
          <div class="ai-dot-c"></div>
          <div id="aiDotLbl" class="ai-dot-lbl">AI</div>
        </div>
        <input id="ime" autocomplete="off" aria-label="Chrome 键盘输入代理" />
      </div>
      <div id="pill" class="pill hidden" title="按住空白处也可拖动悬浮小窗">
        <span id="dot" class="dot"></span>
        <span id="pillText" class="pill-text">拖拽挪窗 · 双击跳 Chrome</span>
        <button id="btnPin" class="pbtn" style="display:none" aria-label="固定悬浮窗" title="固定悬浮窗不自动关闭">📌 固定</button>
        <button id="btnAction" class="pbtn" aria-label="切换人工接管">✋ 接管</button>
      </div>
    </div>

    <div id="wallArea" class="wall-area"></div>
    <div id="tabRail" class="tab-rail"></div>
  </div>
</div>
<script>
let ws = null;
let wsConnected = false;
const shell = document.getElementById('shell');
const orbBtn = document.getElementById('orbBtn');
const orbGlyph = document.getElementById('orbGlyph');
const orbCount = document.getElementById('orbCount');
const topBar = document.getElementById('topBar');
const hdrDot = document.getElementById('hdrDot');
const profileBadge = document.getElementById('profileBadge');
const tabChip = document.getElementById('tabChip');
const btnWall = document.getElementById('btnWall');
const btnJumpTop = document.getElementById('btnJumpTop');
const btnMinimize = document.getElementById('btnMinimize');
const btnExpand = document.getElementById('btnExpand');
const btnClose = document.getElementById('btnClose');
const toastEl = document.getElementById('toast');
const stageArea = document.getElementById('stageArea');
const wallArea = document.getElementById('wallArea');
const tabRail = document.getElementById('tabRail');
const frameCanvas = document.getElementById('frameCanvas');
const frameCtx = frameCanvas.getContext('2d', { alpha: false });
const frameImg = document.getElementById('frameImg');
const empty = document.getElementById('empty');
const pill = document.getElementById('pill');
const dot = document.getElementById('dot');
const pillText = document.getElementById('pillText');
const btnPin = document.getElementById('btnPin');
const btnAction = document.getElementById('btnAction');
const aiBox = document.getElementById('aiBox');
const aiDot = document.getElementById('aiDot');
const aiDotLbl = document.getElementById('aiDotLbl');
const stage = document.getElementById('stage');
const ime = document.getElementById('ime');

let state = { connected: false, viewportWidth: 1280, viewportHeight: 800, aiPaused: false, humanRequestReason: null, activeTabId: null, operatedTabIds: [], busyTabIds: [], activeTasks: [], pipPinned: false, autoCloseCountdownSec: null, activeProfileName: null, activeProfileEmail: null, activeProfileDir: null, pinnedProfile: null, extensionNeedsRefresh: false };
let tabs = [];
let operatedTabIds = [];
let busyTabIds = [];
let activeTasks = [];
const TASK_COLOR_HEX = {
  purple: '#a855f7', pink: '#ec4899', blue: '#3b82f6', cyan: '#06b6d4',
  green: '#10b981', yellow: '#eab308', orange: '#f59e0b', red: '#ef4444', grey: '#94a3b8'
};
function findTaskForTab(tabId) {
  for (const tg of activeTasks) {
    if (Array.isArray(tg.tabIds) && tg.tabIds.includes(tabId)) return tg;
  }
  return null;
}
const thumbs = new Map();
let wallOpen = false;
let railKey = '';
let wallKey = '';
let pendingFrame = null;
let pendingBinFrame = null;
let rafId = null;
let binRafId = null;
let hideTimer = null;
let toastTimer = null;
let composing = false;
let lastRenderedTabId = null;
let renderEpoch = 0;
let lastLayoutKey = '';
let cachedAvailW = 0;
let cachedAvailH = 0;
let hasVisibleFrame = false;
let lastNatW = 1280;
let lastNatH = 800;
let viewportReportTimer = null;
let wsFailCount = 0;
const WS_MAX_FAILS = 5;
const textDecoder = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null;

let hostVisible = true;
let hostMinimized = false;
let lastReportedActive = null;

function reportHostVisibility() {
  const active = Boolean(hostVisible && !hostMinimized);
  if (wsConnected && active !== lastReportedActive) {
    lastReportedActive = active;
    send({ type: 'pipVisibility', active });
  }
}

window.__onPipResize = (isExpanded) => {
  btnExpand.textContent = isExpanded ? '⤡' : '⤢';
  btnExpand.title = isExpanded ? '还原紧凑小窗尺寸' : '放大悬浮小窗';
  if (!hostMinimized) {
    measureStageArea();
    layoutStageBox(true);
    scheduleViewportReport();
  }
};

window.__onPipHostState = (info) => {
  if (!info || typeof info !== 'object') return;
  if (typeof info.visible === 'boolean') hostVisible = info.visible;
  if (typeof info.minimized === 'boolean') {
    hostMinimized = info.minimized;
    document.body.classList.toggle('is-minimized', hostMinimized);
    if (!hostMinimized) {
      measureStageArea();
      layoutStageBox(true);
      scheduleViewportReport();
    }
  }
  reportHostVisibility();
};

function nativeCmd(cmd) {
  try { window.webkit?.messageHandlers?.pipWindow?.postMessage(cmd); } catch {}
}

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 1800);
}

function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function scheduleViewportReport() {
  clearTimeout(viewportReportTimer);
  viewportReportTimer = setTimeout(() => {
    if (!wsConnected) return;
    const w = Math.max(240, Math.round(stageArea.clientWidth || window.innerWidth || 468));
    const h = Math.max(180, Math.round(stageArea.clientHeight || window.innerHeight || 356));
    const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
    send({ type: 'viewport', width: w, height: h, dpr });
  }, 160);
}

function jumpToChrome(tabId) {
  if (!state.activeTabId && !tabId) return;
  send({ type: 'focusTab', ...(tabId ? { tabId } : {}) });
  showToast('↗ 已跳转到真实 Chrome 标签页');
}

function esc(s) {
  return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function measureStageArea() {
  const cs = getComputedStyle(stageArea);
  const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
  const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
  cachedAvailW = Math.max(40, stageArea.clientWidth - padX);
  cachedAvailH = Math.max(40, stageArea.clientHeight - padY);
}

function layoutStageBox(force) {
  if (!hasVisibleFrame) {
    if (lastLayoutKey !== 'empty') {
      lastLayoutKey = 'empty';
      stage.classList.add('is-empty');
    }
    return;
  }
  if (!cachedAvailW || !cachedAvailH) measureStageArea();
  const natW = lastNatW || state.viewportWidth || 1280;
  const natH = lastNatH || state.viewportHeight || 800;
  const key = cachedAvailW + 'x' + cachedAvailH + ':' + natW + 'x' + natH;
  if (!force && key === lastLayoutKey) return;
  lastLayoutKey = key;
  stage.classList.remove('is-empty');
  const ar = Math.max(0.2, natW / Math.max(1, natH));
  let w = cachedAvailW;
  let h = Math.round(w / ar);
  if (h > cachedAvailH) {
    h = cachedAvailH;
    w = Math.round(h * ar);
  }
  stage.style.width = Math.max(40, w) + 'px';
  stage.style.height = Math.max(40, h) + 'px';
}

if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(() => {
    measureStageArea();
    layoutStageBox(true);
    scheduleViewportReport();
  }).observe(stageArea);
}
window.addEventListener('resize', () => {
  measureStageArea();
  layoutStageBox(true);
  scheduleViewportReport();
});
frameImg.onload = () => {
  if (frameImg.naturalWidth && frameImg.naturalHeight) {
    lastNatW = frameImg.naturalWidth;
    lastNatH = frameImg.naturalHeight;
  }
  layoutStageBox(false);
};

function getOrderedStageTabs() {
  const byId = new Map(tabs.map((t) => [t.id, t]));
  const ordered = [];
  const seen = new Set();
  for (const id of operatedTabIds) {
    if (id && byId.has(id) && !seen.has(id)) {
      seen.add(id);
      ordered.push(byId.get(id));
    }
  }
  return ordered;
}

function patchCards(container, list, isWall) {
  const nextKey = list.map((t) => t.id).join(',');
  const prevKey = isWall ? wallKey : railKey;
  if (nextKey !== prevKey) {
    if (isWall) wallKey = nextKey;
    else railKey = nextKey;

    container.innerHTML = list.map((t) => {
      let host = t.url || '';
      try { host = new URL(t.url).hostname || host; } catch {}
      const label = t.title && t.title !== t.url ? t.title : host;
      return '<div class="mini-card" data-tab-id="' + esc(t.id) + '" title="单击切换小屏 · 双击跳回 Chrome：' + esc(t.title || t.url) + '">' +
        '<div class="mini-card-in">' +
          '<div class="mini-thumb"><span class="mini-ph">' + esc(host || 'Tab') + '</span><img style="display:none" decoding="async" alt="" />' +
            '<span class="mini-task-tag" style="display:none"></span>' +
            '<div class="mini-acts"><button class="mini-jump" data-jump-id="' + esc(t.id) + '" aria-label="跳转标签页" title="跳转到此 Chrome 标签页">↗</button><button class="mini-jump mini-close" data-close-id="' + esc(t.id) + '" aria-label="关闭此小窗" title="关闭此小窗">×</button></div>' +
          '</div>' +
          '<div class="mini-meta"><span class="mini-dot"></span><span class="mini-title">' + esc(label) + '</span></div>' +
        '</div>' +
      '</div>';
    }).join('');

    container.querySelectorAll('.mini-card').forEach((el) => {
      const id = el.getAttribute('data-tab-id');
      let clickTimer = null;
      el.onclick = (e) => {
        const j = e.target.getAttribute?.('data-jump-id');
        if (j) { e.stopPropagation(); jumpToChrome(j); return; }
        const c = e.target.getAttribute?.('data-close-id');
        if (c) { e.stopPropagation(); send({ type: 'releaseTab', tabId: c }); return; }
        if (!id) return;
        clearTimeout(clickTimer);
        clickTimer = setTimeout(() => {
          clickTimer = null;
          renderEpoch += 1;
          state.activeTabId = id;
          const cached = thumbs.get(id);
          if (cached) {
            frameImg.src = 'data:image/jpeg;base64,' + cached;
            showImgFrame();
            lastRenderedTabId = id;
            layoutStageBox(true);
          } else {
            hideAllFrames();
            frameImg.removeAttribute('src');
            lastRenderedTabId = null;
            empty.textContent = '正在加载标签页画面…';
            empty.style.display = 'block';
            layoutStageBox(true);
          }
          send({ type: 'attachTab', tabId: id });
          if (wallOpen) { wallOpen = false; renderMultiTabUi(); }
        }, 200);
      };
      el.ondblclick = (e) => {
        e.stopPropagation();
        clearTimeout(clickTimer);
        clickTimer = null;
        if (id) jumpToChrome(id);
      };
    });
  }

  for (const t of list) {
    const card = container.querySelector('[data-tab-id="' + CSS.escape(t.id) + '"]');
    if (!card) continue;
    const isAct = t.id === state.activeTabId;
    const isTabBusy = busyTabIds.includes(t.id) || (isAct && Boolean(state.aiBusy) && busyTabIds.length === 0);
    const isAiAct = isTabBusy && !state.aiPaused;
    const tg = findTaskForTab(t.id);
    card.classList.toggle('active', isAct);
    card.classList.toggle('ai-active', isAiAct);
    const dotEl = card.querySelector('.mini-dot');
    if (dotEl && tg && tg.color && TASK_COLOR_HEX[tg.color]) {
      dotEl.style.background = TASK_COLOR_HEX[tg.color];
    }
    const tagEl = card.querySelector('.mini-task-tag');
    if (tagEl) {
      if (tg && tg.title) {
        if (tagEl.textContent !== tg.title) tagEl.textContent = tg.title;
        tagEl.style.borderColor = (tg.color && TASK_COLOR_HEX[tg.color]) || 'rgba(255,255,255,0.16)';
        tagEl.style.display = 'block';
      } else {
        tagEl.style.display = 'none';
      }
    }
    const titleEl = card.querySelector('.mini-title');
    if (titleEl) {
      let host = t.url || '';
      try { host = new URL(t.url).hostname || host; } catch {}
      const nextLabel = (tg && tg.title && activeTasks.length >= 2) ? tg.title : (t.title && t.title !== t.url ? t.title : host);
      if (titleEl.textContent !== nextLabel) titleEl.textContent = nextLabel;
    }
    const thumb = thumbs.get(t.id);
    if (thumb) {
      const img = card.querySelector('img');
      const ph = card.querySelector('.mini-ph');
      if (img) {
        const expected = 'data:image/jpeg;base64,' + thumb;
        if (img.src !== expected) img.src = expected;
        if (img.style.display !== 'block') img.style.display = 'block';
      }
      if (ph && ph.style.display !== 'none') ph.style.display = 'none';
    }
  }
}

function renderMultiTabUi() {
  const ordered = getOrderedStageTabs();
  if (ordered.length > 1) {
    btnWall.style.display = 'inline-flex';
    const parallelBusy = busyTabIds.length >= 2 && !state.aiPaused;
    btnWall.textContent = wallOpen ? '◻ 单窗' : (parallelBusy ? '⚡ ⊞ ' + ordered.length : '⊞ ' + ordered.length);
    btnWall.title = parallelBusy ? ('当前有 ' + busyTabIds.length + ' 个任务正在并行操作网页 · 点击平铺查看') : '切换多标签小窗平铺视图';
    btnWall.classList.toggle('active', wallOpen);
  } else {
    btnWall.style.display = 'none';
    wallOpen = false;
  }

  stageArea.classList.toggle('hidden', wallOpen);
  wallArea.classList.toggle('show', wallOpen);
  const showRail = !wallOpen && ordered.length >= 2;
  tabRail.classList.toggle('show', showRail);

  if (wallOpen) patchCards(wallArea, ordered, true);
  else if (showRail) patchCards(tabRail, ordered, false);
  else {
    if (railKey) { railKey = ''; tabRail.innerHTML = ''; }
    if (wallKey) { wallKey = ''; wallArea.innerHTML = ''; }
  }
  layoutStageBox();
}

function showCanvasFrame() {
  hasVisibleFrame = true;
  frameCanvas.style.display = 'block';
  frameImg.style.display = 'none';
  empty.style.display = 'none';
}

function showImgFrame() {
  hasVisibleFrame = true;
  frameImg.style.display = 'block';
  frameCanvas.style.display = 'none';
  empty.style.display = 'none';
}

function hideAllFrames() {
  renderEpoch += 1;
  hasVisibleFrame = false;
  frameCanvas.style.display = 'none';
  frameImg.style.display = 'none';
}

function paintBinaryFrame(buf) {
  pendingBinFrame = buf;
  if (binRafId !== null) return;
  binRafId = requestAnimationFrame(() => {
    binRafId = null;
    const raw = pendingBinFrame;
    pendingBinFrame = null;
    if (!raw || raw.byteLength < 8) return;
    const view = new DataView(raw);
    const metaLen = view.getUint32(0, false);
    if (metaLen <= 0 || 4 + metaLen >= raw.byteLength) return;
    let meta;
    try {
      const metaBytes = new Uint8Array(raw, 4, metaLen);
      meta = JSON.parse(textDecoder ? textDecoder.decode(metaBytes) : String.fromCharCode(...metaBytes));
    } catch {
      return;
    }
    const jpegBytes = new Uint8Array(raw, 4 + metaLen);
    const blob = new Blob([jpegBytes], { type: 'image/jpeg' });
    if (meta.tabId && state.activeTabId && meta.tabId !== state.activeTabId) {
      return;
    }
    const epoch = ++renderEpoch;
    state.viewportWidth = meta.width || state.viewportWidth;
    state.viewportHeight = meta.height || state.viewportHeight;
    const tid = meta.tabId || state.activeTabId;

    if (typeof createImageBitmap === 'function' && frameCtx) {
      createImageBitmap(blob).then((bmp) => {
        // Drop stale decoded bitmaps if tab switched or frames were hidden while decoding!
        if (epoch !== renderEpoch || (meta.tabId && state.activeTabId && meta.tabId !== state.activeTabId)) {
          bmp.close();
          return;
        }
        if (frameCanvas.width !== bmp.width || frameCanvas.height !== bmp.height) {
          frameCanvas.width = bmp.width;
          frameCanvas.height = bmp.height;
        }
        frameCtx.drawImage(bmp, 0, 0);
        lastNatW = bmp.width || meta.width || 1280;
        lastNatH = bmp.height || meta.height || 800;
        bmp.close();
        if (tid) lastRenderedTabId = tid;
        showCanvasFrame();
        layoutStageBox(false);
      }).catch(() => {});
    } else {
      const objUrl = URL.createObjectURL(blob);
      frameImg.onload = () => {
        URL.revokeObjectURL(objUrl);
        if (epoch !== renderEpoch || (meta.tabId && state.activeTabId && meta.tabId !== state.activeTabId)) {
          return;
        }
        if (frameImg.naturalWidth && frameImg.naturalHeight) {
          lastNatW = frameImg.naturalWidth;
          lastNatH = frameImg.naturalHeight;
        }
        if (tid) lastRenderedTabId = tid;
        showImgFrame();
        layoutStageBox(false);
      };
      frameImg.src = objUrl;
    }
  });
}

function paintFrame(f) {
  pendingFrame = f;
  if (rafId !== null) return;
  rafId = requestAnimationFrame(() => {
    rafId = null;
    const cur = pendingFrame;
    pendingFrame = null;
    if (!cur) return;
    if (cur.tabId && state.activeTabId && cur.tabId !== state.activeTabId) {
      thumbs.set(cur.tabId, cur.data);
      renderMultiTabUi();
      return;
    }
    renderEpoch += 1;
    frameImg.src = 'data:image/jpeg;base64,' + cur.data;
    showImgFrame();
    state.viewportWidth = cur.width;
    state.viewportHeight = cur.height;
    lastNatW = cur.width || lastNatW;
    lastNatH = cur.height || lastNatH;
    const tid = cur.tabId || state.activeTabId;
    if (tid) {
      lastRenderedTabId = tid;
      thumbs.set(tid, cur.data);
    }
    layoutStageBox(false);
  });
}

function updateEmptyState() {
  if (!wsConnected) {
    hideAllFrames();
    empty.textContent = '连接已断开，正在自动重连 Orca…';
    empty.style.display = 'block';
    layoutStageBox(false);
    return;
  }
  if (!state.connected) {
    hideAllFrames();
    empty.textContent = '等待连接 Chrome\\n请确认主 Chrome 扩展已启用';
    empty.style.display = 'block';
    layoutStageBox(false);
    return;
  }
  if (!state.activeTabId || operatedTabIds.length === 0) {
    hideAllFrames();
    frameImg.removeAttribute('src');
    lastRenderedTabId = null;
    empty.textContent = '✨ 已就绪 · 等待 AI 操作浏览器\\n仅展示 AI 正在操作的标签页';
    empty.style.display = 'block';
    layoutStageBox(false);
  } else if (lastRenderedTabId !== state.activeTabId) {
    const cached = thumbs.get(state.activeTabId);
    if (cached) {
      frameImg.src = 'data:image/jpeg;base64,' + cached;
      showImgFrame();
      lastRenderedTabId = state.activeTabId;
      layoutStageBox(false);
    } else {
      hideAllFrames();
      frameImg.removeAttribute('src');
      empty.textContent = '正在加载标签页画面…';
      empty.style.display = 'block';
      layoutStageBox(false);
    }
  }
}

function connectWs() {
  try {
    ws = new WebSocket(${JSON.stringify(wsUrl)});
    ws.binaryType = 'arraybuffer';
  } catch {
    wsFailCount += 1;
    if (wsFailCount >= WS_MAX_FAILS) { nativeCmd('close'); return; }
    setTimeout(connectWs, 1800);
    return;
  }
  ws.onopen = () => {
    wsConnected = true;
    wsFailCount = 0;
    lastReportedActive = null;
    reportHostVisibility();
    if (!hostMinimized) {
      measureStageArea();
      scheduleViewportReport();
    }
  };
  ws.onmessage = (ev) => {
    if (typeof ev.data !== 'string') {
      if (ev.data instanceof ArrayBuffer) paintBinaryFrame(ev.data);
      return;
    }
    let m;
    try {
      m = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (m.type === 'frame') {
      paintFrame(m.frame);
    } else if (m.type === 'tabThumb' && m.thumb?.tabId) {
      thumbs.set(m.thumb.tabId, m.thumb.data);
      renderMultiTabUi();
    } else if (m.type === 'tabs') {
      tabs = Array.isArray(m.tabs) ? m.tabs : [];
      if (Array.isArray(m.operatedTabIds)) operatedTabIds = m.operatedTabIds;
      if (Array.isArray(m.busyTabIds)) busyTabIds = m.busyTabIds;
      if (Array.isArray(m.activeTasks)) activeTasks = m.activeTasks;
      if (m.activeTabId !== undefined) state.activeTabId = m.activeTabId;
      renderMultiTabUi();
      updateEmptyState();
    } else if (m.type === 'close') {
      nativeCmd('close');
    } else if (m.type === 'expandFromIcon') {
      nativeCmd('restoreFromIcon');
    } else if (m.type === 'state') {
      const prevPaused = Boolean(state.aiPaused);
      state = m.state;
      if (Array.isArray(state.operatedTabIds)) operatedTabIds = state.operatedTabIds;
      if (Array.isArray(state.busyTabIds)) busyTabIds = state.busyTabIds;
      if (Array.isArray(state.activeTasks)) activeTasks = state.activeTasks;
      if (!state.pipOpen && !state.pipPinned && operatedTabIds.length === 0) {
        nativeCmd('close');
      }
      if (prevPaused && !state.aiPaused) {
        nativeCmd('releaseFocus');
      }
      const hasActive = Boolean(state.connected && state.activeTabId && operatedTabIds.length > 0);
      tabChip.textContent = hasActive ? (state.activeTitle || 'Chrome Live Stage') : 'Chrome Live Stage';
      btnJumpTop.disabled = !hasActive;
      pill.classList.toggle('hidden', !hasActive);

      // Profile Badge (shows active Chrome profile / pinned lock / extension refresh warning)
      const profLabel = state.activeProfileName || state.activeProfileDir || state.activeProfileEmail || '';
      if (profLabel) {
        const prefix = state.extensionNeedsRefresh ? '↻ ' : state.pinnedProfile ? '📌 ' : '';
        profileBadge.textContent = prefix + profLabel;
        profileBadge.title =
          (state.activeProfileName || '') +
          (state.activeProfileDir ? ' (' + state.activeProfileDir + ')' : '') +
          (state.activeProfileEmail ? ' <' + state.activeProfileEmail + '>' : '') +
          (state.extensionNeedsRefresh ? ' · 建议在 chrome://extensions 刷新扩展' : '');
        profileBadge.className = 'profile-badge show' + (state.extensionNeedsRefresh ? ' warn' : '');
      } else {
        profileBadge.className = 'profile-badge';
      }

      const isBusy = Boolean(state.aiBusy) && !state.aiPaused;
      shell.classList.toggle('ai-busy', isBusy);
      shell.classList.toggle('paused', Boolean(state.aiPaused));
      hdrDot.className = 'hdr-dot' + (state.aiPaused ? ' paused' : isBusy ? ' busy' : '');
      orbGlyph.textContent = state.humanRequestReason ? '✋' : isBusy ? '✦' : '🌐';
      orbCount.textContent = operatedTabIds.length >= 2 ? String(operatedTabIds.length) : '';
      orbCount.classList.toggle('show', operatedTabIds.length >= 2);
      orbBtn.title = '点击展开悬浮小窗（拖拽可移动）' + (hasActive ? ' · ' + (state.activeTitle || 'Chrome') : '');
      const showPin = Boolean(hasActive && (typeof state.autoCloseCountdownSec === 'number' || state.pipPinned));
      btnPin.style.display = showPin ? 'inline-block' : 'none';
      btnPin.textContent = state.pipPinned ? '📌 已固定' : '📌 固定';
      if (state.humanRequestReason) {
        dot.className = 'dot paused';
        pillText.textContent = '✋ ' + state.humanRequestReason;
        btnAction.className = 'pbtn resume';
        btnAction.textContent = '✅ 交还 AI';
      } else if (state.aiPaused) {
        dot.className = 'dot paused';
        pillText.textContent = '人工接管 · 支持点击/拖拽/快捷键';
        btnAction.className = 'pbtn warn';
        btnAction.textContent = '▶ 恢复 AI';
      } else if (isBusy) {
        dot.className = 'dot busy';
        pillText.textContent = state.aiStatusText || 'AI 操作中…';
        btnAction.className = 'pbtn';
        btnAction.textContent = '✋ 接管';
      } else if (typeof state.autoCloseCountdownSec === 'number') {
        dot.className = 'dot';
        pillText.textContent = '已完成 · ' + state.autoCloseCountdownSec + 's 后收起';
        btnAction.className = 'pbtn';
        btnAction.textContent = '✋ 接管';
      } else {
        dot.className = 'dot';
        pillText.textContent = '拖拽挪窗 · 双击跳 Chrome';
        btnAction.className = 'pbtn';
        btnAction.textContent = '✋ 接管';
      }
      renderMultiTabUi();
      updateEmptyState();
    } else if (m.type === 'aiCursor') {
      const r = stage.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const sx = r.width / Math.max(1, m.cursor.width);
      const sy = r.height / Math.max(1, m.cursor.height);
      const px = Math.max(10, Math.min(r.width - 12, m.cursor.x * sx));
      const py = Math.max(10, Math.min(r.height - 14, m.cursor.y * sy));
      aiDot.style.left = px + 'px';
      aiDot.style.top = py + 'px';
      aiDotLbl.style.left = px > r.width * 0.56 ? 'auto' : '14px';
      aiDotLbl.style.right = px > r.width * 0.56 ? '14px' : 'auto';
      aiDotLbl.style.top = py < 20 ? '10px' : '-4px';
      aiDotLbl.textContent = '🤖 ' + m.cursor.label;
      aiDot.classList.add('show');
      if (m.cursor.box) {
        aiBox.style.left = (m.cursor.box.x * sx) + 'px';
        aiBox.style.top = (m.cursor.box.y * sy) + 'px';
        aiBox.style.width = (m.cursor.box.width * sx) + 'px';
        aiBox.style.height = (m.cursor.box.height * sy) + 'px';
        aiBox.classList.add('show');
      }
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => { aiDot.classList.remove('show'); aiBox.classList.remove('show'); }, 2200);
    }
  };
  ws.onclose = () => {
    wsConnected = false;
    wsFailCount += 1;
    updateEmptyState();
    if (wsFailCount >= WS_MAX_FAILS) {
      nativeCmd('close');
      return;
    }
    setTimeout(connectWs, 1800);
  };
}
connectWs();

topBar.addEventListener('mousedown', (e) => {
  if (e.target.closest('button')) return;
  if (e.detail === 2) { jumpToChrome(); return; }
  nativeCmd('startDrag');
});
pill.addEventListener('mousedown', (e) => {
  if (e.target.closest('button')) return;
  nativeCmd('startDrag');
});
stageArea.addEventListener('mousedown', (e) => {
  if (e.target === stageArea) nativeCmd('startDrag');
});

btnWall.onclick = (e) => { e.stopPropagation(); wallOpen = !wallOpen; renderMultiTabUi(); };
btnPin.onclick = (e) => {
  e.stopPropagation();
  const next = !state.pipPinned;
  send({ type: 'setPinned', pinned: next });
  showToast(next ? '📌 已固定悬浮窗' : '已恢复完工自动收起');
};
btnJumpTop.onclick = (e) => { e.stopPropagation(); jumpToChrome(); };
btnMinimize.onclick = (e) => { e.stopPropagation(); nativeCmd('minimizeToIcon'); };
btnExpand.onclick = (e) => { e.stopPropagation(); nativeCmd('toggleExpand'); };

// Collapsed Floating Icon Orb: click expands to normal mini-window; drag >= 6px moves the orb smoothly
let orbDragStart = null;
let orbDragged = false;
orbBtn.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  orbDragStart = { x: e.clientX, y: e.clientY };
  orbDragged = false;
});
window.addEventListener('mousemove', (e) => {
  if (!orbDragStart || orbDragged) return;
  const dx = e.clientX - orbDragStart.x;
  const dy = e.clientY - orbDragStart.y;
  if (dx * dx + dy * dy >= 36) {
    orbDragged = true;
    orbDragStart = null;
    nativeCmd('startDrag');
  }
});
window.addEventListener('mouseup', () => {
  if (orbDragStart && !orbDragged) {
    orbDragStart = null;
    nativeCmd('restoreFromIcon');
  } else {
    orbDragStart = null;
    orbDragged = false;
  }
});
btnClose.onclick = (e) => {
  e.stopPropagation();
  send({ type: 'pipUserClose' });
  setTimeout(() => nativeCmd('close'), 40);
};

btnAction.onclick = (e) => {
  e.stopPropagation();
  if (state.humanRequestReason) {
    nativeCmd('releaseFocus');
    send({ type: 'resolveHuman' });
  } else {
    const nextPaused = !state.aiPaused;
    if (nextPaused) {
      nativeCmd('focusForInput');
      ime.focus();
    } else {
      nativeCmd('releaseFocus');
    }
    send({ type: 'setPaused', paused: nextPaused });
  }
};

function mapPt(e) {
  const el = frameCanvas.style.display !== 'none' ? frameCanvas : frameImg;
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height) return null;
  return {
    x: Math.round(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * state.viewportWidth),
    y: Math.round(Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)) * state.viewportHeight)
  };
}

// Codex-grade Watching vs Takeover interaction:
// - Watching mode (!aiPaused): zero accidental webpage clicks; drag > 6px moves window natively; double-click jumps straight to Chrome!
// - Takeover mode (aiPaused): full mouse, drag-select/hover mousemove, right-click, wheel, keyboard & Cmd+A/C/X/V/Z shortcuts!
let dragStart = null;
let didWindowDrag = false;
let watchHintTimer = null;
let lastMouseMoveSentAt = 0;

stage.addEventListener('contextmenu', (e) => {
  if (state.aiPaused && state.activeTabId) {
    e.preventDefault();
  }
});

stage.addEventListener('mousedown', (e) => {
  if (!state.activeTabId) { nativeCmd('startDrag'); return; }
  if (!state.aiPaused) {
    if (e.button !== 0) return;
    if (e.detail === 2) {
      e.preventDefault();
      clearTimeout(watchHintTimer);
      dragStart = null;
      jumpToChrome();
      return;
    }
    dragStart = { x: e.clientX, y: e.clientY };
    didWindowDrag = false;
    return;
  }
  const pt = mapPt(e); if (!pt) return;
  nativeCmd('focusForInput');
  ime.focus();
  send({ type: 'mouse', event: { type: 'mousePressed', x: pt.x, y: pt.y, button: e.button === 2 ? 'right' : 'left', clickCount: e.detail || 1 } });
});

window.addEventListener('mousemove', (e) => {
  if (state.aiPaused && state.activeTabId) {
    const now = performance.now();
    if (now - lastMouseMoveSentAt < 22) return;
    const pt = mapPt(e);
    if (!pt) return;
    lastMouseMoveSentAt = now;
    const btn = (e.buttons & 1) ? 'left' : (e.buttons & 2) ? 'right' : 'none';
    send({ type: 'mouse', event: { type: 'mouseMoved', x: pt.x, y: pt.y, button: btn, buttons: e.buttons || 0 } });
    return;
  }
  if (!dragStart || didWindowDrag || state.aiPaused) return;
  const dx = e.clientX - dragStart.x;
  const dy = e.clientY - dragStart.y;
  if (dx * dx + dy * dy >= 36) {
    didWindowDrag = true;
    dragStart = null;
    clearTimeout(watchHintTimer);
    nativeCmd('startDrag');
  }
});

window.addEventListener('mouseup', (e) => {
  if (!state.aiPaused) {
    if (dragStart && !didWindowDrag && e.detail === 1) {
      clearTimeout(watchHintTimer);
      watchHintTimer = setTimeout(() => {
        showToast('双击跳转 Chrome · 点「✋ 接管」可直控页面');
      }, 240);
    }
    dragStart = null;
    didWindowDrag = false;
    return;
  }
  const pt = mapPt(e); if (!pt) return;
  send({ type: 'mouse', event: { type: 'mouseReleased', x: pt.x, y: pt.y, button: e.button === 2 ? 'right' : 'left', clickCount: e.detail || 1 } });
});

stage.addEventListener('wheel', (e) => {
  if (!state.activeTabId) return;
  const pt = mapPt(e); if (!pt) return;
  e.preventDefault();
  send({ type: 'wheel', event: { x: pt.x, y: pt.y, deltaX: e.deltaX, deltaY: e.deltaY } });
}, { passive: false });

ime.addEventListener('paste', (e) => {
  if (!state.aiPaused) return;
  const text = e.clipboardData?.getData('text');
  if (text) {
    e.preventDefault();
    send({ type: 'insertText', text });
  }
});
ime.addEventListener('compositionstart', () => { composing = true; });
ime.addEventListener('compositionend', (e) => {
  composing = false;
  const t = e.data || ime.value; ime.value = '';
  if (t && state.aiPaused) send({ type: 'insertText', text: t });
});
ime.addEventListener('input', () => {
  if (composing) return;
  const t = ime.value; ime.value = '';
  if (t && state.aiPaused) send({ type: 'insertText', text: t });
});
ime.addEventListener('keydown', (e) => {
  if (composing || !state.aiPaused) return;
  const lower = e.key.toLowerCase();
  if ((e.metaKey || e.ctrlKey) && lower === 'v') return; // let paste event handle Cmd+V
  if ((e.metaKey || e.ctrlKey) && ['a', 'c', 'x', 'z'].includes(lower)) {
    e.preventDefault();
    const mods = (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
    send({ type: 'key', key: lower, modifiers: mods });
    return;
  }
  if (['Enter','Backspace','Tab','Escape','Delete','Home','End','PageUp','PageDown','ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(e.key)) {
    e.preventDefault();
    const mods = (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
    send({ type: 'key', key: e.key, modifiers: mods });
  }
});
</script>
</body>
</html>`
}
