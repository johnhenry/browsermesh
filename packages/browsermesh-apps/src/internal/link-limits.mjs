/**
 * How large one message between two peers may be, and what follows from it
 * for the pieces `CloudStorage` stores and sends, and for the pages of its
 * object list.
 *
 * The largest message each link takes:
 *   - a WebRTC data channel: 262,144 bytes, in Chromium and in Node
 *     (`node-datachannel`). `send()` fails above it.
 *   - a wsh link: 1 MiB (`DEFAULT_MAX_FRAME_BYTES` in browsermesh-transport),
 *     with 4 MiB waiting for a slow peer.
 * A peer does not know which link another peer will use later, so the smallest
 * one counts.
 */
export const MAX_LINK_MESSAGE_BYTES = 262_144

/** What AES-256-GCM adds to a piece: the auth tag. */
export const SEAL_BYTES = 16

/** Room for the JSON around the base64 data: envelope type, bucket name, request id, CID. Without a long bucket name it needs about 250 bytes. */
const ENVELOPE_BYTES = 8 * 1024

const BLOCK = 64 * 1024

/**
 * Plaintext bytes in one stored chunk: as many whole 64 KiB blocks as fit one
 * message once they are encrypted, written as base64 (4 characters for 3
 * bytes) and put in JSON. That is 128 KiB, a message of about 175,000 bytes.
 */
export const STORED_CHUNK_BYTES = Math.floor(((MAX_LINK_MESSAGE_BYTES - ENVELOPE_BYTES) * 3 / 4 - SEAL_BYTES) / BLOCK) * BLOCK

/**
 * A page of an object list (`manifest-sync.mjs`) is filled up to this many
 * bytes. Only a single entry that is larger makes a larger page, up to
 * `MAX_LINK_MESSAGE_BYTES`. Half the limit, so that a page does not hold up
 * the small messages on the same channel for long.
 */
export const LIST_PAGE_BYTES = MAX_LINK_MESSAGE_BYTES / 2
