import type { DataStreamConnection } from '../../datastream/index.js'
import type { ModernRecordingMediaDelegate, ModernRecordingPacket } from './ModernCameraOptions.js'
import type { ModernDataSendRouter, ModernDataSendTransfer } from './ModernDataSendRouter.js'
import type { ModernRecordingLedgers, ModernStreamLedger } from './ModernRecordingLedgers.js'

/* global NodeJS */
import { Buffer } from 'node:buffer'

import createDebug from 'debug'

import {
  HDSConnectionError,
  HDSConnectionErrorType,
  HDSProtocolError,
  HDSProtocolSpecificErrorReason,
  Protocols,
  Topics,
} from '../../datastream/index.js'
import { describeLedger } from './ModernRecordingLedgers.js'

const debug = createDebug('HAP-NodeJS:ModernCamera:Recording')
const RECORDING_FILE_TYPE = 'ipcamera.recording'
const MAX_CHUNK = 0x40000

/**
 * @private
 */
export class ModernRecordingStreams {
  private stream?: AnalysisTransfer

  constructor(
    private readonly router: ModernDataSendRouter,
    delegate: ModernRecordingMediaDelegate,
    ledgers: ModernRecordingLedgers,
    recordingActive: () => boolean,
    cameraActive: () => boolean,
    log: (message: string) => void,
  ) {
    router.register(RECORDING_FILE_TYPE, (connection, streamId, _message, release) => {
      if (!recordingActive() || !cameraActive()) {
        return HDSProtocolSpecificErrorReason.NOT_ALLOWED
      }
      if (this.stream) {
        return HDSProtocolSpecificErrorReason.BUSY
      }
      const stream = new AnalysisTransfer(connection, streamId, delegate, ledgers, log, () => {
        this.stream = undefined
        release()
      })
      this.stream = stream
      return stream
    })
  }

  /**
   * Closes the open analysis stream from this side, sending the home hub the reason.
   */
  close(reason: HDSProtocolSpecificErrorReason): void {
    this.stream?.close(reason)
  }

  destroy(): void {
    this.router.unregister(RECORDING_FILE_TYPE)
    this.close(HDSProtocolSpecificErrorReason.CANCELLED)
  }
}

/**
 * Media production remains the camera's. This object frames an HDS transfer
 * and dates each fragment, as the hub will, before it is sent.
 */
class AnalysisTransfer implements ModernDataSendTransfer {
  private closed = false
  private abortController?: AbortController
  private generator?: AsyncGenerator<ModernRecordingPacket>
  private generatorTimeout?: NodeJS.Timeout
  private closeTimeout?: NodeJS.Timeout

  constructor(
    private readonly connection: DataStreamConnection,
    private readonly streamId: number,
    private readonly delegate: ModernRecordingMediaDelegate,
    private readonly ledgers: ModernRecordingLedgers,
    private readonly log: (message: string) => void,
    private readonly release: () => void,
  ) {}

  private ledger?: ModernStreamLedger
  private sent = 0

  start(): void {
    void this.send()
  }

