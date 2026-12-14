// The Codex desktop app receiver (#557): a board reply to an idle Codex app conversation runs that conversation's next
// turn in the background with Codex's own resume command, once the app no longer holds it. Synthetic data only: a stand-in
// board client (or, where its timing matters, the real one against a stand-in board on 127.0.0.1) and a stand-in run, so no
// Codex program, Codex home or board server is touched.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context)
    } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
      return next(`${specifier}.ts`, context)
    }
  },
})

const { EN } = await import('../hooks/strings-en.ts')
const { ZH_TW } = await import('../hooks/i18n.ts')
const { ZH_CN } = await import('../hooks/strings-zh-cn.ts')
const { SURFACE_IDS, isRoute, routeLine, sendDecision } = await import('../hooks/messaging.ts')
const { RECEIVER_ROUTES } = await import('../hooks/receiver-routes.ts')
const { routeText } = await import('../hooks/serve.ts')
const { checkLiveResumeRecord, disallowedPermissionFlag, runBackgroundProcess } = await import('../scripts/background-resume.ts')
const { CODEX_APP_ORIGINATOR, isWriterHeld, startCodexAppReceiver } = await import('../scripts/codex-app-receiver.ts')
const { messagingReceiver } = await import('../hooks/receivers/codex-app.ts')
const { boardClient } = await import('../scripts/message-client.mjs')

const THREAD = '11111111-2222-4333-8444-555555555555'
const OTHER = '66666666-7777-4888-8999-aaaaaaaaaaaa'
const DIR = process.cwd()
const NONCE = 'AB12CD'
const EXE = process.platform === 'win32' ? 'C:\\synthetic\\codex.exe' : '/synthetic/codex'
const message = { id: 'AB-APP-1', nonce: NONCE, prompt: `Synthetic board reply: Blue.\nReply with the line ACK ${NONCE} first.` }
// Codex 0.167's error output as it printed it in the test home on 11-22 while an app-server held the conversation, as the
// desktop app holds it (#557): two log lines, then the error line, which wraps Codex's sentence in the resume request's
// own failure and its error code.
const printed = id => `2026-11-22T10:19:42.258094Z ERROR codex_core::session::session: failed to initialize thread persistence: thread-store conflict: thread ${id} already has an active writer\n`
  + `2026-11-22T10:19:42.258206Z ERROR codex_core::session: Failed to create session: thread-store conflict: thread ${id} already has an active writer\n`
  + `Error: thread/resume: thread/resume failed: thread ${id} already has an active writer (code -32600)\n`
const writerHeld = { started: true, exitCode: 1, timedOut: false, spawnErrorCode: null, spawnErrorMessage: null, stdout: '', stderr: printed(THREAD), hasStdout: false, isStderrCut: false, isOutputOpen: false }
const answered = { started: true, exitCode: 0, timedOut: false, spawnErrorCode: null, spawnErrorMessage: null, stdout: `ACK ${NONCE}\nBlue it is.\n`, stderr: '', hasStdout: true, isStderrCut: false, isOutputOpen: false }

// A stand-in board client: attach() keeps what the receiver gave it, so a test can deliver a message the way the board would.
const fakeClient = () => {
  const attached = new Map()
  return {
    attached,
    attach: async options => {
      if (!await options.verify()) throw new Error('HOST_NOT_CONNECTED')
      let isClosed = false
      const one = { options, closed: [], sending: 0, close: async how => { isClosed = true; one.closed.push(how ?? {}) }, isClosed: () => isClosed, isContested: () => false, isSending: () => one.sending > 0 }
      attached.set(options.session, one)
      return one
    },
  }
}
// The five callbacks the board client hands a delivery, each counting its calls.
const callbacks = () => {
  const said = []
  return {
    said,
    accept: async () => { said.push('accepted') },
    begin: () => { said.push('begin') },
    unsent: async () => { said.push('unsent') },
    starting: async () => { said.push('starting') },
    held: async () => { said.push('held') },
  }
}
const deliverWith = (one, cb) => one.options.deliver(message, cb.accept, cb.begin, cb.unsent, cb.starting, cb.held)
// As the board client does it: the delivery counts as in flight until its receipt has been sent, after the run is over.
const processWith = async (one, cb, receipt) => {
  one.sending += 1
  try {
    const reply = await deliverWith(one, cb)
    await receipt()
    return reply
  } finally { one.sending -= 1 }
}

const receiver = (over = {}) => {
  const client = fakeClient(), runs = []
  let clock = 0
  const state = new Map([[THREAD, 'idle']])
  const results = over.results ?? [answered]
  const app = startCodexAppReceiver({
    boardUrl: 'http://127.0.0.1:9/?t=synthetic', client, executable: EXE, tickMs: 60_000, retryMs: 30_000,
    sessions: over.sessions ?? (() => [{ id: THREAD, dir: DIR }]),
    stateOf: id => state.get(id),
    isTaken: over.isTaken ?? (() => false),
    now: () => clock,
    run: async (program, options) => { runs.push({ program, options }); return results[Math.min(runs.length - 1, results.length - 1)] },
    giveBackWaitMs: 0, onError: over.onError, ...(over.isAppOpen === undefined ? {} : { isAppOpen: over.isAppOpen }), ...(over.codexHome === undefined ? {} : { codexHome: over.codexHome }),
    env: { PATH: 'synthetic', AGENT_BOARD_TOKEN_SYNTHETIC: 'x', CODEX_INTERNAL_ORIGINATOR_OVERRIDE: CODEX_APP_ORIGINATOR, CODEX_HOME: 'synthetic-home' },
  })
  return { app, client, runs, state, advance: ms => { clock += ms } }
}

test('the Codex desktop app has its own surface, and its idle route reopens the conversation while the daemon\'s uses "afterWait" (#557, #1814)', () => {
  assert.equal(SURFACE_IDS.codexApp, 'Codex desktop app')
  assert.equal(CODEX_APP_ORIGINATOR, 'Codex Desktop')
  const live = RECEIVER_ROUTES.find(one => one.agent === 'codex' && one.kind === 'live')
  assert.equal(routeLine(live.routes.idle, SURFACE_IDS.codexApp), 'reopen')
  assert.equal(routeLine(live.routes.idle, SURFACE_IDS.codexDaemon), 'afterWait')
  const connection = surface => ({ id: 'c-' + surface, agent: 'codex', session: THREAD, surface, turn: 'session', scope: 'session', expires: Date.now() + 60_000 })
  for (const [surface, line] of [[SURFACE_IDS.codexApp, 'reopen'], [SURFACE_IDS.codexDaemon, 'afterWait']]) {
    const one = connection(surface)
    const idle = sendDecision(one.id, [one], [], () => 'idle', RECEIVER_ROUTES, Date.now())
    assert.equal(idle.canSend, true, surface)
    assert.equal(idle.line, line, surface)
  }
  // Never mid-turn: a running conversation refuses the app's route.
  const one = connection(SURFACE_IDS.codexApp)
  assert.equal(sendDecision(one.id, [one], [], () => 'working', RECEIVER_ROUTES, Date.now()).canSend, false)
  // The shared background-resume check reads the same per-surface line and note.
  assert.equal(checkLiveResumeRecord('codex', 'idle', RECEIVER_ROUTES, SURFACE_IDS.codexApp, 'live').ok, true)
  assert.equal(checkLiveResumeRecord('codex', 'idle', RECEIVER_ROUTES, SURFACE_IDS.codexDaemon, 'live').ok, false)
  assert.equal(checkLiveResumeRecord('codex', 'working', RECEIVER_ROUTES, SURFACE_IDS.codexApp, 'live').ok, false)
})

