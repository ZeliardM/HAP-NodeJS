/**
 * Publisher transcripts and lifecycle independent of any network or media codec.
 */

import type { ModernRecordingPublisherOptions, ModernRecordingPublishSource } from './ModernRecordingPublisher.js'
import type { ModernRecordingRequestHeaders, ModernRecordingSendOutcome, ModernRecordingTransport } from './ModernRecordingTransport.js'

import { Buffer } from 'node:buffer'

import { describe, expect, it } from 'vitest'

import { captureTimers } from '../../../test-utils/modernRecording.js'
import { ModernCMAFError } from './ModernCameraTLV.js'
import { contentKeyOf, keyIDOf, openWhole } from './ModernRecordingCrypto.js'
import { generateClientKey } from './ModernRecordingIdentity.js'
import { errorCodeOf, ModernRecordingPublisher, transient } from './ModernRecordingPublisher.js'
import { ModernRecordingTrackSplitter } from './ModernRecordingTracks.js'

/**
 * The Camera Key's content key, which every transmitted object is sealed under.
 */
const WIRE = contentKeyOf(Buffer.alloc(32, 7))
const SEALING = {
  contentKey: WIRE,
  keyID: keyIDOf(1n, 'content'),
  sensorUUID: '0E1A6D2C-7B0E-4F43-9C9B-1D2E3F405162',
}
const UA = 'HKSV/3.0 HomeHelper-1.0 (Acme; Synthetic; 1.2)'
const log = (): void => undefined

function box(type: string, ...parts: Buffer[]): Buffer {
  const data = Buffer.concat(parts)
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length + 8)
  head.write(type, 4)
  return Buffer.concat([head, data])
}
function u32(...fields: number[]): Buffer {
  const data = Buffer.alloc(fields.length * 4)
  fields.forEach((field, index) => data.writeUInt32BE(field >>> 0, index * 4))
  return data
}
function full(type: string, data: Buffer, flags = 0): Buffer {
  return box(type, u32(flags), data)
}
function initialization(audio: boolean): Buffer {
  const trak = (id: number, sound: boolean): Buffer => {
    const sample = Buffer.alloc(sound ? 28 : 78)
    if (sound) {
      sample.writeUInt16BE(1, 16)
    } else {
      sample.writeUInt16BE(320, 24)
      sample.writeUInt16BE(180, 26)
    }
    const entry = sound
      ? box('mp4a', sample, full('esds', Buffer.from([
          0x03,
          0x19,
          0,
          9,
          0,
          0x04,
          0x11,
          0x40,
          0x15,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          0x05,
          0x02,
          0x14,
          0x08,
          0x06,
          0x01,
          0x02,
        ])))
      : box('avc1', sample, box('avcC', Buffer.from([1, 0x64, 0, 0x28, 0xFF, 0, 0])))
    const handler = Buffer.alloc(20)
    handler.write(sound ? 'soun' : 'vide', 4)
    return box('trak', full('tkhd', Buffer.concat([
      u32(0, 0, id),
      Buffer.alloc(64),
    ]), 3), box('mdia', full('mdhd', u32(0, 0, sound ? 48000 : 90000, 0, 0)), full('hdlr', handler), box('minf', box('stbl', full('stsd', Buffer.concat([
      u32(1),
      entry,
    ])), full('stts', u32(0)), full('stsc', u32(0)), full('stsz', u32(0, 0)), full('stco', u32(0))))))
  }
  return Buffer.concat([
    box('ftyp', Buffer.from('isom0000isom')),
    box('moov', full('mvhd', Buffer.alloc(96)), trak(7, false), ...(audio
      ? [
          trak(9, true),
        ]
      : []), box('mvex', full('trex', u32(7, 1, 0, 0, 0)), ...(audio
      ? [
          full('trex', u32(9, 1, 0, 0, 0)),
        ]
      : []))),
  ])
}
function fragment(index: number, start: number, seconds: number, audio: boolean, sync = true, audioSpan: readonly [number, number] = [start, seconds]): Buffer {
  const ids = audio
    ? [7, 9]
    : [7]
  const span = (id: number): readonly [number, number] => id === 7
    ? [start, seconds]
    : audioSpan
  const moof = (offset: number): Buffer => box('moof', full('mfhd', u32(index)), ...ids.map((id, track) => box('traf', full('tfhd', u32(id), 0x020000), full('tfdt', u32(Math.round(span(id)[0] * (id === 7
    ? 90000
    : 48000)))), full('trun', u32(1, offset + track * 4, Math.round(span(id)[1] * (id === 7
    ? 90000
    : 48000)), 4, id === 7 && !sync
    ? 0x01010000
    : 0x02000000), 0x701))))
  return Buffer.concat([
    moof(moof(0).length + 8),
    box('mdat', ...ids.map(id => u32(index * 100 + id))),
  ])
}

