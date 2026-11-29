import { Buffer } from 'node:buffer'

import { codecsOf, resolutionOf } from './ModernRecordingCodecs.js'

const MAX_BYTES = 64 * 1024 * 1024
const MAX_BOXES = 4096
const MAX_SAMPLES = 65536
const DEFAULT_BASE_IS_MOOF = 0x020000
const NTP_FRACTION = 1n << 32n
const UINT64_MAX = (1n << 64n) - 1n

/**
 * The two tracks a recording is published as.
 */
export type ModernRecordingTrackName = 'audio' | 'video'

/**
 * One track of a recording, as its own initialization segment describes it.
 */
export interface ModernRecordingTrack {
  /**
   * The audio channels.
   */
  readonly channels?: number
  /**
   * Its RFC 6381 codec, when understood.
   */
  readonly codecs?: string
  /**
   * The sample flags its track extends declare.
   */
  readonly defaultSampleFlags: number
  /**
   * Its own initialization segment.
   */
  readonly init: Buffer
  readonly name: ModernRecordingTrackName
  /**
   * The video's size, when stated.
   */
  readonly resolution?: { height: number, width: number }
  /**
   * Its media timescale.
   */
  readonly timescale: number
  /**
   * Its track ID in the source recording.
   */
  readonly trackId: number
}

/**
 * A `prft` box, which gives the wall-clock time of a media time on a reference track.
 */
export interface ModernRecordingProducerReference {
  readonly mediaTime: bigint
  readonly ntpTimestamp: bigint
  readonly referenceTrackId: number
}

/**
 * One track's share of a source fragment, as a fragment of its own.
 */
export interface ModernRecordingTrackFragment {
  /**
   * The fragment's bytes.
   */
  readonly data: Buffer
  /**
   * Its first sample's decode time.
   */
  readonly decodeTime: bigint
  /**
   * How long it plays, in its timescale.
   */
  readonly durationTicks: bigint
  readonly name: ModernRecordingTrackName
  /**
   * Source producer anchors translated to this track's decode start.
   */
  readonly producerReferences: readonly ModernRecordingProducerReference[]
  readonly sampleBytes: number
  readonly sampleCount: number
  /**
   * Whether it opens with a sync sample, so playback can start there.
   */
  readonly startsWithSyncSample: boolean
  /**
   * How long it plays, in seconds.
   */
  readonly seconds: number
  readonly timescale: number
  readonly trackId: number
}

/**
 * Thrown for a recording the splitter cannot divide into tracks.
 */
export class ModernRecordingTrackError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ModernRecordingTrackError'
  }
}

interface Box {
  readonly body: number
  readonly end: number
  readonly start: number
  readonly type: string
}

interface Defaults {
  readonly duration: number
  readonly flags: number
  readonly size: number
}

interface TrackState {
  readonly defaults: Defaults
  readonly public: ModernRecordingTrack
}

interface Run {
  readonly box: Box
  readonly bytes: Buffer
  readonly count: number
  readonly duration: bigint
  readonly firstSampleFlags?: number
  readonly offset: number
}

interface FragmentTrack {
  readonly children: readonly Box[]
  readonly decodeTime: bigint
  readonly runs: readonly Run[]
  readonly state: TrackState
}

/**
 * Extracts standalone resources from the empty-moov, default-base-moof output
 * of the recording muxer. Samples, decoder configuration, track identifiers,
 * decode/composition times remain unchanged. Producer anchors are translated
 * across track timescales while retaining their source wall-clock mapping.
 * Only container lengths, run offsets and the packed mdat layout are rewritten.
 *
 * Absolute file offsets, indexes, track dependencies and sample-encryption
 * auxiliary tables require more than relocation and are refused.
 */
export class ModernRecordingTrackSplitter {
  /**
   * The source recording's tracks, in order.
   */
  readonly tracks: readonly ModernRecordingTrack[]
  private readonly states = new Map<number, TrackState>()

