// Two PeerNodes over the WebRTCTransport that HandshakeCoordinator gives them, without an adapter (#563).
import { it } from 'node:test'
import assert from 'node:assert/strict'

import { HandshakeCoordinator, IdentityWallet, MeshIdentityManager, MeshPeerManager, TrustGraph, MeshACL } from '@johnhenry/browsermesh-core'
import { TransportFactory } from '@johnhenry/browsermesh-transport'
import { PeerNode } from '../../src/peer-node.mjs'
import { PeerRegistry } from '../../src/peer-registry.mjs'

/** @type {any} */ let ndc = null
try { ndc = await import('node-datachannel/polyfill') } catch { /* optional dependency: skipped below */ }
if (!ndc && process.env.REQUIRE_REAL_PEER) throw new Error('REQUIRE_REAL_PEER is set but `node-datachannel` did not load')

async function waitFor(fn, what) {
  const deadline = Date.now() + 20_000
  while (!fn()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

it('messages arrive on both nodes, and both sessions end when one side closes', { skip: !ndc }, async (t) => {
  const listeners = {}
  const peers = []
  for (const label of ['a', 'b']) {
    const wallet = new IdentityWallet({ identityManager: new MeshIdentityManager({}) })
    const { podId } = await wallet.createIdentity(label)
    const registry = new PeerRegistry({ localPodId: podId, peerManager: new MeshPeerManager({}), trustGraph: new TrustGraph(), acl: new MeshACL({ owner: podId }) })
    const node = new PeerNode({ wallet, registry })
    await node.boot()
    const on = (kind) => (cb) => { ((listeners[podId] ??= {})[kind] ??= new Set()).add(cb); return () => listeners[podId][kind].delete(cb) }
    const send = (to, kind, data) => setImmediate(() => { for (const cb of [...(listeners[to]?.[kind] ?? [])]) cb(data, podId) })
    const signalingClient = {
      onOffer: on('offer'), onAnswer: on('answer'), onIceCandidate: on('ice'), onRequestOffer: on('ask'),
      sendOffer: (to, { type, sdp }) => send(to, 'offer', { offer: { type, sdp } }),
      sendAnswer: (to, { type, sdp }) => send(to, 'answer', { answer: { type, sdp } }),
      sendIceCandidate: (to, { candidate, sdpMid, sdpMLineIndex }) => send(to, 'ice', { candidate: { candidate, sdpMid, sdpMLineIndex } }),
      requestOffer: (to) => send(to, 'ask', {}),
    }
    const coord = new HandshakeCoordinator({
      localPodId: podId, signalingClient, iceServers: [], transportFactory: new TransportFactory({ _RTCPeerConnection: ndc.RTCPeerConnection }),
    })
    const peer = { podId, node, coord, got: [], closed: 0, transport: null }
    coord.onIncomingConnection(({ remotePodId, offer }) => coord.acceptConnection(remotePodId, offer))
    coord.on('connected', ({ remotePodId, transport }) => { peer.transport = transport; node.adoptIncomingSession(remotePodId, transport, 'webrtc') })
    node.onIncomingData((from, data) => peer.got.push([from, data]))
    node.on('peer:transport-close', () => { peer.closed += 1 })
    peers.push(peer)
  }
  const [a, b] = peers
  t.after(async () => { for (const { transport } of peers) await transport?.close() })

  await a.coord.connectToPeer(b.podId)
  await waitFor(() => a.node.hasActiveSession(b.podId) && b.node.hasActiveSession(a.podId), 'both sessions')
  await a.node.sendTo(b.podId, 'from a')
  await b.node.sendTo(a.podId, 'from b')
  await waitFor(() => a.got.length && b.got.length, 'both messages')
  assert.deepEqual([a.got, b.got], [[[b.podId, 'from b']], [[a.podId, 'from a']]])

  await a.transport.close()
  await waitFor(() => !a.node.hasActiveSession(b.podId) && !b.node.hasActiveSession(a.podId), 'both sessions to end')
  assert.deepEqual([a.closed, b.closed], [1, 1])
})
