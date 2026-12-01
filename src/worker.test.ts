import crypto from 'node:crypto'
import net from 'node:net'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { stripOrcaTitlePrefix } from './cdp-client'
import { ChromeExtensionBridge } from './extension-bridge'
import { LocalMcpBridge } from './mcp-server'
import { MacOsPipManager, renderPipHtml } from './pip-window'
import * as worker from './worker'
import type { SimpleWsClient } from './ws-server'

describe('chrome-live-stage v0.3 worker, MCP, Extension & PiP', () => {
  test('returns initial v0.3 state, switches codex/pro uiMode, and handles human handoff', async () => {
    const host = mockHost({
      capabilities: ['storage:own', 'settings:own', 'notifications:show'],
      settings: {
        cdpPort: 9222,
        mcpPort: 19222,
        streamPreset: 'balanced',
        autoDiscover: false,
        chromeProfileDir: ''
      }
    })
    const w = await mountWorker(worker, {
      host,
      commands: [
        'chrome-live-stage.toggleConnect',
        'chrome-live-stage.launchChrome',
        'chrome-live-stage.togglePauseAi'
      ]
    })

    const initial = await w.request('stage.getState')
    assert.equal(initial.state.connected, false)
    assert.equal(initial.state.devicePreset, 'auto')
    assert.equal(initial.state.recording, false)
    assert.equal(initial.state.overlayEnabled, false)
    assert.equal(initial.state.uiMode, 'codex')
    assert.equal(initial.state.extensionConnected, false)
    assert.equal(initial.state.extensionNeedsRefresh, false)
    assert.equal(initial.state.pipOpen, false)
    assert.equal(initial.state.pipPinned, false)
    assert.equal(initial.state.autoCloseCountdownSec, null)
    assert.ok(Array.isArray(initial.state.operatedTabIds))

    const pinned = await w.request('stage.setPinned', { pinned: true })
    assert.equal(pinned.state.pipPinned, true)

    const released = await w.request('stage.releaseTab', { closeAll: true })
    assert.equal(released.state.operatedTabIds.length, 0)
    assert.equal(released.state.pipPinned, false)
    assert.ok(typeof initial.state.extensionPath === 'string' && initial.state.extensionPath.includes('chrome-extension'))

    const proMode = await w.request('stage.setUiMode', { mode: 'pro' })
    assert.equal(proMode.state.uiMode, 'pro')

    const codexMode = await w.request('stage.setUiMode', { mode: 'codex' })
    assert.equal(codexMode.state.uiMode, 'codex')

    const paused = await w.request('stage.setPaused', { paused: true })
    assert.equal(paused.state.aiPaused, true)

    const resumed = await w.request('stage.resolveHumanRequest', { note: '已扫码' })
    assert.equal(resumed.state.aiPaused, false)
    assert.equal(resumed.state.humanRequestReason, null)

    await w.deactivate()
  })

  test('records, saves, exports Playwright script, and deletes macros', async () => {
    const host = mockHost({
      capabilities: ['storage:own', 'settings:own', 'notifications:show'],
      settings: { autoDiscover: false }
    })
    const w = await mountWorker(worker, { host })

    const started = await w.request('stage.recordToggle', { enabled: true })
    assert.equal(started.state.recording, true)

    const saved = await w.request('stage.recordSave', { name: '登录回归测试' })
    assert.equal(saved.macros.length, 1)
    assert.equal(saved.macros[0].name, '登录回归测试')

    const script = worker.stepsToPlaywrightScript('demo', [
      { id: '1', kind: 'navigate', url: 'https://example.com', timestamp: 1 },
      { id: '2', kind: 'click', selector: '#submit', timestamp: 2 },
      { id: '3', kind: 'type', text: 'hello', timestamp: 3 }
    ])
    assert.ok(script.includes('page.goto("https://example.com")'))
    assert.ok(script.includes('page.locator("#submit")'))
    assert.ok(script.includes('insertText("hello")'))

    const exported = await w.request('stage.recordExport', {
      id: saved.macros[0].id,
      format: 'json'
    })
    assert.ok(exported.content.includes('登录回归测试'))

    const deleted = await w.request('stage.recordDelete', { id: saved.macros[0].id })
    assert.equal(deleted.macros.length, 0)

    await w.deactivate()
  })

  test('builds markdown AI bug report with inspected selector', async () => {
    const host = mockHost({
      capabilities: ['storage:own', 'settings:own', 'notifications:show'],
      settings: { autoDiscover: false }
    })
    const w = await mountWorker(worker, { host })

    const report = await w.request('stage.buildBugReport', { inspectedSelector: 'button.submit-btn' })
    assert.ok(report.markdown.includes('Chrome Live Stage 现场诊断包'))
    assert.ok(report.markdown.includes('button.submit-btn'))

    await w.deactivate()
  })

  test('ChromeExtensionBridge handles hello, listTabs RPC, and CDP events', async () => {
    let connectedVersion = ''
    let connectedScripting = false
    let receivedEvent = ''
    const sentPayloads: Record<string, unknown>[] = []
    let msgHandler: ((raw: string) => void) | null = null
    let closeHandler: (() => void) | null = null

    const fakeWs = {
      open: true,
      sendJson: (obj: unknown) => {
        const payload = obj as Record<string, unknown>
        sentPayloads.push(payload)
        if (payload.action === 'listTabs') {
          msgHandler?.(
            JSON.stringify({
              type: 'reply',
              reqId: payload.reqId,
              ok: true,
              result: {
                tabs: [{ id: '101', title: 'Main Tab', url: 'https://example.com' }]
              }
            })
          )
        }
      },
      onMessage: (cb: (raw: string) => void) => {
        msgHandler = cb
      },
      onClose: (cb: () => void) => {
        closeHandler = cb
      },
      close: () => {
        fakeWs.open = false
        closeHandler?.()
      }
    } as unknown as SimpleWsClient

    const bridge = new ChromeExtensionBridge({
      onConnected: (info) => {
        connectedVersion = info.browserVersion
        connectedScripting = info.hasScripting
      },
      onDisconnected: () => {},
      onTabsChanged: () => {},
      onFocusTab: () => {},
      onCdpEvent: (_tabId, method) => {
        receivedEvent = method
      },
      onTabDetached: () => {}
    })

    bridge.attachSocket(fakeWs)
    msgHandler?.(
      JSON.stringify({
        type: 'hello',
        browserVersion: 'Chrome/149 MV3',
        extVersion: '0.3.1',
        capabilities: { scripting: true, tabGroups: true },
        tabs: []
      })
    )
    assert.equal(connectedVersion, 'Chrome/149 MV3')
    assert.equal(connectedScripting, true)
    assert.equal(bridge.extVersion, '0.3.1')
    assert.equal(bridge.hasScripting, true)

    const tabs = await bridge.listTabs()
    assert.equal(tabs.length, 1)
    assert.equal(tabs[0].id, '101')

    msgHandler?.(JSON.stringify({ type: 'cdp_event', tabId: '101', method: 'Page.screencastFrame', params: {} }))
    assert.equal(receivedEvent, 'Page.screencastFrame')

    bridge.close()
    assert.equal(bridge.connected, false)
  })

  test('stripOrcaTitlePrefix cleanly removes AI and handoff markers', () => {
    assert.equal(stripOrcaTitlePrefix('✦ [Orca] Google'), 'Google')
    assert.equal(stripOrcaTitlePrefix('✋ [Orca] 百度一下'), '百度一下')
    assert.equal(stripOrcaTitlePrefix('✦ [Orca] ✦ [Orca] GitHub'), 'GitHub')
    assert.equal(stripOrcaTitlePrefix('普通标题'), '普通标题')
  })

  test('renderPipHtml embeds native drag, multi-tab rail/wall, auto-reconnect, jump-to-tab, and takeover controls', () => {
    const html = renderPipHtml(19222)
    assert.ok(html.includes('ws://127.0.0.1:19222/pip'))
    assert.ok(html.includes('pip-shell'))
    assert.ok(html.includes('btnAction'))
    assert.ok(html.includes('btnJump'))
    assert.ok(html.includes('focusTab'))
    assert.ok(html.includes('connectWs'))
    assert.ok(html.includes('startDrag'))
    assert.ok(html.includes('tabRail'))
    assert.ok(html.includes('wallArea'))
    assert.ok(html.includes('toggleExpand'))
    assert.ok(html.includes('requestAnimationFrame'))
    assert.ok(html.includes('btnPin'))
    assert.ok(html.includes('layoutStageBox'))
    assert.ok(html.includes('__onPipResize'))
    assert.ok(html.includes('white-space: pre-line'))
    assert.ok(html.includes("m.type === 'close'"))
  })

  test('MacOsPipManager aborts in-flight open when close() is called before spawn', async () => {
    const states: boolean[] = []
    const mgr = new MacOsPipManager({
      onStateChange: (open) => states.push(open),
      onLog: () => {}
    })
    let resolveBin!: (v: string) => void
    mgr.ensureBinary = () =>
      new Promise<string>((resolve) => {
        resolveBin = resolve
      })

    const opening = mgr.open('http://127.0.0.1:19222/pip-ui')
    assert.equal(mgr.isOpeningOrOpen, true)
    mgr.close()
    resolveBin('/nonexistent/binary')
    const opened = await opening
    assert.equal(opened, false)
    assert.equal(mgr.isOpen, false)
    assert.equal(mgr.isOpeningOrOpen, false)
    assert.equal(states.includes(true), false)
  })

  test('LocalMcpBridge exposes 22 tools, HEAD /health & /pip-ui, chrome_close_tab, and WS upgrade', async () => {
    const wsUpgrades: string[] = []
    const bridge = new LocalMcpBridge({
      listTools: () => worker.MCP_TOOLS,
      callTool: async (name) => {
        if (name === 'chrome_screenshot') {
          return {
            __mcpContent: [
              { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
              { type: 'text', text: 'ok' }
            ]
          }
        }
        return { ok: true }
      },
      getStatus: () => ({ connected: false }),
      onExtensionSocket: (ws) => {
        wsUpgrades.push(ws.path)
        ws.close()
      },
      onLog: () => {}
    })

    const list = await bridge.handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const tools = (list.result as { tools: { name: string; inputSchema?: { properties?: Record<string, unknown> } }[] })
      .tools
    assert.equal(tools.length, 22)
    assert.ok(tools.some((t) => t.name === 'chrome_request_human'))
    assert.ok(tools.some((t) => t.name === 'chrome_set_viewport'))
    assert.ok(tools.some((t) => t.name === 'chrome_screenshot'))
    assert.ok(tools.some((t) => t.name === 'chrome_open_pip'))
    assert.ok(tools.some((t) => t.name === 'chrome_focus_tab'))
    assert.ok(tools.some((t) => t.name === 'chrome_close_tab'))
    assert.ok(tools.some((t) => t.name === 'chrome_finish_session'))
    const navTool = tools.find((t) => t.name === 'chrome_navigate')
    assert.ok(Boolean(navTool?.inputSchema?.properties?.tabId))

    const shot = await bridge.handleRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'chrome_screenshot', arguments: {} }
    })
    const content = (shot.result as { content: { type: string }[] }).content
    assert.equal(content[0].type, 'image')
    assert.equal(content[1].type, 'text')

    const testPort = 29451
    await bridge.start(testPort)
    try {
      const pipRes = await fetch(`http://127.0.0.1:${testPort}/pip-ui`)
      assert.equal(pipRes.status, 200)
      const pipBody = await pipRes.text()
      assert.ok(pipBody.includes('Chrome Live Stage'))

      const headPip = await fetch(`http://127.0.0.1:${testPort}/pip-ui`, { method: 'HEAD' })
      assert.equal(headPip.status, 200)
      const headHealth = await fetch(`http://127.0.0.1:${testPort}/health`, { method: 'HEAD' })
      assert.equal(headHealth.status, 200)

      const key = crypto.randomBytes(16).toString('base64')
      const upgradeStatus = await new Promise<string>((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port: testPort }, () => {
          sock.write(
            `GET /ext HTTP/1.1\r\nHost: 127.0.0.1:${testPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
          )
        })
        let buf = ''
        sock.on('data', (chunk) => {
          buf += chunk.toString('utf8')
          if (buf.includes('\r\n\r\n')) {
            sock.destroy()
            resolve(buf.split('\r\n')[0])
          }
        })
        sock.on('error', reject)
      })
      assert.ok(upgradeStatus.includes('101 Switching Protocols'))
      assert.ok(wsUpgrades.includes('/ext'))
    } finally {
      await bridge.stop()
    }
  })
})
