// With node-datachannel 0.33.7 (libdatachannel v0.24.6) a new connection closes by itself right after the answer, about 1.5 times in
// 10,000 (#570). A test that meets this on its first connection says so and starts over, once. Everything else fails as ever, also a
// connection that the code under test has closed.
//
// TAKE THIS OUT once node-datachannel builds libdatachannel v0.24.9 or newer, together with the extra round in webrtc.test.mjs.

const isOver = (pc) => ['disconnected', 'failed', 'closed'].includes(pc.connectionState)

/** The connections of the test that is running. */
let made = []
/** Whether the first connection ended before it was up, and before anybody closed one of its two sides. */
let endedByItself = false
let closed = false

function look() {
  if (!closed && made.slice(0, 2).some((pc) => !pc.wasUp && isOver(pc))) endedByItself = true
}

/** @param {typeof RTCPeerConnection} Real - That of `node-datachannel/polyfill`. */
export function watched(Real) {
  return class extends Real {
    wasUp = false
    constructor(...args) {
      super(...args)
      made.push(this)
    }
    // What the library reports goes through here before any listener hears of it.
    dispatchEvent(event) {
      if (this.connectionState === 'connected') this.wasUp = true
      look()
      return super.dispatchEvent(event)
    }
    close() {
      look()
      if (made.indexOf(this) < 2) closed = true
      return super.close()
    }
  }
}

/** `it` of `node:test`, for tests whose first connection has to come up. */
export function patient(it, say = console.error) {
  return (name, ...rest) => {
    const run = rest.pop()
    return it(name, ...rest, async (...args) => {
      for (let again = false; ; again = true) {
        made = []
        endedByItself = closed = false
        try {
          return await run(...args)
        } catch (err) {
          if (again || !endedByItself) throw err
          say(`#570: the first connection of "${name}" closed by itself (${err.message}); the test starts over`)
        }
      }
    })
  }
}
