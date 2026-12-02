import crypto from 'node:crypto'
import type http from 'node:http'
import type net from 'node:net'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export interface SimpleWsClient {
  readonly id: string
  readonly path: string
  readonly open: boolean
  sendText: (text: string) => void
  sendJson: (value: unknown) => void
  sendBinary?: (data: Buffer) => void
  close: () => void
  onMessage: (cb: (text: string) => void) => void
  onClose: (cb: () => void) => void
}

export interface WebSocketAcceptOptions {
  /** Interval in ms for server-initiated WS Ping/Pong heartbeat. Set 0 to disable. Defaults to 25_000. */
  heartbeatMs?: number
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.allocUnsafe(2)
    header[0] = 0x80 | opcode
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

/** Fast 32-bit word XOR unmasking (4x fewer iterations than byte-by-byte). */
function unmaskInPlace(payload: Buffer, mask: Buffer): void {
  const len = payload.length
  const mask32 = mask.readUInt32LE(0)
  const fullWords = len & ~3
  for (let i = 0; i < fullWords; i += 4) {
    payload.writeUInt32LE((payload.readUInt32LE(i) ^ mask32) >>> 0, i)
  }
  for (let i = fullWords; i < len; i++) {
    payload[i] ^= mask[i & 3]
  }
}

export function acceptWebSocketUpgrade(
  req: http.IncomingMessage,
  socket: net.Socket,
  pathname: string,
  options?: WebSocketAcceptOptions
): SimpleWsClient | null {
  const key = req.headers['sec-websocket-key']
  if (!key || typeof key !== 'string') {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
    socket.destroy()
    return null
  }

  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64')
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n'
    ].join('\r\n')
  )
  socket.setNoDelay(true)

  const id = `ws_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
  let isOpen = true
  let alive = true
  const msgListeners: Array<(text: string) => void> = []
  const closeListeners: Array<() => void> = []

  // Chunked receive queue: avoids O(N^2) Buffer.concat on every incoming TCP segment.
  let rxChunks: Buffer[] = []
  let rxBytes = 0

  const peekByte = (idx: number): number => {
    let rem = idx
    for (let i = 0; i < rxChunks.length; i++) {
      const c = rxChunks[i]
      if (rem < c.length) return c[rem]
      rem -= c.length
    }
    return 0
  }

  const takeBytes = (n: number): Buffer => {
    if (n === 0) return Buffer.alloc(0)
    if (rxChunks.length > 0 && rxChunks[0].length >= n) {
      const first = rxChunks[0]
      const out = Buffer.from(first.subarray(0, n))
      if (first.length === n) rxChunks.shift()
      else rxChunks[0] = first.subarray(n)
      rxBytes -= n
      return out
    }
    const out = Buffer.allocUnsafe(n)
    let copied = 0
    while (copied < n && rxChunks.length > 0) {
      const first = rxChunks[0]
      const need = n - copied
      if (first.length <= need) {
        first.copy(out, copied)
        copied += first.length
        rxChunks.shift()
      } else {
        first.copy(out, copied, 0, need)
        rxChunks[0] = first.subarray(need)
        copied += need
      }
    }
    rxBytes -= n
    return out
  }

  let heartbeatTimer: ReturnType<typeof setInterval> | null = null

  const emitClose = () => {
    if (!isOpen) return
    isOpen = false
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
    rxChunks = []
    rxBytes = 0
    for (const cb of closeListeners) {
      try {
        cb()
      } catch {
        // ignore
      }
    }
  }

  const sendRaw = (opcode: number, data: Buffer) => {
    if (!isOpen || socket.destroyed) return
    try {
      socket.write(encodeWsFrame(opcode, data))
    } catch {
      emitClose()
    }
  }

  const heartbeatMs = options?.heartbeatMs ?? 25_000
  if (heartbeatMs > 0) {
    heartbeatTimer = setInterval(() => {
      if (!isOpen || socket.destroyed) {
        emitClose()
        return
      }
      if (!alive) {
        socket.destroy()
        emitClose()
        return
      }
      alive = false
      sendRaw(0x9, Buffer.alloc(0))
    }, heartbeatMs)
    heartbeatTimer.unref?.()
  }

  let fragOpcode = 0
  let fragChunks: Buffer[] = []

  socket.on('data', (chunk: Buffer) => {
    if (!chunk.length) return
    alive = true
    rxChunks.push(chunk)
    rxBytes += chunk.length

    while (rxBytes >= 2) {
      const b0 = peekByte(0)
      const b1 = peekByte(1)
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let offset = 2

      if (payloadLen === 126) {
        if (rxBytes < 4) return
        payloadLen = (peekByte(2) << 8) | peekByte(3)
        offset = 4
      } else if (payloadLen === 127) {
        if (rxBytes < 10) return
        const hdr = Buffer.allocUnsafe(8)
        for (let i = 0; i < 8; i++) hdr[i] = peekByte(2 + i)
        payloadLen = Number(hdr.readBigUInt64BE(0))
        offset = 10
      }

      const maskSize = masked ? 4 : 0
      const frameLen = offset + maskSize + payloadLen
      if (rxBytes < frameLen) return

      const frame = takeBytes(frameLen)
      const mask = masked ? frame.subarray(offset, offset + 4) : null
      const payload = frame.subarray(offset + maskSize, frameLen)

      if (mask) {
        unmaskInPlace(payload, mask)
      }

      if (opcode === 0x8) {
        sendRaw(0x8, Buffer.alloc(0))
        socket.end()
        emitClose()
        return
      }
      if (opcode === 0x9) {
        sendRaw(0xa, payload)
        continue
      }
      if (opcode === 0xa) {
        alive = true
        continue
      }

      if (opcode === 0x1 || opcode === 0x2) {
        fragOpcode = opcode
        fragChunks = [payload]
      } else if (opcode === 0x0) {
        fragChunks.push(payload)
      }

      if (fin && (fragOpcode === 0x1 || fragOpcode === 0x2)) {
        const full = fragChunks.length === 1 ? fragChunks[0] : Buffer.concat(fragChunks)
        fragChunks = []
        fragOpcode = 0
        const text = full.toString('utf8')
        for (const cb of msgListeners) {
          try {
            cb(text)
          } catch {
            // ignore
          }
        }
      }
    }
  })

  socket.on('close', emitClose)
  socket.on('error', emitClose)

  return {
    id,
    path: pathname,
    get open() {
      return isOpen
    },
    sendText(text: string) {
      sendRaw(0x1, Buffer.from(text, 'utf8'))
    },
    sendJson(value: unknown) {
      sendRaw(0x1, Buffer.from(JSON.stringify(value), 'utf8'))
    },
    sendBinary(data: Buffer) {
      sendRaw(0x2, data)
    },
    close() {
      if (!isOpen) return
      sendRaw(0x8, Buffer.alloc(0))
      socket.end()
      emitClose()
    },
    onMessage(cb) {
      msgListeners.push(cb)
    },
    onClose(cb) {
      closeListeners.push(cb)
    }
  }
}