test('a per-surface line must name a surface of its route and a known line', () => {
  const base = { line: 'now', record: 'docs/validation/synthetic.md', surfaces: ['CLI', 'Web'] }
  assert.equal(isRoute({ ...base, surfaceLines: { Web: 'reopen' } }), true)
  assert.equal(isRoute({ ...base, surfaceLines: { TUI: 'reopen' } }), false, 'surface outside the route')
  assert.equal(isRoute({ ...base, surfaceLines: { Web: 'soon' } }), false, 'unknown line')
  assert.equal(isRoute({ ...base, surfaceLines: ['reopen'] }), false, 'a list')
  assert.equal(isRoute({ ...base, surfaceLines: null }), false, 'null')
  assert.equal(routeLine({ ...base, surfaceLines: { Web: 'reopen' } }, 'CLI'), 'now')
  // A surface named like a property every object inherits reads the route's own line.
  assert.equal(routeLine({ ...base, surfaceLines: { Web: 'reopen' } }, 'constructor'), 'now')
})

test('the card for a Codex app conversation says the turn runs in the background once the app is quit, in every language', () => {
  for (const s of [EN, ZH_TW, ZH_CN]) {
    const text = routeText('reopen', true, 'codex', s, 'idle', undefined, SURFACE_IDS.codexApp)
    assert.equal(text, s.serveLineReopenCodexApp)
    assert.notEqual(text, s.serveLineReopen)
    assert.ok(text.length > 20)
  }
  assert.match(EN.serveLineReopenCodexApp, /background/)
  assert.match(EN.serveLineReopenCodexApp, /quit/i)
  // Other surfaces keep the shared wording.
  assert.equal(routeText('reopen', true, 'codex', EN, 'idle', undefined, SURFACE_IDS.codexDaemon), EN.serveLineReopen)
})

// Live run 2026-11-22: a reply sent while the app still held the conversation sat queued, and the card said the turn was
// already running. Until the app lets go, the card says the reply waits here for the app to be quit.
test('a Codex app card says a sent reply waits here until the app is fully quit, and that the turn runs only once it is taken, in every language', async () => {
  const { buildView } = await import('../hooks/view.ts')
  const { parseProgress } = await import('../hooks/parse.ts')
  const { serveModel, servePage } = await import('../hooks/serve.ts')
  const { shownMessages } = await import('../hooks/queued-store.ts')
  const { pageDom } = await import('./e2e/lib/surfaces.mjs')
  for (const s of [EN, ZH_TW, ZH_CN]) {
    const now = Date.now()
    const file = `## Synthetic\n<!-- auto session=abcdef01 agent=codex resume=${THREAD} state=waiting updated=${new Date(now).toISOString()} -->\n### App wording\n- [?] Orange or teal?\n<!-- /auto session=abcdef01 -->\n`
    const view = buildView(parseProgress(file), [], null, now, 0, {}, s)
    const connections = [{ id: 'conn-app', agent: 'codex', session: THREAD, surface: SURFACE_IDS.codexApp, turn: 'session', scope: 'session', expires: now + 60_000 }]
    const group = { now, repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [] }
    const sent = status => [{ id: 'AB-APP-2', target: 'conn-app', turn: 'session', from: 'board', to: `codex:${THREAD}`, text: 'Teal', hash: '0'.repeat(64), origin: 'local', status, updated: now, reply: '', error: '', hops: 1, claimed: 0, line: 'reopen', surface: SURFACE_IDS.codexApp }]
    // The page gets the store's messages as the board shows them (hooks/queued-store.ts), which leave the surface out.
    const model = messages => serveModel(view, [], s, new Set(), false, { connections, mailboxes: [], messages: shownMessages({ messages, mailboxes: [] }) }, false, group, RECEIVER_ROUTES)
    const ok = async () => ({ ok: true, json: async () => ({ ok: true }) })
    // The press itself: the words shown while the board takes the message, and after it answers with no note of its own.
    let release
    const press = await pageDom(servePage(s, 'synthetic-nonce'), model([]), () => new Promise(done => { release = done }))
    press.cards().flatMap(card => press.buttons(card)).find(one => one.textContent === s.pgWriteOwn).click()
    press.inputs(press.cards()[0])[0].value = 'Teal'
    press.cards().flatMap(card => press.buttons(card)).find(one => one.textContent.startsWith(s.serveSend('Codex'))).click()
    await new Promise(done => setImmediate(done))
    // In flight it reads Sending, as every route does (#1843, B4); never that the turn already runs.
    assert.ok(press.text().includes(s.statusSending), press.text())
    assert.ok(!press.text().includes(s.serveReopenRunning), press.text())
    release({ ok: true, json: async () => ({ ok: true, receipt: { id: 'AB-APP-2', status: 'queued', line: 'reopen', isMailbox: false } }) })
    await press.flush()
    assert.ok(press.text().includes(s.serveReopenWaitingCodexApp), press.text())
    // The receipt after a redraw, in the board's words (hooks/message-status.ts): queued waits for the app to quit; taken (accepted) reads delivered.
    const queued = (await pageDom(servePage(s, 'synthetic-nonce'), model(sent('queued')), ok)).text()
    assert.ok(queued.includes(s.statusQueued(s.statusWhenReopen)), queued)
    assert.ok(!queued.includes(s.serveReopenRunning), queued)
    const accepted = (await pageDom(servePage(s, 'synthetic-nonce'), model(sent('accepted')), ok)).text()
    assert.ok(accepted.includes(s.statusDelivered('')), accepted)
    assert.ok(!accepted.includes(s.statusQueued('')), accepted)
    assert.ok(s.serveReopenWaitingCodexApp.length > 20)
    // The message's own limit: an app left open does not keep the reply waiting for ever.
    assert.match(s.serveReopenWaitingCodexApp, /30/)
  }
  assert.match(EN.serveReopenWaitingCodexApp, /quit/i)
})

test('while the receiver runs a Codex app turn past the 20-second clock, the card reads Delivered, not Unsure, until the receiver lets go', async () => {
  const { buildView } = await import('../hooks/view.ts')
  const { parseProgress } = await import('../hooks/parse.ts')
  const { serveModel, servePage } = await import('../hooks/serve.ts')
  const { shownMessages } = await import('../hooks/queued-store.ts')
  const { pageDom } = await import('./e2e/lib/surfaces.mjs')
  const ok = async () => ({ ok: true, json: async () => ({ ok: true }) })
  for (const s of [EN, ZH_TW, ZH_CN]) {
    const now = Date.now()
    const file = `## Synthetic\n<!-- auto session=abcdef01 agent=codex resume=${THREAD} state=waiting updated=${new Date(now).toISOString()} -->\n### App wording\n- [?] Orange or teal?\n<!-- /auto session=abcdef01 -->\n`
    const view = buildView(parseProgress(file), [], null, now, 0, {}, s)
    const group = { now, repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [] }
    // A model turn takes longer than the board's 20-second clock (NOW_ROUTE_MS in hooks/message-status.ts): the receiver
    // said `starting` and runs it.
    const claimed = now - 25_000
    const taken = (over = {}) => [{ id: 'AB-APP-3', target: 'conn-app', turn: 'session', from: 'board', to: `codex:${THREAD}`, text: 'Teal', hash: '0'.repeat(64), origin: 'local', status: 'uncertain', updated: claimed, reply: '', error: '', hops: 1, claimed, line: 'reopen', surface: SURFACE_IDS.codexApp, ...over }]
    const card = async (messages, expires = now + 60_000) => {
      const held = messages.map(one => ({ ...one, ...('holdUntil' in one ? {} : { holdUntil: expires }) }))
      const model = serveModel(view, [], s, new Set(), false, { connections: [], mailboxes: [], messages: shownMessages({ messages: held, mailboxes: [] }) }, false, group, RECEIVER_ROUTES)
      return { text: (await pageDom(servePage(s, 'synthetic-nonce'), model, ok)).text(), shown: model.asks[0]?.receipt?.shown }
    }
    const running = await card(taken())
    assert.equal(running.shown?.state, 'delivered')
    assert.ok(running.text.includes(running.shown.line), running.text)
    // A claim the receiver never said `starting` for was not run here, and a receiver that let go no longer vouches for the turn.
    for (const { text, shown } of [await card(taken({ awaitsStart: true })), await card(taken({ holdUntil: undefined })), await card(taken(), now - 1)]) {
      assert.equal(shown?.state, 'unsure')
      assert.ok(text.includes(shown.line), text)
      assert.ok(!text.includes(running.shown.line), text)
    }
  }
})

