import {
  matchChromeProfile,
  type ChromeProfileInfo,
  type FrontmostChromeWindow
} from './chrome-profiles'
import type { ChromeTabInfo, ConnectedProfileSummary } from './protocol'
import type { SimpleWsClient } from './ws-server'

type PendingReq = {
  resolve: (val: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export interface ExtensionProfileHint {
  profileDir: string | null
  profileName: string
  email?: string
  gaiaId?: string
}

export interface ExtensionClientInfo {
  id: string
  connId: string
  clientId: string
  browserVersion: string
  extVersion: string
  hasScripting: boolean
  supportsMultiProfile: boolean
  supportsMultiTab: boolean
  supportsNativeHost: boolean
  supportsSyncTabUi: boolean
  transport: 'native' | 'websocket'
  needsRefresh: boolean
  email: string
  gaiaId: string
  customLabel: string
  profileDir: string | null
  profileName: string
  windowIds: number[]
  focusedWindowId: number | null
  hasFocusedWindow: boolean
  lastFocusedAt: number
  lastActiveAt: number
  connectedAt: number
  tabs: ChromeTabInfo[]
}

interface InternalClient extends ExtensionClientInfo {
  ws: SimpleWsClient
  helloReceived: boolean
  pending: Map<string, PendingReq>
}

type ClientWaiter = {
  predicate: (client: ExtensionClientInfo) => boolean
  resolve: (client: ExtensionClientInfo | null) => void
  timer: ReturnType<typeof setTimeout>
}

export interface ExtensionBridgeCallbacks {
  expectedExtVersion?: string
  resolveProfile?: (info: {
    email: string
    gaiaId: string
    clientId: string
    customLabel?: string
    tabs: ChromeTabInfo[]
  }) => ExtensionProfileHint | null
  onConnected: (info: {
    browserVersion: string
    extVersion: string
    hasScripting: boolean
    tabs: ChromeTabInfo[]
    client: ExtensionClientInfo
  }) => void
  onDisconnected: () => void
  onClientDisconnected?: (disconnected: ExtensionClientInfo, nextActive: ExtensionClientInfo | null) => void
  onClientFocusChanged?: (client: ExtensionClientInfo) => void
  onTabsChanged: (tabs: ChromeTabInfo[], client: ExtensionClientInfo) => void
  onFocusTab: (tabId: string, client: ExtensionClientInfo) => void
  onCdpEvent: (tabId: string, method: string, params: Record<string, unknown>) => void
  onTabDetached: (tabId: string, reason: string) => void
}

function normalizeUrlForMatch(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

function isMatchableWebUrl(url: string): boolean {
  const u = url.trim().toLowerCase()
  return Boolean(u && u !== 'about:blank' && !u.startsWith('chrome://') && !u.startsWith('devtools://'))
}

function deriveWindowIdsFromTabs(tabs: ChromeTabInfo[]): number[] {
  const ids = new Set<number>()
  for (const t of tabs) {
    if (typeof t.windowId === 'number' && Number.isFinite(t.windowId)) {
      ids.add(t.windowId)
    }
  }
  return [...ids]
}

function computeClientNeedsRefresh(c: Pick<InternalClient, 'hasScripting' | 'supportsMultiProfile' | 'clientId' | 'extVersion'>, expectedExtVersion?: string): boolean {
  if (!c.hasScripting || !c.supportsMultiProfile || !c.clientId) return true
  if (expectedExtVersion && c.extVersion !== expectedExtVersion) return true
  return false
}

function toPublicInfo(c: InternalClient, expectedExtVersion?: string): ExtensionClientInfo {
  const needsRefresh = expectedExtVersion ? computeClientNeedsRefresh(c, expectedExtVersion) : c.needsRefresh
  return {
    id: c.id,
    connId: c.connId,
    clientId: c.clientId,
    browserVersion: c.browserVersion,
    extVersion: c.extVersion,
    hasScripting: c.hasScripting,
    supportsMultiProfile: c.supportsMultiProfile,
    supportsMultiTab: c.supportsMultiTab,
    supportsNativeHost: c.supportsNativeHost,
    supportsSyncTabUi: c.supportsSyncTabUi,
    transport: c.transport,
    needsRefresh,
    email: c.email,
    gaiaId: c.gaiaId,
    customLabel: c.customLabel,
    profileDir: c.profileDir,
    profileName: c.profileName,
    windowIds: [...c.windowIds],
    focusedWindowId: c.focusedWindowId,
    hasFocusedWindow: c.hasFocusedWindow,
    lastFocusedAt: c.lastFocusedAt,
    lastActiveAt: c.lastActiveAt,
    connectedAt: c.connectedAt,
    tabs: c.tabs.map((t) => ({ ...t }))
  }
}

function hasStrongTabOrWindowOverlap(a: InternalClient, b: InternalClient): boolean {
  if (a.windowIds.length > 0 && b.windowIds.length > 0) {
    const winSet = new Set(a.windowIds)
    if (b.windowIds.some((w) => winSet.has(w))) return true
  }
  if (a.tabs.length > 0 && b.tabs.length > 0) {
    const aIds = new Set(a.tabs.map((t) => t.id))
    let shared = 0
    for (const t of b.tabs) {
      if (aIds.has(t.id)) shared += 1
    }
    const minLen = Math.min(aIds.size, b.tabs.length)
    if (shared > 0 && shared / minLen >= 0.5) return true
  }
  return false
}

export class ChromeExtensionBridge {
  private clients = new Map<string, InternalClient>()
  private activeConnId: string | null = null
  private waiters = new Set<ClientWaiter>()
  private seq = 1
  private connSeq = 1
  private callbacks: ExtensionBridgeCallbacks

  constructor(callbacks: ExtensionBridgeCallbacks) {
    this.callbacks = callbacks
  }

  private getOpenClients(): InternalClient[] {
    const out: InternalClient[] = []
    for (const c of this.clients.values()) {
      if (c.ws.open) out.push(c)
    }
    return out
  }

  private getActiveInternal(): InternalClient | null {
    if (this.activeConnId) {
      const current = this.clients.get(this.activeConnId)
      if (current && current.ws.open) return current
    }
    const open = this.getOpenClients()
    if (open.length === 0) return null
    const fallback = this.pickMostRecentClient(open)
    this.activeConnId = fallback.connId
    return fallback
  }

  private pickMostRecentClient(list: InternalClient[]): InternalClient {
    return [...list].sort((a, b) => {
      if (a.hasFocusedWindow !== b.hasFocusedWindow) return a.hasFocusedWindow ? -1 : 1
      if (a.lastFocusedAt !== b.lastFocusedAt) return b.lastFocusedAt - a.lastFocusedAt
      if (a.lastActiveAt !== b.lastActiveAt) return b.lastActiveAt - a.lastActiveAt
      return b.connectedAt - a.connectedAt
    })[0]
  }

  get connected(): boolean {
    return this.getOpenClients().length > 0
  }

  get clientCount(): number {
    return this.getOpenClients().length
  }

  get activeClientId(): string | null {
    return this.getActiveInternal()?.connId ?? null
  }

  get browserVersion(): string {
    return this.getActiveInternal()?.browserVersion || 'Chrome (MV3 扩展)'
  }

  get extVersion(): string {
    return this.getActiveInternal()?.extVersion || ''
  }

  get hasScripting(): boolean {
    return this.getActiveInternal()?.hasScripting ?? false
  }

  get supportsMultiTab(): boolean {
    return this.getActiveInternal()?.supportsMultiTab ?? false
  }

  private publicInfo(c: InternalClient): ExtensionClientInfo {
    c.needsRefresh = computeClientNeedsRefresh(c, this.callbacks.expectedExtVersion)
    return toPublicInfo(c, this.callbacks.expectedExtVersion)
  }

  getActiveClient(): ExtensionClientInfo | null {
    const active = this.getActiveInternal()
    return active ? this.publicInfo(active) : null
  }

  listClients(): ExtensionClientInfo[] {
    return this.getOpenClients().map((c) => this.publicInfo(c))
  }

  getConnectedProfileSummaries(): ConnectedProfileSummary[] {
    const activeConnId = this.getActiveInternal()?.connId ?? null
    const expected = this.callbacks.expectedExtVersion
    return this.getOpenClients().map((c) => ({
      id: c.id,
      profileDir: c.profileDir,
      profileName: c.profileName || c.customLabel || c.profileDir || c.email || '未命名资料',
      email: c.email,
      extVersion: c.extVersion,
      transport: c.transport,
      needsRefresh: computeClientNeedsRefresh(c, expected),
      hasFocusedWindow: c.hasFocusedWindow,
      lastFocusedAt: c.lastFocusedAt,
      tabCount: c.tabs.length,
      active: c.connId === activeConnId
    }))
  }

  selectClient(connOrClientId: string): ExtensionClientInfo | null {
    for (const c of this.getOpenClients()) {
      if (c.connId === connOrClientId || c.id === connOrClientId || c.clientId === connOrClientId) {
        this.activeConnId = c.connId
        return this.publicInfo(c)
      }
    }
    return null
  }

  annotateClientProfile(connId: string, hint: ExtensionProfileHint): ExtensionClientInfo | null {
    const c = this.clients.get(connId)
    if (!c) return null
    c.profileDir = hint.profileDir
    if (hint.profileName) c.profileName = hint.profileName
    if (hint.email) c.email = hint.email
    if (hint.gaiaId) c.gaiaId = hint.gaiaId
    c.id = c.profileDir || c.gaiaId || c.email || c.clientId || c.connId
    this.deduplicateSameProfileClient(c)
    return this.publicInfo(c)
  }

  findClientByProfile(query: string, localProfiles?: ChromeProfileInfo[]): ExtensionClientInfo | null {
    const q = query.trim().toLowerCase()
    if (!q) return null
    const open = this.getOpenClients()
    if (open.length === 0) return null

    const matchedLocal = localProfiles && localProfiles.length > 0 ? matchChromeProfile(query, localProfiles) : null
    if (matchedLocal) {
      const byLocal = open.find(
        (c) =>
          (c.profileDir && c.profileDir.toLowerCase() === matchedLocal.directory.toLowerCase()) ||
          (matchedLocal.gaiaId && c.gaiaId && c.gaiaId === matchedLocal.gaiaId) ||
          (matchedLocal.email && c.email && c.email.toLowerCase() === matchedLocal.email.toLowerCase())
      )
      if (byLocal) return this.publicInfo(byLocal)
    }

    const exact = open.find((c) => {
      const fields = [c.profileDir, c.profileName, c.email, c.gaiaId, c.clientId, c.id, c.connId]
        .filter((x): x is string => Boolean(x))
        .map((x) => x.toLowerCase())
      return fields.includes(q)
    })
    if (exact) return this.publicInfo(exact)

    const partial = open.filter((c) => {
      const fields = [c.profileDir, c.profileName, c.email]
        .filter((x): x is string => Boolean(x))
        .map((x) => x.toLowerCase())
      return fields.some((f) => f.includes(q))
    })
    if (partial.length === 1) return this.publicInfo(partial[0])

    return null
  }

  selectBestClient(options?: {
    frontWindow?: FrontmostChromeWindow | null
    localProfiles?: ChromeProfileInfo[]
    preferredProfileDir?: string | null
  }): ExtensionClientInfo | null {
    const open = this.getOpenClients()
    if (open.length === 0) return null

    const helloReady = open.filter((c) => c.helloReceived)
    const pool = helloReady.length > 0 ? helloReady : open

    // 1. Explicit preferred profile directory
    if (options?.preferredProfileDir) {
      const pref = this.findClientByProfile(options.preferredProfileDir, options.localProfiles)
      if (pref) {
        this.activeConnId = pref.connId
        return pref
      }
    }

    // 2. Live macOS Chrome frontmost window match (works even while Orca is the active OS app!)
    const front = options?.frontWindow
    if (front) {
      const byWinId = pool.find(
        (c) =>
          c.windowIds.includes(front.windowId) ||
          c.tabs.some((t) => typeof t.windowId === 'number' && t.windowId === front.windowId)
      )
      if (byWinId) {
        this.activeConnId = byWinId.connId
        return this.publicInfo(byWinId)
      }

      if (isMatchableWebUrl(front.activeTabUrl)) {
        const wantUrl = normalizeUrlForMatch(front.activeTabUrl)
        const byActiveTabUrl = pool.find((c) =>
          c.tabs.some((t) => t.active && normalizeUrlForMatch(t.url) === wantUrl)
        )
        if (byActiveTabUrl) {
          this.activeConnId = byActiveTabUrl.connId
          return this.publicInfo(byActiveTabUrl)
        }
        const byAnyTabUrl = pool.filter((c) => c.tabs.some((t) => normalizeUrlForMatch(t.url) === wantUrl))
        if (byAnyTabUrl.length === 1) {
          this.activeConnId = byAnyTabUrl[0].connId
          return this.publicInfo(byAnyTabUrl[0])
        }
      }
    }

    // 3. Extension-reported currently focused window
    const focusedClients = pool.filter((c) => c.hasFocusedWindow)
    if (focusedClients.length > 0) {
      const bestFocused = this.pickMostRecentClient(focusedClients)
      this.activeConnId = bestFocused.connId
      return this.publicInfo(bestFocused)
    }

    // 4. Most recently focused window reported by chrome.windows.onFocusChanged
    const withFocusTime = pool.filter((c) => c.lastFocusedAt > 0)
    if (withFocusTime.length > 0) {
      const mostRecentlyFocused = [...withFocusTime].sort((a, b) => b.lastFocusedAt - a.lastFocusedAt)[0]
      this.activeConnId = mostRecentlyFocused.connId
      return this.publicInfo(mostRecentlyFocused)
    }

    // 5. Chrome Local State last_used / highest active_time
    const localProfiles = options?.localProfiles || []
    if (localProfiles.length > 0) {
      const localByDir = new Map(localProfiles.map((p) => [p.directory.toLowerCase(), p]))
      const matchedLocalClients = pool
        .map((c) => ({
          client: c,
          local: c.profileDir ? localByDir.get(c.profileDir.toLowerCase()) || null : null
        }))
        .filter((x): x is { client: InternalClient; local: ChromeProfileInfo } => x.local !== null)

      if (matchedLocalClients.length > 0) {
        matchedLocalClients.sort((a, b) => {
          if (a.local.lastUsed !== b.local.lastUsed) return a.local.lastUsed ? -1 : 1
          return b.local.activeTime - a.local.activeTime
        })
        const chosen = matchedLocalClients[0].client
        this.activeConnId = chosen.connId
        return this.publicInfo(chosen)
      }
    }

    // 6. Fallback to most recently active / connected client
    const fallback = this.pickMostRecentClient(pool)
    this.activeConnId = fallback.connId
    return this.publicInfo(fallback)
  }

  waitForClient(
    predicate: (client: ExtensionClientInfo) => boolean,
    timeoutMs = 8000
  ): Promise<ExtensionClientInfo | null> {
    for (const c of this.getOpenClients()) {
      if (c.helloReceived) {
        const snap = this.publicInfo(c)
        if (predicate(snap)) return Promise.resolve(snap)
      }
    }
    return new Promise((resolve) => {
      const waiter: ClientWaiter = {
        predicate,
        resolve: (client) => {
          clearTimeout(waiter.timer)
          this.waiters.delete(waiter)
          resolve(client)
        },
        timer: setTimeout(() => {
          this.waiters.delete(waiter)
          resolve(null)
        }, timeoutMs)
      }
      this.waiters.add(waiter)
    })
  }

  private notifyWaiters(client: InternalClient): void {
    if (this.waiters.size === 0) return
    const snap = this.publicInfo(client)
    for (const w of [...this.waiters]) {
      try {
        if (w.predicate(snap)) {
          w.resolve(snap)
        }
      } catch {
        // ignore predicate error
      }
    }
  }

  private applyWindowsMetadata(client: InternalClient, rawWin: unknown): void {
    if (!rawWin || typeof rawWin !== 'object') return
    const w = rawWin as Record<string, unknown>
    if (Array.isArray(w.windowIds)) {
      client.windowIds = w.windowIds.filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
    }
    if (typeof w.focusedWindowId === 'number' && Number.isFinite(w.focusedWindowId)) {
      client.focusedWindowId = w.focusedWindowId
    } else if (w.focusedWindowId === null) {
      client.focusedWindowId = null
    }
    if (typeof w.hasFocusedWindow === 'boolean') {
      client.hasFocusedWindow = w.hasFocusedWindow
    }
    if (typeof w.lastFocusedAt === 'number' && Number.isFinite(w.lastFocusedAt)) {
      client.lastFocusedAt = Math.max(client.lastFocusedAt, w.lastFocusedAt)
    }
    if (typeof w.lastActiveAt === 'number' && Number.isFinite(w.lastActiveAt)) {
      client.lastActiveAt = Math.max(client.lastActiveAt, w.lastActiveAt)
    }
  }

  private applyProfileMetadata(client: InternalClient, rawProfile: unknown): void {
    if (rawProfile && typeof rawProfile === 'object') {
      const p = rawProfile as Record<string, unknown>
      if (typeof p.email === 'string' && p.email.trim()) client.email = p.email.trim()
      if (typeof p.gaiaId === 'string' && p.gaiaId.trim()) client.gaiaId = p.gaiaId.trim()
      if (typeof p.customLabel === 'string' && p.customLabel.trim()) client.customLabel = p.customLabel.trim()
    }
    const hint = this.callbacks.resolveProfile?.({
      email: client.email,
      gaiaId: client.gaiaId,
      clientId: client.clientId,
      customLabel: client.customLabel || undefined,
      tabs: client.tabs
    })
    if (hint) {
      client.profileDir = hint.profileDir
      if (hint.profileName) client.profileName = hint.profileName
      if (hint.email && !client.email) client.email = hint.email
      if (hint.gaiaId && !client.gaiaId) client.gaiaId = hint.gaiaId
    } else if (client.customLabel && !client.profileName) {
      client.profileName = client.customLabel
    }
    client.id = client.profileDir || client.gaiaId || client.email || client.clientId || client.connId
  }

  private deduplicateSameProfileClient(incoming: InternalClient): void {
    for (const [otherConnId, other] of [...this.clients.entries()]) {
      if (otherConnId === incoming.connId) continue
      const sameIdentity = Boolean(
        (incoming.profileDir && other.profileDir && incoming.profileDir === other.profileDir) ||
          (incoming.gaiaId && other.gaiaId && incoming.gaiaId === other.gaiaId) ||
          (incoming.email && other.email && incoming.email.toLowerCase() === other.email.toLowerCase()) ||
          (incoming.clientId && other.clientId && incoming.clientId === other.clientId)
      )
      const sameSessionOverlap = !sameIdentity && hasStrongTabOrWindowOverlap(incoming, other)

      if (!sameIdentity && !sameSessionOverlap) continue

      // Preserve richer metadata & higher focus timestamps from the superseded socket
      if (!incoming.profileDir && other.profileDir) incoming.profileDir = other.profileDir
      if (!incoming.profileName && other.profileName) incoming.profileName = other.profileName
      if (!incoming.email && other.email) incoming.email = other.email
      if (!incoming.gaiaId && other.gaiaId) incoming.gaiaId = other.gaiaId
      if (!incoming.customLabel && other.customLabel) incoming.customLabel = other.customLabel
      incoming.id = incoming.profileDir || incoming.gaiaId || incoming.email || incoming.clientId || incoming.connId
      incoming.lastFocusedAt = Math.max(incoming.lastFocusedAt, other.lastFocusedAt)
      incoming.lastActiveAt = Math.max(incoming.lastActiveAt, other.lastActiveAt)

      if (this.activeConnId === otherConnId) {
        this.activeConnId = incoming.connId
      }
      this.clients.delete(otherConnId)
      for (const [, p] of other.pending) {
        clearTimeout(p.timer)
        p.reject(new Error('同一 Chrome 资料的扩展连接已重连替换'))
      }
      other.pending.clear()
      try {
        other.ws.close()
      } catch {
        // ignore
      }
    }
  }

  attachSocket(ws: SimpleWsClient): void {
    const connId = `conn_${this.connSeq++}`
    const now = Date.now()
    const client: InternalClient = {
      id: connId,
      connId,
      clientId: '',
      browserVersion: 'Chrome (MV3 扩展)',
      extVersion: '',
      hasScripting: false,
      supportsMultiProfile: false,
      supportsMultiTab: false,
      supportsNativeHost: false,
      supportsSyncTabUi: false,
      transport: 'websocket',
      needsRefresh: false,
      email: '',
      gaiaId: '',
      customLabel: '',
      profileDir: null,
      profileName: '',
      windowIds: [],
      focusedWindowId: null,
      hasFocusedWindow: false,
      lastFocusedAt: 0,
      lastActiveAt: now,
      connectedAt: now,
      tabs: [],
      ws,
      helloReceived: false,
      pending: new Map()
    }
    this.clients.set(connId, client)

    ws.onMessage((raw) => {
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(raw) as Record<string, unknown>
      } catch {
        return
      }
      const type = String(msg.type || '')
      if (type === 'ping') {
        ws.sendJson({ type: 'pong', ts: Date.now() })
        return
      }
      if (type === 'hello') {
        client.helloReceived = true
        client.browserVersion = String(msg.browserVersion || 'Chrome (MV3 扩展)')
        client.extVersion = typeof msg.extVersion === 'string' ? msg.extVersion : ''
        client.clientId = typeof msg.clientId === 'string' ? msg.clientId.trim() : ''
        const caps =
          msg.capabilities && typeof msg.capabilities === 'object'
            ? (msg.capabilities as Record<string, unknown>)
            : null
        client.hasScripting = Boolean(caps?.scripting)
        client.supportsMultiProfile = Boolean(caps?.multiProfile)
        client.supportsMultiTab = Boolean(caps?.multiTab)
        client.supportsNativeHost = Boolean(caps?.nativeHost)
        client.supportsSyncTabUi = Boolean(caps?.syncTabUi)
        client.transport = msg.transport === 'native' || Boolean(caps?.nativeHost) ? 'native' : 'websocket'
        client.needsRefresh = computeClientNeedsRefresh(client, this.callbacks.expectedExtVersion)
        client.tabs = Array.isArray(msg.tabs) ? (msg.tabs as ChromeTabInfo[]) : []
        this.applyWindowsMetadata(client, msg.windows)
        if (client.windowIds.length === 0) {
          client.windowIds = deriveWindowIdsFromTabs(client.tabs)
        }
        this.applyProfileMetadata(client, msg.profile)
        this.deduplicateSameProfileClient(client)

        if (!this.activeConnId || !this.clients.has(this.activeConnId)) {
          this.activeConnId = client.connId
        }

        const publicInfo = this.publicInfo(client)
        this.notifyWaiters(client)
        this.callbacks.onConnected({
          browserVersion: client.browserVersion,
          extVersion: client.extVersion,
          hasScripting: client.hasScripting,
          tabs: publicInfo.tabs,
          client: publicInfo
        })
        return
      }
      if (type === 'profile_label_changed') {
        client.customLabel = typeof msg.label === 'string' ? msg.label.trim().slice(0, 32) : ''
        this.applyProfileMetadata(client, { customLabel: client.customLabel })
        this.deduplicateSameProfileClient(client)
        this.callbacks.onClientFocusChanged?.(this.publicInfo(client))
        return
      }
      if (type === 'focus_changed') {
        this.applyWindowsMetadata(client, msg.windows)
        if (client.hasFocusedWindow && client.lastFocusedAt === 0) {
          client.lastFocusedAt = Date.now()
        }
        client.lastActiveAt = Math.max(client.lastActiveAt, Date.now())
        this.callbacks.onClientFocusChanged?.(this.publicInfo(client))
        return
      }
      if (type === 'reply') {
        const reqId = String(msg.reqId || '')
        const p = client.pending.get(reqId)
        if (!p) return
        client.pending.delete(reqId)
        clearTimeout(p.timer)
        if (msg.ok) p.resolve(msg.result)
        else p.reject(new Error(String(msg.error || 'Extension error')))
        return
      }
      if (type === 'cdp_event') {
        if (this.activeConnId !== client.connId) return
        this.callbacks.onCdpEvent(
          String(msg.tabId || ''),
          String(msg.method || ''),
          (msg.params as Record<string, unknown>) || {}
        )
        return
      }
      if (type === 'tabs_changed' && Array.isArray(msg.tabs)) {
        client.tabs = msg.tabs as ChromeTabInfo[]
        const derived = deriveWindowIdsFromTabs(client.tabs)
        if (derived.length > 0 && client.windowIds.length === 0) {
          client.windowIds = derived
        }
        if (this.activeConnId === client.connId) {
          this.callbacks.onTabsChanged(client.tabs, this.publicInfo(client))
        }
        return
      }
      if (type === 'focus_tab' && typeof msg.tabId === 'string') {
        this.activeConnId = client.connId
        client.lastFocusedAt = Date.now()
        client.lastActiveAt = client.lastFocusedAt
        this.callbacks.onFocusTab(msg.tabId, this.publicInfo(client))
        return
      }
      if (type === 'detached') {
        if (this.activeConnId !== client.connId) return
        this.callbacks.onTabDetached(String(msg.tabId || ''), String(msg.reason || 'detached'))
      }
    })

    ws.onClose(() => {
      const existing = this.clients.get(connId)
      if (!existing || existing.ws !== ws) return
      this.clients.delete(connId)
      for (const [, p] of existing.pending) {
        clearTimeout(p.timer)
        p.reject(new Error('Chrome 扩展连接已断开'))
      }
      existing.pending.clear()

      const disconnectedSnap = this.publicInfo(existing)
      const wasActive = this.activeConnId === connId
      const remaining = this.getOpenClients()

      if (wasActive) {
        if (remaining.length > 0) {
          const next = this.pickMostRecentClient(remaining)
          this.activeConnId = next.connId
          this.callbacks.onClientDisconnected?.(disconnectedSnap, this.publicInfo(next))
        } else {
          this.activeConnId = null
          this.callbacks.onClientDisconnected?.(disconnectedSnap, null)
          this.callbacks.onDisconnected()
        }
      } else {
        const activeNow = this.getActiveInternal()
        this.callbacks.onClientDisconnected?.(disconnectedSnap, activeNow ? this.publicInfo(activeNow) : null)
      }
    })
  }

  private async requestClient<T = unknown>(
    client: InternalClient,
    payload: Record<string, unknown>,
    timeoutMs = 15_000
  ): Promise<T> {
    if (!client.ws.open) {
      throw new Error('Chrome 扩展未连接')
    }
    const reqId = `ext_${this.seq++}`
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        client.pending.delete(reqId)
        reject(new Error(`Chrome 扩展请求超时: ${String(payload.action || payload.method || '')}`))
      }, timeoutMs)
      client.pending.set(reqId, { resolve: resolve as (v: unknown) => void, reject, timer })
      client.ws.sendJson({ ...payload, reqId })
    })
  }

  async request<T = unknown>(payload: Record<string, unknown>, timeoutMs = 15_000): Promise<T> {
    const active = this.getActiveInternal()
    if (!active || !active.ws.open) {
      throw new Error('Chrome 扩展未连接')
    }
    return await this.requestClient<T>(active, payload, timeoutMs)
  }

  async refreshFocusStates(timeoutMs = 900): Promise<ExtensionClientInfo[]> {
    const open = this.getOpenClients()
    await Promise.allSettled(
      open.map(async (c) => {
        if (!c.supportsMultiProfile) return
        const res = await this.requestClient<{
          clientId?: string
          profile?: { email?: string; gaiaId?: string }
          windows?: Record<string, unknown>
          tabs?: ChromeTabInfo[]
        }>(c, { action: 'getFocusState' }, timeoutMs)
        if (typeof res.clientId === 'string' && res.clientId) c.clientId = res.clientId
        if (Array.isArray(res.tabs)) c.tabs = res.tabs
        this.applyWindowsMetadata(c, res.windows)
        this.applyProfileMetadata(c, res.profile)
        c.needsRefresh = computeClientNeedsRefresh(c, this.callbacks.expectedExtVersion)
      })
    )
    return this.listClients()
  }

  async listTabs(): Promise<ChromeTabInfo[]> {
    const res = await this.request<{ tabs: ChromeTabInfo[] }>({ action: 'listTabs' })
    const active = this.getActiveInternal()
    if (active && Array.isArray(res.tabs)) {
      active.tabs = res.tabs
    }
    return res.tabs || []
  }

  async createTab(url: string, options?: { active?: boolean }): Promise<ChromeTabInfo> {
    const res = await this.request<{ tab: ChromeTabInfo }>({
      action: 'createTab',
      url,
      ...(typeof options?.active === 'boolean' ? { active: options.active } : {})
    })
    return res.tab
  }

  async closeTab(tabId: string): Promise<void> {
    await this.request({ action: 'closeTab', tabId })
  }

  async attachTab(tabId: string, options?: { activate?: boolean }): Promise<void> {
    await this.request({
      action: 'attachTab',
      tabId,
      ...(typeof options?.activate === 'boolean' ? { activate: options.activate } : {})
    })
  }

  async focusTab(tabId: string): Promise<void> {
    await this.request({ action: 'focusTab', tabId })
  }

  async syncTabUi(
    tabIds: string[],
    mode: 'active' | 'handoff' | 'clear',
    groupMeta?: { title?: string; color?: string; groupKey?: string }
  ): Promise<boolean> {
    if (!this.connected || tabIds.length === 0) return false
    const active = this.getActiveInternal()
    if (active?.supportsSyncTabUi) {
      try {
        const res = await this.requestClient<{ ok?: boolean }>(
          active,
          {
            action: 'syncTabUi',
            tabIds,
            mode,
            ...(groupMeta
              ? { groupTitle: groupMeta.title, groupColor: groupMeta.color, groupKey: groupMeta.groupKey }
              : {})
          },
          4000
        )
        return Boolean(res?.ok)
      } catch {
        return false
      }
    }
    const usedScripting = await this.setTabMarkers(tabIds, mode)
    await this.setTabGroup(tabIds, mode, groupMeta)
    return usedScripting
  }

  async setTabGroup(
    tabIds: string[],
    mode: 'active' | 'handoff' | 'clear',
    groupMeta?: { title?: string; color?: string; groupKey?: string }
  ): Promise<void> {
    if (!this.connected || tabIds.length === 0) return
    await this.request(
      {
        action: 'setTabGroup',
        tabIds,
        mode,
        ...(groupMeta
          ? { groupTitle: groupMeta.title, groupColor: groupMeta.color, groupKey: groupMeta.groupKey }
          : {})
      },
      4000
    ).catch(() => {})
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

  async detachTab(tabId?: string): Promise<void> {
    if (!this.connected) return
    await this.request({ action: 'detachTab', ...(tabId ? { tabId } : {}) }).catch(() => {})
  }

  async sendCdp(tabId: string | null, method: string, params?: Record<string, unknown>): Promise<unknown> {
    return await this.request({ action: 'cdp', tabId, method, params: params || {} })
  }

  close(): void {
    for (const w of [...this.waiters]) {
      w.resolve(null)
    }
    this.waiters.clear()
    for (const c of [...this.clients.values()]) {
      for (const [, p] of c.pending) {
        clearTimeout(p.timer)
        p.reject(new Error('Chrome 扩展连接已关闭'))
      }
      c.pending.clear()
      try {
        c.ws.close()
      } catch {
        // ignore
      }
    }
    this.clients.clear()
    this.activeConnId = null
  }
}