function recording(durations: readonly number[], options: { audio?: boolean, nonSync?: readonly number[], invalid?: number, missingAudio?: boolean, audioless?: readonly number[], audioDurations?: readonly number[] } = {}): { source: ModernRecordingPublishSource } {
  const audio = options.audio ?? true
  let start = 0
  // a fragment in `audioless` carries no audio, and the next one's audio covers both;
  // `audioDurations` instead gives each fragment's sound outright, from 0 and
  // continuous; a 0 is a fragment with none
  let audioStart = 0
  const clear = [
    initialization(audio),
    ...durations.map((seconds, index) => {
      const given = options.audioDurations?.[index]
      const withAudio = audio && !options.missingAudio && !options.audioless?.includes(index) && given !== 0
      const span: [number, number] = given === undefined
        ? [audioStart, start + seconds - audioStart]
        : [audioStart, given]
      const data = fragment(index + 1, start, seconds, withAudio, !options.nonSync?.includes(index), span)
      start += seconds
      if (withAudio) {
        audioStart = given === undefined
          ? start
          : audioStart + given
      }
      return data
    }),
  ]
  if (options.invalid !== undefined) {
    // cut short: what remains describes media it does not hold
    clear[options.invalid] = clear[options.invalid]!.subarray(0, clear[options.invalid]!.length - 4)
  }
  const segments = clear.map((data, sequence) => ({
    data,
    kind: sequence === 0
      ? 'initialization' as const
      : 'fragment' as const,
    recordedAt: 0,
  }))
  return {
    source: {
      async* segments() {
        yield* segments
      },
    },
  }
}
/**
 * A recording's fragments numbered as the recording management hands them on, and
 * the clip's bound. With `reused`, every fragment comes in one buffer that the next
 * one overwrites, as a camera may hand them on.
 */
function indexed(source: ModernRecordingPublishSource, last: () => number | undefined, reused = false): ModernRecordingPublishSource {
  return {
    last,
    async* segments() {
      let index = 0
      let buffer: Buffer | undefined
      for await (const segment of source.segments()) {
        if (segment.kind !== 'fragment') {
          yield segment
          continue
        }
        let data = segment.data
        if (reused) {
          buffer ??= Buffer.alloc(data.length)
          expect(data.length).toBe(buffer.length)
          data.copy(buffer)
          data = buffer
        }
        yield { ...segment, data, index: index++ }
      }
    },
  }
}
/**
 * The `mfhd` sequence of each fragment in each media segment one track sent.
 */
function sequences(server: ReturnType<typeof endpoint>, track: string): number[][] {
  return server.sent.filter(item => item.path.includes(`/${track}/segment_`)).map((item) => {
    const clear = openWhole(WIRE, item.body)
    const found: number[] = []
    for (let at = clear.indexOf('mfhd'); at !== -1; at = clear.indexOf('mfhd', at + 4)) {
      found.push(clear.readUInt32BE(at + 8))
    }
    return found
  })
}
interface Sent { path: string, body: Buffer, type: string, headers: ModernRecordingRequestHeaders, connection: number }
function endpoint(decide: (item: Sent, attempt: number) => ModernRecordingSendOutcome | Promise<ModernRecordingSendOutcome> = () => ({ status: 200 })): { sent: Sent[], closed: number[], open: () => ModernRecordingTransport } {
  const sent: Sent[] = []
  const closed: number[] = []
  const attempts = new Map<string, number>()
  let connections = 0
  return {
    sent,
    closed,
    open: () => {
      const connection = ++connections
      return {
        close: () => {
          closed.push(connection)
        },
        send: async (path, body, type, headers = {}) => {
          const item = {
            body,
            connection,
            headers,
            path,
            type,
          }
          const attempt = (attempts.get(path) ?? 0) + 1
          attempts.set(path, attempt)
          sent.push(item)
          return decide(item, attempt)
        },
      }
    },
  }
}
function uploader(server: ReturnType<typeof endpoint>, options: Partial<ModernRecordingPublisherOptions> = {}): ModernRecordingPublisher {
  return new ModernRecordingPublisher({
    sealing: SEALING,
    credentials: {
      certificate: Buffer.from('test'),
      privateKey: generateClientKey(),
      serverCAs: [],
    },
    open: server.open,
    publishingUrl: new URL('https://synthetic.invalid/private/'),
    sessionID: 3000n,
    log,
    userAgent: UA,
    wait: async () => undefined,
    ...options,
  })
}

/**
 * RFC 8216 §4.3.4.2's peak segment bit rate, by brute force over every contiguous run.
 */
function specPeak(segments: readonly { bytes: number, seconds: number }[], target: number): number {
  let peak = 0
  for (let first = 0; first < segments.length; first += 1) {
    for (let last = first; last < segments.length; last += 1) {
      const run = segments.slice(first, last + 1)
      const seconds = run.reduce((sum, segment) => sum + segment.seconds, 0)
      if (seconds >= 0.5 * target && seconds <= 1.5 * target) {
        peak = Math.max(peak, run.reduce((sum, segment) => sum + segment.bytes, 0) * 8 / seconds)
      }
    }
  }
  return peak
}

/**
 * Each track's sent segments, as transmitted, over the seconds each carries.
 */
function sentRates(server: ReturnType<typeof endpoint>, name: string, durations: readonly number[]): { bytes: number, seconds: number }[] {
  return server.sent.filter(item => item.path.includes(`/${name}/segment_`)).map((item, index) => ({ bytes: item.body.length, seconds: durations[index]! }))
}

