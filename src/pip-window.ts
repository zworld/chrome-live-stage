import { execFile, spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export class MacOsPipManager {
  private child: ChildProcess | null = null
  private onStateChange: (open: boolean) => void
  private onLog: (msg: string) => void

  constructor(options: { onStateChange: (open: boolean) => void; onLog: (msg: string) => void }) {
    this.onStateChange = options.onStateChange
    this.onLog = options.onLog
  }

  get isOpen(): boolean {
    return this.child !== null && !this.child.killed && this.child.exitCode === null
  }

  get supported(): boolean {
    return process.platform === 'darwin'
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
    const binPath = await this.ensureBinary()
    const proc = spawn(binPath, [pipUrl], {
      stdio: 'ignore'
    })
    this.child = proc
    proc.on('exit', () => {
      if (this.child === proc) {
        this.child = null
        this.onStateChange(false)
      }
    })
    proc.on('error', (err) => {
      this.onLog(`PiP window error: ${err.message}`)
      if (this.child === proc) {
        this.child = null
        this.onStateChange(false)
      }
    })
    this.onStateChange(true)
    return true
  }

  close(): void {
    if (!this.child) return
    const proc = this.child
    this.child = null
    try {
      proc.kill('SIGTERM')
    } catch {
      // ignore
    }
    this.onStateChange(false)
  }
}

export function renderPipHtml(mcpPort: number): string {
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
    font-family: -apple-system, BlinkMacSystemFont, sans-serif;
    user-select: none;
  }
  .pip-shell {
    position: relative; width: 100vw; height: 100vh;
    display: flex; align-items: center; justify-content: center;
    padding: 3px; border-radius: 14px; overflow: hidden;
    background: #141821;
  }
  .pip-shell.ai-busy {
    background: linear-gradient(125deg, #3b82f6, #8b5cf6, #06b6d4, #3b82f6);
    background-size: 300% 300%;
    animation: glow 2.4s ease infinite;
  }
  .pip-shell.paused {
    background: linear-gradient(125deg, #f59e0b, #fbbf24, #d97706);
  }
  .pip-inner {
    position: relative; width: 100%; height: 100%;
    border-radius: 11px; overflow: hidden;
    background: #0b0e14;
    display: flex; align-items: center; justify-content: center;
  }
  .top-drag {
    position: absolute; top: 0; left: 0; right: 0; height: 30px;
    z-index: 15; display: flex; align-items: center; justify-content: flex-end;
    padding: 4px 8px; gap: 5px;
    background: linear-gradient(to bottom, rgba(11,14,20,0.72), transparent);
    opacity: 0; transition: opacity 0.16s ease;
  }
  .pip-inner:hover .top-drag { opacity: 1; }
  .chip {
    font-size: 10px; font-weight: 600; padding: 2px 8px; border-radius: 999px;
    background: rgba(15, 23, 42, 0.88); color: #e2e8f0; border: 1px solid rgba(255,255,255,0.16);
    backdrop-filter: blur(8px); cursor: pointer; max-width: 260px;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .chip:hover { background: rgba(59, 130, 246, 0.85); color: #fff; border-color: rgba(147,197,253,0.7); }
  .stage {
    position: relative; max-width: 100%; max-height: 100%;
    display: inline-flex; align-items: center; justify-content: center;
  }
  #frameImg {
    display: block; max-width: 100vw; max-height: 100vh;
    object-fit: contain; pointer-events: none;
  }
  .empty {
    font-size: 12px; color: #94a3b8; text-align: center; padding: 20px; line-height: 1.5;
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
    width: 12px; height: 12px; border-radius: 50%;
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
    position: absolute; bottom: 10px; left: 50%; transform: translateX(-50%);
    z-index: 25; display: flex; align-items: center; gap: 6px;
    max-width: calc(100% - 16px);
    padding: 5px 8px 5px 10px; border-radius: 999px;
    background: rgba(15, 23, 42, 0.88);
    border: 1px solid rgba(255, 255, 255, 0.14);
    backdrop-filter: blur(12px);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
    font-size: 11px;
  }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: #10b981; flex-shrink: 0; }
  .dot.paused { background: #f59e0b; }
  .dot.busy { background: #3b82f6; animation: pulse 1s infinite; }
  .pill-text {
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    max-width: 200px; font-weight: 500; color: #f8fafc;
  }
  .pbtn {
    border: 1px solid rgba(255,255,255,0.18); background: rgba(255,255,255,0.1);
    color: #fff; border-radius: 999px; padding: 3px 8px;
    font-size: 10.5px; font-weight: 600; cursor: pointer; white-space: nowrap;
  }
  .pbtn:hover { background: rgba(255,255,255,0.2); }
  .pbtn.resume { background: #10b981; border-color: #059669; }
  .pbtn.warn { background: rgba(245,158,11,0.25); border-color: #f59e0b; color: #fde68a; }
  #ime { position: absolute; left: 0; bottom: 0; width: 1px; height: 1px; opacity: 0; }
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
  <div class="pip-inner">
    <div class="top-drag">
      <button id="tabChip" class="chip" title="点击跳转到 Chrome 中正在操作的标签页">↗ Chrome Live Stage</button>
    </div>
    <div id="stage" class="stage">
      <img id="frameImg" style="display:none" />
      <div id="empty" class="empty">正在连接 Orca Chrome Live Stage…<br/>连接后将实时同步 Chrome 画面</div>
      <div id="aiBox" class="ai-box"></div>
      <div id="aiDot" class="ai-dot">
        <div class="ai-dot-c"></div>
        <div id="aiDotLbl" class="ai-dot-lbl">AI</div>
      </div>
      <input id="ime" autocomplete="off" />
    </div>
    <div class="pill">
      <span id="dot" class="dot"></span>
      <span id="pillText" class="pill-text">待命中</span>
      <button id="btnJump" class="pbtn" title="点击跳转到真实 Chrome 中正在操作的标签页">↗ 跳转</button>
      <button id="btnAction" class="pbtn">✋ 接管</button>
    </div>
  </div>
</div>
<script>
let ws = null;
const shell = document.getElementById('shell');
const frameImg = document.getElementById('frameImg');
const empty = document.getElementById('empty');
const tabChip = document.getElementById('tabChip');
const dot = document.getElementById('dot');
const pillText = document.getElementById('pillText');
const btnJump = document.getElementById('btnJump');
const btnAction = document.getElementById('btnAction');
const aiBox = document.getElementById('aiBox');
const aiDot = document.getElementById('aiDot');
const aiDotLbl = document.getElementById('aiDotLbl');
const stage = document.getElementById('stage');
const ime = document.getElementById('ime');

let state = { viewportWidth: 1280, viewportHeight: 800, aiPaused: false, humanRequestReason: null };
let hideTimer = null;
let composing = false;

function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function connectWs() {
  try {
    ws = new WebSocket('ws://127.0.0.1:${mcpPort}/pip');
  } catch {
    setTimeout(connectWs, 1200);
    return;
  }
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.type === 'frame') {
      frameImg.src = 'data:image/jpeg;base64,' + m.frame.data;
      frameImg.style.display = 'block';
      empty.style.display = 'none';
      state.viewportWidth = m.frame.width;
      state.viewportHeight = m.frame.height;
    } else if (m.type === 'state') {
      state = m.state;
      tabChip.textContent = '↗ ' + (state.activeTitle || 'Chrome Live Stage').slice(0, 26);
      shell.classList.toggle('ai-busy', Boolean(state.aiBusy) && !state.aiPaused);
      shell.classList.toggle('paused', Boolean(state.aiPaused));
      if (state.humanRequestReason) {
        dot.className = 'dot paused';
        pillText.textContent = '✋ ' + state.humanRequestReason;
        btnAction.className = 'pbtn resume';
        btnAction.textContent = '✅ 交还 AI';
      } else if (state.aiPaused) {
        dot.className = 'dot paused';
        pillText.textContent = '人工接管中 · 可直接点击操作';
        btnAction.className = 'pbtn warn';
        btnAction.textContent = '▶ 恢复 AI';
      } else if (state.aiBusy) {
        dot.className = 'dot busy';
        pillText.textContent = state.aiStatusText || 'AI 操作中…';
        btnAction.className = 'pbtn';
        btnAction.textContent = '✋ 接管';
      } else {
        dot.className = 'dot';
        pillText.textContent = state.connected ? '实时同步中 · 点击可操作' : '未连接 Chrome';
        btnAction.className = 'pbtn';
        btnAction.textContent = '✋ 接管';
      }
    } else if (m.type === 'aiCursor') {
      const r = frameImg.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const sx = r.width / Math.max(1, m.cursor.width);
      const sy = r.height / Math.max(1, m.cursor.height);
      aiDot.style.left = (m.cursor.x * sx) + 'px';
      aiDot.style.top = (m.cursor.y * sy) + 'px';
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
    setTimeout(connectWs, 1200);
  };
}
connectWs();

btnJump.onclick = (e) => {
  e.stopPropagation();
  send({ type: 'focusTab' });
};
tabChip.onclick = (e) => {
  e.stopPropagation();
  send({ type: 'focusTab' });
};

btnAction.onclick = (e) => {
  e.stopPropagation();
  if (state.humanRequestReason) send({ type: 'resolveHuman' });
  else send({ type: 'setPaused', paused: !state.aiPaused });
};

function mapPt(e) {
  const r = frameImg.getBoundingClientRect();
  if (!r.width || !r.height) return null;
  return {
    x: Math.round(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * state.viewportWidth),
    y: Math.round(Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)) * state.viewportHeight)
  };
}

stage.addEventListener('mousedown', (e) => {
  const pt = mapPt(e); if (!pt) return;
  ime.focus();
  send({ type: 'mouse', event: { type: 'mousePressed', x: pt.x, y: pt.y, button: e.button === 2 ? 'right' : 'left', clickCount: e.detail || 1 } });
});
stage.addEventListener('mouseup', (e) => {
  const pt = mapPt(e); if (!pt) return;
  send({ type: 'mouse', event: { type: 'mouseReleased', x: pt.x, y: pt.y, button: e.button === 2 ? 'right' : 'left', clickCount: e.detail || 1 } });
});
stage.addEventListener('wheel', (e) => {
  const pt = mapPt(e); if (!pt) return;
  e.preventDefault();
  send({ type: 'wheel', event: { x: pt.x, y: pt.y, deltaX: e.deltaX, deltaY: e.deltaY } });
}, { passive: false });

ime.addEventListener('compositionstart', () => { composing = true; });
ime.addEventListener('compositionend', (e) => {
  composing = false;
  const t = e.data || ime.value; ime.value = '';
  if (t) send({ type: 'insertText', text: t });
});
ime.addEventListener('input', () => {
  if (composing) return;
  const t = ime.value; ime.value = '';
  if (t) send({ type: 'insertText', text: t });
});
ime.addEventListener('keydown', (e) => {
  if (composing) return;
  if (['Enter','Backspace','Tab','Escape','ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(e.key)) {
    e.preventDefault();
    send({ type: 'key', key: e.key });
  }
});
</script>
</body>
</html>`
}
