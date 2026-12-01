import type {
  ActionLogEntry,
  AiCursorPayload,
  ChromeTabInfo,
  ConsoleLogEntry,
  DevicePreset,
  FramePayload,
  InspectResult,
  NetworkErrorEntry,
  RecordedStep,
  SavedMacro,
  SnapshotElement,
  StageState,
  StreamPreset
} from './protocol'

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id)
  if (!el) throw new Error(`Missing element #${id}`)
  return el as T
}

const appRoot = $<HTMLDivElement>('appRoot')
const codexStatusPill = $<HTMLDivElement>('codexStatusPill')
const codexStatusText = $<HTMLSpanElement>('codexStatusText')
const codexTitle = $<HTMLSpanElement>('codexTitle')
const btnCodexWall = $<HTMLButtonElement>('btnCodexWall')
const btnCodexJump = $<HTMLButtonElement>('btnCodexJump')
const btnCodexPip = $<HTMLButtonElement>('btnCodexPip')
const codexPipLbl = $<HTMLSpanElement>('codexPipLbl')
const btnToPro = $<HTMLButtonElement>('btnToPro')
const btnToCodex = $<HTMLButtonElement>('btnToCodex')
const codexTabRail = $<HTMLDivElement>('codexTabRail')
const codexWall = $<HTMLDivElement>('codexWall')
const codexWallTitle = $<HTMLSpanElement>('codexWallTitle')
const codexWallGrid = $<HTMLDivElement>('codexWallGrid')
const btnCodexWallClose = $<HTMLButtonElement>('btnCodexWallClose')

const statusPill = $<HTMLDivElement>('statusPill')
const statusText = $<HTMLSpanElement>('statusText')
const tabSelect = $<HTMLSelectElement>('tabSelect')
const btnFocusTab = $<HTMLButtonElement>('btnFocusTab')
const btnNewTab = $<HTMLButtonElement>('btnNewTab')
const btnCloseTab = $<HTMLButtonElement>('btnCloseTab')
const btnTakeover = $<HTMLButtonElement>('btnTakeover')
const btnOverlay = $<HTMLButtonElement>('btnOverlay')
const btnPip = $<HTMLButtonElement>('btnPip')
const btnGrid = $<HTMLButtonElement>('btnGrid')
const btnRecord = $<HTMLButtonElement>('btnRecord')
const btnPrivacy = $<HTMLButtonElement>('btnPrivacy')
const deviceSelect = $<HTMLSelectElement>('deviceSelect')
const presetSelect = $<HTMLSelectElement>('presetSelect')
const btnBack = $<HTMLButtonElement>('btnBack')
const btnForward = $<HTMLButtonElement>('btnForward')
const btnReload = $<HTMLButtonElement>('btnReload')
const urlInput = $<HTMLInputElement>('urlInput')
const btnInspect = $<HTMLButtonElement>('btnInspect')
const btnShot = $<HTMLButtonElement>('btnShot')
const btnConn = $<HTMLButtonElement>('btnConn')

const stageWrap = $<HTMLDivElement>('stageWrap')
const handoffBar = $<HTMLDivElement>('handoffBar')
const handoffText = $<HTMLDivElement>('handoffText')
const btnResumeAi = $<HTMLButtonElement>('btnResumeAi')
const frameRing = $<HTMLDivElement>('frameRing')
const viewportBox = $<HTMLDivElement>('viewportBox')
const viewportImg = $<HTMLImageElement>('viewportImg')
const stageCaption = $<HTMLDivElement>('stageCaption')
const overlayLayer = $<HTMLDivElement>('overlayLayer')
const aiTargetBox = $<HTMLDivElement>('aiTargetBox')
const inspectBox = $<HTMLDivElement>('inspectBox')
const aiCursor = $<HTMLDivElement>('aiCursor')
const aiCursorLabel = $<HTMLDivElement>('aiCursorLabel')
const aiRipple = $<HTMLDivElement>('aiRipple')
const imeSink = $<HTMLInputElement>('imeSink')

const codexPill = $<HTMLDivElement>('codexPill')
const cpDot = $<HTMLSpanElement>('cpDot')
const cpText = $<HTMLSpanElement>('cpText')
const cpBtnPin = $<HTMLButtonElement>('cpBtnPin')
const cpBtnOverlay = $<HTMLButtonElement>('cpBtnOverlay')
const cpBtnTakeover = $<HTMLButtonElement>('cpBtnTakeover')
const codexIdleCard = $<HTMLDivElement>('codexIdleCard')
const btnPeekCurrent = $<HTMLButtonElement>('btnPeekCurrent')

const tabGridWrap = $<HTMLDivElement>('tabGridWrap')
const tabGridTitle = $<HTMLSpanElement>('tabGridTitle')
const tabGrid = $<HTMLDivElement>('tabGrid')
const btnGridNew = $<HTMLButtonElement>('btnGridNew')
const btnGridClose = $<HTMLButtonElement>('btnGridClose')
const emptyState = $<HTMLDivElement>('emptyState')
const errorBanner = $<HTMLDivElement>('errorBanner')
const btnLaunchChrome = $<HTMLButtonElement>('btnLaunchChrome')
const btnConnectExisting = $<HTMLButtonElement>('btnConnectExisting')
const btnCopyExtPath = $<HTMLButtonElement>('btnCopyExtPath')
const drawer = $<HTMLDivElement>('drawer')
const drawerBody = $<HTMLDivElement>('drawerBody')
const consoleBadge = $<HTMLSpanElement>('consoleBadge')
const networkBadge = $<HTMLSpanElement>('networkBadge')
const recordBadge = $<HTMLSpanElement>('recordBadge')
const btnCopyBug = $<HTMLButtonElement>('btnCopyBug')
const btnClear = $<HTMLButtonElement>('btnClear')
const btnCollapse = $<HTMLButtonElement>('btnCollapse')
const toastEl = $<HTMLDivElement>('toast')

let currentState: StageState | null = null
let tabs: ChromeTabInfo[] = []
let operatedTabIds: string[] = []
const tabThumbs = new Map<string, string>()
let actions: ActionLogEntry[] = []
let consoleLogs: ConsoleLogEntry[] = []
let networkErrors: NetworkErrorEntry[] = []
let overlayElements: SnapshotElement[] = []
let recordedSteps: RecordedStep[] = []
let savedMacros: SavedMacro[] = []
let activeDrawerTab: 'actions' | 'console' | 'network' | 'record' | 'mcp' = 'actions'
let inspectMode = false
let privacyBlur = false
let gridOpen = false
let codexWallOpen = false
let renderedRailKey = ''
let renderedWallKey = ''
let pendingFrame: FramePayload | null = null
let frameRafId: number | null = null
let lastRenderedTabId: string | null = null
let watchHintTimer: ReturnType<typeof setTimeout> | null = null
let lastInspect: InspectResult | null = null
let cursorHideTimer: ReturnType<typeof setTimeout> | null = null
let toastTimer: ReturnType<typeof setTimeout> | null = null
let lastMoveSentAt = 0
let composing = false

function showToast(msg: string): void {
  toastEl.textContent = msg
  toastEl.classList.add('show')
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2200)
}

function formatTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function renderState(s: StageState): void {
  currentState = s
  if (Array.isArray(s.operatedTabIds)) operatedTabIds = s.operatedTabIds
  appRoot.className = `app ${s.uiMode === 'codex' ? 'mode-codex' : 'mode-pro'}`

  const statusCls = `status-pill ${s.connected ? 'connected' : s.connecting ? 'connecting' : ''}`
  const compact = window.innerWidth < 330
  const connLabel = s.connecting
    ? '连接中…'
    : s.connected
      ? s.cdpSource === 'extension'
        ? compact
          ? '主扩展'
          : '主Chrome扩展'
        : compact
          ? `:${s.cdpPort}`
          : `Chrome :${s.cdpPort}`
      : '未连接'

  statusPill.className = statusCls
  statusText.textContent = connLabel
  codexStatusPill.className = statusCls
  codexStatusText.textContent = connLabel
  codexTitle.textContent = s.activeTitle || s.activeUrl || 'Chrome Live Stage'

  const enabled = s.connected && Boolean(s.activeTabId)
  tabSelect.disabled = !s.connected
  btnFocusTab.disabled = !enabled
  btnCodexJump.disabled = !enabled
  btnNewTab.disabled = !s.connected
  btnCloseTab.disabled = !enabled
  btnOverlay.disabled = !enabled
  btnGrid.disabled = !s.connected
  btnRecord.disabled = !enabled
  deviceSelect.disabled = !enabled
  btnBack.disabled = !enabled
  btnForward.disabled = !enabled
  btnReload.disabled = !enabled
  urlInput.disabled = !enabled
  btnInspect.disabled = !enabled
  btnShot.disabled = !enabled
  btnPip.disabled = !s.pipSupported
  btnCodexPip.disabled = !s.pipSupported
  btnPip.classList.toggle('active', s.pipOpen)
  btnCodexPip.classList.toggle('active', s.pipOpen)
  codexPipLbl.textContent = s.pipOpen ? ' 收回' : ' 悬浮'

  presetSelect.value = s.streamPreset
  deviceSelect.value = s.devicePreset

  btnOverlay.classList.toggle('active', s.overlayEnabled)
  cpBtnOverlay.classList.toggle('active', s.overlayEnabled)
  overlayLayer.classList.toggle('show', s.overlayEnabled)
  btnRecord.classList.toggle('rec-on', s.recording)
  stageWrap.classList.toggle('recording', s.recording && !s.aiPaused)

  if (document.activeElement !== urlInput) {
    urlInput.value = s.activeUrl || ''
  }

  if (s.humanRequestReason) {
    handoffText.textContent = `✋ AI 请求协助：${s.humanRequestReason}`
    handoffBar.classList.add('show')
  } else {
    handoffBar.classList.remove('show')
  }

  const narrow = window.innerWidth <= 360
  // Update both Pro button & Codex floating pill
  if (s.humanRequestReason) {
    btnTakeover.className = 'btn takeover-on'
    btnTakeover.innerHTML = '✋<span class="btn-lbl"> 协助中</span>'
    stageWrap.classList.add('paused')
    stageWrap.classList.remove('ai-busy')
    cpDot.className = 'cp-dot paused'
    cpText.textContent = '人工协助中 · 完成后点击上方交还'
    cpBtnTakeover.style.display = 'none'
  } else if (s.aiPaused) {
    btnTakeover.className = 'btn takeover-on'
    btnTakeover.innerHTML = '✋<span class="btn-lbl"> 接管中</span>'
    stageWrap.classList.add('paused')
    stageWrap.classList.remove('ai-busy')
    cpDot.className = 'cp-dot paused'
    cpText.textContent = '人工接管 · 可点击输入'
    cpBtnTakeover.style.display = 'inline-flex'
    cpBtnTakeover.className = 'cp-btn'
    cpBtnTakeover.textContent = '▶ 恢复 AI'
  } else if (s.aiBusy) {
    btnTakeover.className = 'btn takeover-off'
    btnTakeover.innerHTML = '🤖<span class="btn-lbl"> 操作中</span>'
    stageWrap.classList.remove('paused')
    stageWrap.classList.add('ai-busy')
    cpDot.className = 'cp-dot busy'
    cpText.textContent = s.aiStatusText
    cpBtnTakeover.style.display = 'inline-flex'
    cpBtnTakeover.className = 'cp-btn'
    cpBtnTakeover.textContent = '✋ 接管'
  } else {
    btnTakeover.className = 'btn takeover-off'
    btnTakeover.innerHTML = '🤖<span class="btn-lbl"> AI可控</span>'
    stageWrap.classList.remove('paused', 'ai-busy')
    cpDot.className = 'cp-dot'
    if (typeof s.autoCloseCountdownSec === 'number') {
      cpText.textContent = narrow
        ? `${s.autoCloseCountdownSec}s 后收起`
        : `AI 已完成 · ${s.autoCloseCountdownSec}s 后收起`
    } else {
      cpText.textContent = s.connected
        ? narrow
          ? '双击跳 Chrome'
          : '双击跳 Chrome · 点接管直控'
        : '未连接 Chrome'
    }
    cpBtnTakeover.style.display = 'inline-flex'
    cpBtnTakeover.className = 'cp-btn'
    cpBtnTakeover.textContent = '✋ 接管'
  }

  const showPin = Boolean(s.connected && s.operatedTabIds.length > 0 && (typeof s.autoCloseCountdownSec === 'number' || s.pipPinned))
  cpBtnPin.style.display = showPin ? 'inline-flex' : 'none'
  cpBtnPin.classList.toggle('active', Boolean(s.pipPinned))
  cpBtnPin.textContent = s.pipPinned ? '📌 已固定' : '📌 固定'

  const hasActiveStage = Boolean(s.connected && s.activeTabId && (s.operatedTabIds.includes(s.activeTabId) || s.uiMode === 'pro'))
  if (s.connected) {
    emptyState.classList.add('hidden')
    if (!hasActiveStage) {
      viewportImg.removeAttribute('src')
      lastRenderedTabId = null
    } else if (lastRenderedTabId !== s.activeTabId) {
      const cached = s.activeTabId ? tabThumbs.get(s.activeTabId) : undefined
      if (cached) {
        viewportImg.src = `data:image/jpeg;base64,${cached}`
        lastRenderedTabId = s.activeTabId
      } else {
        viewportImg.removeAttribute('src')
        lastRenderedTabId = null
      }
    }
    const hasFrame = hasActiveStage && Boolean(viewportImg.getAttribute('src'))
    frameRing.classList.toggle('visible', hasFrame)
    codexIdleCard.classList.toggle('show', !hasActiveStage)
    stageCaption.classList.toggle('visible', hasActiveStage)
    // Avoid duplicating CTA buttons when top handoff banner is visible
    codexPill.classList.toggle('visible', hasActiveStage && !s.humanRequestReason)
    const devLabel =
      s.devicePreset === 'mobile'
        ? '📱 手机'
        : s.devicePreset === 'tablet'
          ? '📟 平板'
          : s.devicePreset === 'desktop'
            ? '💻 桌面'
            : '自适应'
    const fpsPart = s.fps > 0 ? ` · ${s.fps}fps` : ''
    stageCaption.textContent = `${s.viewportWidth}×${s.viewportHeight}${fpsPart} · ${devLabel} · 双击跳 Chrome / 接管直控`
  } else {
    viewportImg.removeAttribute('src')
    lastRenderedTabId = null
    emptyState.classList.remove('hidden')
    codexIdleCard.classList.remove('show')
    frameRing.classList.remove('visible')
    stageCaption.classList.remove('visible')
    codexPill.classList.remove('visible')
    tabGridWrap.classList.remove('show')
    gridOpen = false
    if (s.lastError) {
      errorBanner.textContent = s.lastError
      errorBanner.classList.add('show')
    } else {
      errorBanner.classList.remove('show')
    }
  }

  consoleBadge.textContent = String(s.consoleErrorCount)
  consoleBadge.classList.toggle('show', s.consoleErrorCount > 0)
  networkBadge.textContent = String(s.networkErrorCount)
  networkBadge.classList.toggle('show', s.networkErrorCount > 0)
  recordBadge.textContent = String(s.recordedCount)
  recordBadge.classList.toggle('show', s.recordedCount > 0)

  if (activeDrawerTab === 'mcp' || activeDrawerTab === 'record') renderDrawer()
  renderCodexMultiTabs()
}

