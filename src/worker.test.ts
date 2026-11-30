import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { LocalMcpBridge } from './mcp-server'
import * as worker from './worker'

describe('chrome-live-stage worker & MCP bridge', () => {
  test('returns initial state and toggles human takeover cleanly', async () => {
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
    assert.equal(initial.state.aiPaused, false)
    assert.equal(initial.state.cdpPort, 9222)
    assert.equal(initial.state.streamPreset, 'balanced')

    const paused = await w.request('stage.setPaused', { paused: true })
    assert.equal(paused.state.aiPaused, true)
    assert.equal(paused.state.aiStatusText, '人工接管中')

    const cmdMsg = await w.command('chrome-live-stage.togglePauseAi')
    assert.equal(cmdMsg, '已恢复 AI 操作')

    const after = await w.request('stage.getState')
    assert.equal(after.state.aiPaused, false)
    assert.ok(after.actions.length >= 2)

    await w.deactivate()
  })

  test('updates stream preset and clears logs', async () => {
    const host = mockHost({
      capabilities: ['storage:own', 'settings:own', 'notifications:show'],
      settings: { autoDiscover: false }
    })
    const w = await mountWorker(worker, { host })

    const updated = await w.request('stage.setPreset', { preset: 'sharp' })
    assert.equal(updated.state.streamPreset, 'sharp')

    await w.request('stage.setPaused', { paused: true })
    await w.request('stage.clearLogs', { target: 'all' })
    const after = await w.request('stage.getState')
    assert.equal(after.actions.length, 0)
    assert.equal(after.consoleLogs.length, 0)
    assert.equal(after.networkErrors.length, 0)

    await w.deactivate()
  })

  test('LocalMcpBridge handles initialize, tools/list, and tools/call over JSON-RPC', async () => {
    const bridge = new LocalMcpBridge({
      listTools: () => worker.MCP_TOOLS,
      callTool: async (name, args) => ({ called: name, args }),
      getStatus: () => ({ connected: false }),
      onLog: () => {}
    })

    const init = await bridge.handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize' })
    assert.equal((init.result as { serverInfo: { name: string } }).serverInfo.name, 'chrome-live-stage')

    const list = await bridge.handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const tools = (list.result as { tools: { name: string }[] }).tools
    assert.ok(tools.length >= 14)
    assert.ok(tools.some((t) => t.name === 'chrome_click'))
    assert.ok(tools.some((t) => t.name === 'chrome_snapshot'))

    const call = await bridge.handleRpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'chrome_click', arguments: { ref: '@e1' } }
    })
    const text = (call.result as { content: { text: string }[] }).content[0].text
    assert.ok(text.includes('@e1'))
  })
})
