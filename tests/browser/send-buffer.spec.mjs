import { test, expect, connectRtc } from './fixtures.mjs'

// The `sendBuffer` option (#491) on a browser's own RTCDataChannel. Browsers differ in when they fire `bufferedamountlow`, so
// this is the check that the held frames do go out in each of them, in order, and that the channel never has more than the
// high-water mark and one frame in its buffer. The two times are printed as a reading; the machine moves them, so they are
// not asserted. A small frame on the control channel is sent right behind a burst on the bulk channel.

const HIGH = 256 * 1024
const LOW = 64 * 1024
const FRAMES = 256
const BYTES = 16 * 1024 // 4 MiB in all: the most a mesh link has in flight

for (const [name, sendBuffer] of [['off', undefined], ['on', { highWaterMark: HIGH, lowWaterMark: LOW }]]) {
  test(`a burst past the marks, sendBuffer ${name}: every frame arrives, and a control frame behind it`, async ({ servers, open }, info) => {
    const { alice, bob } = await connectRtc(open, servers.a, undefined, { sendBuffer })
    await bob.evaluate(() => window.bm.rtcCount())
    const run = (channel) => alice.evaluate((o) => window.bm.rtcBurst(o), { channel, frames: FRAMES, bytes: BYTES })

    for (const channel of ['control', 'bulk']) {
      const sent = await run(channel)
      const got = await bob.evaluate(() => window.bm.rtcCounted())
      expect(got.length).toBe(FRAMES)
      const all = Array.from({ length: FRAMES }, (_, i) => i)
      // The bulk channel is unordered by design, so there only the set is checked.
      expect(channel === 'control' ? got : got.toSorted((a, b) => a - b)).toEqual(all)
      expect(sent.left).toEqual({ frames: 0, bytes: 0 })
      if (sendBuffer) {
        expect(sent.held, 'part of the burst is held on this side').toBeGreaterThan(0)
        expect(sent.buffered, 'the channel holds the high-water mark and one frame at most').toBeLessThanOrEqual(HIGH + BYTES)
      } else {
        expect(sent.held).toBe(0)
      }
      const reading = `sendBuffer ${name}, ${channel}: 4 MiB in ${sent.burstMs.toFixed(0)} ms, the control frame behind it in ${sent.controlMs.toFixed(0)} ms, peak held ${sent.held} frames, peak buffered ${sent.buffered} bytes`
      info.annotations.push({ type: 'reading', description: reading })
      console.log(`# ${info.project.name}: ${reading}`)
    }
  })
}
