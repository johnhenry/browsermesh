// The timings that webrtc-dial-timings.test.mjs runs through dial-world.mjs.
const sides = [['lower', 'higher'], ['higher', 'lower']]
const range = (from, to, by) => Array.from({ length: Math.floor((to - from) / by) + 1 }, (_, i) => from + i * by)

export function* scenarios() {
  // The two that issue #703 names.
  yield { family: 'both dial, and one is off the server', name: 'lower first, 3 s to pair', latency: 100, pairMs: 3000, openMs: 100, events: [[0, 'dial', 'lower'], [598, 'dial', 'higher'], [835, 'register', 'higher', 1500]] }
  yield { family: 'both dial, and one is off the server', name: 'higher first, 300 ms each way', latency: 300, events: [[0, 'dial', 'higher'], [1114, 'dial', 'lower'], [1514, 'register', 'lower', 400]] }
  for (const [a, b] of sides) {
    // One dials, and the other does nothing.
    for (const latency of [5, 50, 500, 1500]) yield { family: 'one dial', name: `${a}, ${latency} ms`, latency, events: [[0, 'dial', a]] }
    yield { family: 'one dial', name: `${a}, slow one way`, latency: { [a]: 5, [b]: 1200 }, events: [[0, 'dial', a]] }

    // Both dial, the second one some time after the first.
    for (const [latency, pairMs, to, by] of [[5, 30, 120, 5], [50, 30, 400, 20], [50, 100, 600, 25], [100, 30, 700, 35], [100, 1000, 1800, 90], [50, 6000, 7000, 500], [700, 30, 4500, 250], [1500, 30, 8000, 500]]) {
      for (const offset of range(a === 'lower' ? 0 : by, to, by)) {
        yield { family: 'both dial', name: `${a} first, ${b} ${offset} ms later, ${latency} ms, ${pairMs} ms to pair`, latency, pairMs, openMs: Math.min(pairMs, 200), events: [[0, 'dial', a], [offset, 'dial', b]] }
      }
    }
    for (const offset of range(10, 610, 60)) {
      yield { family: 'both dial', name: `${a} first, ${b} ${offset} ms later, candidates late`, latency: 100, candidatesLate: 400, events: [[0, 'dial', a], [offset, 'dial', b]] }
      yield { family: 'both dial', name: `${a} first, ${b} ${offset} ms later, slow one way`, latency: { [a]: 10, [b]: 300 }, events: [[0, 'dial', a], [offset, 'dial', b]] }
    }

    // The peer comes about when it is dialled, and may be busy just then: its registration and the offer cross.
    for (const latency of [5, 50]) {
      for (const start of range(-120, 120, 15)) {
        for (const busy of [0, 1000, 4000]) {
          const events = [[start, 'start', b], [0, 'dial', a]]
          if (busy) events.push([start + 1, 'busy', b, busy])
          yield { family: 'peer just arriving', name: `${a} dials ${b} that came at ${start} ms and is busy ${busy} ms, ${latency} ms`, latency, absent: [b], events }
        }
      }
    }
    // The peer is asleep when it is dialled, and both the offer and what else comes wait until it wakes.
    for (const busy of [500, 1600, 3500, 9000]) {
      yield { family: 'asleep', name: `${a} dials ${b} that sleeps ${busy} ms`, events: [[-10, 'busy', b, busy], [0, 'dial', a]] }
      yield { family: 'asleep', name: `${a} dials ${b} that sleeps ${busy} ms and dials then`, events: [[-10, 'busy', b, busy], [0, 'dial', a], [10, 'dial', b]] }
      yield { family: 'asleep', name: `${a} sleeps ${busy} ms after its dial`, events: [[0, 'dial', a], [20, 'busy', a, busy]] }
    }

    // One side sleeps, and the other is loaded again, or loses the server, and dials meanwhile: all of that comes at once.
    for (const what of ['reload', 'register']) for (const at of [300, 500, 900]) for (const gap of [700, 1600]) for (const own of [0, 60, 1000]) {
      yield { family: 'asleep', name: `${a} dials and sleeps 3700 ms, ${b} ${what} at ${at} ms for ${gap} ms and dials ${own} ms after`, latency: { [a]: 20, [b]: 5 }, pairMs: 100, openMs: 100, events: [[0, 'dial', a], [240, 'busy', a, 3700], [at, what, b, gap], [at + gap + own + 1, 'dial', b]] }
    }

    // The offer gets to the peer just before that loses the server, and is read when the next one is there too.
    for (const after of [8, 11, 13, 14, 15]) for (const busy of [1700, 4000]) {
      const latency = 300
      yield { family: 'offers together', name: `${a} dials, ${b} away from ${latency + after} ms, and then busy ${busy} ms, ${latency} ms`, latency, pairMs: 1000, openMs: 100, events: [[0, 'dial', a], [latency + after, 'register', b, 280], [latency * 2 - 5, 'busy', b, busy]] }
    }

    // The peer loses its connection to the server, and is back some time later: the same page.
    for (const gap of [250, 1000]) for (const at of [-60, 5, 40, 150, 310].flatMap((x) => [x, x - gap])) {
      for (const latency of [5, 50, 100]) {
        yield { family: 'registers again', name: `${a} dials, ${b} away from ${at} ms for ${gap} ms, ${latency} ms`, latency, events: [[at, 'register', b, gap], [0, 'dial', a]] }
        for (const busy of [4000]) yield { family: 'registers again', name: `${a} dials, ${b} away from ${at} ms for ${gap} ms and then busy ${busy} ms, ${latency} ms`, latency, events: [[at, 'register', b, gap], [at + gap + 1, 'busy', b, busy], [0, 'dial', a]] }
      }
      for (const own of [300, 1700]) for (const pairMs of [30, 200]) yield { family: 'registers again', name: `${a} dials, ${b} away from ${at} ms for ${gap} ms and dials at ${own} ms, ${pairMs} ms to pair`, pairMs, openMs: 100, events: [[at, 'register', b, gap], [0, 'dial', a], [own, 'dial', b]] }
      yield { family: 'registers again', name: `${a} dials, ${b} away from ${at} ms for ${gap} ms, 6 s to pair`, pairMs: 6000, events: [[at, 'register', b, gap], [0, 'dial', a]] }
    }

    // Offers that arrive twice.
    for (const latency of [5, 100]) for (const offset of [null, 0, 100, 350]) {
      yield { family: 'offers twice', name: `${a} dials${offset === null ? '' : `, ${b} ${offset} ms later`}, ${latency} ms`, latency, copies: (type) => (type === 'webrtc-offer' ? 2 : 1), events: [[0, 'dial', a], ...(offset === null ? [] : [[offset, 'dial', b]])] }
    }

    // The peer is not there when it is dialled.
    for (const comes of [200, 900, 3000, 9000]) {
      for (const busy of [0, 2500]) yield { family: 'peer comes later', name: `${a} dials ${b} that comes at ${comes} ms and is busy ${busy} ms`, absent: [b], events: [[0, 'dial', a], [comes, 'start', b], ...(busy ? [[comes + 1, 'busy', b, busy]] : [])] }
      for (const own of [0, 200, 1450, 1700]) yield { family: 'peer comes later', name: `${a} dials ${b} that comes at ${comes} ms and dials ${own} ms after`, absent: [b], events: [[0, 'dial', a], [comes, 'start', b], [comes + own, 'dial', b]] }
    }

    // The peer is loaded again while it is dialled, before the dial is through.
    for (const latency of [5, 50, 300]) for (const pairMs of [30, 1000]) for (const at of [0.5, 1, 1.5, 2.5, 3.5, 4].map((x) => Math.round(x * latency) + 3)) for (const away of [100, 3000]) {
      const base = { latency, pairMs }
      const what = `${a} dials ${b} that reloads at ${at} ms for ${away} ms, ${latency} ms, ${pairMs} ms to pair`
      yield { ...base, family: 'reload', name: what, events: [[0, 'dial', a], [at, 'reload', b, away]] }
      for (const own of [0, 60, 1450]) yield { ...base, family: 'reload and dial', name: `${what}, and dials ${own} ms after`, events: [[0, 'dial', a], [at, 'reload', b, away], [at + away + own, 'dial', b]] }
    }

    // The page that was loaded again dials just as the fresh offer comes in (issue #700).
    for (const own of range(380, 430, 1)) yield { family: 'dials as the fresh offer comes', name: `${a} dials ${b} that reloads at 20 ms for 300 ms, and dials ${own} ms after`, events: [[0, 'dial', a], [20, 'reload', b, 300], [320 + own, 'dial', b]] }
    // The same page is busy just then, so that what is sent to it meanwhile waits and comes at once.
    for (const own of [0, 150]) for (const from of [30, 80]) for (const busy of [1700, 2200, 3500, 6000]) {
      yield { family: 'dials and is busy as the fresh offer comes', name: `${a} dials ${b} that reloads at 20 ms for 300 ms, dials ${own} ms after and is busy ${busy} ms from ${from} ms after that`, events: [[0, 'dial', a], [20, 'reload', b, 300], [320 + own + 1, 'dial', b], [320 + own + 1 + from, 'busy', b, busy]] }
    }

    // Both dial, the second one when it has answered the first, and one of them loses the server just then (issue #703).
    for (const latency of [50, 300]) for (const after of [15, 30, 60, 120]) for (const pairMs of [100, 3000]) for (const who of [a, b]) for (const away of [400, 1500]) {
      const dial = latency * 2 + after
      yield { family: 'both dial, and one is off the server', name: `${a} first, ${b} ${dial} ms later, ${who} away ${away} ms, ${latency} ms, ${pairMs} ms to pair`, latency, pairMs, openMs: 100, events: [[0, 'dial', a], [dial, 'dial', b], [dial + latency, 'register', who, away]] }
    }

    // The same side dials twice (issue #697): alone, and with all that can happen meanwhile.
    for (const latency of [5, 50]) for (const offset of [0, 1, 20, 60, 100, 150, 1000]) yield { family: 'dialled twice', name: `${a}, ${offset} ms apart, ${latency} ms`, latency, events: [[0, 'dial', a], [offset, 'dial', a]] }
    for (const offset of [0, 20, 60, 150, 400, 1000]) {
      const both = [[0, 'dial', a], [offset, 'dial', a]]
      for (const pairMs of [30, 2000, 6000]) yield { family: 'dialled twice', name: `${a}, ${offset} ms apart, ${pairMs} ms to pair`, pairMs, events: both }
      // After the first dial is through, the second is one of a connected pair: that is another matter.
      if (offset < 400) for (const own of [0, 30, 70, 120, 500]) yield { family: 'dialled twice', name: `${a}, ${offset} ms apart, and ${b} dials at ${own} ms`, events: [...both, [own, 'dial', b]] }
      for (const busy of [1600, 4000]) yield { family: 'dialled twice', name: `${a}, ${offset} ms apart, and ${b} sleeps ${busy} ms`, events: [[-10, 'busy', b, busy], ...both] }
      for (const at of [60, 128, 200]) for (const away of [100, 1000]) yield { family: 'dialled twice', name: `${a}, ${offset} ms apart, and ${b} reloads at ${at} ms for ${away} ms`, events: [...both, [at, 'reload', b, away]] }
    }
    // They are connected, and both dial again (issue #701).
    for (const latency of [5, 50, 300]) for (const pairMs of [30, 1000]) for (const times of [0, 0.5, 0.95, 1.1, 1.5, 2, 2.5, 3.5, 5]) {
      const again = latency * 6 + pairMs + 500
      yield { family: 'connected, and both dial again', name: `${a} first, ${b} ${times * latency} ms later, ${latency} ms, ${pairMs} ms to pair`, latency, pairMs, events: [[0, 'dial', a], [again, 'dial', a], [again + times * latency, 'dial', b]] }
    }
    // The server says nothing of who comes and goes (#698), and the second call is made because the peer is back.
    for (const latency of [5, 50]) for (const at of [2, 60, 130, 200]) for (const away of [300, 1000, 3000]) for (const after of [5, 50, 2000]) {
      yield { family: 'dialled again', name: `${a} dials ${b} that reloads at ${at} ms for ${away} ms, and again ${after} ms after, ${latency} ms`, latency, silent: true, pairMs: 100, openMs: 50, events: [[0, 'dial', a], [at, 'reload', b, away], [at + away + after, 'dial', a]] }
    }
  }

  // The same, and the page of the lower id is loaded again after it said that it still makes the connection. It only listens then, or it
  // dials too; the server says that it is back, or it does not.
  for (const latency of [0, 50, 300, 1000]) for (const crossed of [0, 0.5]) for (const again of [300, 3000]) for (const at of [1600, 2500, 4000, 6500]) for (const away of [100, 1500]) {
    for (const [silent, own] of [[true, null], [true, 60], [false, null]]) for (const pairMs of [3000, 9000]) {
      const back = at + away
      yield { family: 'reloaded after its reply', name: `lower reloads at ${at} ms for ${away} ms${own === null ? '' : ` and dials ${own} ms after`}, again at ${again} ms, ${latency} ms, ${pairMs} ms to pair, crossed at ${crossed}${silent ? ', silent' : ''}`, latency, silent, pairMs, openMs: 100, events: [[0, 'dial', 'higher'], [Math.round(crossed * latency), 'dial', 'lower'], [again, 'dial', 'higher'], [at, 'reload', 'lower', away], ...(own === null ? [] : [[back + own, 'dial', 'lower']])] }
    }
  }

  // The peer offers and is loaded again, and only listens then. This side dials about when the offer comes and gives way to it, or dials
  // while it is being answered (issue #719). The page is away for a moment, or for longer than the first question takes.
  for (const latency of [5, 50, 300]) for (const [a, b] of sides) for (const away of [300, 2500]) for (const silent of [false, true]) {
    for (const after of [10, 30, 45]) for (const offset of range(-20, 30, 10)) {
      yield { family: 'gave way to a page that is gone', name: `${a} dials and reloads ${after} ms after for ${away} ms, ${b} dials ${offset} ms after the offer comes, ${latency} ms${silent ? ', silent' : ''}`, latency, silent, pairMs: 100, openMs: 50, events: [[0, 'dial', a], [latency + after, 'reload', a, away], [Math.max(1, latency + offset), 'dial', b]] }
    }
  }

  // The page dials about when it is asked, on slow devices: its fresh offer comes, and the no to the question about the one before right
  // after it, while the fresh one is being answered.
  for (const stepMs of [25, 50]) for (const latency of [50, 300]) for (const own of range(-90, 210, 15)) {
    const asked = latency * 2 + 1500
    yield { family: 'dials as it is asked, slow devices', name: `lower reloads, and dials ${own} ms after the question comes, ${latency} ms, steps of ${stepMs} ms`, latency, stepMs, silent: true, pairMs: 100, openMs: 100, events: [[0, 'dial', 'lower'], [0, 'dial', 'higher'], [latency * 2 + 65, 'reload', 'lower', 1000], [asked + own, 'dial', 'lower']] }
  }

  // Both dial, the higher id gives way, and is dialled for again (issue #706): while the connection is only slow, and after the other page
  // was loaded again, which no server says. `crossed`: both offers were out at once.
  for (const latency of [0, 50, 300, 1000]) for (const crossed of [0, 0.5]) for (const again of [500, 3000, 5500]) {
    // At 1 s each way a reply takes 4 s, and not every dial gets there in its time.
    const far = latency === 1000 ? ', 1 s each way' : ''
    const both = [[0, 'dial', 'higher'], [Math.round(crossed * latency), 'dial', 'lower']]
    for (const slow of [{ pairMs: 6000 }, { pairMs: 9000 }, { candidatesLate: 7000 }]) {
      const [[what, ms]] = Object.entries(slow)
      yield { family: `slow, and dialled again${far}`, name: `${what} ${ms}, ${latency} ms, crossed at ${crossed}, again at ${again} ms`, latency, ...slow, openMs: 100, events: [...both, [again, 'dial', 'higher']] }
    }
    for (const away of [300, 3000]) for (const own of [null, 60, 1450]) {
      const at = Math.round((crossed + 2.5) * latency) + 15
      const back = at + away
      yield { family: `gave way, and dialled again${far}`, name: `lower reloads at ${at} ms for ${away} ms${own === null ? '' : ` and dials ${own} ms after`}, again ${again} ms after that, ${latency} ms, crossed at ${crossed}`, latency, silent: true, pairMs: 2500, openMs: 100, events: [...both, [at, 'reload', 'lower', away], ...(own === null ? [] : [[back + own, 'dial', 'lower']]), [back + again, 'dial', 'higher']] }
    }
  }
}
