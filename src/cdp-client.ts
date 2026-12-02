import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ChromeExtensionBridge } from './extension-bridge'
import type {
  ChromeTabInfo,
  ConsoleLogEntry,
  DevicePreset,
  FramePayload,
  InspectResult,
  NetworkErrorEntry,
  PageSnapshot,
  SnapshotElement,
  StreamPreset
} from './protocol'

export interface CdpEndpoint {
  port: number
  browserWsUrl: string
  browserVersion: string
  source: 'port' | 'active-port' | 'launched'
}

export interface CdpClientCallbacks {
  onFrame: (frame: FramePayload) => void
  onConsole: (entry: ConsoleLogEntry) => void
  onNetworkError: (entry: NetworkErrorEntry) => void
  onNavigation: (url: string, title: string) => void
  onPageLoaded?: () => void
  onDisconnected: (reason: string) => void
  onLog: (msg: string) => void
}

type PendingCall = {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export const STREAM_PRESETS: Record<
  StreamPreset,
  { quality: number; maxWidth: number; maxHeight: number; minFrameIntervalMs: number }
> = {
  lite: { quality: 42, maxWidth: 680, maxHeight: 480, minFrameIntervalMs: 140 },
  balanced: { quality: 54, maxWidth: 920, maxHeight: 640, minFrameIntervalMs: 80 },
  sharp: { quality: 74, maxWidth: 1200, maxHeight: 820, minFrameIntervalMs: 110 }
}

export const DEVICE_PRESETS: Record<
  Exclude<DevicePreset, 'auto'>,
  { width: number; height: number; deviceScaleFactor: number; mobile: boolean }
> = {
  desktop: { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
  tablet: { width: 820, height: 1180, deviceScaleFactor: 2, mobile: true },
  mobile: { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }
}

const MAX_FRAME_BASE64_BYTES = 210_000 // safely below Orca's 256 KiB post limit

function nextId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
}

export function getDefaultChromeExecutable(): string {
  if (process.platform === 'darwin') {
    const candidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
      '/Applications/Chromium.app/Contents/MacOS/Chromium'
    ]
    for (const c of candidates) {
      if (fs.existsSync(c)) return c
    }
    return candidates[0]
  }
  if (process.platform === 'win32') {
    return 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  }
  return 'google-chrome'
}

export function getChromeActivePortPaths(): string[] {
  const home = os.homedir()
  if (process.platform === 'darwin') {
    return [
      path.join(home, 'Library/Application Support/Google/Chrome/DevToolsActivePort'),
      path.join(home, 'Library/Application Support/Google/Chrome Canary/DevToolsActivePort'),
      path.join(home, 'Library/Application Support/Chromium/DevToolsActivePort')
    ]
  }
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    return [path.join(local, 'Google', 'Chrome', 'User Data', 'DevToolsActivePort')]
  }
  return [
    path.join(home, '.config/google-chrome/DevToolsActivePort'),
    path.join(home, '.config/chromium/DevToolsActivePort')
  ]
}