test('the receiver\'s own record names the app surface and the reopen route the board ships', () => {
  assert.equal(messagingReceiver.agent, 'codex')
  assert.equal(messagingReceiver.kind, 'live')
  assert.deepEqual(messagingReceiver.surfaces.map(one => one.id), [SURFACE_IDS.codexApp])
  assert.equal(messagingReceiver.routes.idle.line, 'reopen')
  assert.deepEqual(messagingReceiver.routes.idle.surfaces, [SURFACE_IDS.codexApp])
  assert.equal(messagingReceiver.routes.working.line, 'stepEnd')
  assert.equal(messagingReceiver.routes.working.record, null)
})

test('a reply runs Codex\'s own resume command in the conversation\'s folder, in its default permission mode, and its ACK is the receipt', async () => {
  const { app, client, runs } = receiver()
  await app.tick()
  const one = client.attached.get(THREAD)
  assert.ok(one, 'attached')
  assert.equal(one.options.agent, 'codex')
  assert.equal(one.options.surface, SURFACE_IDS.codexApp)
  assert.equal(one.options.scope, 'session')
  assert.equal(one.options.marksStart, true)
  assert.equal(await one.options.canReceive(), true)
  const cb = callbacks()
  const reply = await deliverWith(one, cb)
  assert.equal(reply, `ACK ${NONCE} Blue it is.`)
  assert.deepEqual(cb.said, ['starting', 'begin'])
  assert.equal(runs.length, 1)
  const { program, options } = runs[0]
  assert.equal(program.isShell, false)
  const args = program.command === EXE ? program.args : program.args.slice(1)
  assert.deepEqual(args, ['exec', 'resume', '--skip-git-repo-check', THREAD, '-'])
  assert.equal(disallowedPermissionFlag(args), null)
  assert.equal(options.cwd, DIR)
  assert.equal(options.stdin, message.prompt)
  // The board's address, token and the app's own name stay out of the Codex program's environment; its Codex home does not.
  assert.equal(options.env.AGENT_BOARD_TOKEN_SYNTHETIC, undefined)
  assert.equal(options.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE, undefined)
  assert.equal(options.env.CODEX_HOME, 'synthetic-home')
  // One mark is added, for the board's own hooks in that run: its SessionEnd ends the run, not the conversation.
  assert.equal(options.env.AGENT_BOARD_BACKGROUND_TURN, '1')
  app.kill()
})

test('a reply runs in the Codex home the board found the conversation in, when the board names one', async () => {
  // The board finds app conversations in the Codex home `--codex-dir` names; the run that resumes one reads that home, or
  // Codex cannot find the conversation (after round 5 of #1771).
  for (const [name, codexHome, expected] of [['named', 'chosen-home', 'chosen-home'], ['not named', undefined, 'synthetic-home']]) {
    const { app, client, runs } = receiver({ codexHome })
    await app.tick()
    assert.equal(await deliverWith(client.attached.get(THREAD), callbacks()), `ACK ${NONCE} Blue it is.`, name)
    assert.equal(runs[0].options.env.CODEX_HOME, expected, name)
    app.kill()
  }
})

test('while the app still holds the conversation, nothing was sent: the message goes back to the queue and waits 30 seconds, each time it is refused', async () => {
  const { app, client, runs, advance } = receiver({ results: [writerHeld, writerHeld, answered] })
  await app.tick()
  const one = client.attached.get(THREAD)
  for (const time of ['first', 'second']) {
    const cb = callbacks()
    assert.equal(await deliverWith(one, cb), undefined, time)
    // `held`, not `unsent`: only Codex's refusal starts the board's 30 minutes (hooks/messaging.ts).
    assert.deepEqual(cb.said, ['starting', 'held'], `given back as held, never begun (${time} refusal)`)
    assert.equal(await one.options.canReceive(), false, time)
    advance(29_999)
    assert.equal(await one.options.canReceive(), false, time)
    advance(1)
    assert.equal(await one.options.canReceive(), true, time)
  }
  const again = callbacks()
  assert.equal(await deliverWith(one, again), `ACK ${NONCE} Blue it is.`)
  assert.deepEqual(again.said, ['starting', 'begin'])
  assert.equal(runs.length, 3)
  app.kill()
})

test('a refusal the app repeats past 30 minutes is still given back as held: the board, not the receiver, counts the message\'s time', async () => {
  const { app, client, runs, advance } = receiver({ results: [writerHeld] })
  await app.tick()
  const one = client.attached.get(THREAD)
  for (const after of [0, 31 * 60 * 1000]) {
    advance(after)
    const cb = callbacks()
    assert.equal(await deliverWith(one, cb), undefined)
    assert.deepEqual(cb.said, ['starting', 'held'], `given back as held, never begun (${after / 60_000} minutes on)`)
  }
  assert.equal(runs.length, 2)
  app.kill()
})

test('only Codex\'s own writer refusal reads as nothing sent', () => {
  // Codex 0.167's own words: `thread <id> already has an active writer`, as Codex prints it (above), or inside a thread-store
  // conflict after `Error: `.
  const held = result => isWriterHeld(result, THREAD)
  assert.equal(held(writerHeld), true)
  assert.equal(held({ ...writerHeld, stderr: `Error: thread-store conflict: thread ${THREAD} already has an active writer\n` }), true, 'the thread-store conflict alone')
  assert.equal(held({ ...writerHeld, stderr: `Error: thread ${THREAD} already has an active writer` }), true, 'without the thread-store prefix')
  assert.equal(held({ ...writerHeld, stderr: `warning: synthetic notice\r\nthread-store conflict: thread ${THREAD} already has an active writer.\r\n` }), true, 'after another line, with a full stop')
  assert.equal(held({ ...writerHeld, exitCode: 0 }), false, 'a run that ended well')
  assert.equal(held({ ...writerHeld, stdout: `ACK ${NONCE}\n` }), false, 'a run that answered')
  assert.equal(held({ ...writerHeld, stdout: 'Some reply text' }), false, 'a run that said something')
  assert.equal(held({ ...writerHeld, timedOut: true }), false, 'a run that timed out')
  assert.equal(held({ ...writerHeld, stderr: 'Error: model request failed' }), false, 'another failure')
  assert.equal(held({ ...writerHeld, stderr: `Error: thread-store conflict: thread ${THREAD} could not be read` }), false, 'a thread-store conflict that names no writer')
  assert.equal(held({ ...writerHeld, stderr: 'Error: thread-store conflict: no active writer' }), false, 'a conflict that says there is no writer')
  assert.equal(held({ ...writerHeld, stderr: `Error: thread-store conflict: thread ${OTHER} already has an active writer` }), false, 'another conversation\'s writer')
  assert.equal(held({ ...writerHeld, stderr: `Error: retried after thread ${THREAD} already has an active writer, then failed` }), false, 'inside a longer line')
  assert.equal(held({ ...writerHeld, stderr: `Error: thread ${THREAD} already has an active writer\nError: turn failed after writing` }), false, 'not the last line')
  assert.equal(held({ ...writerHeld, started: false }), false, 'never started')
  assert.equal(held({ ...writerHeld, hasStdout: true }), false, 'a run that printed something before the output kept')
  assert.equal(held({ ...writerHeld, isStderrCut: true }), false, 'an error output too long to keep whole')
  assert.equal(held({ ...writerHeld, isOutputOpen: true }), false, 'a run read before its output had closed')
  for (const field of ['hasStdout', 'isStderrCut', 'isOutputOpen']) {
    const { [field]: _said, ...unsaid } = writerHeld
    assert.equal(held(unsaid), false, `a result that does not say ${field}`)
  }
})