function getOrderedCodexTabs(): ChromeTabInfo[] {
  // Strictly show ONLY tabs actively operated in this session (never unrelated Chrome tabs!)
  const byId = new Map(tabs.map((t) => [t.id, t]))
  const ordered: ChromeTabInfo[] = []
  const seen = new Set<string>()
  for (const id of operatedTabIds) {
    if (!id || seen.has(id)) continue
    const t = byId.get(id)
    if (!t) continue
    seen.add(id)
    ordered.push(t)
  }
  return ordered
}

function patchCodexCards(container: HTMLElement, list: ChromeTabInfo[], keyRef: 'rail' | 'wall'): void {
  const nextKey = list.map((t) => t.id).join(',')
  const prevKey = keyRef === 'rail' ? renderedRailKey : renderedWallKey

  if (nextKey !== prevKey) {
    if (keyRef === 'rail') renderedRailKey = nextKey
    else renderedWallKey = nextKey

    container.innerHTML = list
      .map((t) => {
        let host = t.url || ''
        try {
          host = new URL(t.url).hostname || host
        } catch {
          // keep raw
        }
        const label = t.title && t.title !== t.url ? t.title : host
        return (
          `<div class="codex-mini-card" data-codex-tab="${escapeHtml(t.id)}" title="单击切换小屏 · 双击跳转到 Chrome：${escapeHtml(t.title || t.url)}">` +
          `<div class="codex-mini-in">` +
          `<div class="codex-mini-thumb"><span class="codex-mini-ph">${escapeHtml(host || 'Tab')}</span><img style="display:none" decoding="async" alt="" />` +
          `<div class="codex-mini-actions">` +
          `<button class="codex-mini-jump" data-codex-jump="${escapeHtml(t.id)}" aria-label="跳转到此标签页" title="跳转到 Chrome 中的此标签页">↗</button>` +
          `<button class="codex-mini-jump codex-mini-close" data-codex-close="${escapeHtml(t.id)}" aria-label="关闭此小窗" title="关闭此小窗（不关闭 Chrome 标签页）">×</button>` +
          `</div></div>` +
          `<div class="codex-mini-meta"><span class="codex-mini-dot"></span><span class="codex-mini-title">${escapeHtml(label)}</span></div>` +
          `</div>` +
          `</div>`
        )
      })
      .join('')

    container.querySelectorAll<HTMLDivElement>('.codex-mini-card').forEach((card) => {
      const id = card.dataset.codexTab
      if (!id) return
      let clickTimer: ReturnType<typeof setTimeout> | null = null
      card.onclick = (ev) => {
        const target = ev.target as HTMLElement
        const jumpId = target.getAttribute('data-codex-jump')
        if (jumpId) {
          ev.stopPropagation()
          void handleFocusTab(jumpId)
          return
        }
        const closeId = target.getAttribute('data-codex-close')
        if (closeId) {
          ev.stopPropagation()
          void orca.plugin.request('stage.releaseTab', { tabId: closeId }).then((res) => renderState(res.state))
          return
        }
        if (clickTimer) clearTimeout(clickTimer)
        clickTimer = setTimeout(async () => {
          clickTimer = null
          const cached = tabThumbs.get(id)
          if (cached) {
            viewportImg.src = `data:image/jpeg;base64,${cached}`
            lastRenderedTabId = id
            frameRing.classList.add('visible')
          } else {
            viewportImg.removeAttribute('src')
            lastRenderedTabId = null
            frameRing.classList.remove('visible')
          }
          const res = await orca.plugin.request('stage.attachTab', { tabId: id })
          codexWallOpen = false
          renderState(res.state)
        }, 200)
      }
      card.ondblclick = async (ev) => {
        ev.stopPropagation()
        if (clickTimer) {
          clearTimeout(clickTimer)
          clickTimer = null
        }
        await handleFocusTab(id)
      }
    })
  }

  // Fast in-place patch of active classes, title, and thumbnails (zero DOM rebuild!)
  for (const t of list) {
    const card = container.querySelector<HTMLDivElement>(`[data-codex-tab="${CSS.escape(t.id)}"]`)
    if (!card) continue
    const isAct = t.id === currentState?.activeTabId
    const isAiAct = isAct && Boolean(currentState?.aiBusy) && !currentState?.aiPaused
    card.classList.toggle('active', isAct)
    card.classList.toggle('ai-active', isAiAct)
    const titleEl = card.querySelector<HTMLSpanElement>('.codex-mini-title')
    if (titleEl) {
      let host = t.url || ''
      try {
        host = new URL(t.url).hostname || host
      } catch {
        // ignore
      }
      const nextLabel = t.title && t.title !== t.url ? t.title : host
      if (titleEl.textContent !== nextLabel) titleEl.textContent = nextLabel
    }
    const thumb = tabThumbs.get(t.id)
    if (thumb) {
      const img = card.querySelector<HTMLImageElement>('img')
      const ph = card.querySelector<HTMLSpanElement>('.codex-mini-ph')
      if (img) {
        const expected = `data:image/jpeg;base64,${thumb}`
        if (img.src !== expected) img.src = expected
        if (img.style.display !== 'block') img.style.display = 'block'
      }
      if (ph && ph.style.display !== 'none') ph.style.display = 'none'
    }
  }
}

function renderCodexMultiTabs(): void {
  const connected = Boolean(currentState?.connected)
  const ordered = connected ? getOrderedCodexTabs() : []

  if (ordered.length > 1) {
    btnCodexWall.style.display = 'inline-flex'
    btnCodexWall.textContent = codexWallOpen ? '◻ 单窗' : `⊞ ${ordered.length}`
    btnCodexWall.classList.toggle('active', codexWallOpen)
  } else {
    btnCodexWall.style.display = 'none'
    codexWallOpen = false
  }

  codexWall.classList.toggle('show', codexWallOpen && currentState?.uiMode === 'codex')
  const showRail = connected && ordered.length >= 2 && !codexWallOpen
  codexTabRail.classList.toggle('show', showRail)

  if (codexWallOpen && ordered.length > 0) {
    codexWallTitle.textContent = `AI 正在操作的多标签小窗 (${ordered.length}) · 单击切换 · 双击跳转`
    patchCodexCards(codexWallGrid, ordered, 'wall')
  } else if (showRail) {
    patchCodexCards(codexTabRail, ordered, 'rail')
  } else {
    if (renderedRailKey) {
      renderedRailKey = ''
      codexTabRail.innerHTML = ''
    }
    if (renderedWallKey) {
      renderedWallKey = ''
      codexWallGrid.innerHTML = ''
    }
  }
}

