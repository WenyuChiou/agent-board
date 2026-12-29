// The Claude Code end of connected-session messaging (#316): this session registers with the
// board's message hub, takes one message at a time when it is idle, starts one turn with it and
// reports what happened. Pure: the module has no network or files, so register.tsx hands in what
// it needs through ReceiverDeps. The hub's contract is docs/MESSAGING.md.
import type { ReceiverPending, ReceiverReceipt, ReceiverState } from '../types'
import { sha256 } from './sha256'
import { SURFACE_IDS } from './messaging'

export const RECEIVER_MS = 2000
// The hub keeps a lease for 15 s, so a page that was closed stops offering Send within that.
const LEASE_FALLBACK_MS = 15_000
const REGISTER_AGAIN_MS = 10_000
// A receiver that finds itself contested tries again once the lease of a lost self has run out.
const CONTEST_AGAIN_MS = 16_000
// A prompt handed to the engine with no turn to show for it, in an idle session.
const SUBMIT_GRACE_MS = 30_000
const ACK_ROOM = 200
// The hub's own refusals of a receipt, as in scripts/codex-receiver.mjs. Any other answer is about the connection, the page's key
// or a write that failed, and the same receipt may still count later.
const SETTLED = ['MESSAGE_EXPIRED', 'MESSAGE_DISMISSED', 'RECEIPT_CONFLICT', 'TARGET_MISMATCH', 'CLAIM_REQUIRED', 'INVALID_RECEIPT', 'INVALID_TEXT', 'UNKNOWN_FIELD', 'ACK_REQUIRED']

export const emptyReceiver = (): ReceiverState => ({ session: '', connection: '', secret: '', leaseUntil: 0, pending: null, isStopped: false })

export type BoardAddress = { origin: string; token: string }
export type HubAnswer = { status: number; json: unknown }

export type ReceiverDeps = {
  session: () => Promise<string>
  surface?: () => string | Promise<string>
  address: () => Promise<BoardAddress | null>
  call: (address: BoardAddress, action: string, body: Record<string, unknown>) => Promise<HubAnswer>
  isBusy: () => boolean
  now: () => Promise<number>
  submit: (text: string) => Promise<{ drop?: string | undefined }>
  load: () => Promise<ReceiverState | undefined>
  save: (state: ReceiverState) => Promise<void>
}

// The same progress.md named two ways is one board. Node's path.resolve for a path that is
// already absolute; anything else has no board this module can name.
export const addressKey = (path: string): string | null => {
  const isWin = /^[A-Za-z]:[\\/]/.test(path)
  if (!isWin && !path.startsWith('/')) return null
  const parts: string[] = []
  for (const part of (isWin ? path.slice(2) : path).split(isWin ? /[\\/]+/ : /\/+/)) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }

  return isWin ? `${path.slice(0, 2)}\\${parts.join('\\')}` : `/${parts.join('/')}`
}

// One address file per progress.md; scripts/board-cli.ts writes it and this names it the same way.
export const addressFileName = (key: string): string => `agent-board-${sha256(key).slice(0, 16)}.json`

// Which folder holds the address, as board-cli.ts's runFolder chooses it. A folder this module
// cannot show is the account's own gives no address: the card stays on Copy. On Windows that is a
// runtime folder someone set, as $.fs cannot read its access list.
export const addressFolder = (isWindows: boolean, home: string, runtime: string | undefined, isRuntimeOwn: boolean): string | null => {
  if (home === '') return null
  const sep = isWindows ? '\\' : '/'
  const cache = [home.replace(/[\\/]+$/, ''), '.cache', 'agent-board'].join(sep)
  if (runtime === undefined || runtime === '') return cache
  if (isWindows) return null

  return isRuntimeOwn ? runtime : cache
}