test('Codex\'s refusal as it prints it while the app holds the conversation reads as nothing sent', () => {
  const held = result => isWriterHeld(result, THREAD)
  assert.equal(held({ ...writerHeld, stderr: printed(THREAD) }), true)
  assert.equal(held({ ...writerHeld, stderr: printed(THREAD).replaceAll('\n', '\r\n') }), true, 'with Windows line ends')
  assert.equal(held({ ...writerHeld, stderr: printed(OTHER) }), false, 'another conversation')
  assert.equal(held({ ...writerHeld, stderr: printed(THREAD).replace('(code -32600)', '(code -32603)') }), false, 'another error code')
  assert.equal(held({ ...writerHeld, stderr: printed(THREAD).replace('(code -32600)', '(code -32600), retrying') }), false, 'more after the code')
  assert.equal(held({ ...writerHeld, stderr: printed(THREAD).replace('thread/resume failed: thread', 'thread/resume failed: turn ran, then thread') }), false, 'other words in the wrapper')
  assert.equal(held({ ...writerHeld, stderr: printed(THREAD).replace('Error: thread/resume: ', 'Error: turn/start: ') }), false, 'another request')
  // Only the line Codex was seen to print: the resume request's wrapper never goes without its code, with a full stop, or
  // around a thread-store conflict (round 5 of #1771).
  const wrapped = `Error: thread/resume: thread/resume failed: thread ${THREAD} already has an active writer`
  assert.equal(held({ ...writerHeld, stderr: `${wrapped}\n` }), false, 'the wrapper without the code')
  assert.equal(held({ ...writerHeld, stderr: `${wrapped}.\n` }), false, 'the wrapper with a full stop and no code')
  assert.equal(held({ ...writerHeld, stderr: `${wrapped} (code -32600).\n` }), false, 'a full stop after the code')
  assert.equal(held({ ...writerHeld, stderr: `Error: thread/resume: thread/resume failed: thread-store conflict: thread ${THREAD} already has an active writer (code -32600)\n` }), false, 'the wrapper around a thread-store conflict')
  // The line as Codex printed it, not trimmed: spaces before or after it are another line (after round 5 of #1771).
  assert.equal(held({ ...writerHeld, stderr: printed(THREAD).replace('Error: thread/resume:', '  Error: thread/resume:') }), false, 'with spaces before it')
  assert.equal(held({ ...writerHeld, stderr: printed(THREAD).replace('(code -32600)\n', '(code -32600)  \n') }), false, 'with spaces after it')
  assert.equal(held({ ...writerHeld, stderr: `${printed(THREAD)}  \n\n` }), true, 'with blank lines after it')
  assert.equal(held({ ...writerHeld, stderr: `${printed(THREAD)}Error: turn failed after writing\n` }), false, 'not the last line')
})

// A stand-in Codex: this Node, printing what a test asks for, then failing.
const standIn = (stdout, stderr) => ({ command: process.execPath, isShell: false, args: ['-e', `process.stdout.write(${JSON.stringify(stdout)}); process.stderr.write(${JSON.stringify(stderr)}); process.exitCode = 1`] })
const sentence = printed(THREAD)

test('a run that printed anything, however far back, is never read as unsent', async () => {
  const quiet = await runBackgroundProcess(standIn('', sentence), { maxWaitMs: 20_000 })
  assert.deepEqual([quiet.exitCode, quiet.hasStdout, quiet.isStderrCut, quiet.isOutputOpen, isWriterHeld(quiet, THREAD)], [1, false, false, false, true], 'the refusal alone')
  // An answer, then more blanks than the 8,000 characters of output kept: the kept part is blank, the run is not.
  const answer = await runBackgroundProcess(standIn(`ACK ${NONCE}\nBlue it is.\n${' '.repeat(8001)}`, sentence), { maxWaitMs: 20_000 })
  assert.equal(answer.stdout.trim(), '', 'the kept output is blank')
  assert.deepEqual([answer.hasStdout, isWriterHeld(answer, THREAD)], [true, false])
})

test('an error output too long to keep whole is never read as unsent', async () => {
  const long = await runBackgroundProcess(standIn('', `${'warning: synthetic notice\n'.repeat(100)}${sentence}`), { maxWaitMs: 20_000 })
  assert.deepEqual([long.hasStdout, long.isStderrCut, isWriterHeld(long, THREAD)], [false, true, false])
})

test('a refusal read while a child of the run still holds its output is uncertain, never held', async () => {
  // The program writes the refusal and exits, but a program it started still holds the output open and writes later: the
  // runner reads the run two seconds after the exit, before the output has closed, so it cannot know nothing more came.
  // The later program is started detached: on Windows a Node program ends the programs it started, unless detached, when
  // it exits, which Codex does not do to the programs it starts.
  const late = 'setTimeout(() => process.stdout.write("late answer"), 3000)'
  const parent = `const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', ${JSON.stringify(late)}], { stdio: ['ignore', 'inherit', 'inherit'], detached: true }).unref(); process.stderr.write(${JSON.stringify(sentence)}); process.exitCode = 1`
  const open = await runBackgroundProcess({ command: process.execPath, isShell: false, args: ['-e', parent] }, { maxWaitMs: 20_000 })
  assert.deepEqual([open.exitCode, open.hasStdout, open.isOutputOpen, isWriterHeld(open, THREAD)], [1, false, true, false])
})

// The board client's error for an answer that saved nothing because the message store was busy (scripts/message-client.mjs).
const busy = () => Object.assign(new Error('MESSAGE_STORE_BUSY'), { isBusy: true, isRefused: true, isRetryable: true })

test('a busy store is asked for the held give-back again until it saves it', async () => {
  const errors = []
  const { app, client, runs } = receiver({ results: [writerHeld], onError: error => errors.push(error.message) })
  await app.tick()
  const cb = callbacks()
  let asks = 0
  cb.held = async () => { cb.said.push('held'); asks += 1; if (asks <= 2) throw busy() }
  assert.equal(await deliverWith(client.attached.get(THREAD), cb), undefined)
  assert.deepEqual(cb.said, ['starting', 'held', 'held', 'held'], 'asked again, never begun')
  assert.deepEqual(errors, ['MESSAGE_STORE_BUSY'], 'a store that stays busy is reported once')
  assert.equal(runs.length, 1)
  app.kill()
})

