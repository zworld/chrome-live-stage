import crypto from 'node:crypto'
import http from 'node:http'
import type net from 'node:net'
import { MCP_SERVER_INSTRUCTIONS } from './mcp-tools'
import { renderPipHtml } from './pip-window'
import { acceptWebSocketUpgrade, type SimpleWsClient } from './ws-server'

export interface McpToolDef {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface McpRichContentResult {
  __mcpContent: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; data: string; mimeType: string }
  >
}

export interface McpBridgeHandlers {
  listTools: () => McpToolDef[]
  callTool: (name: string, args: Record<string, unknown>) => Promise<unknown>
  getStatus: () => unknown
  onExtensionSocket?: (client: SimpleWsClient) => void
  onPipSocket?: (client: SimpleWsClient) => void
  onLog: (msg: string) => void
}

type JsonRpcRequest = {
  jsonrpc?: string
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

function isRichContent(v: unknown): v is McpRichContentResult {
  return Boolean(v && typeof v === 'object' && Array.isArray((v as McpRichContentResult).__mcpContent))
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let raw = ''
    let bytes = 0
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > 2 * 1024 * 1024) {
        reject(new Error('Body too large'))
        req.destroy()
        return
      }
      raw += chunk.toString('utf8')
    })
    req.on('end', () => {
      if (!raw.trim()) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  })
  res.end(JSON.stringify(body))
}

function safeEqualStrings(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
  } catch {
    return false
  }
}

export class LocalMcpBridge {
  private server: http.Server | null = null
  private port = 19222
  private readonly pipToken = crypto.randomBytes(24).toString('hex')
  private handlers: McpBridgeHandlers

  constructor(handlers: McpBridgeHandlers) {
    this.handlers = handlers
  }