function deferred<T>(): { promise: Promise<T>, resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

async function tickUntil(check: () => boolean): Promise<void> {
  for (let index = 0; !check() && index < 200; index += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  expect(check()).toBeTruthy()
}

describe('modernRecordingPublisher', () => {
  it('should send sealed, numbered resources with the expected requests, playlists and key tags', async () => {
    expect(new ModernRecordingTrackSplitter(initialization(true)).tracks.length > 0).toBeTruthy()
    const server = endpoint()
    const saved = recording([2, 1.23456])
    const events: string[] = []
    const result = await uploader(server, {
      onSessionStart: id => events.push(`start ${id}`),
      onSessionStop: id => events.push(`stop ${id}`),
    }).run(saved.source)
    expect(result.end).toBe('finished')
    expect(events).toStrictEqual(['start 3000', 'stop 3000'])
    expect(server.sent[0]!.path).toBe('session_3000/index.m3u8')
    expect(server.sent.every(item => item.headers['user-agent'] === UA)).toBeTruthy()
    expect(server.sent.filter(item => item.path.endsWith('.init')).every(item => item.type === 'video/mp4')).toBeTruthy()
    expect(server.sent.filter(item => item.path.endsWith('.m4s')).every(item => item.type === 'video/iso.segment')).toBeTruthy()
    expect(server.sent.filter(item => item.path.endsWith('.m4s')).map(item => item.headers['x-extinf-duration'])).toStrictEqual([
      '2.00000',
      '2.00000',
      '1.23456',
      '1.23456',
    ])
    const playlists = server.sent.filter(item => item.path.endsWith('.m3u8')).map(item => item.body.toString())
    // the master states none; every track playlist numbers its first segment as its object is named
    expect(!playlists[0]!.includes('EXT-X-MEDIA-SEQUENCE')).toBeTruthy()
    expect(playlists.slice(1).every(body => body.includes('#EXT-X-MEDIA-SEQUENCE:1001\n'))).toBeTruthy()
    expect(playlists[0]!.includes('#EXT-X-SESSION-KEY:METHOD=AES-256-GCM,URI="hksv3:14000.key"')).toBeTruthy()
    expect(playlists[0]!.includes('DATA-ID="com.apple.homekit.sensor-id",VALUE="0E1A6D2C-7B0E-4F43-9C9B-1D2E3F405162"')).toBeTruthy()
    expect(playlists[0]!.includes('DATA-ID="com.apple.encrypted-datetime.timestamp"')).toBeTruthy()
    expect(playlists.slice(1).every(body => body.includes('#EXT-X-KEY:METHOD=AES-256-GCM,URI="hksv3:14000.key"\n#EXT-X-MAP:'))).toBeTruthy()
    // every transmitted object opens under the content key, and no two share an IV
    const objects = server.sent.filter(item => /\.(?:init|m4s)$/u.test(item.path))
    for (const item of objects) {
      expect(() => openWhole(WIRE, item.body)).not.toThrow()
    }
    expect(new Set(objects.map(item => item.body.subarray(0, 16).toString('hex'))).size).toBe(objects.length)
  })

  it('should summarize each session: every track\'s segments, the seconds they carry and the seconds declared', async () => {
    const lines: string[] = []
    const traced = (line: string): void => {
      lines.push(line)
    }
    const server = endpoint()
    expect((await uploader(server, { log: traced }).run(recording([2, 1.5]).source)).end).toBe('finished')
    const said = lines.join('\n')
    expect(said).toMatch(/session_3000: video 2 segment\(s\), 3\.500 s carried, 3\.50000 s declared; audio 2 segment\(s\), 3\.500 s carried, 3\.50000 s declared/u)
    expect(!/timing|composition offset|edit list/u.test(said), 'the per-segment diagnostic is gone').toBeTruthy()
  })

  const finalExtinf = (server: ReturnType<typeof endpoint>, name: string): string[] =>
    [
      ...server.sent.filter(item => item.path === `session_3000/${name}/index.m3u8`).at(-1)!.body.toString().matchAll(/#EXTINF:([0-9.]+),/gu),
    ].map(match => match[1]!)
  const sentExtinf = (server: ReturnType<typeof endpoint>, name: string): (string | undefined)[] =>
    server.sent.filter(item => item.path.startsWith(`session_3000/${name}/segment_`)).map(item => item.headers['x-extinf-duration'])
  const total = (values: readonly string[]): number => values.reduce((sum, value) => sum + Math.round(Number(value) * 100_000), 0)
  const targets = (server: ReturnType<typeof endpoint>, sessionID: number, name: string): number[] =>
    server.sent.filter(item => item.path === `session_${String(sessionID)}/${name}/index.m3u8`)
      .map(item => Number(item.body.toString().match(/^#EXT-X-TARGETDURATION:(\d+)$/mu)?.[1]))

  it('should declare a segment that carries a missing fragment\'s sound for the time it carries', async () => {
    const server = endpoint()
    expect((await uploader(server).run(recording([2, 1.5, 2.5], {
      audioless: [1],
    }).source)).end).toBe('finished')
    expect(finalExtinf(server, 'high')).toStrictEqual(['2.00000', '1.50000', '2.50000'])
    // the audio track has two segments; the second carries the audioless fragment's sound too
    expect(finalExtinf(server, 'audio1')).toStrictEqual(['2.00000', '4.00000'])
    expect(sentExtinf(server, 'audio1')).toStrictEqual(['2.00000', '4.00000'])
    expect(targets(server, 3000, 'audio1')).toEqual([5, 5])
    expect(targets(server, 3000, 'high')).toEqual([5, 5])
  })

  // a fragment's sound can arrive in the fragment before it; declaring the video's
  // duration per segment, and carrying the missing time forward, would label each
  // of those audio segments 2 s off its sound
  it('should declare a segment that carries the next fragment\'s sound for the time it carries', async () => {
    const server = endpoint()
    expect((await uploader(server).run(recording([2, 2, 2], {
      audioDurations: [4, 0, 2],
    }).source)).end).toBe('finished')
    expect(finalExtinf(server, 'audio1')).toStrictEqual(['4.00000', '2.00000'])
    expect(sentExtinf(server, 'audio1')).toStrictEqual(['4.00000', '2.00000'])
    expect(total(finalExtinf(server, 'audio1'))).toBe(total(finalExtinf(server, 'high')))
  })

  it('should declare sound in whole frames as it falls, and end the last segment where the video ends', async () => {
    const server = endpoint()
    expect((await uploader(server).run(recording([2, 2, 2], {
      audioDurations: [2.048, 1.984, 1.92],
    }).source)).end).toBe('finished')
    expect(sentExtinf(server, 'audio1')).toStrictEqual(['2.04800', '1.98400', '1.92000'])
    // only the final playlist's last segment changes: the sound fell 48 ms short of the video's end
    expect(finalExtinf(server, 'audio1')).toStrictEqual(['2.04800', '1.98400', '1.96800'])
    expect(total(finalExtinf(server, 'audio1'))).toBe(total(finalExtinf(server, 'high')))
  })

  it('should allow the closing duration adjustment for missing audio in the opening lookahead', async () => {
    const server = endpoint()
    expect((await uploader(server).run(recording([2, 2], {
      audioless: [1],
    }).source)).end).toBe('finished')
    expect(targets(server, 3000, 'audio1')).toEqual([5, 5])
    expect(finalExtinf(server, 'audio1')).toEqual(['4.00000'])
  })

  it('should keep every track\'s printed total exactly the video\'s when durations do not fall on the written unit', async () => {
    const server = endpoint()
    const video = [
      2.0416667,
      1.9583333,
      2.0833333,
      2.0000004,
    ]
    expect((await uploader(server).run(recording(video, {
      audioDurations: [2.0213333, 1.9840001, 2.112, 1.9573333],
    }).source)).end).toBe('finished')
    expect(total(finalExtinf(server, 'audio1'))).toBe(total(finalExtinf(server, 'high')))
    expect(total(finalExtinf(server, 'high'))).toBe(Math.round(video.reduce((sum, value) => sum + value, 0) * 100_000))
  })

  it('should derive combined peak and average bandwidth from real prepared track bytes and durations, peak by RFC 8216', async () => {
    const server = endpoint()
    await uploader(server).run(recording([2, 1, 3, 4]).source)
    const master = server.sent[0]!.body.toString()
    const firstThree = server.sent.filter(item => /segment_100[123]\.m4s$/u.test(item.path))
    const trackRates = ['high', 'audio1'].map((name) => {
      const track = firstThree.filter(item => item.path.includes(`/${name}/`))
      // the initial lookahead sets a target of 4 s; the 1 s segment falls outside the window on its own
      return {
        peak: specPeak(sentRates(server, name, [2, 1, 3]).slice(0, 3), 4),
        average: track.reduce((sum, item) => sum + item.body.length, 0) * 8 / 6,
      }
    })
    expect(master.includes(`BANDWIDTH=${Math.ceil(trackRates.reduce((sum, rate) => sum + rate.peak, 0))},`)).toBeTruthy()
    expect(master.includes(`AVERAGE-BANDWIDTH=${Math.ceil(trackRates.reduce((sum, rate) => sum + rate.average, 0))},`)).toBeTruthy()
    expect(master.includes('RESOLUTION=320x180,CODECS="avc1.640028,mp4a.40.2"')).toBeTruthy()
    expect(master.includes('CHANNELS="1"')).toBeTruthy()
  })

  it('should declare at least the peak bit rate the camera\'s earlier sessions sent', async () => {
    const server = endpoint()
    await uploader(server, { peakBitrate: 9_000_000 }).run(recording([2, 2, 2]).source)
    expect(server.sent[0]!.body.toString().includes('BANDWIDTH=9000000,')).toBeTruthy()
  })

  // a keyframe-only fragment of 41 ms was seen at a stream's start: alone it
  // reads tens of megabits a second, and a peak learned from it would inflate
  // every later master
  it('should report the peak its sessions sent by RFC 8216\'s runs, never one short segment', async () => {
    const server = endpoint()
    const durations = [2, 0.04, 2, 2, 2]
    const upload = uploader(server)
    expect((await upload.run(recording(durations).source)).end).toBe('finished')
    const expected = ['high', 'audio1'].reduce((sum, name) => sum + specPeak(sentRates(server, name, durations), 3), 0)
    expect(Math.abs(upload.peakBitrate - expected) < 1e-6, `${String(upload.peakBitrate)} against ${String(expected)}`).toBeTruthy()
    const short = sentRates(server, 'high', durations)[1]!
    expect(upload.peakBitrate < short.bytes * 8 / short.seconds).toBeTruthy()
  })

  it('should await master acceptance, open tracks concurrently, and await each track playlist before its init', async () => {
    const master = deferred<ModernRecordingSendOutcome>()
    const high = deferred<ModernRecordingSendOutcome>()
    const audio = deferred<ModernRecordingSendOutcome>()
    const server = endpoint((item, attempt) => item.path === 'session_3000/index.m3u8'
      ? master.promise
      : item.path === 'session_3000/high/index.m3u8' && attempt === 1
        ? high.promise
        : item.path === 'session_3000/audio1/index.m3u8' && attempt === 1
          ? audio.promise
          : { status: 200 })
    const work = uploader(server).run(recording([1, 1, 1]).source)
    await tickUntil(() => server.sent.length === 1)
    master.resolve({ status: 200 })
    await tickUntil(() => server.sent.length === 3)
    expect(server.sent.some(item => item.path.endsWith('.init'))).toBe(false)
    audio.resolve({ status: 200 })
    await tickUntil(() => server.sent.some(item => item.path.endsWith('audio1.init')))
    expect(server.sent.some(item => item.path.endsWith('high.init'))).toBe(false)
    high.resolve({ status: 200 })
    expect((await work).end).toBe('finished')
  })

  it('should merge non-sync continuations with their predecessor and reject an initial non-sync fragment before transport', async () => {
    const server = endpoint()
    const saved = recording([1, 1, 1, 1], {
      nonSync: [1, 2],
    })
    expect((await uploader(server).run(saved.source)).end).toBe('finished')
    expect(server.sent.filter(item => item.path.includes('/high/segment_')).map(item => item.headers['x-extinf-duration'])).toStrictEqual(['3.00000', '1.00000'])
    const bad = endpoint()
    expect((await uploader(bad).run(recording([1, 1], {
      nonSync: [0],
    }).source)).error).toBe(ModernCMAFError.INVALID_DATA)
    expect(bad.sent).toStrictEqual([])
  })

  it('should leave out fragments read ahead of a later bound, splitting a joined segment where it falls', async () => {
    let last: number | undefined
    const server = endpoint((item) => {
      if (item.path.endsWith('/high/segment_1001.m4s')) {
        last = 1
      }
      return { status: 200 }
    })
    const { source } = recording([2, 2, 2, 2, 2], {
      nonSync: [2],
    })
    const result = await uploader(server).run(indexed(source, () => last, true))
    expect(result.end).toBe('finished')
    for (const track of ['high', 'audio1']) {
      expect(server.sent.filter(item => item.path.includes(`/${track}/segment_`)).map(item => item.headers['x-extinf-duration'])).toStrictEqual(['2.00000', '2.00000'])
      expect(sequences(server, track)).toStrictEqual([
        [1],
        [2],
      ])
    }
  })

  it('should count a session\'s length by its video, so sound carried across fragments does not roll it early', async () => {
    const server = endpoint()
    const started: bigint[] = []
    const durations = Array.from<number>({ length: 60 }).fill(4)
    const result = await uploader(server, {
      nextSessionID: async () => 3001n,
      onSessionStart: id => started.push(id),
    }).run(recording(durations, {
      // each even fragment carries its own sound and the next one's
      audioDurations: durations.map((_, index) => index % 2 === 0
        ? 8
        : 0),
    }).source)
    expect(result.end).toBe('finished')
    expect(started).toStrictEqual([3000n])
  })

  it('should roll at 300 media seconds with lookahead so a final segment takes its predecessor', async () => {
    const server = endpoint()
    const events: string[] = []
    let reserved = 3000n
    const result = await uploader(server, {
      nextSessionID: async () => ++reserved,
      onSessionStart: id => events.push(`start ${id}`),
      onSessionStop: id => events.push(`stop ${id}`),
    }).run(recording([60, 60, 60, 60, 60, 60]).source)
    expect(result.end).toBe('finished')
    expect(events).toStrictEqual([
      'start 3000',
      'stop 3000',
      'start 3001',
      'stop 3001',
    ])
    expect(server.sent.filter(item => item.path.startsWith('session_3000/high/segment_')).length).toBe(4)
    expect(server.sent.filter(item => item.path.startsWith('session_3001/high/segment_')).length).toBe(2)
    expect(server.sent.some(item => item.path === 'session_3001/high/segment_1001.m4s')).toBeTruthy()
    expect(server.sent.filter(item => item.path.endsWith('.init')).length).toBe(4)
  })

  it('should open no session for a fragment a bound that came during the rollover ends the clip before', async () => {
    const server = endpoint()
    const events: string[] = []
    let last: number | undefined
    const result = await uploader(server, {
      nextSessionID: async () => {
        // the hub's Stop, while the publisher rolls over at the fifth fragment
        last = 3
        return 3001n
      },
      onSessionStart: id => events.push(`start ${id}`),
      onSessionStop: id => events.push(`stop ${id}`),
    }).run(indexed(recording([60, 60, 60, 60, 60, 60]).source, () => last))
    expect(result.end).toBe('finished')
    expect(events).toStrictEqual([
      'start 3000',
      'stop 3000',
    ])
    expect(sequences(server, 'high')).toStrictEqual([
      [1],
      [2],
      [3],
      [4],
    ])
    expect(server.sent.some(item => item.path.startsWith('session_3001/'))).toBe(false)
  })

  it('should roll using an injected wall clock while retaining continuous source samples', async () => {
    let now = 0
    const server = endpoint((item) => {
      if (item.path === 'session_3000/high/segment_1001.m4s') {
        now = 300_001
      }
      return { status: 200 }
    })
    expect((await uploader(server, {
      now: () => now,
      nextSessionID: async () => 3001n,
    }).run(recording([1, 1, 1, 1]).source)).end).toBe('finished')
    expect(server.sent.filter(item => item.path.endsWith('/high/segment_1001.m4s')).length).toBe(2)
  })

  it('should keep a known final segment with its predecessor when the wall-clock limit expires late', async () => {
    let now = 0
    const server = endpoint((item) => {
      if (item.path === 'session_3000/high/segment_1002.m4s') {
        now = 300_001
      }
      return { status: 200 }
    })
    let reservations = 0
    expect((await uploader(server, {
      now: () => now,
      nextSessionID: async () => {
        reservations += 1
        return 3001n
      },
    }).run(recording([1, 1, 1]).source)).end).toBe('finished')
    expect(reservations).toBe(0)
    expect(server.sent.filter(item => item.path.includes('/high/segment_')).length).toBe(3)
  })

  it('should roll a final segment that exceeds the target into a new session with its predecessor', async () => {
    const server = endpoint()
    let reserved = 3000n
    const result = await uploader(server, {
      nextSessionID: async () => ++reserved,
    }).run(recording([1, 1, 1, 8]).source)

    expect(result.end).toBe('finished')
    expect(reserved).toBe(3001n)
    for (const track of ['high', 'audio1']) {
      expect(targets(server, 3000, track)).toEqual([2, 2])
      expect(targets(server, 3001, track)).toEqual([9, 9])
      expect(sentExtinf(server, track)).toEqual(['1.00000', '1.00000'])
      expect(server.sent.filter(item => item.path.startsWith(`session_3001/${track}/segment_`))
        .map(item => item.headers['x-extinf-duration'])).toEqual(['1.00000', '8.00000'])
    }
  })

  it('should report a final duration adjustment beyond the fixed target as invalid', async () => {
    const server = endpoint()
    const events: string[] = []
    const result = await uploader(server, {
      onSessionError: (_id, error) => events.push(`error ${String(error)}`),
      onSessionStop: () => events.push('stop'),
    }).run(recording([1, 1, 1, 1, 1], {
      audioless: [2, 3, 4],
    }).source)

    expect(result).toMatchObject({ end: 'failed', error: ModernCMAFError.INVALID_DATA })
    expect(events).toEqual([`error ${String(ModernCMAFError.INVALID_DATA)}`])
    expect(targets(server, 3000, 'audio1')).toEqual([3, 3])
    expect(finalExtinf(server, 'audio1')).toEqual(['1.00000', '1.00000'])
  })

  it.each([
    {
      audio: [2, 4.04, 0.02],
    },
    {
      audio: [6.1, 0.1, 0.1],
    },
  ])('should report audio $audio that runs past the video\'s end by more than its last segment as invalid', async ({ audio }) => {
    const server = endpoint()
    const events: string[] = []
    const result = await uploader(server, {
      onSessionError: (_id, error) => events.push(`error ${String(error)}`),
      onSessionStop: () => events.push('stop'),
    }).run(recording([2, 2, 2], { audioDurations: audio }).source)

    expect(result).toMatchObject({ end: 'failed', error: ModernCMAFError.INVALID_DATA })
    expect(events).toEqual([`error ${String(ModernCMAFError.INVALID_DATA)}`])
    const declared = audio.map(seconds => seconds.toFixed(5))
    expect(sentExtinf(server, 'audio1')).toEqual(declared)
    expect(finalExtinf(server, 'audio1')).toEqual(declared)
  })

  it('should retry transport and every 5xx twice on fresh connections after exactly 500ms with identical bodies', async () => {
    for (const outcome of [
      { error: 'connection failed' },
      { status: 503 },
      { status: 501 },
      { status: 505 },
    ]) {
      const waits: number[] = []
      const server = endpoint((item, attempt) => item.path === 'session_3000/index.m3u8' && attempt < 3
        ? outcome
        : { status: 200 })
      expect((await uploader(server, {
        wait: async (ms) => {
          waits.push(ms)
        },
      }).run(recording([1]).source)).end).toBe('finished')
      const masters = server.sent.filter(item => item.path === 'session_3000/index.m3u8')
      expect(waits).toStrictEqual([500, 500])
      expect(masters.map(item => item.connection)).toStrictEqual([1, 2, 3])
      expect(masters.map(item => item.body)).toStrictEqual([masters[0]!.body, masters[0]!.body, masters[0]!.body])
    }
  })

  it('should not retry any 4xx or terminal local failure, and report a failed session as Error without Stop', async () => {
    for (const outcome of [
      { status: 400 },
      { status: 408 },
      { status: 429 },
      { retryable: false, error: 'closed' },
    ]) {
      const server = endpoint(() => outcome)
      const events: string[] = []
      const saved = recording([1])
      const result = await uploader(server, {
        onSessionStart: id => events.push(`start ${id}`),
        onSessionStop: id => events.push(`stop ${id}`),
        onSessionError: id => events.push(`error ${id}`),
      }).run(saved.source)
      expect(result.end).not.toBe('finished')
      expect(server.sent.length).toBe(1)
      expect(events).toStrictEqual(['start 3000', 'error 3000'])
    }
  })

  it('should bound a persistent outage to three attempts', async () => {
    const server = endpoint(() => ({ status: 503 }))
    const saved = recording([1])
    expect((await uploader(server).run(saved.source)).end).toBe('failed')
    expect(server.sent.length).toBe(3)
  })

  it('should attempt final closure only for accepted track openings and preserve the original error', async () => {
    const server = endpoint((item, attempt) => ({
      status: item.path === 'session_3000/audio1/index.m3u8' && attempt === 1
        ? 400
        : 200,
    }))
    const events: string[] = []
    expect((await uploader(server, {
      onSessionStop: () => events.push('stop'),
      onSessionError: (_id, error) => events.push(String(error)),
    }).run(recording([1]).source)).error).toBe(ModernCMAFError.HTTP_BAD_REQUEST)
    expect(events).toStrictEqual([
      String(ModernCMAFError.HTTP_BAD_REQUEST),
    ])
    expect(server.sent.filter(item => item.path === 'session_3000/audio1/index.m3u8').length).toBe(1)
    const final = server.sent.filter(item => item.body.toString().includes('#EXT-X-ENDLIST'))
    expect(final.map(item => item.path)).toStrictEqual(['session_3000/high/index.m3u8'])
  })

  it('should await final playlists before successful Stop and report their refusal without successful Stop', async () => {
    const final = deferred<ModernRecordingSendOutcome>()
    const events: string[] = []
    const server = endpoint((item, attempt) => item.path === 'session_3000/high/index.m3u8' && attempt > 1
      ? final.promise
      : { status: 200 })
    const work = uploader(server, {
      onSessionStop: () => events.push('stop'),
      onSessionError: () => events.push('error'),
    }).run(recording([1]).source)
    await tickUntil(() => server.sent.some(item => item.body.toString().includes('#EXT-X-ENDLIST')))
    expect(events).toStrictEqual([])
    final.resolve({ status: 400 })
    expect((await work).end).toBe('refused')
    expect(events).toStrictEqual(['error'])
  })

  it('should not retry or send a failure closure after cancellation, including during retry waits', async () => {
    const abort = new AbortController()
    const server = endpoint(() => ({ status: 503 }))
    const result = await uploader(server, {
      signal: abort.signal,
      wait: async () => {
        abort.abort()
      },
    }).run(recording([1]).source)
    expect(result.error).toBe(ModernCMAFError.CANCELED)
    expect(server.sent.length).toBe(1)
  })

  it('should cancel a waiting initialization or read-ahead without waiting for the camera\'s next object', async () => {
    const timers = captureTimers()
    let bounds: ReturnType<typeof setTimeout>[]
    try {
      for (const before of [0, 2]) {
        const abort = new AbortController()
        const server = endpoint()
        const saved = recording([1, 1, 1])
        let awaiting = false
        const held = deferred<void>()
        const source: ModernRecordingPublishSource = {
          ...saved.source,
          async* segments() {
            let yielded = 0
            for await (const object of saved.source.segments()) {
              if (yielded === before) {
                awaiting = true
                await held.promise
              }
              yielded += 1
              yield object
            }
          },
        }
        const errors: number[] = []
        const work = uploader(server, {
          signal: abort.signal,
          onSessionError: (_id, error) => errors.push(error),
        }).run(source)
        await tickUntil(() => awaiting)
        abort.abort()
        expect((await work).error).toBe(ModernCMAFError.CANCELED)
        expect(errors).toStrictEqual([ModernCMAFError.CANCELED])
        expect(server.sent.length).toBe(0)
        held.resolve()
      }
      bounds = timers.started(1000)
    } finally {
      timers.restore()
    }
    // and the bound on the stuck producer's return is unref'd
    expect(bounds).toHaveLength(2)
    expect(bounds.filter(timer => timer.hasRef())).toEqual([])
  })

  it('should retire a retried connection after sibling requests settle and open the retry on a fresh connection', async () => {
    const audio = deferred<ModernRecordingSendOutcome>()
    const retryWait = deferred<void>()
    const server = endpoint((item, attempt) => {
      if (item.path === 'session_3000/audio1/audio1.init') {
        return audio.promise
      }
      if (item.path === 'session_3000/high/high.init' && attempt === 1) {
        return { status: 503 }
      }
      return { status: 200 }
    })
    const work = uploader(server, {
      wait: async () => retryWait.promise,
    }).run(recording([1]).source)
    await tickUntil(() => server.sent.some(item => item.path.endsWith('audio1.init')))
    expect(server.closed.length, 'an in-flight sibling must be allowed to finish').toBe(0)
    retryWait.resolve()
    await tickUntil(() => server.sent.filter(item => item.path.endsWith('high.init')).length === 2)
    const attempts = server.sent.filter(item => item.path.endsWith('high.init'))
    expect(attempts[0]!.connection).not.toBe(attempts[1]!.connection)
    expect(server.closed.length).toBe(0)
    audio.resolve({ status: 200 })
    expect((await work).end).toBe('finished')
    expect(server.closed.includes(attempts[0]!.connection)).toBeTruthy()
  })

  it('should reject an unbounded non-sync continuation before publication', async () => {
    const server = endpoint()
    const durations = Array.from<number>({ length: 258 }).fill(1)
    const nonSync = durations.map((_, index) => index).slice(1)
    expect((await uploader(server).run(recording(durations, { nonSync }).source)).error).toBe(ModernCMAFError.INVALID_DATA)
    expect(server.sent.length).toBe(0)
  })

  it('should report a declared track with no media as invalid rather than emitting successful Stop', async () => {
    const server = endpoint()
    const events: string[] = []
    const result = await uploader(server, {
      onSessionStop: () => events.push('stop'),
      onSessionError: (_id, error) => events.push(String(error)),
    }).run(recording([1, 1], { missingAudio: true }).source)
    expect(result.error).toBe(ModernCMAFError.INVALID_DATA)
    expect(events).toStrictEqual([
      String(ModernCMAFError.INVALID_DATA),
    ])
    expect(server.sent.filter(item => item.path.includes('/audio1/segment_')).length).toBe(0)
  })

  it('should correlate a rollover reservation failure to the active session and emit no successful Stop', async () => {
    const server = endpoint()
    const events: string[] = []
    const result = await uploader(server, {
      nextSessionID: async () => {
        throw new Error('disk failure')
      },
      onSessionStop: () => events.push('stop'),
      onSessionError: id => events.push(`error ${id}`),
    }).run(recording([60, 60, 60, 60, 60, 60]).source)
    expect(result.end).toBe('failed')
    expect(events).toStrictEqual(['error 3000'])
    expect(server.sent.some(item => item.path.startsWith('session_3001/'))).toBe(false)
  })

  it('should join asynchronous transport teardown before returning its outcome', async () => {
    const server = endpoint()
    const close = deferred<void>()
    let closing = false
    let finished = false
    const work = uploader(server, {
      open: () => ({
        ...server.open(),
        close: async () => {
          closing = true
          await close.promise
        },
      }),
    }).run(recording([1]).source).then((result) => {
      finished = true
      return result
    })
    await tickUntil(() => closing)
    expect(finished).toBe(false)
    close.resolve()
    expect((await work).end).toBe('finished')
  })

  it('should validate all initial lookahead before opening and handle empty recordings', async () => {
    const bad = endpoint()
    expect((await uploader(bad).run(recording([1, 1, 1], { invalid: 3 }).source)).error).toBe(ModernCMAFError.INVALID_DATA)
    expect(bad.sent.length).toBe(0)
    const empty = endpoint()
    expect((await uploader(empty).run(recording([]).source)).end).toBe('empty')
    expect(empty.sent.length).toBe(0)
  })
})

describe('errorCodeOf', () => {
  it('should map named protocol errors', () => {
    expect(errorCodeOf({ status: 400 })).toBe(ModernCMAFError.HTTP_BAD_REQUEST)
    expect(errorCodeOf({ status: 403 })).toBe(ModernCMAFError.HTTP_INVALID_TOKEN)
    expect(errorCodeOf({ status: 404 })).toBe(ModernCMAFError.HTTP_NOT_FOUND)
    expect(errorCodeOf({ status: 412 })).toBe(ModernCMAFError.HTTP_INIT_MISSING)
    expect(errorCodeOf({ status: 415 })).toBe(ModernCMAFError.HTTP_UNSUPPORTED_MEDIA_TYPE)
    expect(errorCodeOf({ status: 503 })).toBe(ModernCMAFError.HTTP_SERVICE_UNAVAILABLE)
    expect(errorCodeOf({ error: 'ENOTFOUND' })).toBe(ModernCMAFError.CANNOT_FIND_HOST)
    expect(errorCodeOf({ error: 'certificate verify failed' })).toBe(ModernCMAFError.CERT_CONNECTION_FAILURE)
    expect(errorCodeOf({ error: 'no progress' })).toBe(ModernCMAFError.TIMEOUT)
    expect(transient({ status: 429 })).toBe(false)
  })
})
