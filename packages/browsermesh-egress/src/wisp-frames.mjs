/**
 * wisp-frames.mjs -- the Wisp protocol's frames (https://github.com/MercuryWorkshop/wisp-protocol, versions 1 and 2), and the
 * 4-byte length prefix that carries one frame on an egress stream.
 *
 * Written from the protocol's specification: no code of any implementation is in it. Its interoperability is tested against
 * `@mercuryworkshop/wisp-js` (a development dependency only), whose client talks to this provider in the tests. When the shared
 * Wisp core (`@johnhenry/wsh/wisp`) ships, it brings its codec and this file goes.
 *
 * A frame is `type (u8) | stream id (u32, little-endian) | payload`:
 *   CONNECT  0x01  stream type (u8: 0x01 TCP, 0x02 UDP) | port (u16 LE) | host (UTF-8, the rest)
 *   DATA     0x02  the bytes
 *   CONTINUE 0x03  frames the receiver may still send on that stream (u32 LE)
 *   CLOSE    0x04  reason (u8)
 *   INFO     0x05  version 2 only: major (u8) | minor (u8) | extensions, each id (u8) | length (u32 LE) | payload
 */
import { EgressError } from './errors.mjs'

export const WISP_TYPE = Object.freeze({ CONNECT: 0x01, DATA: 0x02, CONTINUE: 0x03, CLOSE: 0x04, INFO: 0x05 })
export const WISP_STREAM = Object.freeze({ TCP: 0x01, UDP: 0x02 })
/** The UDP extension's id (version 2): offered only when the effective rules turn UDP on and the provider can dial UDP. */
export const WISP_EXTENSION_UDP = 0x01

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

const HEADER = 5
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

function frame(type, streamId, payloadLength) {
  const out = new Uint8Array(HEADER + payloadLength)
  const view = new DataView(out.buffer)
  view.setUint8(0, type)
  view.setUint32(1, streamId >>> 0, true)
  return { out, view }
}

export function encodeConnect(streamId, streamType, port, host) {
  const name = encoder.encode(host)
  const { out, view } = frame(WISP_TYPE.CONNECT, streamId, 3 + name.byteLength)
  view.setUint8(5, streamType)
  view.setUint16(6, port, true)
  out.set(name, 8)
  return out
}

export function encodeData(streamId, bytes) {
  const { out } = frame(WISP_TYPE.DATA, streamId, bytes.byteLength)
  out.set(bytes, HEADER)
  return out
}

export function encodeContinue(streamId, remaining) {
  const { out, view } = frame(WISP_TYPE.CONTINUE, streamId, 4)
  view.setUint32(5, remaining >>> 0, true)
  return out
}

export function encodeClose(streamId, reason) {
  const { out, view } = frame(WISP_TYPE.CLOSE, streamId, 1)
  view.setUint8(5, reason)
  return out
}

/** @param {Array<{ id: number, payload?: Uint8Array }>} extensions */
export function encodeInfo(major, minor, extensions = []) {
  const size = extensions.reduce((n, e) => n + 5 + (e.payload?.byteLength ?? 0), 0)
  const { out, view } = frame(WISP_TYPE.INFO, 0, 2 + size)
  view.setUint8(5, major)
  view.setUint8(6, minor)
  let at = 7
  for (const e of extensions) {
    const payload = e.payload ?? new Uint8Array(0)
    view.setUint8(at, e.id)
    view.setUint32(at + 1, payload.byteLength, true)
    out.set(payload, at + 5)
    at += 5 + payload.byteLength
  }
  return out
}

const bad = (why) => new EgressError('bad-request', `Not a Wisp frame: ${why}.`)

/**
 * One frame, parsed. Throws `EgressError('bad-request')` for a frame that is too short, of an unknown type, or whose payload
 * does not fit its type. The DATA payload is a view into `bytes` (no copy).
 * @returns {{ type: number, streamId: number, streamType?: number, port?: number, host?: string, data?: Uint8Array, remaining?: number, reason?: number, major?: number, minor?: number, extensions?: Array<{ id: number, payload: Uint8Array }> }}
 */
export function parseFrame(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < HEADER) throw bad('shorter than its header')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const type = view.getUint8(0)
  const streamId = view.getUint32(1, true)
  const size = bytes.byteLength - HEADER
  switch (type) {
    case WISP_TYPE.CONNECT: {
      if (size < 3) throw bad('a CONNECT without a stream type and a port')
      let host
      try { host = decoder.decode(bytes.subarray(8)) } catch { throw bad('a host that is not UTF-8') }
      return { type, streamId, streamType: view.getUint8(5), port: view.getUint16(6, true), host }
    }
    case WISP_TYPE.DATA:
      return { type, streamId, data: bytes.subarray(HEADER) }
    case WISP_TYPE.CONTINUE:
      if (size !== 4) throw bad('a CONTINUE that is not four bytes')
      return { type, streamId, remaining: view.getUint32(5, true) }
    case WISP_TYPE.CLOSE:
      if (size !== 1) throw bad('a CLOSE that is not one byte')
      return { type, streamId, reason: view.getUint8(5) }
    case WISP_TYPE.INFO: {
      if (size < 2) throw bad('an INFO without a version')
      const extensions = []
      let at = 7
      while (at < bytes.byteLength) {
        if (bytes.byteLength - at < 5) throw bad('an INFO extension cut short')
        const id = view.getUint8(at)
        const length = view.getUint32(at + 1, true)
        if (bytes.byteLength - at - 5 < length) throw bad('an INFO extension longer than the frame')
        extensions.push({ id, payload: bytes.slice(at + 5, at + 5 + length) })
        at += 5 + length
      }
      return { type, streamId, major: view.getUint8(5), minor: view.getUint8(6), extensions }
    }
    default:
      throw bad(`type 0x${type.toString(16)}`)
  }
}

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
