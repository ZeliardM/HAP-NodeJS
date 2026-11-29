/**
 * Fixed transcripts for the combined ingest profile: the request shape the hub expects, with the key, sensor and date
 * tags the Home app reads.
 */

import { Buffer } from 'node:buffer'

import { describe, expect, it } from 'vitest'

import { readPlaylist } from '../../../test-utils/modernHomeApp.js'
import { codecsOf, resolutionOf } from './ModernRecordingCodecs.js'
import { mediaPlaylist, multivariantPlaylist } from './ModernRecordingPlaylists.js'

const SESSION = { keyUri: 'hksv3:14000.key', sealedTimestamp: 'c2VhbGVk', sensorUUID: '0E1A6D2C-7B0E-4F43-9C9B-1D2E3F405162' }
const SESSION_LINES = [
  '#EXT-X-SESSION-KEY:METHOD=AES-256-GCM,URI="hksv3:14000.key"',
  '#EXT-X-SESSION-DATA:DATA-ID="com.apple.homekit.sensor-id",VALUE="0E1A6D2C-7B0E-4F43-9C9B-1D2E3F405162"',
  '#EXT-X-SESSION-DATA:DATA-ID="com.apple.encrypted-datetime.timestamp",VALUE="c2VhbGVk"',
]

describe('combined-profile HLS playlists', () => {
  it('should match the fixed audio/video master transcript including session metadata, measured rates and real channels', () => {
    expect(multivariantPlaylist({
      audio: { channels: 2, mediaUri: 'audio1/index.m3u8' },
      averageBandwidth: 1234.1,
      bandwidth: 2000.2,
      codecs: 'avc1.640028,mp4a.40.2',
      mediaUri: 'high/index.m3u8',
      resolution: { width: 1920, height: 1080 },
      session: SESSION,
    })).toBe([
      '#EXTM3U',
      '#EXT-X-VERSION:11',
      '#EXT-X-INDEPENDENT-SEGMENTS',
      ...SESSION_LINES,
      '',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Camera Audio",DEFAULT=YES,CHANNELS="2",URI="audio1/index.m3u8"',
      '',
      '#EXT-X-STREAM-INF:BANDWIDTH=2001,AVERAGE-BANDWIDTH=1235,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud"',
      'high/index.m3u8',
      '',
    ].join('\n'))
  })

  it('should match a video-only master without inventing an audio rendition', () => {
    expect(multivariantPlaylist({
      averageBandwidth: 1,
      bandwidth: 2,
      codecs: 'hvc1.1.6.L93.B0',
      mediaUri: 'high/index.m3u8',
      session: SESSION,
    })).toBe([
      '#EXTM3U',
      '#EXT-X-VERSION:11',
      '#EXT-X-INDEPENDENT-SEGMENTS',
      ...SESSION_LINES,
      '',
      '#EXT-X-STREAM-INF:BANDWIDTH=2,AVERAGE-BANDWIDTH=1,CODECS="hvc1.1.6.L93.B0"',
      'high/index.m3u8',
      '',
    ].join('\n'))
  })

  it('should parse with an independent reader: the session key and both session data entries are well-formed attributes', () => {
    const master = readPlaylist(multivariantPlaylist({
      averageBandwidth: 1,
      bandwidth: 1,
      codecs: 'avc1.1',
      mediaUri: 'high/index.m3u8',
      session: SESSION,
    }))
    const tags = master.lines.filter(line => typeof line !== 'string')
    const key = tags.find(tag => tag.name === 'EXT-X-SESSION-KEY')
    expect(key?.attributes.get('METHOD')).toBe('AES-256-GCM')
    expect(key?.attributes.get('URI')).toBe('hksv3:14000.key')
    const data = tags.filter(tag => tag.name === 'EXT-X-SESSION-DATA').map(tag => [
      tag.attributes.get('DATA-ID'),
      tag.attributes.get('VALUE'),
    ])
    expect(data).toStrictEqual([
      ['com.apple.homekit.sensor-id', SESSION.sensorUUID],
      ['com.apple.encrypted-datetime.timestamp', SESSION.sealedTimestamp],
    ])
  })

  it('should match opening EVENT and final ENDLIST transcripts with the key before the map, five decimals and the first segment sequence number', () => {
    const common = [
      '#EXTM3U',
      '#EXT-X-VERSION:11',
      '#EXT-X-TARGETDURATION:5',
      '#EXT-X-MEDIA-SEQUENCE:1001',
      '#EXT-X-PLAYLIST-TYPE:EVENT',
      '#EXT-X-INDEPENDENT-SEGMENTS',
      '#EXT-X-KEY:METHOD=AES-256-GCM,URI="hksv3:14000.key"',
      '#EXT-X-MAP:URI="high.init"',
    ]
    expect(mediaPlaylist({
      ended: false,
      initUri: 'high.init',
      keyUri: SESSION.keyUri,
      mediaSequence: 1001,
      segments: [],
      targetDuration: 5,
    })).toBe([...common, ''].join('\n'))
    expect(mediaPlaylist({
      ended: true,
      initUri: 'high.init',
      keyUri: SESSION.keyUri,
      mediaSequence: 1001,
      segments: [
        { seconds: 3.123456, uri: 'segment_1001.m4s' },
        { seconds: 4.001, uri: 'segment_1002.m4s' },
      ],
      targetDuration: 5,
    })).toBe([
      ...common,
      '#EXTINF:3.12346,',
      'segment_1001.m4s',
      '#EXTINF:4.00100,',
      'segment_1002.m4s',
      '#EXT-X-ENDLIST',
      '',
    ].join('\n'))
  })

  it('should check the rounded EXTINF against the fixed target', () => {
    const input = {
      ended: true,
      initUri: 'high.init',
      keyUri: SESSION.keyUri,
      mediaSequence: 1001,
      targetDuration: 3,
    }
    expect(mediaPlaylist({
      ...input,
      segments: [
        { seconds: 3.49999, uri: 'segment_1001.m4s' },
      ],
    })).toContain('#EXT-X-TARGETDURATION:3\n')
    expect(() => mediaPlaylist({
      ...input,
      segments: [
        { seconds: 3.499999, uri: 'segment_1001.m4s' },
      ],
    })).toThrow('A media segment exceeds the HLS target duration')
  })

  it('should reject strings which can escape a quoted HLS attribute', () => {
    for (const invalid of [
      '',
      'bad"quote',
      'line\nfeed',
      'return\r',
    ]) {
      expect(() => mediaPlaylist({
        ended: false,
        initUri: invalid,
        keyUri: SESSION.keyUri,
        mediaSequence: 1001,
        segments: [],
        targetDuration: 1,
      })).toThrow(/Invalid HLS/)
      expect(() => mediaPlaylist({
        ended: false,
        initUri: 'i',
        keyUri: invalid,
        mediaSequence: 1001,
        segments: [],
        targetDuration: 1,
      })).toThrow(/Invalid HLS/)
      expect(() => multivariantPlaylist({
        audio: { mediaUri: invalid },
        averageBandwidth: 1,
        bandwidth: 1,
        codecs: 'avc1.1',
        mediaUri: 'v',
        session: SESSION,
      })).toThrow(/Invalid HLS/)
      expect(() => multivariantPlaylist({
        averageBandwidth: 1,
        bandwidth: 1,
        codecs: 'avc1.1',
        mediaUri: 'v',
        session: { ...SESSION, sensorUUID: invalid },
      })).toThrow(/Invalid HLS/)
    }
  })
})

