/**
 * The `CODECS` attribute of an HLS variant, read from the fMP4 initialization
 * segment it describes rather than from configuration. A recording copies the
 * camera's own video, and a `CODECS` string that disagrees with the stream may be
 * refused. RFC 6381 names the forms, ISO/IEC 14496-15 Annex E the HEVC one.
 *
 * - `avc1.PPCCLL` from `avcC`, with the profile, compatibility and level bytes in hex.
 * - `hvc1.<space><profile>.<compatibility>.<tier><level>.<constraints>` from
 *   `hvcC`, with the compatibility flags bit-reversed in hex, the level in decimal,
 *   and the six constraint bytes in hex with trailing zero bytes dropped.
 * - `mp4a.40.<object type>` from `esds`, for AAC.
 *
 * `undefined` when the segment says nothing usable, and the attribute is then omitted.
 */

import type { Buffer } from 'node:buffer'

const HEADER_BYTES = 8
/**
 * Bounds a malformed segment's nesting, which is never deeper than this in fMP4.
 */
const MAX_DEPTH = 12
/**
 * The boxes between the file and the sample descriptions.
 */
const CONTAINERS = new Set(['mdia', 'minf', 'moov', 'stbl', 'trak'])

/**
 * A `VisualSampleEntry`'s fixed fields, after which its child boxes begin.
 */
const VISUAL_ENTRY_BYTES = 86
/**
 * Where a `VisualSampleEntry` states its width, then its height.
 */
const VISUAL_SIZE_OFFSET = 32
const VISUAL_ENTRIES = new Set(['avc1', 'avc3', 'hev1', 'hvc1'])

/**
 * An `AudioSampleEntry`'s fixed fields, likewise.
 */
const AUDIO_ENTRY_BYTES = 36
const HEVC_SPACES = ['', 'A', 'B', 'C']

/**
 * The RFC 6381 codecs string of an initialization segment's tracks, for the multivariant
 * playlist, for those whose sample entry it understands, or `undefined` when it understands none.
 */
export function codecsOf(init: Buffer): string | undefined {
  const codecs: string[] = []
  walk(init, 0, init.length, 0, (type, start, end) => {
    if (type !== 'stsd' || start + 8 > end) {
      return
    }
    // version and flags, then the entry count, then the entries themselves
    let offset = start + 8
    while (offset + HEADER_BYTES <= end) {
      const size = init.readUInt32BE(offset)
      if (size < HEADER_BYTES || offset + size > end) {
        return
      }
      const entry = init.toString('latin1', offset + 4, offset + 8)
      const said = sampleEntryCodec(init, entry, offset, offset + size)
      if (said !== undefined) {
        codecs.push(said)
      }
      offset += size
    }
  })
  return codecs.length === 0
    ? undefined
    : codecs.join(',')
}

/**
 * The variant's `RESOLUTION`, the first video sample entry's size, which need not be one a tier names.
 */
export function resolutionOf(init: Buffer): { height: number, width: number } | undefined {
  let found: { height: number, width: number } | undefined
  walk(init, 0, init.length, 0, (type, start, end) => {
    if (found !== undefined || type !== 'stsd') {
      return
    }
    let offset = start + 8
    while (offset + HEADER_BYTES <= end) {
      const size = init.readUInt32BE(offset)
      if (size < HEADER_BYTES || offset + size > end) {
        return
      }
      const entry = init.toString('latin1', offset + 4, offset + 8)
      if (VISUAL_ENTRIES.has(entry) && size >= VISUAL_ENTRY_BYTES) {
        // header, the reserved and reference fields, then sixteen predefined
        // and reserved bytes before the size
        const width = init.readUInt16BE(offset + VISUAL_SIZE_OFFSET)
        const height = init.readUInt16BE(offset + VISUAL_SIZE_OFFSET + 2)
        if (width > 0 && height > 0) {
          found = { height, width }
        }
        return
      }
      offset += size
    }
  })
  return found
}

function sampleEntryCodec(data: Buffer, entry: string, start: number, end: number): string | undefined {
  if (entry === 'avc1' || entry === 'avc3') {
    const avcC = childBox(data, start + VISUAL_ENTRY_BYTES, end, 'avcC')
    if (avcC === undefined || avcC.start + 4 > avcC.end) {
      return undefined
    }
    return `${entry}.${hex2(data[avcC.start + 1])}${hex2(data[avcC.start + 2])}${hex2(data[avcC.start + 3])}`
  }
  if (entry === 'hvc1' || entry === 'hev1') {
    const hvcC = childBox(data, start + VISUAL_ENTRY_BYTES, end, 'hvcC')
    if (hvcC === undefined || hvcC.start + 13 > hvcC.end) {
      return undefined
    }
    return hevcCodec(data, entry, hvcC.start)
  }
  if (entry === 'mp4a') {
    const esds = childBox(data, start + AUDIO_ENTRY_BYTES, end, 'esds')
    return esds === undefined
      ? undefined
      : aacCodec(data, esds.start + 4, esds.end)
  }
  return undefined
}

