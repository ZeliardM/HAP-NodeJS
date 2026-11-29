import type {
  ModernClipRequest,
  ModernClipSegment,
  ModernRecordingClip,
  ModernRecordingMediaDelegate,
  ModernRecordingPacket,
} from '../lib/camera/modern/ModernCameraOptions.js'
import type { ModernRecordingCredentials, ModernRecordingSendOutcome, ModernRecordingTransport } from '../lib/camera/modern/ModernRecordingTransport.js'

import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { format } from 'node:util'

import createDebug from 'debug'
import { vi } from 'vitest'

/**
 * HAP's modern-recording debug output as lines, while a test runs. Restores the
 * namespaces enabled before it.
 */
export function captureRecordingDebug(): { lines: string[], restore: () => void } {
  const lines: string[] = []
  const enabled = createDebug.disable()
  const original = (createDebug as unknown as { log: unknown }).log
  ;(createDebug as unknown as { log: (...args: unknown[]) => void }).log = (...args: unknown[]) => {
    lines.push(format(...args))
  }
  createDebug.enable('HAP-NodeJS:ModernCamera:Recording')
  return {
    lines,
    restore: () => {
      ;(createDebug as unknown as { log: unknown }).log = original
      createDebug.disable()
      if (enabled) {
        createDebug.enable(enabled)
      }
    },
  }
}

/**
 * The timers started with `setTimeout` while a test runs, by delay, so a test can
 * check whether they are unref'd. Restores `setTimeout`.
 */
export function captureTimers(): { started: (ms: number) => ReturnType<typeof setTimeout>[], restore: () => void } {
  const timers: { ms: number, timer: ReturnType<typeof setTimeout> }[] = []
  const original = globalThis.setTimeout
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, ms?: number, ...args: unknown[]) => {
    const timer = original(callback, ms, ...args as [])
    timers.push({ ms: ms ?? 0, timer })
    return timer
  }) as typeof setTimeout)
  return {
    started: ms => timers.filter(entry => entry.ms === ms).map(entry => entry.timer),
    restore: () => spy.mockRestore(),
  }
}

/**
 * `openssl`, when this host has it: certificates are issued with it, as a home hub would.
 */
export const openssl: string | undefined = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' })
    return 'openssl'
  } catch {
    return undefined
  }
})()

/**
 * Issues a client certificate for a CSR from a fresh home CA, both DER.
 */
