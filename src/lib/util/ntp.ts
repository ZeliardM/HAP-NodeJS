/**
 * NTP 64-bit timestamps (RFC 5905 §6), with the seconds since 1900 in the high 32 bits
 * and the fraction in the low 32. Kept as bigint throughout, because a JavaScript number
 * cannot hold the whole value, and the fraction is what separates samples.
 */

/**
 * One second in NTP fixed point.
 */
export const NTP_SECOND = 1n << 32n

/**
 * Seconds from the NTP epoch, 1900, to the Unix one.
 */
const NTP_UNIX_OFFSET_SECONDS = 2_208_988_800n

/**
 * Converts an NTP time to a date, or `undefined` when it carries none.
 */
export function ntpToDate(ntp: bigint | undefined): Date | undefined {
  if (ntp === undefined || ntp < NTP_SECOND) {
    return undefined
  }
  const seconds = (ntp >> 32n) - NTP_UNIX_OFFSET_SECONDS
  const milliseconds = ((ntp & 0xFFFFFFFFn) * 1000n) >> 32n
  const date = new Date(Number(seconds * 1000n + milliseconds))
  return Number.isFinite(date.getTime())
    ? date
    : undefined
}

/**
 * A media duration in a track's ticks, as an NTP interval. Truncated, never rounded up.
 */
export function ticksToNTP(ticks: bigint, timescale: number): bigint {
  return (ticks * NTP_SECOND) / BigInt(timescale)
}

/**
 * An NTP interval in milliseconds, for diagnostics only.
 */
export function ntpMilliseconds(interval: bigint): number {
  return Number((interval * 1_000_000n) / NTP_SECOND) / 1000
}