export async function probeCdpPort(port: number, timeoutMs = 1500): Promise<CdpEndpoint | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: controller.signal })
    if (!res.ok) return null
    const data = (await res.json()) as { webSocketDebuggerUrl?: string; Browser?: string }
    if (!data.webSocketDebuggerUrl) return null
    return {
      port,
      browserWsUrl: data.webSocketDebuggerUrl,
      browserVersion: data.Browser || 'Chrome',
      source: 'port'
    }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export async function discoverChromeEndpoint(preferredPort: number): Promise<CdpEndpoint | null> {
  const direct = await probeCdpPort(preferredPort)
  if (direct) return direct

  for (const filePath of getChromeActivePortPaths()) {
    try {
      if (!fs.existsSync(filePath)) continue
      const lines = fs
        .readFileSync(filePath, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
      const port = Number(lines[0])
      const wsPath = lines[1]
      if (!Number.isFinite(port) || port <= 0) continue
      const probed = await probeCdpPort(port, 1000)
      if (probed) return { ...probed, source: 'active-port' }
      if (wsPath && wsPath.startsWith('/')) {
        return {
          port,
          browserWsUrl: `ws://127.0.0.1:${port}${wsPath}`,
          browserVersion: 'Chrome (Remote Debugging)',
          source: 'active-port'
        }
      }
    } catch {
      // ignore unreadable file
    }
  }

  return null
}

export async function launchDebugChrome(options: {
  port: number
  profileDir?: string
  initialUrl?: string
}): Promise<CdpEndpoint> {
  const existing = await probeCdpPort(options.port, 800)
  if (existing) return existing

  const exe = getDefaultChromeExecutable()
  if (process.platform === 'darwin' && !fs.existsSync(exe)) {
    throw new Error(`未找到 Google Chrome 可执行文件：${exe}`)
  }

  const profileDir =
    options.profileDir && options.profileDir.trim()
      ? options.profileDir.trim().replace(/^~(?=\/|$)/, os.homedir())
      : path.join(os.homedir(), '.orca-chrome-stage-profile')

  fs.mkdirSync(profileDir, { recursive: true })

  const args = [
    `--remote-debugging-port=${options.port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    options.initialUrl || 'about:blank'
  ]

  const child = spawn(exe, args, { detached: true, stdio: 'ignore' })
  child.unref()

  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const endpoint = await probeCdpPort(options.port, 800)
    if (endpoint) return { ...endpoint, source: 'launched' }
    await new Promise((r) => setTimeout(r, 300))
  }

  throw new Error(`已尝试启动 Chrome，但在 10 秒内未检测到 127.0.0.1:${options.port} 响应`)
}

export function stripOrcaTitlePrefix(title: string): string {
  return title.replace(/^(?:✦\s*\[Orca\]\s*|✋\s*\[Orca\]\s*)+/, '')
}

export function buildTabMarkerExpression(mode: 'active' | 'handoff' | 'clear'): string {
  return `(() => {
    const MODE = ${JSON.stringify(mode)};
    const PREFIX_RE = /^(?:✦\\s*\\[Orca\\]\\s*|✋\\s*\\[Orca\\]\\s*)+/;
    const FRAME_ID = '__orca_ai_stage_frame__';
    const w = window;
    const strip = (s) => String(s || '').replace(PREFIX_RE, '');

    if (w.__orcaTitleObs) {
      try { w.__orcaTitleObs.disconnect(); } catch {}
      w.__orcaTitleObs = null;
    }

    if (MODE === 'clear') {
      const clean = strip(document.title);
      if (document.title !== clean) document.title = clean;
      const el = document.getElementById(FRAME_ID);
      if (el) el.remove();
      w.__orcaMarkerMode = null;
      return true;
    }

    const prefix = MODE === 'handoff' ? '✋ [Orca] ' : '✦ [Orca] ';
    w.__orcaMarkerMode = MODE;
    const applyTitle = () => {
      const cur = document.title || '';
      const clean = strip(cur);
      const want = prefix + (clean || location.hostname || 'Tab');
      if (cur !== want) document.title = want;
    };
    applyTitle();

    const titleNode = document.querySelector('title') || document.head;
    if (titleNode && typeof MutationObserver !== 'undefined') {
      const obs = new MutationObserver(() => {
        if (w.__orcaMarkerMode) applyTitle();
      });
      obs.observe(titleNode, { subtree: true, childList: true, characterData: true });
      w.__orcaTitleObs = obs;
    }

    let frame = document.getElementById(FRAME_ID);
    if (!frame && document.documentElement) {
      frame = document.createElement('div');
      frame.id = FRAME_ID;
      frame.style.position = 'fixed';
      frame.style.inset = '0';
      frame.style.pointerEvents = 'none';
      frame.style.zIndex = '2147483647';
      frame.style.transition = 'box-shadow 0.25s ease';
      document.documentElement.appendChild(frame);
    }
    if (frame) {
      frame.style.boxShadow =
        MODE === 'handoff'
          ? 'inset 0 0 0 3px rgba(245, 158, 11, 0.92), inset 0 0 22px rgba(245, 158, 11, 0.32)'
          : 'inset 0 0 0 3px rgba(59, 130, 246, 0.88), inset 0 0 22px rgba(56, 189, 248, 0.28)';
    }
    return true;
  })()`
}

export class CdpPageClient {
  private ws: WebSocket | null = null
  private nextCmdId = 1
  private pending = new Map<number, PendingCall>()
  private callbacks: CdpClientCallbacks
  private streaming = false
  private preset: StreamPreset = 'balanced'
  private devicePreset: DevicePreset = 'auto'
  private lastFrameAt = 0
  private frameTimestamps: number[] = []
  private lastViewport = { width: 1280, height: 800 }
  private requestMeta = new Map<string, { method: string; url: string; startedAt: number }>()
  private snapshotRefsByTab = new Map<string, Map<string, SnapshotElement>>()
  private navSettleWaiters = new Set<() => void>()
  private targetStreamSize: { width: number; height: number } | null = null
  private activeEndpoint: CdpEndpoint | null = null
  private activeTabId: string | null = null
  private extBridge: ChromeExtensionBridge | null = null
  private usingExtension = false

  constructor(callbacks: CdpClientCallbacks) {
    this.callbacks = callbacks
  }

  setExtensionBridge(bridge: ChromeExtensionBridge | null): void {
    this.extBridge = bridge
  }

  useExtensionMode(enabled: boolean): void {
    this.usingExtension = enabled && Boolean(this.extBridge?.connected)
  }

  get isUsingExtension(): boolean {
    return this.usingExtension && Boolean(this.extBridge?.connected)
  }

  get isConnected(): boolean {
    return this.isUsingExtension || this.activeEndpoint !== null
  }

  get isAttached(): boolean {
    if (this.isUsingExtension) return this.activeTabId !== null
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN
  }

  get isStreaming(): boolean {
    return this.streaming
  }

  get endpoint(): CdpEndpoint | null {
    return this.activeEndpoint
  }

  get currentTabId(): string | null {
    return this.activeTabId
  }

  get viewport(): { width: number; height: number } {
    return { ...this.lastViewport }
  }

  get currentDevice(): DevicePreset {
    return this.devicePreset
  }

  getRef(ref: string): SnapshotElement | undefined {
    const key = this.activeTabId || '__default__'
    return this.snapshotRefsByTab.get(key)?.get(ref.startsWith('@') ? ref : `@${ref}`)
  }

  setScreencastTargetSize(width: number, height: number, dpr = 1): void {
    const scale = Math.min(2, Math.max(1, dpr))
    const nextW = Math.max(360, Math.round(width * scale))
    const nextH = Math.max(240, Math.round(height * scale))
    const prev = this.targetStreamSize
    this.targetStreamSize = { width: nextW, height: nextH }
    if (this.streaming && this.isAttached && prev) {
      const dw = Math.abs(nextW - prev.width) / Math.max(1, prev.width)
      const dh = Math.abs(nextH - prev.height) / Math.max(1, prev.height)
      if (dw >= 0.18 || dh >= 0.18) {
        void this.startScreencast(this.preset).catch(() => {})
      }
    }
  }

  waitForNavigationSettle(timeoutMs = 1500): Promise<void> {
    return new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        this.navSettleWaiters.delete(finish)
        resolve()
      }
      const timer = setTimeout(finish, timeoutMs)
      this.navSettleWaiters.add(finish)
    })
  }

  setEndpoint(endpoint: CdpEndpoint | null): void {
    this.activeEndpoint = endpoint
  }

  async listTabs(): Promise<ChromeTabInfo[]> {
    if (this.isUsingExtension && this.extBridge) {
      return await this.extBridge.listTabs()
    }
    if (!this.activeEndpoint) return []
    const res = await fetch(`http://127.0.0.1:${this.activeEndpoint.port}/json/list`)
    if (!res.ok) throw new Error(`读取标签页列表失败 (${res.status})`)
    const targets = (await res.json()) as ChromeTabInfo[]
    return targets
      .filter((t) => t.type === 'page' && !t.url.startsWith('devtools://'))
      .map((t) => {
        const info: ChromeTabInfo = {
          id: t.id,
          title: t.title || t.url || 'Untitled',
          url: t.url || 'about:blank',
          type: t.type
        }
        if (typeof t.faviconUrl === 'string' && t.faviconUrl) info.faviconUrl = t.faviconUrl
        if (typeof t.webSocketDebuggerUrl === 'string' && t.webSocketDebuggerUrl) {
          info.webSocketDebuggerUrl = t.webSocketDebuggerUrl
        }
        return info
      })
  }

  async createTab(url = 'about:blank'): Promise<ChromeTabInfo> {
    if (this.isUsingExtension && this.extBridge) {
      return await this.extBridge.createTab(url)
    }
    if (!this.activeEndpoint) throw new Error('尚未连接 Chrome')
    const targetUrl = encodeURIComponent(url)
    const res = await fetch(`http://127.0.0.1:${this.activeEndpoint.port}/json/new?${targetUrl}`, {
      method: 'PUT'
    }).catch(() => fetch(`http://127.0.0.1:${this.activeEndpoint!.port}/json/new?${targetUrl}`))
    if (!res.ok) throw new Error(`新建标签页失败 (${res.status})`)
    const t = (await res.json()) as ChromeTabInfo
    const info: ChromeTabInfo = {
      id: t.id,
      title: t.title || t.url || 'Untitled',
      url: t.url || 'about:blank',
      type: t.type || 'page'
    }
    if (typeof t.webSocketDebuggerUrl === 'string' && t.webSocketDebuggerUrl) {
      info.webSocketDebuggerUrl = t.webSocketDebuggerUrl
    }
    return info
  }

  async closeTab(tabId: string): Promise<void> {
    if (this.isUsingExtension && this.extBridge) {
      await this.extBridge.closeTab(tabId)
      if (this.activeTabId === tabId) this.resetLocalAttachState()
      return
    }
    if (!this.activeEndpoint) throw new Error('尚未连接 Chrome')
    await fetch(`http://127.0.0.1:${this.activeEndpoint.port}/json/close/${encodeURIComponent(tabId)}`)
    if (this.activeTabId === tabId) {
      this.detach()
    }
  }

  async attachToTab(
    tab: ChromeTabInfo,
    preset: StreamPreset = this.preset,
    options?: { startStream?: boolean }
  ): Promise<void> {
    this.preset = preset

    if (this.isUsingExtension && this.extBridge) {
      // Do NOT send an unawaited detachTab() here: background.js's attachTab()
      // serially detaches the previous tab before attaching the new one.
      this.resetLocalAttachState()
      await this.extBridge.attachTab(tab.id)
      this.activeTabId = tab.id
    } else {
      this.detach()
      if (!tab.webSocketDebuggerUrl) {
        throw new Error('该标签页未提供 WebSocket 调试地址，可能已被其他 DevTools 占用')
      }

      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(tab.webSocketDebuggerUrl!)
        const timer = setTimeout(() => {
          ws.close()
          reject(new Error('连接 Chrome 标签页 WebSocket 超时'))
        }, 6000)

        ws.addEventListener('open', () => {
          clearTimeout(timer)
          this.ws = ws
          this.activeTabId = tab.id
          resolve()
        })

        ws.addEventListener('error', () => {
          clearTimeout(timer)
          reject(new Error('无法建立 Chrome CDP WebSocket 连接'))
        })

        ws.addEventListener('message', (ev) => {
          this.handleMessage(String(ev.data))
        })

        ws.addEventListener('close', () => {
          if (this.ws === ws) {
            this.ws = null
            this.streaming = false
            this.rejectAllPending(new Error('Chrome 标签页连接已断开'))
            this.callbacks.onDisconnected('tab_closed')
          }
        })
      })
    }

    await Promise.allSettled([
      this.send('Page.enable'),
      this.send('Runtime.enable'),
      this.send('Network.enable'),
      this.send('Log.enable')
    ])

    if (this.devicePreset !== 'auto') {
      await this.setDevicePreset(this.devicePreset).catch(() => {})
    }
    await this.refreshViewportMetrics()
    if (options?.startStream !== false) {
      await this.startScreencast(preset)
    }
  }

  private resetLocalAttachState(): void {
    this.streaming = false
    this.activeTabId = null
    this.frameTimestamps = []
    this.requestMeta.clear()
    if (this.ws) {
      const old = this.ws
      this.ws = null
      try {
        old.close()
      } catch {
        // ignore
      }
    }
    this.rejectAllPending(new Error('已断开标签页连接'))
  }

  handleExternalDetach(): void {
    this.resetLocalAttachState()
  }

  detach(): void {
    const wasExt = this.isUsingExtension
    this.resetLocalAttachState()
    if (wasExt && this.extBridge) {
      void this.extBridge.detachTab()
    }
  }

  disconnectAll(): void {
    this.detach()
    this.usingExtension = false
    this.activeEndpoint = null
  }

  handleExternalCdpEvent(method: string, params: Record<string, unknown>): void {
    this.dispatchCdpEvent(method, params)
  }

  async setDevicePreset(device: DevicePreset): Promise<{ width: number; height: number }> {
    this.devicePreset = device
    if (!this.isAttached) return this.lastViewport
    if (device === 'auto') {
      await this.send('Emulation.clearDeviceMetricsOverride').catch(() => {})
      await this.send('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => {})
    } else {
      const spec = DEVICE_PRESETS[device]
      await this.send('Emulation.setDeviceMetricsOverride', {
        width: spec.width,
        height: spec.height,
        deviceScaleFactor: spec.deviceScaleFactor,
        mobile: spec.mobile
      })
      await this.send('Emulation.setTouchEmulationEnabled', { enabled: spec.mobile }).catch(() => {})
      this.lastViewport = { width: spec.width, height: spec.height }
    }
    await this.refreshViewportMetrics()
    await this.startScreencast(this.preset)
    return this.lastViewport
  }

  scheduleBootstrapFrame(delayMs = 140): void {
    const tabAtStart = this.activeTabId
    if (!tabAtStart) return
    const cfg = STREAM_PRESETS[this.preset]
    const sentAtStart = this.lastFrameAt
    setTimeout(() => {
      if (!this.streaming || !this.isAttached || this.activeTabId !== tabAtStart) return
      if (this.lastFrameAt > sentAtStart) return
      const trySnap = async (q: number): Promise<string | null> => {
        const res = (await this.send('Page.captureScreenshot', { format: 'jpeg', quality: q })) as { data?: string }
        return res?.data || null
      }
      void trySnap(Math.min(52, cfg.quality))
        .then(async (data) => {
          if (!data || this.activeTabId !== tabAtStart) return
          let finalData = data
          if (finalData.length > MAX_FRAME_BASE64_BYTES) {
            const smaller = await trySnap(32).catch(() => null)
            if (!smaller || smaller.length > MAX_FRAME_BASE64_BYTES) return
            finalData = smaller
          }
          const now = Date.now()
          this.lastFrameAt = now
          this.callbacks.onFrame({
            tabId: tabAtStart,
            data: finalData,
            width: this.lastViewport.width,
            height: this.lastViewport.height,
            fps: 1,
            timestamp: now
          })
        })
        .catch(() => {})
    }, delayMs)
  }

  async startScreencast(preset: StreamPreset): Promise<void> {
    this.preset = preset
    if (!this.isAttached) return
    const cfg = STREAM_PRESETS[preset]
    if (this.streaming) {
      try {
        await this.send('Page.stopScreencast')
      } catch {
        // ignore if not started
      }
    }
    const maxWidth = this.targetStreamSize
      ? Math.min(cfg.maxWidth, Math.max(420, this.targetStreamSize.width))
      : cfg.maxWidth
    const maxHeight = this.targetStreamSize
      ? Math.min(cfg.maxHeight, Math.max(280, this.targetStreamSize.height))
      : cfg.maxHeight
    this.lastFrameAt = 0
    await this.send('Page.startScreencast', {
      format: 'jpeg',
      quality: cfg.quality,
      maxWidth,
      maxHeight,
      everyNthFrame: 1
    })
    this.streaming = true
    this.scheduleBootstrapFrame(140)
  }

  async stopScreencast(): Promise<void> {
    this.streaming = false
    if (!this.isAttached) return
    await this.send('Page.stopScreencast').catch(() => {})
  }

  async refreshViewportMetrics(): Promise<{ width: number; height: number }> {
    if (!this.isAttached) return this.lastViewport
    try {
      const metrics = (await this.send('Page.getLayoutMetrics')) as {
        cssVisualViewport?: { clientWidth?: number; clientHeight?: number }
        layoutViewport?: { clientWidth?: number; clientHeight?: number }
      }
      const w = Math.round(
        metrics.cssVisualViewport?.clientWidth || metrics.layoutViewport?.clientWidth || 1280
      )
      const h = Math.round(
        metrics.cssVisualViewport?.clientHeight || metrics.layoutViewport?.clientHeight || 800
      )
      if (w > 0 && h > 0) this.lastViewport = { width: w, height: h }
    } catch {
      // keep previous metrics
    }
    return this.lastViewport
  }

  async send(method: string, params?: Record<string, unknown>, timeoutMs = 15_000): Promise<unknown> {
    if (this.isUsingExtension && this.extBridge) {
      return await this.extBridge.sendCdp(this.activeTabId, method, params)
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('未连接到 Chrome 标签页')
    }
    const id = this.nextCmdId++
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP 命令超时: ${method}`))
      }, timeoutMs)

      this.pending.set(id, { resolve, reject, timer })
      this.ws!.send(JSON.stringify({ id, method, params: params || {} }))
    })
  }

  async navigate(url: string): Promise<{ url: string }> {
    let normalized = url.trim()
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(normalized)) {
      normalized =
        normalized.includes('.') || normalized.startsWith('localhost')
          ? `https://${normalized}`
          : `https://www.google.com/search?q=${encodeURIComponent(normalized)}`
    }
    await this.send('Page.navigate', { url: normalized })
    return { url: normalized }
  }

  async history(direction: 'back' | 'forward'): Promise<void> {
    const res = (await this.send('Page.getNavigationHistory')) as {
      currentIndex: number
      entries: { id: number }[]
    }
    const nextIdx = direction === 'back' ? res.currentIndex - 1 : res.currentIndex + 1
    if (nextIdx >= 0 && nextIdx < res.entries.length) {
      await this.send('Page.navigateToHistoryEntry', { entryId: res.entries[nextIdx].id })
    }
  }

  async reload(): Promise<void> {
    await this.send('Page.reload')
  }

  async setTabVisualMarker(mode: 'active' | 'handoff' | 'clear'): Promise<void> {
    if (!this.isAttached) return
    await this.evalJs(buildTabMarkerExpression(mode)).catch(() => {})
  }

  async setTabVisualMarkerOnTab(tab: ChromeTabInfo, mode: 'active' | 'handoff' | 'clear'): Promise<void> {
    if (tab.id === this.activeTabId && this.isAttached) {
      await this.setTabVisualMarker(mode)
      return
    }
    if (this.isUsingExtension && this.extBridge) {
      await this.extBridge
        .sendCdp(tab.id, 'Runtime.evaluate', {
          expression: buildTabMarkerExpression(mode),
          returnByValue: true
        })
        .catch(() => {})
      return
    }
    if (!tab.webSocketDebuggerUrl) return
    await new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        resolve()
      }
      const timer = setTimeout(done, 2000)
      try {
        const ws = new WebSocket(tab.webSocketDebuggerUrl!)
        ws.addEventListener('open', () => {
          ws.send(
            JSON.stringify({
              id: 1,
              method: 'Runtime.evaluate',
              params: { expression: buildTabMarkerExpression(mode), returnByValue: true }
            })
          )
        })
        ws.addEventListener('message', () => {
          clearTimeout(timer)
          try {
            ws.close()
          } catch {
            // ignore
          }
          done()
        })
        ws.addEventListener('error', () => {
          clearTimeout(timer)
          done()
        })
      } catch {
        clearTimeout(timer)
        done()
      }
    })
  }

  async dispatchMouse(input: {
    type: 'mousePressed' | 'mouseReleased' | 'mouseMoved'
    x: number
    y: number
    button?: 'left' | 'right' | 'middle' | 'none'
    buttons?: number
    clickCount?: number
  }): Promise<void> {
    await this.send('Input.dispatchMouseEvent', {
      type: input.type,
      x: Math.round(input.x),
      y: Math.round(input.y),
      button: input.button || (input.type === 'mouseMoved' ? 'none' : 'left'),
      ...(typeof input.buttons === 'number' ? { buttons: input.buttons } : {}),
      clickCount: input.clickCount ?? (input.type === 'mouseMoved' ? 0 : 1)
    })
  }

  async clickAt(x: number, y: number, clickCount = 1): Promise<void> {
    await this.dispatchMouse({ type: 'mouseMoved', x, y, button: 'none', clickCount: 0 })
    await this.dispatchMouse({ type: 'mousePressed', x, y, button: 'left', clickCount })
    await this.dispatchMouse({ type: 'mouseReleased', x, y, button: 'left', clickCount })
  }

  async dispatchWheel(x: number, y: number, deltaX: number, deltaY: number): Promise<void> {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: Math.round(x),
      y: Math.round(y),
      deltaX: Math.round(deltaX),
      deltaY: Math.round(deltaY)
    })
  }

  async dispatchKey(input: {
    type: 'keyDown' | 'keyUp'
    key: string
    code?: string
    text?: string
    windowsVirtualKeyCode?: number
    modifiers?: number
    commands?: string[]
  }): Promise<void> {
    await this.send('Input.dispatchKeyEvent', {
      type: input.type,
      key: input.key,
      code: input.code,
      text: input.text,
      windowsVirtualKeyCode: input.windowsVirtualKeyCode,
      modifiers: input.modifiers || 0,
      ...(input.commands && input.commands.length > 0 ? { commands: input.commands } : {})
    })
  }

  async pressNamedKey(key: string, modifiers = 0): Promise<void> {
    const map: Record<string, { code: string; vk: number; text?: string }> = {
      Enter: { code: 'Enter', vk: 13, text: '\r' },
      Return: { code: 'Enter', vk: 13, text: '\r' },
      Tab: { code: 'Tab', vk: 9 },
      Escape: { code: 'Escape', vk: 27 },
      Backspace: { code: 'Backspace', vk: 8 },
      Delete: { code: 'Delete', vk: 46 },
      Home: { code: 'Home', vk: 36 },
      End: { code: 'End', vk: 35 },
      PageUp: { code: 'PageUp', vk: 33 },
      PageDown: { code: 'PageDown', vk: 34 },
      ArrowDown: { code: 'ArrowDown', vk: 40 },
      ArrowUp: { code: 'ArrowUp', vk: 38 },
      ArrowLeft: { code: 'ArrowLeft', vk: 37 },
      ArrowRight: { code: 'ArrowRight', vk: 39 },
      Space: { code: 'Space', vk: 32, text: ' ' }
    }
    const isSingleAsciiLetter = key.length === 1 && /^[a-zA-Z]$/.test(key)
    const info = map[key] || {
      code: isSingleAsciiLetter ? `Key${key.toUpperCase()}` : key,
      vk: key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0
    }
    const resolvedKey = key === 'Return' ? 'Enter' : key === 'Space' ? ' ' : key

    // On macOS, Chromium requires explicit CDP editing commands for Cmd+A/C/X/Z shortcuts.
    let commands: string[] | undefined
    if (process.platform === 'darwin' && (modifiers & 4) !== 0) {
      const lower = key.toLowerCase()
      const shift = (modifiers & 8) !== 0
      if (lower === 'a') commands = ['selectAll']
      else if (lower === 'c') commands = ['copy']
      else if (lower === 'x') commands = ['cut']
      else if (lower === 'z') commands = [shift ? 'redo' : 'undo']
    }

    await this.dispatchKey({
      type: 'keyDown',
      key: resolvedKey,
      code: info.code,
      windowsVirtualKeyCode: info.vk,
      modifiers,
      commands,
      text: modifiers ? undefined : info.text
    })
    await this.dispatchKey({
      type: 'keyUp',
      key: resolvedKey,
      code: info.code,
      windowsVirtualKeyCode: info.vk,
      modifiers
    })
  }

  async insertText(text: string): Promise<void> {
    await this.send('Input.insertText', { text })
  }

  async evalJs<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true
    })) as {
      result?: { value?: T; description?: string }
      exceptionDetails?: { text?: string; exception?: { description?: string } }
    }
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS 执行异常'
      )
    }
    return res.result?.value as T
  }

  async getPageSnapshot(maxElements = 80): Promise<PageSnapshot> {
    await this.refreshViewportMetrics()
    const limit = Math.max(10, Math.min(200, maxElements))
    const snapshot = await this.evalJs<PageSnapshot>(`(() => {
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      const interactiveSel = 'a,button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="textbox"],[contenteditable="true"],[onclick]';
      const elements = [];
      let idx = 1;
      const seen = new Set();

      // 1. Thoroughly clear stale data-orca-ref across all roots (even past element limit) using TreeWalker
      const clearAllRefs = (root, depth) => {
        if (!root || depth > 4) return;
        try {
          root.querySelectorAll('[data-orca-ref]').forEach((el) => el.removeAttribute('data-orca-ref'));
        } catch {}
        const doc = root.ownerDocument || root;
        if (!doc?.createTreeWalker) return;
        const tw = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
        let cur = tw.nextNode();
        while (cur) {
          if (cur.shadowRoot) clearAllRefs(cur.shadowRoot, depth + 1);
          if (cur.tagName === 'IFRAME') {
            try { if (cur.contentDocument) clearAllRefs(cur.contentDocument, depth + 1); } catch {}
          }
          cur = tw.nextNode();
        }
      };
      clearAllRefs(document, 0);

      // 2. Fast C++ querySelectorAll(interactiveSel) per root + TreeWalker only for shadowRoot/iframe descent
      const walkRoot = (root, offX, offY, depth) => {
        if (!root || depth > 4 || elements.length >= ${limit}) return;
        let interactive = [];
        try {
          interactive = Array.from(root.querySelectorAll(interactiveSel));
        } catch {}
        for (const el of interactive) {
          if (elements.length >= ${limit}) break;
          if (seen.has(el)) continue;
          seen.add(el);
          const rect = el.getBoundingClientRect();
          if (rect.width < 4 || rect.height < 4) continue;
          const left = rect.left + offX;
          const top = rect.top + offY;
          const right = left + rect.width;
          const bottom = top + rect.height;
          if (bottom < 0 || top > vh || right < 0 || left > vw) continue;
          const win = el.ownerDocument?.defaultView || window;
          const style = win.getComputedStyle(el);
          if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue;
          const ref = '@e' + (idx++);
          try { el.setAttribute('data-orca-ref', ref); } catch {}
          const label = (
            el.getAttribute('aria-label') ||
            el.getAttribute('placeholder') ||
            el.getAttribute('title') ||
            (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim() ||
            el.getAttribute('name') ||
            ''
          ).slice(0, 80);
          const tag = el.tagName.toLowerCase();
          const role = el.getAttribute('role') || tag;
          const item = {
            ref,
            tag,
            role,
            name: label || tag,
            x: Math.round(left + rect.width / 2),
            y: Math.round(top + rect.height / 2),
            width: Math.round(rect.width),
            height: Math.round(rect.height)
          };
          if (tag === 'input' || tag === 'textarea' || tag === 'select') {
            item.type = el.getAttribute('type') || tag;
            if (item.type !== 'password') item.value = String(el.value || '').slice(0, 80);
          }
          if (tag === 'a' && el.getAttribute('href')) {
            item.href = String(el.getAttribute('href')).slice(0, 120);
          }
          elements.push(item);
        }
        if (elements.length >= ${limit}) return;
        const doc = root.ownerDocument || root;
        if (!doc?.createTreeWalker) return;
        const tw = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
        let cur = tw.nextNode();
        while (cur && elements.length < ${limit}) {
          if (cur.shadowRoot) {
            walkRoot(cur.shadowRoot, offX, offY, depth + 1);
          }
          if (cur.tagName === 'IFRAME') {
            try {
              const childDoc = cur.contentDocument;
              if (childDoc) {
                const fr = cur.getBoundingClientRect();
                if (fr.width >= 8 && fr.height >= 8) {
                  walkRoot(childDoc, offX + fr.left, offY + fr.top, depth + 1);
                }
              }
            } catch {}
          }
          cur = tw.nextNode();
        }
      };

      walkRoot(document, 0, 0, 0);
      const textPreview = (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 1200);
      return {
        url: location.href,
        title: document.title || location.href,
        viewport: { width: vw, height: vh },
        elements,
        textPreview
      };
    })()`)

    snapshot.title = stripOrcaTitlePrefix(snapshot.title || '')
    const tabKey = this.activeTabId || '__default__'
    const map = new Map<string, SnapshotElement>()
    for (const el of snapshot.elements || []) {
      map.set(el.ref, el)
    }
    this.snapshotRefsByTab.set(tabKey, map)
    if (this.snapshotRefsByTab.size > 16) {
      const oldest = this.snapshotRefsByTab.keys().next().value
      if (oldest && oldest !== tabKey) this.snapshotRefsByTab.delete(oldest)
    }
    this.lastViewport = snapshot.viewport
    return snapshot
  }

  async resolveTargetPoint(target: {
    ref?: string
    selector?: string
    x?: number
    y?: number
  }): Promise<{
    x: number
    y: number
    label: string
    isPassword?: boolean
    box?: { x: number; y: number; width: number; height: number }
  }> {
    if (typeof target.x === 'number' && typeof target.y === 'number') {
      return { x: target.x, y: target.y, label: `(${Math.round(target.x)}, ${Math.round(target.y)})` }
    }
    const buildResolveScript = (cssSelector: string, suffixLabel: string) => `(() => {
      const sel = ${JSON.stringify(cssSelector)};
      const findInRoot = (root, iframeChain, depth) => {
        if (!root || depth > 4) return null;
        try {
          const direct = root.querySelector(sel);
          if (direct) return { el: direct, iframeChain };
        } catch {}
        const doc = root.ownerDocument || root;
        if (!doc?.createTreeWalker) return null;
        const tw = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
        let cur = tw.nextNode();
        while (cur) {
          if (cur.shadowRoot) {
            const hit = findInRoot(cur.shadowRoot, iframeChain, depth + 1);
            if (hit) return hit;
          }
          if (cur.tagName === 'IFRAME') {
            try {
              if (cur.contentDocument) {
                const hit = findInRoot(cur.contentDocument, iframeChain.concat(cur), depth + 1);
                if (hit) return hit;
              }
            } catch {}
          }
          cur = tw.nextNode();
        }
        return null;
      };
      const hit = findInRoot(document, [], 0);
      if (!hit) return null;
      const { el, iframeChain } = hit;
      // Scroll element into view FIRST, then recompute ALL enclosing iframe rects + element rect!
      try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
      let offX = 0, offY = 0;
      for (const ifr of iframeChain) {
        const fr = ifr.getBoundingClientRect();
        offX += fr.left;
        offY += fr.top;
      }
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return null;
      const left = r.left + offX;
      const top = r.top + offY;
      const txt = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.innerText || el.tagName).trim().slice(0, 40);
      const isPassword = el.tagName === 'INPUT' && String(el.getAttribute('type') || '').toLowerCase() === 'password';
      return {
        x: Math.round(left + r.width / 2),
        y: Math.round(top + r.height / 2),
        label: (txt || el.tagName.toLowerCase()) + ${JSON.stringify(suffixLabel)},
        isPassword,
        box: { x: Math.round(left), y: Math.round(top), width: Math.round(r.width), height: Math.round(r.height) }
      };
    })()`

    if (target.ref) {
      const normalized = target.ref.startsWith('@') ? target.ref : `@${target.ref}`
      const escapedRef = normalized.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
      const live = await this.evalJs<{
        x: number
        y: number
        label: string
        isPassword: boolean
        box: { x: number; y: number; width: number; height: number }
      } | null>(buildResolveScript(`[data-orca-ref="${escapedRef}"]`, ` (${normalized})`)).catch(() => null)

      if (live) return live

      const tabKey = this.activeTabId || '__default__'
      const found = this.snapshotRefsByTab.get(tabKey)?.get(normalized)
      if (!found) {
        throw new Error(`未找到元素引用 ${normalized}，请先调用 chrome_snapshot 获取最新页面元素`)
      }
      return {
        x: found.x,
        y: found.y,
        label: `${found.name} (${normalized})`,
        isPassword: found.type === 'password',
        box: {
          x: Math.max(0, Math.round(found.x - found.width / 2)),
          y: Math.max(0, Math.round(found.y - found.height / 2)),
          width: found.width,
          height: found.height
        }
      }
    }
    if (target.selector) {
      const found = await this.evalJs<{
        x: number
        y: number
        label: string
        isPassword: boolean
        box: { x: number; y: number; width: number; height: number }
      } | null>(buildResolveScript(target.selector, ''))
      if (!found) throw new Error(`未匹配到选择器: ${target.selector}`)
      return found
    }
    throw new Error('请提供 ref、selector 或 (x, y) 坐标')
  }

  async inspectAt(x: number, y: number): Promise<InspectResult | null> {
    const raw = await this.evalJs<InspectResult | null>(`(() => {
      const el = document.elementFromPoint(${Math.round(x)}, ${Math.round(y)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const tag = el.tagName.toLowerCase();
      let selector = tag;
      if (el.id) selector = '#' + CSS.escape(el.id);
      else if (el.getAttribute('data-testid')) selector = '[data-testid="' + el.getAttribute('data-testid') + '"]';
      else if (el.classList && el.classList.length > 0) {
        selector = tag + '.' + Array.from(el.classList).slice(0, 3).map((c) => CSS.escape(c)).join('.');
      }
      const res = {
        tag,
        selector,
        id: el.id || '',
        classes: Array.from(el.classList || []).join(' '),
        text: (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120),
        rect: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }
      };
      const href = el.getAttribute('href');
      if (href) res.href = href;
      return res;
    })()`)
    return raw
  }

  async captureScreenshotPng(): Promise<string> {
    const res = (await this.send('Page.captureScreenshot', { format: 'png' })) as { data: string }
    return res.data
  }

  private rejectAllPending(err: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(err)
    }
    this.pending.clear()
  }

  private handleMessage(raw: string): void {
    let msg: {
      id?: number
      method?: string
      params?: Record<string, unknown>
      result?: unknown
      error?: { message?: string }
    }
    try {
      msg = JSON.parse(raw)
    } catch {
      return
    }

    if (typeof msg.id === 'number') {
      const pending = this.pending.get(msg.id)
      if (!pending) return
      this.pending.delete(msg.id)
      clearTimeout(pending.timer)
      if (msg.error) {
        pending.reject(new Error(msg.error.message || 'CDP error'))
      } else {
        pending.resolve(msg.result)
      }
      return
    }

    if (!msg.method) return
    this.dispatchCdpEvent(msg.method, msg.params || {})
  }

  private dispatchCdpEvent(method: string, p: Record<string, unknown>): void {
    if (method === 'Page.screencastFrame') {
      const sessionId = Number(p.sessionId)
      const data = String(p.data || '')
      const meta = (p.metadata || {}) as { deviceWidth?: number; deviceHeight?: number }
      void this.send('Page.screencastFrameAck', { sessionId }).catch(() => {})

      const now = Date.now()
      const minInterval = STREAM_PRESETS[this.preset].minFrameIntervalMs
      if (now - this.lastFrameAt < minInterval) return
      if (data.length === 0 || data.length > MAX_FRAME_BASE64_BYTES) return
      this.lastFrameAt = now

      this.frameTimestamps.push(now)
      const cutoff = now - 2000
      while (this.frameTimestamps.length > 0 && this.frameTimestamps[0] < cutoff) {
        this.frameTimestamps.shift()
      }
      const fps = Math.max(1, Math.round(this.frameTimestamps.length / 2))

      const width = Math.round(meta.deviceWidth || this.lastViewport.width)
      const height = Math.round(meta.deviceHeight || this.lastViewport.height)
      if (width > 0 && height > 0) this.lastViewport = { width, height }
      this.callbacks.onFrame({
        ...(this.activeTabId ? { tabId: this.activeTabId } : {}),
        data,
        width,
        height,
        fps,
        timestamp: now
      })
      return
    }

    if (method === 'Page.frameNavigated') {
      const frame = p.frame as { parentId?: string; url?: string } | undefined
      if (frame && !frame.parentId && frame.url) {
        this.callbacks.onNavigation(frame.url, '')
        if (this.streaming) {
          this.scheduleBootstrapFrame(240)
        }
      }
      return
    }

    if (
      method === 'Page.domContentEventFired' ||
      method === 'Page.loadEventFired' ||
      method === 'Page.navigatedWithinDocument'
    ) {
      for (const fn of [...this.navSettleWaiters]) {
        try {
          fn()
        } catch {
          // ignore
        }
      }
      if (method === 'Page.navigatedWithinDocument' && typeof p.url === 'string' && p.url) {
        this.callbacks.onNavigation(p.url, '')
      } else {
        this.callbacks.onPageLoaded?.()
      }
      if (this.streaming) {
        this.scheduleBootstrapFrame(120)
      }
      return
    }

    if (method === 'Runtime.consoleAPICalled') {
      const type = String(p.type || 'log')
      const args = (p.args as { value?: unknown; description?: string }[] | undefined) || []
      const text = args
        .map((a) => (a.value !== undefined ? String(a.value) : a.description || ''))
        .join(' ')
        .slice(0, 400)
      const level =
        type === 'error'
          ? 'error'
          : type === 'warning' || type === 'warn'
            ? 'warning'
            : type === 'info'
              ? 'info'
              : type === 'debug'
                ? 'debug'
                : 'log'
      this.callbacks.onConsole({ id: nextId('con'), level, text, timestamp: Date.now() })
      return
    }

    if (method === 'Runtime.exceptionThrown') {
      const details = (p.exceptionDetails || {}) as {
        text?: string
        exception?: { description?: string }
      }
      const text = (details.exception?.description || details.text || 'Uncaught exception').slice(0, 400)
      this.callbacks.onConsole({ id: nextId('con'), level: 'error', text, timestamp: Date.now() })
      return
    }

    if (method === 'Network.requestWillBeSent') {
      const reqId = String(p.requestId || '')
      const req = (p.request || {}) as { method?: string; url?: string }
      if (reqId && req.url) {
        this.requestMeta.set(reqId, { method: req.method || 'GET', url: req.url, startedAt: Date.now() })
        if (this.requestMeta.size > 300) {
          const firstKey = this.requestMeta.keys().next().value
          if (firstKey) this.requestMeta.delete(firstKey)
        }
      }
      return
    }

    if (method === 'Network.responseReceived') {
      const reqId = String(p.requestId || '')
      const resp = (p.response || {}) as { status?: number; statusText?: string; url?: string }
      if (typeof resp.status === 'number' && resp.status >= 400) {
        const meta = this.requestMeta.get(reqId)
        const entry: NetworkErrorEntry = {
          id: nextId('net'),
          method: meta?.method || 'GET',
          status: resp.status,
          url: (resp.url || meta?.url || '').slice(0, 260),
          reason: resp.statusText || `HTTP ${resp.status}`,
          timestamp: Date.now()
        }
        if (meta?.startedAt) entry.durationMs = Math.max(0, Date.now() - meta.startedAt)
        this.callbacks.onNetworkError(entry)
      }
      return
    }

    if (method === 'Network.loadingFailed') {
      const reqId = String(p.requestId || '')
      const meta = this.requestMeta.get(reqId)
      const reason = String(p.errorText || 'Network error')
      if (reason === 'net::ERR_ABORTED') return
      const entry: NetworkErrorEntry = {
        id: nextId('net'),
        method: meta?.method || 'GET',
        status: 'ERR',
        url: (meta?.url || '').slice(0, 260),
        reason,
        timestamp: Date.now()
      }
      if (meta?.startedAt) entry.durationMs = Math.max(0, Date.now() - meta.startedAt)
      this.callbacks.onNetworkError(entry)
    }
  }
}