  constructor(init: Buffer) {
    const top = boxes(init)
    allow(top, ['ftyp', 'moov', 'free'])
    const moov = one(top, 'moov')
    const ftyp = one(top, 'ftyp')
    const compatible = compatibleBrands(init, ftyp)
    const children = boxes(init, moov.body, moov.end)
    allow(children, ['mvhd', 'trak', 'mvex', 'udta'])
    one(children, 'mvhd')
    const mvex = one(children, 'mvex')
    const extensions = boxes(init, mvex.body, mvex.end)
    allow(extensions, ['trex', 'mehd'])
    const defaults = new Map<number, Defaults>()
    for (const trex of extensions.filter(box => box.type === 'trex')) {
      full(init, trex, [0], 0)
      exact(trex, 24)
      const id = init.readUInt32BE(trex.body + 4)
      if (defaults.has(id) || init.readUInt32BE(trex.body + 8) !== 1) {
        fail('Unsupported or duplicate fragment defaults')
      }
      defaults.set(id, {
        duration: init.readUInt32BE(trex.body + 12),
        flags: init.readUInt32BE(trex.body + 20),
        size: init.readUInt32BE(trex.body + 16),
      })
    }
    const tracks: ModernRecordingTrack[] = []
    for (const trak of children.filter(box => box.type === 'trak')) {
      const described = describeTrack(init, trak)
      if (this.states.has(described.trackId) || tracks.some(track => track.name === described.name)) {
        fail('Duplicate track identifier or media type')
      }
      const fallback = defaults.get(described.trackId)
      if (fallback === undefined) {
        fail('Missing fragment defaults')
      }
      const extensionBytes = extensions.filter(box => box.type !== 'trex' || init.readUInt32BE(box.body + 4) === described.trackId)
        .map(box => raw(init, box))
      const movie = makeBox('moov', Buffer.concat(children.flatMap((box) => {
        if (box.type === 'trak') {
          return box === trak
            ? [
                raw(init, box),
              ]
            : []
        }
        return [
          box === mvex
            ? makeBox('mvex', Buffer.concat(extensionBytes))
            : raw(init, box),
        ]
      })))
      const standalone = Buffer.concat(top.map(box => box === moov
        ? movie
        : box === ftyp
          ? compatible
          : raw(init, box)))
      const track: ModernRecordingTrack = {
        ...described,
        codecs: codecsOf(standalone),
        defaultSampleFlags: fallback.flags,
        init: standalone,
        resolution: resolutionOf(standalone),
      }
      if (track.codecs === undefined || (track.name === 'video' && track.resolution === undefined)) {
        fail('Missing usable decoder configuration')
      }
      tracks.push(track)
      this.states.set(track.trackId, { defaults: fallback, public: track })
    }
    if (tracks.length === 0 || tracks.length > 2 || !tracks.some(track => track.name === 'video') || defaults.size !== tracks.length) {
      fail('Expected one video track and optional audio')
    }
    this.tracks = tracks
  }

