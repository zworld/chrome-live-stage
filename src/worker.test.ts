import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { buildTabMarkerExpression, CdpPageClient, stripOrcaTitlePrefix } from './cdp-client'
import {
  isAutoProfileQuery,
  matchChromeProfile,
  parseMacScreenLockedFromIoreg,
  readLocalChromeProfiles,
  type ChromeProfileInfo
} from './chrome-profiles'
import { ChromeExtensionBridge } from './extension-bridge'
import { LocalMcpBridge } from './mcp-server'
import { ensureNativeMessagingHostInstalled, NATIVE_HOST_NAME } from './native-host'
import { encodeBinaryPipFrame, MacOsPipManager, renderPipHtml } from './pip-window'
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

  test('stripOrcaTitlePrefix cleanly removes AI and handoff markers and buildTabMarkerExpression is flicker-free', () => {
    assert.equal(stripOrcaTitlePrefix('✦ [Orca] Google'), 'Google')
    assert.equal(stripOrcaTitlePrefix('✋ [Orca] 百度一下'), '百度一下')
    assert.equal(stripOrcaTitlePrefix('✦ [Orca] ✦ [Orca] GitHub'), 'GitHub')
    assert.equal(stripOrcaTitlePrefix('普通标题'), '普通标题')

    const activeExpr = buildTabMarkerExpression('active')
    assert.ok(!activeExpr.includes('new MutationObserver'), 'must not attach title MutationObserver that causes SPA title flicker')
    assert.ok(activeExpr.includes('w.__orcaMarkerMode === MODE && frame'), 'must short-circuit idempotently when already painted')
  })

  test('renderPipHtml embeds native drag, binary canvas, profile badge, takeover shortcuts, and self-heal close', () => {
    const html = renderPipHtml(19222, 'tok_abc')
    assert.ok(html.includes('ws://127.0.0.1:19222/pip?token=tok_abc'))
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
    assert.ok(html.includes('frameCanvas'))
    assert.ok(html.includes('paintBinaryFrame'))
    assert.ok(html.includes('profileBadge'))
    assert.ok(html.includes('pipUserClose'))
    assert.ok(html.includes('contextmenu'))
    assert.ok(html.includes('focusForInput'))
    assert.ok(html.includes('WS_MAX_FAILS'))
    assert.ok(html.includes('renderEpoch'))
    assert.ok(html.includes('btnMinimize'))
    assert.ok(html.includes('minimizeToIcon'))
    assert.ok(html.includes('restoreFromIcon'))
    assert.ok(html.includes('__onPipHostState'))
    assert.ok(html.includes('pipVisibility'))
    assert.ok(html.includes('busyTabIds'))
    assert.ok(html.includes('activeTasks'))
    assert.ok(html.includes('mini-task-tag'))
    assert.ok(html.includes('findTaskForTab'))

    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
    const packed = encodeBinaryPipFrame(
      { tabId: 't1', width: 1280, height: 800, fps: 12, timestamp: 12345 },
      jpegBytes.toString('base64')
    )
    const metaLen = packed.readUInt32BE(0)
    const parsedMeta = JSON.parse(packed.subarray(4, 4 + metaLen).toString('utf8')) as {
      tabId: string
      width: number
      height: number
    }
    assert.equal(parsedMeta.tabId, 't1')
    assert.equal(parsedMeta.width, 1280)
    assert.deepEqual(packed.subarray(4 + metaLen), jpegBytes)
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

  test('LocalMcpBridge exposes 23 tools (including chrome_list_profiles & profile args), HEAD /health & /pip-ui, chrome_close_tab, and WS upgrade', async () => {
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
      onPipSocket: (ws) => {
        wsUpgrades.push(ws.path)
        ws.close()
      },
      onLog: () => {}
    })

    const list = await bridge.handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const tools = (list.result as { tools: { name: string; inputSchema?: { properties?: Record<string, unknown> } }[] })
      .tools
    assert.equal(tools.length, 23)
    assert.ok(tools.some((t) => t.name === 'chrome_list_profiles'))
    assert.ok(tools.some((t) => t.name === 'chrome_request_human'))
    assert.ok(tools.some((t) => t.name === 'chrome_set_viewport'))
    assert.ok(tools.some((t) => t.name === 'chrome_screenshot'))
    assert.ok(tools.some((t) => t.name === 'chrome_open_pip'))
    assert.ok(tools.some((t) => t.name === 'chrome_focus_tab'))
    assert.ok(tools.some((t) => t.name === 'chrome_close_tab'))
    assert.ok(tools.some((t) => t.name === 'chrome_finish_session'))
    const navTool = tools.find((t) => t.name === 'chrome_navigate')
    assert.ok(Boolean(navTool?.inputSchema?.properties?.tabId))
    assert.ok(Boolean(navTool?.inputSchema?.properties?.profile))
    const connectTool = tools.find((t) => t.name === 'chrome_connect')
    assert.ok(Boolean(connectTool?.inputSchema?.properties?.profile))
    const newTabTool = tools.find((t) => t.name === 'chrome_new_tab')
    assert.ok(Boolean(newTabTool?.inputSchema?.properties?.profile))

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

      // HTTP CSRF + DNS Rebinding protection on /mcp & /health
      const csrfMcp = await fetch(`http://127.0.0.1:${testPort}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.com' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list' })
      })
      assert.equal(csrfMcp.status, 403)

      const plainTextMcp = await fetch(`http://127.0.0.1:${testPort}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list' })
      })
      assert.equal(plainTextMcp.status, 415)

      const validMcp = await fetch(`http://127.0.0.1:${testPort}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'ping' })
      })
      assert.equal(validMcp.status, 200)

      const dnsRebindHealth = await new Promise<string>((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port: testPort }, () => {
          sock.write(`GET /health HTTP/1.1\r\nHost: evil.rebind:${testPort}\r\nConnection: close\r\n\r\n`)
        })
        let buf = ''
        sock.on('data', (c) => (buf += c.toString('utf8')))
        sock.on('end', () => resolve(buf.split('\r\n')[0] || ''))
        sock.on('error', reject)
      })
      assert.ok(dnsRebindHealth.includes('403 Forbidden'), `expected 403 for DNS rebinding Host, got ${dnsRebindHealth}`)

      const rawUpgrade = (reqPath: string, origin: string) =>
        new Promise<string>((resolve, reject) => {
          const key = crypto.randomBytes(16).toString('base64')
          const sock = net.createConnection({ host: '127.0.0.1', port: testPort }, () => {
            sock.write(
              `GET ${reqPath} HTTP/1.1\r\nHost: 127.0.0.1:${testPort}\r\nOrigin: ${origin}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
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

      // CSWSH protection: reject evil web origin on /ext and missing/invalid token on /pip
      const evilExt = await rawUpgrade('/ext', 'https://evil.example')
      assert.ok(evilExt.includes('403 Forbidden'), `expected 403 for evil /ext origin, got ${evilExt}`)

      const badPipToken = await rawUpgrade('/pip?token=wrong', `http://127.0.0.1:${testPort}`)
      assert.ok(badPipToken.includes('403 Forbidden'), `expected 403 for bad /pip token, got ${badPipToken}`)

      const evilPipOrigin = await rawUpgrade(`/pip?token=${bridge.token}`, 'https://evil.example')
      assert.ok(evilPipOrigin.includes('403 Forbidden'), `expected 403 for evil /pip origin, got ${evilPipOrigin}`)

      // Valid chrome-extension:// origin on /ext and valid origin + token on /pip succeed
      const okExt = await rawUpgrade('/ext', 'chrome-extension://abcdefghijklmnop')
      assert.ok(okExt.includes('101 Switching Protocols'))
      assert.ok(wsUpgrades.includes('/ext'))

      const okPip = await rawUpgrade(`/pip?token=${bridge.token}`, `http://127.0.0.1:${testPort}`)
      assert.ok(okPip.includes('101 Switching Protocols'))
      assert.ok(wsUpgrades.includes('/pip'))
    } finally {
      await bridge.stop()
    }
  })

  test('readLocalChromeProfiles parses Local State display names, extension status, and matches aliases', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-profiles-test-'))
    const extPath = '/Users/bytedance/Documents/chrome-live-stage/chrome-extension'
    try {
      fs.writeFileSync(
        path.join(tmpRoot, 'Local State'),
        JSON.stringify({
          profile: {
            last_used: 'Default',
            last_active_profiles: ['Default'],
            info_cache: {
              Default: {
                name: '您的 Chrome',
                is_using_default_name: true,
                gaia_given_name: '钟',
                gaia_name: '鑫志钟',
                gaia_id: '106251227429784731346',
                user_name: 'zhongxinzhi@bytedance.com',
                active_time: 1796120223
              },
              'Profile 1': {
                name: 'Tony',
                is_using_default_name: false,
                gaia_given_name: 'Tony',
                gaia_name: 'Tony Z',
                gaia_id: '115309500605208977949',
                user_name: 'zhongxinzhi.zxz@gmail.com',
                active_time: 1796117610
              },
              'Profile 2': {
                name: 'z',
                is_using_default_name: false,
                gaia_given_name: 'z',
                gaia_name: 'z goo',
                gaia_id: '108847553981584473367',
                user_name: 'superaione.a@gmail.com',
                active_time: 1795436029
              }
            }
          }
        })
      )
      fs.mkdirSync(path.join(tmpRoot, 'Default'), { recursive: true })
      fs.mkdirSync(path.join(tmpRoot, 'Profile 1'), { recursive: true })
      fs.mkdirSync(path.join(tmpRoot, 'Profile 2'), { recursive: true })
      fs.writeFileSync(
        path.join(tmpRoot, 'Default', 'Secure Preferences'),
        JSON.stringify({ extensions: { settings: { extA: { path: extPath, disable_reasons: [] } } } })
      )
      fs.writeFileSync(
        path.join(tmpRoot, 'Profile 1', 'Secure Preferences'),
        JSON.stringify({ extensions: { settings: { extA: { path: extPath, disable_reasons: [] } } } })
      )
      fs.writeFileSync(path.join(tmpRoot, 'Profile 2', 'Secure Preferences'), JSON.stringify({ extensions: { settings: {} } }))

      const snap = readLocalChromeProfiles({ userDataDir: tmpRoot, extensionPath: extPath })
      assert.equal(snap.lastUsedDirectory, 'Default')
      assert.equal(snap.profiles.length, 3)

      const def = matchChromeProfile('钟', snap.profiles)
      assert.equal(def?.directory, 'Default')
      assert.equal(def?.displayName, '钟')
      assert.equal(def?.extensionInstalled, true)
      assert.equal(def?.extensionEnabled, true)

      const tonyByName = matchChromeProfile('tony', snap.profiles)
      const tonyByDir = matchChromeProfile('Profile 1', snap.profiles)
      const tonyByEmail = matchChromeProfile('zhongxinzhi.zxz@gmail.com', snap.profiles)
      assert.equal(tonyByName?.directory, 'Profile 1')
      assert.equal(tonyByDir?.directory, 'Profile 1')
      assert.equal(tonyByEmail?.directory, 'Profile 1')
      assert.equal(tonyByName?.extensionInstalled, true)

      const zProf = matchChromeProfile('z', snap.profiles)
      assert.equal(zProf?.directory, 'Profile 2')
      assert.equal(zProf?.extensionInstalled, false)

      assert.equal(isAutoProfileQuery('auto'), true)
      assert.equal(isAutoProfileQuery('当前'), true)
      assert.equal(isAutoProfileQuery('Tony'), false)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('ChromeExtensionBridge keeps multiple profiles connected simultaneously, follows focus/front window, and isolates events', async () => {
    const localProfiles: ChromeProfileInfo[] = [
      {
        directory: 'Default',
        displayName: '钟',
        name: '您的 Chrome',
        gaiaName: '鑫志钟',
        gaiaGivenName: '钟',
        email: 'zhongxinzhi@bytedance.com',
        gaiaId: 'gaia_default',
        shortcutName: '',
        activeTime: 200,
        lastUsed: true,
        lastActive: true,
        extensionInstalled: true,
        extensionEnabled: true
      },
      {
        directory: 'Profile 1',
        displayName: 'Tony',
        name: 'Tony',
        gaiaName: 'Tony Z',
        gaiaGivenName: 'Tony',
        email: 'zhongxinzhi.zxz@gmail.com',
        gaiaId: 'gaia_tony',
        shortcutName: '',
        activeTime: 100,
        lastUsed: false,
        lastActive: false,
        extensionInstalled: true,
        extensionEnabled: true
      }
    ]

    function makeFakeSocket(tabs: { id: string; title: string; url: string; windowId?: number; active?: boolean }[]) {
      let onMsg: ((raw: string) => void) | null = null
      let onClose: (() => void) | null = null
      const ws = {
        open: true,
        closedCount: 0,
        sendJson: (obj: unknown) => {
          const payload = obj as Record<string, unknown>
          if (payload.action === 'listTabs') {
            onMsg?.(JSON.stringify({ type: 'reply', reqId: payload.reqId, ok: true, result: { tabs } }))
          }
        },
        onMessage: (cb: (raw: string) => void) => {
          onMsg = cb
        },
        onClose: (cb: () => void) => {
          onClose = cb
        },
        close: () => {
          if (!ws.open) return
          ws.open = false
          ws.closedCount += 1
          onClose?.()
        },
        emit: (msg: Record<string, unknown>) => onMsg?.(JSON.stringify(msg))
      }
      return ws
    }

    const tabsEvents: string[] = []
    const cdpEvents: string[] = []
    const bridge = new ChromeExtensionBridge({
      resolveProfile: ({ email, gaiaId }) => {
        const hit = localProfiles.find((p) => (gaiaId && p.gaiaId === gaiaId) || (email && p.email === email))
        return hit ? { profileDir: hit.directory, profileName: hit.displayName, email: hit.email, gaiaId: hit.gaiaId } : null
      },
      onConnected: () => {},
      onDisconnected: () => {},
      onTabsChanged: (_tabs, client) => tabsEvents.push(client.profileDir || client.connId),
      onFocusTab: () => {},
      onCdpEvent: (tabId) => cdpEvents.push(tabId),
      onTabDetached: () => {}
    })

    const wsDefault = makeFakeSocket([
      { id: '10', title: 'Work', url: 'https://bytedance.net/work', windowId: 1001, active: true }
    ])
    const wsTony = makeFakeSocket([
      { id: '20', title: 'Gmail', url: 'https://mail.google.com/tony', windowId: 2002, active: true }
    ])

    bridge.attachSocket(wsDefault as unknown as SimpleWsClient)
    wsDefault.emit({
      type: 'hello',
      clientId: 'cid_default',
      profile: { email: 'zhongxinzhi@bytedance.com', gaiaId: 'gaia_default' },
      windows: { windowIds: [1001], focusedWindowId: null, hasFocusedWindow: false, lastFocusedAt: 1000, lastActiveAt: 1000 },
      browserVersion: 'Chrome/149',
      extVersion: '0.3.2',
      capabilities: { scripting: true, multiProfile: true },
      tabs: [{ id: '10', title: 'Work', url: 'https://bytedance.net/work', type: 'page', windowId: 1001, active: true }]
    })

    bridge.attachSocket(wsTony as unknown as SimpleWsClient)
    wsTony.emit({
      type: 'hello',
      clientId: 'cid_tony',
      profile: { email: 'zhongxinzhi.zxz@gmail.com', gaiaId: 'gaia_tony' },
      windows: { windowIds: [2002], focusedWindowId: null, hasFocusedWindow: false, lastFocusedAt: 2000, lastActiveAt: 2000 },
      browserVersion: 'Chrome/149',
      extVersion: '0.3.2',
      capabilities: { scripting: true, multiProfile: true },
      tabs: [{ id: '20', title: 'Gmail', url: 'https://mail.google.com/tony', type: 'page', windowId: 2002, active: true }]
    })

    // Both sockets must remain open (no ping-pong eviction!)
    assert.equal(wsDefault.open, true)
    assert.equal(wsTony.open, true)
    assert.equal(bridge.clientCount, 2)

    // Frontmost window = Tony (2002) -> selects Tony
    const bestTony = bridge.selectBestClient({
      frontWindow: { windowId: 2002, windowTitle: 'Gmail', activeTabTitle: 'Gmail', activeTabUrl: 'https://mail.google.com/tony' },
      localProfiles
    })
    assert.equal(bestTony?.profileDir, 'Profile 1')
    assert.equal((await bridge.listTabs())[0].id, '20')

    // Non-active Default sending tabs_changed / cdp_event must NOT leak into Tony's session
    wsDefault.emit({ type: 'tabs_changed', tabs: [{ id: '10', title: 'Work 2', url: 'https://bytedance.net/work', type: 'page' }] })
    wsDefault.emit({ type: 'cdp_event', tabId: '10', method: 'Page.loadEventFired', params: {} })
    assert.equal(tabsEvents.length, 0)
    assert.equal(cdpEvents.length, 0)

    // Frontmost window = Default (1001) -> selects Default
    const bestDefault = bridge.selectBestClient({
      frontWindow: { windowId: 1001, windowTitle: 'Work', activeTabTitle: 'Work', activeTabUrl: 'https://bytedance.net/work' },
      localProfiles
    })
    assert.equal(bestDefault?.profileDir, 'Default')
    assert.equal((await bridge.listTabs())[0].id, '10')

    // Without frontWindow, focus_changed on Tony wins over Default
    wsTony.emit({
      type: 'focus_changed',
      windows: { windowIds: [2002], focusedWindowId: 2002, hasFocusedWindow: true, lastFocusedAt: 5000, lastActiveAt: 5000 }
    })
    const bestByFocus = bridge.selectBestClient({ frontWindow: null, localProfiles })
    assert.equal(bestByFocus?.profileDir, 'Profile 1')

    // Explicit lookup by alias "Tony" / "Profile 1" / "钟"
    assert.equal(bridge.findClientByProfile('Tony', localProfiles)?.profileDir, 'Profile 1')
    assert.equal(bridge.findClientByProfile('钟', localProfiles)?.profileDir, 'Default')

    // Same-profile reconnect closes ONLY the old Tony socket, keeping Default alive
    const wsTony2 = makeFakeSocket([
      { id: '21', title: 'Gmail Reconnected', url: 'https://mail.google.com/tony', windowId: 2002, active: true }
    ])
    bridge.attachSocket(wsTony2 as unknown as SimpleWsClient)
    wsTony2.emit({
      type: 'hello',
      clientId: 'cid_tony',
      profile: { email: 'zhongxinzhi.zxz@gmail.com', gaiaId: 'gaia_tony' },
      windows: { windowIds: [2002], focusedWindowId: null, hasFocusedWindow: false, lastFocusedAt: 0, lastActiveAt: 0 },
      browserVersion: 'Chrome/149',
      extVersion: '0.3.2',
      capabilities: { scripting: true, multiProfile: true },
      tabs: [{ id: '21', title: 'Gmail Reconnected', url: 'https://mail.google.com/tony', type: 'page', windowId: 2002, active: true }]
    })
    assert.equal(wsTony.open, false)
    assert.equal(wsTony2.open, true)
    assert.equal(wsDefault.open, true)
    assert.equal(bridge.clientCount, 2)

    bridge.close()
    assert.equal(bridge.connected, false)
  })

  test('stage.launchChrome refuses to spawn empty isolated profile when chromeProfileDir is unset', async () => {
    const host = mockHost({
      capabilities: ['storage:own', 'settings:own', 'notifications:show'],
      settings: {
        cdpPort: 29999,
        mcpPort: 29452,
        autoDiscover: false,
        chromeProfileDir: ''
      }
    })
    const w = await mountWorker(worker, { host })
    let caughtError = ''
    try {
      await w.request('stage.launchChrome', { url: 'https://example.com' })
    } catch (err) {
      caughtError = err instanceof Error ? err.message : String(err)
    }
    assert.ok(caughtError.includes('已阻止自动创建临时资料目录'), `expected guard message, got: ${caughtError}`)
    await w.deactivate()
  })

  test('ChromeExtensionBridge deduplicates overlapping anonymous ghost sockets and flags extVersion drift', () => {
    function makeSocket() {
      let onMsg: ((raw: string) => void) | null = null
      let onClose: (() => void) | null = null
      const sent: unknown[] = []
      const ws = {
        open: true,
        sent,
        sendJson: (v: unknown) => sent.push(v),
        onMessage: (cb: (raw: string) => void) => {
          onMsg = cb
        },
        onClose: (cb: () => void) => {
          onClose = cb
        },
        close: () => {
          if (!ws.open) return
          ws.open = false
          onClose?.()
        },
        emit: (msg: Record<string, unknown>) => onMsg?.(JSON.stringify(msg))
      }
      return ws
    }

    const bridge = new ChromeExtensionBridge({
      expectedExtVersion: '0.3.3',
      onConnected: () => {},
      onDisconnected: () => {},
      onTabsChanged: () => {},
      onFocusTab: () => {},
      onCdpEvent: () => {},
      onTabDetached: () => {}
    })

    const oldSock = makeSocket()
    const newSock = makeSocket()
    const sharedTabs = [
      { id: '100', title: 'A', url: 'https://a.example', type: 'page', windowId: 501 },
      { id: '101', title: 'B', url: 'https://b.example', type: 'page', windowId: 501 }
    ]

    bridge.attachSocket(oldSock as unknown as SimpleWsClient)
    oldSock.emit({
      type: 'hello',
      extVersion: '0.3.2',
      capabilities: { scripting: true, multiProfile: true },
      tabs: sharedTabs
    })
    assert.equal(bridge.clientCount, 1)
    assert.equal(bridge.getConnectedProfileSummaries()[0].needsRefresh, true)

    // Ping keepalive gets immediate pong
    oldSock.emit({ type: 'ping', ts: 1 })
    assert.ok(oldSock.sent.some((m) => (m as { type?: string }).type === 'pong'))

    // Same profile reconnects anonymously (no email/profileDir/clientId), overlapping tabs/windowId deduplicates old socket!
    bridge.attachSocket(newSock as unknown as SimpleWsClient)
    newSock.emit({
      type: 'hello',
      clientId: 'cid_fresh',
      extVersion: '0.3.3',
      capabilities: { scripting: true, multiProfile: true, syncTabUi: true },
      tabs: sharedTabs
    })
    assert.equal(oldSock.open, false)
    assert.equal(newSock.open, true)
    assert.equal(bridge.clientCount, 1)
    assert.equal(bridge.getConnectedProfileSummaries()[0].needsRefresh, false)

    bridge.close()
  })

  test('deriveTabGroupMeta generates Codex-style task-intent emoji titles (explicit task & title-first, never generic ByteDance)', () => {
    // 1. Explicit agent task with emoji (exact Codex style)
    const explicit = worker.deriveTabGroupMeta(
      [{ title: 'Bits Pipeline', url: 'https://bits.bytedance.net/devops/123' }],
      'active',
      '🧪 工作台覆盖率验证'
    )
    assert.equal(explicit.title, '🧪 工作台覆盖率验证')

    // 2. Explicit agent task without emoji -> auto-picks semantic emoji
    const explicitNoEmoji = worker.deriveTabGroupMeta(
      [{ title: 'Governance Form', url: 'https://governance.bytedance.net/form/1' }],
      'active',
      '止血表单验证'
    )
    assert.equal(explicitNoEmoji.title, '🧪 止血表单验证')

    // 3. No explicit task on internal ByteDance site -> extracts actual page title, NOT "ByteDance"!
    const bytedInternal = worker.deriveTabGroupMeta(
      [{ title: '治理任务覆盖率补测 - Bits DevOps', url: 'https://bits.bytedance.net/project/99' }],
      'active'
    )
    assert.equal(bytedInternal.title, '🧪 治理任务覆盖率补测')
    assert.ok(!bytedInternal.title.includes('ByteDance'))

    // 4. Multi-tab appends count, handoff forces orange + ✋
    const multi = worker.deriveTabGroupMeta(
      [
        { title: '婴儿床跟进 - 飞书云文档', url: 'https://bytedance.feishu.cn/docx/abc' },
        { title: '比价结果', url: 'https://example.com' }
      ],
      'active'
    )
    assert.equal(multi.title, '📝 婴儿床跟进 · 2')

    const handoff = worker.deriveTabGroupMeta(
      [{ title: '登录验证', url: 'https://github.com/login' }],
      'handoff',
      '登录授权'
    )
    assert.equal(handoff.title, '✋ 登录授权')
    assert.equal(handoff.color, 'orange')
  })

  test('CdpPageClient + ChromeExtensionBridge support true concurrent multi-tab attach, isolated refs, per-task groups, and independent detach', async () => {
    const sent: Array<Record<string, unknown>> = []
    let msgHandler: ((raw: string) => void) | null = null
    const attachedSet = new Set<string>()
    const finishOrder: string[] = []

    const fakeWs = {
      open: true,
      sendJson: (obj: unknown) => {
        const msg = obj as Record<string, unknown>
        sent.push(msg)
        const reqId = String(msg.reqId || '')
        const action = String(msg.action || '')
        if (action === 'attachTab') {
          attachedSet.add(String(msg.tabId))
          msgHandler?.(JSON.stringify({ type: 'reply', reqId, ok: true, result: { ok: true, tabId: msg.tabId } }))
          return
        }
        if (action === 'detachTab') {
          if (msg.tabId) attachedSet.delete(String(msg.tabId))
          else attachedSet.clear()
          msgHandler?.(JSON.stringify({ type: 'reply', reqId, ok: true, result: { ok: true } }))
          return
        }
        if (action === 'syncTabUi') {
          msgHandler?.(JSON.stringify({ type: 'reply', reqId, ok: true, result: { ok: true } }))
          return
        }
        if (action === 'cdp') {
          const tabId = String(msg.tabId || '')
          const method = String(msg.method || '')
          const params = (msg.params || {}) as Record<string, unknown>
          if (method === 'Page.getLayoutMetrics') {
            msgHandler?.(
              JSON.stringify({
                type: 'reply',
                reqId,
                ok: true,
                result: { cssVisualViewport: { clientWidth: tabId === '101' ? 1200 : 1440, clientHeight: 800 } }
              })
            )
            return
          }
          if (method === 'Runtime.evaluate') {
            const expr = String(params.expression || '')
            if (expr.includes('SLOW_TAB_101')) {
              setTimeout(() => {
                finishOrder.push('101')
                msgHandler?.(JSON.stringify({ type: 'reply', reqId, ok: true, result: { result: { value: 'res_101' } } }))
              }, 90)
              return
            }
            if (expr.includes('FAST_TAB_202')) {
              setTimeout(() => {
                finishOrder.push('202')
                msgHandler?.(JSON.stringify({ type: 'reply', reqId, ok: true, result: { result: { value: 'res_202' } } }))
              }, 10)
              return
            }
            if (expr.includes('data-orca-ref') && expr.includes('walkRoot')) {
              const title = tabId === '101' ? 'Task A Page' : 'Task B Page'
              const btnName = tabId === '101' ? 'Submit A' : 'Submit B'
              msgHandler?.(
                JSON.stringify({
                  type: 'reply',
                  reqId,
                  ok: true,
                  result: {
                    result: {
                      value: {
                        url: `https://tab-${tabId}.example`,
                        title,
                        viewport: { width: tabId === '101' ? 1200 : 1440, height: 800 },
                        elements: [{ ref: '@e1', tag: 'button', role: 'button', name: btnName, x: 50, y: 60, width: 80, height: 30 }],
                        textPreview: title
                      }
                    }
                  }
                })
              )
              return
            }
          }
          msgHandler?.(JSON.stringify({ type: 'reply', reqId, ok: true, result: {} }))
        }
      },
      onMessage: (cb: (raw: string) => void) => {
        msgHandler = cb
      },
      onClose: () => {},
      close: () => {
        fakeWs.open = false
      }
    } as unknown as SimpleWsClient

    const consoleByTab = new Map<string, string[]>()
    const bridge = new ChromeExtensionBridge({
      expectedExtVersion: '0.4.0',
      onConnected: () => {},
      onDisconnected: () => {},
      onTabsChanged: () => {},
      onFocusTab: () => {},
      onCdpEvent: (tabId, method, params) => cdp.handleExternalCdpEvent(tabId, method, params),
      onTabDetached: (tabId) => cdp.handleExternalDetach(tabId)
    })
    const cdp = new CdpPageClient({
      onFrame: () => {},
      onConsole: (entry, tabId) => {
        const key = tabId || 'none'
        consoleByTab.set(key, [...(consoleByTab.get(key) || []), entry.text])
      },
      onNetworkError: () => {},
      onNavigation: () => {},
      onDisconnected: () => {},
      onLog: () => {}
    })
    cdp.setExtensionBridge(bridge)

    bridge.attachSocket(fakeWs)
    msgHandler?.(
      JSON.stringify({
        type: 'hello',
        clientId: 'cid_multi',
        extVersion: '0.4.0',
        capabilities: { scripting: true, multiProfile: true, multiTab: true, syncTabUi: true },
        tabs: [
          { id: '101', title: 'Task A Page', url: 'https://tab-101.example', type: 'page', windowId: 1 },
          { id: '202', title: 'Task B Page', url: 'https://tab-202.example', type: 'page', windowId: 1 }
        ]
      })
    )
    cdp.useExtensionMode(true)
    assert.equal(bridge.supportsMultiTab, true)

    // Attach both tabs simultaneously without detaching Tab 101!
    await cdp.attachToTab({ id: '101', title: 'Task A', url: 'https://tab-101.example', type: 'page' }, 'balanced', {
      startStream: false,
      makeActive: true
    })
    await cdp.attachToTab({ id: '202', title: 'Task B', url: 'https://tab-202.example', type: 'page' }, 'balanced', {
      startStream: false,
      makeActive: false
    })
    assert.deepEqual(cdp.attachedTabIds.sort(), ['101', '202'])
    assert.equal(cdp.currentTabId, '101')
    assert.equal(attachedSet.has('101'), true)
    assert.equal(attachedSet.has('202'), true)
    assert.equal(cdp.getViewport('101').width, 1200)
    assert.equal(cdp.getViewport('202').width, 1440)

    // True parallel CDP execution: fast Tab 202 completes BEFORE slow Tab 101 finishes!
    const [r101, r202] = await Promise.all([
      cdp.evalJs<string>('"SLOW_TAB_101"', '101'),
      cdp.evalJs<string>('"FAST_TAB_202"', '202')
    ])
    assert.equal(r101, 'res_101')
    assert.equal(r202, 'res_202')
    assert.deepEqual(finishOrder, ['202', '101'])

    // Isolated per-tab @e1 refs (zero cross-contamination!)
    await Promise.all([cdp.getPageSnapshot(50, '101'), cdp.getPageSnapshot(50, '202')])
    assert.equal(cdp.getRef('@e1', '101')?.name, 'Submit A')
    assert.equal(cdp.getRef('@e1', '202')?.name, 'Submit B')

    // Per-tab CDP event routing
    msgHandler?.(
      JSON.stringify({
        type: 'cdp_event',
        tabId: '202',
        method: 'Runtime.consoleAPICalled',
        params: { type: 'error', args: [{ value: 'err-on-202' }] }
      })
    )
    assert.deepEqual(consoleByTab.get('202'), ['err-on-202'])
    assert.equal(consoleByTab.has('101'), false)

    // Independent per-task groupKey forwarding
    await bridge.syncTabUi(['101'], 'active', { title: '🔍 止血表单验证', color: 'pink', groupKey: 'task_a' })
    await bridge.syncTabUi(['202'], 'active', { title: '🧪 覆盖率验证', color: 'green', groupKey: 'task_b' })
    const groupCalls = sent.filter((m) => m.action === 'syncTabUi')
    assert.equal(groupCalls.length, 2)
    assert.equal(groupCalls[0].groupKey, 'task_a')
    assert.equal(groupCalls[1].groupKey, 'task_b')

    // Detaching Tab 101 leaves Tab 202 attached and intact!
    cdp.detachTab('101')
    assert.equal(cdp.isTabAttached('101'), false)
    assert.equal(cdp.isTabAttached('202'), true)
    assert.equal(attachedSet.has('101'), false)
    assert.equal(attachedSet.has('202'), true)

    bridge.close()
  })

  test('MCP tools expose tabId, task, and sessionId for parallel multi-task routing', () => {
    const parallelToolNames = [
      'chrome_new_tab',
      'chrome_navigate',
      'chrome_snapshot',
      'chrome_screenshot',
      'chrome_click',
      'chrome_type',
      'chrome_press_key',
      'chrome_scroll',
      'chrome_wait',
      'chrome_eval',
      'chrome_set_viewport',
      'chrome_inspect_element',
      'chrome_finish_session',
      'chrome_focus_tab',
      'chrome_request_human',
      'chrome_diagnostics'
    ]
    for (const toolName of parallelToolNames) {
      const def = worker.MCP_TOOLS.find((t) => t.name === toolName)
      assert.ok(def, `missing tool ${toolName}`)
      const props = (def.inputSchema as { properties?: Record<string, unknown> }).properties || {}
      assert.ok(Boolean(props.task), `${toolName} should accept task`)
      assert.ok(Boolean(props.sessionId), `${toolName} should accept sessionId`)
      if (toolName !== 'chrome_new_tab') {
        assert.ok(Boolean(props.tabId), `${toolName} should accept tabId`)
      }
    }
  })

  test('parseMacScreenLockedFromIoreg and ensureNativeMessagingHostInstalled register lock-screen Native Messaging host', () => {
    assert.equal(parseMacScreenLockedFromIoreg('  "IOConsoleLocked" = Yes\n'), true)
    assert.equal(parseMacScreenLockedFromIoreg('  "IOConsoleLocked" = No\n'), false)
    assert.equal(parseMacScreenLockedFromIoreg('  "CGSSessionScreenIsLocked" = Yes\n'), true)

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-native-host-test-'))
    const userDataDir = path.join(tmpRoot, 'ChromeUserData')
    const nativeDir = path.join(tmpRoot, 'NativeMessagingHosts')
    const launcherDir = path.join(tmpRoot, 'launcher')
    const extPath = '/Users/bytedance/Documents/chrome-live-stage/chrome-extension'
    const hostScriptPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../native/native-host/bridge-host.mjs'
    )
    try {
      fs.mkdirSync(path.join(userDataDir, 'Default'), { recursive: true })
      fs.writeFileSync(
        path.join(userDataDir, 'Local State'),
        JSON.stringify({ profile: { info_cache: { Default: { name: 'Default' } } } })
      )
      fs.writeFileSync(
        path.join(userDataDir, 'Default', 'Secure Preferences'),
        JSON.stringify({
          extensions: {
            settings: {
              opbmkefpbpbljkadlhpagkmfgfgfcjfe: {
                path: extPath,
                state: 1,
                manifest: { name: 'Chrome Live Stage Bridge (for Orca)' }
              }
            }
          }
        })
      )

      const res = ensureNativeMessagingHostInstalled({
        extensionPath: extPath,
        hostScriptPath,
        launcherDir,
        nativeHostDirs: [nativeDir],
        userDataDir
      })
      assert.equal(res.installed, true)
      assert.equal(res.hostName, NATIVE_HOST_NAME)
      assert.ok(res.launcherPath && fs.existsSync(res.launcherPath))
      assert.deepEqual(res.allowedOrigins, ['chrome-extension://opbmkefpbpbljkadlhpagkmfgfgfcjfe/'])
      const manifest = JSON.parse(fs.readFileSync(path.join(nativeDir, `${NATIVE_HOST_NAME}.json`), 'utf8')) as {
        name: string
        type: string
        path: string
        allowed_origins: string[]
      }
      assert.equal(manifest.name, NATIVE_HOST_NAME)
      assert.equal(manifest.type, 'stdio')
      assert.equal(manifest.path, res.launcherPath)
      assert.deepEqual(manifest.allowed_origins, ['chrome-extension://opbmkefpbpbljkadlhpagkmfgfgfcjfe/'])
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('bridge-host.mjs bridges Native Messaging stdio <-> /ext WebSocket with RPC and auto-reconnect on restart', async () => {
    const testPort = 29463
    const hostScriptPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../native/native-host/bridge-host.mjs'
    )
    const extId = 'opbmkefpbpbljkadlhpagkmfgfgfcjfe'

    const extBridge = new ChromeExtensionBridge({
      expectedExtVersion: '0.4.1',
      onConnected: () => {},
      onDisconnected: () => {},
      onTabsChanged: () => {},
      onFocusTab: () => {},
      onCdpEvent: () => {},
      onTabDetached: () => {}
    })
    const mcp = new LocalMcpBridge({
      listTools: () => [],
      callTool: async () => ({ ok: true }),
      getStatus: () => ({ ok: true }),
      onExtensionSocket: (ws) => extBridge.attachSocket(ws),
      onLog: () => {}
    })

    await mcp.start(testPort)
    const child = spawn(process.execPath, [hostScriptPath, `chrome-extension://${extId}/`], {
      stdio: ['pipe', 'pipe', 'pipe']
    })

    const sendNative = (obj: unknown) => {
      const body = Buffer.from(JSON.stringify(obj), 'utf8')
      const hdr = Buffer.allocUnsafe(4)
      hdr.writeUInt32LE(body.length, 0)
      child.stdin.write(Buffer.concat([hdr, body]))
    }

    const received: Array<Record<string, unknown>> = []
    const waiters: Array<{ pred: (m: Record<string, unknown>) => boolean; resolve: (m: Record<string, unknown>) => void }> = []
    let outBuf = Buffer.alloc(0)
    child.stdout.on('data', (chunk: Buffer) => {
      outBuf = outBuf.length === 0 ? chunk : Buffer.concat([outBuf, chunk])
      while (outBuf.length >= 4) {
        const len = outBuf.readUInt32LE(0)
        if (outBuf.length < 4 + len) break
        const msg = JSON.parse(outBuf.subarray(4, 4 + len).toString('utf8')) as Record<string, unknown>
        outBuf = outBuf.subarray(4 + len)
        received.push(msg)
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].pred(msg)) {
            const w = waiters.splice(i, 1)[0]
            w.resolve(msg)
          }
        }
      }
    })

    const waitForMsg = (pred: (m: Record<string, unknown>) => boolean, timeoutMs = 4000) => {
      const existing = received.find(pred)
      if (existing) return Promise.resolve(existing)
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for native host message')), timeoutMs)
        waiters.push({
          pred,
          resolve: (m) => {
            clearTimeout(timer)
            resolve(m)
          }
        })
      })
    }

    try {
      sendNative({ type: 'host_config', port: testPort, extId })
      await waitForMsg((m) => m.type === 'host_ws_open' && m.port === testPort)

      sendNative({
        type: 'hello',
        transport: 'native',
        clientId: 'cid_native_test',
        extVersion: '0.4.1',
        capabilities: { scripting: true, multiProfile: true, multiTab: true, nativeHost: true, syncTabUi: true },
        tabs: [{ id: '901', title: 'Locked Tab', url: 'https://example.com', type: 'page', windowId: 1 }]
      })

      const client = await extBridge.waitForClient((c) => c.clientId === 'cid_native_test', 3000)
      assert.ok(client)
      assert.equal(client!.transport, 'native')
      assert.equal(client!.supportsNativeHost, true)

      // Bidirectional RPC through Native Messaging Host
      const listPromise = extBridge.listTabs()
      const rpcReq = await waitForMsg((m) => m.action === 'listTabs')
      sendNative({
        type: 'reply',
        reqId: rpcReq.reqId,
        ok: true,
        result: { tabs: [{ id: '901', title: 'Locked Tab', url: 'https://example.com', type: 'page' }] }
      })
      const tabsRes = await listPromise
      assert.equal(tabsRes.length, 1)
      assert.equal(tabsRes[0].id, '901')

      // Simulate Orca restart while screen is locked: server stops & restarts -> native host auto-reconnects!
      received.length = 0
      extBridge.close()
      await mcp.stop()
      await waitForMsg((m) => m.type === 'host_ws_closed')
      await mcp.start(testPort)
      await waitForMsg((m) => m.type === 'host_ws_open')

      // Clean EOF shutdown -> zero orphan processes
      const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)))
      child.stdin.end()
      const exitCode = await exited
      assert.equal(exitCode, 0)
    } finally {
      try {
        child.kill()
      } catch {
        // ignore
      }
      extBridge.close()
      await mcp.stop()
    }
  })

  test('stdio-gate.mjs hides tools outside Orca (Codex Desktop) and proxies all 23 tools inside Orca', async () => {
    const testPort = 29471
    const gatePath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../native/mcp-gate/stdio-gate.mjs'
    )
    const mcp = new LocalMcpBridge({
      listTools: () => worker.MCP_TOOLS,
      callTool: async (name) => ({ ok: true, echoedTool: name }),
      getStatus: () => ({ ok: true }),
      onLog: () => {}
    })
    await mcp.start(testPort)

    const runGate = (env: Record<string, string>) =>
      new Promise<{ code: number | null; messages: Array<Record<string, unknown>> }>((resolve, reject) => {
        const child = spawn(process.execPath, [gatePath, `--port=${testPort}`], {
          env,
          stdio: ['pipe', 'pipe', 'pipe']
        })
        let out = ''
        child.stdout.on('data', (d: Buffer) => {
          out += d.toString('utf8')
        })
        child.on('error', reject)
        child.on('exit', (code) => {
          const messages = out
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean)
            .map((l) => JSON.parse(l) as Record<string, unknown>)
          resolve({ code, messages })
        })
        child.stdin.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } }
          }) + '\n'
        )
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n')
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'resources/templates/list', params: {} }) + '\n')
        child.stdin.write(
          JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'chrome_status', arguments: {} } }) + '\n'
        )
        setTimeout(() => child.stdin.end(), 300)
      })

    try {
      // 1. Codex Desktop App env (BROWSER_USE_ACCESS_PIPE_PATH, no ORCA_*) -> 0 tools, no instructions, call blocked
      const desktop = await runGate({
        PATH: process.env.PATH || '/usr/bin:/bin',
        BROWSER_USE_ACCESS_PIPE_PATH: '/tmp/codex-app-tools/mock.sock'
      })
      assert.equal(desktop.code, 0)
      const desktopInit = desktop.messages.find((m) => m.id === 1)?.result as { instructions?: string }
      assert.equal(desktopInit.instructions, undefined)
      const desktopList = desktop.messages.find((m) => m.id === 2)?.result as { tools: unknown[] }
      assert.equal(desktopList.tools.length, 0)
      const desktopTemplates = desktop.messages.find((m) => m.id === 4)?.result as { resourceTemplates: unknown[] }
      assert.deepEqual(desktopTemplates.resourceTemplates, [])
      const desktopCall = desktop.messages.find((m) => m.id === 3)?.result as { isError?: boolean }
      assert.equal(desktopCall.isError, true)

      // 2. Orca Codex env (ORCA_AGENT_SESSION_ID) -> instructions + all 23 tools & live call proxied
      const orca = await runGate({
        PATH: process.env.PATH || '/usr/bin:/bin',
        ORCA_AGENT_SESSION_ID: 'orca-test-session',
        ORCA_APP_VERSION: '1.4.288'
      })
      assert.equal(orca.code, 0)
      const orcaInit = orca.messages.find((m) => m.id === 1)?.result as { instructions?: string }
      assert.ok(orcaInit.instructions && orcaInit.instructions.includes('chrome_live_stage'))
      assert.ok(orcaInit.instructions && orcaInit.instructions.includes('mcp__chrome_live_stage'))
      const orcaList = orca.messages.find((m) => m.id === 2)?.result as { tools: Array<{ name: string; description: string }> }
      assert.equal(orcaList.tools.length, 23)
      for (const tool of orcaList.tools) {
        assert.ok(tool.description.includes('chrome_live_stage'), `${tool.name} should be searchable via chrome_live_stage`)
        assert.ok(tool.description.includes('mcp__chrome_live_stage'), `${tool.name} should be searchable via mcp__chrome_live_stage`)
      }
      const navDesc = orcaList.tools.find((t) => t.name === 'chrome_navigate')?.description.toLowerCase() || ''
      assert.ok(navDesc.includes('open') && navDesc.includes('browser') && navDesc.includes('navigate'))
      const listTabsDesc = orcaList.tools.find((t) => t.name === 'chrome_list_tabs')?.description.toLowerCase() || ''
      assert.ok(listTabsDesc.includes('list') && listTabsDesc.includes('tabs') && listTabsDesc.includes('browser'))
      const orcaCall = orca.messages.find((m) => m.id === 3)?.result as { content: Array<{ text: string }> }
      assert.ok(orcaCall.content[0].text.includes('chrome_status'))

      // 3. Startup race resilience: bridge starts 400ms AFTER tools/list arrives -> retry succeeds with 23 tools
      await mcp.stop()
      const delayedStart = setTimeout(() => {
        void mcp.start(testPort)
      }, 400)
      try {
        const delayedResult = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
          const child = spawn(process.execPath, [gatePath, `--port=${testPort}`], {
            env: {
              PATH: process.env.PATH || '/usr/bin:/bin',
              ORCA_AGENT_SESSION_ID: 'orca-race-session'
            },
            stdio: ['pipe', 'pipe', 'pipe']
          })
          let out = ''
          child.stdout.on('data', (d: Buffer) => {
            out += d.toString('utf8')
            if (out.includes('"chrome_status"')) {
              child.stdin.end()
            }
          })
          child.on('error', reject)
          child.on('exit', () => {
            resolve(
              out
                .split('\n')
                .map((l) => l.trim())
                .filter(Boolean)
                .map((l) => JSON.parse(l) as Record<string, unknown>)
            )
          })
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) + '\n')
        })
        const retriedList = delayedResult.find((m) => m.id === 1)?.result as { tools: unknown[] }
        assert.equal(retriedList.tools.length, 23)
      } finally {
        clearTimeout(delayedStart)
      }
    } finally {
      await mcp.stop()
    }
  })
})
