import { Buffer } from 'node:buffer'

import { describe, expect, it } from 'vitest'

import { ModernRecordingTrackError, ModernRecordingTrackSplitter, producerTimeOf } from './ModernRecordingTracks.js'

function box(type: string, payload: Buffer = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(payload.length + 8)
  header.write(type, 4, 4, 'latin1')
  return Buffer.concat([header, payload])
}

function u32(...values: number[]): Buffer {
  const data = Buffer.alloc(values.length * 4)
  values.forEach((value, index) => data.writeUInt32BE(value >>> 0, index * 4))
  return data
}

function full(type: string, fields: Buffer, flags = 0, version = 0): Buffer {
  const prefix = Buffer.alloc(4)
  prefix[0] = version
  prefix.writeUIntBE(flags, 1, 3)
  return box(type, Buffer.concat([prefix, fields]))
}

function track(id: number, audio = false, dependency = false): Buffer {
  const visual = Buffer.alloc(78)
  visual.writeUInt16BE(320, 24)
  visual.writeUInt16BE(180, 26)
  const hvcC = Buffer.alloc(23)
  hvcC[0] = 1
  hvcC[1] = 1
  hvcC[12] = 93
  const esds = full('esds', Buffer.from([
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
  ]))
  const entry = audio
    ? box('mp4a', Buffer.concat([
        Buffer.alloc(28),
        esds,
      ]))
    : box('hvc1', Buffer.concat([
        visual,
        box('hvcC', hvcC),
      ]))
  const hdlr = Buffer.alloc(20)
  hdlr.write(audio ? 'soun' : 'vide', 4, 4, 'latin1')
  return box('trak', Buffer.concat([
    full('tkhd', Buffer.concat([
      u32(0, 0, id),
      Buffer.alloc(64),
    ]), 3),
    ...(dependency
      ? [
          box('tref', box('hint', u32(9))),
        ]
      : []),
    box('mdia', Buffer.concat([
      full('mdhd', u32(0, 0, audio ? 16000 : 90000, 0, 0)),
      full('hdlr', hdlr),
      box('minf', box('stbl', Buffer.concat([
        full('stsd', Buffer.concat([
          u32(1),
          entry,
        ])),
        full('stts', u32(0)),
        full('stsc', u32(0)),
        full('stsz', u32(0, 0)),
        full('stco', u32(0)),
      ]))),
    ])),
  ]))
}

function init(audio = true, dependency = false): Buffer {
  return Buffer.concat([
    box('ftyp', Buffer.from('isom0000isom')),
    box('moov', Buffer.concat([
      full('mvhd', Buffer.alloc(96)),
      track(7, false, dependency),
      ...(audio
        ? [
            track(9, true),
          ]
        : []),
      box('mvex', Buffer.concat([
        full('trex', u32(7, 1, 3000, 4, 0)),
        ...(audio
          ? [
              full('trex', u32(9, 1, 1024, 2, 0)),
            ]
          : []),
      ])),
    ])),
  ])
}

function anchor(id = 7): Buffer {
  const fields = Buffer.alloc(20)
  fields.writeUInt32BE(id)
  fields.writeBigUInt64BE(0xEDAABBCC12345678n, 4)
  fields.writeBigUInt64BE(123456789n, 12)
  return full('prft', fields, 0, 1)
}

interface RunShape {
  readonly bytes: Buffer
  readonly implicit?: boolean
  readonly sizes: readonly number[]
}

