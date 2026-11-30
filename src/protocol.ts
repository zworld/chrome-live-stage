// Shared contract between Chrome Live Stage worker and HTML panel.

export type StreamPreset = 'lite' | 'balanced' | 'sharp'

export interface ChromeTabInfo {
  id: string
  title: string
  url: string
  type: string
  faviconUrl?: string
  webSocketDebuggerUrl?: string
}

export interface StageState {
  connected: boolean
  connecting: boolean
  cdpPort: number
  cdpSource: 'port' | 'active-port' | 'launched' | null
  browserVersion: string | null
  mcpUrl: string
  mcpListening: boolean
  activeTabId: string | null
  activeUrl: string
  activeTitle: string
  viewportWidth: number
  viewportHeight: number
  streaming: boolean
  streamPreset: StreamPreset
  aiPaused: boolean
  aiBusy: boolean
  aiStatusText: string
  consoleErrorCount: number
  networkErrorCount: number
  lastError: string | null
}

export interface FramePayload {
  data: string // base64 jpeg
  width: number
  height: number
  timestamp: number
}

export interface AiCursorPayload {
  x: number
  y: number
  width: number
  height: number
  kind: 'move' | 'click' | 'type' | 'scroll' | 'navigate' | 'done'
  label: string
  timestamp: number
}

export interface ActionLogEntry {
  id: string
  actor: 'ai' | 'user' | 'system'
  action: string
  detail: string
  ok: boolean
  durationMs?: number
  timestamp: number
}

export interface ConsoleLogEntry {
  id: string
  level: 'log' | 'info' | 'warning' | 'error' | 'debug'
  text: string
  timestamp: number
}

export interface NetworkErrorEntry {
  id: string
  method: string
  status: number | string
  url: string
  reason: string
  timestamp: number
}

export interface InspectResult {
  tag: string
  selector: string
  text: string
  id: string
  classes: string
  href?: string
  rect: { x: number; y: number; width: number; height: number }
}

export interface SnapshotElement {
  ref: string
  tag: string
  role: string
  name: string
  type?: string
  value?: string
  href?: string
  x: number
  y: number
  width: number
  height: number
}

export interface PageSnapshot {
  url: string
  title: string
  viewport: { width: number; height: number }
  elements: SnapshotElement[]
  textPreview: string
}

declare module 'orca' {
  interface PluginRequests {
    'stage.getState': {
      input?: undefined
      output: {
        state: StageState
        tabs: ChromeTabInfo[]
        actions: ActionLogEntry[]
        consoleLogs: ConsoleLogEntry[]
        networkErrors: NetworkErrorEntry[]
      }
    }
    'stage.connect': { input?: { port?: number }; output: { state: StageState; tabs: ChromeTabInfo[] } }
    'stage.disconnect': { input?: undefined; output: { state: StageState } }
    'stage.launchChrome': { input?: { url?: string }; output: { state: StageState; tabs: ChromeTabInfo[] } }
    'stage.listTabs': { input?: undefined; output: { tabs: ChromeTabInfo[]; activeTabId: string | null } }
    'stage.attachTab': { input: { tabId: string }; output: { state: StageState } }
    'stage.newTab': { input?: { url?: string }; output: { state: StageState; tabs: ChromeTabInfo[] } }
    'stage.closeTab': { input: { tabId: string }; output: { state: StageState; tabs: ChromeTabInfo[] } }
    'stage.navigate': { input: { url: string }; output: { ok: true } }
    'stage.history': { input: { direction: 'back' | 'forward' }; output: { ok: true } }
    'stage.reload': { input?: undefined; output: { ok: true } }
    'stage.mouse': {
      input: {
        type: 'mousePressed' | 'mouseReleased' | 'mouseMoved'
        x: number
        y: number
        button?: 'left' | 'right' | 'middle' | 'none'
        clickCount?: number
      }
      output: { ok: true }
    }
    'stage.wheel': { input: { x: number; y: number; deltaX: number; deltaY: number }; output: { ok: true } }
    'stage.key': {
      input: {
        type: 'keyDown' | 'keyUp'
        key: string
        code?: string
        text?: string
        windowsVirtualKeyCode?: number
        modifiers?: number
      }
      output: { ok: true }
    }
    'stage.insertText': { input: { text: string }; output: { ok: true } }
    'stage.setPaused': { input: { paused: boolean }; output: { state: StageState } }
    'stage.setPreset': { input: { preset: StreamPreset }; output: { state: StageState } }
    'stage.inspectAt': { input: { x: number; y: number }; output: { element: InspectResult | null } }
    'stage.screenshot': { input?: undefined; output: { dataBase64: string; filename: string } }
    'stage.clearLogs': { input: { target: 'actions' | 'console' | 'network' | 'all' }; output: { ok: true } }
    'stage.runDemoAction': { input?: undefined; output: { snapshot: PageSnapshot } }
  }

  interface PluginPanelEvents {
    'stage.frame': FramePayload
    'stage.state': StageState
    'stage.tabs': { tabs: ChromeTabInfo[]; activeTabId: string | null }
    'stage.aiCursor': AiCursorPayload
    'stage.action': ActionLogEntry
    'stage.console': ConsoleLogEntry
    'stage.network': NetworkErrorEntry
  }
}

export {}
