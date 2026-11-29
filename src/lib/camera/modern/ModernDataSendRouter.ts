import type { DataStreamConnection, DataStreamManagement, DataStreamProtocolHandler } from '../../datastream/index.js'

import { DataStreamConnectionEvent, HDSProtocolSpecificErrorReason, HDSStatus, Protocols, Topics } from '../../datastream/index.js'

/**
 * @private
 */
export interface ModernDataSendTransfer {
  /**
   * Called once its OPEN was answered, to begin sending.
   */
  start(): void
  /**
   * The home hub acknowledged the transfer.
   */
  acknowledge(message: Record<string, unknown>): void
  /**
   * The home hub closed the transfer.
   */
  closeFromController(message: Record<string, unknown>): void
  /**
   * The HDS connection ended.
   */
  connectionClosed(): void
  /**
   * Closes the transfer from this side, sending the home hub the reason.
   */
  close(reason: HDSProtocolSpecificErrorReason): void
}

type OpenHandler = (
  connection: DataStreamConnection,
  streamId: number,
  message: Record<string, unknown>,
  release: () => void,
) => ModernDataSendTransfer | HDSProtocolSpecificErrorReason

interface ConnectionRouting {
  transfers: Map<number, ModernDataSendTransfer>
  handler: DataStreamProtocolHandler
  closed: () => void
}

/**
 * @private
 */
export class ModernDataSendRouter {
  private readonly connections = new Map<DataStreamConnection, ConnectionRouting>()
  private readonly openHandlers = new Map<string, OpenHandler>()
  private readonly onOpen = (connection: DataStreamConnection, id: number, message: Record<string, unknown>) =>
    this.handleOpen(connection, id, message)

  constructor(private readonly management: DataStreamManagement) {
    management.onRequestMessage(Protocols.DATA_SEND, Topics.OPEN, this.onOpen)
  }

  /**
   * Routes the DATA_SEND OPEN of a stream type, like `ipcamera.recording`, to its handler.
   */
  register(type: string, handler: OpenHandler): void {
    this.openHandlers.set(type, handler)
  }

  /**
   * Stops routing a stream type.
   */
  unregister(type: string): void {
    this.openHandlers.delete(type)
  }

  /**
   * Closes every open transfer, on every connection, with the reason.
   */
  closeTransfers(reason: HDSProtocolSpecificErrorReason): void {
    for (const routing of this.connections.values()) {
      for (const transfer of [
        ...routing.transfers.values(),
      ]) {
        transfer.close(reason)
      }
    }
  }

  destroy(): void {
    this.management.removeRequestHandler(Protocols.DATA_SEND, Topics.OPEN, this.onOpen)
    this.closeTransfers(HDSProtocolSpecificErrorReason.CANCELLED)
    for (const [connection, routing] of this.connections) {
      connection.removeProtocolHandler(Protocols.DATA_SEND, routing.handler)
      connection.removeListener(DataStreamConnectionEvent.CLOSED, routing.closed)
    }
    this.connections.clear()
    this.openHandlers.clear()
  }

  private handleOpen(connection: DataStreamConnection, id: number, message: Record<string, unknown>): void {
    const streamId = message.streamId
    if (message.target !== 'controller' || typeof streamId !== 'number' || !Number.isSafeInteger(streamId) || streamId < 0) {
      this.refuse(connection, id, HDSProtocolSpecificErrorReason.BAD_DATA)
      return
    }
    const routing = this.connections.get(connection) ?? this.attach(connection)
    if (!routing) {
      this.refuse(connection, id, HDSProtocolSpecificErrorReason.BUSY)
      return
    }
    if (routing.transfers.has(streamId)) {
      this.refuse(connection, id, HDSProtocolSpecificErrorReason.BUSY)
      return
    }
    const handler = typeof message.type === 'string'
      ? this.openHandlers.get(message.type)
      : undefined
    if (!handler) {
      this.refuse(connection, id, HDSProtocolSpecificErrorReason.UNSUPPORTED)
      return
    }
    const transfer = handler(connection, streamId, message, () => routing.transfers.delete(streamId))
    if (typeof transfer === 'number') {
      this.refuse(connection, id, transfer)
      return
    }
    routing.transfers.set(streamId, transfer)
    try {
      // OPEN is acknowledged before asking either independent producer for media
      connection.sendResponse(Protocols.DATA_SEND, Topics.OPEN, id, HDSStatus.SUCCESS, { status: HDSStatus.SUCCESS })
      transfer.start()
    } catch {
      transfer.connectionClosed()
    }
  }

  private attach(connection: DataStreamConnection): ConnectionRouting | undefined {
    const routing: ConnectionRouting = {
      transfers: new Map(),
      handler: {
        requestHandler: {
          [Topics.OPEN]: (id, message) => this.handleOpen(connection, id, message),
        },
        eventHandler: {
          [Topics.ACK]: message => typeof message.streamId === 'number' && routing.transfers.get(message.streamId)?.acknowledge(message),
          [Topics.CLOSE]: message => typeof message.streamId === 'number' && routing.transfers.get(message.streamId)?.closeFromController(message),
        },
      },
      closed: () => {
        for (const transfer of [
          ...routing.transfers.values(),
        ]) {
          transfer.connectionClosed()
        }
        connection.removeProtocolHandler(Protocols.DATA_SEND, routing.handler)
        connection.removeListener(DataStreamConnectionEvent.CLOSED, routing.closed)
        this.connections.delete(connection)
      },
    }
    if (!connection.addProtocolHandler(Protocols.DATA_SEND, routing.handler)) {
      return undefined
    }
    connection.on(DataStreamConnectionEvent.CLOSED, routing.closed)
    this.connections.set(connection, routing)
    return routing
  }

  private refuse(connection: DataStreamConnection, id: number, reason: HDSProtocolSpecificErrorReason): void {
    if (!connection.isConsideredClosed()) {
      connection.sendResponse(Protocols.DATA_SEND, Topics.OPEN, id, HDSStatus.PROTOCOL_SPECIFIC_ERROR, { status: reason })
    }
  }
}