function fragment(options: { audio?: boolean, audioEmpty?: boolean, composition?: boolean, defaults?: boolean, defaultSampleFlags?: number, firstSampleFlags?: number, implicit?: boolean, perSampleFlags?: number, video?: boolean, videoEmpty?: boolean } = {}): Buffer {
  const video: RunShape[] = options.defaults
    ? [
        {
          bytes: Buffer.from('abcdefgh'),
          sizes: [4, 4],
        },
      ]
    : [
        {
          bytes: Buffer.from('abcdefg'),
          sizes: [4, 3],
        },
        {
          bytes: Buffer.from('hijk'),
          implicit: options.implicit,
          sizes: [4],
        },
      ]
  const audio: RunShape[] = [
    {
      bytes: Buffer.from('1234567'),
      sizes: [2, 5],
    },
  ]
  const tfdt = (id: number): Buffer => {
    const value = Buffer.alloc(8)
    value.writeBigUInt64BE(id === 7
      ? 0x100000001n
      : 32000n)
    return full('tfdt', value, 0, 1)
  }
  const build = (startOffset: number): Buffer => {
    let at = startOffset
    const traf = (id: number, runs: readonly RunShape[]): Buffer => box('traf', Buffer.concat([
      full('tfhd', options.defaultSampleFlags === undefined
        ? u32(id)
        : u32(id, options.defaultSampleFlags), options.defaultSampleFlags === undefined
        ? 0x020000
        : 0x020020),
      tfdt(id),
      ...runs.map((run) => {
        const offset = at
        at += run.bytes.length
        const count = (options.audioEmpty && id === 9) || (options.videoEmpty && id === 7)
          ? 0
          : run.sizes.length
        return full('trun', Buffer.concat([
          u32(count),
          ...(run.implicit
            ? []
            : [
                u32(offset),
              ]),
          ...(options.composition
            ? [
                u32(options.firstSampleFlags ?? 0x02000000),
              ]
            : options.firstSampleFlags === undefined
              ? []
              : [
                  u32(options.firstSampleFlags),
                ]),
          ...(!options.defaults || id === 9
            ? run.sizes.slice(0, count).map((size, index) => options.composition
                ? u32(id === 7
                    ? 3000
                    : 1024, size, index === 0
                    ? -3000
                    : 3000)
                : options.perSampleFlags === undefined
                  ? u32(size)
                  : u32(size, index === 0
                      ? options.perSampleFlags
                      : 0))
            : []),
        ]), (run.implicit ? 0 : 1) | (!options.defaults || id === 9
          ? 0x200
          : 0) | (options.composition
          ? 0x904
          : (options.firstSampleFlags === undefined
              ? 0
              : 4) | (options.perSampleFlags === undefined
              ? 0
              : 0x400)), options.composition ? 1 : 0)
      }),
    ]))
    return box('moof', Buffer.concat([
      full('mfhd', u32(42)),
      ...(options.video === false
        ? []
        : [
            traf(7, options.videoEmpty
              ? [
                  {
                    bytes: Buffer.alloc(0),
                    sizes: [],
                  },
                ]
              : video),
          ]),
      ...(options.audio === false
        ? []
        : [
            traf(9, options.audioEmpty
              ? [
                  {
                    bytes: Buffer.alloc(0),
                    sizes: [],
                  },
                ]
              : audio),
          ]),
    ]))
  }
  const moof = build(0)
  return Buffer.concat([
    anchor(),
    build(moof.length + 8),
    box('mdat', Buffer.concat([
      ...(options.video === false || options.videoEmpty
        ? []
        : video),
      ...(options.audio === false || options.audioEmpty
        ? []
        : audio),
    ].map(run => run.bytes))),
  ])
}

interface ReadBox { body: number, end: number, start: number, type: string }

function read(data: Buffer, from = 0, to = data.length): ReadBox[] {
  const found: ReadBox[] = []
  for (let at = from; at < to;) {
    const end = at + data.readUInt32BE(at)
    found.push({
      body: at + 8,
      end,
      start: at,
      type: data.toString('latin1', at + 4, at + 8),
    })
    at = end
  }
  return found
}

function only(found: readonly ReadBox[], type: string): ReadBox {
  const matches = found.filter(candidate => candidate.type === type)
  expect(matches.length).toBe(1)
  return matches[0]
}

function tracksIn(data: Buffer): ReadBox[] {
  const moov = only(read(data), 'moov')
  return read(data, moov.body, moov.end).filter(candidate => candidate.type === 'trak')
}

function runsIn(data: Buffer): { mdat: ReadBox, moof: ReadBox, runs: ReadBox[], traf: ReadBox } {
  const top = read(data)
  const moof = only(top, 'moof')
  const mdat = only(top, 'mdat')
  const traf = only(read(data, moof.body, moof.end), 'traf')
  return {
    mdat,
    moof,
    runs: read(data, traf.body, traf.end).filter(candidate => candidate.type === 'trun'),
    traf,
  }
}