function renderTabs(list: ChromeTabInfo[], activeId: string | null, nextOperated?: string[]): void {
  tabs = list
  if (Array.isArray(nextOperated)) operatedTabIds = nextOperated
  tabSelect.innerHTML = ''
  if (list.length === 0) {
    const opt = document.createElement('option')
    opt.value = ''
    opt.textContent = '暂无标签页'
    tabSelect.appendChild(opt)
  } else {
    for (const t of list) {
      const opt = document.createElement('option')
      opt.value = t.id
      let host = ''
      try {
        host = new URL(t.url).hostname
      } catch {
        host = ''
      }
      const label = t.title && t.title !== t.url ? t.title : host || t.url
      opt.textContent = host ? `${label.slice(0, 30)} (${host})` : label.slice(0, 40)
      if (t.id === activeId) opt.selected = true
      tabSelect.appendChild(opt)
    }
  }
  if (gridOpen) renderTabGrid()
  renderCodexMultiTabs()
}

function renderTabGrid(): void {
  tabGridTitle.textContent = `真实 Chrome 标签页 (${tabs.length})`
  tabGrid.innerHTML = ''
  for (const t of tabs) {
    const card = document.createElement('div')
    card.className = `tab-card ${t.id === currentState?.activeTabId ? 'active' : ''}`
    let host = t.url
    try {
      host = new URL(t.url).hostname || t.url
    } catch {
      host = t.url
    }
    card.innerHTML =
      `<div class="tab-card-top">` +
      `<span class="tab-card-title">${escapeHtml(t.title || host)}</span>` +
      `<button class="btn icon" data-jump="${escapeHtml(t.id)}" title="在 Chrome 中打开此标签页" style="height:18px;width:18px;font-size:10px;">↗</button>` +
      `<button class="btn icon" data-close="${escapeHtml(t.id)}" style="height:18px;width:18px;font-size:10px;">×</button>` +
      `</div>` +
      `<div class="tab-card-url">${escapeHtml(host)}</div>`
    card.onclick = async (ev) => {
      const target = ev.target as HTMLElement
      const jumpId = target.getAttribute('data-jump')
      if (jumpId) {
        ev.stopPropagation()
        await handleFocusTab(jumpId)
        return
      }
      const closeId = target.getAttribute('data-close')
      if (closeId) {
        ev.stopPropagation()
        const res = await orca.plugin.request('stage.closeTab', { tabId: closeId })
        renderState(res.state)
        renderTabs(res.tabs, res.state.activeTabId)
        renderTabGrid()
        return
      }
      const res = await orca.plugin.request('stage.attachTab', { tabId: t.id })
      gridOpen = false
      tabGridWrap.classList.remove('show')
      btnGrid.classList.remove('active')
      renderState(res.state)
    }
    tabGrid.appendChild(card)
  }
}

function renderFrame(frame: FramePayload): void {
  pendingFrame = frame
  if (frameRafId !== null) return
  frameRafId = requestAnimationFrame(() => {
    frameRafId = null
    const f = pendingFrame
    pendingFrame = null
    if (!f) return
    const tid = f.tabId || currentState?.activeTabId || null
    if (tid) tabThumbs.set(tid, f.data)
    if (f.tabId && currentState?.activeTabId && f.tabId !== currentState.activeTabId) {
      renderCodexMultiTabs()
      return
    }
    viewportImg.src = `data:image/jpeg;base64,${f.data}`
    lastRenderedTabId = tid
    frameRing.classList.add('visible')
    codexIdleCard.classList.remove('show')
    emptyState.classList.add('hidden')
    if (currentState) {
      currentState.fps = f.fps
      currentState.viewportWidth = f.width
      currentState.viewportHeight = f.height
    }
    if (currentState?.overlayEnabled && overlayElements.length > 0) {
      renderOverlayElements()
    }
  })
}

function renderOverlayElements(): void {
  if (!currentState?.overlayEnabled) {
    overlayLayer.innerHTML = ''
    return
  }
  const rect = viewportImg.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return
  const vw = Math.max(1, currentState.viewportWidth)
  const vh = Math.max(1, currentState.viewportHeight)
  overlayLayer.innerHTML = overlayElements
    .slice(0, 32)
    .map((el) => {
      const left = Math.round((el.x / vw) * rect.width)
      const top = Math.round((el.y / vh) * rect.height)
      return `<div class="el-tag" style="left:${left}px;top:${top}px" title="${escapeHtml(el.name)}">${escapeHtml(el.ref)}</div>`
    })
    .join('')
}

function renderAiCursor(payload: AiCursorPayload): void {
  const rect = viewportImg.getBoundingClientRect()
  if (rect.width === 0 || rect.height === 0 || payload.width <= 0 || payload.height <= 0) return

  const scaleX = rect.width / payload.width
  const scaleY = rect.height / payload.height
  const rawX = payload.x * scaleX
  const rawY = payload.y * scaleY
  const px = Math.max(12, Math.min(rect.width - 14, rawX))
  const py = Math.max(12, Math.min(rect.height - 18, rawY))
  aiCursor.style.left = `${px}px`
  aiCursor.style.top = `${py}px`
  aiCursorLabel.style.left = px > rect.width * 0.58 ? 'auto' : '14px'
  aiCursorLabel.style.right = px > rect.width * 0.58 ? '14px' : 'auto'
  aiCursorLabel.style.top = py < 22 ? '10px' : '-4px'
  aiCursorLabel.textContent = `🤖 ${payload.label}`
  aiCursor.classList.add('show')

  if (payload.box && payload.box.width > 0 && payload.box.height > 0) {
    aiTargetBox.style.left = `${payload.box.x * scaleX}px`
    aiTargetBox.style.top = `${payload.box.y * scaleY}px`
    aiTargetBox.style.width = `${payload.box.width * scaleX}px`
    aiTargetBox.style.height = `${payload.box.height * scaleY}px`
    aiTargetBox.classList.add('show')
  } else {
    aiTargetBox.classList.remove('show')
  }

  if (payload.kind === 'click' || payload.kind === 'type') {
    aiRipple.style.left = `${px}px`
    aiRipple.style.top = `${py}px`
    aiRipple.classList.remove('animate')
    void aiRipple.offsetWidth
    aiRipple.classList.add('animate')
  }

  if (cursorHideTimer) clearTimeout(cursorHideTimer)
  cursorHideTimer = setTimeout(() => {
    aiCursor.classList.remove('show')
    aiTargetBox.classList.remove('show')
  }, 2600)
}

