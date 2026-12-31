// The byte-stream rules of wsh's `spec/stream.md` (wsh issue 359), with the kit of `@johnhenry/wsh/testing`: a connection from
// `connectEgress().connect()` through a provider with the Node dial, to a TCP origin.
//
// Not stated, and so not run: S5 (a StreamSocket has no `release()`), S6 (the provider's `idleMs` ends any quiet connection, half-closed
// or not) and S7 (what the kernel holds for the origin's socket comes on top of the window).
import { describe, it } from 'node:test'
import { runStreamConformance } from '@johnhenry/wsh/testing'
import { nodeDialer } from '../src/node.mjs'
import { EGRESS_SCOPES } from '../src/index.mjs'
import { rig } from './helpers/mesh.mjs'
import { originDuplex, streamSocketDuplex } from '../../browsermesh-netway/test/stream-duplex.mjs'

runStreamConformance(async () => {
  const cleanups = []
  const origin = await originDuplex()
  const { link } = await rig(cleanups, {
    origin,
    grants: [EGRESS_SCOPES.tcp('pkg.test', origin.port)],
    egress: nodeDialer({ lookup: async () => ['127.0.0.1'], allowPrivate: ['127.0.0.1/32'] }),
  })
  const a = streamSocketDuplex(await link.connect('pkg.test', origin.port))
  return { a, b: await origin.far, async close() { a.stop(); for (const cleanup of cleanups.reverse()) await cleanup() } }
}, { describe, it, name: 'an egress connection' })
