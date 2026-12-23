import { randomBytes } from 'node:crypto'
import type { Message } from '../hooks/messaging'

export const CODEX_APP_WAIT_MS = 600_000
const HIDDEN_MS = 30_000
// As long as an approval card has (APPROVAL_DRAW_MS): a page on a busy computer took about 2 s (#1840's live check).
const DRAW_MS = 5_000
const PAGE_MS = 65_000
const RETAKE_MS = 1_000

// questionToken: the question revision of the offer the page drew this card for; the board's page route adds it.
export type DrawnCodexQuestion = { session: string; hostTurn: string; question: string; questionToken?: string }
type WaitInput = { session: string; hostTurn: string; started: number; questionToken?: string }
type Sink = { deliver: (one: Message) => void; release: () => void }
type Wait = WaitInput & { page: string; ref: string; until: number; drawBy: number; sink: Sink; question?: string; hiddenAt?: number; claimed?: true; retakeAt?: number }

// The HTTP response is the hook's lease. Only the page that was visible at Stop can start the wait by drawing its card.
// `take` claims an answer to the bound question that the board saved before the bind, or returns undefined.
// `opened` hears each wait before its bind.
export const createCodexAppWait = (
  spend: (one: Wait, question: string, now: number) => boolean,
  giveBack: (one: Wait, now: number) => void,
  changed: () => void = () => {},
  take: (one: Wait, question: string, now: number) => Message | undefined = () => undefined,
  opened: (one: Wait, now: number) => void = () => {},
) => {
  const waits = new Map<string, Wait>()
  const returning = new Set<Wait>()
  let page: { id: string; visibleSince: number | null; seen: number; drawn: readonly DrawnCodexQuestion[] } | undefined
  const close = (one: Wait | null, now: number): void => {
    if (!one || waits.get(one.session) !== one) return
    waits.delete(one.session)
    if (one.claimed) {
      try { giveBack(one, now) } catch { returning.add(one) }
    }
    one.sink.release()
    changed()
  }
  const endAt = (one: Wait): number => Math.min(one.until, one.question === undefined ? one.drawBy : Infinity, (one.hiddenAt ?? Infinity) + HIDDEN_MS)
  const deliver = (one: Wait, message: Message): void => { one.claimed = true; one.sink.deliver(message); changed() }
  // A take that fails saved nothing: the answer stays queued, so the wait asks again a second later for as long as it lasts,
  // rather than showing its countdown over an answer it never takes. A throw here, outside any request, would end the server.
  const takeOver = (one: Wait, question: string, now: number): void => {
    try {
      const message = take(one, question, now)
      delete one.retakeAt
      if (message !== undefined) deliver(one, message)
    } catch {
      one.retakeAt = now + RETAKE_MS
      changed()
    }
  }
  const tick = (now: number): void => {
    for (const one of waits.values()) if (!one.claimed && now >= endAt(one)) close(one, now)
    for (const one of waits.values()) {
      if (!one.claimed && one.question !== undefined && one.retakeAt !== undefined && now >= one.retakeAt) takeOver(one, one.question, now)
    }
    for (const one of returning) {
      try { giveBack(one, now); returning.delete(one) } catch {}
    }
  }
  const bind = (one: Wait, now: number): void => {
    if (one.question !== undefined || page?.id !== one.page || page.visibleSince === null || page.visibleSince > one.started) return
    // A draw binds only the offer whose question revision it shows: one kept from a wait that ended would otherwise bind the
    // next wait of the same host turn to a question that wait never offered, and the one-wait-per-card rule would end it.
    const found = page.drawn.filter(card => card.session === one.session && card.hostTurn === one.hostTurn && card.questionToken === one.questionToken)
    const card = found.length === 1 ? found[0] : undefined
    if (card === undefined) return
    if (!spend(one, card.question, now)) return close(one, now)
    const question = card.question
    one.question = question
    // An answer sent before the Stop opened this wait, or before the page drew its card, missed the same-turn route and
    // was saved as queued; it is handed to the wait now (#1840). Not inside this call: open() binds before the server has
    // written the hook's response headers, and a write before them would break that response after the answer was
    // claimed. The next turn of the event loop comes after the headers, so the wait is checked again there: it may have
    // closed or been claimed by a press meanwhile.
    setImmediate(() => {
      if (waits.get(one.session) !== one || one.claimed || one.question !== question) return
      takeOver(one, question, now)
    })
  }
  return {
    page: (id: string, visible: boolean, drawn: readonly DrawnCodexQuestion[] | undefined, now: number): void => {
      tick(now)
      const prior = page?.id === id ? page : undefined
      page = { id, visibleSince: visible ? prior?.visibleSince ?? now : null, seen: now, drawn: drawn ?? prior?.drawn ?? [] }
      for (const one of waits.values()) {
        if (one.claimed) continue
        if (one.page === id && visible) {
          delete one.hiddenAt
          bind(one, now)
        } else one.hiddenAt ??= now
      }
      if (waits.size > 0 && (prior === undefined || (prior.visibleSince === null) !== !visible || drawn !== undefined)) changed()
    },
    open: (input: WaitInput, now: number, sink: Sink): Wait | null => {
      tick(now)
      if (!page || page.visibleSince === null || page.visibleSince > input.started || now - page.seen > PAGE_MS || waits.has(input.session) || now >= input.started + CODEX_APP_WAIT_MS) return null
      const one: Wait = { ...input, page: page.id, ref: randomBytes(6).toString('hex'), until: input.started + CODEX_APP_WAIT_MS, drawBy: now + DRAW_MS, sink }
      waits.set(one.session, one)
      try { opened(one, now); bind(one, now) } catch (error) { close(one, now); throw error }
      if (waits.get(one.session) !== one) return null
      changed()
      return one
    },
    close,
    tick,
    end: (now: number): void => { for (const one of waits.values()) close(one, now) },
    next: (): number => Math.min(...[...waits.values()].filter(one => !one.claimed).map(one => Math.min(endAt(one), one.retakeAt ?? Infinity))),
    move: (session: string, hostTurn: string, now: number): void => {
      const one = waits.get(session)
      if (one && one.hostTurn !== hostTurn) close(one, now)
    },
    offers: () => [...waits.values()].filter(one => !one.claimed).map(({ session, hostTurn, question, until, questionToken }) => ({ session, hostTurn, question, until, questionToken })),
    hasClaim: (session: string, ref: unknown): boolean => waits.get(session)?.claimed === true && waits.get(session)?.ref === ref,
    // Whether a wait for this conversation can still take an answer.
    isOpen: (session: string): boolean => waits.get(session)?.claimed === undefined && waits.has(session),
    cards: (now: number) => {
      tick(now)
      return [...waits.values()].flatMap(({ session, hostTurn, question, until, claimed }) => question === undefined || claimed ? [] : [{ session, hostTurn, question, until }])
    },
    current: (session: string): Wait | undefined => {
      const one = waits.get(session)
      return one?.question !== undefined && !one.claimed ? one : undefined
    },
    deliver,
    release: (question: string, hostTurn: string, now: number): boolean => {
      const one = [...waits.values()].find(wait => !wait.claimed && wait.question === question && wait.hostTurn === hostTurn)
      if (!one) return false
      close(one, now)
      return true
    },
  }
}