function renderDrawer(): void {
  if (activeDrawerTab === 'actions') {
    if (actions.length === 0) {
      drawerBody.innerHTML = '<div class="muted-empty">暂无操作记录。连接 Chrome 后，你或 AI 的每一步操作都会实时显示在这里。</div>'
      return
    }
    drawerBody.innerHTML = actions
      .map(
        (a) =>
          `<div class="log-row">` +
          `<span class="log-time">${formatTime(a.timestamp)}</span>` +
          `<span class="tag ${a.ok ? a.actor : 'error'}">${a.actor === 'ai' ? 'AI' : a.actor === 'user' ? '你' : '系统'}</span>` +
          `<span class="log-text"><strong>${escapeHtml(a.action)}</strong> ${escapeHtml(a.detail)}${typeof a.durationMs === 'number' ? ` (${a.durationMs}ms)` : ''}</span>` +
          `</div>`
      )
      .join('')
    return
  }

  if (activeDrawerTab === 'console') {
    if (consoleLogs.length === 0) {
      drawerBody.innerHTML = '<div class="muted-empty">暂无浏览器 Console 日志或异常。</div>'
      return
    }
    drawerBody.innerHTML = consoleLogs
      .map(
        (c) =>
          `<div class="log-row">` +
          `<span class="log-time">${formatTime(c.timestamp)}</span>` +
          `<span class="tag ${c.level === 'error' ? 'error' : c.level === 'warning' ? 'warning' : 'system'}">${c.level.toUpperCase()}</span>` +
          `<span class="log-text">${escapeHtml(c.text)}</span>` +
          `</div>`
      )
      .join('')
    return
  }

  if (activeDrawerTab === 'network') {
    if (networkErrors.length === 0) {
      drawerBody.innerHTML = '<div class="muted-empty">暂无 4xx / 5xx 或失败的网络请求。</div>'
      return
    }
    drawerBody.innerHTML = networkErrors
      .map(
        (n) =>
          `<div class="log-row">` +
          `<span class="log-time">${formatTime(n.timestamp)}</span>` +
          `<span class="tag error">${escapeHtml(String(n.status))}</span>` +
          `<span class="log-text"><strong>${escapeHtml(n.method)}</strong> ${escapeHtml(n.url)} — ${escapeHtml(n.reason)}${typeof n.durationMs === 'number' ? ` (${n.durationMs}ms)` : ''}</span>` +
          `</div>`
      )
      .join('')
    return
  }

  if (activeDrawerTab === 'record') {
    const recControls =
      `<div class="mcp-card">` +
      `<div class="toolbar-inline">` +
      `<button id="btnRecStartStop" class="btn ${currentState?.recording ? 'rec-on' : 'primary'}">${currentState?.recording ? '⏹ 停止录制' : '⏺ 开始录制'}</button>` +
      `<button id="btnRecReplay" class="btn" ${recordedSteps.length > 0 ? '' : 'disabled'}>▶ 回放 (${recordedSteps.length})</button>` +
      `<button id="btnRecExport" class="btn" ${recordedSteps.length > 0 ? '' : 'disabled'}>导出 Playwright</button>` +
      `<button id="btnRecSave" class="btn" ${recordedSteps.length > 0 ? '' : 'disabled'}>💾 保存</button>` +
      `</div>`

    const stepsHtml =
      recordedSteps.length > 0
        ? recordedSteps
            .slice(-10)
            .map(
              (st, idx) =>
                `<div class="log-row"><span class="tag user">#${idx + 1}</span><span class="log-text"><strong>${st.kind}</strong> ${escapeHtml(st.url || st.selector || st.text || st.key || (typeof st.deltaY === 'number' ? `dy=${st.deltaY}` : `(${st.x},${st.y})`))}</span></div>`
            )
            .join('')
        : '<div class="muted-empty" style="padding:8px 4px;">点击「开始录制」后，你在小屏中的每次点击、输入、导航都会自动记录，可一键回放或导出 Playwright 脚本。</div>'

    const macrosHtml =
      savedMacros.length > 0
        ? `<div style="font-size:10.5px;font-weight:600;margin-top:4px;">已保存流程 (${savedMacros.length})</div>` +
          savedMacros
            .map(
              (m) =>
                `<div class="mcp-row"><span>${escapeHtml(m.name)} (${m.steps.length}步)</span>` +
                `<button class="btn" data-play-macro="${escapeHtml(m.id)}" style="height:20px;">▶</button>` +
                `<button class="btn" data-exp-macro="${escapeHtml(m.id)}" style="height:20px;">导出</button>` +
                `<button class="btn" data-del-macro="${escapeHtml(m.id)}" style="height:20px;">删</button></div>`
            )
            .join('')
        : ''

    drawerBody.innerHTML = `${recControls}${stepsHtml}${macrosHtml}</div>`

    const btnRecStartStop = document.getElementById('btnRecStartStop')
    if (btnRecStartStop) {
      btnRecStartStop.onclick = async () => {
        const res = await orca.plugin.request('stage.recordToggle', {})
        recordedSteps = res.steps
        renderState(res.state)
        renderDrawer()
      }
    }
    const btnRecReplay = document.getElementById('btnRecReplay')
    if (btnRecReplay) {
      btnRecReplay.onclick = async () => {
        showToast('正在回放录制步骤…')
        const res = await orca.plugin.request('stage.recordReplay', {})
        showToast(`已回放 ${res.replayedSteps} 步`)
      }
    }
    const btnRecExport = document.getElementById('btnRecExport')
    if (btnRecExport) {
      btnRecExport.onclick = async () => {
        const res = await orca.plugin.request('stage.recordExport', { format: 'playwright' })
        if (orca.files) {
          await orca.files.saveAs({ suggestedName: res.filename, mimeType: 'text/javascript', data: res.content })
        } else {
          await navigator.clipboard?.writeText(res.content)
        }
        showToast('已导出 Playwright 脚本')
      }
    }
    const btnRecSave = document.getElementById('btnRecSave')
    if (btnRecSave) {
      btnRecSave.onclick = async () => {
        const name = currentState?.activeTitle?.slice(0, 20) || `流程 ${savedMacros.length + 1}`
        const res = await orca.plugin.request('stage.recordSave', { name })
        savedMacros = res.macros
        showToast(`已保存「${name}」`)
        renderDrawer()
      }
    }
    drawerBody.querySelectorAll<HTMLButtonElement>('[data-play-macro]').forEach((b) => {
      b.onclick = async () => {
        const id = b.dataset.playMacro
        showToast('开始回放…')
        const res = await orca.plugin.request('stage.recordReplay', { id })
        showToast(`回放完成 (${res.replayedSteps}步)`)
      }
    })
    drawerBody.querySelectorAll<HTMLButtonElement>('[data-exp-macro]').forEach((b) => {
      b.onclick = async () => {
        const id = b.dataset.expMacro
        const res = await orca.plugin.request('stage.recordExport', { id, format: 'playwright' })
        if (orca.files) {
          await orca.files.saveAs({ suggestedName: res.filename, mimeType: 'text/javascript', data: res.content })
        }
        showToast('已导出 Playwright 脚本')
      }
    })
    drawerBody.querySelectorAll<HTMLButtonElement>('[data-del-macro]').forEach((b) => {
      b.onclick = async () => {
        const id = b.dataset.delMacro
        if (!id) return
        const res = await orca.plugin.request('stage.recordDelete', { id })
        savedMacros = res.macros
        renderDrawer()
      }
    })
    return
  }

  // MCP + Extension + Inspector tab
  const mcpUrl = currentState?.mcpUrl || 'http://127.0.0.1:19222/mcp'
  const mcpState = currentState?.mcpListening ? '运行中 · 22 工具' : '未监听'
  const extPath = currentState?.extensionPath || ''
  const extBadge = currentState?.extensionConnected
    ? currentState.extensionNeedsRefresh
      ? '已接入主 Chrome（待刷新升级）'
      : '已接入主 Chrome'
    : '未加载（可免重启直连主 Chrome）'
  const extRefreshHint = currentState?.extensionNeedsRefresh
    ? `<div style="padding:5px 7px;border-radius:6px;background:rgba(245,158,11,0.14);border:1px solid rgba(245,158,11,0.34);color:#d97706;font-size:10px;line-height:1.45;">有新版扩展可用：请在 <code>chrome://extensions</code> 点击刷新 ↻（启用无感多 Tab 标记与智能分组）。</div>`
    : ''
  const inspectHtml = lastInspect
    ? `<div class="mcp-row"><span>${escapeHtml(lastInspect.selector)}</span><button id="btnCopySel" class="btn" style="height:20px;">复制</button></div>` +
      `<div style="color:var(--orca-muted-foreground);font-size:10px;">文本：${escapeHtml(lastInspect.text || '(无)')} · ${lastInspect.rect.width}×${lastInspect.rect.height}</div>`
    : ''

  drawerBody.innerHTML =
    `<div class="mcp-card">` +
    `<div class="mcp-row"><span>MCP: ${escapeHtml(mcpUrl)} (${mcpState})</span><button id="btnCopyMcp" class="btn" style="height:20px;">复制</button></div>` +
    `<div class="mcp-row"><span>主 Chrome 扩展: ${escapeHtml(extBadge)}</span><button id="btnCopyExt" class="btn" style="height:20px;">复制目录</button></div>` +
    extRefreshHint +
    `<div class="toolbar-inline"><button id="btnScanDemo" class="btn" ${currentState?.connected ? '' : 'disabled'}>🔍 扫描当前页</button><button id="btnTogglePipTab" class="btn" ${currentState?.pipSupported ? '' : 'disabled'}>🪟 ${currentState?.pipOpen ? '关闭悬浮窗' : '打开悬浮窗'}</button></div>` +
    inspectHtml +
    `</div>`

  const btnCopyMcp = document.getElementById('btnCopyMcp')
  if (btnCopyMcp) {
    btnCopyMcp.onclick = () => {
      void navigator.clipboard?.writeText(mcpUrl)
      showToast('已复制 MCP 地址')
    }
  }
  const btnCopyExt = document.getElementById('btnCopyExt')
  if (btnCopyExt) {
    btnCopyExt.onclick = () => {
      void navigator.clipboard?.writeText(extPath)
      showToast('已复制扩展路径，在 chrome://extensions 加载即可')
    }
  }
  const btnCopySel = document.getElementById('btnCopySel')
  if (btnCopySel && lastInspect) {
    const sel = lastInspect.selector
    btnCopySel.onclick = () => {
      void navigator.clipboard?.writeText(sel)
      showToast('已复制 CSS 选择器')
    }
  }
  const btnScanDemo = document.getElementById('btnScanDemo')
  if (btnScanDemo) {
    btnScanDemo.onclick = async () => {
      const res = await orca.plugin.request('stage.runDemoAction')
      overlayElements = res.snapshot.elements
      renderOverlayElements()
      showToast(`扫描到 ${res.snapshot.elements.length} 个交互元素`)
      activeDrawerTab = 'actions'
      syncDrawerTabButtons()
      renderDrawer()
    }
  }
  const btnTogglePipTab = document.getElementById('btnTogglePipTab')
  if (btnTogglePipTab) {
    btnTogglePipTab.onclick = async () => {
      const res = await orca.plugin.request('stage.togglePip', {})
      renderState(res.state)
    }
  }
}