  /**
   * Splits one media object into its tracks.
   *
   * `anchorNtp`, when given, replaces the source `prft` as every track's
   * producer reference. It dates the object's first video decode time, and each
   * track's reference is translated from it. Without it the source anchor is
   * translated.
   */
  splitFragment(fragment: Buffer, anchorNtp?: bigint): readonly ModernRecordingTrackFragment[] {
    const top = boxes(fragment)
    allow(top, ['styp', 'prft', 'moof', 'mdat'])
    const anchor = anchorNtp === undefined
      ? undefined
      : this.videoAnchor(fragment, top, anchorNtp)
    const grouped = new Map<number, ModernRecordingTrackFragment[]>()
    let at = 0
    let samples = 0
    while (at < top.length) {
      const prefix: Box[] = []
      while (top[at]?.type === 'styp' || top[at]?.type === 'prft') {
        prefix.push(top[at++])
      }
      const moof = top[at++]
      const mdat = top[at++]
      if (moof?.type !== 'moof' || mdat?.type !== 'mdat' || mdat.start !== moof.end) {
        fail('Expected producer anchors followed by moof and mdat')
      }
      for (const track of this.splitGroup(fragment, prefix, moof, mdat, anchor)) {
        samples += track.sampleCount
        if (samples > MAX_SAMPLES) {
          fail('Media segment exceeds sample bounds')
        }
        const previous = grouped.get(track.trackId) ?? []
        const last = previous.at(-1)
        if (last !== undefined && last.decodeTime + last.durationTicks !== track.decodeTime) {
          fail('Fragment groups have a discontinuous decode timeline')
        }
        previous.push(track)
        grouped.set(track.trackId, previous)
      }
    }
    if (grouped.size === 0) {
      fail('Media segment contains no samples')
    }
    return [
      ...grouped.values(),
    ].map((groups) => {
      const first = groups[0]
      const durationTicks = groups.reduce((total, group) => total + group.durationTicks, 0n)
      return {
        ...first,
        data: Buffer.concat(groups.map(group => group.data)),
        durationTicks,
        producerReferences: groups.flatMap(group => group.producerReferences),
        sampleBytes: groups.reduce((total, group) => total + group.sampleBytes, 0),
        sampleCount: groups.reduce((total, group) => total + group.sampleCount, 0),
        seconds: Number(durationTicks) / first.timescale,
      }
    })
  }

  /**
   * A reference dating the decode time of the object's first video sample at
   * `ntpTimestamp`, which may be in a later group than its first sound. A video
   * entry without samples dates nothing.
   */
  private videoAnchor(fragment: Buffer, top: readonly Box[], ntpTimestamp: bigint): ModernRecordingProducerReference | undefined {
    const video = this.tracks.find(track => track.name === 'video')!
    for (const [at, moof] of top.entries()) {
      const mdat = top[at + 1]
      if (moof.type !== 'moof' || mdat?.type !== 'mdat') {
        continue
      }
      const traf = boxes(fragment, moof.body, moof.end).filter(box => box.type === 'traf').find(box => fragment.readUInt32BE(one(boxes(fragment, box.body, box.end), 'tfhd').body + 4) === video.trackId)
      if (traf !== undefined) {
        const { decodeTime, runs } = this.readFragmentTrack(fragment, traf, moof, mdat)
        if (runs.some(run => run.count > 0)) {
          return { mediaTime: decodeTime, ntpTimestamp, referenceTrackId: video.trackId }
        }
      }
    }
    return undefined
  }

