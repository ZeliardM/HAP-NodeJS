import type { Buffer } from 'node:buffer'

import type { ModernFragmentReference, ModernRecordingPacket } from './ModernCameraOptions.js'

import { NTP_SECOND, ntpMilliseconds, ntpToDate, ticksToNTP } from '../../util/ntp.js'
import { ModernRecordingTrackSplitter, producerTimeOf } from './ModernRecordingTracks.js'

/**
 * How far a commanded time may sit from a fragment boundary and still name it, which is one frame at 25 fps.
 */
export const DATE_TOLERANCE = (NTP_SECOND * 40n) / 1000n

/**
 * How many detached ledgers are kept for a late command. Several recordings' worth are kept, without growing for the accessory's lifetime.
 */
const DETACHED_LIMIT = 16

/**
 * One fragment an analysis stream was sent, dated on the hub's chain.
 */
export interface ModernLedgerEntry {
  /**
   * The delegate's recording key.
   */
  readonly recording: number
  /**
   * The fragment's position in that recording.
   */
  readonly index: number
  /**
   * When the fragment starts on the hub's chain, as an NTP timestamp.
   */
  readonly start: bigint
  /**
   * When it ends, likewise.
   */
  readonly end: bigint
}

/**
 * What one analysis stream was sent, dated as the hub dates it. The first
 * media fragment takes its `prft` time, and each later one the media durations
 * before it. `broken` once a fragment cannot be dated, after which nothing more
 * is added.
 */
export interface ModernStreamLedger {
  /**
   * The analysis stream it dates.
   */
  readonly streamId: number
  /**
   * Each fragment sent, in order.
   */
  readonly entries: ModernLedgerEntry[]
  /**
   * Whether the stream is still open.
   */
  attached: boolean
  /**
   * Set once a fragment could not be dated.
   */
  broken: boolean
  /**
   * The latest time on the hub's clock that the hub marked Should Record on this stream.
   */
  confirmedThrough?: bigint
  /**
   * Reads each fragment's video timing. Absent before the initialization or when it cannot be split.
   */
  splitter?: ModernRecordingTrackSplitter
  /**
   * Whether the initialization segment was seen.
   */
  initialized: boolean
}

/**
 * The fragments of one stream a commanded span falls on.
 */
export interface ModernLedgerSelection {
  readonly ledger: ModernStreamLedger
  readonly first: ModernLedgerEntry
  readonly last?: ModernLedgerEntry
}

/**
 * The hub dates what it analyzed, not the wall clock. The first media fragment
 * an analysis stream sends is dated by its `prft` time, and each later one by the
 * media durations before it. Buffer Activity and timed Buffer Upload commands
 * name times on that chain, so each stream keeps a ledger dated the same way.
 *
 * @private
 */
export class ModernRecordingLedgers {
  private readonly ledgers: ModernStreamLedger[] = []
  private waiters: (() => void)[] = []

  constructor(private readonly log: (message: string) => void) {}

  /**
   * Starts the ledger of a newly opened analysis stream.
   */
  open(streamId: number): ModernStreamLedger {
    const ledger: ModernStreamLedger = {
      attached: true,
      broken: false,
      entries: [],
      initialized: false,
      streamId,
    }
    this.ledgers.push(ledger)
    this.trim()
    return ledger
  }

  /**
   * Dates a packet before it is sent, so a command about a fragment never arrives before its entry.
   */
  enter(ledger: ModernStreamLedger, packet: ModernRecordingPacket): void {
    if (ledger.broken) {
      return
    }
    if (!ledger.initialized) {
      ledger.initialized = true
      try {
        ledger.splitter = new ModernRecordingTrackSplitter(packet.data)
      } catch (error) {
        this.break(ledger, `its initialization cannot be split (${(error as Error).message})`)
      }
      return
    }
    const reference = packet.fragment
    if (reference === undefined) {
      // the end-of-stream marker, or media sent without a reference, has nothing to date
      return
    }
    const timing = this.timingOf(ledger, packet.data)
    const previous = ledger.entries.at(-1)
    const start = previous?.end ?? timing?.producerTime
    if (timing === undefined || start === undefined
      || (previous !== undefined && (previous.recording !== reference.recording || previous.index + 1 !== reference.index))) {
      this.break(ledger, `fragment ${String(reference.index)} cannot be dated`)
      return
    }
    ledger.entries.push({
      end: start + ticksToNTP(timing.durationTicks, timing.timescale),
      index: reference.index,
      recording: reference.recording,
      start,
    })
  }

  /**
   * Marks a stream's ledger closed. It is kept a while for a late command.
   */
  detach(ledger: ModernStreamLedger): void {
    ledger.attached = false
    this.trim()
    this.wake()
  }

  /**
   * A Should Record span confirms the fragments it covers to any upload waiting on them.
   */
  confirm(start: bigint, durationMs: bigint): ModernStreamLedger | undefined {
    const end = start + (durationMs * NTP_SECOND) / 1000n
    const ledger = this.ledgerAt(start)
    if (ledger !== undefined && (ledger.confirmedThrough === undefined || end > ledger.confirmedThrough)) {
      ledger.confirmedThrough = end
      this.wake()
    }
    return ledger
  }

  /**
   * The fragments a timed command names. These are the stream whose ledger holds
   * `start` (an attached one first, then the newest), the fragment containing it, and for
   * a Start-and-Stop the one ending at `stop`. A clip starts on a fragment
   * boundary, at or before the requested time.
   */
  select(start: bigint, stop: bigint | undefined): ModernLedgerSelection | undefined {
    const ledger = this.ledgerAt(start)
    if (ledger === undefined) {
      return undefined
    }
    const first = entryAt(ledger, start, 'start')
    if (first === undefined) {
      return undefined
    }
    if (stop === undefined) {
      return { first, ledger }
    }
    const last = entryAt(ledger, stop, 'end') ?? first
    return {
      first,
      last: last.index < first.index
        ? first
        : last,
      ledger,
    }
  }

