import type { ChromeTabInfo } from './protocol'
import type { SimpleWsClient } from './ws-server'

type PendingReq = {
  resolve: (val: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export interface ExtensionBridgeCallbacks {
  onConnected: (info: {
    browserVersion: string
    extVersion: string
    hasScripting: boolean
    tabs: ChromeTabInfo[]
  }) => void
  onDisconnected: () => void
  onTabsChanged: (tabs: ChromeTabInfo[]) => void
  onFocusTab: (tabId: string) => void
  onCdpEvent: (tabId: string, method: string, params: Record<string, unknown>) => void
  onTabDetached: (tabId: string, reason: string) => void
}

export class ChromeExtensionBridge {
  private client: SimpleWsClient | null = null
  private pending = new Map<string, PendingReq>()
  private seq = 1
  private callbacks: ExtensionBridgeCallbacks
  private version = 'Chrome (MV3 扩展)'
  private _extVersion = ''
  private _hasScripting = false

  constructor(callbacks: ExtensionBridgeCallbacks) {
    this.callbacks = callbacks
  }

  get connected(): boolean {
    return this.client !== null && this.client.open
  }

  get browserVersion(): string {
    return this.version
  }

  get extVersion(): string {
    return this._extVersion
  }

  get hasScripting(): boolean {
    return this._hasScripting
  }

  attachSocket(ws: SimpleWsClient): void {
    if (this.client && this.client !== ws) {
      this.client.close()
    }
    this.client = ws

    ws.onMessage((raw) => {
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(raw) as Record<string, unknown>
      } catch {
        return
      }
      const type = String(msg.type || '')
      if (type === 'hello') {
        this.version = String(msg.browserVersion || 'Chrome (MV3 扩展)')
        this._extVersion = typeof msg.extVersion === 'string' ? msg.extVersion : ''
        const caps =
          msg.capabilities && typeof msg.capabilities === 'object'
            ? (msg.capabilities as Record<string, unknown>)
            : null
        this._hasScripting = Boolean(caps?.scripting)
        const tabs = Array.isArray(msg.tabs) ? (msg.tabs as ChromeTabInfo[]) : []
        this.callbacks.onConnected({
          browserVersion: this.version,
          extVersion: this._extVersion,
          hasScripting: this._hasScripting,
          tabs
        })
        return
      }
      if (type === 'reply') {
        const reqId = String(msg.reqId || '')
        const p = this.pending.get(reqId)
        if (!p) return
        this.pending.delete(reqId)
        clearTimeout(p.timer)
        if (msg.ok) p.resolve(msg.result)
        else p.reject(new Error(String(msg.error || 'Extension error')))
        return
      }
      if (type === 'cdp_event') {
        this.callbacks.onCdpEvent(
          String(msg.tabId || ''),
          String(msg.method || ''),
          (msg.params as Record<string, unknown>) || {}
        )
        return
      }
      if (type === 'tabs_changed' && Array.isArray(msg.tabs)) {
        this.callbacks.onTabsChanged(msg.tabs as ChromeTabInfo[])
        return
      }
      if (type === 'focus_tab' && typeof msg.tabId === 'string') {
        this.callbacks.onFocusTab(msg.tabId)
        return
      }
      if (type === 'detached') {
        this.callbacks.onTabDetached(String(msg.tabId || ''), String(msg.reason || 'detached'))
      }
    })

    ws.onClose(() => {
      if (this.client === ws) {
        this.client = null
        this._extVersion = ''
        this._hasScripting = false
        for (const [, p] of this.pending) {
          clearTimeout(p.timer)
          p.reject(new Error('Chrome 扩展连接已断开'))
        }
        this.pending.clear()
        this.callbacks.onDisconnected()
      }
    })
  }

  async request<T = unknown>(payload: Record<string, unknown>, timeoutMs = 15_000): Promise<T> {
    if (!this.client || !this.client.open) {
      throw new Error('Chrome 扩展未连接')
    }
    const reqId = `ext_${this.seq++}`
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId)
        reject(new Error(`Chrome 扩展请求超时: ${String(payload.action || payload.method || '')}`))
      }, timeoutMs)
      this.pending.set(reqId, { resolve: resolve as (v: unknown) => void, reject, timer })
      this.client!.sendJson({ ...payload, reqId })
    })
  }

  async listTabs(): Promise<ChromeTabInfo[]> {
    const res = await this.request<{ tabs: ChromeTabInfo[] }>({ action: 'listTabs' })
    return res.tabs || []
  }

  async createTab(url: string): Promise<ChromeTabInfo> {
    const res = await this.request<{ tab: ChromeTabInfo }>({ action: 'createTab', url })
    return res.tab
  }

  async closeTab(tabId: string): Promise<void> {
    await this.request({ action: 'closeTab', tabId })
  }

  async attachTab(tabId: string): Promise<void> {
    await this.request({ action: 'attachTab', tabId })
  }

  async focusTab(tabId: string): Promise<void> {
    await this.request({ action: 'focusTab', tabId })
  }

  async setTabGroup(tabIds: string[], mode: 'active' | 'handoff' | 'clear'): Promise<void> {
    if (!this.connected || tabIds.length === 0) return
    await this.request({ action: 'setTabGroup', tabIds, mode }, 4000).catch(() => {})
  }

  async setTabMarkers(tabIds: string[], mode: 'active' | 'handoff' | 'clear'): Promise<boolean> {
    if (!this.connected || tabIds.length === 0) return false
    try {
      const res = (await this.request({ action: 'setTabMarker', tabIds, mode }, 4000)) as { ok?: boolean }
      return Boolean(res?.ok)
    } catch {
      return false
    }
  }

  async detachTab(): Promise<void> {
    if (!this.connected) return
    await this.request({ action: 'detachTab' }).catch(() => {})
  }

  async sendCdp(tabId: string | null, method: string, params?: Record<string, unknown>): Promise<unknown> {
    return await this.request({ action: 'cdp', tabId, method, params: params || {} })
  }

  close(): void {
    if (this.client) {
      this.client.close()
      this.client = null
    }
  }
}
