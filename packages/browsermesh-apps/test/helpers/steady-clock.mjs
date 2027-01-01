/**
 * A clock that does not count the time in which this process did not run.
 *
 * With real timers, a test that has one side send something every 20 ms against a limit of 100 ms fails when the machine stops the
 * process for longer than that: both timers are due at once. Here each turn of the event loop counts for at most `MOST` ms. So
 * what happens every 20 ms happens five times in 100 ms, however slow the machine is. On a fast one it is real time.
 */
import { before, after, mock } from 'node:test'

const MOST = 5

/** `setTimeout`, `setInterval` and `Date` of this process follow that clock. Call it at the top of a test file, or in a `describe()`. */
export function steadyClock() {
  let running = false
  before(() => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() })
    running = true
    let last = performance.now()
    const turn = () => {
      if (!running) return
      const passed = Math.floor(performance.now() - last)
      if (passed > 0) {
        last += passed
        mock.timers.tick(Math.min(passed, MOST))
      }
      setImmediate(turn)
    }
    setImmediate(turn)
  })
  after(() => {
    running = false
    mock.timers.reset()
  })
}