function syncDrawerTabButtons(): void {
  document.querySelectorAll<HTMLButtonElement>('.dtab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === activeDrawerTab)
  })
}

function mapEventToChromeCoords(ev: MouseEvent): { x: number; y: number } | null {
  const rect = viewportImg.getBoundingClientRect()
  if (!currentState || rect.width <= 0 || rect.height <= 0) return null
  const relX = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width))
  const relY = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height))
  return {
    x: Math.round(relX * currentState.viewportWidth),
    y: Math.round(relY * currentState.viewportHeight)
  }
}

function showInspectOverlay(el: InspectResult | null): void {
  lastInspect = el
  if (!el || !currentState) {
    inspectBox.style.display = 'none'
    return
  }
  const rect = viewportImg.getBoundingClientRect()
  const scaleX = rect.width / Math.max(1, currentState.viewportWidth)
  const scaleY = rect.height / Math.max(1, currentState.viewportHeight)
  inspectBox.style.left = `${el.rect.x * scaleX}px`
  inspectBox.style.top = `${el.rect.y * scaleY}px`
  inspectBox.style.width = `${el.rect.width * scaleX}px`
  inspectBox.style.height = `${el.rect.height * scaleY}px`
  inspectBox.style.display = 'block'
  activeDrawerTab = 'mcp'
  syncDrawerTabButtons()
  renderDrawer()
}

// Mouse / Wheel / Keyboard passthrough
// Codex-exact split: Watching mode (!aiPaused) never sends accidental clicks to real Chrome;
// double-click jumps straight to Chrome, while Takeover mode (aiPaused) forwards full mouse/keyboard/paste.
viewportBox.addEventListener('mousedown', async (ev) => {
  const pt = mapEventToChromeCoords(ev)
  if (!pt) return
  if (inspectMode) {
    ev.preventDefault()
    const res = await orca.plugin.request('stage.inspectAt', pt)
    showInspectOverlay(res.element)
    return
  }
  if (!currentState?.aiPaused) {
    if (ev.button !== 0) return
    if (ev.detail === 2) {
      ev.preventDefault()
      if (watchHintTimer) {
        clearTimeout(watchHintTimer)
        watchHintTimer = null
      }
      void handleFocusTab()
    } else if (ev.detail === 1) {
      if (watchHintTimer) clearTimeout(watchHintTimer)
      watchHintTimer = setTimeout(() => {
        watchHintTimer = null
        showToast('双击跳转 Chrome · 点「✋ 接管」可直控页面')
      }, 240)
    }
    return
  }
  imeSink.focus()
  const button = ev.button === 2 ? 'right' : ev.button === 1 ? 'middle' : 'left'
  void orca.plugin.request('stage.mouse', {
    type: 'mousePressed',
    x: pt.x,
    y: pt.y,
    button,
    clickCount: ev.detail || 1
  })
})

viewportBox.addEventListener('mouseup', (ev) => {
  if (inspectMode || !currentState?.aiPaused) return
  const pt = mapEventToChromeCoords(ev)
  if (!pt) return
  const button = ev.button === 2 ? 'right' : ev.button === 1 ? 'middle' : 'left'
  void orca.plugin.request('stage.mouse', {
    type: 'mouseReleased',
    x: pt.x,
    y: pt.y,
    button,
    clickCount: ev.detail || 1
  })
})

viewportBox.addEventListener('mousemove', (ev) => {
  // Performance: only stream mousemove hover events during active human takeover mode
  if (inspectMode || !currentState?.aiPaused) return
  const now = Date.now()
  if (now - lastMoveSentAt < 65) return
  const pt = mapEventToChromeCoords(ev)
  if (!pt) return
  lastMoveSentAt = now
  void orca.plugin.request('stage.mouse', {
    type: 'mouseMoved',
    x: pt.x,
    y: pt.y,
    button: 'none',
    clickCount: 0
  })
})

