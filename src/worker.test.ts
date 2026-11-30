import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { LocalMcpBridge } from './mcp-server'
import * as worker from './worker'

describe('chrome-live-stage v0.2 worker & MCP bridge', () => {
  test('returns initial v0.2 state and toggles human takeover + resolveHumanRequest', async () => {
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
    assert.ok(script.includes("page.goto(\"https://example.com\")"))
    assert.ok(script.includes("page.locator(\"#submit\")"))
    assert.ok(script.includes("insertText(\"hello\")"))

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

  test('LocalMcpBridge exposes 18 tools and supports rich image MCP content', async () => {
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
      onLog: () => {}
    })

    const list = await bridge.handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const tools = (list.result as { tools: { name: string }[] }).tools
    assert.equal(tools.length, 18)
    assert.ok(tools.some((t) => t.name === 'chrome_request_human'))
    assert.ok(tools.some((t) => t.name === 'chrome_set_viewport'))
    assert.ok(tools.some((t) => t.name === 'chrome_screenshot'))

    const shot = await bridge.handleRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'chrome_screenshot', arguments: {} }
    })
    const content = (shot.result as { content: { type: string }[] }).content
    assert.equal(content[0].type, 'image')
    assert.equal(content[1].type, 'text')
  })
})