test('a store that stays busy is asked for a give-back five times at most, and an answer that may have saved it is never asked again', async () => {
  for (const [name, failure, asked] of [['busy', busy, 5], ['server error', () => Object.assign(new Error('BOARD_UNAVAILABLE'), { isRetryable: true, isRefused: false }), 1], ['no answer', () => new Error('fetch failed'), 1]]) {
    const errors = []
    const { app, client, runs } = receiver({ results: [writerHeld], onError: error => errors.push(error.message) })
    await app.tick()
    const cb = callbacks()
    cb.held = async () => { cb.said.push('held'); throw failure() }
    assert.equal(await deliverWith(client.attached.get(THREAD), cb), undefined, name)
    assert.deepEqual(cb.said, ['starting', ...Array(asked).fill('held')], name)
    assert.equal(errors.length, 1, name)
    assert.equal(runs.length, 1, name)
    app.kill()
  }
  // An `unsent` give-back is asked again the same way: here the conversation runs a turn when the claim comes.
  const { app, client, state } = receiver()
  await app.tick()
  state.set(THREAD, 'working')
  const cb = callbacks()
  let asks = 0
  cb.unsent = async () => { cb.said.push('unsent'); asks += 1; if (asks === 1) throw busy() }
  assert.equal(await deliverWith(client.attached.get(THREAD), cb), undefined)
  assert.deepEqual(cb.said, ['unsent', 'unsent'])
  app.kill()
})

test('a run that may have reached the model and gives no ACK is uncertain, never given back or tried again', async () => {
  for (const [result, code] of [
    [{ ...answered, stdout: 'Blue it is.\n' }, 'ACK_REQUIRED'],
    [{ ...answered, exitCode: 1, stdout: '', stderr: 'Error: model request failed' }, 'EXIT_FAILED'],
    [{ ...answered, exitCode: null, timedOut: true, stdout: '' }, 'EXIT_TIMEOUT'],
  ]) {
    const { app, client } = receiver({ results: [result] })
    await app.tick()
    const cb = callbacks()
    await assert.rejects(deliverWith(client.attached.get(THREAD), cb), new RegExp(code))
    assert.deepEqual(cb.said, ['starting', 'begin'], code)
    app.kill()
  }
})

test('a conversation whose folder is gone is refused before Codex is asked for anything', async () => {
  const { app, client, runs } = receiver({ sessions: () => [{ id: THREAD, dir: DIR + '-synthetic-gone' }] })
  await app.tick()
  const cb = callbacks()
  await assert.rejects(deliverWith(client.attached.get(THREAD), cb), /FOLDER_GONE/)
  assert.deepEqual(cb.said, [])
  assert.equal(runs.length, 0)
  app.kill()
})

test('a Codex program that cannot start is refused before anything began', async () => {
  const { app, client } = receiver({ results: [{ started: false, exitCode: null, timedOut: false, spawnErrorCode: 'ENOENT', spawnErrorMessage: 'not found', stdout: '', stderr: '' }] })
  await app.tick()
  const cb = callbacks()
  await assert.rejects(deliverWith(client.attached.get(THREAD), cb), /COMMAND_MISSING/)
  assert.deepEqual(cb.said, ['starting'])
  app.kill()
})

test('never mid-turn: a conversation that runs a turn takes nothing, and a claim that finds one gives it back unrun', async () => {
  const { app, client, runs, state } = receiver()
  await app.tick()
  const one = client.attached.get(THREAD)
  state.set(THREAD, 'working')
  assert.equal(await one.options.canReceive(), false)
  const cb = callbacks()
  assert.equal(await deliverWith(one, cb), undefined)
  assert.deepEqual(cb.said, ['unsent'])
  state.set(THREAD, undefined)
  assert.equal(await one.options.canReceive(), false, 'a state the board cannot read')
  assert.equal(runs.length, 0)
  app.kill()
})

test('a starting receipt the board does not take runs nothing and gives the claim back', async () => {
  const { app, client, runs } = receiver()
  await app.tick()
  const cb = callbacks()
  cb.starting = async () => { cb.said.push('starting'); throw new Error('DELIVERY_STARTED') }
  assert.equal(await deliverWith(client.attached.get(THREAD), cb), undefined)
  assert.deepEqual(cb.said, ['starting', 'unsent'])
  assert.equal(runs.length, 0)
  app.kill()
})

test('a turn that starts while the starting receipt is on its way runs nothing and gives the claim back', async () => {
  for (const change of ['working', 'taken']) {
    let isTaken = false
    const { app, client, runs, state } = receiver({ isTaken: () => isTaken })
    await app.tick()
    const cb = callbacks()
    cb.starting = async () => {
      cb.said.push('starting')
      // The person typed in the conversation (or the daemon receiver took it) while the board was answering.
      if (change === 'working') state.set(THREAD, 'working')
      else isTaken = true
    }
    assert.equal(await deliverWith(client.attached.get(THREAD), cb), undefined, change)
    assert.deepEqual(cb.said, ['starting', 'unsent'], change)
    assert.equal(runs.length, 0, change)
    app.kill()
  }
})

test('a board that stops during a run lets go of its connections, leaves the Codex turn to finish, and counts it as sending until it does', async () => {
  let release
  const client = fakeClient()
  const app = startCodexAppReceiver({
    boardUrl: 'http://127.0.0.1:9/?t=synthetic', client, executable: EXE, tickMs: 60_000, sessions: () => [{ id: THREAD, dir: DIR }], stateOf: () => 'idle', env: {},
    run: () => new Promise(done => { release = () => done(answered) }),
  })
  await app.tick()
  const one = client.attached.get(THREAD)
  const cb = callbacks()
  const reply = deliverWith(one, cb)
  await new Promise(done => setImmediate(done))
  app.kill()
  await new Promise(done => setImmediate(done))
  assert.equal(one.isClosed(), true)
  // The turn has the person's words already: stopping it could lose the turn, so it runs on and the board counts it.
  assert.equal(app.sending(), 1)
  release()
  assert.equal(await reply, `ACK ${NONCE} Blue it is.`)
  assert.equal(app.sending(), 0)
  assert.deepEqual(cb.said, ['starting', 'begin'])
})

// #2037, Greptile on c8966dd6: a registration can take over a queued answer before board.attach() returns. A board that stops
// then must still say goodbye on that connection, and its stop waits for that goodbye, so the next board keeps the answer.
test('a board that stops while a conversation is being attached waits for that attach, and stops only once the board has its goodbye', async () => {
  // The real board client, since its own first poll is what overlaps the receiver's goodbye (round 3 on #2131): that poll
  // finds the receiver stopped and closes the connection, so the receiver's close comes second and must wait for the first.
  const said = []
  let open, called
  const gate = new Promise(done => { open = done })
  const isRegistering = new Promise(done => { called = done })
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', async () => {
      const action = new URL(req.url, 'http://127.0.0.1').pathname.split('/').pop()
      const answer = body => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
      // The board took the registration; its answer is still on the way when the board stops.
      if (action === 'register') { called(); await gate; said.push('registered'); return answer({ id: 'conn-app', secret: 'synthetic-secret', expires: Date.now() + 60_000 }) }
      // The goodbye takes a moment to save, as a store write does.
      if (action === 'disconnect') { said.push('goodbye asked'); await new Promise(done => setTimeout(done, 200)); said.push('goodbye saved'); return answer({ ok: true }) }
      if (action === 'poll') return answer({ messages: [], leaseMs: 60_000 })
      answer({ ok: true })
    })
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  try {
    const url = `http://127.0.0.1:${server.address().port}/?t=synthetic`
    const app = startCodexAppReceiver({
      boardUrl: url, client: boardClient(url), executable: EXE, tickMs: 60_000, sessions: () => [{ id: THREAD, dir: DIR }], stateOf: () => 'idle', env: {},
      run: async () => answered,
    })
    const ticked = app.tick()
    await isRegistering
    const stopped = app.kill().then(() => { said.push('stopped') })
    open()
    await stopped
    await ticked
    // Once on the board, never twice, and the stop is over only after the board saved it.
    assert.deepEqual(said, ['registered', 'goodbye asked', 'goodbye saved', 'stopped'])
  } finally {
    server.closeAllConnections?.()
    await new Promise(done => server.close(done))
  }
})