  private async send(): Promise<void> {
    let initialization = true
    let sequence = 1
    let last = false
    try {
      this.abortController = new AbortController()
      const ledger = this.ledger = this.ledgers.open(this.streamId)
      this.generator = this.delegate.handleRecordingStreamRequest(this.streamId, this.abortController.signal)
      for await (const packet of this.generator) {
        if (this.closed) {
          break
        }
        const fragment = packet.data
        if (!Buffer.isBuffer(fragment) || typeof packet.isLast !== 'boolean') {
          throw new TypeError('Analysis generator supplied an invalid packet')
        }
        if (fragment.length === 0 && !packet.isLast) {
          // an empty packet carries no media, so it takes no packet number
          continue
        }
        // dated before the hub can see it, so a command about it can never arrive first
        this.ledgers.enter(ledger, packet)
        this.sent++
        let offset = 0
        let chunk = 1
        // an empty last packet still goes out once, as it is what carries endOfStream to the hub
        do {
          const data = fragment.subarray(offset, offset + MAX_CHUNK)
          const finalChunk = offset + data.length >= fragment.length
          this.connection.sendEvent(Protocols.DATA_SEND, Topics.DATA, {
            streamId: this.streamId,
            packets: [
              {
                data,
                metadata: {
                  dataType: initialization ? 'mediaInitialization' : 'mediaFragment',
                  dataSequenceNumber: sequence,
                  dataChunkSequenceNumber: chunk,
                  isLastDataChunk: finalChunk,
                  dataTotalSize: chunk === 1
                    ? fragment.length
                    : undefined,
                },
              },
            ],
            endOfStream: finalChunk ? packet.isLast : undefined,
          })
          offset += MAX_CHUNK
          chunk++
        } while (offset < fragment.length && !this.closed)
        initialization = false
        last = packet.isLast
        if (last) {
          break
        }
        sequence++
      }
      if (!last && !this.closed) {
        console.warn(`[HDS ${this.connection.remoteAddress}] Analysis generator finished stream ${this.streamId} without isLast.`)
      }
    } catch (error) {
      if (!this.closed) {
        if (error instanceof HDSConnectionError && error.type === HDSConnectionErrorType.CLOSED_SOCKET) {
          // the socket-close handler reports the connection loss and releases the stream
          return
        }
        debug('[HDS %s] Analysis stream %d failed: %s', this.connection.remoteAddress, this.streamId, error.stack ?? error)
        this.close(error instanceof HDSProtocolError
          ? error.reason
          : HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE)
      }
    } finally {
      this.detach()
      this.generator = undefined
      this.abortController = undefined
      clearTimeout(this.generatorTimeout)
      this.generatorTimeout = undefined
      if (!this.closed) {
        // packet generation and final remote ACK/CLOSE are separate lifetimes
        this.closeTimeout = setTimeout(() => this.close(HDSProtocolSpecificErrorReason.CANCELLED), 12000)
        this.closeTimeout.unref()
      }
    }
  }

  acknowledge(message: Record<string, unknown>): void {
    if (message.endOfStream === true) {
      this.finish(() => this.delegate.acknowledgeStream?.(this.streamId))
    }
  }

  closeFromController(message: Record<string, unknown>): void {
    this.finish(() => this.delegate.closeRecordingStream(this.streamId, message.reason as HDSProtocolSpecificErrorReason))
  }

  connectionClosed(): void {
    this.finish(() => this.delegate.closeRecordingStream(this.streamId, undefined))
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
      this.finish(() => this.delegate.closeRecordingStream(this.streamId, reason))
    }
  }

  private detach(): void {
    const ledger = this.ledger
    if (ledger?.attached === true) {
      this.ledgers.detach(ledger)
      this.log(`The hub's analysis stream ${String(this.streamId)} ended; ${String(this.sent)} packet(s) sent; ${describeLedger(ledger)}`)
    }
  }

  private finish(notify: () => void): void {
    if (this.closed) {
      return
    }
    this.closed = true
    this.detach()
    this.abortController?.abort()
    clearTimeout(this.closeTimeout)
    this.closeTimeout = undefined
    if (this.generator) {
      void this.generator.return(undefined).catch(error => debug('[HDS %s] Analysis generator return failed for stream %d: %s', this.connection.remoteAddress, this.streamId, error))
      // a diagnostic does not hold the logical slot or await physical cleanup
      this.generatorTimeout = setTimeout(() => {
        console.error(`[HDS ${this.connection.remoteAddress}] Analysis generator for stream ${this.streamId} is still pending 10s after closure.`)
      }, 10000)
      this.generatorTimeout.unref()
    }
    this.release()
    try {
      notify()
    } catch (error) {
      console.error(`[HDS ${this.connection.remoteAddress}] Analysis close notification failed for stream ${this.streamId}: ${error.stack ?? error}`)
    }
  }
}
