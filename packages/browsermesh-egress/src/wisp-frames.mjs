/**
 * wisp-frames.mjs -- how a Wisp frame travels on an egress stream (a 4-byte length, then the frame), and the protocol's close
 * reasons. The frames themselves are the shared core's (`@johnhenry/wsh/wisp`).
 */
import { EgressError } from './errors.mjs'

/** Close reasons, as the protocol numbers them. */
export const WISP_CLOSE = Object.freeze({
  Unknown: 0x01,
  Voluntary: 0x02,
  NetworkError: 0x03,
  IncompatibleExtensions: 0x04,
  InvalidInfo: 0x41,
  UnreachableHost: 0x42,
  NoResponse: 0x43,
  ConnRefused: 0x44,
  TransferTimeout: 0x47,
  HostBlocked: 0x48,
  ConnThrottled: 0x49,
  ClientError: 0x81,
})

/** One frame as it travels on an egress stream: a 4-byte big-endian length, then the frame. */
export function encodeLengthPrefixed(frameBytes) {
  const out = new Uint8Array(4 + frameBytes.byteLength)
  new DataView(out.buffer).setUint32(0, frameBytes.byteLength, false)
  out.set(frameBytes, 4)
  return out
}

/**
 * Cuts a stream's chunks into frames: a chunk may hold several, part of one, or a frame split across chunks. A length of 0 or
 * above `max` throws `EgressError('bad-request')` (the caller ends the session `bad-frame`). At most one frame is held between calls.
 * @returns {{ push(chunk: Uint8Array): Uint8Array[], pending(): number }}
 */
export function createLengthPrefixedReader(max) {
  let held = new Uint8Array(0)
  return {
    push(chunk) {
      let buf = chunk
      if (held.byteLength) { buf = new Uint8Array(held.byteLength + chunk.byteLength); buf.set(held); buf.set(chunk, held.byteLength) }
      const out = []
      let at = 0
      while (buf.byteLength - at >= 4) {
        const len = new DataView(buf.buffer, buf.byteOffset + at, 4).getUint32(0, false)
        if (len === 0 || len > max) throw new EgressError('bad-request', `A Wisp frame of ${len} bytes: frames are 1 to ${max} bytes.`)
        if (buf.byteLength - at - 4 < len) break
        out.push(buf.slice(at + 4, at + 4 + len))
        at += 4 + len
      }
      held = buf.slice(at)
      return out
    },
    pending: () => held.byteLength,
  }
}
