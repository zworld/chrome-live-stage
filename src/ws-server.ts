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
  close: () => void
  onMessage: (cb: (text: string) => void) => void
  onClose: (cb: () => void) => void
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.alloc(2)
    header[0] = 0x80 | opcode
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

export function acceptWebSocketUpgrade(
  req: http.IncomingMessage,
  socket: net.Socket,
  pathname: string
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
  let buffer = Buffer.alloc(0)
  const msgListeners: Array<(text: string) => void> = []
  const closeListeners: Array<() => void> = []

  const emitClose = () => {
    if (!isOpen) return
    isOpen = false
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

  let fragOpcode = 0
  let fragChunks: Buffer[] = []

  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    while (buffer.length >= 2) {
      const b0 = buffer[0]
      const b1 = buffer[1]
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let offset = 2

      if (payloadLen === 126) {
        if (buffer.length < 4) return
        payloadLen = buffer.readUInt16BE(2)
        offset = 4
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return
        payloadLen = Number(buffer.readBigUInt64BE(2))
        offset = 10
      }

      const maskSize = masked ? 4 : 0
      if (buffer.length < offset + maskSize + payloadLen) return

      const mask = masked ? buffer.subarray(offset, offset + 4) : null
      offset += maskSize
      const payload = Buffer.from(buffer.subarray(offset, offset + payloadLen))
      buffer = buffer.subarray(offset + payloadLen)

      if (mask) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= mask[i & 3]
        }
      }

      if (opcode === 0x8) {
        // Close
        sendRaw(0x8, Buffer.alloc(0))
        socket.end()
        emitClose()
        return
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        sendRaw(0xA, payload)
        continue
      }
      if (opcode === 0xA) {
        // Pong
        continue
      }

      if (opcode === 0x1 || opcode === 0x2) {
        fragOpcode = opcode
        fragChunks = [payload]
      } else if (opcode === 0x0) {
        fragChunks.push(payload)
      }

      if (fin && (fragOpcode === 0x1 || fragOpcode === 0x2)) {
        const full = Buffer.concat(fragChunks)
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