test('a conversation that leaves the board\'s list with no run in flight is let go, not read as ended', async () => {
  let listed = [{ id: THREAD, dir: DIR }]
  const { app, client } = receiver({ sessions: () => listed })
  await app.tick()
  const one = client.attached.get(THREAD)
  listed = []
  await app.tick()
  assert.equal(one.isClosed(), true)
  // Closed without `ended`, by an automatic receiver (`unclaimed`): the board then keeps a reply still queued for it, with its
  // leave stamp, and refuses it only after its wait (#318; the board's own rule, tests/delivery-states.test.mjs, queued on leave).
  assert.deepEqual(one.closed, [{}])
  assert.equal(one.options.unclaimed, true)
  app.kill()
})

test('a connection lost during a run is attached again, and the new one takes nothing until the run is over', async () => {
  let release
  const client = fakeClient()
  const app = startCodexAppReceiver({
    boardUrl: 'http://127.0.0.1:9/?t=synthetic', client, executable: EXE, tickMs: 60_000, sessions: () => [{ id: THREAD, dir: DIR }], stateOf: () => 'idle', env: {},
    run: () => new Promise(done => { release = () => done(answered) }),
  })
  await app.tick()
  const first = client.attached.get(THREAD)
  const reply = deliverWith(first, callbacks())
  await new Promise(done => setImmediate(done))
  await first.close()
  await app.tick()
  const again = client.attached.get(THREAD)
  assert.notEqual(again, first)
  assert.equal(await again.options.canReceive(), false)
  release()
  await reply
  assert.equal(await again.options.canReceive(), true)
  app.kill()
})

test('one reply at a time per conversation', async () => {
  let release
  const client = fakeClient(), runs = []
  const app = startCodexAppReceiver({
    boardUrl: 'http://127.0.0.1:9/?t=synthetic', client, executable: EXE, tickMs: 60_000, sessions: () => [{ id: THREAD, dir: DIR }], stateOf: () => 'idle', env: {},
    run: program => { runs.push(program); return new Promise(done => { release = () => done(answered) }) },
  })
  await app.tick()
  const one = client.attached.get(THREAD)
  // The first delivery as the board client runs it: in flight until its receipt has been sent, after the run is over.
  let sent
  const receipt = new Promise(done => { sent = done })
  const first = processWith(one, callbacks(), () => receipt)
  await new Promise(done => setImmediate(done))
  assert.equal(await one.options.canReceive(), false, 'while the first run lasts')
  release()
  await new Promise(done => setImmediate(done))
  assert.equal(runs.length, 1)
  assert.equal(app.sending(), 1, 'the run is over; its receipt is on its way')
  assert.equal(await one.options.canReceive(), false, 'while the first receipt is on its way')
  sent()
  assert.equal(await first, `ACK ${NONCE} Blue it is.`)
  assert.equal(await one.options.canReceive(), true)
  app.kill()
})

// A receipt the test holds: the delivery stays in flight, as the board client counts it, until the test lets the receipt go.
const heldReceipt = () => { let sent; const receipt = new Promise(done => { sent = done }); return { receipt: () => receipt, sent: () => sent() } }

test('a new connection takes nothing while an earlier one\'s receipt is on its way', async () => {
  const { app, client, runs } = receiver()
  await app.tick()
  const first = client.attached.get(THREAD)
  const pending = heldReceipt()
  const reply = processWith(first, callbacks(), pending.receipt)
  await new Promise(done => setImmediate(done))
  assert.equal(runs.length, 1)
  // The run is over and its ACK is on its way when the connection goes; the next tick attaches again.
  await first.close()
  await app.tick()
  const again = client.attached.get(THREAD)
  assert.notEqual(again, first)
  assert.equal(app.sending(), 1, 'the earlier receipt still counts')
  assert.equal(await again.options.canReceive(), false, 'while the earlier receipt is on its way')
  pending.sent()
  assert.equal(await reply, `ACK ${NONCE} Blue it is.`)
  await app.tick()
  assert.equal(app.sending(), 0)
  assert.equal(await again.options.canReceive(), true)
  app.kill()
})

test('a stopped board counts a receipt still on its way', async () => {
  const { app, client } = receiver()
  await app.tick()
  const one = client.attached.get(THREAD)
  const pending = heldReceipt()
  const reply = processWith(one, callbacks(), pending.receipt)
  await new Promise(done => setImmediate(done))
  app.kill()
  assert.equal(app.sending(), 1)
  pending.sent()
  await reply
  assert.equal(app.sending(), 0)
})

test('a conversation that leaves the board\'s list while its run is in flight keeps its connection until the receipt is in', async () => {
  // Live run (#557): the run's own SessionEnd read the conversation as ended mid-run, and a closed connection left the board
  // a claim it had lost (`uncertain`) for a turn that had answered.
  let release, listed = [{ id: THREAD, dir: DIR }]
  const client = fakeClient()
  const app = startCodexAppReceiver({
    boardUrl: 'http://127.0.0.1:9/?t=synthetic', client, executable: EXE, tickMs: 60_000, sessions: () => listed, stateOf: () => 'idle', env: {},
    run: () => new Promise(done => { release = () => done(answered) }),
  })
  await app.tick()
  const one = client.attached.get(THREAD)
  let receiptIn
  const receipt = new Promise(done => { receiptIn = done })
  const reply = processWith(one, callbacks(), () => receipt)
  await new Promise(done => setImmediate(done))
  listed = []
  await app.tick()
  assert.equal(await one.options.verify(), true)
  assert.equal(one.isClosed(), false)
  release()
  await new Promise(done => setImmediate(done))
  // The run is over and its ACK receipt is still on its way: the connection stays, and the board counts it as sending.
  await app.tick()
  assert.equal(await one.options.verify(), true)
  assert.equal(one.isClosed(), false)
  assert.equal(app.sending(), 1)
  receiptIn()
  assert.equal(await reply, `ACK ${NONCE} Blue it is.`)
  // Once the receipt is in, a conversation the board no longer lists is let go.
  assert.equal(await one.options.verify(), false)
  assert.equal(app.sending(), 0)
  await app.tick()
  assert.equal(one.isClosed(), true)
  app.kill()
})