  /**
   * Whether fragment `index` of a timed clip on `ledger` is confirmed by a Should Record span.
   */
  confirmed(ledger: ModernStreamLedger, index: number): boolean {
    const entry = ledger.entries.find(candidate => candidate.index === index)
    return entry !== undefined && ledger.confirmedThrough !== undefined && entry.end <= ledger.confirmedThrough + DATE_TOLERANCE
  }

  /**
   * Settles on the next ledger change, which is an entry, a confirmation or a detach.
   */
  changed(): Promise<void> {
    return new Promise((resolve) => {
      this.waiters.push(resolve)
    })
  }

  /**
   * Every ledger, as at a factory reset or teardown.
   */
  clear(): void {
    this.ledgers.length = 0
    this.wake()
  }

  private ledgerAt(time: bigint): ModernStreamLedger | undefined {
    let best: ModernStreamLedger | undefined
    for (const ledger of this.ledgers) {
      const first = ledger.entries[0]
      const last = ledger.entries.at(-1)
      if (first === undefined || last === undefined || time + DATE_TOLERANCE < first.start || time - DATE_TOLERANCE > last.end) {
        continue
      }
      if (best === undefined || (ledger.attached && !best.attached)
        || (ledger.attached === best.attached && first.start >= best.entries[0].start)) {
        best = ledger
      }
    }
    return best
  }

  private timingOf(ledger: ModernStreamLedger, fragment: Buffer): { durationTicks: bigint, timescale: number, producerTime?: bigint } | undefined {
    try {
      const video = ledger.splitter?.splitFragment(fragment).find(part => part.name === 'video')
      if (video === undefined) {
        return undefined
      }
      const producerTime = producerTimeOf(fragment)
      return {
        durationTicks: video.durationTicks,
        timescale: video.timescale,
        ...(producerTime === undefined
          ? {}
          : { producerTime }),
      }
    } catch {
      return undefined
    }
  }

  private break(ledger: ModernStreamLedger, why: string): void {
    ledger.broken = true
    this.log(`Analysis stream ${String(ledger.streamId)}: ${why}; timed commands on it after this are refused`)
  }

  private trim(): void {
    const detached = this.ledgers.filter(ledger => !ledger.attached)
    for (const ledger of detached.slice(0, Math.max(0, detached.length - DETACHED_LIMIT))) {
      this.ledgers.splice(this.ledgers.indexOf(ledger), 1)
    }
  }

  private wake(): void {
    for (const wake of this.waiters.splice(0)) {
      wake()
    }
  }
}

/**
 * The ledger entry a time falls in. A `start` within the tolerance of a
 * boundary belongs to the fragment after it, and an `end` to the fragment before
 * it. An `end` past the last fragment sent is the last fragment.
 *
 * @private
 */
export function entryAt(ledger: ModernStreamLedger, time: bigint, edge: 'end' | 'start'): ModernLedgerEntry | undefined {
  const at = edge === 'start'
    ? time + DATE_TOLERANCE
    : time - DATE_TOLERANCE
  for (const entry of ledger.entries) {
    if (edge === 'start'
      ? entry.start <= at && at < entry.end
      : entry.start < at && at <= entry.end) {
      return entry
    }
  }
  const last = ledger.entries.at(-1)
  return edge === 'end' && last !== undefined && at > last.end
    ? last
    : undefined
}

/**
 * A commanded time as a date, or raw when it is not one.
 *
 * @private
 */
export function describeTime(ntp: bigint): string {
  return ntpToDate(ntp)?.toISOString() ?? `raw ${String(ntp)}`
}

/**
 * How far a selected boundary sits from the commanded time, signed, in ms.
 *
 * @private
 */
export function deviation(selected: bigint, requested: bigint): string {
  const ms = ntpMilliseconds(selected - requested)
  return `${ms >= 0
    ? '+'
    : ''}${ms.toFixed(1)} ms`
}

/**
 * The fragments of a stream a span overlaps.
 *
 * @private
 */
export function describeSpan(ledger: ModernStreamLedger, start: bigint, end: bigint): string {
  const covered = ledger.entries.filter(entry => entry.start < end && start < entry.end)
  if (covered.length === 0) {
    return `between fragments on stream ${String(ledger.streamId)}`
  }
  const first = covered[0].index
  const last = covered.at(-1)!.index
  return `stream ${String(ledger.streamId)} fragment${first === last
    ? ` ${String(first)}`
    : `s ${String(first)}-${String(last)}`}`
}

/**
 * A stream's ledger in one line, with its anchor, what it was sent and how far it reaches.
 *
 * @private
 */
export function describeLedger(ledger: ModernStreamLedger): string {
  const first = ledger.entries[0]
  const last = ledger.entries.at(-1)
  if (first === undefined || last === undefined) {
    return 'no fragment dated'
  }
  return `dated fragments ${String(first.index)}-${String(last.index)} from ${describeTime(first.start)} to ${describeTime(last.end)}`
    + `${ledger.broken ? ', then undatable' : ''}`
}

/**
 * The fragment a reference names, for a log line.
 *
 * @private
 */
export function describeReference(reference: ModernFragmentReference): string {
  return `recording ${String(reference.recording)} fragment ${String(reference.index)}`
}
