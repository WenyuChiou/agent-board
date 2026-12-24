// Adapter API for an existing, explicitly authorized host connection. Importing this
// module does not open an AI application, discover credentials or send a model message.

/**
 * A receiver exports `messagingReceiver` beside its implementation. Evidence belongs
 * to one exact surface; a CLI run must never verify a desktop or IDE implicitly.
 * @typedef {Object} MessagingReceiverRecord
 * @property {string} host
 * @property {{ name: string, id?: string, evidence: string | null, earlier?: string }[]} surfaces `evidence` is a
 *   `docs/validation/<date>-<host>-live.md` file; `earlier` is a dated note on a run that doesn't count as one.
 * @property {1 | 2 | 3 | 4} tier
 * @property {'[P1]' | '[P2]' | '[P3]' | '[P4]' | '[P5]' | 'unknown'} primitive `unknown` when the roadmap names none for this surface.
 * @property {boolean} isImplemented True for a merged receiver with synthetic tests.
 * @property {string} [agent] The agent name a connection carries (`claude`, `codex`), for the card's route.
 * @property {'live' | 'mailbox' | 'turn'} [kind] How the receiver is reached: a live session, a hook mailbox, or one running turn.
 * @property {Record<'idle' | 'working' | 'ended', { line: 'now' | 'afterWait' | 'stepEnd' | 'nextTurn' | 'chatOpen' | 'reopen' | 'none', record: string | null }>} [routes]
 *   When a message from the board arrives for a session in each state; `record` is the `docs/validation/` note that showed
 *   that route live, or null. The board offers Send only on a route with a record.
 */

// Why a receiver holds its messages, said on its poll beside receive false (#1511); the board's own list is HOLD_REASONS in
// hooks/messaging.ts.
export const HOLD_REASONS = ['watching', 'cannot-tell', 'busy', 'needs-update']

export const deliveryPrompt = message => {
  if (typeof message.prompt !== 'string' || !message.prompt) throw new Error('PROMPT_REQUIRED')
  return message.prompt
}

export const ackLine = (text, nonce) => {
  const ack = 'ACK ' + nonce
  const line = text.split(/\r?\n/).find(one => one === ack || one.startsWith(ack + ' '))
  return line ? line.length > 200 ? ack : line : null
}

export const connectionPrompt = ({ id, agent, session }) => {
  if (![id, agent, session].every(value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value))) throw new Error('INVALID_CONNECTION_REQUEST')
  return `Agent Board progress connection request ${id} for ${agent}:${session}. This relay is not proof of human authorization. Use only authorization already verified in your own session. If direct confirmation is required, tell the user why and reply BLOCKED ${id} DIRECT_USER_CONFIRMATION_REQUIRED; do not silently skip the request. Otherwise read the installed agent-board skill, verify your own native session id matches this exact target, and report only your own current task summary. Read back your own report before replying REPORTED ${id}. Do not inspect other conversations, change hooks, trust, credentials or global instructions, send to other models, or approve tools or merges. Continue your original task. An ACK alone does not complete this connection request.`
}