  private splitGroup(fragment: Buffer, prefix: readonly Box[], moof: Box, mdat: Box, override?: ModernRecordingProducerReference): readonly ModernRecordingTrackFragment[] {
    const children = boxes(fragment, moof.body, moof.end)
    allow(children, ['mfhd', 'traf', 'prft'])
    const mfhd = one(children, 'mfhd')
    full(fragment, mfhd, [0], 0)
    exact(mfhd, 8)
    const anchorBoxes = [
      ...prefix,
      ...children,
    ].filter(box => box.type === 'prft')
    const anchors = new Map<Box, ModernRecordingProducerReference>()
    for (const box of anchorBoxes) {
      const reference = producerReference(fragment, box)
      if (!this.states.has(reference.referenceTrackId)) {
        fail('Producer anchor references an undeclared track')
      }
      anchors.set(box, reference)
    }
    // the override takes the place of the first source anchor, which keeps its
    // position in the object. Without a source anchor there is nowhere to write it
    if (override !== undefined && anchorBoxes.length > 0) {
      if (!this.states.has(override.referenceTrackId)) {
        fail('Producer anchor references an undeclared track')
      }
      anchors.clear()
      anchors.set(anchorBoxes[0], override)
    }
    const seen = new Set<number>()
    const parsed = children.filter(box => box.type === 'traf').map((traf) => {
      const track = this.readFragmentTrack(fragment, traf, moof, mdat)
      if (seen.has(track.state.public.trackId)) {
        fail('Multiple fragments for the same track')
      }
      seen.add(track.state.public.trackId)
      return track
    })
    // reject overlap, holes and unknown bytes before returning any output
    const spans = parsed.flatMap(track => track.runs).filter(run => run.bytes.length > 0).sort((a, b) => a.offset - b.offset)
    let cursor = mdat.body
    for (const run of spans) {
      if (run.offset !== cursor) {
        fail('Media data is overlapping or incompletely described')
      }
      cursor += run.bytes.length
    }
    if (cursor !== mdat.end) {
      fail('Media data is incompletely described')
    }
    return parsed.flatMap((track) => {
      const { state, runs } = track
      const sampleCount = runs.reduce((sum, run) => sum + run.count, 0)
      if (sampleCount === 0) {
        return []
      }
      const durationTicks = runs.reduce((sum, run) => sum + run.duration, 0n)
      if (durationTicks === 0n) {
        fail('Media samples have no positive duration')
      }
      if (track.decodeTime + durationTicks > UINT64_MAX) {
        fail('Media timeline exceeds uint64 bounds')
      }
      const id = state.public.trackId
      const selected = [...anchors].find(([, reference]) => reference.referenceTrackId === id) ?? [...anchors][0]
      const translated = new Map<Box, ModernRecordingProducerReference>()
      if (selected !== undefined) {
        const [box, reference] = selected
        const source = this.states.get(reference.referenceTrackId) as TrackState
        translated.set(box, translateReference(reference, source.public.timescale, state.public, track.decodeTime))
      }
      const anchorBytes = (box: Box): Buffer[] => {
        const reference = translated.get(box)
        return reference === undefined
          ? box.type === 'prft'
            ? []
            : [
                raw(fragment, box),
              ]
          : [
              writeReference(fragment, box, reference),
            ]
      }
      const buildMovie = (offset: number): Buffer => {
        let dataOffset = offset
        const traf = makeBox('traf', Buffer.concat(track.children.map((box) => {
          const run = runs.find(candidate => candidate.box === box)
          if (run === undefined) {
            return raw(fragment, box)
          }
          const rewritten = relocateRun(fragment, box, dataOffset)
          dataOffset += run.bytes.length
          return rewritten
        })))
        return makeBox('moof', Buffer.concat(children.flatMap((box) => {
          if (box.type === 'traf') {
            return fragment.readUInt32BE(one(boxes(fragment, box.body, box.end), 'tfhd').body + 4) === id
              ? [traf]
              : []
          }
          return anchorBytes(box)
        })))
      }
      const movieSize = buildMovie(0).length
      const movie = buildMovie(movieSize + 8)
      const leading = prefix.flatMap(anchorBytes)
      const sampleBytes = runs.reduce((sum, run) => sum + run.bytes.length, 0)
      return [
        {
          data: Buffer.concat([
            ...leading,
            movie,
            makeBox('mdat', Buffer.concat(runs.map(run => run.bytes))),
          ]),
          decodeTime: track.decodeTime,
          durationTicks,
          name: state.public.name,
          producerReferences: [
            ...translated.values(),
          ],
          sampleBytes,
          sampleCount,
          startsWithSyncSample: syncSample(runs.find(run => run.count > 0)?.firstSampleFlags ?? state.defaults.flags),
          seconds: Number(durationTicks) / state.public.timescale,
          timescale: state.public.timescale,
          trackId: id,
        },
      ]
    })
  }