describe('the CODECS string, from hand-built sample descriptions', () => {
  /**
   * A box: 32-bit size, type, body.
   */
  function box(type: string, ...body: Buffer[]): Buffer {
    const content = Buffer.concat(body)
    const header = Buffer.alloc(8)
    header.writeUInt32BE(8 + content.length, 0)
    header.write(type, 4, 'latin1')
    return Buffer.concat([header, content])
  }

  function init(entry: Buffer): Buffer {
    const stsd = box('stsd', Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), entry)
    return box('moov', box('trak', box('mdia', box('minf', box('stbl', stsd)))))
  }

  it('should read avc1 as profile, compatibility and level', () => {
    const avcC = box('avcC', Buffer.from([1, 0x64, 0x00, 0x1F, 0xFF]))
    expect(codecsOf(init(box('avc1', Buffer.alloc(78), avcC)))).toBe('avc1.64001F')
  })

  it('should read hvc1 with its compatibility flags reversed and trailing zero constraints dropped', () => {
    // main profile, tier L, compatibility flags 1 and 2, constraint 0xB0, level 3.1 (93)
    const hvcC = box('hvcC', Buffer.from([
      1,
      0x01,
      0x60,
      0x00,
      0x00,
      0x00,
      0xB0,
      0,
      0,
      0,
      0,
      0,
      93,
    ]), Buffer.alloc(10))
    expect(codecsOf(init(box('hvc1', Buffer.alloc(78), hvcC)))).toBe('hvc1.1.6.L93.B0')
  })

  it('should say nothing for a segment with no sample description', () => {
    expect(codecsOf(Buffer.alloc(0))).toBe(undefined)
    expect(resolutionOf(Buffer.alloc(0))).toBe(undefined)
  })

  it('should read the resolution the video sample entry states, not a tier\'s', () => {
    const visual = Buffer.alloc(78)
    visual.writeUInt16BE(1920, 24)
    visual.writeUInt16BE(1072, 26)
    const avcC = box('avcC', Buffer.from([1, 0x64, 0x00, 0x28, 0xFF]))
    expect(resolutionOf(init(box('avc1', visual, avcC)))).toStrictEqual({ height: 1072, width: 1920 })
  })
})
