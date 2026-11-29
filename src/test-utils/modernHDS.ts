import type { Socket } from 'node:net'
import type { Mock, MockInstance } from 'vitest'

import type { DataStreamConnection, DataStreamManagement, DataStreamServer, PreparedDataStreamSession } from '../lib/datastream/index.js'
import type { HAPConnection } from '../lib/util/eventedhttp.js'

import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'

import { vi } from 'vitest'

import { DataStreamParser, DataStreamWriter } from '../lib/datastream/index.js'
import * as hapCrypto from '../lib/util/hapCrypto.js'

class TestSocket extends EventEmitter {
  remoteAddress = '192.0.2.10'
  setNoDelay: Mock = vi.fn()
  setKeepAlive: Mock = vi.fn()
  write: Mock = vi.fn()
  end: Mock = vi.fn()
  destroy: Mock = vi.fn()
}

/**
 * Real HDS identification, frame decoding and protocol dispatch over an in-memory socket.
 */
export function modernHDSSession(management: DataStreamManagement): {
  connection: DataStreamConnection
  socket: TestSocket
  hapConnection: EventEmitter
  response: MockInstance
  event: MockInstance
  request: (topic: string, message: Record<string, unknown>, id?: number) => void
  receiveEvent: (topic: string, message: Record<string, unknown>) => void
} {
  // @ts-expect-error: exercise the actual server behind the public transport owner
  const server: DataStreamServer = management.dataStreamServer
  // A listener is represented in memory, so last-connection shutdown can close it normally.
  // @ts-expect-error: no operating-system listener is opened in this fixture
  server.tcpServer ??= {
    close: vi.fn(),
  }
  const hapConnection = new EventEmitter()
  const prepared: PreparedDataStreamSession = {
    connection: hapConnection as HAPConnection,
    accessoryToControllerEncryptionKey: crypto.randomBytes(32),
    controllerToAccessoryEncryptionKey: crypto.randomBytes(32),
    accessoryKeySalt: crypto.randomBytes(32),
  }
  server.preparedSessions.push(prepared)
  const socket = new TestSocket()
  // @ts-expect-error: create a connection without opening a network listener
  server.onConnection(socket as unknown as Socket)
  // @ts-expect-error: inspect the connection accepted by the real server
  const connection: DataStreamConnection = server.connections[server.connections.length - 1]
  const response = vi.spyOn(connection, 'sendResponse').mockImplementation(() => {})
  const event = vi.spyOn(connection, 'sendEvent').mockImplementation(() => {})
  let nonce = 0
  const frame = (header: Record<string, unknown>, message: Record<string, unknown>): void => {
    const headerWriter = new DataStreamWriter()
    const dataWriter = new DataStreamWriter()
    DataStreamParser.encode(header, headerWriter)
    DataStreamParser.encode(message, dataWriter)
    const payload = Buffer.concat([
      Buffer.from([
        headerWriter.length(),
      ]),
      headerWriter.getData(),
      dataWriter.getData(),
    ])
    const frameHeader = Buffer.from([1, 0, 0, 0])
    frameHeader.writeUIntBE(payload.length, 1, 3)
    const nonceBuffer = Buffer.alloc(8)
    hapCrypto.writeUInt64LE(nonce++, nonceBuffer)
    const encrypted = hapCrypto.chacha20_poly1305_encryptAndSeal(
      prepared.controllerToAccessoryEncryptionKey, nonceBuffer, frameHeader, payload,
    )
    socket.emit('data', Buffer.concat([frameHeader, encrypted.ciphertext, encrypted.authTag]))
  }
  frame({ protocol: 'control', request: 'hello', id: 1 }, {})
  response.mockClear()
  return {
    connection,
    socket,
    hapConnection,
    response,
    event,
    request: (topic, message, id = 2) => frame({ protocol: 'dataSend', request: topic, id }, message),
    receiveEvent: (topic, message) => frame({ protocol: 'dataSend', event: topic }, message),
  }
}

export async function settleHDS(): Promise<void> {
  for (let iteration = 0; iteration < 16; iteration++) {
    await Promise.resolve()
  }
}