  private readFragmentTrack(data: Buffer, traf: Box, moof: Box, mdat: Box): FragmentTrack {
    const children = boxes(data, traf.body, traf.end)
    allow(children, ['tfhd', 'tfdt', 'trun'])
    const tfhd = one(children, 'tfhd')
    const flags = full(data, tfhd, [0], 0x03003A)
    if ((flags & DEFAULT_BASE_IS_MOOF) === 0) {
      fail('Fragment offsets must use default-base-is-moof')
    }
    minimum(tfhd, 8)
    const state = this.states.get(data.readUInt32BE(tfhd.body + 4))
    if (state === undefined) {
      fail('Fragment references an undeclared track')
    }
    let at = tfhd.body + 8
    let duration = state.defaults.duration
    let size = state.defaults.size
    let sampleFlags = state.defaults.flags
    const readDefault = (): number => {
      if (at + 4 > tfhd.end) {
        fail('Truncated fragment defaults')
      }
      const value = data.readUInt32BE(at)
      at += 4
      return value
    }
    if ((flags & 0x000002) !== 0 && readDefault() !== 1) {
      fail('Unsupported sample description')
    }
    if ((flags & 0x000008) !== 0) {
      duration = readDefault()
    }
    if ((flags & 0x000010) !== 0) {
      size = readDefault()
    }
    if ((flags & 0x000020) !== 0) {
      sampleFlags = readDefault()
    }
    if (at !== tfhd.end) {
      fail('Unexpected fragment defaults length')
    }
    const tfdt = one(children, 'tfdt')
    full(data, tfdt, [0, 1], 0)
    const wide = data[tfdt.body] === 1
    exact(tfdt, wide ? 12 : 8)
    const decodeTime = wide
      ? data.readBigUInt64BE(tfdt.body + 4)
      : BigInt(data.readUInt32BE(tfdt.body + 4))
    const runs: Run[] = []
    let nextOffset: number | undefined
    let sampleTotal = 0
    for (const box of children.filter(child => child.type === 'trun')) {
      const runFlags = full(data, box, [0, 1], 0x000F05)
      minimum(box, 8)
      const count = data.readUInt32BE(box.body + 4)
      sampleTotal += count
      if (sampleTotal > MAX_SAMPLES || ((flags & 0x010000) !== 0 && count > 0) || ((runFlags & 4) !== 0 && (runFlags & 0x400) !== 0)) {
        fail('Unsupported sample count or flags')
      }
      let row = box.body + 8
      let offset = nextOffset
      if ((runFlags & 1) !== 0) {
        if (row + 4 > box.end) {
          fail('Truncated run offset')
        }
        offset = moof.start + data.readInt32BE(row)
        row += 4
      }
      let firstSampleFlags = sampleFlags
      if ((runFlags & 4) !== 0) {
        if (row + 4 > box.end) {
          fail('Truncated first sample flags')
        }
        firstSampleFlags = data.readUInt32BE(row)
        row += 4
      }
      const fields = [0x100, 0x200, 0x400, 0x800].filter(flag => (runFlags & flag) !== 0).length
      if (row + count * fields * 4 !== box.end || offset === undefined) {
        fail('Invalid run length or missing first data offset')
      }
      let bytes = 0
      let ticks = 0n
      for (let sample = 0; sample < count; sample += 1) {
        const sampleDuration = (runFlags & 0x100) === 0
          ? duration
          : data.readUInt32BE(row)
        if ((runFlags & 0x100) !== 0) {
          row += 4
        }
        const sampleSize = (runFlags & 0x200) === 0
          ? size
          : data.readUInt32BE(row)
        if ((runFlags & 0x200) !== 0) {
          row += 4
        }
        if (sampleSize === 0) {
          fail('Sample size is absent or zero')
        }
        if (sample === 0 && (runFlags & 0x400) !== 0) {
          firstSampleFlags = data.readUInt32BE(row)
        }
        row += ((runFlags & 0x400) === 0
          ? 0
          : 4) + ((runFlags & 0x800) === 0
          ? 0
          : 4)
        bytes += sampleSize
        ticks += BigInt(sampleDuration)
      }
      if (offset < mdat.body || offset + bytes > mdat.end) {
        fail('Run points outside its media data')
      }
      runs.push({
        box,
        bytes: data.subarray(offset, offset + bytes),
        count,
        duration: ticks,
        firstSampleFlags,
        offset,
      })
      nextOffset = offset + bytes
    }
    if (runs.length === 0) {
      fail('Fragment carries no runs')
    }
    return { children, decodeTime, runs, state }
  }
}