test('the receiver attaches only to app conversations the board lists, leaves the ones the daemon receiver has, and lets go of gone ones', async () => {
  let listed = [{ id: THREAD, dir: DIR }, { id: OTHER, dir: DIR }, { id: 'not-a-thread', dir: DIR }, { id: '22222222-3333-4444-8555-666666666666', dir: '' }]
  const taken = new Set([OTHER])
  const { app, client } = receiver({ sessions: () => listed, isTaken: id => taken.has(id) })
  await app.tick()
  assert.deepEqual([...client.attached.keys()], [THREAD])
  assert.deepEqual(app.attached(), [THREAD])
  // The daemon receiver attaches to it later: this receiver lets go, so the two never contest the card.
  taken.add(THREAD)
  assert.equal(await client.attached.get(THREAD).options.verify(), false)
  await app.tick()
  assert.equal(client.attached.get(THREAD).isClosed(), true)
  assert.deepEqual(app.attached(), [])
  taken.delete(THREAD)
  listed = []
  await app.tick()
  assert.deepEqual(app.attached(), [])
  app.kill()
})

test('a board address off this computer is refused before anything is attached', () => {
  assert.throws(() => startCodexAppReceiver({ boardUrl: 'http://192.168.1.9:9/?t=synthetic', executable: EXE, sessions: () => [], stateOf: () => 'idle' }), /LOCAL_BOARD_URL_REQUIRED/)
  assert.throws(() => startCodexAppReceiver({ boardUrl: 'http://127.0.0.1:9/?t=synthetic', executable: 'codex', sessions: () => [], stateOf: () => 'idle' }), /EXPLICIT_EXECUTABLE_REQUIRED/)
})

const fakeChild = (pid, onKill = () => undefined) => Object.assign(new EventEmitter(), {
  pid,
  stdout: new EventEmitter(),
  stderr: new EventEmitter(),
  stdin: Object.assign(new EventEmitter(), { end() {} }),
  kill: onKill,
})

test('a background run that errors after it started stays started and uncertain, never refused as SPAWN_FAILED (#1773)', async () => {
  const syntheticProgram = { command: EXE, isShell: false, args: ['exec', 'resume', THREAD, '-'] }

  // A started child (pid assigned) emits 'error' (e.g. a failed signal/kill) -> stays started: true.
  const startedChild = fakeChild(999999)
  setImmediate(() => startedChild.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM' })))
  const startedResult = await runBackgroundProcess(syntheticProgram, { maxWaitMs: 20_000, spawnProcess: () => startedChild })
  assert.equal(startedResult.started, true)
  assert.equal(startedResult.exitCode, null)
  assert.equal(startedResult.timedOut, false)
  assert.equal(startedResult.spawnErrorCode, 'EPERM')
  assert.equal(isWriterHeld(startedResult, THREAD), false)

  // An unstarted child (no pid, no 'spawn' event) emits 'error' -> stays started: false.
  const unstartedChild = fakeChild(undefined)
  setImmediate(() => unstartedChild.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })))
  const unstartedResult = await runBackgroundProcess(syntheticProgram, { maxWaitMs: 20_000, spawnProcess: () => unstartedChild })
  assert.equal(unstartedResult.started, false)
  assert.equal(unstartedResult.exitCode, null)
  assert.equal(unstartedResult.timedOut, false)
  assert.equal(unstartedResult.spawnErrorCode, 'ENOENT')

  // A child that emitted 'spawn', hit maxWaitMs timeout, and then emitted 'error' during kill -> started: true, timedOut: true.
  // Keep pid undefined here so killTree calls child.kill() directly instead of signalling an arbitrary pid.
  let timedOutChild
  timedOutChild = fakeChild(undefined, () => {
    setImmediate(() => timedOutChild.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM' })))
  })
  setImmediate(() => timedOutChild.emit('spawn'))
  const timedOutResult = await runBackgroundProcess(syntheticProgram, { maxWaitMs: 20, killWaitMs: 200, spawnProcess: () => timedOutChild })
  assert.equal(timedOutResult.started, true)
  assert.equal(timedOutResult.timedOut, true)
  assert.equal(timedOutResult.spawnErrorCode, 'EPERM')

  // Through startCodexAppReceiver: the receiver must invoke begin() (marking uncertain, never SPAWN_FAILED/unsent).
  const appClient = fakeClient()
  const app = startCodexAppReceiver({
    boardUrl: 'http://127.0.0.1:9/?t=synthetic',
    client: appClient,
    executable: EXE,
    tickMs: 60_000,
    sessions: () => [{ id: THREAD, dir: DIR }],
    stateOf: () => 'idle',
    env: {},
    run: (program, options) => {
      const child = fakeChild(999999)
      setImmediate(() => child.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM' })))
      return runBackgroundProcess(program, { ...options, maxWaitMs: 20_000, spawnProcess: () => child })
    },
  })
  try {
    await app.tick()
    const cb = callbacks()
    // The exit was never seen, so the run may still be going: EXIT_UNCONFIRMED, which does not settle the session (review of #2508).
    await assert.rejects(() => deliverWith(appClient.attached.get(THREAD), cb), /EXIT_UNCONFIRMED/)
    assert.deepEqual(cb.said, ['starting', 'begin'])
  } finally {
    app.kill()
  }
})

test('while the app is open no try is made: the reply goes back held, and the first poll after the app quits and the retry wait runs it (#2501)', async () => {
  let isOpen = true
  const { app, client, runs, advance } = receiver({ isAppOpen: () => isOpen, results: [answered] })
  await app.tick()
  const one = client.attached.get(THREAD)
  // The claim is taken so that it can go back `held`: only that starts the board's 30-minute clock (heldSince).
  assert.equal(await one.options.canReceive(), true)
  const early = callbacks()
  assert.equal(await deliverWith(one, early), undefined)
  assert.deepEqual(early.said, ['held'])
  assert.equal(runs.length, 0, 'Codex was never asked while the app was open')
  assert.equal(await one.options.canReceive(), false, 'no new claim before the retry wait')
  isOpen = false
  advance(30_000)
  assert.equal(await one.options.canReceive(), true)
  const later = callbacks()
  assert.equal(await deliverWith(one, later), `ACK ${NONCE} Blue it is.`)
  assert.equal(runs.length, 1)
  app.kill()
})

test('a background resume that ended on a failed exit settles: it is a failed receipt and holds no later message (#2501)', async () => {
  const { isEndedUncertain } = await import('../hooks/messaging.ts')
  const { isFailedReceipt } = await import('../hooks/receipt-view.ts')
  const failed = { status: 'uncertain', error: 'EXIT_FAILED', hasAccepted: false }
  assert.equal(isEndedUncertain(failed), true)
  assert.equal(isFailedReceipt(failed), true)
  // A run that may still be going is not settled by this.
  assert.equal(isEndedUncertain({ status: 'uncertain', error: 'EXIT_TIMEOUT' }), false)
})

test('the app reading never holds up the board: it is a promise, one reading serves 15 s, and a failed one says nothing (#2501)', async () => {
  const { appOpenReader, isAppImage } = await import('../scripts/codex-app-open.ts')
  assert.equal(isAppImage('C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1209.5187.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe'), true)
  assert.equal(isAppImage('/Applications/Codex.app/Contents/MacOS/Codex'), true)
  assert.equal(isAppImage('C:\\Users\\someone\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.exe'), false)
  let clock = 0, readings = 0, paths = ['C:\\Program Files\\WindowsApps\\OpenAI.Codex_1\\app\\ChatGPT.exe']
  let release
  const read = appOpenReader(() => { readings += 1; return new Promise(resolve => { release = () => resolve(paths) }) }, () => clock)
  const first = read()
  // The caller gets a promise at once: the process list is read without blocking the board.
  assert.equal(typeof first.then, 'function')
  assert.equal(read(), first)
  release()
  assert.equal(await first, true)
  clock = 14999
  assert.equal(await read(), true)
  assert.equal(readings, 1)
  paths = ['C:\\Windows\\explorer.exe']
  clock = 15000
  const second = read()
  release()
  assert.equal(await second, false)
  assert.equal(readings, 2)
  // A reading that fails, or throws before it starts, says nothing.
  const failing = appOpenReader(() => Promise.reject(new Error('synthetic')), () => 0)
  assert.equal(await failing(), undefined)
  const throwing = appOpenReader(() => { throw new Error('synthetic') }, () => 0)
  assert.equal(await throwing(), undefined)
})