export const parseAddress = (text: string, key: string): BoardAddress | null => {
  try {
    const found = JSON.parse(text) as { url?: unknown; path?: unknown } | null
    if (found === null || typeof found !== 'object' || typeof found.url !== 'string' || typeof found.path !== 'string') return null
    // Its token is good only for the board it names, and only over this computer's own loopback.
    if (addressKey(found.path) !== key) return null
    const parts = /^(http:\/\/127\.0\.0\.1:\d+)\/?\?(?:[^#]*&)?t=([^&#]+)/.exec(found.url)
    if (parts === null || parts[1] === undefined || parts[2] === undefined) return null
    return { origin: parts[1], token: decodeURIComponent(parts[2]) }
  } catch { return null }
}

// Keep this rule in step with scripts/message-client.mjs: only the matching line reaches the hub.
export const ackLine = (answer: string, nonce: string): string | null => {
  const ack = `ACK ${nonce}`
  const line = answer.split(/\r?\n/).find(one => one === ack || one.startsWith(`${ack} `))
  if (line === undefined) return null
  return line.length > ACK_ROOM ? ack : line
}

export type TurnEnd = { isDelivery: boolean; answers: string | null }
const NOT_DELIVERY: TurnEnd = { isDelivery: false, answers: null }

export type Receiver = {
  tick: () => Promise<void>
  // True when this turn is the delivery's: its text and answer stay out of the board's records.
  turnStarted: (text: string, turnId: string) => Promise<boolean>
  stepAnswered: (turnId: string, answer: string) => Promise<void>
  // isDelivery: the turn was the delivery's. answers: the question ledger record a board answer named, once Claude
  // acknowledged it, so that one question settles as the person's own reply settles it (#2015); null otherwise.
  turnEnded: (turnId: string, answer: string, isAborted: boolean) => Promise<TurnEnd>
  end: () => Promise<void>
}

const isMessage = (one: unknown): one is { id: string; nonce: string; prompt: string; answers?: unknown } => {
  const message = one as { id?: unknown; nonce?: unknown; prompt?: unknown } | null
  return typeof message?.id === 'string' && typeof message.nonce === 'string' && typeof message.prompt === 'string' && message.prompt !== ''
}

export const createReceiver = (deps: ReceiverDeps): Receiver => {
  let held: ReceiverState | null = null
  let address: BoardAddress | null = null
  let isTicking = false
  let isSubmitting = false
  let registerAfter = 0
  let contestAfter = 0
  let isPaying = false
  // Set only when the board advertises `takesTurnRunning: true` on register; forgotten with the connection (#2667).
  let takesTurnRunning = false
  // Bumped synchronously whenever the session changes or ends, aborting any in-flight delivery (#2667).
  let sessionEpoch = 0
  // Names the prompt saved as 'submitted' before deps.submit() runs in this instance (#2667).
  let unhandedId: string | null = null
  let settledRejectKey = ''
  let rejecting: { key: string; promise: Promise<boolean> } | null = null
  // Set when end() could not yet cancel an unsubmitted claim (e.g. HTTP 503), so the next tick retries before disconnecting (#2667).
  let endedSession = ''
  const asClaimed = (one: ReceiverPending): ReceiverPending => {
    const { submittedAt: _dropped, ...claimed } = one
    return { ...claimed, phase: 'claimed' }
  }
  const isUnsubmitted = (one: ReceiverPending | null): one is ReceiverPending =>
    one !== null && (one.phase === 'claimed' || unhandedId === one.id)
  const classifyReceipt = (answer: HubAnswer | null): 'done' | 'settled' | 'refused' | 'unreached' => {
    if (answer === null || answer.status >= 500) return 'unreached'
    if (answer.status === 200) return 'done'
    const { error } = (answer.json ?? {}) as { error?: unknown }
    return typeof error === 'string' && SETTLED.includes(error) ? 'settled' : 'refused'
  }
  const rejectUnsubmitted = async (one: ReceiverPending | null, connection: string, secret: string): Promise<boolean> => {
    if (!isUnsubmitted(one)) return true
    const key = `${one.id}:${one.nonce}`
    if (settledRejectKey === key || connection === '' || address === null) {
      if (unhandedId === one.id) unhandedId = null
      return true
    }
    if (rejecting !== null && rejecting.key === key) return rejecting.promise
    const run = (async (): Promise<boolean> => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const answer = await call('receipt', { connection, secret, id: one.id, nonce: one.nonce, status: 'rejected', error: 'STOPPED' })
        const outcome = classifyReceipt(answer)
        if (outcome === 'done' || outcome === 'settled') {
          settledRejectKey = key
          if (unhandedId === one.id) unhandedId = null
          return true
        }
        if (answer === null) break
      }
      return false
    })()
    const current = { key, promise: run }
    rejecting = current
    try { return await run } finally { if (rejecting === current) rejecting = null }
  }

  // Two first reads can overlap after a reload: the later answer must not put the stored state back over a change made meanwhile.
  const state = async (): Promise<ReceiverState> => {
    if (held !== null) return held
    const loaded = await deps.load().catch(() => undefined)
    return (held ??= loaded ?? emptyReceiver())
  }
  // Reads and writes in one step after the load, so of two changes at once (a poll's lease, a turn's end) neither undoes the other.
  const set = async (change: Partial<ReceiverState> | ((now: ReceiverState) => Partial<ReceiverState>)): Promise<void> => {
    const loaded = await state()
    const now = held ?? loaded
    held = { ...now, ...(typeof change === 'function' ? change(now) : change) }
    await deps.save(held).catch(() => undefined)
  }
  const call = async (action: string, body: Record<string, unknown>): Promise<HubAnswer | null> => {
    if (address === null) return null
    return deps.call(address, action, body).catch(() => null)
  }
  // 'unreached' says the hub may not have seen it; 'settled' that it will never take this receipt; 'refused' any other no.
  const receipt = async (one: ReceiverReceipt): Promise<'done' | 'settled' | 'refused' | 'unreached'> => {
    const { connection, secret } = await state()
    return classifyReceipt(await call('receipt', { connection, secret, ...one }))
  }
  // Each owed receipt once, in order, also one that a turn's end adds meanwhile. A late ACK that took the place of the one being
  // sent, or a /clear that dropped it, stands.
  const pay = async (): Promise<void> => {
    if (isPaying) return
    isPaying = true
    try {
      await state()
      const tried: ReceiverReceipt[] = []
      for (;;) {
        const next = held?.owed?.find(one => !tried.includes(one))
        if (next === undefined) return
        tried.push(next)
        const said = await receipt(next)
        if (said === 'done' || said === 'settled') await set(now => ({ owed: (now.owed ?? []).filter(one => one !== next) }))
      }
    } finally { isPaying = false }
  }
  // Until the board has a delivery's last receipt, the message holds this session's next one. So the receipt is saved in the
  // write that ends the delivery and sent at once, and after each good poll until the board settles it: a store that was busy, a
  // page that was closed or a reload loses nothing (#2649). The board takes the same receipt twice; the prompt never goes again.
  // Two can be owed at once: a message's own, and that of an earlier one whose turn came late.
  const settle = async (one: ReceiverPending, said: Omit<ReceiverReceipt, 'id' | 'nonce'>, change: Partial<ReceiverState>): Promise<void> => {
    const last: ReceiverReceipt = { id: one.id, nonce: one.nonce, ...said }
    await set(now => ({ ...change, owed: [...(now.owed ?? []).filter(other => other.id !== one.id || other.nonce !== one.nonce), last] }))
    await pay()
  }

  const register = async (session: string, now: number): Promise<void> => {
    if (now < registerAfter) return
    registerAfter = now + REGISTER_AGAIN_MS
    address = await deps.address().catch(() => null)
    if (address === null) return
    const { connection, secret, session: was } = await state()
    const replaces = connection !== '' && was === session ? { connection, secret } : {}
    const surface = (await Promise.resolve().then(() => deps.surface?.()).catch(() => undefined)) ?? SURFACE_IDS.claude
    const answer = await call('register', { agent: 'claude', session, surface, turn: 'session', scope: 'session', ...replaces })
    const made = answer?.json as { id?: unknown; secret?: unknown; leaseMs?: unknown; takesTurnRunning?: unknown } | undefined
    if (answer?.status !== 200 || typeof made?.id !== 'string' || typeof made.secret !== 'string') {
      // Credentials of a page that is gone, or of its last run, are not asked about again.
      if (answer !== null && answer !== undefined && answer.status < 500) {
        takesTurnRunning = false
        await set({ connection: '', secret: '', leaseUntil: 0 })
      }
      return
    }
    registerAfter = 0
    takesTurnRunning = made.takesTurnRunning === true
    await set({ session, connection: made.id, secret: made.secret, leaseUntil: now + (typeof made.leaseMs === 'number' ? made.leaseMs : LEASE_FALLBACK_MS), ...(was === session ? {} : { owed: [] }) })
  }

  const deliver = async (pending: ReceiverPending, session: string, epoch: number): Promise<void> => {
    // The boundary: past this receipt the message may have reached Claude. Refused (taken back),
    // it never reaches the engine. Unanswered, nothing has reached Claude yet, so it is asked again.
    const accepted = await receipt({ id: pending.id, nonce: pending.nonce, status: 'accepted' })
    if (sessionEpoch !== epoch || held?.pending?.id !== pending.id) return
    if (accepted === 'unreached' || accepted === 'refused') return
    if (accepted === 'settled') {
      if (unhandedId === pending.id) unhandedId = null
      return set({ pending: null })
    }
    const submittedAt = await deps.now()
    // A /clear or end during that receipt ended this message's session: it stays out of the next one.
    const afterReceiptSession = await deps.session()
    if (sessionEpoch !== epoch || held?.pending?.id !== pending.id) return
    if (afterReceiptSession !== session) {
      const { connection, secret } = await state()
      const isRejected = await rejectUnsubmitted(pending, connection, secret)
      if (sessionEpoch !== epoch || held?.pending?.id !== pending.id) return
      return isRejected ? set({ pending: null }) : undefined
    }
    // A turn that started while the receipt was answered holds the prompt until it ends (#2667).
    if (deps.isBusy()) return
    unhandedId = pending.id
    await set({ pending: { ...pending, phase: 'submitted', submittedAt } })
    if (sessionEpoch !== epoch || held?.pending?.id !== pending.id) return
    // A /clear, end, or turn start during that save drops or defers the prompt right before submit (#2667).
    let beforeSubmitSession: string
    try {
      beforeSubmitSession = await deps.session()
    } catch {
      if (sessionEpoch !== epoch || held?.pending?.id !== pending.id) return
      await set({ pending: asClaimed(pending) })
      if (sessionEpoch === epoch && held?.pending?.phase === 'claimed' && unhandedId === pending.id) unhandedId = null
      return
    }
    if (sessionEpoch !== epoch || held?.pending?.id !== pending.id) return
    if (beforeSubmitSession !== session) {
      const { connection, secret } = await state()
      const isRejected = await rejectUnsubmitted(pending, connection, secret)
      if (sessionEpoch !== epoch || held?.pending?.id !== pending.id) return
      if (!isRejected) {
        await set({ pending: asClaimed(pending) })
        if (sessionEpoch === epoch && held?.pending?.phase === 'claimed' && unhandedId === pending.id) unhandedId = null
        return
      }
      return set({ pending: null })
    }
    if (deps.isBusy()) {
      await set({ pending: asClaimed(pending) })
      if (sessionEpoch === epoch && held?.pending?.phase === 'claimed' && unhandedId === pending.id) unhandedId = null
      return
    }
    unhandedId = null
    isSubmitting = true
    deps.submit(pending.prompt).then(async entered => {
      isSubmitting = false
      if (entered.drop === undefined) return
      await settle(pending, { status: 'rejected', error: 'STOPPED' }, { pending: null, isStopped: true })
    }, async () => {
      isSubmitting = false
      await settle(pending, { status: 'uncertain', error: 'DELIVERY_UNCERTAIN' }, { pending: null })
    }).catch(() => undefined)
  }

  // True when the board answered and this connection is the session's own.
  const poll = async (now: number): Promise<boolean> => {
    const { connection, secret, pending, isStopped, owed } = await state()
    const busy = deps.isBusy()
    const canTake = pending === null && (owed ?? []).length === 0 && !isStopped && !busy
    const answer = await call('poll', { connection, secret, turn: 'session', receive: canTake, ...(takesTurnRunning ? { turnRunning: busy } : {}) })
    if (answer === null || answer.status >= 500) {
      // The page may be back; a lease that ran out is registered again, with no message resent.
      if (now >= (await state()).leaseUntil) {
        address = null
        takesTurnRunning = false
      }
      return false
    }
    if (answer.status !== 200) {
      address = null
      takesTurnRunning = false
      await set({ connection: '', secret: '', leaseUntil: 0 })
      return false
    }
    const polled = answer.json as { messages?: unknown; leaseMs?: unknown; contested?: unknown }
    await set({ leaseUntil: now + (typeof polled.leaseMs === 'number' ? polled.leaseMs : LEASE_FALLBACK_MS) })
    // Polling keeps a contested connection alive, so it would never clear. It may be contested by
    // a lost self (a register whose answer never came, a process killed moments ago) whose lease
    // ends unrenewed. Another live window keeps it contested, which is right: the card stays on Copy.
    if (polled.contested === true) {
      if (now >= contestAfter) {
        contestAfter = now + CONTEST_AGAIN_MS
        registerAfter = 0
        await register((await state()).session, now)
      }
      return false
    }
    const message = Array.isArray(polled.messages) ? polled.messages[0] : undefined
    if (!isMessage(message)) return true
    const answers = typeof message.answers === 'string' && message.answers !== '' ? { answers: message.answers } : {}
    await set({ pending: { id: message.id, nonce: message.nonce, prompt: message.prompt, ...answers, phase: 'claimed' } })
    return true
  }

  return {
    tick: async () => {
      if (isTicking) return
      isTicking = true
      try {
        const session = await deps.session()
        const now = await deps.now()
        const before = await state()
        // /clear and the like make this another session: drop session-bound state even if credentials were already cleared (#2667).
        if (before.session !== '' && (before.session !== session || endedSession === before.session)) {
          sessionEpoch += 1
          const isRejected = await rejectUnsubmitted(before.pending, before.connection, before.secret)
          if (!isRejected && now < before.leaseUntil && before.pending !== null) {
            await set({ pending: asClaimed(before.pending), late: null, owed: [], isStopped: false })
            if (held?.pending?.phase === 'claimed' && unhandedId === before.pending.id) unhandedId = null
            return
          }
          endedSession = ''
          unhandedId = null
          if (isRejected && before.connection !== '' && address !== null) await call('disconnect', { connection: before.connection, secret: before.secret, turn: 'session' })
          takesTurnRunning = false
          await set({ connection: '', secret: '', leaseUntil: 0, pending: null, late: null, owed: [], isStopped: false })
        }
        if (address === null || (await state()).connection === '') await register(session, now)
        if (address === null || (await state()).connection === '') return
        const epoch = sessionEpoch
        const isOwned = await poll(now)
        if (isOwned) await pay()
        const { pending } = await state()
        if (pending === null) return
        if (isOwned && pending.phase === 'claimed' && !deps.isBusy()) await deliver(pending, session, epoch)
        // Handed over and nothing came of it, as after a reload that lost the engine's answer.
        else if (pending.phase === 'submitted' && !isSubmitting && !deps.isBusy() && now - (pending.submittedAt ?? now) >= SUBMIT_GRACE_MS) {
          await settle(pending, { status: 'uncertain', error: 'DELIVERY_UNCERTAIN' }, { pending: null, late: pending })
        }
      } finally { isTicking = false }
    },
    turnStarted: async (text, turnId) => {
      const { pending, isStopped, late } = await state()
      if (pending !== null && pending.phase !== 'running' && text.includes(`<<<AB-${pending.nonce}`)) {
        await set({ pending: { ...pending, phase: 'running', turnId } })
        return true
      }
      if (late !== null && late !== undefined && text.includes(`<<<AB-${late.nonce}`)) {
        await set({ late: { ...late, turnId } })
        return true
      }
      // Someone else's turn: the person's own, which also lifts a stop.
      if (isStopped) await set({ isStopped: false })
      return false
    },
    // A turn that uses a tool answers in steps, and the ACK comes first while turn.complete has only
    // the last. Each step is read, as the model may also call its tools before it says anything.
    stepAnswered: async (turnId, answer) => {
      const { pending, late } = await state()
      const line = (one: ReceiverPending | null | undefined) => one?.turnId === turnId && one.ack === undefined ? ackLine(answer, one.nonce) : null
      const inPending = line(pending)
      if (inPending !== null && pending !== null) await set({ pending: { ...pending, ack: inPending } })
      const inLate = line(late)
      if (inLate !== null && late !== null && late !== undefined) await set({ late: { ...late, ack: inLate } })
    },
    turnEnded: async (turnId, answer, isAborted) => {
      const { pending, late } = await state()
      if (late !== null && late !== undefined && late.turnId === turnId) {
        const line = isAborted ? null : late.ack ?? ackLine(answer, late.nonce)
        if (line === null) await set({ late: null })
        else await settle(late, { status: 'acknowledged', reply: line }, { late: null })
        return { isDelivery: true, answers: line === null ? null : late.answers ?? null }
      }
      if (pending === null || pending.phase !== 'running' || pending.turnId !== turnId) return NOT_DELIVERY
      const line = isAborted ? null : pending.ack ?? ackLine(answer, pending.nonce)
      await settle(pending, line !== null ? { status: 'acknowledged', reply: line } : { status: 'uncertain', error: isAborted ? 'TURN_ABORTED' : 'ACK_MISSING' }, { pending: null })
      return { isDelivery: true, answers: line === null ? null : pending.answers ?? null }
    },
    end: async () => {
      sessionEpoch += 1
      takesTurnRunning = false
      const current = await state()
      const { connection, secret, pending } = current
      const isRejected = await rejectUnsubmitted(pending, connection, secret)
      if (!isRejected && pending !== null) {
        endedSession = current.session
        await set({ pending: asClaimed(pending), late: null, owed: [], isStopped: false })
        if (held?.pending?.phase === 'claimed' && unhandedId === pending.id) unhandedId = null
        registerAfter = 0
        return
      }
      endedSession = ''
      unhandedId = null
      if (isRejected && connection !== '' && address !== null) await call('disconnect', { connection, secret, turn: 'session' })
      await set({ connection: '', secret: '', leaseUntil: 0, pending: null, late: null, owed: [], isStopped: false })
      registerAfter = 0
    },
  }
}