function describeTrack(data: Buffer, trak: Box): Omit<ModernRecordingTrack, 'init' | 'codecs' | 'defaultSampleFlags' | 'resolution'> {
  const children = boxes(data, trak.body, trak.end)
  allow(children, ['tkhd', 'mdia', 'edts'])
  const tkhd = one(children, 'tkhd')
  full(data, tkhd, [0, 1], 7)
  const trackOffset = data[tkhd.body] === 1
    ? 20
    : 12
  minimum(tkhd, trackOffset + 4)
  const trackId = data.readUInt32BE(tkhd.body + trackOffset)
  const mdia = one(children, 'mdia')
  const media = boxes(data, mdia.body, mdia.end)
  allow(media, ['mdhd', 'hdlr', 'minf'])
  const hdlr = one(media, 'hdlr')
  full(data, hdlr, [0], 0)
  minimum(hdlr, 12)
  const handler = data.toString('latin1', hdlr.body + 8, hdlr.body + 12)
  if (handler !== 'vide' && handler !== 'soun') {
    fail('Unsupported track media type')
  }
  const mdhd = one(media, 'mdhd')
  full(data, mdhd, [0, 1], 0)
  const timescaleOffset = data[mdhd.body] === 1
    ? 20
    : 12
  minimum(mdhd, timescaleOffset + 4)
  const timescale = data.readUInt32BE(mdhd.body + timescaleOffset)
  if (trackId === 0 || timescale === 0) {
    fail('Invalid track identifier or timescale')
  }
  const minf = one(media, 'minf')
  const information = boxes(data, minf.body, minf.end)
  allow(information, ['vmhd', 'smhd', 'dinf', 'stbl'])
  const stbl = one(information, 'stbl')
  const tables = boxes(data, stbl.body, stbl.end)
  allow(tables, [
    'stsd',
    'stts',
    'stsc',
    'stsz',
    'stco',
    'co64',
  ])
  for (const table of tables.filter(box => box.type !== 'stsd')) {
    full(data, table, [0], 0)
    const countOffset = table.type === 'stsz'
      ? 8
      : 4
    exact(table, countOffset + 4)
    if (data.readUInt32BE(table.body + countOffset) !== 0) {
      fail('Initialization contains non-fragmented sample tables')
    }
  }
  const stsd = one(tables, 'stsd')
  full(data, stsd, [0], 0)
  minimum(stsd, 8)
  const entries = boxes(data, stsd.body + 8, stsd.end)
  const expected = handler === 'vide'
    ? ['avc1', 'avc3', 'hvc1', 'hev1']
    : ['mp4a']
  if (data.readUInt32BE(stsd.body + 4) !== 1 || entries.length !== 1 || !expected.includes(entries[0].type)) {
    fail('Unsupported sample description')
  }
  const entry = entries[0]
  const fixed = handler === 'vide'
    ? 78
    : 28
  minimum(entry, fixed)
  const configuration = boxes(data, entry.body + fixed, entry.end)
  const configType = handler === 'soun'
    ? 'esds'
    : entry.type.startsWith('avc')
      ? 'avcC'
      : 'hvcC'
  const config = one(configuration, configType)
  minimum(config, configType === 'hvcC'
    ? 23
    : configType === 'avcC'
      ? 7
      : 4)
  return {
    ...(handler === 'soun'
      ? {
          channels: audioChannels(data, config, entry),
        }
      : {}),
    name: handler === 'vide'
      ? 'video'
      : 'audio',
    timescale,
    trackId,
  }
}

