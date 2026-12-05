import type { On } from 'claude-code'

// #1786: a measurement only. Two Windows plugin tests overran the harness's 5 s limit at random,
// and the cause is not shown: the first handler call came late, or a step never settled. This
// records when a fixture was built, when its first handler was called and each call after it,
// and at 4500 ms (before the limit) prints one line saying where the time went. It changes no
// outcome: it only reads clocks and names. The previous test's timer is cleared when the next
// fixture is built, and it never keeps the process alive.
//
// The line also gives wall-clock times (Date.now(), which the test kit leaves real under
// mock.clock) for the build, the first call, the fire and the edges of the silences, so the lines
// of two test processes running side by side can be laid next to each other. The silence open at
// the fire, and any later one of a second or more, gets a line when a call ends it, or when the
// next fixture is built with no call since.
const LIMIT_PROBE_MS = 4500
// A partner test with its own longer limit runs past the fire, so its later silences count too.
const LATER_SILENCE_MS = 1000
let limitProbe: ReturnType<typeof setTimeout> | undefined
// The running test's title, where the file's `test` hands it over (pane-helpers). A fixture built
// without it prints no title.
let limitProbeTitle: string | undefined
// Says, when the next fixture is built, that a fired probe's silence has had no call to end it.
let unended: (() => void) | undefined

export const nameLimitProbe = (title: string | undefined): void => {
  limitProbeTitle = title
}

const wall = (ms: number): string => new Date(ms).toISOString()

const startLimitProbe = (): ((name: string) => void) => {
  if (limitProbe !== undefined) clearTimeout(limitProbe)
  unended?.()
  unended = undefined
  const built = performance.now()
  const builtWall = Date.now()
  const tag = limitProbeTitle === undefined ? '[#1786 pane timing]' : `[#1786 pane timing] "${limitProbeTitle}"`
  let calls = 0
  let first: { at: number; wall: number } | undefined
  let last: { name: string; at: number; wall: number } | undefined
  // The longest silence that a call has ended, from the build or the call before it.
  let longest: { ms: number; from: number; to: number } | undefined
  let isFired = false
  // The silence open at the fire, until a call ends it.
  let isOpen = false
  limitProbe = setTimeout(() => {
    const now = performance.now()
    const nowWall = Date.now()
    const late = Math.round(now - built - LIMIT_PROBE_MS)
    const toFirst = first === undefined ? 'no handler called yet' : `${Math.round(first.at - built)} ms to the first handler call`
    const lastCall = last === undefined ? 'no last call' : `last call ${last.name} ${Math.round(now - last.at)} ms ago`
    const since = last?.wall ?? builtWall
    const firstWall = first === undefined ? 'none' : wall(first.wall)
    const longestEnded = longest === undefined ? 'none' : `${Math.round(longest.ms)} ms, ${wall(longest.from)} to ${wall(longest.to)}`
    console.error(`${tag} ${toFirst}, ${calls} calls, ${lastCall}, the ${LIMIT_PROBE_MS} ms timer fired ${late} ms late; built ${wall(builtWall)}, first call ${firstWall}, fired ${wall(nowWall)}; silent since ${wall(since)}; longest silence ended before that: ${longestEnded}`)
    isFired = true
    isOpen = true
    unended = () => {
      const from = last?.wall ?? builtWall
      const until = Date.now()
      if (isOpen || until - from >= LATER_SILENCE_MS) console.error(`${tag} no handler call since ${wall(from)}; the next fixture was built at ${wall(until)}`)
    }
  }, LIMIT_PROBE_MS)
  // The test kit's timer may be a plain number with no `unref`, so call it only where it exists.
  const timer: { unref?: () => void } = limitProbe as never
  timer.unref?.()
  return name => {
    const at = performance.now()
    const atWall = Date.now()
    const from = last?.wall ?? builtWall
    if (isOpen || (isFired && atWall - from >= LATER_SILENCE_MS)) {
      console.error(`${tag} silence since ${wall(from)} ended at ${wall(atWall)} (${atWall - from} ms) with ${name}`)
      isOpen = false
    }
    const gap = at - (last?.at ?? built)
    if (longest === undefined || gap > longest.ms) longest = { ms: gap, from: last?.wall ?? builtWall, to: atWall }
    first ??= { at, wall: atWall }
    calls += 1
    last = { name, at, wall: atWall }
  }
}

// Starts the probe and returns an `on` whose handlers report their name when they are called,
// then run as before. Each fixture's `engineBeneath` registers its handlers through it.
export const traceHandlers = (rawOn: On): On => {
  const note = startLimitProbe()
  return ((...args: unknown[]) => {
    const name = String(args[0])
    const handler = args.at(-1)
    if (typeof handler !== 'function') return Reflect.apply(rawOn, undefined, args)
    return Reflect.apply(rawOn, undefined, [...args.slice(0, -1), (...inner: unknown[]) => {
      note(name)
      return Reflect.apply(handler, undefined, inner)
    }])
  }) as On
}
