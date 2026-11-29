import type { ModernRecordingOptions } from './ModernCameraOptions.js'

import { Buffer } from 'node:buffer'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { modernCameraOptions } from '../../../test-utils/modernCamera.js'
import { modernHDSSession, settleHDS } from '../../../test-utils/modernHDS.js'
import { Characteristic } from '../../Characteristic.js'
import { DataStreamConnection, HDSProtocolError, HDSProtocolSpecificErrorReason, HDSStatus, Protocols, Topics } from '../../datastream/index.js'
import { ModernRecordingManagement } from './ModernRecordingManagement.js'

import '../../definitions/index.js'

const open = (streamId: number, type = 'ipcamera.recording') => ({ type, streamId, target: 'controller' })

describe('modernRecordingStreams', () => {
  let options: ModernRecordingOptions
  let management: ModernRecordingManagement
  let cameraActive: boolean

  beforeEach(() => {
    vi.useFakeTimers()
    options = modernCameraOptions().recording
    cameraActive = true
    management = new ModernRecordingManagement(options, () => cameraActive, async () => Buffer.from('image'), { sensorUUID: '1f8b31d0-6f2e-4a0e-9d9a-2b8e5f6c1a44' })
  })

  afterEach(() => {
    management.destroy()
    vi.useRealTimers()
  })

  const activate = async () => management.recordingManagementService.getCharacteristic(Characteristic.Active).handleSetRequest(true)

  it('should require recording and Camera Active without a classic Selected Configuration prerequisite', async () => {
    const session = modernHDSSession(management.dataStreamManagement)
    session.request(Topics.OPEN, open(1))
    expect(session.response).toHaveBeenLastCalledWith(Protocols.DATA_SEND, Topics.OPEN, 2, HDSStatus.PROTOCOL_SPECIFIC_ERROR,
      { status: HDSProtocolSpecificErrorReason.NOT_ALLOWED })
    expect(options.media.delegate.handleRecordingStreamRequest).not.toHaveBeenCalled()
    await activate()
    cameraActive = false
    session.request(Topics.OPEN, open(1), 3)
    expect(session.response).toHaveBeenLastCalledWith(Protocols.DATA_SEND, Topics.OPEN, 3, HDSStatus.PROTOCOL_SPECIFIC_ERROR,
      { status: HDSProtocolSpecificErrorReason.NOT_ALLOWED })
    cameraActive = true
    vi.mocked(options.media.delegate.handleRecordingStreamRequest).mockImplementation(async function* (id) {
      expect(session.response).toHaveBeenLastCalledWith(Protocols.DATA_SEND, Topics.OPEN, 4, HDSStatus.SUCCESS, { status: HDSStatus.SUCCESS })
      expect(id).toBe(1)
      yield {
        data: Buffer.from('init'),
        isLast: true,
      }
    })
    session.request(Topics.OPEN, open(1), 4)
    await settleHDS()
    expect(options.media.delegate.handleRecordingStreamRequest).toHaveBeenCalledWith(1, expect.any(AbortSignal))
  })

  it('should use one accessory analysis slot while snapshots and later OPENs share the same connection protocol', async () => {
    const session = modernHDSSession(management.dataStreamManagement)
    const other = modernHDSSession(management.dataStreamManagement)
    await activate()
    session.request(Topics.OPEN, open(1))
    await settleHDS()
    other.request(Topics.OPEN, open(2), 3)
    expect(other.response).toHaveBeenLastCalledWith(Protocols.DATA_SEND, Topics.OPEN, 3, HDSStatus.PROTOCOL_SPECIFIC_ERROR,
      { status: HDSProtocolSpecificErrorReason.BUSY })
    session.request(Topics.OPEN, {
      ...open(2, 'ipcamera.snapshot'),
      metadata: { imageWidth: 640, imageHeight: 360 },
    }, 4)
    await settleHDS()
    expect(session.response).toHaveBeenLastCalledWith(Protocols.DATA_SEND, Topics.OPEN, 4, HDSStatus.SUCCESS, { status: HDSStatus.SUCCESS })
    expect(session.event.mock.calls.filter(call => call[1] === Topics.DATA).map(call => call[2].streamId)).toEqual([1, 2])
    session.receiveEvent(Topics.ACK, { streamId: 2, endOfStream: true })
    expect(options.media.delegate.acknowledgeStream).not.toHaveBeenCalled()
    session.request(Topics.OPEN, open(1, 'ipcamera.snapshot'), 5)
    expect(session.response).toHaveBeenLastCalledWith(Protocols.DATA_SEND, Topics.OPEN, 5, HDSStatus.PROTOCOL_SPECIFIC_ERROR,
      { status: HDSProtocolSpecificErrorReason.BUSY })
    session.receiveEvent(Topics.ACK, { streamId: 1, endOfStream: true })
    other.request(Topics.OPEN, open(2), 6)
    expect(other.response).toHaveBeenLastCalledWith(Protocols.DATA_SEND, Topics.OPEN, 6, HDSStatus.SUCCESS, { status: HDSStatus.SUCCESS })
  })

  it('should frame initialization and fragment chunks consistently, using separate packet sequence and chunk identifiers', async () => {
    const initialization = Buffer.alloc(0x40000 + 5, 1)
    const fragment = Buffer.alloc(0x40000 + 9, 2)
    vi.mocked(options.media.delegate.handleRecordingStreamRequest).mockImplementation(async function* () {
      yield { data: initialization, isLast: false }
      yield { data: fragment, isLast: true }
    })
    const session = modernHDSSession(management.dataStreamManagement)
    await activate()
    session.request(Topics.OPEN, open(11))
    await settleHDS()
    const data = session.event.mock.calls.filter(call => call[1] === Topics.DATA).map(call => call[2])
    expect(data).toHaveLength(4)
    expect(data.map(message => message.packets[0].metadata.dataType)).toEqual([
      'mediaInitialization',
      'mediaInitialization',
      'mediaFragment',
      'mediaFragment',
    ])
    expect(data.map(message => message.packets[0].metadata.dataSequenceNumber)).toEqual([1, 1, 2, 2])
    expect(data.map(message => message.packets[0].metadata.dataChunkSequenceNumber)).toEqual([1, 2, 1, 2])
    expect(data.map(message => message.packets[0].metadata.dataTotalSize)).toEqual([
      initialization.length,
      undefined,
      fragment.length,
      undefined,
    ])
    expect(data.map(message => message.endOfStream)).toEqual([undefined, false, undefined, true])
    expect(Buffer.concat(data.slice(0, 2).map(message => message.packets[0].data))).toEqual(initialization)
    expect(Buffer.concat(data.slice(2).map(message => message.packets[0].data))).toEqual(fragment)
  })

  it('should end the stream with a last packet that carries no data', async () => {
    vi.mocked(options.media.delegate.handleRecordingStreamRequest).mockImplementation(async function* () {
      yield {
        data: Buffer.from('init'),
        isLast: false,
      }
      yield {
        data: Buffer.from('fragment'),
        isLast: false,
      }
      yield {
        data: Buffer.alloc(0),
        isLast: true,
      }
    })
    const session = modernHDSSession(management.dataStreamManagement)
    await activate()
    session.request(Topics.OPEN, open(12))
    await settleHDS()
    const data = session.event.mock.calls.filter(call => call[1] === Topics.DATA).map(call => call[2])
    expect(data).toHaveLength(3)
    expect(data[2].endOfStream).toBe(true)
    expect(data[2].packets[0].data).toHaveLength(0)
    expect(data[2].packets[0].metadata).toMatchObject({
      dataSequenceNumber: 3,
      dataChunkSequenceNumber: 1,
      isLastDataChunk: true,
      dataTotalSize: 0,
    })
  })

  it('should send nothing for an empty packet that is not the last, and use no sequence number for it', async () => {
    vi.mocked(options.media.delegate.handleRecordingStreamRequest).mockImplementation(async function* () {
      yield {
        data: Buffer.alloc(0),
        isLast: false,
      }
      yield {
        data: Buffer.from('init'),
        isLast: false,
      }
      yield {
        data: Buffer.alloc(0),
        isLast: false,
      }
      yield {
        data: Buffer.from('fragment'),
        isLast: true,
      }
    })
    const session = modernHDSSession(management.dataStreamManagement)
    await activate()
    session.request(Topics.OPEN, open(13))
    await settleHDS()
    const data = session.event.mock.calls.filter(call => call[1] === Topics.DATA).map(call => call[2])
    expect(data.map(message => message.packets[0].metadata.dataType)).toEqual(['mediaInitialization', 'mediaFragment'])
    expect(data.map(message => message.packets[0].metadata.dataSequenceNumber)).toEqual([1, 2])
    expect(data.map(message => message.endOfStream)).toEqual([false, true])
  })

  it('should match the final ACK by connection and stream, invoke acknowledge once and free the slot', async () => {
    const session = modernHDSSession(management.dataStreamManagement)
    const other = modernHDSSession(management.dataStreamManagement)
    await activate()
    session.request(Topics.OPEN, open(1))
    await settleHDS()
    other.receiveEvent(Topics.ACK, { streamId: 1, endOfStream: true })
    session.receiveEvent(Topics.ACK, { streamId: 99, endOfStream: true })
    session.receiveEvent(Topics.ACK, { streamId: 1, endOfStream: false })
    expect(options.media.delegate.acknowledgeStream).not.toHaveBeenCalled()
    session.receiveEvent(Topics.ACK, { streamId: 1, endOfStream: true })
    session.receiveEvent(Topics.ACK, { streamId: 1, endOfStream: true })
    expect(options.media.delegate.acknowledgeStream).toHaveBeenCalledTimes(1)
    expect(options.media.delegate.acknowledgeStream).toHaveBeenCalledWith(1)
    expect(options.media.delegate.closeRecordingStream).not.toHaveBeenCalled()
    session.request(Topics.OPEN, open(2), 3)
    expect(session.response).toHaveBeenLastCalledWith(Protocols.DATA_SEND, Topics.OPEN, 3, HDSStatus.SUCCESS, { status: HDSStatus.SUCCESS })
  })

  it('should give the delegate the hub\'s CLOSE reason, none for a lost connection, and close each stream once', async () => {
    const session = modernHDSSession(management.dataStreamManagement)
    await activate()
    session.request(Topics.OPEN, open(1))
    await settleHDS()
    session.receiveEvent(Topics.CLOSE, { streamId: 1, reason: HDSProtocolSpecificErrorReason.CANCELLED })
    expect(options.media.delegate.closeRecordingStream).toHaveBeenLastCalledWith(1, HDSProtocolSpecificErrorReason.CANCELLED)
    session.request(Topics.OPEN, open(2), 3)
    await settleHDS()
    session.socket.emit('close')
    expect(options.media.delegate.closeRecordingStream).toHaveBeenLastCalledWith(2, undefined)
    expect(options.media.delegate.closeRecordingStream).toHaveBeenCalledTimes(2)
    expect(options.media.delegate.acknowledgeStream).not.toHaveBeenCalled()
  })

  it('should close streams through the Data Stream socket\'s own five-second close when the HAP connection closes', async () => {
    const session = modernHDSSession(management.dataStreamManagement)
    await activate()
    session.request(Topics.OPEN, open(1))
    await settleHDS()
    session.hapConnection.emit('closed')
    expect(session.socket.end).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(4999)
    expect(session.socket.destroy).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(session.socket.destroy).toHaveBeenCalledTimes(1)
    session.socket.emit('close')
    expect(options.media.delegate.closeRecordingStream).toHaveBeenCalledWith(1, undefined)
  })

  it('should leave a packet sent to a closing socket to the connection-loss cleanup, not as a camera failure', async () => {
    const session = modernHDSSession(management.dataStreamManagement)
    const other = modernHDSSession(management.dataStreamManagement)
    session.event.mockImplementation(DataStreamConnection.prototype.sendEvent.bind(session.connection))
    await activate()
    session.request(Topics.OPEN, open(1))
    session.hapConnection.emit('closed')
    await settleHDS()
    expect(session.socket.end).toHaveBeenCalledTimes(1)
    expect(options.media.delegate.closeRecordingStream).not.toHaveBeenCalled()
    other.request(Topics.OPEN, open(2), 3)
    expect(other.response).toHaveBeenLastCalledWith(Protocols.DATA_SEND, Topics.OPEN, 3, HDSStatus.PROTOCOL_SPECIFIC_ERROR,
      { status: HDSProtocolSpecificErrorReason.BUSY })
    session.socket.emit('close')
    expect(options.media.delegate.closeRecordingStream).toHaveBeenCalledTimes(1)
    expect(options.media.delegate.closeRecordingStream).toHaveBeenCalledWith(1, undefined)
    other.request(Topics.OPEN, open(2), 4)
    expect(other.response).toHaveBeenLastCalledWith(Protocols.DATA_SEND, Topics.OPEN, 4, HDSStatus.SUCCESS, { status: HDSStatus.SUCCESS })
  })

  it('should refuse new analysis while recording is inactive without closing admitted analysis, and close it when the camera is inactive', async () => {
    const session = modernHDSSession(management.dataStreamManagement)
    await activate()
    session.request(Topics.OPEN, open(1))
    await settleHDS()
    await management.recordingManagementService.getCharacteristic(Characteristic.Active).handleSetRequest(false)
    expect(options.media.delegate.closeRecordingStream).not.toHaveBeenCalled()
    session.request(Topics.OPEN, open(2), 3)
    expect(session.response).toHaveBeenLastCalledWith(Protocols.DATA_SEND, Topics.OPEN, 3, HDSStatus.PROTOCOL_SPECIFIC_ERROR,
      { status: HDSProtocolSpecificErrorReason.NOT_ALLOWED })
    cameraActive = false
    management.handleCameraActiveChange()
    expect(session.event).toHaveBeenLastCalledWith(Protocols.DATA_SEND, Topics.CLOSE,
      { streamId: 1, reason: HDSProtocolSpecificErrorReason.NOT_ALLOWED })
    expect(options.media.delegate.closeRecordingStream).toHaveBeenCalledWith(1, HDSProtocolSpecificErrorReason.NOT_ALLOWED)
    expect(options.media.delegate.openClip).not.toHaveBeenCalled()
  })

  it('should abort a waiting camera stream, free its slot at once, and log without waiting for the generator', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    let resolvePacket!: () => void
    let signal: AbortSignal | undefined
    let returned = false
    vi.mocked(options.media.delegate.handleRecordingStreamRequest).mockImplementationOnce(async function* (_id, abort) {
      signal = abort
      try {
        await new Promise<void>((resolve) => {
          resolvePacket = resolve
        })
        yield {
          data: Buffer.from('late-fragment'),
          isLast: true,
        }
      } finally {
        returned = true
      }
    })
    const session = modernHDSSession(management.dataStreamManagement)
    await activate()
    session.request(Topics.OPEN, open(1))
    await settleHDS()
    vi.advanceTimersByTime(60000)
    expect(options.media.delegate.closeRecordingStream).not.toHaveBeenCalled()
    session.receiveEvent(Topics.CLOSE, { streamId: 1, reason: HDSProtocolSpecificErrorReason.CANCELLED })
    expect(signal?.aborted).toBe(true)
    expect(returned).toBe(false)
    session.request(Topics.OPEN, open(2), 3)
    expect(session.response).toHaveBeenLastCalledWith(Protocols.DATA_SEND, Topics.OPEN, 3, HDSStatus.SUCCESS, { status: HDSStatus.SUCCESS })
    vi.advanceTimersByTime(9999)
    expect(log).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(log).toHaveBeenCalledTimes(1)
    resolvePacket()
    await settleHDS()
    expect(returned).toBe(true)
    expect(session.event.mock.calls.filter(call => call[1] === Topics.DATA && call[2].streamId === 1)).toHaveLength(0)
    log.mockRestore()
  })

  it('should allow twelve seconds after generator completion for remote closure and release on timeout', async () => {
    const session = modernHDSSession(management.dataStreamManagement)
    await activate()
    session.request(Topics.OPEN, open(1))
    await settleHDS()
    vi.advanceTimersByTime(11999)
    expect(options.media.delegate.closeRecordingStream).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(session.event).toHaveBeenLastCalledWith(Protocols.DATA_SEND, Topics.CLOSE,
      { streamId: 1, reason: HDSProtocolSpecificErrorReason.CANCELLED })
    expect(options.media.delegate.closeRecordingStream).toHaveBeenCalledWith(1, HDSProtocolSpecificErrorReason.CANCELLED)
    session.request(Topics.OPEN, open(2), 3)
    expect(session.response).toHaveBeenLastCalledWith(Protocols.DATA_SEND, Topics.OPEN, 3, HDSStatus.SUCCESS, { status: HDSStatus.SUCCESS })
  })

  it.each([
    [
      new HDSProtocolError(HDSProtocolSpecificErrorReason.INVALID_CONFIGURATION),
      HDSProtocolSpecificErrorReason.INVALID_CONFIGURATION,
    ],
    [
      new Error('provider failed'),
      HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE,
    ],
  ])('should map producer failure to transfer close without inventing publication events: %p', async (error, reason) => {
    vi.mocked(options.media.delegate.handleRecordingStreamRequest).mockImplementationOnce(() => {
      throw error
    })
    const session = modernHDSSession(management.dataStreamManagement)
    await activate()
    session.request(Topics.OPEN, open(1))
    await settleHDS()
    expect(session.event).toHaveBeenLastCalledWith(Protocols.DATA_SEND, Topics.CLOSE, { streamId: 1, reason })
    expect(options.media.delegate.closeRecordingStream).toHaveBeenCalledWith(1, reason)
    expect(management.serialize().nextEventSequence).toBe('1')
    session.request(Topics.OPEN, open(2), 3)
    expect(session.response).toHaveBeenLastCalledWith(Protocols.DATA_SEND, Topics.OPEN, 3, HDSStatus.SUCCESS, { status: HDSStatus.SUCCESS })
  })

  it('should close open analysis and snapshot transfers on reset and send nothing the camera produces later', async () => {
    let completeImage!: (value: Buffer) => void
    management.destroy()
    management = new ModernRecordingManagement(options, () => cameraActive,
      () => new Promise((resolve) => {
        completeImage = resolve
      }), { sensorUUID: '1f8b31d0-6f2e-4a0e-9d9a-2b8e5f6c1a44' })
    const session = modernHDSSession(management.dataStreamManagement)
    await activate()
    session.request(Topics.OPEN, open(1))
    session.request(Topics.OPEN, {
      ...open(2, 'ipcamera.snapshot'),
      metadata: { imageWidth: 640, imageHeight: 360 },
    }, 3)
    await settleHDS()
    management.handleFactoryReset()
    completeImage(Buffer.from('late-image'))
    await settleHDS()
    expect(session.event.mock.calls.filter(call => call[1] === Topics.CLOSE).map(call => call[2])).toEqual([
      { streamId: 1, reason: HDSProtocolSpecificErrorReason.CANCELLED },
      { streamId: 2, reason: HDSProtocolSpecificErrorReason.CANCELLED },
    ])
    expect(session.event.mock.calls.filter(call => call[1] === Topics.DATA && call[2].streamId === 2)).toHaveLength(0)
    expect(options.media.delegate.closeRecordingStream).toHaveBeenCalledTimes(1)
    expect(options.media.delegate.openClip).not.toHaveBeenCalled()
  })
})