export function issueCertificate(csr: Buffer, days = 30): { ca: Buffer, clientCertificate: Buffer } {
  const directory = mkdtempSync(path.join(tmpdir(), 'modern-recording-ca-'))
  try {
    const run = (...args: string[]): void => {
      execFileSync(openssl as string, args, { cwd: directory, stdio: 'pipe' })
    }
    run('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '30', '-keyout', 'home.key', '-out', 'home.pem', '-subj', '/CN=Home')
    writeFileSync(path.join(directory, 'camera.csr'), csr)
    run('x509', '-req', '-inform', 'DER', '-in', 'camera.csr', '-CA', 'home.pem', '-CAkey', 'home.key', '-CAcreateserial', '-days', String(days),
      '-outform', 'DER', '-out', 'camera.der')
    run('x509', '-in', 'home.pem', '-outform', 'DER', '-out', 'home.der')
    return {
      ca: readFileSync(path.join(directory, 'home.der')),
      clientCertificate: readFileSync(path.join(directory, 'camera.der')),
    }
  } finally {
    rmSync(directory, { force: true, recursive: true })
  }
}

function box(type: string, ...body: Buffer[]): Buffer {
  const content = Buffer.concat(body)
  const header = Buffer.alloc(8)
  header.writeUInt32BE(8 + content.length, 0)
  header.write(type, 4, 'latin1')
  return Buffer.concat([header, content])
}
function u32(...values: number[]): Buffer {
  const data = Buffer.alloc(values.length * 4)
  values.forEach((value, index) => data.writeUInt32BE(value >>> 0, index * 4))
  return data
}
function u64(value: bigint): Buffer {
  const data = Buffer.alloc(8)
  data.writeBigUInt64BE(value)
  return data
}
function full(type: string, fields: Buffer, flags = 0): Buffer {
  const prefix = Buffer.alloc(4)
  prefix.writeUIntBE(flags, 1, 3)
  return box(type, prefix, fields)
}

/**
 * A one-track H.264 initialization at 90 kHz; independently specified, no decoder needed.
 */
export function initSegment(): Buffer {
  const visual = Buffer.alloc(78)
  visual.writeUInt16BE(320, 24)
  visual.writeUInt16BE(180, 26)
  const hdlr = Buffer.alloc(20)
  hdlr.write('vide', 4, 'latin1')
  return Buffer.concat([
    box('ftyp', Buffer.from('isom0000isom')),
    box('moov', full('mvhd', Buffer.alloc(96)), box('trak', full('tkhd', Buffer.concat([
      u32(0, 0, 1),
      Buffer.alloc(64),
    ]), 3), box('mdia', full('mdhd', u32(0, 0, 90_000, 0, 0)), full('hdlr', hdlr), box('minf', box('stbl', full('stsd', Buffer.concat([
      u32(1),
      box('avc1', visual, box('avcC', Buffer.from([1, 0x64, 0, 0x1F, 0xFF, 0xE0, 0]))),
    ])), full('stts', u32(0)), full('stsc', u32(0)), full('stsz', u32(0, 0)), full('stco', u32(0)))))), box('mvex', full('trex', u32(1, 1, 3000, 1, 0)))),
  ])
}

/**
 * One fragment of a single sync sample lasting `ms`, at decode time `startTicks`, led by a `prft` naming `prft` when
 * given.
 */
export function datedFragment(seed: number, startTicks: number, ms: number, prft?: bigint): Buffer {
  const build = (offset: number): Buffer => box('moof', full('mfhd', u32(seed)), box('traf', full('tfhd', u32(1), 0x020000), full('tfdt', u32(startTicks)),
    full('trun', u32(1, offset, ms * 90, 8), 0x301)))
  const moof = build(0)
  const anchor = prft === undefined
    ? []
    : [
        full('prft', Buffer.concat([
          u32(1),
          u64(prft),
          u32(startTicks),
        ])),
      ]
  return Buffer.concat([
    ...anchor,
    build(moof.length + 8),
    box('mdat', Buffer.alloc(8, seed)),
  ])
}

/**
 * Fragments of the given lengths, each with its own `prft` as an encoder writes
 * it: the first is `anchor`, and every later one disagrees with the
 * chain, so only a ledger that dates by the first and the durations matches.
 */
export function datedStream(lengths: readonly number[], anchor: bigint, firstTicks = 0): Buffer[] {
  let start = firstTicks / 90
  return lengths.map((ms, index) => {
    const fragment = datedFragment(index + 1, start * 90, ms, anchor + BigInt(index) * (3n << 31n))
    start += ms
    return fragment
  })
}

/**
 * `ms` after `base` on an NTP chain.
 */
export function after(base: bigint, ms: number): bigint {
  return base + (BigInt(ms) << 32n) / 1000n
}

/**
 * An NTP time in late 2026, as hub dates read.
 */
export const EPOCH = (3_997_000_000n << 32n)

interface ScriptedRecording {
  readonly id: number
  readonly init: Buffer
  readonly fragments: Buffer[]
  ended?: string
  readonly waiters: (() => void)[]
  readonly endedPromise: Promise<void>
  readonly resolveEnded: () => void
}

/**
 * A camera that records what a test gives it. It sends its current recording to
 * an analysis stream, from the initialization and `replay` fragments back, and
 * opens clips from any recording it still holds.
 */
export class ScriptedCamera implements ModernRecordingMediaDelegate {
  readonly recordings: ScriptedRecording[] = []
  readonly opened: ModernClipRequest[] = []
  readonly released: number[] = []
  readonly stopped: string[] = []
  readonly closed: { streamId: number, reason: number | undefined }[] = []
  readonly activities: unknown[] = []
  active: boolean[] = []
  audio: boolean[] = []
  refusal: string | undefined
  stopFailure: string | undefined
  replay = 2

  updateRecordingActive(active: boolean): void {
    this.active.push(active)
  }

  updateRecordingAudioActive(active: boolean): void {
    this.audio.push(active)
  }

  handleBufferActivity(request: unknown): void {
    this.activities.push(request)
  }

  /**
   * Starts a recording; `fragments` are recorded at once.
   */
  start(fragments: readonly Buffer[] = []): number {
    let resolveEnded!: () => void
    const endedPromise = new Promise<void>((resolve) => {
      resolveEnded = resolve
    })
    const recording: ScriptedRecording = {
      endedPromise,
      fragments: [],
      id: this.recordings.length + 1,
      init: initSegment(),
      resolveEnded,
      waiters: [],
    }
    this.recordings.push(recording)
    this.record(recording.id, ...fragments)
    return recording.id
  }

  record(id: number, ...fragments: Buffer[]): void {
    const recording = this.recordingOf(id)
    recording.fragments.push(...fragments)
    this.wake(recording)
  }

  end(id: number, reason = 'the test ended it'): void {
    const recording = this.recordingOf(id)
    recording.ended ??= reason
    recording.resolveEnded()
    this.wake(recording)
  }

  async* handleRecordingStreamRequest(_streamId: number, signal?: AbortSignal): AsyncGenerator<ModernRecordingPacket> {
    const recording = this.recordings.at(-1)
    if (recording === undefined || recording.ended !== undefined) {
      throw new Error('nothing is recording')
    }
    yield { data: recording.init, isLast: false }
    let index = Math.max(0, recording.fragments.length - this.replay)
    for (;;) {
      if (signal?.aborted === true) {
        return
      }
      const fragment = recording.fragments[index]
      if (fragment !== undefined) {
        yield {
          data: fragment,
          fragment: { index, recording: recording.id },
          isLast: false,
        }
        index += 1
        continue
      }
      if (recording.ended !== undefined) {
        yield {
          data: box('free', Buffer.from('end')),
          isLast: true,
        }
        return
      }
      await this.changed(recording, signal)
    }
  }

  closeRecordingStream(streamId: number, reason: number | undefined): void {
    this.closed.push({ reason, streamId })
  }

  async openClip(request: ModernClipRequest): Promise<ModernRecordingClip> {
    this.opened.push(request)
    if (this.refusal !== undefined) {
      throw new Error(this.refusal)
    }
    const recording = request.from === undefined
      ? (this.recordings.at(-1)?.ended === undefined
          ? this.recordings.at(-1)
          : undefined) ?? this.recordingOf(this.start())
      : this.recordingOf(request.from.recording)
    const first = request.from?.index ?? 0
    const changed = (signal: AbortSignal): Promise<void> => this.changed(recording, signal)
    return {
      recordingEnded: recording.endedPromise,
      release: () => {
        this.released.push(recording.id)
      },
      async* segments(signal: AbortSignal): AsyncGenerator<ModernClipSegment> {
        yield { data: recording.init, kind: 'initialization', recordedAt: 0 }
        let index = first
        for (;;) {
          if (signal.aborted) {
            return
          }
          const fragment = recording.fragments[index]
          if (fragment !== undefined) {
            yield {
              data: fragment,
              index,
              kind: 'fragment',
              recordedAt: 0,
            }
            index += 1
            continue
          }
          if (recording.ended !== undefined) {
            return
          }
          await changed(signal)
        }
      },
      stopRecording: (reason: string) => {
        if (this.stopFailure !== undefined) {
          throw new Error(this.stopFailure)
        }
        this.stopped.push(reason)
        this.end(recording.id, reason)
      },
    }
  }

  private recordingOf(id: number): ScriptedRecording {
    const recording = this.recordings.find(candidate => candidate.id === id)
    if (recording === undefined) {
      throw new Error(`no recording ${String(id)}`)
    }
    return recording
  }

  private changed(recording: ScriptedRecording, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      recording.waiters.push(resolve)
      signal?.addEventListener('abort', () => resolve(), { once: true })
    })
  }

  private wake(recording: ScriptedRecording): void {
    for (const wake of recording.waiters.splice(0)) {
      wake()
    }
  }
}

/**
 * A publishing point that records what it is sent and answers as `decide` says.
 */
export function standInEndpoint(decide: (path: string) => ModernRecordingSendOutcome | Promise<ModernRecordingSendOutcome> = () => ({ status: 201 })): {
  bodies: Map<string, Buffer>
  headers: Map<string, Readonly<Record<string, string>>>
  open: (url: URL, credentials: ModernRecordingCredentials) => ModernRecordingTransport
  opened: { credentials: ModernRecordingCredentials, url: URL }[]
  paths: string[]
} {
  const paths: string[] = []
  const bodies = new Map<string, Buffer>()
  const headers = new Map<string, Readonly<Record<string, string>>>()
  const opened: { credentials: ModernRecordingCredentials, url: URL }[] = []
  return {
    bodies,
    headers,
    open: (url, credentials) => {
      opened.push({ credentials, url })
      return {
        close: () => undefined,
        send: async (sent, body, _type, sentHeaders = {}) => {
          paths.push(sent)
          bodies.set(sent, body)
          headers.set(sent, sentHeaders)
          return decide(sent)
        },
      }
    },
    opened,
    paths,
  }
}