test('review of #2508: an app state that cannot be read keeps the answer queued, and the run starts only on a fresh closed reading (#2501)', async () => {
  // Unknown (a process list that could not be read) holds, like open: the card promises the wait.
  let reading = undefined
  const fresh = []
  const { app, client, runs, advance } = receiver({ isAppOpen: (isFresh) => { fresh.push(isFresh === true); return reading }, results: [answered] })
  await app.tick()
  const one = client.attached.get(THREAD)
  const early = callbacks()
  assert.equal(await deliverWith(one, early), undefined)
  assert.deepEqual(early.said, ['held'], 'an unknown app state holds, and starts the clock')
  assert.equal(runs.length, 0)
  // A reading that throws holds too.
  reading = Promise.reject(new Error('synthetic'))
  advance(30_000)
  const thrown = callbacks()
  assert.equal(await deliverWith(one, thrown), undefined)
  assert.deepEqual(thrown.said, ['held'])
  assert.equal(runs.length, 0)
  reading = false
  advance(30_000)
  fresh.length = 0
  const later = callbacks()
  assert.equal(await deliverWith(one, later), `ACK ${NONCE} Blue it is.`)
  assert.equal(runs.length, 1)
  // The last look before Codex is asked is a fresh reading, never the 15-second cached one.
  assert.equal(fresh.at(-1), true)
  app.kill()
})

test('review of #2508: a started run whose exit was never confirmed stays unsettled, so it still holds the next message (#2501)', async () => {
  const { isEndedUncertain } = await import('../hooks/messaging.ts')
  const unconfirmed = { ...answered, exitCode: null, stdout: '', hasStdout: false }
  const { app, client } = receiver({ isAppOpen: () => false, results: [unconfirmed] })
  await app.tick()
  const one = client.attached.get(THREAD)
  await assert.rejects(deliverWith(one, callbacks()), /EXIT_UNCONFIRMED/)
  assert.equal(isEndedUncertain({ status: 'uncertain', error: 'EXIT_UNCONFIRMED' }), false)
  app.kill()
})

test('review of #2508: a cached closed reading is refreshed on request, and a reading that never settles ends at its limit (#2501)', async () => {
  const { appOpenReader } = await import('../scripts/codex-app-open.ts')
  let paths = ['C:\\Windows\\explorer.exe']
  const read = appOpenReader(() => Promise.resolve(paths), () => 0)
  assert.equal(await read(), false)
  paths = ['C:\\Program Files\\WindowsApps\\OpenAI.Codex_1\\app\\ChatGPT.exe']
  assert.equal(await read(), false, 'within 15 s the cached reading stands')
  assert.equal(await read(true), true, 'a fresh reading sees the app that opened meanwhile')
  const stuck = appOpenReader(() => new Promise(() => undefined), () => 0, 30)
  const started = Date.now()
  assert.equal(await stuck(), undefined)
  assert.ok(Date.now() - started < 2000)
})

test('review of #2508 round 2: an exit seen on a signal is a failed exit that settles, not an unconfirmed one (#2501)', async () => {
  const { isEndedUncertain } = await import('../hooks/messaging.ts')
  const syntheticProgram = { command: EXE, isShell: false, args: ['exec', 'resume', THREAD, '-'] }
  // Node reports a process ended by a signal as close(null, 'SIGTERM'): the exit was seen.
  const signalled = fakeChild(999998)
  setImmediate(() => { signalled.emit('spawn'); signalled.emit('close', null, 'SIGTERM') })
  const result = await runBackgroundProcess(syntheticProgram, { maxWaitMs: 5000, spawnProcess: () => signalled })
  assert.equal(result.started, true)
  assert.equal(result.exitCode, null)
  assert.equal(result.exitSignal, 'SIGTERM')
  const { app, client } = receiver({ isAppOpen: () => false, results: [{ ...answered, exitCode: null, exitSignal: 'SIGTERM', stdout: '', hasStdout: false }] })
  await app.tick()
  await assert.rejects(deliverWith(client.attached.get(THREAD), callbacks()), /EXIT_FAILED/)
  assert.equal(isEndedUncertain({ status: 'uncertain', error: 'EXIT_FAILED' }), true)
  app.kill()
})

test('review of #2508 (Greptile): an app left open starts the 30-minute clock, so an answer is never run after it, and an app opened after `starting` holds too (#2501)', async () => {
  const { isHeldTooLong } = await import('../hooks/messaging.ts')
  let isOpen = true
  const { app, client, runs, advance } = receiver({ isAppOpen: (isFresh) => isFresh === true ? isOpen : false, results: [answered] })
  await app.tick()
  const one = client.attached.get(THREAD)
  // The cached reading says closed, the fresh one after `starting` says open: nothing runs, and the claim goes back held.
  const late = callbacks()
  assert.equal(await deliverWith(one, late), undefined)
  assert.deepEqual(late.said, ['starting', 'held'])
  assert.equal(runs.length, 0)
  // `held` is what the board times from (hooks/messaging.ts): 30 minutes after the first one the answer is never handed out.
  assert.equal(isHeldTooLong({ heldSince: 0 }, 30 * 60_000), true)
  isOpen = false
  advance(30_000)
  assert.equal(await one.options.canReceive(), true)
  app.kill()
})

test('review of #2508: a give-back the board did not take is asked again before anything new is claimed, and one it refuses is dropped (#2501)', async () => {
  const { app, client, runs, advance } = receiver({ isAppOpen: () => true, onError: () => {} })
  await app.tick()
  const one = client.attached.get(THREAD)
  // The board cannot be reached when the open app gives the claim back: nothing was started, so the claim must not be left to expire.
  let fails = 1
  const said = []
  const lost = { ...callbacks(), held: async () => { if (fails > 0) { fails -= 1; throw Object.assign(new Error('BOARD_UNAVAILABLE'), { isRetryable: true }) } said.push('held') } }
  assert.equal(await deliverWith(one, lost), undefined)
  assert.deepEqual(said, [])
  advance(30_000)
  assert.equal(await one.options.canReceive(), true, 'the owed give-back goes first, then claims may resume')
  assert.deepEqual(said, ['held'])
  assert.equal(runs.length, 0)
  // While the board stays unreachable, nothing new is claimed for that conversation.
  const down = { ...callbacks(), held: async () => { throw Object.assign(new Error('BOARD_UNAVAILABLE'), { isRetryable: true }) } }
  advance(30_000)
  assert.equal(await deliverWith(one, down), undefined)
  advance(30_000)
  assert.equal(await one.options.canReceive(), false)
  // A give-back the board refuses (the claim is no longer this receiver's) is not asked again.
  const refused = { ...callbacks(), held: async () => { throw Object.assign(new Error('INVALID_RECEIPT'), { isRefused: true }) } }
  advance(30_000)
  assert.equal(await deliverWith(one, refused), undefined)
  advance(30_000)
  assert.equal(await one.options.canReceive(), true)
  app.kill()
})