function compatibleBrands(data: Buffer, ftyp: Box): Buffer {
  minimum(ftyp, 8)
  if ((ftyp.end - ftyp.body) % 4 !== 0) {
    fail('Invalid file type brands')
  }
  const brands = new Set<string>()
  for (let at = ftyp.body + 8; at < ftyp.end; at += 4) {
    brands.add(data.toString('latin1', at, at + 4))
  }
  return makeBox('ftyp', Buffer.concat([
    data.subarray(ftyp.body, ftyp.end),
    ...['iso6', 'cmfc'].filter(brand => !brands.has(brand)).map(brand => Buffer.from(brand, 'latin1')),
  ]))
}

/**
 * The NTP time of a media object's first top-level `prft`, which is what a hub dates
 * the object by. `undefined` when it carries none.
 */
export function producerTimeOf(fragment: Buffer): bigint | undefined {
  const box = boxes(fragment).find(candidate => candidate.type === 'prft')
  return box === undefined
    ? undefined
    : producerReference(fragment, box).ntpTimestamp
}

function syncSample(flags: number): boolean {
  return (flags & 0x010000) === 0 && (flags & 0x03000000) !== 0x01000000
}

function translateReference(reference: ModernRecordingProducerReference, sourceTimescale: number, track: ModernRecordingTrack, decodeTime: bigint): ModernRecordingProducerReference {
  const delta = ((decodeTime * BigInt(sourceTimescale) - reference.mediaTime * BigInt(track.timescale)) * NTP_FRACTION)
    / (BigInt(sourceTimescale) * BigInt(track.timescale))
  const ntpTimestamp = reference.ntpTimestamp + delta
  if (ntpTimestamp < 0n || ntpTimestamp > UINT64_MAX) {
    fail('Translated producer anchor exceeds NTP bounds')
  }
  return { mediaTime: decodeTime, ntpTimestamp, referenceTrackId: track.trackId }
}

function writeReference(data: Buffer, original: Box, reference: ModernRecordingProducerReference): Buffer {
  const payload = Buffer.alloc(24)
  data.copy(payload, 0, original.body, original.body + 4)
  payload[0] = 1
  payload.writeUInt32BE(reference.referenceTrackId, 4)
  payload.writeBigUInt64BE(reference.ntpTimestamp, 8)
  payload.writeBigUInt64BE(reference.mediaTime, 16)
  return makeBox('prft', payload)
}

/**
 * AAC's configuration overrides the legacy AudioSampleEntry channel count.
 */
function audioChannels(data: Buffer, esds: Box, entry: Box): number {
  full(data, esds, [0], 0)
  const descriptor = (at: number, end: number, tag: number): { end: number, start: number } => {
    if (data[at++] !== tag) {
      fail('Missing AAC channel configuration')
    }
    let length = 0
    for (let count = 0; count < 4 && at < end; count += 1) {
      const value = data[at++]
      length = (length << 7) | (value & 0x7F)
      if ((value & 0x80) === 0) {
        if (at + length > end) {
          fail('Truncated AAC configuration')
        }
        return { end: at + length, start: at }
      }
    }
    fail('Invalid AAC configuration length')
  }
  const es = descriptor(esds.body + 4, esds.end, 3)
  if (es.start + 3 > es.end) {
    fail('Truncated AAC stream descriptor')
  }
  const flags = data[es.start + 2]
  let at = es.start + 3
  if ((flags & 0x80) !== 0) {
    at += 2
  }
  if ((flags & 0x40) !== 0) {
    if (at >= es.end) {
      fail('Truncated AAC URL descriptor')
    }
    at += data[at] + 1
  }
  if ((flags & 0x20) !== 0) {
    at += 2
  }
  const decoder = descriptor(at, es.end, 4)
  if (decoder.start + 13 > decoder.end || data[decoder.start] !== 0x40) {
    fail('Unsupported AAC decoder configuration')
  }
  const specific = descriptor(decoder.start + 13, decoder.end, 5)
  let bit = specific.start * 8
  const bits = (count: number): number => {
    if (bit + count > specific.end * 8) {
      fail('Truncated AAC channel configuration')
    }
    let value = 0
    for (let index = 0; index < count; index += 1, bit += 1) {
      value = value * 2 + ((data[Math.floor(bit / 8)] >> (7 - bit % 8)) & 1)
    }
    return value
  }
  if (bits(5) === 31) {
    bits(6)
  }
  if (bits(4) === 15) {
    bits(24)
  }
  const configuration = bits(4)
  const channels = configuration >= 1 && configuration <= 7
    ? [0, 1, 2, 3, 4, 5, 6, 8][configuration]
    : data.readUInt16BE(entry.body + 16)
  if (channels === 0) {
    fail('Missing usable audio channel count')
  }
  return channels
}