  get listening(): boolean {
    return this.server !== null && this.server.listening
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}/mcp`
  }

  get token(): string {
    return this.pipToken
  }

  get pipUiUrl(): string {
    return `http://127.0.0.1:${this.port}/pip-ui?token=${this.pipToken}`
  }

  async start(port: number): Promise<void> {
    if (this.server && this.port === port && this.server.listening) return
    await this.stop()
    this.port = port

    const allowedHosts = new Set([
      `127.0.0.1:${this.port}`,
      `localhost:${this.port}`,
      `[::1]:${this.port}`
    ])
    const allowedHttpOrigins = new Set([
      `http://127.0.0.1:${this.port}`,
      `http://localhost:${this.port}`
    ])

    const server = http.createServer(async (req, res) => {
      // DNS Rebinding protection: enforce loopback Host header on all routes.
      const host = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : ''
      if (!allowedHosts.has(host)) {
        return sendJson(res, 403, { error: 'Forbidden: invalid Host header' })
      }
      // Cross-origin CSRF protection: reject any browser cross-origin Origin header.
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : ''
      if (origin && !allowedHttpOrigins.has(origin)) {
        return sendJson(res, 403, { error: 'Forbidden: cross-origin request denied' })
      }

      const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${this.port}`)

      if ((req.method === 'GET' || req.method === 'HEAD') && reqUrl.pathname === '/health') {
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
          return res.end()
        }
        return sendJson(res, 200, { ok: true, status: this.handlers.getStatus() })
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && reqUrl.pathname === '/pip-ui') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store'
        })
        if (req.method === 'HEAD') return res.end()
        const provided = reqUrl.searchParams.get('token') || ''
        const verifiedToken = safeEqualStrings(provided, this.pipToken) ? this.pipToken : ''
        return res.end(renderPipHtml(this.port, verifiedToken))
      }

      if (req.method === 'GET' && reqUrl.pathname === '/mcp') {
        return sendJson(res, 200, {
          name: 'chrome-live-stage',
          version: '0.4.3',
          protocol: 'mcp-streamable-http',
          status: 'ready'
        })
      }

      if (req.method === 'DELETE' && reqUrl.pathname === '/mcp') {
        res.writeHead(204)
        return res.end()
      }

      if (req.method === 'POST' && reqUrl.pathname === '/mcp') {
        // Reject non-JSON Content-Type (blocks CORS Simple Request CSRF such as text/plain).
        const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'].toLowerCase() : ''
        if (!contentType.includes('application/json')) {
          return sendJson(res, 415, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Unsupported Media Type: Content-Type must be application/json' }
          })
        }

        let payload: JsonRpcRequest
        try {
          payload = (await readJsonBody(req)) as JsonRpcRequest
        } catch {
          return sendJson(res, 400, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' }
          })
        }

        if (payload.id === undefined) {
          res.writeHead(202)
          return res.end()
        }

        const response = await this.handleRpc(payload)
        return sendJson(res, 200, response)
      }

      sendJson(res, 404, { error: 'Not Found' })
    })

    server.on('upgrade', (req, socket) => {
      const host = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : ''
      if (!allowedHosts.has(host)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
        socket.destroy()
        return
      }
      const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${this.port}`)
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : ''

      if (reqUrl.pathname === '/ext' && this.handlers.onExtensionSocket) {
        // CSWSH protection: only Chrome MV3 extensions may connect to /ext.
        if (!origin.startsWith('chrome-extension://')) {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
          socket.destroy()
          return
        }
        const ws = acceptWebSocketUpgrade(req, socket as net.Socket, '/ext')
        if (ws) this.handlers.onExtensionSocket(ws)
        return
      }
      if (reqUrl.pathname === '/pip' && this.handlers.onPipSocket) {
        // CSWSH protection: require local PiP origin AND per-session random token.
        const token = reqUrl.searchParams.get('token') || ''
        if (!allowedHttpOrigins.has(origin) || !safeEqualStrings(token, this.pipToken)) {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
          socket.destroy()
          return
        }
        const ws = acceptWebSocketUpgrade(req, socket as net.Socket, '/pip')
        if (ws) this.handlers.onPipSocket(ws)
        return
      }
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
      socket.destroy()
    })

    await new Promise<void>((resolve, reject) => {
      server.once('error', (err) => reject(err))
      server.listen(port, '127.0.0.1', () => {
        this.server = server
        this.handlers.onLog(`MCP + WS bridge v0.3 listening on http://127.0.0.1:${port}`)
        resolve()
      })
    })
  }

  async stop(): Promise<void> {
    if (!this.server) return
    const old = this.server
    this.server = null
    await new Promise<void>((resolve) => {
      old.close(() => resolve())
    })
  }

  async handleRpc(req: JsonRpcRequest): Promise<Record<string, unknown>> {
    const id = req.id ?? null
    try {
      if (req.method === 'initialize') {
        const requestedVersion =
          req.params && typeof req.params.protocolVersion === 'string' && req.params.protocolVersion.trim()
            ? req.params.protocolVersion.trim()
            : '2025-03-26'
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: requestedVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'chrome-live-stage', version: '0.4.3' },
            instructions: MCP_SERVER_INSTRUCTIONS
          }
        }
      }

      if (req.method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} }
      }

      if (req.method === 'resources/list') {
        return { jsonrpc: '2.0', id, result: { resources: [] } }
      }

      if (req.method === 'resources/templates/list') {
        return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } }
      }

      if (req.method === 'prompts/list') {
        return { jsonrpc: '2.0', id, result: { prompts: [] } }
      }

      if (req.method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: this.handlers.listTools() }
        }
      }

      if (req.method === 'tools/call') {
        const params = req.params || {}
        const name = String(params.name || '')
        const args = (params.arguments as Record<string, unknown> | undefined) || {}
        const result = await this.handlers.callTool(name, args)
        if (isRichContent(result)) {
          return {
            jsonrpc: '2.0',
            id,
            result: { content: result.__mcpContent }
          }
        }
        const text = typeof result === 'string' ? result : JSON.stringify(result, null, 2)
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text }]
          }
        }
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${req.method}` }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: message }]
        }
      }
    }
  }
}
