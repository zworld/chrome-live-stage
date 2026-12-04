#!/usr/bin/env node
// Environment-aware MCP stdio gate for Chrome Live Stage.
// - Inside Orca (ORCA_AGENT_SESSION_ID / ORCA_APP_VERSION / ORCA_CLI_COMMAND / ORCA_TERMINAL_HANDLE / ORCA_STRUCTURED_SESSION):
//   Transparently proxies MCP JSON-RPC requests (including concurrent calls & rich image results) to http://127.0.0.1:<port>/mcp.
// - Outside Orca (e.g. standalone Codex Desktop App with BROWSER_USE_ACCESS_PIPE_PATH):
//   Exposes zero tools (tools/list -> []) so Codex Desktop exclusively uses its own built-in Chrome integration.

import http from 'node:http'

const DEFAULT_MCP_PORT = 19222
const SERVER_INSTRUCTIONS =
  "Chrome Live Stage (chrome-live-stage / chrome_live_stage / mcp__chrome_live_stage) controls the user's real logged-in Google Chrome browser in Orca with a live macOS floating PiP stage and parallel multi-tab task groups. " +
  'Use chrome_status, chrome_list_profiles, chrome_connect, chrome_list_tabs, chrome_new_tab, chrome_navigate, chrome_snapshot, chrome_screenshot, chrome_click, chrome_type, chrome_press_key, chrome_scroll, chrome_wait, chrome_eval, chrome_close_tab, chrome_switch_tab, chrome_focus_tab, chrome_diagnostics, chrome_request_human, and always call chrome_finish_session when done.'

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function forwardToolsListWithRetry(payload) {
  const maxAttempts = 15
  let lastErr = null
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await forwardToHttpMcp(payload)
    } catch (err) {
      lastErr = err
      const code = err && typeof err === 'object' ? err.code : ''
      const retryable =
        code === 'ECONNREFUSED' ||
        code === 'ECONNRESET' ||
        code === 'EPIPE' ||
        /ECONNREFUSED|socket hang up/i.test(err instanceof Error ? err.message : String(err))
      if (!retryable || attempt === maxAttempts) break
      await delay(300)
    }
  }
  throw lastErr || new Error('Failed to fetch tools/list from Chrome Live Stage')
}
const mcpPort = (() => {
  const fromArg = process.argv.find((a) => a.startsWith('--port='))?.slice('--port='.length)
  const raw = Number(fromArg || process.env.CHROME_LIVE_STAGE_MCP_PORT || DEFAULT_MCP_PORT)
  return Number.isInteger(raw) && raw >= 1024 && raw <= 65535 ? raw : DEFAULT_MCP_PORT
})()

export function shouldExposeChromeLiveStage(env = process.env) {
  if (env.CHROME_LIVE_STAGE_FORCE_DISABLE === '1') return false
  if (env.CHROME_LIVE_STAGE_FORCE_ENABLE === '1') return true
  if (typeof env.BROWSER_USE_ACCESS_PIPE_PATH === 'string' && env.BROWSER_USE_ACCESS_PIPE_PATH.trim()) {
    return false
  }
  return Boolean(
    (typeof env.ORCA_AGENT_SESSION_ID === 'string' && env.ORCA_AGENT_SESSION_ID.trim()) ||
      (typeof env.ORCA_APP_VERSION === 'string' && env.ORCA_APP_VERSION.trim()) ||
      (typeof env.ORCA_CLI_COMMAND === 'string' && env.ORCA_CLI_COMMAND.trim()) ||
      (typeof env.ORCA_TERMINAL_HANDLE === 'string' && env.ORCA_TERMINAL_HANDLE.trim()) ||
      (typeof env.ORCA_STRUCTURED_SESSION === 'string' && env.ORCA_STRUCTURED_SESSION.trim())
  )
}

const enabled = shouldExposeChromeLiveStage(process.env)
let useContentLengthFraming = false

