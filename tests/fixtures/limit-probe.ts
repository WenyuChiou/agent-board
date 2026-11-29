import type { On } from 'claude-code'

// #1786: a measurement only. Two Windows plugin tests overran the harness's 5 s limit at random,
// and the cause is not shown: the first handler call came late, or a step never settled. This
// records when a fixture was built, when its first handler was called and each call after it,
// and at 4500 ms (before the limit) prints one line saying where the time went. It changes no
// outcome: it only reads clocks and names. The previous test's timer is cleared when the next
// fixture is built, and it never keeps the process alive.
const LIMIT_PROBE_MS = 4500
let limitProbe: ReturnType<typeof setTimeout> | undefined

const startLimitProbe = (): ((name: string) => void) => {
  if (limitProbe !== undefined) clearTimeout(limitProbe)
  const built = performance.now()
  let calls = 0
  let first: number | undefined
  let last: { name: string; at: number } | undefined
  limitProbe = setTimeout(() => {
    const now = performance.now()
    const late = Math.round(now - built - LIMIT_PROBE_MS)
    const toFirst = first === undefined ? 'no handler called yet' : `${Math.round(first - built)} ms to the first handler call`
    const lastCall = last === undefined ? 'no last call' : `last call ${last.name} ${Math.round(now - last.at)} ms ago`
    console.error(`[#1786 pane timing] ${toFirst}, ${calls} calls, ${lastCall}, the ${LIMIT_PROBE_MS} ms timer fired ${late} ms late`)
  }, LIMIT_PROBE_MS)
  // The test kit's timer may be a plain number with no `unref`, so call it only where it exists.
  const timer: { unref?: () => void } = limitProbe as never
  timer.unref?.()
  return name => {
    const at = performance.now()
    first ??= at
    calls += 1
    last = { name, at }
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
