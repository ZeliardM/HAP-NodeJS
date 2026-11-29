import type { Mock } from 'vitest'

import type { ModernSnapshotRequest } from './ModernCameraOptions.js'

import { Buffer } from 'node:buffer'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { modernHDSSession, settleHDS } from '../../../test-utils/modernHDS.js'
import { ResourceRequestReason } from '../../controller/CameraController.js'
import { DataStreamManagement, HDSProtocolSpecificErrorReason, HDSStatus, Protocols, Topics } from '../../datastream/index.js'
import * as uuid from '../../util/uuid.js'
import { ModernDataSendRouter } from './ModernDataSendRouter.js'
import { ModernSnapshotTransport } from './ModernSnapshotTransport.js'

import '../../definitions/index.js'

const sourceUUID = '32bd70df-476c-4c34-9972-e817cf1dbe39'
function open(streamId: number, metadata: Record<string, unknown> = { imageWidth: 1280, imageHeight: 720 }) {
  return {
    type: 'ipcamera.snapshot',
    target: 'controller',
    streamId,
    metadata,
  }
}

describe('modernSnapshotTransport', () => {
  let management: DataStreamManagement
  let router: ModernDataSendRouter
  let snapshots: ModernSnapshotTransport
  let snapshot: Mock<(request: ModernSnapshotRequest) => Promise<Buffer>>
  let cameraActive: boolean

  beforeEach(() => {
    vi.useFakeTimers()
    cameraActive = true
    management = new DataStreamManagement()
    router = new ModernDataSendRouter(management)
    snapshot = vi.fn<(request: ModernSnapshotRequest) => Promise<Buffer>>(async () => Buffer.from('image'))
    snapshots = new ModernSnapshotTransport(router, snapshot, () => cameraActive)
  })

  afterEach(() => {
    snapshots.destroy()
    router.destroy()
    management.destroy()
    vi.useRealTimers()
  })

  it('should answer OPEN before asking the snapshot delegate, and pass the request on unchanged', async () => {
    const session = modernHDSSession(management)
    snapshot.mockImplementation(async (request) => {
      expect(session.response).toHaveBeenCalledWith(Protocols.DATA_SEND, Topics.OPEN, 2, HDSStatus.SUCCESS, { status: HDSStatus.SUCCESS })
      expect(request).toEqual({
        width: 1920,
        height: 1080,
        reason: ResourceRequestReason.EVENT,
        sensorUUID: sourceUUID,
      })
      return Buffer.from('image')
    })
    session.request(Topics.OPEN, open(9, {
      imageWidth: 1920,
      imageHeight: 1080,
      reason: 2,
      sensorUUID: uuid.write(sourceUUID),
    }))
    await settleHDS()
    expect(snapshot).toHaveBeenCalledTimes(1)
    expect(session.event).toHaveBeenCalledWith(Protocols.DATA_SEND, Topics.DATA, expect.objectContaining({ streamId: 9, endOfStream: true }))
    session.receiveEvent(Topics.ACK, { streamId: 9, endOfStream: true })
    expect(session.event.mock.calls.filter(call => call[1] === Topics.CLOSE)).toHaveLength(0)
  })

  it('should omit absent UUID context, preserve reason and accept dimensions beyond the old arbitrary cap', async () => {
    const session = modernHDSSession(management)
    session.request(Topics.OPEN, open(1, { imageWidth: 9000, imageHeight: 400, reason: 1 }))
    await settleHDS()
    expect(snapshot).toHaveBeenCalledWith({
      width: 9000,
      height: 400,
      reason: ResourceRequestReason.PERIODIC,
      sensorUUID: undefined,
    })
  })

  it('should check Camera Active at admission and send an already admitted image after it changes', async () => {
    const session = modernHDSSession(management)
    let resolveImage!: (image: Buffer) => void
    snapshot.mockImplementation(() => new Promise((resolve) => {
      resolveImage = resolve
    }))
    session.request(Topics.OPEN, open(1))
    cameraActive = false
    session.request(Topics.OPEN, open(2), 3)
    expect(session.response).toHaveBeenLastCalledWith(Protocols.DATA_SEND, Topics.OPEN, 3, HDSStatus.PROTOCOL_SPECIFIC_ERROR,
      { status: HDSProtocolSpecificErrorReason.NOT_ALLOWED })
    resolveImage(Buffer.from('admitted-image'))
    await settleHDS()
    expect(session.event).toHaveBeenCalledWith(Protocols.DATA_SEND, Topics.DATA, expect.objectContaining({ streamId: 1 }))
    expect(snapshot).toHaveBeenCalledTimes(1)
  })

  it.each([
    { imageWidth: 0, imageHeight: 720 },
    { imageWidth: 1280, imageHeight: 1.5 },
    {
      imageWidth: 1280,
      imageHeight: 720,
      sensorUUID: Buffer.alloc(15),
    },
    { imageWidth: 1280, imageHeight: 720, sensorUUID: sourceUUID },
  ])('should refuse malformed OPEN metadata once without invoking the producer: %p', (metadata) => {
    const session = modernHDSSession(management)
    session.request(Topics.OPEN, open(1, metadata))
    expect(session.response).toHaveBeenCalledTimes(1)
    expect(session.response).toHaveBeenCalledWith(Protocols.DATA_SEND, Topics.OPEN, 2, HDSStatus.PROTOCOL_SPECIFIC_ERROR,
      { status: HDSProtocolSpecificErrorReason.BAD_DATA })
    expect(snapshot).not.toHaveBeenCalled()
  })

  it('should chunk JPEG at 256 KiB with image metadata, first total size and one final EOS', async () => {
    const session = modernHDSSession(management)
    const image = Buffer.alloc(0x40000 + 17, 7)
    snapshot.mockResolvedValue(image)
    session.request(Topics.OPEN, open(1))
    await settleHDS()
    const data = session.event.mock.calls.map(call => call[2])
    expect(data).toHaveLength(2)
    expect(data[0]).toEqual({
      streamId: 1,
      packets: [
        {
          data: image.subarray(0, 0x40000),
          metadata: {
            dataType: 'image',
            dataSequenceNumber: 1,
            dataChunkSequenceNumber: 1,
            isLastDataChunk: false,
            dataTotalSize: image.length,
          },
        },
      ],
      endOfStream: undefined,
    })
    expect(data[1]).toEqual({
      streamId: 1,
      packets: [
        {
          data: image.subarray(0x40000),
          metadata: {
            dataType: 'image',
            dataSequenceNumber: 1,
            dataChunkSequenceNumber: 2,
            isLastDataChunk: true,
            dataTotalSize: undefined,
          },
        },
      ],
      endOfStream: true,
    })
  })

  it('should route by connection and stream pair, reject duplicate OPEN and ignore foreign/early ACK', async () => {
    const first = modernHDSSession(management)
    const second = modernHDSSession(management)
    let complete!: (image: Buffer) => void
    snapshot.mockImplementationOnce(() => new Promise((resolve) => {
      complete = resolve
    }))
    first.request(Topics.OPEN, open(5))
    first.receiveEvent(Topics.ACK, { streamId: 5, endOfStream: true })
    first.request(Topics.OPEN, open(5), 3)
    expect(first.response).toHaveBeenLastCalledWith(Protocols.DATA_SEND, Topics.OPEN, 3, HDSStatus.PROTOCOL_SPECIFIC_ERROR,
      { status: HDSProtocolSpecificErrorReason.BUSY })
    second.request(Topics.OPEN, open(5))
    await settleHDS()
    second.receiveEvent(Topics.ACK, { streamId: 5, endOfStream: true })
    first.receiveEvent(Topics.ACK, { streamId: 77, endOfStream: true })
    complete(Buffer.from('first-image'))
    await settleHDS()
    expect(first.event).toHaveBeenCalledWith(Protocols.DATA_SEND, Topics.DATA, expect.objectContaining({ streamId: 5 }))
    first.receiveEvent(Topics.ACK, { streamId: 5, endOfStream: true })
    first.request(Topics.OPEN, open(5), 4)
    expect(first.response).toHaveBeenLastCalledWith(Protocols.DATA_SEND, Topics.OPEN, 4, HDSStatus.SUCCESS, { status: HDSStatus.SUCCESS })
  })

  it('should suppress late JPEG delivery after matching CLOSE, connection loss or router reset', async () => {
    for (const ending of ['close', 'connection', 'reset'] as const) {
      const session = modernHDSSession(management)
      let complete!: (image: Buffer) => void
      snapshot.mockImplementationOnce(() => new Promise((resolve) => {
        complete = resolve
      }))
      session.request(Topics.OPEN, open(1))
      if (ending === 'close') {
        session.receiveEvent(Topics.CLOSE, { streamId: 1, reason: HDSProtocolSpecificErrorReason.CANCELLED })
      } else if (ending === 'connection') {
        session.socket.emit('close')
      } else {
        router.closeTransfers(HDSProtocolSpecificErrorReason.CANCELLED)
      }
      complete(Buffer.from('late-image'))
      await settleHDS()
      expect(session.event.mock.calls.filter(call => call[1] === Topics.DATA)).toHaveLength(0)
    }
  })

  it('should wait for the snapshot however long it takes, then exactly 12 seconds for the final ACK', async () => {
    const session = modernHDSSession(management)
    let complete!: (image: Buffer) => void
    snapshot.mockImplementation(() => new Promise((resolve) => {
      complete = resolve
    }))
    session.request(Topics.OPEN, open(1))
    vi.advanceTimersByTime(24000)
    expect(session.event).not.toHaveBeenCalled()
    complete(Buffer.from('image'))
    await settleHDS()
    vi.advanceTimersByTime(11999)
    expect(session.event.mock.calls.filter(call => call[1] === Topics.CLOSE)).toHaveLength(0)
    vi.advanceTimersByTime(1)
    expect(session.event).toHaveBeenLastCalledWith(Protocols.DATA_SEND, Topics.CLOSE,
      { streamId: 1, reason: HDSProtocolSpecificErrorReason.CANCELLED })
    session.request(Topics.OPEN, open(1), 3)
    expect(session.response).toHaveBeenLastCalledWith(Protocols.DATA_SEND, Topics.OPEN, 3, HDSStatus.SUCCESS, { status: HDSStatus.SUCCESS })
  })

  it('should answer an OPEN of an unknown type once with UNSUPPORTED, and an unknown topic with MISSING_PROTOCOL', () => {
    const session = modernHDSSession(management)
    session.request(Topics.OPEN, { target: 'controller', streamId: 1, type: 'unknown' })
    expect(session.response).toHaveBeenCalledTimes(1)
    expect(session.response).toHaveBeenCalledWith(Protocols.DATA_SEND, Topics.OPEN, 2, HDSStatus.PROTOCOL_SPECIFIC_ERROR,
      { status: HDSProtocolSpecificErrorReason.UNSUPPORTED })
    session.response.mockClear()
    session.request('unknown-topic', {}, 3)
    expect(session.response).toHaveBeenCalledTimes(1)
    expect(session.response).toHaveBeenCalledWith(Protocols.DATA_SEND, 'unknown-topic', 3, HDSStatus.MISSING_PROTOCOL)
  })
})