viewportBox.addEventListener(
  'wheel',
  (ev) => {
    const pt = mapEventToChromeCoords(ev)
    if (!pt) return
    ev.preventDefault()
    void orca.plugin.request('stage.wheel', { x: pt.x, y: pt.y, deltaX: ev.deltaX, deltaY: ev.deltaY })
  },
  { passive: false }
)

viewportBox.addEventListener('contextmenu', (ev) => ev.preventDefault())

imeSink.addEventListener('paste', (ev) => {
  if (!currentState?.aiPaused) return
  const text = ev.clipboardData?.getData('text')
  if (text) {
    ev.preventDefault()
    void orca.plugin.request('stage.insertText', { text })
  }
})
imeSink.addEventListener('compositionstart', () => { composing = true })
imeSink.addEventListener('compositionend', (ev) => {
  composing = false
  const text = ev.data || imeSink.value
  imeSink.value = ''
  if (text && currentState?.aiPaused) void orca.plugin.request('stage.insertText', { text })
})
imeSink.addEventListener('input', () => {
  if (composing) return
  const text = imeSink.value
  imeSink.value = ''
  if (text && currentState?.aiPaused) void orca.plugin.request('stage.insertText', { text })
})
imeSink.addEventListener('keydown', (ev) => {
  if (composing || !currentState?.aiPaused) return
  if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'v') return // handled by paste event
  const special = new Set([
    'Enter', 'Backspace', 'Tab', 'Escape',
    'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
    'Delete', 'Home', 'End', 'PageUp', 'PageDown'
  ])
  if (special.has(ev.key) || ev.metaKey || ev.ctrlKey) {
    ev.preventDefault()
    const modifiers = (ev.altKey ? 1 : 0) | (ev.ctrlKey ? 2 : 0) | (ev.metaKey ? 4 : 0) | (ev.shiftKey ? 8 : 0)
    void orca.plugin.request('stage.key', { type: 'keyDown', key: ev.key, code: ev.code, windowsVirtualKeyCode: ev.keyCode, modifiers })
    void orca.plugin.request('stage.key', { type: 'keyUp', key: ev.key, code: ev.code, windowsVirtualKeyCode: ev.keyCode, modifiers })
  }
})

// Mode & PiP toggles
btnToPro.onclick = async () => {
  const res = await orca.plugin.request('stage.setUiMode', { mode: 'pro' })
  renderState(res.state)
}
btnToCodex.onclick = async () => {
  const res = await orca.plugin.request('stage.setUiMode', { mode: 'codex' })
  renderState(res.state)
}

async function handleTogglePip(): Promise<void> {
  try {
    showToast(currentState?.pipOpen ? '正在收回悬浮小窗…' : '正在打开 macOS 悬浮小窗…')
    const res = await orca.plugin.request('stage.togglePip', {})
    renderState(res.state)
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err))
  }
}
btnPip.onclick = handleTogglePip
btnCodexPip.onclick = handleTogglePip

async function handleFocusTab(tabId?: string): Promise<void> {
  if (!currentState?.connected) return
  try {
    await orca.plugin.request('stage.focusTab', tabId ? { tabId } : {})
    showToast('已跳转到真实 Chrome 标签页')
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err))
  }
}
btnCodexJump.onclick = () => void handleFocusTab()
btnFocusTab.onclick = () => void handleFocusTab()
codexTitle.onclick = () => void handleFocusTab()
codexTitle.ondblclick = () => void handleFocusTab()
btnCodexWall.onclick = () => {
  codexWallOpen = !codexWallOpen
  renderCodexMultiTabs()
}
btnCodexWallClose.onclick = () => {
  codexWallOpen = false
  renderCodexMultiTabs()
}

cpBtnTakeover.onclick = async () => {
  if (currentState?.humanRequestReason) {
    const res = await orca.plugin.request('stage.resolveHumanRequest', { note: '极简胶囊交还 AI' })
    renderState(res.state)
    showToast('已交还控制权给 AI')
  } else {
    const res = await orca.plugin.request('stage.setPaused', { paused: !(currentState?.aiPaused ?? false) })
    renderState(res.state)
  }
}

cpBtnPin.onclick = async () => {
  const next = !(currentState?.pipPinned ?? false)
  const res = await orca.plugin.request('stage.setPinned', { pinned: next })
  renderState(res.state)
  showToast(next ? '已固定小窗，操作完毕后保持打开' : '已取消固定，操作完毕将自动收起')
}

btnPeekCurrent.onclick = async () => {
  if (tabs.length === 0) {
    const listed = await orca.plugin.request('stage.listTabs')
    tabs = listed.tabs
  }
  if (tabs.length === 0) {
    showToast('Chrome 暂无可预览的网页标签页')
    return
  }
  const res = await orca.plugin.request('stage.attachTab', { tabId: tabs[0].id })
  renderState(res.state)
}

cpBtnOverlay.onclick = async () => {
  const next = !(currentState?.overlayEnabled ?? false)
  const res = await orca.plugin.request('stage.setOverlay', { enabled: next })
  overlayElements = res.elements
  renderState(res.state)
  renderOverlayElements()
}

btnCopyExtPath.onclick = () => {
  if (currentState?.extensionPath) {
    void navigator.clipboard?.writeText(currentState.extensionPath)
    showToast('已复制扩展目录，请到 chrome://extensions 加载')
  }
}

// Toolbar actions
btnLaunchChrome.onclick = async () => {
  btnLaunchChrome.disabled = true
  btnLaunchChrome.textContent = '正在启动 Chrome…'
  try {
    const res = await orca.plugin.request('stage.launchChrome', {})
    renderState(res.state)
    renderTabs(res.tabs, res.state.activeTabId)
  } catch (err) {
    errorBanner.textContent = err instanceof Error ? err.message : String(err)
    errorBanner.classList.add('show')
  } finally {
    btnLaunchChrome.disabled = false
    btnLaunchChrome.textContent = '🚀 一键启动 Chrome（持久化登录态）'
  }
}

btnConnectExisting.onclick = async () => {
  btnConnectExisting.disabled = true
  try {
    const res = await orca.plugin.request('stage.connect', {})
    renderState(res.state)
    renderTabs(res.tabs, res.state.activeTabId)
  } finally {
    btnConnectExisting.disabled = false
  }
}

btnConn.onclick = async () => {
  if (currentState?.connected) {
    const res = await orca.plugin.request('stage.disconnect')
    renderState(res.state)
    renderTabs([], null)
  } else {
    const res = await orca.plugin.request('stage.connect', {})
    renderState(res.state)
    renderTabs(res.tabs, res.state.activeTabId)
  }
}

btnTakeover.onclick = async () => {
  const next = !(currentState?.aiPaused ?? false)
  const res = await orca.plugin.request('stage.setPaused', { paused: next })
  renderState(res.state)
}

btnResumeAi.onclick = async () => {
  const res = await orca.plugin.request('stage.resolveHumanRequest', { note: '用户点击交还给 AI' })
  renderState(res.state)
  showToast('已交还控制权给 AI')
}