function hevcCodec(data: Buffer, entry: string, at: number): string {
  const first = data[at + 1] ?? 0
  const space = HEVC_SPACES[first >> 6] ?? ''
  const tier = (first & 0x20) === 0
    ? 'L'
    : 'H'
  const profile = first & 0x1F
  const compatibility = reverseBits32(data.readUInt32BE(at + 2))
  const level = data[at + 12] ?? 0
  const constraints = [
    ...data.subarray(at + 6, at + 12),
  ]
  while (constraints.length > 0 && constraints[constraints.length - 1] === 0) {
    constraints.pop()
  }
  const tail = constraints.map(byte => `.${byte.toString(16).toUpperCase()}`).join('')
  return `${entry}.${space}${String(profile)}.${compatibility.toString(16).toUpperCase()}.${tier}${String(level)}${tail}`
}

/**
 * `mp4a.40.<audio object type>` from an `ES_Descriptor`, or `undefined` for
 * anything that is not MPEG-4 audio.
 */
function aacCodec(data: Buffer, start: number, end: number): string | undefined {
  const es = descriptor(data, start, end, 0x03)
  if (es === undefined) {
    return undefined
  }
  // ES_ID, then a flags byte whose top three bits add optional fields
  const flags = data[es.start + 2] ?? 0
  let offset = es.start + 3
  if ((flags & 0x80) !== 0) {
    offset += 2
  }
  if ((flags & 0x40) !== 0) {
    offset += 1 + (data[offset] ?? 0)
  }
  if ((flags & 0x20) !== 0) {
    offset += 2
  }
  const config = descriptor(data, offset, es.end, 0x04)
  if (config === undefined) {
    return undefined
  }
  const objectType = data[config.start] ?? 0
  if (objectType !== 0x40) {
    return undefined
  }
  // object type, stream type, buffer size (3), maximum and average bit rate (4 each)
  const specific = descriptor(data, config.start + 13, config.end, 0x05)
  if (specific === undefined || specific.start >= specific.end) {
    return undefined
  }
  return `mp4a.40.${String((data[specific.start] ?? 0) >> 3)}`
}

/**
 * One MPEG-4 descriptor with the given tag at `start`, with its expandable size.
 */
function descriptor(data: Buffer, start: number, end: number, tag: number): { end: number, start: number } | undefined {
  if (start >= end || data[start] !== tag) {
    return undefined
  }
  let size = 0
  let offset = start + 1
  for (let byte = 0; byte < 4 && offset < end; byte += 1) {
    const value = data[offset] ?? 0
    offset += 1
    size = (size << 7) | (value & 0x7F)
    if ((value & 0x80) === 0) {
      break
    }
  }
  return offset + size <= end
    ? { end: offset + size, start: offset }
    : undefined
}

function childBox(data: Buffer, start: number, end: number, wanted: string): { end: number, start: number } | undefined {
  let offset = start
  while (offset + HEADER_BYTES <= end) {
    const size = data.readUInt32BE(offset)
    if (size < HEADER_BYTES || offset + size > end) {
      return undefined
    }
    if (data.toString('latin1', offset + 4, offset + 8) === wanted) {
      return { end: offset + size, start: offset + HEADER_BYTES }
    }
    offset += size
  }
  return undefined
}

function walk(
  data: Buffer,
  start: number,
  end: number,
  depth: number,
  visit: (type: string, bodyStart: number, bodyEnd: number) => void,
): void {
  if (depth >= MAX_DEPTH) {
    return
  }
  let offset = start
  while (offset + HEADER_BYTES <= end) {
    const size = data.readUInt32BE(offset)
    if (size < HEADER_BYTES || offset + size > end) {
      return
    }
    const type = data.toString('latin1', offset + 4, offset + 8)
    visit(type, offset + HEADER_BYTES, offset + size)
    if (CONTAINERS.has(type)) {
      walk(data, offset + HEADER_BYTES, offset + size, depth + 1, visit)
    }
    offset += size
  }
}

function reverseBits32(value: number): number {
  let reversed = 0
  for (let bit = 0; bit < 32; bit += 1) {
    reversed = (reversed * 2) + ((value >>> bit) & 1)
  }
  return reversed
}

function hex2(value: number | undefined): string {
  return (value ?? 0).toString(16).toUpperCase().padStart(2, '0')
}
