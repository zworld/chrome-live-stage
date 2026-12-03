// Shared contract between Chrome Live Stage worker and HTML panel (v0.3).

export type StreamPreset = 'lite' | 'balanced' | 'sharp'
export type DevicePreset = 'auto' | 'desktop' | 'tablet' | 'mobile'
export type UiMode = 'codex' | 'pro'

export interface ChromeTabInfo {
  id: string
  title: string
  url: string
  type: string
  windowId?: number
  active?: boolean
  faviconUrl?: string
  webSocketDebuggerUrl?: string
}

export interface ConnectedProfileSummary {
  id: string
  profileDir: string | null
  profileName: string
  email: string
  extVersion: string
  transport?: 'native' | 'websocket'
  needsRefresh: boolean
  hasFocusedWindow: boolean
  lastFocusedAt: number
  tabCount: number
  active: boolean
}

export interface TaskStageSummary {
  id: string
  title: string
  color: string
  tabIds: string[]
  busy: boolean
  statusText: string
}

export interface StageState {
  connected: boolean
  connecting: boolean
  cdpPort: number
  cdpSource: 'extension' | 'port' | 'active-port' | 'launched' | null
  extensionConnected: boolean
  extensionNeedsRefresh: boolean
  extensionTransport: 'native' | 'websocket' | null
  nativeHostInstalled: boolean
  screenLocked: boolean
  expectedExtVersion: string
  extensionPath: string
  browserVersion: string | null
  activeProfileDir: string | null
  activeProfileName: string | null
  activeProfileEmail: string | null
  pinnedProfile: string | null
  connectedProfiles: ConnectedProfileSummary[]
  mcpUrl: string
  mcpListening: boolean
  pipOpen: boolean
  pipSupported: boolean
  pipPinned: boolean
  autoCloseCountdownSec: number | null
  uiMode: UiMode
  activeTabId: string | null
  operatedTabIds: string[]
  busyTabIds: string[]
  activeTasks: TaskStageSummary[]
  activeUrl: string
  activeTitle: string
  viewportWidth: number
  viewportHeight: number
  streaming: boolean
  streamPreset: StreamPreset
  devicePreset: DevicePreset
  fps: number
  aiPaused: boolean
  aiBusy: boolean
  aiStatusText: string
  humanRequestReason: string | null
  recording: boolean
  recordedCount: number
  overlayEnabled: boolean
  consoleErrorCount: number
  networkErrorCount: number
  lastError: string | null
}

export interface FramePayload {
  tabId?: string
  data: string // base64 jpeg
  width: number
  height: number
  fps: number
  timestamp: number
}

export interface TabThumbPayload {
  tabId: string
  data: string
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
  box?: { x: number; y: number; width: number; height: number }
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
  durationMs?: number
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

export interface RecordedStep {
  id: string
  kind: 'navigate' | 'click' | 'type' | 'key' | 'scroll'
  url?: string
  selector?: string
  label?: string
  x?: number
  y?: number
  text?: string
  key?: string
  deltaY?: number
  timestamp: number
}

export interface SavedMacro {
  id: string
  name: string
  steps: RecordedStep[]
  createdAt: number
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
        overlayElements: SnapshotElement[]
        recordedSteps: RecordedStep[]
        macros: SavedMacro[]
      }
    }
    'stage.connect': { input?: { port?: number; profile?: string }; output: { state: StageState; tabs: ChromeTabInfo[] } }
    'stage.disconnect': { input?: undefined; output: { state: StageState } }
    'stage.launchChrome': { input?: { url?: string; profile?: string }; output: { state: StageState; tabs: ChromeTabInfo[] } }
    'stage.listTabs': { input?: undefined; output: { tabs: ChromeTabInfo[]; activeTabId: string | null } }
    'stage.attachTab': { input: { tabId: string }; output: { state: StageState } }
    'stage.focusTab': { input?: { tabId?: string }; output: { ok: boolean; tabId: string | null; url: string | null } }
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
    'stage.resolveHumanRequest': { input?: { note?: string }; output: { state: StageState } }
    'stage.setPreset': { input: { preset: StreamPreset }; output: { state: StageState } }
    'stage.setDevice': { input: { device: DevicePreset }; output: { state: StageState } }
    'stage.setUiMode': { input: { mode: UiMode }; output: { state: StageState } }
    'stage.togglePip': { input?: { open?: boolean }; output: { state: StageState } }
    'stage.setPinned': { input: { pinned: boolean }; output: { state: StageState } }
    'stage.releaseTab': { input?: { tabId?: string; closeAll?: boolean }; output: { state: StageState } }
    'stage.setOverlay': { input: { enabled: boolean }; output: { state: StageState; elements: SnapshotElement[] } }
    'stage.refreshOverlay': { input?: undefined; output: { elements: SnapshotElement[] } }
    'stage.inspectAt': { input: { x: number; y: number }; output: { element: InspectResult | null } }
    'stage.screenshot': { input?: undefined; output: { dataBase64: string; filename: string } }
    'stage.clearLogs': { input: { target: 'actions' | 'console' | 'network' | 'all' }; output: { ok: true } }
    'stage.runDemoAction': { input?: undefined; output: { snapshot: PageSnapshot } }
    'stage.buildBugReport': { input?: { inspectedSelector?: string }; output: { markdown: string } }
    'stage.recordToggle': { input?: { enabled?: boolean }; output: { state: StageState; steps: RecordedStep[] } }
    'stage.recordSave': { input: { name: string }; output: { macros: SavedMacro[]; steps: RecordedStep[] } }
    'stage.recordDelete': { input: { id: string }; output: { macros: SavedMacro[] } }
    'stage.recordReplay': { input: { id?: string }; output: { ok: true; replayedSteps: number } }
    'stage.recordExport': { input?: { id?: string; format?: 'playwright' | 'json' }; output: { content: string; filename: string } }
  }

  interface PluginPanelEvents {
    'stage.frame': FramePayload
    'stage.tabThumb': TabThumbPayload
    'stage.state': StageState
    'stage.tabs': { tabs: ChromeTabInfo[]; activeTabId: string | null; operatedTabIds: string[] }
    'stage.aiCursor': AiCursorPayload
    'stage.action': ActionLogEntry
    'stage.console': ConsoleLogEntry
    'stage.network': NetworkErrorEntry
    'stage.overlay': { elements: SnapshotElement[]; viewportWidth: number; viewportHeight: number }
    'stage.recorded': { steps: RecordedStep[] }
  }
}

export {}
