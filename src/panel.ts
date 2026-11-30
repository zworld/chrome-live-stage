import type {
  ActionLogEntry,
  AiCursorPayload,
  ChromeTabInfo,
  ConsoleLogEntry,
  FramePayload,
  InspectResult,
  NetworkErrorEntry,
  StageState,
  StreamPreset
} from './protocol'

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id)
  if (!el) throw new Error(`Missing element #${id}`)
  return el as T
}

const statusPill = $<HTMLDivElement>('statusPill')
const statusText = $<HTMLSpanElement>('statusText')
const tabSelect = $<HTMLSelectElement>('tabSelect')
const btnNewTab = $<HTMLButtonElement>('btnNewTab')
const btnCloseTab = $<HTMLButtonElement>('btnCloseTab')
const btnTakeover = $<HTMLButtonElement>('btnTakeover')
const btnBack = $<HTMLButtonElement>('btnBack')
const btnForward = $<HTMLButtonElement>('btnForward')
const btnReload = $<HTMLButtonElement>('btnReload')
const urlInput = $<HTMLInputElement>('urlInput')
const presetSelect = $<HTMLSelectElement>('presetSelect')
const btnInspect = $<HTMLButtonElement>('btnInspect')
const btnShot = $<HTMLButtonElement>('btnShot')
const btnConn = $<HTMLButtonElement>('btnConn')
const stageWrap = $<HTMLDivElement>('stageWrap')
const floatingBanner = $<HTMLDivElement>('floatingBanner')
const viewportBox = $<HTMLDivElement>('viewportBox')
const viewportImg = $<HTMLImageElement>('viewportImg')
const stageCaption = $<HTMLDivElement>('stageCaption')
const inspectBox = $<HTMLDivElement>('inspectBox')
const aiCursor = $<HTMLDivElement>('aiCursor')
const aiCursorLabel = $<HTMLDivElement>('aiCursorLabel')
const aiRipple = $<HTMLDivElement>('aiRipple')
const imeSink = $<HTMLInputElement>('imeSink')
const emptyState = $<HTMLDivElement>('emptyState')
const errorBanner = $<HTMLDivElement>('errorBanner')
const btnLaunchChrome = $<HTMLButtonElement>('btnLaunchChrome')
const btnConnectExisting = $<HTMLButtonElement>('btnConnectExisting')
const drawer = $<HTMLDivElement>('drawer')
const drawerBody = $<HTMLDivElement>('drawerBody')
const consoleBadge = $<HTMLSpanElement>('consoleBadge')
const networkBadge = $<HTMLSpanElement>('networkBadge')
const btnClear = $<HTMLButtonElement>('btnClear')
const btnCollapse = $<HTMLButtonElement>('btnCollapse')

let currentState: StageState | null = null
let tabs: ChromeTabInfo[] = []
let actions: ActionLogEntry[] = []
let consoleLogs: ConsoleLogEntry[] = []
let networkErrors: NetworkErrorEntry[] = []
let activeDrawerTab: 'actions' | 'console' | 'network' | 'mcp' = 'actions'
let inspectMode = false
let lastInspect: InspectResult | null = null
let cursorHideTimer: ReturnType<typeof setTimeout> | null = null
let lastMoveSentAt = 0
let composing = false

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
  statusPill.className = `status-pill ${s.connected ? 'connected' : s.connecting ? 'connecting' : ''}`
  statusText.textContent = s.connecting
    ? '连接中…'
    : s.connected
      ? `Chrome :${s.cdpPort}`
      : '未连接'

  const enabled = s.connected && Boolean(s.activeTabId)
  tabSelect.disabled = !s.connected
  btnNewTab.disabled = !s.connected
  btnCloseTab.disabled = !enabled
  btnBack.disabled = !enabled
  btnForward.disabled = !enabled
  btnReload.disabled = !enabled
  urlInput.disabled = !enabled
  btnInspect.disabled = !enabled
  btnShot.disabled = !enabled
  presetSelect.value = s.streamPreset

  if (document.activeElement !== urlInput) {
    urlInput.value = s.activeUrl || ''
  }

  if (s.aiPaused) {
    btnTakeover.className = 'btn takeover-on'
    btnTakeover.textContent = '✋ 接管中'
    stageWrap.classList.add('paused')
    stageWrap.classList.remove('ai-busy')
    floatingBanner.className = 'floating-banner paused'
    floatingBanner.textContent = '✋ 人工接管中 — AI 已暂停'
  } else if (s.aiBusy) {
    btnTakeover.className = 'btn takeover-off'
    btnTakeover.textContent = '🤖 操作中'
    stageWrap.classList.remove('paused')
    stageWrap.classList.add('ai-busy')
    floatingBanner.className = 'floating-banner ai'
    floatingBanner.textContent = `🤖 ${s.aiStatusText}`
  } else {
    btnTakeover.className = 'btn takeover-off'
    btnTakeover.textContent = '🤖 AI可控'
    stageWrap.classList.remove('paused', 'ai-busy')
    floatingBanner.className = 'floating-banner'
    floatingBanner.textContent = ''
  }

  if (s.connected) {
    emptyState.classList.add('hidden')
    viewportBox.classList.add('visible')
    stageCaption.classList.add('visible')
    stageCaption.textContent = `${s.viewportWidth}×${s.viewportHeight} · 直接点击/滚轮/打字操控真实 Chrome`
  } else {
    emptyState.classList.remove('hidden')
    viewportBox.classList.remove('visible')
    stageCaption.classList.remove('visible')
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

  if (activeDrawerTab === 'mcp') renderDrawer()
}