btnOverlay.onclick = async () => {
  const next = !(currentState?.overlayEnabled ?? false)
  const res = await orca.plugin.request('stage.setOverlay', { enabled: next })
  overlayElements = res.elements
  renderState(res.state)
  renderOverlayElements()
  if (next) showToast(`已标注 ${overlayElements.length} 个交互元素`)
}

btnGrid.onclick = async () => {
  gridOpen = !gridOpen
  btnGrid.classList.toggle('active', gridOpen)
  if (gridOpen) {
    const res = await orca.plugin.request('stage.listTabs')
    renderTabs(res.tabs, res.activeTabId)
    renderTabGrid()
    tabGridWrap.classList.add('show')
  } else {
    tabGridWrap.classList.remove('show')
  }
}

btnGridClose.onclick = () => {
  gridOpen = false
  btnGrid.classList.remove('active')
  tabGridWrap.classList.remove('show')
}

btnGridNew.onclick = async () => {
  const res = await orca.plugin.request('stage.newTab', { url: 'https://www.google.com' })
  gridOpen = false
  btnGrid.classList.remove('active')
  tabGridWrap.classList.remove('show')
  renderState(res.state)
  renderTabs(res.tabs, res.state.activeTabId)
}

btnRecord.onclick = async () => {
  const res = await orca.plugin.request('stage.recordToggle', {})
  recordedSteps = res.steps
  renderState(res.state)
  activeDrawerTab = 'record'
  syncDrawerTabButtons()
  drawer.classList.remove('collapsed')
  renderDrawer()
}

btnPrivacy.onclick = () => {
  privacyBlur = !privacyBlur
  btnPrivacy.classList.toggle('active', privacyBlur)
  viewportBox.classList.toggle('privacy-blur', privacyBlur)
}

tabSelect.onchange = async () => {
  if (!tabSelect.value) return
  const res = await orca.plugin.request('stage.attachTab', { tabId: tabSelect.value })
  renderState(res.state)
}

btnNewTab.onclick = async () => {
  const res = await orca.plugin.request('stage.newTab', { url: 'https://www.google.com' })
  renderState(res.state)
  renderTabs(res.tabs, res.state.activeTabId)
}

btnCloseTab.onclick = async () => {
  if (!currentState?.activeTabId) return
  const res = await orca.plugin.request('stage.closeTab', { tabId: currentState.activeTabId })
  renderState(res.state)
  renderTabs(res.tabs, res.state.activeTabId)
}

deviceSelect.onchange = async () => {
  const device = deviceSelect.value as DevicePreset
  const res = await orca.plugin.request('stage.setDevice', { device })
  renderState(res.state)
  showToast(`视口已切换：${device}`)
}

presetSelect.onchange = async () => {
  const preset = presetSelect.value as StreamPreset
  const res = await orca.plugin.request('stage.setPreset', { preset })
  renderState(res.state)
}

btnBack.onclick = () => void orca.plugin.request('stage.history', { direction: 'back' })
btnForward.onclick = () => void orca.plugin.request('stage.history', { direction: 'forward' })
btnReload.onclick = () => void orca.plugin.request('stage.reload')

urlInput.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && urlInput.value.trim()) {
    void orca.plugin.request('stage.navigate', { url: urlInput.value.trim() })
    urlInput.blur()
  }
})

btnInspect.onclick = () => {
  inspectMode = !inspectMode
  btnInspect.classList.toggle('active', inspectMode)
  viewportBox.classList.toggle('inspect-mode', inspectMode)
  if (!inspectMode) inspectBox.style.display = 'none'
}

btnShot.onclick = async () => {
  if (!orca.files) return
  const res = await orca.plugin.request('stage.screenshot')
  const bin = atob(res.dataBase64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  await orca.files.saveAs({ suggestedName: res.filename, mimeType: 'image/png', data: bytes })
  showToast('已保存高清 PNG 截图')
}

btnCopyBug.onclick = async () => {
  const res = await orca.plugin.request('stage.buildBugReport', {
    ...(lastInspect?.selector ? { inspectedSelector: lastInspect.selector } : {})
  })
  await navigator.clipboard?.writeText(res.markdown)
  showToast('已复制 AI 排障诊断包，可直接粘贴到对话')
}

document.querySelectorAll<HTMLButtonElement>('.dtab').forEach((btn) => {
  btn.onclick = () => {
    const tab = btn.dataset.tab as typeof activeDrawerTab
    activeDrawerTab = tab
    syncDrawerTabButtons()
    drawer.classList.remove('collapsed')
    btnCollapse.textContent = '▾'
    renderDrawer()
  }
})

btnClear.onclick = async () => {
  const target =
    activeDrawerTab === 'console' || activeDrawerTab === 'network' || activeDrawerTab === 'actions'
      ? activeDrawerTab
      : 'all'
  await orca.plugin.request('stage.clearLogs', { target })
  if (target === 'actions' || target === 'all') actions = []
  if (target === 'console' || target === 'all') consoleLogs = []
  if (target === 'network' || target === 'all') networkErrors = []
  renderDrawer()
}

btnCollapse.onclick = () => {
  const collapsed = drawer.classList.toggle('collapsed')
  btnCollapse.textContent = collapsed ? '▴' : '▾'
}

window.addEventListener('resize', () => {
  if (currentState) renderState(currentState)
  if (currentState?.overlayEnabled) renderOverlayElements()
})

// Worker push subscriptions
orca.plugin.on('stage.frame', (frame) => renderFrame(frame))
orca.plugin.on('stage.tabThumb', (thumb) => {
  tabThumbs.set(thumb.tabId, thumb.data)
  renderCodexMultiTabs()
})
orca.plugin.on('stage.state', (s) => renderState(s))
orca.plugin.on('stage.tabs', (payload) => renderTabs(payload.tabs, payload.activeTabId, payload.operatedTabIds))
orca.plugin.on('stage.aiCursor', (payload) => renderAiCursor(payload))
orca.plugin.on('stage.overlay', (payload) => {
  overlayElements = payload.elements
  renderOverlayElements()
})
orca.plugin.on('stage.recorded', (payload) => {
  recordedSteps = payload.steps
  if (activeDrawerTab === 'record') renderDrawer()
})
orca.plugin.on('stage.action', (entry) => {
  actions = [entry, ...actions].slice(0, 80)
  if (activeDrawerTab === 'actions') renderDrawer()
})
orca.plugin.on('stage.console', (entry) => {
  consoleLogs = [entry, ...consoleLogs].slice(0, 80)
  if (activeDrawerTab === 'console') renderDrawer()
})
orca.plugin.on('stage.network', (entry) => {
  networkErrors = [entry, ...networkErrors].slice(0, 80)
  if (activeDrawerTab === 'network') renderDrawer()
})

// Bootstrap initial state
void orca.plugin
  .request('stage.getState')
  .then((res) => {
    actions = res.actions
    consoleLogs = res.consoleLogs
    networkErrors = res.networkErrors
    overlayElements = res.overlayElements
    recordedSteps = res.recordedSteps
    savedMacros = res.macros
    renderState(res.state)
    renderTabs(res.tabs, res.state.activeTabId)
    renderDrawer()
  })
  .catch((err) => {
    errorBanner.textContent = err instanceof Error ? err.message : String(err)
    errorBanner.classList.add('show')
  })
