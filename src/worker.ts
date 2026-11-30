import type { OrcaWorkerApi } from 'orca/worker'
import {
  CdpPageClient,
  discoverChromeEndpoint,
  launchDebugChrome,
  probeCdpPort
} from './cdp-client'
import { LocalMcpBridge, type McpToolDef } from './mcp-server'
import type {
  ActionLogEntry,
  ChromeTabInfo,
  ConsoleLogEntry,
  NetworkErrorEntry,
  StageState,
  StreamPreset
} from './protocol'

const MAX_LOG_ITEMS = 80

let activeCleanup: (() => Promise<void>) | null = null

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
}

export const MCP_TOOLS: McpToolDef[] = [
  {
    name: 'chrome_status',
    description: '获取 Chrome Live Stage 当前连接状态、活跃标签页、AI 接管暂停状态与错误计数。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'chrome_connect',
    description: '自动连接本机已开启调试的 Chrome；若未运行且 launchIfMissing=true，则拉起持久化登录态 Chrome。',
    inputSchema: {
      type: 'object',
      properties: {
        port: { type: 'integer', description: '可选 CDP 端口，默认使用插件设置' },
        launchIfMissing: { type: 'boolean', description: '未检测到可连接 Chrome 时是否自动启动' },
        url: { type: 'string', description: '启动时打开的初始 URL' }
      }
    }
  },
  {
    name: 'chrome_list_tabs',
    description: '列出当前真实 Chrome 中所有可操作的网页标签页。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'chrome_switch_tab',
    description: '切换到指定 tabId 并在 Orca 小屏实时直播该标签页。',
    inputSchema: {
      type: 'object',
      required: ['tabId'],
      properties: { tabId: { type: 'string' } }
    }
  },
  {
    name: 'chrome_new_tab',
    description: '在真实 Chrome 中新建标签页并自动在 Orca 小屏显示。',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: '目标 URL' } }
    }
  },
  {
    name: 'chrome_navigate',
    description: '让当前标签页导航到指定 URL，或执行 back / forward / reload。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要访问的网址' },
        action: { type: 'string', enum: ['goto', 'back', 'forward', 'reload'] }
      }
    }
  },
  {
    name: 'chrome_snapshot',
    description: '读取当前页面可视化交互元素清单（@e1, @e2...）与页面文本摘要，供后续精准点击与输入。',
    inputSchema: {
      type: 'object',
      properties: { maxElements: { type: 'integer', description: '最多返回元素数，默认 80' } }
    }
  },
  {
    name: 'chrome_click',
    description: '在真实 Chrome 中点击元素（支持 @eN 引用、CSS selector 或 x/y 坐标），并在 Orca 小屏播放 AI 光标与点击波纹。',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: '来自 chrome_snapshot 的元素引用，如 @e3' },
        selector: { type: 'string', description: 'CSS 选择器' },
        x: { type: 'number' },
        y: { type: 'number' },
        doubleClick: { type: 'boolean' }
      }
    }
  },
  {
    name: 'chrome_type',
    description: '向指定输入框输入文本（支持中文），可选先清空并按回车提交；同步在小屏显示 AI 输入提示。',
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        ref: { type: 'string', description: '元素引用，如 @e5' },
        selector: { type: 'string' },
        text: { type: 'string' },
        clear: { type: 'boolean', description: '输入前是否清空原有内容' },
        submit: { type: 'boolean', description: '输入后是否按 Enter 提交' }
      }
    }
  },
  {
    name: 'chrome_press_key',
    description: '在当前焦点按下按键，例如 Enter、Escape、Tab、ArrowDown、Backspace。',
    inputSchema: {
      type: 'object',
      required: ['key'],
      properties: { key: { type: 'string' } }
    }
  },
  {
    name: 'chrome_scroll',
    description: '滚动当前页面（deltaY > 0 向下滚动，deltaY < 0 向上滚动）。',
    inputSchema: {
      type: 'object',
      properties: {
        deltaY: { type: 'number', description: '纵向滚动像素，默认 480' },
        deltaX: { type: 'number', description: '横向滚动像素，默认 0' }
      }
    }
  },
  {
    name: 'chrome_wait',
    description: '等待页面出现指定文本或 CSS 选择器，或等待固定毫秒数。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        selector: { type: 'string' },
        timeoutMs: { type: 'integer', description: '最长等待毫秒数，默认 8000' }
      }
    }
  },
  {
    name: 'chrome_eval',
    description: '在当前页面上下文中执行一段 JavaScript 并返回 JSON 可序列化结果。',
    inputSchema: {
      type: 'object',
      required: ['expression'],
      properties: { expression: { type: 'string' } }
    }
  },
  {
    name: 'chrome_diagnostics',
    description: '读取当前标签页最近捕获的 Console 日志/报错以及 Network 4xx/5xx 失败请求。',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', description: '每类最多返回条数，默认 20' } }
    }
  }
]

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const settings = await orca.settings.get().catch(() => ({}))
  let cdpPort = typeof settings.cdpPort === 'number' ? settings.cdpPort : 9222
  let mcpPort = typeof settings.mcpPort === 'number' ? settings.mcpPort : 19222
  let streamPreset: StreamPreset =
    settings.streamPreset === 'lite' || settings.streamPreset === 'sharp'
      ? settings.streamPreset
      : 'balanced'
  let autoDiscover = settings.autoDiscover !== false
  let chromeProfileDir = typeof settings.chromeProfileDir === 'string' ? settings.chromeProfileDir : ''

  let tabs: ChromeTabInfo[] = []
  let actions: ActionLogEntry[] = []
  let consoleLogs: ConsoleLogEntry[] = []
  let networkErrors: NetworkErrorEntry[] = []

  const state: StageState = {
    connected: false,
    connecting: false,
    cdpPort,
    cdpSource: null,
    browserVersion: null,
    mcpUrl: `http://127.0.0.1:${mcpPort}/mcp`,
    mcpListening: false,
    activeTabId: null,
    activeUrl: '',
    activeTitle: '',
    viewportWidth: 1280,
    viewportHeight: 800,
    streaming: false,
    streamPreset,
    aiPaused: false,
    aiBusy: false,
    aiStatusText: '待命中',
    consoleErrorCount: 0,
    networkErrorCount: 0,
    lastError: null
  }

  function pushState(): void {
    orca.panels.post('stage.state', { ...state })
    void updateStatusBar()
  }

  async function updateStatusBar(): Promise<void> {
    try {
      const text = state.aiPaused
        ? 'Chrome: 人工接管中'
        : state.aiBusy
          ? `Chrome: AI 操作中`
          : state.connected
            ? `Chrome: ${state.activeTitle ? state.activeTitle.slice(0, 14) : '已连接'}`
            : 'Chrome: 未连接'
      const tone = state.aiPaused
        ? 'warning'
        : state.connected
          ? 'success'
          : 'neutral'
      await orca.host.call('statusBar.update', {
        id: 'chrome-status',
        text,
        tone,
        tooltip: state.connected
          ? `已连接 ${state.browserVersion || 'Chrome'} (:${state.cdpPort}) · MCP ${state.mcpUrl}`
          : 'Chrome Live Stage — 点击连接真实 Chrome'
      })
    } catch {
      // ignore in headless/test host without statusBar
    }
  }

  function recordAction(
    actor: ActionLogEntry['actor'],
    action: string,
    detail: string,
    ok = true,
    durationMs?: number
  ): void {
    const entry: ActionLogEntry = {
      id: makeId('act'),
      actor,
      action,
      detail: detail.slice(0, 220),
      ok,
      timestamp: Date.now()
    }
    if (typeof durationMs === 'number') {
      entry.durationMs = durationMs
    }
    actions = [entry, ...actions].slice(0, MAX_LOG_ITEMS)
    orca.panels.post('stage.action', entry)
  }

  function emitAiCursor(
    x: number,
    y: number,
    kind: 'move' | 'click' | 'type' | 'scroll' | 'navigate' | 'done',
    label: string
  ): void {
    const vp = cdp.viewport
    orca.panels.post('stage.aiCursor', {
      x,
      y,
      width: vp.width,
      height: vp.height,
      kind,
      label: label.slice(0, 60),
      timestamp: Date.now()
    })
  }

  const cdp = new CdpPageClient({
    onFrame: (frame) => {
      state.viewportWidth = frame.width
      state.viewportHeight = frame.height
      state.streaming = true
      orca.panels.post('stage.frame', frame)
    },
    onConsole: (entry) => {
      consoleLogs = [entry, ...consoleLogs].slice(0, MAX_LOG_ITEMS)
      if (entry.level === 'error') {
        state.consoleErrorCount += 1
        pushState()
      }
      orca.panels.post('stage.console', entry)
    },
    onNetworkError: (entry) => {
      networkErrors = [entry, ...networkErrors].slice(0, MAX_LOG_ITEMS)
      state.networkErrorCount += 1
      pushState()
      orca.panels.post('stage.network', entry)
    },
    onNavigation: (url, title) => {
      state.activeUrl = url
      if (title) state.activeTitle = title
      pushState()
      void refreshTabs()
    },
    onDisconnected: () => {
      state.streaming = false
      state.activeTabId = null
      void refreshTabs().then((list) => {
        if (list.length === 0) {
          state.connected = false
          state.cdpSource = null
          pushState()
        }
      })
    },
    onLog: (msg) => orca.log(msg)
  })

  async function refreshTabs(): Promise<ChromeTabInfo[]> {
    if (!cdp.isConnected) {
      tabs = []
      orca.panels.post('stage.tabs', { tabs, activeTabId: null })
      return tabs
    }
    try {
      tabs = await cdp.listTabs()
      const current = tabs.find((t) => t.id === state.activeTabId)
      if (current) {
        state.activeTitle = current.title
        state.activeUrl = current.url
      }
      orca.panels.post('stage.tabs', { tabs, activeTabId: state.activeTabId })
      return tabs
    } catch {
      return tabs
    }
  }

  async function attachTabById(tabId: string): Promise<void> {
    const list = await refreshTabs()
    const target = list.find((t) => t.id === tabId) || list[0]
    if (!target) throw new Error('Chrome 当前没有可附加的网页标签页')
    await cdp.attachToTab(target, state.streamPreset)
    state.activeTabId = target.id
    state.activeUrl = target.url
    state.activeTitle = target.title
    state.streaming = cdp.isStreaming
    state.viewportWidth = cdp.viewport.width
    state.viewportHeight = cdp.viewport.height
    state.lastError = null
    orca.panels.post('stage.tabs', { tabs: list, activeTabId: state.activeTabId })
    pushState()
  }

  async function connectChrome(overridePort?: number): Promise<{ state: StageState; tabs: ChromeTabInfo[] }> {
    const targetPort = overridePort || cdpPort
    state.connecting = true
    state.lastError = null
    pushState()
    try {
      const endpoint = overridePort
        ? await probeCdpPort(targetPort)
        : await discoverChromeEndpoint(targetPort)
      if (!endpoint) {
        state.connected = false
        state.connecting = false
        state.cdpSource = null
        state.lastError = `未检测到可调试的 Chrome（端口 ${targetPort}）。可点「一键启动 Chrome」或打开 chrome://inspect/#remote-debugging。`
        pushState()
        return { state: { ...state }, tabs: [] }
      }
      cdp.setEndpoint(endpoint)
      state.connected = true
      state.connecting = false
      state.cdpPort = endpoint.port
      state.cdpSource = endpoint.source
      state.browserVersion = endpoint.browserVersion
      const list = await refreshTabs()
      if (list.length > 0) {
        await attachTabById(list[0].id)
      } else {
        pushState()
      }
      recordAction('system', '连接 Chrome', `${endpoint.browserVersion} (:${endpoint.port})`)
      return { state: { ...state }, tabs: list }
    } catch (err) {
      state.connected = false
      state.connecting = false
      state.lastError = err instanceof Error ? err.message : String(err)
      pushState()
      throw err
    }
  }

  async function launchAndConnectChrome(initialUrl?: string): Promise<{ state: StageState; tabs: ChromeTabInfo[] }> {
    state.connecting = true
    state.lastError = null
    pushState()
    try {
      const endpoint = await launchDebugChrome({
        port: cdpPort,
        profileDir: chromeProfileDir,
        initialUrl: initialUrl || 'https://www.google.com'
      })
      cdp.setEndpoint(endpoint)
      state.connected = true
      state.connecting = false
      state.cdpPort = endpoint.port
      state.cdpSource = endpoint.source
      state.browserVersion = endpoint.browserVersion
      const list = await refreshTabs()
      if (list.length > 0) {
        await attachTabById(list[0].id)
      } else {
        pushState()
      }
      recordAction('system', '启动 Chrome', `持久化调试实例已就绪 (:${endpoint.port})`)
      return { state: { ...state }, tabs: list }
    } catch (err) {
      state.connecting = false
      state.lastError = err instanceof Error ? err.message : String(err)
      pushState()
      throw err
    }
  }

  async function ensureAttachedForAi(): Promise<void> {
    if (!cdp.isConnected) {
      const res = await connectChrome()
      if (!res.state.connected) {
        throw new Error(res.state.lastError || '尚未连接 Chrome，请先调用 chrome_connect 或在 Orca 小屏点击启动 Chrome')
      }
    }
    if (!cdp.isAttached) {
      const list = await refreshTabs()
      if (list.length === 0) {
        const created = await cdp.createTab('about:blank')
        await attachTabById(created.id)
      } else {
        await attachTabById(list[0].id)
      }
    }
  }

  async function runAiAction<T>(
    actionName: string,
    detail: string,
    mutating: boolean,
    fn: () => Promise<T>
  ): Promise<T> {
    if (mutating && state.aiPaused) {
      recordAction('ai', `${actionName}（已拦截）`, '当前处于人工接管模式，等待用户恢复 AI', false)
      throw new Error(
        '用户已在 Chrome Live Stage 小屏开启「人工接管/暂停 AI」。请暂停操作，提示用户在小屏内完成操作并点击「恢复 AI」。'
      )
    }
    const start = Date.now()
    state.aiBusy = true
    state.aiStatusText = `${actionName}: ${detail.slice(0, 32)}`
    pushState()
    try {
      const result = await fn()
      recordAction('ai', actionName, detail, true, Date.now() - start)
      return result
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      recordAction('ai', actionName, `${detail} → ${msg}`, false, Date.now() - start)
      throw err
    } finally {
      state.aiBusy = false
      state.aiStatusText = state.aiPaused ? '人工接管中' : '待命中'
      pushState()
    }
  }

  async function handleMcpTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case 'chrome_status':
        return { state: { ...state }, tabCount: tabs.length }

      case 'chrome_connect': {
        const port = typeof args.port === 'number' ? args.port : undefined
        const res = await connectChrome(port)
        if (!res.state.connected && args.launchIfMissing) {
          return await launchAndConnectChrome(typeof args.url === 'string' ? args.url : undefined)
        }
        return res
      }

      case 'chrome_list_tabs': {
        await ensureAttachedForAi()
        return { activeTabId: state.activeTabId, tabs: await refreshTabs() }
      }

      case 'chrome_switch_tab': {
        const tabId = String(args.tabId || '')
        return await runAiAction('切换标签页', tabId, true, async () => {
          await ensureAttachedForAi()
          await attachTabById(tabId)
          return { activeTabId: state.activeTabId, url: state.activeUrl, title: state.activeTitle }
        })
      }

      case 'chrome_new_tab': {
        const url = typeof args.url === 'string' ? args.url : 'about:blank'
        return await runAiAction('新建标签页', url, true, async () => {
          if (!cdp.isConnected) await ensureAttachedForAi()
          const tab = await cdp.createTab(url)
          await attachTabById(tab.id)
          return { tab, activeTabId: state.activeTabId }
        })
      }

      case 'chrome_navigate': {
        const navAction = String(args.action || 'goto')
        const url = typeof args.url === 'string' ? args.url : ''
        return await runAiAction('导航', url || navAction, true, async () => {
          await ensureAttachedForAi()
          emitAiCursor(state.viewportWidth / 2, 24, 'navigate', url || navAction)
          if (navAction === 'back' || navAction === 'forward') {
            await cdp.history(navAction)
          } else if (navAction === 'reload') {
            await cdp.reload()
          } else {
            await cdp.navigate(url)
          }
          await new Promise((r) => setTimeout(r, 400))
          await refreshTabs()
          return { ok: true, url: state.activeUrl, title: state.activeTitle }
        })
      }

      case 'chrome_snapshot': {
        const maxElements = typeof args.maxElements === 'number' ? args.maxElements : 80
        return await runAiAction('读取页面快照', `最多 ${maxElements} 元素`, false, async () => {
          await ensureAttachedForAi()
          return await cdp.getPageSnapshot(maxElements)
        })
      }

      case 'chrome_click': {
        const target = {
          ref: typeof args.ref === 'string' ? args.ref : undefined,
          selector: typeof args.selector === 'string' ? args.selector : undefined,
          x: typeof args.x === 'number' ? args.x : undefined,
          y: typeof args.y === 'number' ? args.y : undefined
        }
        const detail = target.ref || target.selector || `(${target.x}, ${target.y})`
        return await runAiAction('点击', detail, true, async () => {
          await ensureAttachedForAi()
          const pt = await cdp.resolveTargetPoint(target)
          emitAiCursor(pt.x, pt.y, 'click', `点击 ${pt.label}`)
          await cdp.clickAt(pt.x, pt.y, args.doubleClick ? 2 : 1)
          return { ok: true, clicked: pt }
        })
      }

      case 'chrome_type': {
        const text = String(args.text ?? '')
        const target = {
          ref: typeof args.ref === 'string' ? args.ref : undefined,
          selector: typeof args.selector === 'string' ? args.selector : undefined
        }
        const detail = `${target.ref || target.selector || '当前焦点'} ← "${text.slice(0, 24)}"`
        return await runAiAction('输入文本', detail, true, async () => {
          await ensureAttachedForAi()
          if (target.ref || target.selector) {
            const pt = await cdp.resolveTargetPoint(target)
            emitAiCursor(pt.x, pt.y, 'type', `输入 "${text.slice(0, 18)}"`)
            await cdp.clickAt(pt.x, pt.y, 1)
          } else {
            emitAiCursor(state.viewportWidth / 2, state.viewportHeight / 2, 'type', `输入 "${text.slice(0, 18)}"`)
          }
          if (args.clear) {
            await cdp.evalJs(
              `(() => { const a = document.activeElement; if (a && 'value' in a) { a.value = ''; a.dispatchEvent(new Event('input', { bubbles: true })); } })()`
            )
          }
          await cdp.insertText(text)
          if (args.submit) {
            await cdp.pressNamedKey('Enter')
          }
          return { ok: true, typed: text.length }
        })
      }

      case 'chrome_press_key': {
        const key = String(args.key || 'Enter')
        return await runAiAction('按键', key, true, async () => {
          await ensureAttachedForAi()
          await cdp.pressNamedKey(key)
          return { ok: true, key }
        })
      }

      case 'chrome_scroll': {
        const deltaY = typeof args.deltaY === 'number' ? args.deltaY : 480
        const deltaX = typeof args.deltaX === 'number' ? args.deltaX : 0
        return await runAiAction('滚动页面', `dy=${deltaY}`, true, async () => {
          await ensureAttachedForAi()
          const cx = Math.round(state.viewportWidth / 2)
          const cy = Math.round(state.viewportHeight / 2)
          emitAiCursor(cx, cy, 'scroll', deltaY >= 0 ? '向下滚动' : '向上滚动')
          await cdp.dispatchWheel(cx, cy, deltaX, deltaY)
          return { ok: true, deltaX, deltaY }
        })
      }

      case 'chrome_wait': {
        const timeoutMs = Math.min(30_000, Math.max(200, Number(args.timeoutMs || 8000)))
        const text = typeof args.text === 'string' ? args.text : ''
        const selector = typeof args.selector === 'string' ? args.selector : ''
        return await runAiAction('等待条件', text || selector || `${timeoutMs}ms`, false, async () => {
          await ensureAttachedForAi()
          if (!text && !selector) {
            await new Promise((r) => setTimeout(r, timeoutMs))
            return { ok: true, waitedMs: timeoutMs }
          }
          const deadline = Date.now() + timeoutMs
          while (Date.now() < deadline) {
            const matched = await cdp.evalJs<boolean>(`(() => {
              if (${JSON.stringify(selector)} && document.querySelector(${JSON.stringify(selector)})) return true;
              if (${JSON.stringify(text)} && (document.body?.innerText || '').includes(${JSON.stringify(text)})) return true;
              return false;
            })()`)
            if (matched) return { ok: true, matched: text || selector }
            await new Promise((r) => setTimeout(r, 250))
          }
          throw new Error(`等待超时 (${timeoutMs}ms): ${text || selector}`)
        })
      }

      case 'chrome_eval': {
        const expression = String(args.expression || '')
        return await runAiAction('执行 JS', expression.slice(0, 48), true, async () => {
          await ensureAttachedForAi()
          const value = await cdp.evalJs(expression)
          return { ok: true, value }
        })
      }

      case 'chrome_diagnostics': {
        const limit = typeof args.limit === 'number' ? args.limit : 20
        return {
          consoleErrorCount: state.consoleErrorCount,
          networkErrorCount: state.networkErrorCount,
          consoleLogs: consoleLogs.slice(0, limit),
          networkErrors: networkErrors.slice(0, limit)
        }
      }

      default:
        throw new Error(`未知工具: ${name}`)
    }
  }

  const mcpBridge = new LocalMcpBridge({
    listTools: () => MCP_TOOLS,
    callTool: handleMcpTool,
    getStatus: () => ({ ...state }),
    onLog: (msg) => orca.log(msg)
  })

  // Start local MCP bridge unless running inside unit tests (avoid port collision during test runs)
  const isTestEnv = Boolean(process.env.NODE_TEST_CONTEXT || process.env.ORCA_PLUGIN_TEST)
  if (!isTestEnv) {
    try {
      await mcpBridge.start(mcpPort)
      state.mcpListening = true
      state.mcpUrl = mcpBridge.url
    } catch (err) {
      state.mcpListening = false
      orca.log(`MCP bridge start warning: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // Panel request handlers
  orca.panels.handle('stage.getState', async () => ({
    state: { ...state },
    tabs: [...tabs],
    actions: [...actions],
    consoleLogs: [...consoleLogs],
    networkErrors: [...networkErrors]
  }))

  orca.panels.handle('stage.connect', async (input) => {
    return await connectChrome(input?.port)
  })

  orca.panels.handle('stage.disconnect', async () => {
    cdp.disconnectAll()
    state.connected = false
    state.streaming = false
    state.cdpSource = null
    state.activeTabId = null
    state.activeTitle = ''
    state.activeUrl = ''
    tabs = []
    orca.panels.post('stage.tabs', { tabs, activeTabId: null })
    pushState()
    recordAction('user', '断开连接', '已停止监控 Chrome')
    return { state: { ...state } }
  })

  orca.panels.handle('stage.launchChrome', async (input) => {
    return await launchAndConnectChrome(input?.url)
  })

  orca.panels.handle('stage.listTabs', async () => {
    const list = await refreshTabs()
    return { tabs: list, activeTabId: state.activeTabId }
  })

  orca.panels.handle('stage.attachTab', async ({ tabId }) => {
    await attachTabById(tabId)
    recordAction('user', '切换标签页', state.activeTitle || state.activeUrl)
    return { state: { ...state } }
  })

  orca.panels.handle('stage.newTab', async (input) => {
    const tab = await cdp.createTab(input?.url || 'about:blank')
    await attachTabById(tab.id)
    recordAction('user', '新建标签页', input?.url || 'about:blank')
    return { state: { ...state }, tabs: [...tabs] }
  })

  orca.panels.handle('stage.closeTab', async ({ tabId }) => {
    await cdp.closeTab(tabId)
    const list = await refreshTabs()
    if (!cdp.isAttached && list.length > 0) {
      await attachTabById(list[0].id)
    } else {
      pushState()
    }
    recordAction('user', '关闭标签页', tabId)
    return { state: { ...state }, tabs: [...tabs] }
  })

  orca.panels.handle('stage.navigate', async ({ url }) => {
    const res = await cdp.navigate(url)
    recordAction('user', '访问网址', res.url)
    return { ok: true }
  })

  orca.panels.handle('stage.history', async ({ direction }) => {
    await cdp.history(direction)
    recordAction('user', direction === 'back' ? '后退' : '前进', state.activeUrl)
    return { ok: true }
  })

  orca.panels.handle('stage.reload', async () => {
    await cdp.reload()
    recordAction('user', '刷新页面', state.activeUrl)
    return { ok: true }
  })

  orca.panels.handle('stage.mouse', async (input) => {
    await cdp.dispatchMouse(input)
    return { ok: true }
  })

  orca.panels.handle('stage.wheel', async (input) => {
    await cdp.dispatchWheel(input.x, input.y, input.deltaX, input.deltaY)
    return { ok: true }
  })

  orca.panels.handle('stage.key', async (input) => {
    await cdp.dispatchKey(input)
    return { ok: true }
  })

  orca.panels.handle('stage.insertText', async ({ text }) => {
    await cdp.insertText(text)
    return { ok: true }
  })

  orca.panels.handle('stage.setPaused', async ({ paused }) => {
    state.aiPaused = paused
    state.aiStatusText = paused ? '人工接管中' : '待命中'
    pushState()
    recordAction('user', paused ? '开启人工接管' : '恢复 AI 控制', paused ? '已拦截 AI 写入操作' : 'AI 可继续操作 Chrome')
    return { state: { ...state } }
  })

  orca.panels.handle('stage.setPreset', async ({ preset }) => {
    state.streamPreset = preset
    streamPreset = preset
    await orca.settings.set('streamPreset', preset).catch(() => {})
    if (cdp.isAttached) {
      await cdp.startScreencast(preset)
    }
    pushState()
    return { state: { ...state } }
  })

  orca.panels.handle('stage.inspectAt', async ({ x, y }) => {
    const element = await cdp.inspectAt(x, y)
    return { element }
  })

  orca.panels.handle('stage.screenshot', async () => {
    const dataBase64 = await cdp.captureScreenshotPng()
    return {
      dataBase64,
      filename: `chrome-stage-${new Date().toISOString().replace(/[:.]/g, '-')}.png`
    }
  })

  orca.panels.handle('stage.clearLogs', async ({ target }) => {
    if (target === 'actions' || target === 'all') actions = []
    if (target === 'console' || target === 'all') {
      consoleLogs = []
      state.consoleErrorCount = 0
    }
    if (target === 'network' || target === 'all') {
      networkErrors = []
      state.networkErrorCount = 0
    }
    pushState()
    return { ok: true }
  })

  orca.panels.handle('stage.runDemoAction', async () => {
    const snapshot = await cdp.getPageSnapshot(40)
    emitAiCursor(state.viewportWidth / 2, 48, 'move', `已扫描 ${snapshot.elements.length} 个可交互元素`)
    recordAction('ai', '页面扫描测试', `${snapshot.title} (${snapshot.elements.length} 个交互元素)`)
    return { snapshot }
  })

  // Commands
  orca.commands.register('chrome-live-stage.toggleConnect', async () => {
    const res = await connectChrome()
    return res.state.connected
      ? `已连接 ${res.state.browserVersion} (:${res.state.cdpPort})`
      : res.state.lastError || '未找到可调试的 Chrome'
  })

  orca.commands.register('chrome-live-stage.launchChrome', async () => {
    const res = await launchAndConnectChrome()
    return `已启动并连接 Chrome (:${res.state.cdpPort})`
  })

  orca.commands.register('chrome-live-stage.togglePauseAi', async () => {
    state.aiPaused = !state.aiPaused
    state.aiStatusText = state.aiPaused ? '人工接管中' : '待命中'
    pushState()
    recordAction('user', state.aiPaused ? '开启人工接管' : '恢复 AI 控制', '快捷键切换')
    void orca.host
      .call('notifications.show', {
        title: 'Chrome Live Stage',
        body: state.aiPaused ? '已暂停 AI 操作，现在由你接管小屏' : '已恢复 AI 操控 Chrome'
      })
      .catch(() => {})
    return state.aiPaused ? '已暂停 AI 操作（人工接管中）' : '已恢复 AI 操作'
  })

  // React to Settings changes
  orca.settings.onDidChange(async () => {
    const next = await orca.settings.get().catch(() => ({}))
    if (typeof next.cdpPort === 'number') {
      cdpPort = next.cdpPort
      state.cdpPort = cdpPort
    }
    if (typeof next.chromeProfileDir === 'string') {
      chromeProfileDir = next.chromeProfileDir
    }
    if (next.streamPreset === 'lite' || next.streamPreset === 'balanced' || next.streamPreset === 'sharp') {
      streamPreset = next.streamPreset
      state.streamPreset = streamPreset
      if (cdp.isAttached) await cdp.startScreencast(streamPreset).catch(() => {})
    }
    if (typeof next.mcpPort === 'number' && next.mcpPort !== mcpPort) {
      mcpPort = next.mcpPort
      if (!isTestEnv) {
        await mcpBridge.start(mcpPort).catch(() => {})
        state.mcpListening = mcpBridge.listening
        state.mcpUrl = mcpBridge.url
      }
    }
    pushState()
  })

  // Auto-discover existing Chrome on startup
  if (autoDiscover && !isTestEnv) {
    void connectChrome().catch(() => {})
  } else {
    void updateStatusBar()
  }

  activeCleanup = async () => {
    cdp.disconnectAll()
    await mcpBridge.stop()
  }
}

export async function deactivate(): Promise<void> {
  if (activeCleanup) {
    const fn = activeCleanup
    activeCleanup = null
    await fn()
  }
}
