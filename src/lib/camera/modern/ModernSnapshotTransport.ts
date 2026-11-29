import type { DataStreamConnection } from '../../datastream/index.js'
import type { ModernSnapshotRequest } from './ModernCameraOptions.js'
import type { ModernDataSendRouter, ModernDataSendTransfer } from './ModernDataSendRouter.js'

/* global NodeJS */
import { Buffer } from 'node:buffer'

import createDebug from 'debug'

import { ResourceRequestReason } from '../../controller/CameraController.js'
import { HDSProtocolSpecificErrorReason, Protocols, Topics } from '../../datastream/index.js'
import { HAPStatus } from '../../HAPServer.js'
import * as uuid from '../../util/uuid.js'

const debug = createDebug('HAP-NodeJS:ModernCamera:Snapshot')
const SNAPSHOT_FILE_TYPE = 'ipcamera.snapshot'
const MAX_CHUNK = 0x40000

function dimension(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/**
 * @private
 */
export class ModernSnapshotTransport {
  private readonly transfers = new Set<SnapshotTransfer>()

  constructor(
    private readonly router: ModernDataSendRouter,
    snapshot: (request: ModernSnapshotRequest) => Promise<Buffer>,
    cameraActive: () => boolean,
  ) {
    router.register(SNAPSHOT_FILE_TYPE, (connection, streamId, message, release) => {
      const metadata = message.metadata as Record<string, unknown> | undefined
      if (!metadata || !dimension(metadata.imageWidth) || !dimension(metadata.imageHeight)) {
        return HDSProtocolSpecificErrorReason.BAD_DATA
      }
      let sensorUUID: string | undefined
      if (metadata.sensorUUID !== undefined) {
        if (!Buffer.isBuffer(metadata.sensorUUID) || metadata.sensorUUID.length !== 16) {
          return HDSProtocolSpecificErrorReason.BAD_DATA
        }
        sensorUUID = uuid.unparse(metadata.sensorUUID)
      }
      if (!cameraActive()) {
        return HDSProtocolSpecificErrorReason.NOT_ALLOWED
      }
      const request: ModernSnapshotRequest = {
        width: metadata.imageWidth,
        height: metadata.imageHeight,
        reason: metadata.reason === 1
          ? ResourceRequestReason.PERIODIC
          : metadata.reason === 2
            ? ResourceRequestReason.EVENT
            : undefined,
        sensorUUID,
      }
      const transfer = new SnapshotTransfer(connection, streamId, request, snapshot, () => {
        this.transfers.delete(transfer)
        release()
      })
      this.transfers.add(transfer)
      return transfer
    })
  }

  destroy(): void {
    this.router.unregister(SNAPSHOT_FILE_TYPE)
    for (const transfer of [...this.transfers]) {
      transfer.close(HDSProtocolSpecificErrorReason.CANCELLED)
    }
  }
}

class SnapshotTransfer implements ModernDataSendTransfer {
  private closed = false
  private sent = false
  private closeTimeout?: NodeJS.Timeout

  constructor(
    private readonly connection: DataStreamConnection,
    private readonly streamId: number,
    private readonly request: ModernSnapshotRequest,
    private readonly snapshot: (request: ModernSnapshotRequest) => Promise<Buffer>,
    private readonly release: () => void,
  ) {}

  start(): void {
    // the snapshot request keeps CameraController's 8 + 17 second timeouts, whatever happens to this transfer
    void this.snapshot(this.request).then((image) => {
      if (this.closed) {
        return
      }
      if (!Buffer.isBuffer(image) || !image.length) {
        this.close(HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE)
        return
      }
      for (let offset = 0, chunk = 1; offset < image.length && !this.closed; offset += MAX_CHUNK, chunk++) {
        const data = image.subarray(offset, offset + MAX_CHUNK)
        const last = offset + data.length >= image.length
        this.connection.sendEvent(Protocols.DATA_SEND, Topics.DATA, {
          streamId: this.streamId,
          packets: [
            {
              data,
              metadata: {
                dataType: 'image',
                dataSequenceNumber: 1,
                dataChunkSequenceNumber: chunk,
                isLastDataChunk: last,
                dataTotalSize: chunk === 1
                  ? image.length
                  : undefined,
              },
            },
          ],
          endOfStream: last ? true : undefined,
        })
      }
      if (!this.closed) {
        this.sent = true
        this.closeTimeout = setTimeout(() => this.close(HDSProtocolSpecificErrorReason.CANCELLED), 12000)
        this.closeTimeout.unref()
      }
    }).catch((error) => {
      debug('[HDS %s] Snapshot transfer %d failed: %s', this.connection.remoteAddress, this.streamId, error instanceof Error
        ? error.message
        : error)
      this.close(error === HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE
        ? HDSProtocolSpecificErrorReason.NOT_ALLOWED
        : HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE)
    })
  }

  acknowledge(message: Record<string, unknown>): void {
    if (this.sent && message.endOfStream === true) {
      this.finish()
    }
  }

  closeFromController(): void {
    this.finish()
  }

  connectionClosed(): void {
    this.finish()
  }

  close(reason: HDSProtocolSpecificErrorReason): void {
    if (this.closed) {
      return
    }
    try {
      if (!this.connection.isConsideredClosed()) {
        this.connection.sendEvent(Protocols.DATA_SEND, Topics.CLOSE, { streamId: this.streamId, reason })
      }
    } finally {
      this.finish()
    }
  }

  private finish(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    clearTimeout(this.closeTimeout)
    this.closeTimeout = undefined
    this.release()
  }
}