describe('modernRecordingTrackSplitter', () => {
  it('should extract standalone track initialization without changing trak or decoder configuration', () => {
    const original = init()
    const saved = Buffer.from(original)
    const splitter = new ModernRecordingTrackSplitter(original)
    expect(splitter.tracks.map(track => [track.name, track.trackId, track.timescale])).toStrictEqual([
      ['video', 7, 90000],
      ['audio', 9, 16000],
    ])
    expect(splitter.tracks[1].channels).toBe(1)
    expect(splitter.tracks[0].defaultSampleFlags).toBe(0)
    expect(splitter.tracks[0].resolution).toStrictEqual({ height: 180, width: 320 })
    expect(splitter.tracks[0].codecs ?? '').toMatch(/^hvc1\./u)
    for (const [index, track] of splitter.tracks.entries()) {
      const ftyp = only(read(track.init), 'ftyp')
      expect(track.init.subarray(ftyp.body, ftyp.end).toString('latin1')).toBe('isom0000isomiso6cmfc')
      const standalone = tracksIn(track.init)
      expect(standalone.length).toBe(1)
      const source = tracksIn(original)[index]
      expect(track.init.subarray(standalone[0].start, standalone[0].end)).toStrictEqual(original.subarray(source.start, source.end))
      const movie = only(read(track.init), 'moov')
      const mvex = only(read(track.init, movie.body, movie.end), 'mvex')
      const trex = only(read(track.init, mvex.body, mvex.end), 'trex')
      expect(track.init.readUInt32BE(trex.body + 4)).toBe(track.trackId)
    }
    expect(original).toStrictEqual(saved)
  })

  it('should keep samples, large decode times, durations and the fragment\'s prft', () => {
    const original = fragment()
    const saved = Buffer.from(original)
    const split = new ModernRecordingTrackSplitter(init()).splitFragment(original)
    expect(split.map(track => [
      track.name,
      track.sampleCount,
      track.sampleBytes,
      track.durationTicks,
    ])).toStrictEqual([
      ['video', 3, 11, 9000n],
      ['audio', 2, 7, 2048n],
    ])
    expect(split[0].decodeTime).toBe(0x100000001n)
    expect(split[1].decodeTime).toBe(32000n)
    expect(split[0].seconds).toBe(0.1)
    expect(split[1].seconds).toBe(0.128)
    expect(split[0].producerReferences).toStrictEqual([
      { mediaTime: 4294967297n, ntpTimestamp: 17125906090418505636n, referenceTrackId: 7 },
    ])
    expect(split[1].producerReferences).toStrictEqual([
      { mediaTime: 32000n, ntpTimestamp: 17125701135185351290n, referenceTrackId: 9 },
    ])
    for (const track of split) {
      const { moof, mdat, runs } = runsIn(track.data)
      expect(track.data.subarray(mdat.body, mdat.end).toString()).toBe(track.name === 'video'
        ? 'abcdefghijk'
        : '1234567')
      let offset = mdat.body
      for (const run of runs) {
        expect(track.data.readInt32BE(run.body + 8)).toBe(offset - moof.start)
        const count = track.data.readUInt32BE(run.body + 4)
        for (let index = 0; index < count; index += 1) {
          offset += track.data.readUInt32BE(run.body + 12 + index * 4)
        }
      }
      expect(offset).toBe(mdat.end)
      expect(read(track.data).filter(candidate => candidate.type === 'prft').length).toBe(1)
    }
    expect(original).toStrictEqual(saved)
  })

  it('should resolve trex defaults and add explicit offsets to later implicit runs', () => {
    const splitter = new ModernRecordingTrackSplitter(init())
    const defaults = splitter.splitFragment(fragment({ defaults: true }))
    expect(defaults[0].sampleBytes).toBe(8)
    expect(defaults[0].durationTicks).toBe(6000n)
    const implicit = splitter.splitFragment(fragment({ implicit: true }))[0]
    const { runs, mdat, moof } = runsIn(implicit.data)
    expect(runs.length).toBe(2)
    expect(implicit.data.readUIntBE(runs[1].body + 1, 3) & 1).toBe(1)
    expect(implicit.data.readInt32BE(runs[1].body + 8)).toBe(mdat.body + 7 - moof.start)
    expect(implicit.data.subarray(mdat.body)).toStrictEqual(Buffer.from('abcdefghijk'))
  })

  function retime(data: Buffer, video: bigint, audio: bigint = 0n): Buffer {
    const changed = Buffer.from(data)
    const moof = only(read(changed), 'moof')
    for (const traf of read(changed, moof.body, moof.end).filter(box => box.type === 'traf')) {
      const children = read(changed, traf.body, traf.end)
      const tfhd = only(children, 'tfhd')
      const tfdt = only(children, 'tfdt')
      changed.writeBigUInt64BE(changed.readUInt32BE(tfhd.body + 4) === 7
        ? video
        : audio, tfdt.body + 4)
    }
    return changed
  }

  it('should retain default sample flags and resolve sync state through each ISO sample flag override', () => {
    const initialization = init(false)
    const movie = only(read(initialization), 'moov')
    const mvex = only(read(initialization, movie.body, movie.end), 'mvex')
    const trex = only(read(initialization, mvex.body, mvex.end), 'trex')
    initialization.writeUInt32BE(0x01010000, trex.body + 20)
    const splitter = new ModernRecordingTrackSplitter(initialization)
    expect(splitter.tracks[0].defaultSampleFlags).toBe(0x01010000)
    expect(splitter.splitFragment(fragment({ audio: false }))[0].startsWithSyncSample).toBe(false)
    expect(splitter.splitFragment(fragment({ audio: false, defaultSampleFlags: 0x02000000 }))[0].startsWithSyncSample).toBe(true)
    expect(splitter.splitFragment(fragment({ audio: false, defaultSampleFlags: 0x02000000, firstSampleFlags: 0x01010000 }))[0].startsWithSyncSample).toBe(false)
    expect(splitter.splitFragment(fragment({ audio: false, defaultSampleFlags: 0x01010000, firstSampleFlags: 0x02000000 }))[0].startsWithSyncSample).toBe(true)
    expect(splitter.splitFragment(fragment({ audio: false, perSampleFlags: 0x02000000 }))[0].startsWithSyncSample).toBe(true)
    expect(new ModernRecordingTrackSplitter(init(false)).splitFragment(fragment({ audio: false, perSampleFlags: 0x01000000 }))[0].startsWithSyncSample).toBe(false)
  })

  it('should split multiple fragment groups without changing samples, timing or local run offsets', () => {
    const first = retime(fragment(), 0n, 0n)
    const next = retime(fragment({ defaultSampleFlags: 0x01010000 }), 9000n, 2048n)
    const combined = Buffer.concat([first, next])
    const saved = Buffer.from(combined)
    const splitter = new ModernRecordingTrackSplitter(init())
    const separated = splitter.splitFragment(combined)
    expect(separated.map(track => [
      track.sampleCount,
      track.sampleBytes,
      track.durationTicks,
      track.decodeTime,
    ])).toStrictEqual([
      [6, 22, 18000n, 0n],
      [4, 14, 4096n, 0n],
    ])
    expect(separated[0].startsWithSyncSample).toBe(true)
    for (const track of separated) {
      const top = read(track.data)
      const mdats = top.filter(box => box.type === 'mdat')
      const moofs = top.filter(box => box.type === 'moof')
      expect(mdats.length).toBe(2)
      expect(moofs.length).toBe(2)
      expect(Buffer.concat(mdats.map(box => track.data.subarray(box.body, box.end))).toString()).toBe(track.name === 'video'
        ? 'abcdefghijkabcdefghijk'
        : '12345671234567')
      for (const [index, moof] of moofs.entries()) {
        const traf = only(read(track.data, moof.body, moof.end), 'traf')
        const runs = read(track.data, traf.body, traf.end).filter(box => box.type === 'trun')
        expect(track.data.readInt32BE(runs[0].body + 8) + moof.start).toBe(mdats[index].body)
      }
    }
    expect(combined).toStrictEqual(saved)
    expect(() => splitter.splitFragment(Buffer.concat([
      first,
      retime(next, 9001n, 2048n),
    ]))).toThrow(/discontinuous/u)
    expect(() => splitter.splitFragment(Buffer.concat([
      first,
      box('prft'),
    ]))).toThrow(ModernRecordingTrackError)
  })

  it('should carry the source prft across track timescales and NTP fraction boundaries', () => {
    const original = retime(fragment(), 112500n, 24000n)
    const prft = only(read(original), 'prft')
    original.writeBigUInt64BE((4000000000n << 32n) + 0xF0000000n, prft.body + 8)
    original.writeBigUInt64BE(90000n, prft.body + 16)
    const split = new ModernRecordingTrackSplitter(init()).splitFragment(original)
    expect(split[0].producerReferences).toStrictEqual([
      { mediaTime: 112500n, ntpTimestamp: (4000000001n << 32n) + 0x30000000n, referenceTrackId: 7 },
    ])
    expect(split[1].producerReferences).toStrictEqual([
      { mediaTime: 24000n, ntpTimestamp: (4000000001n << 32n) + 0x70000000n, referenceTrackId: 9 },
    ])
    for (const track of split) {
      const output = only(read(track.data), 'prft')
      expect(track.data.readUInt32BE(output.body + 4)).toBe(track.trackId)
      expect(track.data.readBigUInt64BE(output.body + 8)).toBe(track.producerReferences[0].ntpTimestamp)
      expect(track.data.readBigUInt64BE(output.body + 16)).toBe(track.decodeTime)
    }
    const absent = original.subarray(prft.end)
    expect(new ModernRecordingTrackSplitter(init()).splitFragment(absent).every(track => track.producerReferences.length === 0 && read(track.data).every(box => box.type !== 'prft'))).toBeTruthy()
    original.writeBigUInt64BE(0n, prft.body + 8)
    original.writeBigUInt64BE(9000000000n, prft.body + 16)
    expect(() => new ModernRecordingTrackSplitter(init()).splitFragment(original)).toThrow(/NTP bounds/u)
  })

  it('should read the source prft and let the hub\'s date replace it for every track', () => {
    const original = retime(fragment(), 112500n, 24000n)
    const prft = only(read(original), 'prft')
    original.writeBigUInt64BE((4000000000n << 32n) + 0xF0000000n, prft.body + 8)
    original.writeBigUInt64BE(90000n, prft.body + 16)
    expect(producerTimeOf(original)).toBe((4000000000n << 32n) + 0xF0000000n)
    expect(producerTimeOf(original.subarray(prft.end))).toBe(undefined)
    // the hub date names the first video decode time (1.25 s); audio's first
    // decode time is 1.5 s at 16 kHz, a quarter second later
    const hubDate = (4100000000n << 32n) + 0x40000000n
    const split = new ModernRecordingTrackSplitter(init()).splitFragment(original, hubDate)
    expect(split[0].producerReferences).toStrictEqual([
      { mediaTime: 112500n, ntpTimestamp: hubDate, referenceTrackId: 7 },
    ])
    expect(split[1].producerReferences).toStrictEqual([
      { mediaTime: 24000n, ntpTimestamp: hubDate + 0x40000000n, referenceTrackId: 9 },
    ])
    for (const track of split) {
      const output = only(read(track.data), 'prft')
      expect(track.data.readBigUInt64BE(output.body + 8)).toBe(track.producerReferences[0].ntpTimestamp)
    }
    // without a source anchor there is nowhere to write one
    expect(new ModernRecordingTrackSplitter(init()).splitFragment(original.subarray(prft.end), hubDate).every(track => track.producerReferences.length === 0)).toBeTruthy()
  })

  it('should date every track by the first video decode time when sound comes first', () => {
    const sound = retime(fragment({ video: false }), 0n, 24000n)
    // a video entry without samples, whose decode time dates nothing
    const soundBesideNoVideo = retime(fragment({ videoEmpty: true }), 0n, 24000n)
    const picture = retime(fragment({ audio: false }), 112500n)
    const hubDate = (4100000000n << 32n) + 0x40000000n
    for (const groups of [
      [sound, picture],
      [soundBesideNoVideo, picture],
      [picture, sound],
    ]) {
      const split = new ModernRecordingTrackSplitter(init()).splitFragment(Buffer.concat(groups), hubDate)
      expect(split.find(track => track.name === 'video')!.producerReferences).toStrictEqual([
        { mediaTime: 112500n, ntpTimestamp: hubDate, referenceTrackId: 7 },
      ])
      expect(split.find(track => track.name === 'audio')!.producerReferences).toStrictEqual([
        { mediaTime: 24000n, ntpTimestamp: hubDate + 0x40000000n, referenceTrackId: 9 },
      ])
    }
  })

  it('should prefer each track\'s own prft and read version 0 prft boxes inside moof', () => {
    const original = retime(fragment(), 90000n, 16000n)
    const firstAnchor = only(read(original), 'prft')
    original.writeBigUInt64BE(100n << 32n, firstAnchor.body + 8)
    original.writeBigUInt64BE(90000n, firstAnchor.body + 16)
    const audioAnchor = full('prft', Buffer.concat([
      u32(9),
      Buffer.from('000000c800000000', 'hex'),
      u32(16000),
    ]))
    const moof = only(read(original), 'moof')
    const nested = box('moof', Buffer.concat([
      audioAnchor,
      original.subarray(moof.body, moof.end),
    ]))
    const moved = Buffer.concat([
      original.subarray(0, moof.start),
      nested,
      original.subarray(moof.end),
    ])
    const writtenMovie = only(read(moved), 'moof')
    for (const traf of read(moved, writtenMovie.body, writtenMovie.end).filter(box => box.type === 'traf')) {
      for (const run of read(moved, traf.body, traf.end).filter(box => box.type === 'trun')) {
        moved.writeInt32BE(moved.readInt32BE(run.body + 8) + audioAnchor.length, run.body + 8)
      }
    }
    const output = new ModernRecordingTrackSplitter(init()).splitFragment(moved)
    expect(output[0].producerReferences).toStrictEqual([
      { mediaTime: 90000n, ntpTimestamp: 100n << 32n, referenceTrackId: 7 },
    ])
    expect(output[1].producerReferences).toStrictEqual([
      { mediaTime: 16000n, ntpTimestamp: 200n << 32n, referenceTrackId: 9 },
    ])
    for (const track of output) {
      const movie = only(read(track.data), 'moof')
      const refs = [
        ...read(track.data),
        ...read(track.data, movie.body, movie.end),
      ].filter(box => box.type === 'prft')
      expect(refs.length).toBe(1)
      expect(track.data[refs[0].body]).toBe(1)
      expect(track.data.readUInt32BE(refs[0].body + 4)).toBe(track.trackId)
    }
  })

  it('should keep existing CMAF brands unique and reject malformed brands, channels and decode overflow', () => {
    const original = init()
    const ftyp = only(read(original), 'ftyp')
    const alreadyCmaf = Buffer.concat([
      box('ftyp', Buffer.from('iso60000iso6cmfc')),
      original.subarray(ftyp.end),
    ])
    for (const track of new ModernRecordingTrackSplitter(alreadyCmaf).tracks) {
      const type = only(read(track.init), 'ftyp')
      expect(track.init.subarray(type.body, type.end).toString()).toBe('iso60000iso6cmfc')
    }
    expect(() => new ModernRecordingTrackSplitter(Buffer.concat([
      box('ftyp', Buffer.from('iso60000x')),
      original.subarray(ftyp.end),
    ]))).toThrow(/brands/u)
    const malformedAudio = Buffer.from(original)
    const configuration = malformedAudio.indexOf(Buffer.from([0x05, 0x02, 0x14, 0x08]))
    expect(configuration >= 0).toBeTruthy()
    malformedAudio[configuration + 3] = 0
    expect(() => new ModernRecordingTrackSplitter(malformedAudio)).toThrow(/channel/u)
    expect(() => new ModernRecordingTrackSplitter(init()).splitFragment(retime(fragment(), (1n << 64n) - 1n, 0n))).toThrow(/uint64/u)
  })

  it('should refuse samples without a usable duration before emitting zero-length playlist media', () => {
    const initialization = init(false)
    const movie = only(read(initialization), 'moov')
    const mvex = only(read(initialization, movie.body, movie.end), 'mvex')
    const trex = only(read(initialization, mvex.body, mvex.end), 'trex')
    initialization.writeUInt32BE(0, trex.body + 12)
    expect(() => new ModernRecordingTrackSplitter(initialization).splitFragment(fragment({ audio: false }))).toThrow(ModernRecordingTrackError)
  })

  it('should preserve signed composition offsets, sample durations, flags and decode-time boxes verbatim', () => {
    const original = fragment({ composition: true })
    const originalMoof = only(read(original), 'moof')
    const originalTrafs = read(original, originalMoof.body, originalMoof.end).filter(candidate => candidate.type === 'traf')
    const result = new ModernRecordingTrackSplitter(init()).splitFragment(original)
    for (const [index, split] of result.entries()) {
      const sourceChildren = read(original, originalTrafs[index].body, originalTrafs[index].end)
      const { traf, runs } = runsIn(split.data)
      const destinationChildren = read(split.data, traf.body, traf.end)
      for (const type of ['tfhd', 'tfdt']) {
        const source = only(sourceChildren, type)
        const destination = only(destinationChildren, type)
        expect(split.data.subarray(destination.start, destination.end)).toStrictEqual(original.subarray(source.start, source.end))
      }
      const sourceRuns = sourceChildren.filter(candidate => candidate.type === 'trun')
      for (const [runIndex, run] of runs.entries()) {
        const source = sourceRuns[runIndex]
        expect(split.data.subarray(run.body, run.body + 8)).toStrictEqual(original.subarray(source.body, source.body + 8))
        expect(split.data.subarray(run.body + 12, run.end)).toStrictEqual(original.subarray(source.body + 12, source.end))
      }
    }
  })

  it('should support video only and audio absent or empty in a final fragment', () => {
    expect(new ModernRecordingTrackSplitter(init(false)).tracks.length).toBe(1)
    expect(new ModernRecordingTrackSplitter(init(false)).splitFragment(fragment({ audio: false })).length).toBe(1)
    const splitter = new ModernRecordingTrackSplitter(init())
    expect(splitter.splitFragment(fragment({ audio: false })).length).toBe(1)
    expect(splitter.splitFragment(fragment({ audioEmpty: true })).length).toBe(1)
  })

  it('should refuse unsupported track dependencies, offset models, indexes and malformed data', () => {
    const splitter = new ModernRecordingTrackSplitter(init())
    const valid = fragment()
    const moof = only(read(valid), 'moof')
    const firstTraf = read(valid, moof.body, moof.end).find(candidate => candidate.type === 'traf') as ReadBox
    const firstTfhd = only(read(valid, firstTraf.body, firstTraf.end), 'tfhd')
    const noBase = Buffer.from(valid)
    noBase.writeUIntBE(0, firstTfhd.body + 1, 3)
    expect(() => splitter.splitFragment(noBase)).toThrow(ModernRecordingTrackError)
    const unknownTrack = Buffer.from(valid)
    unknownTrack.writeUInt32BE(100, firstTfhd.body + 4)
    expect(() => splitter.splitFragment(unknownTrack)).toThrow(ModernRecordingTrackError)
    expect(() => splitter.splitFragment(Buffer.concat([
      box('sidx'),
      valid,
    ]))).toThrow(ModernRecordingTrackError)
    expect(() => splitter.splitFragment(valid.subarray(0, -1))).toThrow(ModernRecordingTrackError)
    expect(() => splitter.splitFragment(Buffer.alloc(8))).toThrow(ModernRecordingTrackError)
    expect(() => new ModernRecordingTrackSplitter(Buffer.concat([
      init(),
      Buffer.from([1]),
    ]))).toThrow(ModernRecordingTrackError)
    expect(() => new ModernRecordingTrackSplitter(Buffer.concat([
      init(),
      box('pssh'),
    ]))).toThrow(ModernRecordingTrackError)
    expect(() => new ModernRecordingTrackSplitter(init(true, true))).toThrow(ModernRecordingTrackError)
  })

  it('should refuse overlapping runs and sample counts that do not describe the complete mdat', () => {
    const splitter = new ModernRecordingTrackSplitter(init())
    const valid = fragment()
    const moof = only(read(valid), 'moof')
    const trafs = read(valid, moof.body, moof.end).filter(candidate => candidate.type === 'traf')
    const videoRun = read(valid, trafs[0].body, trafs[0].end).find(candidate => candidate.type === 'trun') as ReadBox
    const audioRun = only(read(valid, trafs[1].body, trafs[1].end), 'trun')
    const overlap = Buffer.from(valid)
    overlap.writeInt32BE(valid.readInt32BE(videoRun.body + 8), audioRun.body + 8)
    expect(() => splitter.splitFragment(overlap)).toThrow(/overlapping/u)
    const hole = Buffer.from(valid)
    hole.writeUInt32BE(3, videoRun.body + 12)
    expect(() => splitter.splitFragment(hole)).toThrow(ModernRecordingTrackError)
    const excessive = Buffer.from(valid)
    excessive.writeUInt32BE(65537, videoRun.body + 4)
    expect(() => splitter.splitFragment(excessive)).toThrow(ModernRecordingTrackError)
  })
})