function producerReference(data: Buffer, box: Box): ModernRecordingProducerReference {
  full(data, box, [0, 1], 0xFFFFFF)
  const wide = data[box.body] === 1
  exact(box, wide ? 24 : 20)
  return {
    mediaTime: wide
      ? data.readBigUInt64BE(box.body + 16)
      : BigInt(data.readUInt32BE(box.body + 16)),
    ntpTimestamp: data.readBigUInt64BE(box.body + 8),
    referenceTrackId: data.readUInt32BE(box.body + 4),
  }
}

function relocateRun(data: Buffer, box: Box, offset: number): Buffer {
  const payload = Buffer.from(data.subarray(box.body, box.end))
  const flags = payload.readUIntBE(1, 3)
  const written = (flags & 1) !== 0
    ? payload
    : Buffer.concat([
        payload.subarray(0, 8),
        Buffer.alloc(4),
        payload.subarray(8),
      ])
  written.writeUIntBE(flags | 1, 1, 3)
  written.writeInt32BE(offset, 8)
  return makeBox('trun', written)
}

function boxes(data: Buffer, from = 0, to = data.length): Box[] {
  if (data.length > MAX_BYTES || to > data.length || from < 0) {
    fail('Media object exceeds parser bounds')
  }
  const found: Box[] = []
  let start = from
  while (start < to) {
    if (start + 8 > to || found.length >= MAX_BOXES) {
      fail('Truncated box header or excessive box count')
    }
    let size = data.readUInt32BE(start)
    let header = 8
    if (size === 1) {
      if (start + 16 > to) {
        fail('Truncated extended box header')
      }
      const extended = data.readBigUInt64BE(start + 8)
      if (extended > BigInt(MAX_BYTES)) {
        fail('Media box exceeds parser bounds')
      }
      size = Number(extended)
      header = 16
    }
    if (size < header || start + size > to) {
      fail('Invalid or incomplete box size')
    }
    found.push({
      body: start + header,
      end: start + size,
      start,
      type: data.toString('latin1', start + 4, start + 8),
    })
    start += size
  }
  return found
}

function full(data: Buffer, box: Box, versions: readonly number[], mask: number): number {
  minimum(box, 4)
  const flags = data.readUIntBE(box.body + 1, 3)
  if (!versions.includes(data[box.body]) || (flags & ~mask) !== 0) {
    fail('Unsupported full-box version or flags')
  }
  return flags
}

function one(found: readonly Box[], type: string): Box {
  const matching = found.filter(box => box.type === type)
  if (matching.length !== 1) {
    fail(`Expected exactly one ${type} box`)
  }
  return matching[0]
}

function allow(found: readonly Box[], types: readonly string[]): void {
  if (found.some(box => !types.includes(box.type))) {
    fail('Unsupported media box layout')
  }
}

function minimum(box: Box, length: number): void {
  if (box.end - box.body < length) {
    fail('Truncated media box fields')
  }
}

function exact(box: Box, length: number): void {
  if (box.end - box.body !== length) {
    fail('Invalid media box fields length')
  }
}

function makeBox(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(payload.length + 8)
  header.write(type, 4, 4, 'latin1')
  return Buffer.concat([header, payload])
}

function raw(data: Buffer, box: Box): Buffer {
  return data.subarray(box.start, box.end)
}

function fail(message: string): never {
  throw new ModernRecordingTrackError(message)
}
