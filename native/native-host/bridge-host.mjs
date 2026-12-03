#!/usr/bin/env node
// Chrome Live Stage Native Messaging Bridge Host (v0.4.1)
// Keeps the Chrome MV3 Service Worker permanently alive across macOS screen lock & App Nap,
// and bridges Chrome Native Messaging (stdio) <-> Orca local WebSocket (ws://127.0.0.1:<port>/ext).

import crypto from 'node:crypto'
import http from 'node:http'

const DEFAULT_PORT = 19222
const MAX_HOST_TO_EXT_BYTES = 950 * 1024 // Stay safely under Chrome's 1 MiB host->extension limit
const MAX_EXT_TO_HOST_BYTES = 32 * 1024 * 1024 // Chrome allows up to 64 MiB extension->host
const RECONNECT_DELAYS_MS = [400, 800, 1500, 2500, 4000]

let bridgePort = DEFAULT_PORT
let extOrigin = detectOriginFromArgv()
let shuttingDown = false
let wsSocket = null
let wsOpen = false
let wsRecvBuf = Buffer.alloc(0)
let reconnectAttempt = 0
let reconnectTimer = null
let pingTimer = null

function detectOriginFromArgv() {
  for (const arg of process.argv.slice(2)) {
    if (typeof arg === 'string' && arg.startsWith('chrome-extension://')) {
      return arg.replace(/\/+$/, '')
    }
  }
  return 'chrome-extension://opbmkefpbpbljkadlhpagkmfgfgfcjfe'
}

function sendToExtension(obj) {
  if (shuttingDown) return
  try {
    const json = JSON.stringify(obj)
    const body = Buffer.from(json, 'utf8')
    if (body.length > MAX_HOST_TO_EXT_BYTES) {
      return
    }
    const header = Buffer.allocUnsafe(4)
    header.writeUInt32LE(body.length, 0)
    process.stdout.write(Buffer.concat([header, body]))
  } catch {
    // stdout closed
  }
}

function buildMaskedWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length
  const mask = crypto.randomBytes(4)
  let header
  if (len < 126) {
    header = Buffer.allocUnsafe(6)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 0x80 | len
    mask.copy(header, 2)
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(8)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 0x80 | 126
    header.writeUInt16BE(len, 2)
    mask.copy(header, 4)
  } else {
    header = Buffer.allocUnsafe(14)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(len), 2)
    mask.copy(header, 10)
  }
  const masked = Buffer.allocUnsafe(len)
  for (let i = 0; i < len; i++) {
    masked[i] = payloadBuf[i] ^ mask[i & 3]
  }
  return Buffer.concat([header, masked])
}

function sendWsText(text) {
  if (!wsOpen || !wsSocket || wsSocket.destroyed) return false
  try {
    wsSocket.write(buildMaskedWsFrame(0x1, Buffer.from(text, 'utf8')))
    return true
  } catch {
    return false
  }
}

function sendWsPong(payload) {
  if (!wsOpen || !wsSocket || wsSocket.destroyed) return
  try {
    wsSocket.write(buildMaskedWsFrame(0xa, payload || Buffer.alloc(0)))
  } catch {
    // ignore
  }
}

function sendWsPing() {
  if (!wsOpen || !wsSocket || wsSocket.destroyed) return
  try {
    wsSocket.write(buildMaskedWsFrame(0x9, Buffer.alloc(0)))
  } catch {
    // ignore
  }
}

function stopPing() {
  if (pingTimer) {
    clearInterval(pingTimer)
    pingTimer = null
  }
}

function cleanupWs(notifyExt) {
  stopPing()
  const wasOpen = wsOpen
  wsOpen = false
  wsRecvBuf = Buffer.alloc(0)
  if (wsSocket) {
    const old = wsSocket
    wsSocket = null
    try {
      old.destroy()
    } catch {
      // ignore
    }
  }
  if (notifyExt && wasOpen) {
    sendToExtension({ type: 'host_ws_closed', port: bridgePort })
  }
}

function scheduleReconnect() {
  if (shuttingDown || reconnectTimer) return
  const idx = Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)
  const delay = RECONNECT_DELAYS_MS[idx]
  reconnectAttempt += 1
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    connectWs()
  }, delay)
}

function parseWsFrames() {
  while (wsRecvBuf.length >= 2) {
    const b0 = wsRecvBuf[0]
    const b1 = wsRecvBuf[1]
    const opcode = b0 & 0x0f
    const masked = (b1 & 0x80) !== 0
    let payloadLen = b1 & 0x7f
    let offset = 2
    if (payloadLen === 126) {
      if (wsRecvBuf.length < 4) return
      payloadLen = wsRecvBuf.readUInt16BE(2)
      offset = 4
    } else if (payloadLen === 127) {
      if (wsRecvBuf.length < 10) return
      const big = wsRecvBuf.readBigUInt64BE(2)
      if (big > BigInt(MAX_EXT_TO_HOST_BYTES)) {
        cleanupWs(true)
        scheduleReconnect()
        return
      }
      payloadLen = Number(big)
      offset = 10
    }
    const maskBytes = masked ? 4 : 0
    if (wsRecvBuf.length < offset + maskBytes + payloadLen) return

    let payload = wsRecvBuf.subarray(offset + maskBytes, offset + maskBytes + payloadLen)
    if (masked) {
      const maskKey = wsRecvBuf.subarray(offset, offset + 4)
      const unmasked = Buffer.allocUnsafe(payloadLen)
      for (let i = 0; i < payloadLen; i++) {
        unmasked[i] = payload[i] ^ maskKey[i & 3]
      }
      payload = unmasked
    }
    wsRecvBuf = wsRecvBuf.subarray(offset + maskBytes + payloadLen)

    if (opcode === 0x8) {
      cleanupWs(true)
      scheduleReconnect()
      return
    }
    if (opcode === 0x9) {
      sendWsPong(payload)
      continue
    }
    if (opcode === 0xa) {
      continue
    }
    if (opcode === 0x1) {
      try {
        const parsed = JSON.parse(payload.toString('utf8'))
        sendToExtension(parsed)
      } catch {
        // ignore malformed JSON
      }
    }
  }
}