function writeRpcMessage(obj) {
  const json = JSON.stringify(obj)
  if (useContentLengthFraming) {
    const byteLen = Buffer.byteLength(json, 'utf8')
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`)
  } else {
    process.stdout.write(`${json}\n`)
  }
}

function forwardToHttpMcp(payload) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    const req = http.request(
      {
        host: '127.0.0.1',
        port: mcpPort,
        path: '/mcp',
        method: 'POST',
        headers: {
          Host: `127.0.0.1:${mcpPort}`,
          'Content-Type': 'application/json',
          'Content-Length': String(body.length)
        }
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(`HTTP ${res.statusCode || 0}: ${text.slice(0, 200)}`))
            return
          }
          try {
            resolve(JSON.parse(text))
          } catch (err) {
            reject(err)
          }
        })
      }
    )
    req.setTimeout(310_000, () => {
      req.destroy(new Error('Chrome Live Stage MCP request timed out'))
    })
    req.on('error', reject)
    req.write(body)
    req.end()
  })
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined
  const id = hasId ? msg.id : null
  const method = typeof msg.method === 'string' ? msg.method : ''

  // JSON-RPC notifications have no id and expect no reply.
  if (!hasId) return

  try {
    if (method === 'initialize') {
      const requestedVersion =
        msg.params && typeof msg.params.protocolVersion === 'string' && msg.params.protocolVersion.trim()
          ? msg.params.protocolVersion.trim()
          : '2025-03-26'
      const initResult = {
        protocolVersion: requestedVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'chrome-live-stage', version: '0.4.3' }
      }
      if (enabled) {
        initResult.instructions = SERVER_INSTRUCTIONS
      }
      writeRpcMessage({
        jsonrpc: '2.0',
        id,
        result: initResult
      })
      return
    }

    if (method === 'ping') {
      writeRpcMessage({ jsonrpc: '2.0', id, result: {} })
      return
    }

    if (method === 'resources/list') {
      writeRpcMessage({ jsonrpc: '2.0', id, result: { resources: [] } })
      return
    }

    if (method === 'resources/templates/list') {
      writeRpcMessage({ jsonrpc: '2.0', id, result: { resourceTemplates: [] } })
      return
    }

    if (method === 'prompts/list') {
      writeRpcMessage({ jsonrpc: '2.0', id, result: { prompts: [] } })
      return
    }

    if (!enabled) {
      if (method === 'tools/list') {
        writeRpcMessage({ jsonrpc: '2.0', id, result: { tools: [] } })
        return
      }
      if (method === 'tools/call') {
        writeRpcMessage({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: 'chrome-live-stage 仅在 Orca 环境中启用；在 Codex 桌面客户端中请直接使用内置浏览器工具。'
              }
            ]
          }
        })
        return
      }
      writeRpcMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` }
      })
      return
    }

    // Enabled inside Orca: transparently forward to local HTTP MCP bridge (supports concurrent tool calls!)
    const resp = method === 'tools/list' ? await forwardToolsListWithRetry(msg) : await forwardToHttpMcp(msg)
    writeRpcMessage(resp)
  } catch (err) {
    const errText = err instanceof Error ? err.message : String(err)
    if (method === 'tools/list') {
      writeRpcMessage({ jsonrpc: '2.0', id, result: { tools: [] } })
      return
    }
    writeRpcMessage({
      jsonrpc: '2.0',
      id,
      result: {
        isError: true,
        content: [{ type: 'text', text: `无法连接 Orca Chrome Live Stage (127.0.0.1:${mcpPort}): ${errText}` }]
      }
    })
  }
}

function dispatchRawJson(raw) {
  const trimmed = raw.trim()
  if (!trimmed) return
  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return
  }
  void handleMessage(parsed)
}

// Only attach stdio loop when executed directly (allows unit tests to import shouldExposeChromeLiveStage cleanly)
const isDirectRun =
  process.argv[1] &&
  import.meta.url.endsWith(encodeURI(process.argv[1].replace(/\\/g, '/')))

if (isDirectRun) {
  let recvBuf = Buffer.alloc(0)

  process.stdin.on('data', (chunk) => {
    recvBuf = recvBuf.length === 0 ? chunk : Buffer.concat([recvBuf, chunk])
    while (recvBuf.length > 0) {
      // Support Content-Length framed messages if a client sends them
      const prefix = recvBuf.subarray(0, Math.min(32, recvBuf.length)).toString('ascii')
      if (/^Content-Length:/i.test(prefix)) {
        const sepIdx = recvBuf.indexOf('\r\n\r\n')
        if (sepIdx === -1) break
        const headerStr = recvBuf.subarray(0, sepIdx).toString('ascii')
        const m = headerStr.match(/Content-Length:\s*(\d+)/i)
        if (!m) {
          recvBuf = recvBuf.subarray(sepIdx + 4)
          continue
        }
        const contentLen = Number(m[1])
        if (recvBuf.length < sepIdx + 4 + contentLen) break
        useContentLengthFraming = true
        const body = recvBuf.subarray(sepIdx + 4, sepIdx + 4 + contentLen).toString('utf8')
        recvBuf = recvBuf.subarray(sepIdx + 4 + contentLen)
        dispatchRawJson(body)
        continue
      }

      // Standard MCP stdio NDJSON framing (newline-delimited JSON)
      const nlIdx = recvBuf.indexOf(0x0a)
      if (nlIdx === -1) break
      const line = recvBuf.subarray(0, nlIdx).toString('utf8')
      recvBuf = recvBuf.subarray(nlIdx + 1)
      dispatchRawJson(line)
    }
  })

  const exitClean = () => process.exit(0)
  process.stdin.on('end', exitClean)
  process.stdin.on('close', exitClean)
  process.on('SIGTERM', exitClean)
  process.on('SIGINT', exitClean)
}