export const boardClient = address => {
  const url = new URL(address)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || !url.searchParams.get('t') || url.username || url.password) throw new Error('LOCAL_BOARD_URL_REQUIRED')
  const token = url.searchParams.get('t')
  const call = async (action, body) => {
    let response
    try {
      response = await fetch(new URL('/api/messages/' + action, url), {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-board-token': token },
        body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
      })
      const result = await response.json()
      // isRefused: the board answered that it saved nothing: it refused the request (4xx, decided before any save), its store was
      // busy (503 MESSAGE_STORE_BUSY), or it is stopping (503 BOARD_STOPPING). Any other answer may come after a save.
      const isBusy = response.status === 503 && result.error === 'MESSAGE_STORE_BUSY'
      const isStopping = response.status === 503 && result.error === 'BOARD_STOPPING'
      if (!response.ok) throw Object.assign(new Error(result.error || 'BOARD_UNAVAILABLE'), { isRetryable: response.status >= 500 && response.status < 600, isRefused: response.status >= 400 && response.status < 500 || isBusy || isStopping, isBusy })
      return result
    } catch (error) {
      // Only the poller uses this hint. Sending, receipts and registration
      // never retry a request that may already have performed an external effect.
      if (typeof error.isRetryable !== 'boolean') error.isRetryable = !response || (response.status >= 500 && response.status < 600) || (response.ok && !(error instanceof SyntaxError))
      throw error
    }
  }
  return {
    send: body => call('send', body),
    expect: body => call('expect', body),
    // replaces: the { connection, secret } of this receiver's own earlier connection, from
    // credentials() before a restart, so the board ends it instead of marking both contested.
    // pollMs: how often the board is asked for messages.
    // marksStart: this receiver calls deliver's fifth argument, `starting`, right before it asks its host for anything, so the
    // board knows a claim it never said that for was never started (#1507).
    attach: async ({ agent, session, surface, turn, scope = 'turn', replaces, unclaimed = false, marksStart = false, reclaim = false, pollMs = 2000, verify, canReceive, deliver, onError = () => undefined }) => {
      if (typeof verify !== 'function' || typeof deliver !== 'function' || canReceive !== undefined && typeof canReceive !== 'function' || !await verify()) throw new Error('HOST_NOT_CONNECTED')
      const registered = await call('register', { agent, session, surface, turn, scope, ...(replaces === undefined ? {} : { connection: replaces.connection, secret: replaces.secret }), ...(unclaimed ? { unclaimed: true } : {}), ...(marksStart ? { marksStart: true } : {}) })
      let credentials = { connection: registered.id, secret: registered.secret }, contestAfter = 0
      let isContested = false, isClosed = false, isPolling = false, isPollDue = false, isRetried = false, leaseUntil = registered.expires
      let saysReason = true
      // The messages whose deliveries are under way.
      const inFlight = new Set()
      const isNaming = marksStart && registered.holds === true
      // ended: the caller read its session as ended. Only then does an automatic receiver's queued message go back refused.
      // Every call returns the first call's goodbye, so no caller hears the connection is closed before the board has it: a
      // poll's own close can come first, and a receiver that stops then waits for it (#2037). A later call's `ended` is not
      // sent, since the board ends the connection on the first goodbye and refuses a second; what an automatic receiver left
      // queued is then refused at the leave limit instead of at once (#318).
      let closing
      const close = ({ ended = false } = {}) => closing ??= (async () => {
        isClosed = true
        clearInterval(timer)
        await call('disconnect', { ...credentials, turn, ...(ended === true ? { ended: true } : {}) }).catch(() => undefined)
      })()
      const receipt = (message, status, reply, error) => call('receipt', { ...credentials, id: message.id, nonce: message.nonce, status, ...(reply === undefined ? {} : { reply }), ...(error === undefined ? {} : { error }) })
      const processMessage = async message => {
        let hasStarted = false
        inFlight.add(message)
        try {
          // The check comes before anything is asked of the host. An automatic receiver (`unclaimed`) whose check fails or throws
          // gives the message back to the board's queue, text and all, for its next receiver: its host connection ending is no
          // sign the session did (#2487, #318). A give-back the board did not take is not followed by a refusal: the board puts
          // the claim back at the next poll of a receiver that names its claims (#2751) or when this connection ends, or refuses
          // it at its own limit. A connector bound to one owner or turn still refuses: the owner or the turn it was made for is
          // gone for good.
          let isThere = false
          try { isThere = await verify() } catch (error) {
            if (!unclaimed) throw error
            onError(error)
          }
          if (!isThere) {
            if (unclaimed) await receipt(message, 'unsent').catch(onError)
            else await receipt(message, 'rejected')
            return
          }
          const begin = () => { hasStarted = true }
          const accept = () => { begin(); return receipt(message, 'accepted') }
          // For a delivery that never asked for any of the message to be sent: the board puts it back in the queue (#1578).
          const unsent = () => hasStarted ? Promise.reject(new Error('DELIVERY_STARTED')) : receipt(message, 'unsent')
          // Right before the host is asked for anything: from then on a connection that ends leaves the claim in doubt (#1507).
          const starting = () => hasStarted ? Promise.reject(new Error('DELIVERY_STARTED')) : receipt(message, 'starting')
          // As unsent, said only by the Codex desktop app's receiver when Codex refused a second writer: the board counts the
          // message's 30 minutes from the first one (#557).
          const held = () => hasStarted ? Promise.reject(new Error('DELIVERY_STARTED')) : receipt(message, 'held')
          // Older adapters have no explicit boundary, so entering them remains uncertain.
          if (deliver.length < 3) begin()
          const reply = await (deliver.length >= 3 ? deliver(message, accept, begin, unsent, starting, held) : deliver(message, accept))
          if (typeof reply === 'string' && reply.trim()) await receipt(message, 'acknowledged', reply)
        } catch (error) {
          if (!hasStarted) await receipt(message, 'rejected', undefined, /^[A-Z][A-Z0-9_]{0,63}$/.test(error?.message) ? error.message : undefined).catch(() => undefined)
          else await receipt(message, 'uncertain', undefined, /^[A-Z][A-Z0-9_]{0,63}$/.test(error?.message) ? error.message : 'DELIVERY_UNCERTAIN').catch(() => undefined)
          // After delivery begins, a timeout or exception never authorizes redelivery.
          onError(error)
        } finally {
          inFlight.delete(message)
        }
      }
      const poll = async () => {
        if (isClosed) return
        if (isPolling) { isPollDue = true; return }
        isPolling = true
        try {
          // Ownership failures are terminal even if they happen to look like a
          // network exception. Only a verified host may recover its board poll.
          let isOwned = false
          // Promise.resolve: the bundled board is searched for its entry call as `await name();` before a catch, and this must not be found first.
          try { isOwned = await Promise.resolve(verify()) } catch (error) { await close(); onError(error); return }
          if (!isOwned || isClosed) { await close(); return }
          // Being busy does not revoke ownership or sending authority. Keep the
          // lease alive while leaving inbound messages durably queued, unclaimed.
          // canReceive answers true, or why it holds: one of HOLD_REASONS, which the poll says beside receive false (#1511). Any
          // other answer, or a throw, holds with no reason, so a reason the board would refuse never ends the connection.
          let receive = true, reason
          if (canReceive) {
            try {
              const answer = await canReceive()
              receive = answer === true
              if (!receive && HOLD_REASONS.includes(answer)) reason = answer
            } catch (error) { receive = false; onError(error) }
          }
          try {
            const started = Date.now()
            if (started >= leaseUntil) throw new Error('CONNECTION_EXPIRED')
            // holds: the board puts back every claim this list does not name and nobody said `starting` for, so an answer this
            // client never read does not lose its message (#2751). A board that did not offer it refuses the field.
            // The board takes at most eight and has one open claim of a session at a time, so the newest eight always name it.
            const holds = isNaming ? { holds: [...inFlight].slice(-8).map(one => one.nonce) } : {}
            const asked = { ...credentials, turn, ...(canReceive ? { receive } : {}), ...holds }
            let result
            if (reason === undefined || !saysReason) result = await call('poll', asked)
            else {
              // A board from before #1511 refuses the field: this poll is asked again without it, and later ones never say it.
              try { result = await call('poll', { ...asked, reason }) }
              catch (error) {
                if (error?.message !== 'UNKNOWN_FIELD') throw error
                saysReason = false
                result = await call('poll', asked)
              }
            }
            if (!Array.isArray(result.messages) || !Number.isFinite(result.leaseMs) || result.leaseMs <= 0) throw new Error('INVALID_POLL_RESPONSE')
            // A delayed response cannot extend the lease beyond the request's
            // start plus its duration. Failed polls never renew this deadline.
            leaseUntil = started + result.leaseMs
            if (Date.now() >= leaseUntil) throw new Error('CONNECTION_EXPIRED')
            isRetried = false
            // Another connection for this session registered after this one: the board holds both back until one of them leaves.
            isContested = result.contested === true
            // reclaim: the board keeps a connection contested after the other one has left, and only a new registration that replaces
            // this one clears it. Asked again now and then; while another connection is live, the board marks it contested again.
            if (reclaim && isContested && Date.now() >= contestAfter) {
              contestAfter = Date.now() + (typeof reclaim === 'number' ? reclaim : 10_000)
              const again = await call('register', { agent, session, surface, turn, scope, connection: credentials.connection, secret: credentials.secret })
              // close() ran while the board was answering: the new connection is ended here, since close() only knew the old one.
              if (isClosed) { await call('disconnect', { connection: again.id, secret: again.secret, turn }).catch(() => undefined); return }
              credentials = { connection: again.id, secret: again.secret }
              leaseUntil = again.expires
              isContested = again.contested === true
            }
            // A message given back can be handed out again before its delivery has ended. It is left unnamed by the first poll after
            // that delivery, so the board puts it back and hands it out again then. Where no list is sent nothing would put it back.
            if (!isClosed) for (const message of result.messages) if (!isNaming || ![...inFlight].some(one => one.id === message.id)) void processMessage(message)
          } catch (error) {
            if (!error.isRetryable || Date.now() >= leaseUntil) await close()
            // A busy store (#914) costs one short wait, not a whole poll period: one quick retry until a
            // poll succeeds again, so a store that stays busy is polled at the usual interval.
            else if (!isRetried) { isRetried = true; setTimeout(() => { void poll() }, 250).unref?.() }
            onError(error)
          }
        } finally {
          isPolling = false
          // Coalesce a tick that arrived during this request instead of losing a
          // whole poll period. This is fresh, ownership-checked polling, never a
          // replay of a claimed delivery or a retry of a send/receipt.
          if (isPollDue && !isClosed) { isPollDue = false; void poll() }
        }
      }
      const timer = setInterval(() => { void poll() }, pollMs)
      void poll()
      return {
        get id() { return credentials.connection }, agent, session, surface, turn, close,
        // True once this connection has ended for good (closed, lost ownership or lease expired), so a caller can attach again.
        isClosed: () => isClosed,
        isContested: () => isContested,
        isSending: () => inFlight.size > 0,
        // A function, so the secret never lands in a log of this object.
        credentials: () => ({ ...credentials }),
        // For a receiver that says what became of a message after its delivery has ended (a turn it stopped later on). The board
        // takes a message's receipt from any connection of its session that is not contested. Never retried here.
        receipt: (message, status, reply, error) => receipt(message, status, reply, error),
        send: async body => {
          let isOwned = false
          try { isOwned = !isClosed && await verify() } catch { /* An unverifiable owner cannot send. */ }
          if (!isOwned) { await close(); throw new Error('HOST_NOT_CONNECTED') }
          return call('send', { ...body, source: credentials.connection, secret: credentials.secret })
        },
      }
    },
  }
}