function connectWs() {
  if (shuttingDown) return
  if (wsSocket && !wsSocket.destroyed) return

  const key = crypto.randomBytes(16).toString('base64')
  const expectedAccept = crypto
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64')

  const req = http.request({
    host: '127.0.0.1',
    port: bridgePort,
    path: '/ext',
    method: 'GET',
    headers: {
      Host: `127.0.0.1:${bridgePort}`,
      Origin: extOrigin,
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      'Sec-WebSocket-Key': key,
      'Sec-WebSocket-Version': '13'
    }
  })

  req.on('upgrade', (res, socket, head) => {
    const accept = String(res.headers['sec-websocket-accept'] || '').trim()
    if (accept !== expectedAccept) {
      socket.destroy()
      scheduleReconnect()
      return
    }
    wsSocket = socket
    wsOpen = true
    reconnectAttempt = 0
    wsRecvBuf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0)
    socket.setNoDelay(true)
    socket.setKeepAlive(true, 15_000)

    stopPing()
    pingTimer = setInterval(() => {
      sendWsPing()
    }, 20_000)

    sendToExtension({ type: 'host_ws_open', port: bridgePort })

    if (wsRecvBuf.length > 0) parseWsFrames()

    socket.on('data', (chunk) => {
      wsRecvBuf = wsRecvBuf.length === 0 ? chunk : Buffer.concat([wsRecvBuf, chunk])
      parseWsFrames()
    })
    socket.on('close', () => {
      if (wsSocket === socket) {
        cleanupWs(true)
        scheduleReconnect()
      }
    })
    socket.on('error', () => {
      if (wsSocket === socket) {
        cleanupWs(true)
        scheduleReconnect()
      }
    })
  })

  req.on('response', (res) => {
    res.resume()
    scheduleReconnect()
  })

  req.on('error', () => {
    scheduleReconnect()
  })

  req.end()
}

// Read Native Messaging framed JSON messages from Chrome stdin
let stdinBuf = Buffer.alloc(0)
process.stdin.on('data', (chunk) => {
  stdinBuf = stdinBuf.length === 0 ? chunk : Buffer.concat([stdinBuf, chunk])
  while (stdinBuf.length >= 4) {
    const msgLen = stdinBuf.readUInt32LE(0)
    if (msgLen === 0) {
      stdinBuf = stdinBuf.subarray(4)
      continue
    }
    if (msgLen > MAX_EXT_TO_HOST_BYTES) {
      shutdown()
      return
    }
    if (stdinBuf.length < 4 + msgLen) break
    const raw = stdinBuf.subarray(4, 4 + msgLen).toString('utf8')
    stdinBuf = stdinBuf.subarray(4 + msgLen)

    let msg
    try {
      msg = JSON.parse(raw)
    } catch {
      continue
    }

    if (msg && msg.type === 'host_config') {
      if (startupTimer) {
        clearTimeout(startupTimer)
        startupTimer = null
      }
      const nextPort = Number(msg.port)
      if (Number.isInteger(nextPort) && nextPort >= 1024 && nextPort <= 65535 && nextPort !== bridgePort) {
        bridgePort = nextPort
        reconnectAttempt = 0
        cleanupWs(false)
      }
      if (typeof msg.extId === 'string' && /^[a-p]{32}$/.test(msg.extId.trim())) {
        extOrigin = `chrome-extension://${msg.extId.trim()}`
      }
      if (wsOpen) {
        sendToExtension({ type: 'host_ws_open', port: bridgePort })
      } else {
        if (reconnectTimer) {
          clearTimeout(reconnectTimer)
          reconnectTimer = null
        }
        connectWs()
      }
      continue
    }

    if (msg && msg.type === 'host_reconnect') {
      const nextPort = Number(msg.port)
      if (Number.isInteger(nextPort) && nextPort >= 1024 && nextPort <= 65535) {
        bridgePort = nextPort
      }
      reconnectAttempt = 0
      cleanupWs(false)
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      connectWs()
      continue
    }

    if (wsOpen) {
      sendWsText(raw)
    }
  }
})

function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  if (startupTimer) {
    clearTimeout(startupTimer)
    startupTimer = null
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
  cleanupWs(false)
  process.exit(0)
}

process.stdin.on('end', shutdown)
process.stdin.on('close', shutdown)
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

// Wait briefly for initial host_config (which carries custom port & extId) before defaulting to 19222
let startupTimer = setTimeout(() => {
  startupTimer = null
  connectWs()
}, 120)