function renderTabs(list: ChromeTabInfo[], activeId: string | null): void {
  tabs = list
  tabSelect.innerHTML = ''
  if (list.length === 0) {
    const opt = document.createElement('option')
    opt.value = ''
    opt.textContent = '暂无标签页'
    tabSelect.appendChild(opt)
    return
  }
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
    opt.textContent = host ? `${label.slice(0, 32)} (${host})` : label.slice(0, 42)
    if (t.id === activeId) opt.selected = true
    tabSelect.appendChild(opt)
  }
}

function renderFrame(frame: FramePayload): void {
  viewportImg.src = `data:image/jpeg;base64,${frame.data}`
  viewportBox.classList.add('visible')
  emptyState.classList.add('hidden')
}

function renderAiCursor(payload: AiCursorPayload): void {
  const rect = viewportImg.getBoundingClientRect()
  if (rect.width === 0 || rect.height === 0 || payload.width <= 0 || payload.height <= 0) return

  const px = (payload.x / payload.width) * rect.width
  const py = (payload.y / payload.height) * rect.height
  aiCursor.style.left = `${px}px`
  aiCursor.style.top = `${py}px`
  aiCursorLabel.textContent = `🤖 ${payload.label}`
  aiCursor.classList.add('show')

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
  }, 2400)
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
          `<span class="log-text"><strong>${escapeHtml(n.method)}</strong> ${escapeHtml(n.url)} — ${escapeHtml(n.reason)}</span>` +
          `</div>`
      )
      .join('')
    return
  }

  // mcp + element inspector tab
  const mcpUrl = currentState?.mcpUrl || 'http://127.0.0.1:19222/mcp'
  const mcpState = currentState?.mcpListening ? '运行中 (已向 Orca 所有 Agent 暴露)' : '未监听'
  const inspectHtml = lastInspect
    ? `<div class="mcp-row"><span>${escapeHtml(lastInspect.selector)}</span><button id="btnCopySel" class="btn" style="height:22px;">复制选择器</button></div>` +
      `<div style="color:var(--orca-muted-foreground);font-size:10.5px;">文本：${escapeHtml(lastInspect.text || '(无)')} · 尺寸：${lastInspect.rect.width}×${lastInspect.rect.height}</div>`
    : `<div style="color:var(--orca-muted-foreground);font-size:10.5px;">点工具栏 🎯 后，再点小屏任意位置即可查看元素选择器与坐标。</div>`

  drawerBody.innerHTML =
    `<div class="mcp-card">` +
    `<div class="mcp-row"><span>MCP: ${escapeHtml(mcpUrl)} (${mcpState})</span><button id="btnCopyMcp" class="btn" style="height:22px;">复制地址</button></div>` +
    `<div style="display:flex;gap:6px;"><button id="btnScanDemo" class="btn" style="height:24px;" ${currentState?.connected ? '' : 'disabled'}>🔍 测试 AI 扫描当前页</button></div>` +
    inspectHtml +
    `</div>`

  const btnCopyMcp = document.getElementById('btnCopyMcp')
  if (btnCopyMcp) {
    btnCopyMcp.onclick = () => void navigator.clipboard?.writeText(mcpUrl)
  }
  const btnCopySel = document.getElementById('btnCopySel')
  if (btnCopySel && lastInspect) {
    const sel = lastInspect.selector
    btnCopySel.onclick = () => void navigator.clipboard?.writeText(sel)
  }
  const btnScanDemo = document.getElementById('btnScanDemo')
  if (btnScanDemo) {
    btnScanDemo.onclick = async () => {
      await orca.plugin.request('stage.runDemoAction')
      activeDrawerTab = 'actions'
      syncDrawerTabButtons()
      renderDrawer()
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
viewportBox.addEventListener('mousedown', async (ev) => {
  const pt = mapEventToChromeCoords(ev)
  if (!pt) return
  imeSink.focus()
  if (inspectMode) {
    ev.preventDefault()
    const res = await orca.plugin.request('stage.inspectAt', pt)
    showInspectOverlay(res.element)
    return
  }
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
  if (inspectMode) return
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
  if (inspectMode) return
  const now = Date.now()
  if (now - lastMoveSentAt < 60) return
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
    void orca.plugin.request('stage.wheel', {
      x: pt.x,
      y: pt.y,
      deltaX: ev.deltaX,
      deltaY: ev.deltaY
    })
  },
  { passive: false }
)

viewportBox.addEventListener('contextmenu', (ev) => ev.preventDefault())

imeSink.addEventListener('compositionstart', () => {
  composing = true
})

imeSink.addEventListener('compositionend', (ev) => {
  composing = false
  const text = ev.data || imeSink.value
  imeSink.value = ''
  if (text) {
    void orca.plugin.request('stage.insertText', { text })
  }
})

imeSink.addEventListener('input', () => {
  if (composing) return
  const text = imeSink.value
  imeSink.value = ''
  if (text) {
    void orca.plugin.request('stage.insertText', { text })
  }
})

imeSink.addEventListener('keydown', (ev) => {
  if (composing) return
  const special = new Set([
    'Enter',
    'Backspace',
    'Tab',
    'Escape',
    'ArrowUp',
    'ArrowDown',
    'ArrowLeft',
    'ArrowRight',
    'Delete',
    'Home',
    'End',
    'PageUp',
    'PageDown'
  ])
  if (special.has(ev.key) || ev.metaKey || ev.ctrlKey) {
    ev.preventDefault()
    const modifiers =
      (ev.altKey ? 1 : 0) | (ev.ctrlKey ? 2 : 0) | (ev.metaKey ? 4 : 0) | (ev.shiftKey ? 8 : 0)
    void orca.plugin.request('stage.key', {
      type: 'keyDown',
      key: ev.key,
      code: ev.code,
      windowsVirtualKeyCode: ev.keyCode,
      modifiers
    })
    void orca.plugin.request('stage.key', {
      type: 'keyUp',
      key: ev.key,
      code: ev.code,
      windowsVirtualKeyCode: ev.keyCode,
      modifiers
    })
  }
})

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

btnTakeover.onclick = async () => {
  const next = !(currentState?.aiPaused ?? false)
  const res = await orca.plugin.request('stage.setPaused', { paused: next })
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

presetSelect.onchange = async () => {
  const preset = presetSelect.value as StreamPreset
  const res = await orca.plugin.request('stage.setPreset', { preset })
  renderState(res.state)
}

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
  await orca.files.saveAs({
    suggestedName: res.filename,
    mimeType: 'image/png',
    data: bytes
  })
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
  const target = activeDrawerTab === 'mcp' ? 'all' : activeDrawerTab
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

// Subscribe to live worker pushes
orca.plugin.on('stage.frame', (frame) => renderFrame(frame))
orca.plugin.on('stage.state', (s) => renderState(s))
orca.plugin.on('stage.tabs', (payload) => renderTabs(payload.tabs, payload.activeTabId))
orca.plugin.on('stage.aiCursor', (payload) => renderAiCursor(payload))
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

// Bootstrap initial snapshot
void orca.plugin
  .request('stage.getState')
  .then((res) => {
    actions = res.actions
    consoleLogs = res.consoleLogs
    networkErrors = res.networkErrors
    renderState(res.state)
    renderTabs(res.tabs, res.state.activeTabId)
    renderDrawer()
  })
  .catch((err) => {
    errorBanner.textContent = err instanceof Error ? err.message : String(err)
    errorBanner.classList.add('show')
  })
