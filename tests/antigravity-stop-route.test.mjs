import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { bundleFromDir } from '../scripts/bundle-text.mjs'
import { hookOrDeferred } from './helpers/deferred-turn.mjs'

// Route H continuation delivery on agy TUI StopWait hooks (#1841).
// Tests run the built board script and hook worker against isolated temp directories
// and an in-process loopback HTTP stand-in; no live Antigravity calls run here.
const session = 'synthetic-agy-stop-route-session'

const importTs = async path => {
  const resolver = registerHooks({ resolve(specifier, context, next) {
    try { return next(specifier, context) } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
      return next(`${specifier}.ts`, context)
    }
  } })
  try { return await import(path) } finally { resolver.deregister() }
}

const tsMod = await (async () => ({
  ...await importTs('../scripts/runtime-folder.ts'),
  ...await importTs('../hooks/hook-messages.ts'),
  ...await importTs('../hooks/messaging.ts'),
  ...await importTs('../hooks/local-agents.ts'),
  ...await importTs('../hooks/hook-safety.ts'),
  ...await importTs('../scripts/board-messaging.ts'),
  ...await importTs('../hooks/strings-en.ts'),
  ...await importTs('../hooks/i18n.ts'),
  ...await importTs('../hooks/strings-zh-cn.ts'),
  ...await importTs('../hooks/sha256.ts'),
  ...await importTs('../hooks/receiver-routes.ts'),
  ...await importTs('../hooks/serve.ts'),
  ...await importTs('../hooks/parse.ts'),
  ...await importTs('../hooks/view.ts'),
}))()

// The hold's loop with its clock and its board passed in (#2078): read through the module, so a missing export fails inside a test.
const delivery = await importTs('../scripts/hook-delivery.ts')
const claims = await importTs('../scripts/message-store-claim.ts')

// The built board script, read once for the file: each fixture writes the same text into its own home (#2402).
const boardScript = bundleFromDir(new URL('..', import.meta.url))

const fixture = async (folder, fn) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-stop-route-'))
  const servers = []
  const children = new Set()
  try {
    const root = join(home, '.agent-board')
    const script = join(root, 'agent-board.mjs')
    mkdirSync(root, { recursive: true })
    writeFileSync(script, boardScript)
    const progress = join(root, 'progress.md')
    writeFileSync(progress, '')
    const env = {
      ...process.env, HOME: home, USERPROFILE: home, LANG: 'en', CI: '1', NO_COLOR: '1', AGENT_BOARD_SETUP_COMMAND: '',
      AGENT_BOARD_TEST_PID: String(process.pid), XDG_RUNTIME_DIR: join(home, 'runtime'),
      LOCALAPPDATA: join(home, 'AppData', 'Local'), APPDATA: join(home, 'AppData', 'Roaming'),
      // The process agy started the hook worker from, as the worker names it, and its row in a synthetic process table (`pid
      // ppid startMs [command line]`): here the test process, its own parent, so the long hold sees agy alive (#2045).
      AGENT_BOARD_HOOK_PARENT: String(process.pid), AGENT_BOARD_TEST_PROCESS_TABLE: join(home, 'process-table.txt'),
    }
    const addProcess = (pid, ppid, started = Date.now(), command = '') => appendFileSync(env.AGENT_BOARD_TEST_PROCESS_TABLE, `${pid} ${ppid} ${started}${command ? ` ${command}` : ''}
`)
    writeFileSync(env.AGENT_BOARD_TEST_PROCESS_TABLE, '')
    addProcess(process.pid, process.pid)
    const directory = tsMod.defaultMessagesDirectory(progress, home, env, process.platform)
    const transcript = join(home, '.gemini', folder, 'brain', 'synthetic-conversation', '.system_generated', 'logs', 'transcript.jsonl')
    // agy's own database of this conversation: agy writes it about a second after the person stops the turn (Esc, Ctrl+C), and
    // not while a turn-end hook waits (#2045 A2). A synthetic stand-in, never a real agy file.
    const conversation = join(home, '.gemini', folder, 'conversations', `${session}.db-wal`)
    const database = join(home, '.gemini', folder, 'conversations', `${session}.db`)
    mkdirSync(dirname(conversation), { recursive: true })
    writeFileSync(database, 'synthetic conversation database\n')
    writeFileSync(conversation, 'synthetic conversation log\n')
    const stopTurn = () => appendFileSync(conversation, 'synthetic write when the person stops the turn\n')
    const dropConversation = () => rmSync(dirname(conversation), { recursive: true, force: true })
    // agy's own log, which says at once that the person stopped a turn (#2045); synthetic lines in agy's form, never a real log.
    const agyLog = join(home, '.gemini', folder, 'cli.log')
    writeFileSync(agyLog, 'I1130 00:00:00.000000    1 main.go:1] synthetic start\n')
    const logLine = text => appendFileSync(agyLog, `I1130 00:00:00.000000    1 conversation_manager.go:2194] ${text}\n`)
    const cancelInLog = (id = session) => logLine(`Cancelling in-progress response for conversation ${id}`)
    const sendNowInLog = (id = session) => logLine(`Forwarding mid-turn user message immediately to conversation ${id} (items=1, media=0)`)
    const ownerHash = tsMod.sha256(`antigravity:${session}`)

    const call = (event, fields = {}, opts = {}) => spawnSync(process.execPath, [script, '--home', home, '--data-dir', root, '--progress-file', progress,
      '--agent', 'antigravity', '--agent-status', '--state', ['SessionStart', 'Stop', 'StopWait', 'StopHold'].includes(event) ? 'waiting' : 'working', '--event', event,
      ...(opts.deadlineMs ? ['--hook-deadline', String(Date.now() + opts.deadlineMs)] : []),
    ], {
      cwd: home, env, encoding: 'utf8', windowsHide: true, timeout: opts.timeout ?? 15000,
      input: JSON.stringify({ conversationId: session, hook_event_name: event === 'StopWait' || event === 'StopHold' ? 'Stop' : event, transcriptPath: transcript, terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: true, executionNum: 0, ...fields }),
    })

    // A file no test writes: a take to a running board then ends only with the board's answer (#2551). A test that needs the hook's
    // own timer to end a take passes `AGENT_BOARD_TEST_TAKE_GATE: ''` in its env.
    const takeGate = join(home, 'take-gate')
    const spawnAsync = (event, fields = {}, opts = {}) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script, '--home', home, '--data-dir', root, '--progress-file', progress,
        '--agent', 'antigravity', '--agent-status', '--state', 'waiting', '--event', event,
        '--hook-deadline', String(opts.deadline ?? Date.now() + (opts.deadlineMs ?? 6000)), ...(opts.args ?? []),
      ], { cwd: home, env: { ...env, AGENT_BOARD_TEST_TAKE_GATE: takeGate, ...opts.env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      children.add(child)
      let stdout = '', stderr = ''
      // A hook that outlives its deadline plus a margin is killed, so a hang can only fail the test that started it.
      const deadline = opts.deadline ?? Date.now() + (opts.deadlineMs ?? 6000)
      const watchdog = setTimeout(() => { child.kill(); reject(new Error(`the hook outlived its deadline by 10 s: ${stderr}`)) }, Math.max(0, deadline - Date.now()) + 10_000)
      child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
      child.stdout.on('data', d => { stdout += d })
      child.stderr.on('data', d => { stderr += d })
      child.on('error', err => { clearTimeout(watchdog); children.delete(child); reject(err) })
      child.on('close', (status, signal) => { clearTimeout(watchdog); children.delete(child); resolve({ status, signal, stdout, stderr }) })
      // `stdinAt`: the hook starts its work when its input ends, so a test that sends it late knows when the hold starts.
      const sendInput = () => child.stdin.end(JSON.stringify({ conversationId: session, hook_event_name: 'Stop', transcriptPath: transcript, terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: true, executionNum: 0, ...fields }))
      if (opts.stdinAt === undefined) sendInput()
      else setTimeout(sendInput, Math.max(0, opts.stdinAt - Date.now()))
    })

    const state = () => JSON.parse(readFileSync(join(directory, 'messages.json'), 'utf8'))
    const seed = (id, surface = 'agy TUI', text = 'Synthetic board reply') => {
      let current
      try { current = state() } catch { current = { messages: [] } }
      const now = Date.now()
      const enrolled = tsMod.enrollMailbox(current, 'antigravity', session, surface, now, 43_200_000)
      const target = enrolled.mailboxes.find(one => one.agent === 'antigravity' && one.session === session)
      const queued = tsMod.queueMessage(enrolled, { id, target: target.id, turn: 'session', text }, 'board', target, now).state
      mkdirSync(directory, { recursive: true })
      writeFileSync(join(directory, 'messages.json'), JSON.stringify({ version: 2, ...queued }))
    }
    const one = id => state().messages.find(message => message.id === id)
    const writeWaitingBlock = (blockSession = ownerHash.slice(0, 8), resume = session) => {
      const id = blockSession
      writeFileSync(progress, [
        '## Synthetic',
        `<!-- auto session=${id} agent=antigravity source=antigravity-local owner=${ownerHash} state=waiting updated=${new Date().toISOString()} resume=${resume} -->`,
        '### Synthetic agy question',
        '- [?] Blue or green?',
        `<!-- /auto session=${id} -->`,
        '',
      ].join('\n'))
    }
    const append = (...entries) => {
      mkdirSync(dirname(transcript), { recursive: true })
      appendFileSync(transcript, entries.map(line => JSON.stringify(line)).join('\n') + '\n')
    }
    const say = (...replies) => append(
      { source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Synthetic prompt' },
      ...replies.map(content => ({ source: 'MODEL', type: 'PLANNER_RESPONSE', content })),
    )

    const startStandInServer = async (initialPageAgo = 500, opts = {}) => {
      const token = 'synth-token-1841'
      let pageAgo = initialPageAgo
      let store = { messages: [] }
      const mailboxTurnCalls = []
      const actionCounts = new Map()
      let pingCount = 0
      const pingHolds = []
      const pingEnds = []
      const pingLongs = []
      const pingRuns = []
      const held = []
      const now = Date.now()
      const enrolled = tsMod.enrollMailbox(store, 'antigravity', session, 'agy TUI', now, 43_200_000)
      store = enrolled
      const server = createServer((req, res) => {
        if (req.url === '/api/ping' && req.method === 'GET') {
          if (req.headers['x-board-token'] !== token) { res.writeHead(403); return res.end('{}') }
          pingCount += 1
          pingHolds.push(req.headers['x-board-hold'])
          pingEnds.push(req.headers['x-board-hold-end'])
          pingLongs.push(req.headers['x-board-hold-long'])
          pingRuns.push(req.headers['x-board-hold-run'])
          // A send the board decided just before it read the hold's last word: it lands while the end ping is answered.
          if (req.headers['x-board-hold-end'] === '1') opts.onHoldEnd?.()
          // A slow board: the ping is read on arrival, as the hub does, and answered at `pingAt` (when given).
          const sendAt = opts.pingAt?.(req.headers)
          const reply = () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ pageAgo })) }
          if (sendAt === undefined) return reply()
          return void setTimeout(reply, Math.max(0, sendAt - Date.now()))
        }
        if (req.url?.startsWith('/api/messages/') && req.method === 'POST') {
          if (req.headers['x-board-token'] !== token) { res.writeHead(403); return res.end('{}') }
          const action = req.url.slice('/api/messages/'.length)
          let bodyText = ''
          req.on('data', chunk => { bodyText += chunk })
          req.on('end', () => {
            try {
              const body = JSON.parse(bodyText || '{}')
              const count = (actionCounts.get(action) ?? 0) + 1
              actionCounts.set(action, count)
              const override = opts.onAction?.(action, count, body)
              // A request the board never applies: the connection cut before it reads it (`cut`), or one it has read but not
              // applied by the time the hook gives up on it (`held`, kept so a test can apply it later with `applyHeld`) (#2084).
              if (override === 'cut') return void req.socket.destroy()
              if (override === 'held') return void held.push({ action, body })
              if (override) {
                res.writeHead(override.status, { 'content-type': 'application/json' })
                return res.end(JSON.stringify(override.body))
              }
              const out = tsMod.mailboxAction(store, action, body, Date.now())
              store = out.state
              if (action === 'mailbox-turn') mailboxTurnCalls.push({ at: Date.now(), hasMessage: out.result.message !== null })
              // A board that did what was asked but whose answer does not reach the hook: an error answer, the connection cut
              // (`cut`), or no answer at all until the hook's request times out (`silent`). `{ after }`: the same answer, late.
              const lost = opts.onApplied?.(action, count, body)
              if (lost === 'cut') return void req.socket.destroy()
              if (lost === 'silent') return
              if (lost?.after !== undefined) {
                return void setTimeout(() => {
                  res.writeHead(200, { 'content-type': 'application/json' })
                  res.end(JSON.stringify(out.result))
                }, lost.after)
              }
              if (lost) {
                res.writeHead(lost.status, { 'content-type': 'application/json' })
                return res.end(JSON.stringify(lost.body))
              }
              res.writeHead(200, { 'content-type': 'application/json' })
              res.end(JSON.stringify(out.result))
            } catch (err) {
              res.writeHead(409, { 'content-type': 'application/json' })
              res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'ERR' }))
            }
          })
          return
        }
        res.writeHead(404); res.end('{}')
      })
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
      servers.push(server)
      const { port } = server.address()
      mkdirSync(directory, { recursive: true })
      writeFileSync(join(directory, 'server.lock'), String(process.pid))
      writeFileSync(join(directory, 'server.owner'), JSON.stringify({ pid: process.pid, url: `http://127.0.0.1:${port}/?t=${token}` }))
      return {
        queueReply: (id, text) => {
          const t = Date.now()
          const target = store.mailboxes.find(m => m.agent === 'antigravity' && m.session === session)
          store = tsMod.queueMessage(store, { id, target: target.id, turn: 'session', text }, 'board', target, t).state
        },
        setPageAgo: next => { pageAgo = next },
        storeState: () => store,
        held,
        // The board applies a request it read earlier, at `at` (#2084).
        applyHeld: (one, at) => { store = tsMod.mailboxAction(store, one.action, one.body, at).state },
        // The board stops: its store is saved where a hook with no board writes it itself, and its lock files go (#2084).
        stop: () => {
          writeFileSync(join(directory, 'messages.json'), JSON.stringify({ version: 2, ...store }))
          rmSync(join(directory, 'server.lock'), { force: true })
          rmSync(join(directory, 'server.owner'), { force: true })
        },
        mailboxTurnCalls,
        get pingCount() { return pingCount },
        pingHolds,
        pingEnds,
        pingLongs,
        pingRuns,
      }
    }

    await fn({ home, root, script, progress, directory, transcript, env, call, spawnAsync, seed, state, one, writeWaitingBlock, say, append, startStandInServer, stopTurn, dropConversation, agyLog, logLine, cancelInLog, sendNowInLog, addProcess, children, database })
  } finally {
    for (const child of children) { try { child.kill('SIGKILL') } catch {} }
    for (const server of servers) { try { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) } catch {} }
    try { rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) } catch {}
  }
}

test('StopWait claims queued message on agy TUI and saves AckClaim with fromSize', () => fixture('antigravity-cli', async f => {
  f.say('Turn 1 question: Blue or green?')
  f.seed('msg-immediate', 'agy TUI', 'Choose Blue')
  const res = f.call('StopWait')
  assert.equal(res.status, 0, res.stderr)
  const out = JSON.parse(res.stdout.trim())
  assert.equal(out.decision, 'continue')
  assert.match(out.reason, /Choose Blue/)
  const msg = f.one('msg-immediate')
  assert.equal(msg.status, 'accepted')
  assert.match(out.reason, new RegExp(`ACK ${msg.nonce}`))
}))

test('Stop Handler 1 acknowledges ACK nonce from transcript after StopWait claim', () => fixture('antigravity-cli', async f => {
  f.say('Turn 1 question: Blue or green?')
  f.seed('msg-ack-loop', 'agy TUI', 'Choose Blue')
  const waitRes = f.call('StopWait')
  assert.equal(waitRes.status, 0, waitRes.stderr)
  const out = JSON.parse(waitRes.stdout.trim())
  assert.equal(out.decision, 'continue')
  const nonce = f.one('msg-ack-loop').nonce
  f.say(`ACK ${nonce}\nChosen: Blue.`)
  const stop1 = f.call('Stop')
  assert.equal(stop1.status, 0, stop1.stderr)
  if (f.one('msg-ack-loop').status !== 'acknowledged') {
    const retry = f.call('Stop')
    assert.equal(retry.status, 0, retry.stderr)
  }
  assert.equal(f.one('msg-ack-loop').status, 'acknowledged')
  assert.equal(f.one('msg-ack-loop').reply, `ACK ${nonce}`)
}))

test('StopWait waits on active page without holding claim until board reply arrives', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const srv = await f.startStandInServer(100)
  const started = Date.now()
  const pendingHook = f.spawnAsync('StopWait', {}, { deadlineMs: 8000 })
  // The test waits until the hold looked at the board, not a fixed 350 ms, which a slow start of the hook can pass before its
  // first poll.
  for (const end = Date.now() + 6000; !srv.pingHolds.some(one => one !== undefined) && Date.now() < end;) await new Promise(r => setTimeout(r, 20))
  assert.equal(srv.storeState().messages.length, 0, 'no claim exists before reply is queued')
  assert.ok(srv.mailboxTurnCalls.some(c => !c.hasMessage), 'polled while waiting without holding claim')
  srv.queueReply('msg-waited', 'Blue please')
  const res = await pendingHook
  const elapsed = Date.now() - started
  assert.equal(res.status, 0, res.stderr)
  const out = JSON.parse(res.stdout.trim())
  assert.equal(out.decision, 'continue')
  assert.match(out.reason, /Blue please/)
  assert.equal(srv.storeState().messages.find(m => m.id === 'msg-waited')?.status, 'accepted')
  assert.ok(elapsed < 4000, `expected prompt wake after queue, got ${elapsed}ms`)
}))

test('StopWait fast-exits empty object when progress has no waiting step for session', () => fixture('antigravity-cli', async f => {
  f.say('Done without question.')
  const srv = await f.startStandInServer(100)
  const t0 = Date.now()
  const res = await f.spawnAsync('StopWait', {}, { deadlineMs: 5000 })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim()), {})
  assert.equal(srv.pingCount, 0)
  assert.ok(Date.now() - t0 < 2000, 'must fast-exit without waiting loop')
}))

test('StopWait fast-exits empty object when no board server is running', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const t0 = Date.now()
  const res = f.call('StopWait', {}, { deadlineMs: 5000 })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stderr, '')
  assert.deepEqual(JSON.parse(res.stdout.trim()), {})
  assert.ok(Date.now() - t0 < 2000, 'must fast-exit without running board server')
}))

test('StopWait fast-exits empty object when ping returns null pageAgo', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const srv = await f.startStandInServer(null)
  const t0 = Date.now()
  const res = await f.spawnAsync('StopWait', {}, { deadlineMs: 5000 })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim()), {})
  assert.ok(srv.pingCount >= 1, 'expected /api/ping query to run')
  assert.ok(Date.now() - t0 < 2000, 'must fast-exit when no visible page loaded')
}))

test('StopWait fast-exits empty object when ping returns stale pageAgo over 30000', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const srv = await f.startStandInServer(35000)
  const t0 = Date.now()
  const res = await f.spawnAsync('StopWait', {}, { deadlineMs: 5000 })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim()), {})
  assert.ok(srv.pingCount >= 1, 'expected /api/ping query to run')
  assert.ok(Date.now() - t0 < 2000, 'must fast-exit when page hidden > 30 s')
}))

test('StopWait exits empty object without claim when wait deadline expires with no reply', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const srv = await f.startStandInServer(100)
  const t0 = Date.now()
  const res = await f.spawnAsync('StopWait', {}, { deadlineMs: 2200 })
  const elapsed = Date.now() - t0
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim()), {})
  assert.ok(srv.pingCount >= 1, 'expected /api/ping query to run before entering wait loop')
  assert.ok(elapsed >= 800, `expected wait loop to wait until near deadline, got ${elapsed}ms`)
  assert.equal(srv.storeState().messages.length, 0)
}))

test('StopWait exits empty object immediately on IDE antigravity path without claiming', () => fixture('antigravity', async f => {
  f.seed('msg-ide-1', 'IDE', 'Should wait for next turn')
  const res = f.call('StopWait')
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim()), {})
  assert.equal(f.one('msg-ide-1').status, 'queued')
}))

test('StopWait exits empty object immediately on IDE antigravity-ide path without claiming', () => fixture('antigravity-ide', async f => {
  f.seed('msg-ide-2', 'IDE', 'Should wait for next turn')
  const res = f.call('StopWait')
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim()), {})
  assert.equal(f.one('msg-ide-2').status, 'queued')
}))

test('StopWait exits empty object immediately on unknown path without claiming', () => fixture('other-client', async f => {
  f.seed('msg-unknown', 'agy TUI', 'Should stay queued')
  const res = f.call('StopWait', { transcriptPath: join(f.home, 'outside', 'transcript.jsonl'), artifactDirectoryPath: undefined })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim()), {})
  assert.equal(f.one('msg-unknown').status, 'queued')
}))

test('StopWait exits empty object when terminationReason is not NO_TOOL_CALL', () => fixture('antigravity-cli', async f => {
  f.seed('msg-term', 'agy TUI', 'Ignored on non-NO_TOOL_CALL')
  for (const reason of ['USER_CANCELED', 'ERROR', 'MAX_INVOCATIONS']) {
    const res = f.call('StopWait', { terminationReason: reason })
    assert.equal(res.status, 0, res.stderr)
    assert.deepEqual(JSON.parse(res.stdout.trim()), {})
    assert.equal(f.one('msg-term').status, 'queued', reason)
  }
}))

test('StopWait exits empty object when payload has non-empty error', () => fixture('antigravity-cli', async f => {
  f.seed('msg-error', 'agy TUI', 'Ignored on error')
  const res = f.call('StopWait', { error: 'boom' })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim()), {})
  assert.equal(f.one('msg-error').status, 'queued')
}))

test('StopWait exits empty object when fullyIdle is false', () => fixture('antigravity-cli', async f => {
  f.seed('msg-not-idle', 'agy TUI', 'Ignored while not idle')
  const res = f.call('StopWait', { fullyIdle: false })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim()), {})
  assert.equal(f.one('msg-not-idle').status, 'queued')
}))

test('StopWait exits empty object when executionNum reaches loop guard limit', () => fixture('antigravity-cli', async f => {
  f.seed('msg-loop-cap', 'agy TUI', 'Ignored at executionNum 8')
  const res = f.call('StopWait', { executionNum: 8 })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim()), {})
  assert.equal(f.one('msg-loop-cap').status, 'queued')
}))

test('StopWait never delivers a message already claimed by PreInvocation', () => fixture('antigravity-cli', async f => {
  f.seed('msg-already-claimed', 'agy TUI', 'Already delivered')
  await hookOrDeferred(() => f.call('PreInvocation'), () => f.one('msg-already-claimed').status === 'accepted')
  assert.equal(f.one('msg-already-claimed').status, 'accepted')
  const res = f.call('StopWait')
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim()), {})
  assert.equal(f.one('msg-already-claimed').status, 'accepted')
}))

test('antigravityHooks emits sequential Stop and StopHold entries: the 3 s reporter, then a four-hour hold', () => {
  assert.equal(tsMod.HOOK_TIMEOUTS.antigravity.timeout, 3000)
  assert.equal(tsMod.hostHookTimeout('antigravity', 'Stop'), 3)
  // A config written before the long hold still runs StopWait, and its worker still gives it 30 s.
  assert.equal(tsMod.hostHookTimeout('antigravity', 'StopWait'), 30)
  assert.equal(tsMod.hostHookTimeout('antigravity', 'StopHold'), 14_400)
  const hooks = tsMod.antigravityHooks((event, state) => `node hook.mjs --hook-event ${event} --event ${event} --state ${state}`)
  assert.equal(Array.isArray(hooks.Stop), true)
  assert.equal(hooks.Stop.length, 2)
  assert.equal(hooks.Stop[0].timeout, 3)
  assert.match(hooks.Stop[0].command, /--hook-event Stop\b/)
  assert.equal(hooks.Stop[1].timeout, 14_400)
  assert.match(hooks.Stop[1].command, /--hook-event StopHold\b/)
})

test('StopWait worker timeout fails open with empty object exit 0 and skips pending queue', () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-stop-worker-timeout-'))
  try {
    const root = join(home, '.agent-board')
    const progress = join(root, 'progress.md')
    const fakeScript = join(root, 'fake-board.mjs')
    const worker = join(root, 'agent-board-hook.mjs')
    mkdirSync(root, { recursive: true })
    writeFileSync(progress, '')
    writeFileSync(fakeScript, `globalThis.AGENT_BOARD = {"hookVersion":${tsMod.HOOK_VERSION},"x":1}\nsetTimeout(() => {}, 10000)\n`)
    writeFileSync(worker, tsMod.hookWorker(home, fakeScript, 'const isBoardRequest = () => false; const isDeliveryRequest = () => false;'))
    const deadline = Date.now() + 300
    const res = spawnSync(process.execPath, [
      worker, '--hook-version', String(tsMod.HOOK_VERSION), '--hook-event', 'StopWait', '--hook-deadline', String(deadline),
      '--agent-status', '--agent', 'antigravity', '--state', 'waiting', '--event', 'StopWait', '--progress-file', progress,
    ], { cwd: home, encoding: 'utf8', windowsHide: true, timeout: 10000, input: JSON.stringify({ conversationId: session, hook_event_name: 'Stop' }) })
    assert.equal(res.status, 0, res.stderr)
    assert.deepEqual(JSON.parse(res.stdout.trim()), {})
    const pendingDir = join(root, 'pending')
    const queued = existsSync(pendingDir) ? readdirSync(pendingDir).filter(name => name.endsWith('.json')) : []
    assert.deepEqual(queued, [])
  } finally {
    try { rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) } catch {}
  }
})

test('StopWait worker error fails open with empty object exit 0 and skips pending queue', () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-stop-worker-error-'))
  try {
    const root = join(home, '.agent-board')
    const progress = join(root, 'progress.md')
    const fakeScript = join(root, 'fake-board.mjs')
    const worker = join(root, 'agent-board-hook.mjs')
    mkdirSync(root, { recursive: true })
    writeFileSync(progress, '')
    writeFileSync(fakeScript, `globalThis.AGENT_BOARD = {"hookVersion":${tsMod.HOOK_VERSION},"x":1}\nprocess.stderr.write('failed (EBUSY)\\n')\nprocess.exit(1)\n`)
    writeFileSync(worker, tsMod.hookWorker(home, fakeScript, 'const isBoardRequest = () => false; const isDeliveryRequest = () => false;'))
    const res = spawnSync(process.execPath, [
      worker, '--hook-version', String(tsMod.HOOK_VERSION), '--hook-event', 'StopWait', '--hook-deadline', String(Date.now() + 5000),
      '--agent-status', '--agent', 'antigravity', '--state', 'waiting', '--event', 'StopWait', '--progress-file', progress,
    ], { cwd: home, encoding: 'utf8', windowsHide: true, timeout: 10000, input: JSON.stringify({ conversationId: session, hook_event_name: 'Stop' }) })
    assert.equal(res.status, 0, res.stderr)
    assert.deepEqual(JSON.parse(res.stdout.trim()), {})
    const pendingDir = join(root, 'pending')
    const queued = existsSync(pendingDir) ? readdirSync(pendingDir).filter(name => name.endsWith('.json')) : []
    assert.deepEqual(queued, [])
  } finally {
    try { rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) } catch {}
  }
})

test('StopWait worker preserves complete continue stdout when child exits non-zero after writing it', () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-stop-worker-crash-'))
  try {
    const root = join(home, '.agent-board')
    const progress = join(root, 'progress.md')
    const fakeScript = join(root, 'fake-board.mjs')
    const worker = join(root, 'agent-board-hook.mjs')
    mkdirSync(root, { recursive: true })
    writeFileSync(progress, '')
    writeFileSync(fakeScript, `globalThis.AGENT_BOARD = {"hookVersion":${tsMod.HOOK_VERSION},"x":1}\nprocess.stdout.write(JSON.stringify({ decision: 'continue', reason: 'Accepted board reply' }) + '\\n')\nprocess.exit(1)\n`)
    writeFileSync(worker, tsMod.hookWorker(home, fakeScript, 'const isBoardRequest = () => false; const isDeliveryRequest = () => false;'))
    const res = spawnSync(process.execPath, [
      worker, '--hook-version', String(tsMod.HOOK_VERSION), '--hook-event', 'StopWait', '--hook-deadline', String(Date.now() + 5000),
      '--agent-status', '--agent', 'antigravity', '--state', 'waiting', '--event', 'StopWait', '--progress-file', progress,
    ], { cwd: home, encoding: 'utf8', windowsHide: true, timeout: 10000, input: JSON.stringify({ conversationId: session, hook_event_name: 'Stop' }) })
    assert.equal(res.status, 0, res.stderr)
    const out = JSON.parse(res.stdout.trim())
    assert.equal(out.decision, 'continue')
    assert.equal(out.reason, 'Accepted board reply')
    const logFile = join(root, 'hook-errors.log')
    assert.equal(existsSync(logFile), true)
    // A wait run names its event, so doctor reads its failure as an answer that may not have arrived (#2392).
    assert.match(readFileSync(logFile, 'utf8'), /antigravity StopWait REPORTER_FAILED\r?\n/)
    const pendingDir = join(root, 'pending')
    const queued = existsSync(pendingDir) ? readdirSync(pendingDir).filter(name => name.endsWith('.json')) : []
    assert.deepEqual(queued, [])

    // A script that hangs after its print, cut at the deadline: the wait-hook test below, whose deadline fits two Node starts (#2718).
    writeFileSync(fakeScript, `globalThis.AGENT_BOARD = {"hookVersion":${tsMod.HOOK_VERSION},"x":1}\nprocess.stdout.write(JSON.stringify({ decision: 'continue', reason: 'Accepted before timeout' }) + '\\n')\nsetTimeout(() => {}, 10000)\n`)
    // A deliver-only run (Codex's connector, #1838) is held like a wait, and its line says Deliver (#2392).
    const resDeliver = spawnSync(process.execPath, [
      worker, '--hook-version', String(tsMod.HOOK_VERSION), '--hook-event', 'Stop', '--hook-deadline', String(Date.now() + 800),
      '--agent-status', '--agent', 'antigravity', '--state', 'waiting', '--event', 'StopWait', '--progress-file', progress, '--deliver-only',
    ], { cwd: home, encoding: 'utf8', windowsHide: true, timeout: 10000, input: JSON.stringify({ conversationId: session, hook_event_name: 'Stop' }) })
    assert.equal(resDeliver.status, 0, resDeliver.stderr)
    assert.match(readFileSync(logFile, 'utf8'), /antigravity Deliver REPORTER_TIMEOUT\r?\n/)
    const queuedAfterTimeout = existsSync(pendingDir) ? readdirSync(pendingDir).filter(name => name.endsWith('.json')) : []
    assert.deepEqual(queuedAfterTimeout, [])
  } finally {
    try { rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) } catch {}
  }
})

test('StopWait reports immediate mailbox error and deferral to stderr while failing open with empty object', async () => {
  await fixture('antigravity-cli', async f => {
    f.say('Blue or green?')
    mkdirSync(f.directory, { recursive: true })
    writeFileSync(join(f.directory, 'messages.json'), '{not-json')
    const res = f.call('StopWait', {}, { deadlineMs: 5000 })
    assert.equal(res.status, 0, res.stderr)
    assert.deepEqual(JSON.parse(res.stdout.trim()), {})
    assert.match(res.stderr, /\([A-Z][A-Z0-9_]+\)/, res.stderr)
  })
  await fixture('antigravity-cli', async f => {
    f.say('Blue or green?')
    mkdirSync(f.directory, { recursive: true })
    writeFileSync(join(f.directory, 'server.lock'), 'not-a-pid')
    const res = f.call('StopWait', {}, { deadlineMs: 5000 })
    assert.equal(res.status, 0, res.stderr)
    assert.deepEqual(JSON.parse(res.stdout.trim()), {})
    assert.ok(res.stderr.includes(tsMod.EN.localAgentMailboxDeferred), res.stderr)
  })
})

test('StopWait reports poll-loop turn failure and handOver accept failure to stderr while preserving fail-open behavior', async () => {
  await fixture('antigravity-cli', async f => {
    f.say('Blue or green?')
    f.writeWaitingBlock()
    await f.startStandInServer(100, {
      onAction: (action, count) => action === 'mailbox-turn' && count >= 2 ? { status: 500, body: { error: 'POLL_FAIL_TEST' } } : null,
    })
    const res = await f.spawnAsync('StopWait', {}, { deadlineMs: 2000 })
    assert.equal(res.status, 0, res.stderr)
    assert.deepEqual(JSON.parse(res.stdout.trim()), {})
    assert.ok(res.stderr.includes(tsMod.EN.localAgentMailboxFailed('POLL_FAIL_TEST')), res.stderr)
    assert.equal(res.stderr.split('POLL_FAIL_TEST').length - 1, 1, res.stderr)
  })
  await fixture('antigravity-cli', async f => {
    f.say('Blue or green?')
    f.writeWaitingBlock()
    const srv = await f.startStandInServer(100, {
      onAction: action => action === 'mailbox-accept' ? { status: 500, body: { error: 'ACCEPT_FAIL_TEST' } } : null,
    })
    srv.queueReply('msg-accept-fail', 'Accept fails reply')
    const res = await f.spawnAsync('StopWait', {}, { deadlineMs: 5000 })
    assert.equal(res.status, 0, res.stderr)
    const out = JSON.parse(res.stdout.trim())
    assert.equal(out.decision, 'continue')
    assert.match(out.reason, /Accept fails reply/)
    assert.ok(res.stderr.includes(tsMod.EN.localAgentMailboxFailed('ACCEPT_FAIL_TEST')), res.stderr)
  })
})

// The installed hook worker in front of the bundled board script, for StopWait (#1886). `preload` is CommonJS code that runs
// first in the worker (`isWorker`), the board script's hook run (`isScript`) and its accept run (`isAccept`).
const waitWorker = (f, { preload = '', deadline } = {}) => {
  const script = join(f.home, 'hooked-board.mjs'), worker = join(f.home, 'agent-board-hook.mjs'), file = join(f.home, 'hook-preload.cjs')
  if (!existsSync(worker)) {
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ hookVersion: tsMod.HOOK_VERSION, path: f.progress, codexRoot: f.root, lang: 'en' })}\n${readFileSync(f.script, 'utf8')}`)
    writeFileSync(worker, tsMod.hookWorker(f.home, script, 'const isBoardRequest = () => false; const isDeliveryRequest = () => false;', f.root))
  }
  writeFileSync(file, `const path = require('node:path'), fs = require('node:fs')
const same = (a, b) => typeof a === 'string' && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
const isWorker = same(process.argv[1], ${JSON.stringify(worker)})
const isAccept = same(process.argv[1], ${JSON.stringify(script)}) && process.argv.includes('--mailbox')
const isScript = same(process.argv[1], ${JSON.stringify(script)}) && !isAccept
const probe = ${JSON.stringify(join(f.home, 'hook-probe.txt'))}, store = ${JSON.stringify(join(f.directory, 'messages.json'))}
${preload}
`)
  return spawnSync(process.execPath, [worker, '--hook-version', String(tsMod.HOOK_VERSION), '--hook-event', 'StopWait', ...(deadline === undefined ? [] : ['--hook-deadline', String(deadline)]),
    '--home', f.home, '--data-dir', f.root, '--progress-file', f.progress, '--agent-status', '--agent', 'antigravity', '--state', 'waiting', '--event', 'StopWait',
  ], { cwd: f.home, env: { ...f.env, NODE_OPTIONS: `--require ${JSON.stringify(file)}` }, encoding: 'utf8', windowsHide: true, timeout: 40000,
    input: JSON.stringify({ conversationId: session, hook_event_name: 'Stop', transcriptPath: f.transcript, terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: true, executionNum: 0 }) })
}
// A hook may find the store busy and take nothing, once (#902); the next hook then takes the message.
const waitWorkerTurn = (f, id, options) => {
  const result = waitWorker(f, options)
  return f.one(id).status === 'queued' ? waitWorker(f, options) : result
}

test('the hook worker accepts an Antigravity wait hand-over only after it wrote the continue decision', () => fixture('antigravity-cli', async f => {
  f.say('Turn 1 question: Blue or green?')
  f.seed('msg-worker-wait', 'agy TUI', 'Choose Blue')
  const res = waitWorkerTurn(f, 'msg-worker-wait', { preload: `if (isWorker) {
  const write = process.stdout.write.bind(process.stdout)
  process.stdout.write = (chunk, ...rest) => {
    if (String(chunk).includes('Choose Blue')) fs.writeFileSync(probe, JSON.parse(fs.readFileSync(store, 'utf8')).messages.find(one => one.id === 'msg-worker-wait').status)
    return write(chunk, ...rest)
  }
}` })
  assert.equal(res.status, 0, res.stderr)
  const out = JSON.parse(res.stdout.trim())
  assert.equal(out.decision, 'continue')
  assert.match(out.reason, /Choose Blue/)
  assert.notEqual(readFileSync(join(f.home, 'hook-probe.txt'), 'utf8'), 'accepted', 'the board read Delivered before the worker wrote the continue decision')
  assert.equal(f.one('msg-worker-wait').status, 'accepted')
}))

test('a wait hook that timed out or failed after printing continue is forwarded to Antigravity and its claim is not accepted', async () => {
  for (const [ending, deadline] of [
    // Stalls after the print until the worker stops it at its deadline. On Windows CI the print came at most 1.45 s after the
    // start (this test's longest run less its 7 s deadline then), so 4 s leaves more than twice that, and keeps the file
    // within its CI time budget (#2402).
    [`process.on('exit', () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000))`, 4000],
    // Exits non-zero after the print.
    [`process.on('exit', () => { process.exitCode = 1 })`, undefined],
  ]) {
    await fixture('antigravity-cli', async f => {
      f.say('Turn 1 question: Blue or green?')
      f.seed('msg-worker-cut', 'agy TUI', 'Choose Green')
      const res = waitWorkerTurn(f, 'msg-worker-cut', { preload: `if (isScript) ${ending}`, ...(deadline === undefined ? {} : { deadline: Date.now() + deadline }) })
      assert.equal(res.status, 0, res.stderr)
      const out = JSON.parse(res.stdout.trim())
      assert.equal(out.decision, 'continue', ending)
      assert.match(out.reason, /Choose Green/)
      const status = f.one('msg-worker-cut').status
      assert.ok(!['accepted', 'queued'].includes(status), `${ending}: ${status}`)
      const log = readFileSync(join(f.home, '.agent-board', 'hook-errors.log'), 'utf8')
      assert.match(log, deadline === undefined ? /antigravity StopWait REPORTER_FAILED\r?\n/ : /antigravity StopWait REPORTER_TIMEOUT\r?\n/, ending)
      const pending = join(f.root, 'pending')
      assert.deepEqual(existsSync(pending) ? readdirSync(pending).filter(name => name.endsWith('.json')) : [], [], ending)
    })
  }
})

// Rows 1-3 of #2045: while an agy TUI turn-end hold keeps looking at the board, the board's route for that session reads
// `now` on the card and in the send decision; once the looks stop, or for any other session, it reads `nextTurn`.
const T = Date.UTC(2026, 10, 30, 12)
const holdWorld = async fn => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-hold-card-'))
  const hub = tsMod.createMessaging(join(dir, 'messages'), false, { routes: tsMod.RECEIVER_ROUTES, stateOfSession: () => 'idle' })
  const idOf = name => tsMod.mailboxId('antigravity', name)
  const enroll = (name, surface, now) => hub.act('mailbox-turn', { agent: 'antigravity', session: name, surface }, now)
  const file = name => `## Synthetic\n<!-- auto session=abcdef01 agent=antigravity resume=${name} state=waiting updated=${new Date(T - 20_000).toISOString()} -->\n### Hold card\n- [?] Pick one?\n<!-- /auto session=abcdef01 -->\n`
  const cardLine = (name, now) => {
    const view = tsMod.buildView(tsMod.parseProgress(file(name)), [], null, T, 0, {}, tsMod.EN)
    const group = { now, repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [] }
    return tsMod.serveModel(view, [], tsMod.EN, new Set(), false, hub.snapshot(now), false, group, tsMod.RECEIVER_ROUTES).asks[0].line
  }
  const sendLine = (name, id, now) => hub.act('send', { id, target: idOf(name), turn: 'session', text: `Synthetic note ${id}` }, now).line
  const cardText = (name, now, s) => {
    const view = tsMod.buildView(tsMod.parseProgress(file(name)), [], null, T, 0, {}, s)
    const group = { now, repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [] }
    return tsMod.serveModel(view, [], s, new Set(), false, hub.snapshot(now), false, group, tsMod.RECEIVER_ROUTES).asks[0].lineText
  }
  try { await fn({ hub, idOf, enroll, cardLine, sendLine, cardText }) } finally { hub.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) }
}

test('agy hold that is live makes the card read now', () => holdWorld(w => {
  w.enroll('synthetic-hold-a', 'agy TUI', T)
  assert.equal(w.cardLine('synthetic-hold-a', T + 100), 'nextTurn')
  assert.equal(w.hub.holdLook(w.idOf('synthetic-hold-a'), T + 200), true)
  assert.deepEqual(w.hub.snapshot(T + 300).holds, [w.idOf('synthetic-hold-a')])
  assert.equal(w.cardLine('synthetic-hold-a', T + 300), 'now')
  // The send decision uses the same line, and the hold takes no claim: the message waits for the hold's next look.
  assert.equal(w.sendLine('synthetic-hold-a', 'm-held', T + 300), 'now')
  assert.equal(w.hub.snapshot(T + 300).messages.find(one => one.id === 'm-held').status, 'queued')
  // Each look keeps the hold alive.
  w.hub.holdLook(w.idOf('synthetic-hold-a'), T + 300 + tsMod.HOLD_ALIVE_MS)
  assert.equal(w.cardLine('synthetic-hold-a', T + 300 + 2 * tsMod.HOLD_ALIVE_MS - 1), 'now')
}))

test('agy card says in one short line, while its hold is live, that it waits for an answer here and typing in its window ends the wait, in en, zh-TW and zh-CN', () => holdWorld(w => {
  w.enroll('synthetic-hold-a', 'agy TUI', T)
  w.hub.holdLook(w.idOf('synthetic-hold-a'), T, true)
  const tables = [tsMod.EN, tsMod.ZH_TW, tsMod.ZH_CN]
  for (const s of tables) {
    assert.equal(typeof s.agyHoldWaiting, 'string')
    assert.equal(w.cardText('synthetic-hold-a', T + 100, s), s.agyHoldWaiting)
  }
  // The 30 s hold of an older config lets typed text wait, so its card does not say typing ends the wait.
  w.hub.holdLook(w.idOf('synthetic-hold-a'), T + 200)
  for (const s of tables) {
    const text = w.cardText('synthetic-hold-a', T + 300, s)
    assert.notEqual(text, s.agyHoldWaiting)
    assert.ok(text.includes(s.serveLineNow), text)
  }
  // Once the looks stop, the line is the next turn's again.
  for (const s of tables) assert.equal(w.cardText('synthetic-hold-a', T + 200 + tsMod.HOLD_ALIVE_MS + 1, s), s.serveNextTurnHint)
}))

test('agy card goes back to nextTurn when the hold\'s looks stop', () => holdWorld(w => {
  w.enroll('synthetic-hold-a', 'agy TUI', T)
  w.hub.holdLook(w.idOf('synthetic-hold-a'), T)
  assert.equal(w.cardLine('synthetic-hold-a', T + tsMod.HOLD_ALIVE_MS), 'now')
  assert.equal(w.cardLine('synthetic-hold-a', T + tsMod.HOLD_ALIVE_MS + 1), 'nextTurn')
  assert.deepEqual(w.hub.snapshot(T + tsMod.HOLD_ALIVE_MS + 1).holds, [])
  assert.equal(w.sendLine('synthetic-hold-a', 'm-stopped', T + tsMod.HOLD_ALIVE_MS + 1), 'nextTurn')
}))

test('agy hold of one session does not change another session\'s line', () => holdWorld(w => {
  w.enroll('synthetic-hold-a', 'agy TUI', T)
  w.enroll('synthetic-hold-b', 'agy TUI', T)
  w.enroll('synthetic-hold-ide', 'IDE', T)
  assert.equal(w.hub.holdLook(w.idOf('synthetic-hold-a'), T + 100), true)
  assert.equal(w.cardLine('synthetic-hold-b', T + 200), 'nextTurn')
  assert.equal(w.sendLine('synthetic-hold-b', 'm-other', T + 200), 'nextTurn')
  // A look for an IDE mailbox, an unknown mailbox or a malformed id is ignored, and the IDE surface never reads now from it.
  for (const id of [w.idOf('synthetic-hold-ide'), w.idOf('synthetic-hold-unknown'), 'not-a-mailbox', '']) assert.equal(w.hub.holdLook(id, T + 200), false, id)
  assert.equal(w.cardLine('synthetic-hold-ide', T + 200), 'nextTurn')
  assert.deepEqual(w.hub.snapshot(T + 200).holds, [w.idOf('synthetic-hold-a')])
  // No look at all, as on a board that never heard one: today's line.
  assert.equal(w.cardLine('synthetic-hold-a', T + 100 + tsMod.HOLD_ALIVE_MS + 1), 'nextTurn')
}))

test('agy hold sends its session\'s mailbox id with each look at the board', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const srv = await f.startStandInServer(100)
  const pendingHook = f.spawnAsync('StopWait', {}, { deadlineMs: 8000 })
  // The answer is queued once the hold made its first look, so however slowly the hook starts, its first mailbox poll finds
  // nothing and the hold looks at the board before it takes the answer.
  for (const end = Date.now() + 6000; !srv.pingHolds.some(one => one !== undefined) && Date.now() < end;) await new Promise(r => setTimeout(r, 20))
  srv.queueReply('msg-header', 'Blue please')
  const res = await pendingHook
  assert.equal(res.status, 0, res.stderr)
  // Each visibility check is followed by a look that names the session's mailbox; the first look is made at the hold's start.
  assert.equal(srv.pingHolds[0], undefined)
  assert.equal(srv.pingHolds[1], tsMod.mailboxId('antigravity', session))
  assert.deepEqual([...new Set(srv.pingHolds.filter(one => one !== undefined))], [tsMod.mailboxId('antigravity', session)])
  // The hold's last look, after it handed the answer over, says it ended; no earlier look does.
  assert.equal(srv.pingEnds.at(-1), '1')
  assert.equal(srv.pingHolds.at(-1), tsMod.mailboxId('antigravity', session))
  assert.deepEqual(srv.pingEnds.slice(0, -1).filter(one => one !== undefined), [])
}))

test('agy hold that reaches its cap says it ended, then takes an answer sent while the board still read now', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  let srv
  srv = await f.startStandInServer(100, { onHoldEnd: () => srv.queueReply('msg-at-end', 'Green please') })
  // A short hook deadline: the hold runs to its cap, polls an empty mailbox to the end, then says it ended.
  const res = await f.spawnAsync('StopWait', {}, { deadlineMs: 4000 })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(srv.pingEnds.filter(one => one === '1').length, 1)
  // The answer the board stamped `now` before it read the end is handed over in this turn, not left for the next one.
  const out = JSON.parse(res.stdout.trim())
  assert.equal(out.decision, 'continue')
  assert.match(out.reason, /Green please/)
  assert.notEqual(srv.storeState().messages.find(one => one.id === 'msg-at-end').status, 'queued')
  assert.equal(srv.mailboxTurnCalls.at(-1).hasMessage, true)
}))

test('agy hold near the hook deadline stops waiting while it still has time to say it ended and look once more', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  // The hook starts its work at `stdinAt`. The page check, whose answer starts the hold, is answered at once: kept for up to
  // 240 of the 250 ms the hold waits for it, it came too late on a busy runner and no hold started (#2087). The board keeps
  // its answer to the hold's first word until `loopAt`, 200 ms after `stdinAt`, so the wait cannot start before `loopAt`; a
  // busy computer only starts it later. The cap, 1000 ms before the hook deadline, is then at most 1990 ms into the wait, so
  // the fifth round, the first that may look, can only come at the cap, where a look would no longer leave time to say it
  // ended and look once more. Whether the fifth round runs at all depends on the computer's speed, so this test does not
  // count on it: the fifth round's rule is pinned on a simulated clock ('agy hold loop: near its deadline with a slow board
  // ...'). A slow board answers the hold's last word 240 ms late.
  const stdinAt = Date.now() + 1500
  const loopAt = stdinAt + 200
  const deadline = loopAt + 2990
  let srv
  let firstLookAt = null
  let endAt = null
  srv = await f.startStandInServer(100, {
    onHoldEnd: () => { endAt = Date.now(); srv.queueReply('msg-at-deadline', 'Green at the deadline') },
    pingAt: headers => {
      const now = Date.now()
      if (headers['x-board-hold'] === undefined) return undefined
      if (firstLookAt === null && headers['x-board-hold-end'] === undefined) { firstLookAt = now; return Math.min(now + 200, Math.max(now, loopAt)) }
      return now + 240
    },
  })
  // This test is about the deadline itself, so the take keeps its real timer and the board's real `before` (no gate).
  const res = await f.spawnAsync('StopWait', {}, { deadline, stdinAt, env: { AGENT_BOARD_TEST_TAKE_GATE: '' } })
  assert.equal(res.status, 0, res.stderr)
  // The hold started, and its wait ended without a look at the board: the board heard the page check, the hold's first word
  // and its last.
  assert.ok(firstLookAt !== null, `no hold: ${srv.pingCount} looks at the board, ${srv.mailboxTurnCalls.length} at the mailbox`)
  assert.ok(endAt !== null)
  assert.equal(srv.pingCount, 3, 'no look at the board in the wait')
  assert.equal(srv.pingEnds.filter(one => one === '1').length, 1)
  // The answer the board stamped `now` before it read the end is handed over in this turn, slow looks and all.
  const out = JSON.parse(res.stdout.trim() || '{}')
  assert.equal(out.decision, 'continue')
  assert.match(out.reason, /Green at the deadline/)
  assert.notEqual(srv.storeState().messages.find(one => one.id === 'msg-at-deadline').status, 'queued')
}))

test('agy hold with too little time before the hook deadline to end it does not tell the board it is looking', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  // The hook starts its work with under a second left: enough to look at the mailbox, not to hold, end and look again.
  const stdinAt = Date.now() + 1500
  const srv = await f.startStandInServer(100)
  const res = await f.spawnAsync('StopWait', {}, { deadline: stdinAt + 900, stdinAt })
  assert.equal(res.status, 0, res.stderr)
  // It looked at the mailbox, found nothing, and did not start a hold: no look at the board at all, so the board never
  // heard it was looking.
  assert.ok(srv.mailboxTurnCalls.length >= 1, 'the mailbox was polled')
  assert.ok(srv.mailboxTurnCalls.every(one => !one.hasMessage))
  assert.equal(srv.pingCount, 0, 'no look at the board')
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
}))

// The hold's step rule (#2078): each step runs only if the end ping and a last poll still fit after its longest run.
test('agy hold step: a look round with 990 ms left ends the wait instead of looking', () => {
  assert.deepEqual(tsMod.stopWaitStep(5, false, 9010, 10_000), { do: 'end' })
})

test('agy hold step: a look round needs the look and the end time, to the millisecond', () => {
  assert.deepEqual(tsMod.stopWaitStep(5, false, 8900, 10_000), { do: 'look' })
  assert.deepEqual(tsMod.stopWaitStep(5, false, 8901, 10_000), { do: 'end' })
})

test('agy hold step: a poll\'s budget leaves the end its time', () => {
  assert.deepEqual(tsMod.stopWaitStep(4, false, 9010, 10_000), { do: 'poll', left: 390 })
  assert.deepEqual(tsMod.stopWaitStep(5, true, 9100, 10_000), { do: 'poll', left: 300 })
  assert.deepEqual(tsMod.stopWaitStep(5, true, 9101, 10_000), { do: 'end' })
})

// The give-back's tries (#2045): a try after the first waits 150 ms, and each keeps back the time the hold must still have
// after it: the end ping's 350 ms while the hold looks, else nothing.
test('agy give-back: after a failed try with 925 ms left while the hold looks, it tries again 150 ms later and keeps 350 ms of the hook\'s time back', () => {
  assert.equal(delivery.giveBackTry(1, 9075, 10_000, 350), 425)
  assert.equal(delivery.giveBackTry(1, 9500, 10_000, 350), null)
})

test('agy give-back: its first try while the hold looks keeps 350 ms of the hook\'s time back', () => {
  assert.equal(delivery.giveBackTry(0, 9400, 10_000, 350), 250)
  assert.equal(delivery.giveBackTry(0, 9700, 10_000, 350), null)
})

test('agy give-back: before the hold looks, or once it said it ended, it may use the hook\'s time to its end', () => {
  assert.equal(delivery.giveBackTry(1, 9800, 10_000, 0), 50)
  assert.equal(delivery.giveBackTry(0, 7000, 10_000, 0), 1500)
  assert.equal(delivery.giveBackTry(0, 10_000, 10_000, 0), null)
})

// The give-back's loop (#2045) on a simulated clock: each release takes `ms` (its request and the mailbox's file reads) and
// fails or not; the hook's time ends at 10 000.
const simulatedGiveBack = (start, results) => {
  const log = []
  let t = start
  let n = 0
  const io = {
    now: () => t,
    sleep: async ms => { t += ms },
    release: async wait => {
      const one = results[n++] ?? { ms: 10, isOk: true }
      log.push(`release ${t} ${wait}`)
      t += one.ms
      if (!one.isOk) throw new Error('SYNTHETIC_REFUSED')
    },
  }
  return { io, log, left: () => 10_000 - t }
}

test('agy give-back loop: a try that fails with 925 ms left while the hold looks is made again 150 ms later, with 350 ms still kept back', async () => {
  const { io, log, left } = simulatedGiveBack(9000, [{ ms: 75, isOk: false }, { ms: 10, isOk: true }])
  assert.equal(await delivery.runGiveBack(10_000, 350, io), null)
  assert.deepEqual(log, ['release 9000 650', 'release 9225 425'])
  assert.ok(left() >= 350, `left ${left()}`)
})

test('agy give-back loop: with 300 ms left while the hold looks no try fits, and the give-back reports it failed', async () => {
  const { io, log } = simulatedGiveBack(9700, [])
  assert.equal(await delivery.runGiveBack(10_000, 350, io), 'MAILBOX_FAILED')
  assert.deepEqual(log, [])
})

test('agy give-back loop: a try that takes longer than its request\'s time is not followed by another, and reports its error', async () => {
  const { io, log, left } = simulatedGiveBack(9000, [{ ms: 700, isOk: false }])
  assert.equal(await delivery.runGiveBack(10_000, 350, io), 'SYNTHETIC_REFUSED')
  assert.deepEqual(log, ['release 9000 650'])
  assert.equal(left(), 300)
})

// The give-back's end with hours of the hook left (#2045): the claim's lease, counted from the store's own claim time, and the
// hold's 350 ms for its last word kept back only near the hook's end. Read on a simulated clock on both sides of the lease's end.
test("agy give-back tries until the claim's lease ends, from the store's claim time, and never after it, with hours of the hook left", async () => {
  const askedAt = 1_000_000
  const claimed = askedAt + 400
  const lease = tsMod.MAILBOX_LEASE_MS
  const hookDeadline = askedAt + 4 * 3_600_000
  assert.equal(delivery.leaseStart(claimed, askedAt, claimed + 10), claimed)
  for (const bad of [undefined, 'x', askedAt - 1, claimed + 11]) assert.equal(delivery.leaseStart(bad, askedAt, claimed + 10), askedAt, String(bad))
  assert.equal(delivery.giveBackDeadline(hookDeadline, 350, claimed), claimed + lease)
  assert.equal(delivery.giveBackDeadline(askedAt + 10_000, 350, claimed), askedAt + 10_000 - 350)
  // A board that refuses every try: the tries go on to the lease's end and none is sent at or after it.
  const refusing = simulatedGiveBack(claimed + 100, Array.from({ length: 400 }, () => ({ ms: 75, isOk: false })))
  assert.equal(await delivery.runGiveBack(delivery.giveBackDeadline(hookDeadline, 350, claimed), 0, refusing.io), 'SYNTHETIC_REFUSED')
  const sentAt = refusing.log.map(line => Number(line.split(' ')[1]))
  assert.ok(sentAt.every(at => at < claimed + lease), 'a try was sent at or after the lease ended')
  assert.ok(sentAt.at(-1) >= claimed + lease - 300, `the last try was sent ${claimed + lease - sentAt.at(-1)} ms before the lease ended`)
  // A board that takes the try sent in the lease's last 300 ms: the answer goes back to the queue.
  const late = simulatedGiveBack(claimed + lease - 1000, [{ ms: 800, isOk: false }, { ms: 10, isOk: true }])
  assert.equal(await delivery.runGiveBack(delivery.giveBackDeadline(hookDeadline, 350, claimed), 0, late.io), null)
  assert.equal(late.log.length, 2)
  assert.ok(Number(late.log[1].split(' ')[1]) > claimed + lease - 300)
})

// #2732: when a failed give-back try leaves less than STOP_WAIT_RELEASE_GAP_MS (150 ms),
// one final shortened gap leaves room for a last try before the lease or hook deadline.
test('agy give-back loop: a claim of 185 ms and a store refused for 210 ms within a 485 ms lease still queues the answer (#2732)', async () => {
  const leaseEnd = 485
  const claimMs = 185
  const freeAt = claimMs + 210
  const log = []
  let t = claimMs
  const io = {
    now: () => t,
    sleep: async ms => { log.push(`sleep ${ms}`); t += ms },
    release: async wait => {
      log.push(`release ${t} ${wait}`)
      if (t < freeAt) {
        t += 185
        throw new Error('STORE_BUSY')
      }
      t += 10
    },
  }
  assert.equal(await delivery.runGiveBack(leaseEnd, 0, io), null)
  assert.deepEqual(log, ['release 185 300', 'sleep 65', 'release 435 50'])
  assert.ok(t < leaseEnd, `finished at ${t}, past lease ${leaseEnd}`)

  // Verify the release transition actually returns the claimed message to the queue.
  const ttlMs = 60_000
  const enrolled = tsMod.enrollMailbox({ messages: [] }, 'antigravity', session, tsMod.SURFACE_IDS.antigravityTui, 0, ttlMs)
  const mailbox = enrolled.mailboxes[0]
  const queued = tsMod.queueMessage(enrolled, { id: 'AB-2732-1', target: mailbox.id, turn: 'session', text: 'Answer' }, 'board', mailbox, 0)
  const taken = tsMod.takeMailboxMessage(queued.state, 'antigravity', session, tsMod.SURFACE_IDS.antigravityTui, claimMs, ttlMs, 'abcdef', 'aabbccddeeff')
  assert.equal(taken.message?.id, 'AB-2732-1')
  const released = tsMod.releaseMailboxMessage(taken.state, 'antigravity', session, 'aabbccddeeff', t - 10)
  const after = released.messages.find(one => one.id === 'AB-2732-1')
  assert.equal(after?.status, 'queued')
  assert.equal(after?.error, '')
  assert.equal(after?.ref, undefined)
})

// A give-back with no board running, on a simulated clock: the store's rename is refused until `freeAt`. `give` is the way a
// host gives its claim back; without it, Antigravity's loop with 485 ms in all.
const runOfflineReleaseScenario = async ({ freeAt, overshootAt485 = 0, startAt = 185, tempWriteMs = 0, agent = 'antigravity', surface = tsMod.SURFACE_IDS.antigravityTui, give }) => {
  const cjsFs = createRequire(import.meta.url)('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'agy-2732-release-'))
  const ttlMs = 60_000
  const enrolled = tsMod.enrollMailbox({ messages: [] }, agent, session, surface, 0, ttlMs)
  const mailbox = enrolled.mailboxes[0]
  const queued = tsMod.queueMessage(enrolled, { id: 'AB-2732-DISK', target: mailbox.id, turn: 'session', text: 'Answer' }, 'board', mailbox, 0)
  const claimed = tsMod.takeMailboxMessage(queued.state, agent, session, surface, 0, ttlMs, 'abcdef', 'aabbccddeeff')
  assert.equal(claimed.message?.id, 'AB-2732-DISK')
  writeFileSync(join(dir, 'messages.json'), JSON.stringify({ version: 2, ...claimed.state }))
  const realNow = Date.now
  const realWait = Atomics.wait
  const realRename = cjsFs.renameSync
  const realWrite = cjsFs.writeFileSync
  let t = startAt
  const renames = []
  try {
    Date.now = () => t
    Atomics.wait = (_a, _i, _v, ms) => {
      const next = t + ms
      t = next + (next === 485 ? overshootAt485 : 0)
      return 'timed-out'
    }
    cjsFs.writeFileSync = (file, ...rest) => {
      const out = realWrite(file, ...rest)
      if (tempWriteMs > 0 && String(file).startsWith(dir) && String(file).includes('messages.json.') && String(file).endsWith('.tmp')) t += tempWriteMs
      return out
    }
    cjsFs.renameSync = (from, to) => {
      if (String(to).endsWith('messages.json')) {
        renames.push(t)
        if (t < freeAt) throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
      }
      return realRename(from, to)
    }
    syncBuiltinESMExports()
    const err = give ? await give(dir).then(() => null, error => error.message) : await delivery.runGiveBack(485, 0, {
      now: () => t,
      sleep: async ms => { t += ms },
      release: wait => tsMod.hookMailbox(dir, 1000, 1000, wait).release('antigravity', session, 'aabbccddeeff', t, false, t + wait),
    })
    const stored = JSON.parse(readFileSync(join(dir, 'messages.json'), 'utf8')).messages.find(one => one.id === 'AB-2732-DISK')
    return { err, t, renames, stored }
  } finally {
    Date.now = realNow
    Atomics.wait = realWait
    cjsFs.renameSync = realRename
    cjsFs.writeFileSync = realWrite
    syncBuiltinESMExports()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

test('agy give-back loop: a shortened last try runs at most once when the store stays refused (#2732)', async () => {
  const { io, log } = simulatedGiveBack(370, [{ ms: 0, isOk: false }, { ms: 0, isOk: false }])
  assert.equal(await delivery.runGiveBack(485, 0, io), 'SYNTHETIC_REFUSED')
  assert.deepEqual(log, ['release 370 115', 'release 435 50'])
  assert.ok(Number(log[1].split(' ')[1]) < 485)

  // Early wake leaving 51 ms exercises the isLastTried latch independently.
  let earlyT = 370
  const earlyLog = []
  const earlyErr = await delivery.runGiveBack(485, 0, {
    now: () => earlyT,
    sleep: async ms => { earlyLog.push(`sleep ${ms}`); earlyT += ms - 1 },
    release: async wait => { earlyLog.push(`release ${earlyT} ${wait}`); throw new Error('SYNTHETIC_REFUSED') },
  })
  assert.equal(earlyErr, 'SYNTHETIC_REFUSED')
  assert.deepEqual(earlyLog, ['release 370 115', 'sleep 65', 'release 434 51'])

  const persistent = await runOfflineReleaseScenario({ freeAt: Infinity })
  assert.equal(persistent.err, 'EPERM')
  assert.equal(persistent.t, 485)
  assert.ok(persistent.renames.length > 0 && persistent.renames.every(at => at < 485))
  assert.equal(persistent.stored?.status, 'uncertain')

  const atExpiry = await runOfflineReleaseScenario({ freeAt: 485, overshootAt485: 0 })
  assert.equal(atExpiry.err, 'EPERM')
  assert.equal(atExpiry.t, 485)
  assert.ok(atExpiry.renames.length > 0 && atExpiry.renames.every(at => at < 485))
  assert.equal(atExpiry.stored?.status, 'uncertain')

  const overshot = await runOfflineReleaseScenario({ freeAt: 485, overshootAt485: 1 })
  assert.equal(overshot.err, 'EPERM')
  assert.equal(overshot.t, 486)
  assert.ok(overshot.renames.length > 0 && overshot.renames.every(at => at < 485))
  assert.equal(overshot.stored?.status, 'uncertain')

  const freedInFinal = await runOfflineReleaseScenario({ freeAt: 470 })
  assert.equal(freedInFinal.err, null)
  assert.equal(freedInFinal.t, 470)
  assert.ok(freedInFinal.renames.every(at => at < 485))
  assert.equal(freedInFinal.stored?.status, 'queued')
  assert.equal(freedInFinal.stored?.error, '')
  assert.equal(freedInFinal.stored?.ref, undefined)

  // Pre-replacement deadline guard: when writing the temp file exhausts the store budget, no rename runs.
  const slowTempWrite = await runOfflineReleaseScenario({ freeAt: 0, startAt: 435, tempWriteMs: 50 })
  assert.equal(slowTempWrite.err, 'BOARD_NOT_RUNNING')
  assert.equal(slowTempWrite.t, 485)
  assert.deepEqual(slowTempWrite.renames, [])
  assert.equal(slowTempWrite.stored?.status, 'uncertain')
})

test('a give-back of another AI waits out a short refusal of the store as before (#2732, guard)', async () => {
  const ways = [
    { agent: 'grok', surface: tsMod.SURFACE_IDS.cli, give: dir => tsMod.hookMailbox(dir, 150, 150).release('grok', session, 'aabbccddeeff', Date.now()) },
    { agent: 'codex', surface: tsMod.SURFACE_IDS.codexApp, give: dir => tsMod.hookMailbox(dir, 1000, 1000).release('codex', session, 'aabbccddeeff', Date.now(), true) },
  ]
  for (const way of ways) {
    const back = await runOfflineReleaseScenario({ freeAt: 100, startAt: 0, ...way })
    assert.equal(back.err, null, way.agent)
    assert.deepEqual(back.renames, [0, 10, 35, 85, 185], way.agent)
    assert.equal(back.stored?.status, 'queued', way.agent)
  }
})

test('agy give-back loop: a lease already over makes no try and none runs past the hook end (#2732)', async () => {
  const over = simulatedGiveBack(485, [])
  assert.equal(await delivery.runGiveBack(485, 0, over.io), 'MAILBOX_FAILED')
  assert.deepEqual(over.log, [])

  // Even when a sleep overshoots the deadline, no release runs at or after it.
  let t = 370
  const calls = []
  const overshoot = {
    now: () => t,
    sleep: async () => { t = 485 },
    release: async wait => { calls.push(`release ${t} ${wait}`); throw new Error('STORE_BUSY') },
  }
  assert.equal(await delivery.runGiveBack(485, 0, overshoot), 'STORE_BUSY')
  assert.deepEqual(calls, ['release 370 115'])

  let strictT = 370
  const strictCalls = []
  assert.equal(await delivery.runGiveBack(485, 0, {
    now: () => strictT,
    sleep: async () => { strictT = 490 },
    release: async wait => { strictCalls.push(`release ${strictT} ${wait}`); throw new Error('STORE_BUSY') },
  }), 'STORE_BUSY')
  assert.deepEqual(strictCalls, ['release 370 115'])

  // Nonzero keep reserves trailing budget before the hook deadline.
  const keptOver = simulatedGiveBack(485, [])
  assert.equal(await delivery.runGiveBack(505, 20, keptOver.io), 'MAILBOX_FAILED')
  assert.deepEqual(keptOver.log, [])

  let keptT = 370
  const keptCalls = []
  assert.equal(await delivery.runGiveBack(505, 20, {
    now: () => keptT,
    sleep: async () => { keptT = 486 },
    release: async wait => { keptCalls.push(`release ${keptT} ${wait}`); throw new Error('STORE_BUSY') },
  }), 'STORE_BUSY')
  assert.deepEqual(keptCalls, ['release 370 115'])
})

// A simulated clock: the wait starts at 0, a look takes 480 ms (a slow board), a poll 10 ms, the end ping 240 ms; the board
// stamps an answer `now` just before it reads the end, so only the poll after the end finds it.
const simulatedHold = ({ deadline, isPageGone = false, answerAtPoll = 0, stallAfterPoll = 0, questionMs = 0, goneAfterPoll = 0 }) => {
  const log = []
  let t = 0
  let polls = 0
  let isEnded = false
  let isQueued = false
  const io = {
    now: () => t,
    sleep: async ms => { t += ms },
    hasQuestion: () => { t += questionMs; return true },
    look: async () => { log.push(`look ${t}`); t += 480; return !isPageGone },
    poll: async left => {
      polls += 1
      log.push(`poll ${t} ${left}`)
      t += 10
      if (polls === stallAfterPoll) t += 400
      return isQueued || polls === answerAtPoll
    },
    end: async () => {
      if (isEnded) return
      isEnded = true
      log.push(`end ${t}`)
      isQueued = true
      t += 240
    },
    isGone: () => goneAfterPoll > 0 && polls >= goneAfterPoll,
  }
  return { io, log }
}

test('agy hold loop: near its deadline with a slow board it ends while the end and a last poll still fit, and takes the answer', async () => {
  const { io, log } = simulatedHold({ deadline: 2990 })
  assert.equal(await delivery.runStopWait(2990, io), true)
  assert.deepEqual(log, ['poll 400 1990', 'poll 810 1580', 'poll 1220 1170', 'poll 1630 760', 'end 1990', 'poll 2230 760'])
})

test('agy hold loop: a stall after its fourth poll skips the fifth round and still takes the answer', async () => {
  const { io, log } = simulatedHold({ deadline: 2990, stallAfterPoll: 4 })
  assert.equal(await delivery.runStopWait(2990, io), true)
  assert.deepEqual(log, ['poll 400 1990', 'poll 810 1580', 'poll 1220 1170', 'poll 1630 760', 'end 2040', 'poll 2280 710'])
})

test('agy hold loop: a page gone at the fifth round ends the wait once and looks in the mailbox once more', async () => {
  const { io, log } = simulatedHold({ deadline: 30_000, isPageGone: true })
  assert.equal(await delivery.runStopWait(30_000, io), true)
  assert.deepEqual(log, ['poll 400 29000', 'poll 810 28590', 'poll 1220 28180', 'poll 1630 27770', 'look 2040', 'end 2520', 'poll 2760 27240'])
})

// Round 5 (#2078): reading progress.md for the question takes 300 ms on the look round, which no step budgets.
test('agy hold loop: a slow question check on the look round leaves the end and a last poll their time, and takes the answer', async () => {
  const { io, log } = simulatedHold({ deadline: 3150, questionMs: 300 })
  assert.equal(await delivery.runStopWait(3150, io), true)
  assert.deepEqual(log, ['poll 400 2150', 'poll 810 1740', 'poll 1220 1330', 'poll 1630 920', 'end 2340', 'poll 2580 570'])
})

// The person stops agy's turn after the hold's second poll (#2045): the hold ends at the next round and makes no last poll, so an
// answer queued by the end stays for the next turn.
test('agy hold loop: a turn stopped in the wait ends the hold at the next round with no last poll', async () => {
  const { io, log } = simulatedHold({ deadline: 30_000, goneAfterPoll: 2 })
  assert.equal(await delivery.runStopWait(30_000, io), false)
  assert.deepEqual(log, ['poll 400 29000', 'poll 810 28590', 'end 1220'])
})

test('agy hold loop: an answer taken in the wait ends the hold once, with no further poll', async () => {
  const { io, log } = simulatedHold({ deadline: 30_000, answerAtPoll: 2 })
  assert.equal(await delivery.runStopWait(30_000, io), true)
  assert.deepEqual(log, ['poll 400 29000', 'poll 810 28590', 'end 820'])
})

const waitFor = async (check, ms = 6000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise(done => setTimeout(done, 20))
  }
}

// The env for f.spawnAsync that makes one agy write land between two of the hook's own file reads, once the test writes the
// trigger file (tests/helpers/agy-fs-race.mjs, #2171).
const fsRace = (f, mode) => ({
  NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import="${new URL('./helpers/agy-fs-race.mjs', import.meta.url).href}"`.trim(),
  AGENT_BOARD_TEST_FS_RACE: mode,
  AGENT_BOARD_TEST_FS_RACE_TRIGGER: join(f.home, 'fs-race.trigger'),
})
// agy's Esc line for this conversation, in agy's own form.
const escLine = `I1130 00:00:01.000000    1 conversation_manager.go:2194] Cancelling in-progress response for conversation ${session}`

test('agy hold stops and claims nothing once the person stops the turn, so a later answer waits for the next turn', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const srv = await f.startStandInServer(100)
  const pending = f.spawnAsync('StopWait', {}, { deadlineMs: 9000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  // Esc or Ctrl+C in agy during the hold: agy writes the conversation's database and drops what the hold prints.
  f.stopTurn()
  const stoppedAt = Date.now()
  await new Promise(done => setTimeout(done, 100))
  srv.queueReply('msg-after-stop', 'Blue after the stop')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.ok(Date.now() - stoppedAt < 3000, 'the hold ended soon after the turn stopped')
  assert.equal(srv.storeState().messages.find(one => one.id === 'msg-after-stop').status, 'queued')
  assert.ok(srv.mailboxTurnCalls.every(one => !one.hasMessage))
  assert.equal(srv.pingEnds.filter(one => one === '1').length, 1)
}))

test('agy hold gives an answer back to the queue when the person stopped the turn as the hold claimed it', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  let srv
  let isStopped = false
  srv = await f.startStandInServer(100, {
    // The person stops agy's turn after the hold last looked at the database and before the board answers its claim.
    onAction: action => {
      if (action === 'mailbox-turn' && !isStopped && srv.storeState().messages.some(one => one.status === 'queued')) { isStopped = true; f.stopTurn() }
      return null
    },
  })
  const pending = f.spawnAsync('StopWait', {}, { deadlineMs: 9000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  srv.queueReply('msg-at-stop', 'Blue as the turn stopped')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.ok(isStopped)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.ok(srv.mailboxTurnCalls.some(one => one.hasMessage), 'the hold claimed the answer')
  assert.equal(srv.storeState().messages.find(one => one.id === 'msg-at-stop').status, 'queued')
}))

test("agy hold ends once agy's log says the turn was cancelled, before its database changes, so a later answer waits for the next turn", () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const srv = await f.startStandInServer(100)
  const pending = f.spawnAsync('StopWait', {}, { deadlineMs: 9000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  // Esc or Ctrl+C in agy: its log says so at once; its database changes only about a second later, here not at all.
  f.cancelInLog()
  const stoppedAt = Date.now()
  await new Promise(done => setTimeout(done, 100))
  srv.queueReply('msg-after-log', 'Blue after the cancel')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.ok(Date.now() - stoppedAt < 3000, 'the hold ended soon after the turn stopped')
  assert.equal(srv.storeState().messages.find(one => one.id === 'msg-after-log').status, 'queued')
  assert.ok(srv.mailboxTurnCalls.every(one => !one.hasMessage))
  assert.equal(srv.pingEnds.filter(one => one === '1').length, 1)
}))

test("agy hold gives an answer back to the queue when agy's log says the turn was cancelled as the hold claimed it", () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  let srv
  let isStopped = false
  srv = await f.startStandInServer(100, {
    // The person stops agy's turn after the hold's last check and before the board answers its claim; the database has not
    // changed yet.
    onAction: action => {
      if (action === 'mailbox-turn' && !isStopped && srv.storeState().messages.some(one => one.status === 'queued')) { isStopped = true; f.cancelInLog() }
      return null
    },
  })
  const pending = f.spawnAsync('StopWait', {}, { deadlineMs: 9000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  srv.queueReply('msg-at-log', 'Blue as the turn was cancelled')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.ok(isStopped)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.ok(srv.mailboxTurnCalls.some(one => one.hasMessage), 'the hold claimed the answer')
  assert.equal(srv.storeState().messages.find(one => one.id === 'msg-at-log').status, 'queued')
}))

test('agy hold sees a cancel at the end of a log that grew by more than the part it reads', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const srv = await f.startStandInServer(100)
  const pending = f.spawnAsync('StopWait', {}, { deadlineMs: 9000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  // agy logs more than 1 MiB of other work during the hold, then the cancel.
  for (let i = 0; i < 12; i++) f.logLine(`synthetic busy line ${i} ${'x'.repeat(100_000)}`)
  f.cancelInLog()
  await new Promise(done => setTimeout(done, 100))
  srv.queueReply('msg-after-busy-log', 'Blue after a busy log')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.equal(srv.storeState().messages.find(one => one.id === 'msg-after-busy-log').status, 'queued')
}))

test("agy hold ends once agy's log says the person sent their own text into the turn (alt+m), so a later answer waits for the next turn", () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const srv = await f.startStandInServer(100)
  const pending = f.spawnAsync('StopWait', {}, { deadlineMs: 9000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  // alt+m in agy: the person's text goes into the turn at once; agy's database does not change while the hold waits.
  f.sendNowInLog()
  const sentAt = Date.now()
  await new Promise(done => setTimeout(done, 100))
  srv.queueReply('msg-after-send-now', 'Blue after alt+m')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.ok(Date.now() - sentAt < 3000, 'the hold ended soon after the person sent their text')
  assert.equal(srv.storeState().messages.find(one => one.id === 'msg-after-send-now').status, 'queued')
  assert.ok(srv.mailboxTurnCalls.every(one => !one.hasMessage))
}))

test('agy hold reads only what agy logged after it started, and only a cancel or sent text of its own conversation', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  // An earlier turn of this conversation was cancelled before this hold started.
  f.cancelInLog()
  const srv = await f.startStandInServer(100)
  const pending = f.spawnAsync('StopWait', {}, { deadlineMs: 9000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  // Another conversation is cancelled or gets text during the hold, and agy logs other work: the person typing and pressing
  // Enter only queues their text for after this turn.
  f.cancelInLog('synthetic-other-conversation')
  f.sendNowInLog('synthetic-other-conversation')
  f.logLine('Streaming conversation synthetic-other-conversation')
  f.logLine('HandleUserInput called with text: "synthetic queued text"')
  srv.queueReply('msg-kept-hold', 'Blue while others stop')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.match(JSON.parse(res.stdout.trim()).reason, /Blue while others stop/)
}))

// The long hold (#2045, StopHold): an answer given long after the turn ended still goes in, with nothing typed in agy.
test("agy long hold loop: past the 30 s hold's 28 s it keeps polling, and takes an answer that comes a minute in", async () => {
  let t = 0
  let handedAt = null
  const io = {
    now: () => t,
    sleep: async ms => { t += ms },
    hasQuestion: () => true,
    look: async () => { t += 10; return true },
    poll: async () => { t += 10; if (t < 60_000) return false; handedAt = t; return true },
    end: async () => {},
    isGone: () => false,
  }
  assert.equal(await delivery.runStopWait(4 * 3_600_000, io, Infinity), true)
  assert.ok(handedAt >= 60_000 && handedAt < 61_000, `handed over at ${handedAt} ms`)
})

test('agy StopHold holds while the board runs with no page ever seen, and hands over an answer sent after it started', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  // pageAgo null: the board runs, but no page has loaded since it started.
  const srv = await f.startStandInServer(null)
  const pending = f.spawnAsync('StopHold', {}, { deadlineMs: 9000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  await new Promise(done => setTimeout(done, 1500))
  srv.queueReply('msg-late', 'Blue, late')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  const out = JSON.parse(res.stdout.trim())
  assert.equal(out.decision, 'continue')
  assert.match(out.reason, /Blue, late/)
  assert.equal(srv.storeState().messages.find(one => one.id === 'msg-late').status, 'accepted')
}))

test('agy StopHold holds on through one look the board answers late, and hands over a later answer', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  let looks = 0
  // The hold's second look is answered after its wait (a busy board); every other look at once.
  const srv = await f.startStandInServer(null, { pingAt: headers => headers['x-board-hold'] !== undefined && headers['x-board-hold-end'] === undefined && ++looks === 2 ? Date.now() + 700 : undefined })
  const pending = f.spawnAsync('StopHold', {}, { deadlineMs: 9000 })
  await waitFor(() => looks >= 3, 8000)
  srv.queueReply('msg-after-miss', 'Blue after a slow look')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.match(JSON.parse(res.stdout.trim()).reason, /Blue after a slow look/)
}))

test('agy StopHold ends, saying so, after three looks in a row the board does not answer', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  let looks = 0
  const srv = await f.startStandInServer(null, { pingAt: headers => headers['x-board-hold'] !== undefined && headers['x-board-hold-end'] === undefined && ++looks >= 2 ? Date.now() + 700 : undefined })
  const t0 = Date.now()
  const res = await f.spawnAsync('StopHold', {}, { deadlineMs: 20_000 })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.equal(looks, 4, 'the start look, then three unanswered')
  assert.ok(Date.now() - t0 < 12_000, 'ended well before its deadline')
  assert.equal(srv.pingEnds.filter(one => one === '1').length, 1)
}))

test('agy StopHold does not start when no board answers', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const t0 = Date.now()
  const res = f.call('StopHold', {}, { deadlineMs: 5000 })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim()), {})
  assert.ok(Date.now() - t0 < 2000, 'no hold without a board')
}))

test('agy StopHold ends and claims nothing once the person types and sends text into agy, so a later answer waits for the next turn', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const srv = await f.startStandInServer(null)
  const pending = f.spawnAsync('StopHold', {}, { deadlineMs: 9000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  // Enter in agy queues the person's text behind the hold; agy logs it at once, naming no conversation.
  f.logLine('HandleUserInput called with text: "synthetic text the person typed"')
  const typedAt = Date.now()
  await new Promise(done => setTimeout(done, 100))
  srv.queueReply('msg-after-typing', 'Blue after typing')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.ok(Date.now() - typedAt < 3000, 'the hold ended soon after the person sent their text')
  assert.equal(srv.storeState().messages.find(one => one.id === 'msg-after-typing').status, 'queued')
  assert.ok(srv.mailboxTurnCalls.every(one => !one.hasMessage))
  assert.equal(srv.pingEnds.filter(one => one === '1').length, 1)
}))

// Cases that each wait on a hook's real time run side by side, each with its own home, stand-in board and process table, so
// the file stays inside its CI time budget (#2402).
test('agy StopHold ends and claims nothing once the person presses Esc or sends their own text with alt+m', async () => {
  await Promise.all(['cancelInLog', 'sendNowInLog'].map(key =>
    fixture('antigravity-cli', async f => {
      f.say('Blue or green?')
      f.writeWaitingBlock()
      const srv = await f.startStandInServer(null)
      const pending = f.spawnAsync('StopHold', {}, { deadlineMs: 9000 })
      await waitFor(() => srv.pingHolds.some(one => one !== undefined))
      f[key]()
      const keyAt = Date.now()
      await new Promise(done => setTimeout(done, 100))
      srv.queueReply(`msg-after-${key}`, 'Blue after the key')
      const res = await pending
      assert.equal(res.status, 0, res.stderr)
      assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {}, key)
      assert.ok(Date.now() - keyAt < 3000, `the hold ended soon after ${key}`)
      assert.equal(srv.storeState().messages.find(one => one.id === `msg-after-${key}`).status, 'queued', key)
      assert.equal(srv.pingEnds.filter(one => one === '1').length, 1, key)
    })))
})

// Reading agy's processes takes seconds on Windows; text the person sends with alt+m meanwhile must still end the hold. The
// test's process table holds the read until the test lets it go.
test('agy StopHold ends and claims nothing when the person sends text with alt+m while the hold reads agy\'s processes', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const gate = join(f.home, 'process-gate')
  const srv = await f.startStandInServer(null)
  const pending = f.spawnAsync('StopHold', {}, { deadlineMs: 9000, env: { AGENT_BOARD_TEST_PROCESS_GATE: gate } })
  await waitFor(() => existsSync(`${gate}.waiting`))
  f.logLine('HandleUserInput called with text: "synthetic alt+m text"')
  f.sendNowInLog()
  srv.queueReply('msg-during-read', 'Blue during the read')
  writeFileSync(gate, '')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.equal(srv.storeState().messages.find(one => one.id === 'msg-during-read').status, 'queued')
  // The read comes after the first claim, which found nothing; the hold then does not start, so nothing was claimed.
  assert.ok(srv.mailboxTurnCalls.every(one => !one.hasMessage))
  assert.ok(srv.pingHolds.every(one => one === undefined), 'no hold')
}))

// agy killed outright (Task Manager, a crash) logs nothing, and the hook worker it started goes on (#2045). Here a stand-in for
// agy, a live process, started the stand-in for its shell (the test process), as the process table says.
test("agy StopHold ends and claims nothing once agy's process is gone, so a later answer waits for the next turn", () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const agy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
  f.children.add(agy)
  const shell = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
  f.children.add(shell)
  f.addProcess(agy.pid, process.pid, Date.now() - 2000)
  f.addProcess(shell.pid, agy.pid, Date.now() - 1000)
  const srv = await f.startStandInServer(null)
  const pending = f.spawnAsync('StopHold', {}, { deadlineMs: 9000, env: { AGENT_BOARD_HOOK_PARENT: String(shell.pid) } })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  agy.kill('SIGKILL')
  await new Promise(done => agy.once('exit', done))
  const goneAt = Date.now()
  await new Promise(done => setTimeout(done, 100))
  srv.queueReply('msg-after-agy-gone', 'Blue after agy was gone')
  const res = await pending
  shell.kill('SIGKILL')
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.ok(Date.now() - goneAt < 3000, 'the hold ended soon after agy was gone')
  assert.equal(srv.storeState().messages.find(one => one.id === 'msg-after-agy-gone').status, 'queued')
  assert.equal(srv.pingEnds.filter(one => one === '1').length, 1)
}))

test('agy StopHold does not start when the hook worker names no process it was started from, or that process cannot be read', async () => {
  for (const parent of ['', '999999999']) {
    await fixture('antigravity-cli', async f => {
      f.say('Blue or green?')
      f.writeWaitingBlock()
      const srv = await f.startStandInServer(null)
      const res = await f.spawnAsync('StopHold', {}, { deadlineMs: 6000, env: { AGENT_BOARD_HOOK_PARENT: parent } })
      assert.equal(res.status, 0, res.stderr)
      assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {}, parent)
      assert.ok(srv.pingHolds.every(one => one === undefined), `no hold with parent ${JSON.stringify(parent)}`)
    })
  }
})

// A headless `agy -p` run (#2322): no window to type into, so the four-hour hold would block the script that ran it. agy's
// command line says so; the run gets the 30 s hold instead, which holds only while a board page was seen. The two layouts:
// agy runs the hook through a shell (Windows: cmd), or starts the hook worker itself.
const agyLayouts = [
  { name: 'through cmd', rows: (agy, shell, line) => [[agy, process.pid, line], [shell, agy, 'C:\\Windows\\system32\\cmd.exe /d /s /c "node agent-board-hook.mjs"']] },
  { name: 'started by agy', rows: (agy, shell, line) => [[shell, process.pid, '/bin/bash ./ask.sh'], [agy, shell, line]], parent: (agy, shell) => [agy, shell] },
]
const agyRun = async (f, layout, line) => {
  const one = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
  const two = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
  f.children.add(one); f.children.add(two)
  // `through cmd`: one is agy, two the shell under it (the hook worker's parent). `started by agy`: two is agy, under one.
  const [agy, shell] = layout.parent ? layout.parent(two.pid, one.pid) : [one.pid, two.pid]
  let at = Date.now() - 3000
  for (const [pid, ppid, command] of layout.rows(agy, shell, line)) f.addProcess(pid, ppid, at += 1000, command)
  return { parent: layout.parent ? agy : shell, kill: () => { one.kill('SIGKILL'); two.kill('SIGKILL') } }
}

test('isAgyPrintRun reads print mode from agy\'s own command line only', () => {
  for (const line of ['agy -p "Blue or green?"', 'agy -p="Blue or green?"', '"C:\\Program Files\\agy\\agy.exe" --print "Blue?"',
    '/usr/local/bin/agy --conversation abc -p hi', 'AGY.EXE --prompt=hi', 'agy --input-format stream-json --output-format stream-json -p=']) {
    assert.equal(delivery.isAgyPrintRun(line), true, line)
  }
  for (const line of ['agy', 'agy -i "Blue or green?"', 'agy --prompt-interactive "ask -p"', 'agy --continue -i hi', 'agy -i hi -- -p',
    'node agy.js -p hi', 'C:\\Windows\\system32\\cmd.exe /d /s /c "agy -p hi"', 'agy-helper -p', '',
    // Windows quotes inside one word (CommandLineToArgvW): an escaped quote, a doubled one, backslashes before a quote.
    'agy -i "Explain \\" -p \\" now"', 'agy -i "say ""-p"" twice"', 'agy -i "C:\\dir\\\\" -- -p', 'agy -i a\\\\\\"b" -p"']) {
    assert.equal(delivery.isAgyPrintRun(line), false, line)
  }
  // ps's line (macOS) has lost its words' bounds: a print flag and no `-i` / `--prompt-interactive` before `--`; any other word
  // is a flag or a flag's value, documented or not (agy takes no bare prompt).
  for (const [spaced, isPrint] of [['agy -p Blue or green?', true], ['/usr/local/bin/agy --print=hi', true], ['agy --conversation abc -p hi', true],
    ['agy --continue -p hi', true], ['agy --input-format stream-json --output-format stream-json -p=', true],
    ['agy --project example -p Blue or green?', true], ['agy --project=example --conversation=abc -p hi', true],
    ['agy --effort low -p Hi', true], ['agy --project My big project -p hi', true], ['agy --unknown value -p hi', true],
    ['agy --prompt-interactive Explain the -p option', false], ['agy -i hi -p', false], ['agy --effort low -i Explain the -p option', false],
    ['agy --effort low', false], ['agy --conversation abc -i hi -p', false], ['agy --effort low -- -p', false], ['bash ./ask.sh -p', false],
    // A folder's words before `-i`: `agy --add-dir "/tmp/Review -p Notes" -i "Ask one question"` is a window.
    ['agy --add-dir /tmp/Review -p Notes -i Ask one question', false], ['agy --add-dir /tmp/a -p b --prompt-interactive=hi', false]]) {
    assert.equal(delivery.isAgyPrintRun({ spaced }), isPrint, spaced)
  }
  assert.deepEqual(delivery.commandWords('agy -i "Explain \\" -p \\" now"'), ['agy', '-i', 'Explain " -p " now'])
  assert.deepEqual(delivery.commandWords('agy -i "say ""-p"" twice" x'), ['agy', '-i', 'say "-p" twice', 'x'])
  assert.deepEqual(delivery.commandWords('"C:\\Program Files\\agy\\agy.exe" -i "C:\\dir\\\\" "" a\\\\\\"b'), ['C:\\Program Files\\agy\\agy.exe', '-i', 'C:\\dir\\', '', 'a\\"b'])
})

test('agy StopHold does not hold a headless agy -p run when no board page was seen, and still holds an interactive agy window', async () => {
  await Promise.all(agyLayouts.map(async layout => {
    await fixture('antigravity-cli', async f => {
      f.say('Blue or green?')
      f.writeWaitingBlock()
      const srv = await f.startStandInServer(null)
      const run = await agyRun(f, layout, 'agy -p "Ask me one question and nothing else: Blue or green?"')
      const t0 = Date.now()
      const res = await f.spawnAsync('StopHold', {}, { deadlineMs: 9000, env: { AGENT_BOARD_HOOK_PARENT: String(run.parent) } })
      run.kill()
      assert.equal(res.status, 0, res.stderr)
      assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {}, layout.name)
      assert.ok(Date.now() - t0 < 4000, `${layout.name}: the run returned at once, not at its deadline`)
      assert.ok(srv.pingHolds.every(one => one === undefined), `${layout.name}: no hold told the board it was looking`)
      srv.queueReply('msg-after-print', 'Blue after the run')
      assert.equal(srv.storeState().messages.find(one => one.id === 'msg-after-print').status, 'queued')
    })
    // The same rows with an interactive agy: the long hold holds, so the command line is what tells them apart.
    await fixture('antigravity-cli', async f => {
      f.say('Blue or green?')
      f.writeWaitingBlock()
      const srv = await f.startStandInServer(null)
      const run = await agyRun(f, layout, 'agy -i "Ask me one question and nothing else: Blue or green?"')
      const pending = f.spawnAsync('StopHold', {}, { deadlineMs: 9000, env: { AGENT_BOARD_HOOK_PARENT: String(run.parent) } })
      await waitFor(() => srv.pingLongs.some(one => one === '1'))
      srv.queueReply('msg-interactive', 'Blue in the window')
      const res = await pending
      run.kill()
      assert.equal(res.status, 0, res.stderr)
      assert.match(JSON.parse(res.stdout.trim()).reason, /Blue in the window/, layout.name)
    })
  }))
})

// One layout each from here: test 2 covers telling a print run apart in both, and these tests time real holds (CI budget).
test('agy StopHold holds a headless agy -p run only as the 30 s hold does: while a page was seen, up to its cap', async () => {
  for (const layout of agyLayouts.slice(1)) await Promise.all([
    // An answer sent while the page is open goes into the run's turn.
    fixture('antigravity-cli', async f => {
      f.say('Blue or green?')
      f.writeWaitingBlock()
      const srv = await f.startStandInServer(100)
      const run = await agyRun(f, layout, 'agy -p "Ask me one question and nothing else: Blue or green?"')
      const pending = f.spawnAsync('StopHold', {}, { deadlineMs: 9000, env: { AGENT_BOARD_HOOK_PARENT: String(run.parent) } })
      await waitFor(() => srv.pingHolds.some(one => one !== undefined))
      srv.queueReply('msg-print-page', 'Blue from the page')
      const res = await pending
      run.kill()
      assert.equal(res.status, 0, res.stderr)
      assert.match(JSON.parse(res.stdout.trim()).reason, /Blue from the page/, layout.name)
      assert.ok(srv.pingLongs.every(one => one === undefined), `${layout.name}: no look said it was the long hold`)
    }),
    // No answer: the run returns at the 30 s hold's cap (1 s here), not at the four-hour hook's end.
    fixture('antigravity-cli', async f => {
      f.say('Blue or green?')
      f.writeWaitingBlock()
      const srv = await f.startStandInServer(100)
      const run = await agyRun(f, layout, 'agy -p "Ask me one question and nothing else: Blue or green?"')
      const t0 = Date.now()
      const res = await f.spawnAsync('StopHold', {}, { deadlineMs: 15_000, env: { AGENT_BOARD_HOOK_PARENT: String(run.parent), AGENT_BOARD_STOP_WAIT_CAP_MS: '1000' } })
      run.kill()
      assert.equal(res.status, 0, res.stderr)
      assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {}, layout.name)
      assert.ok(Date.now() - t0 < 6000, `${layout.name}: ended at the short cap, ${Date.now() - t0} ms`)
      assert.ok(srv.pingHolds.some(one => one !== undefined), `${layout.name}: the short hold did look`)
      assert.ok(srv.pingLongs.every(one => one === undefined), `${layout.name}: no look said it was the long hold`)
      assert.equal(srv.pingEnds.filter(one => one === '1').length, 1, layout.name)
    }),
  ])
})

test("cimRows reads a Windows command line as one field, whatever lines or tabs it holds", () => {
  const encode = text => `c:${Buffer.from(text, 'utf8').toString('base64')}`
  // A prompt with a line break that, read as raw text, would start a row for pid 4242 of its own.
  const prompt = 'agy -i "first line\n4242 1 133000000000000000\tsecond line"'
  const out = [`4242 900 133000000000000000 ${encode('C:\\Windows\\system32\\cmd.exe /d /s /c "node hook.mjs"')}`,
    `900 800 133000000000000000 ${encode(prompt)}`, '901 800 ', `902 800  ${encode('agy -p hi')}`, '', 'not a row', '903 800 1 c:%%%'].join('\r\n')
  const rows = delivery.cimRows(out)
  assert.deepEqual(rows.map(row => row.pid), [4242, 900, 901, 902])
  assert.equal(rows[0].ppid, 900)
  assert.equal(rows[0].started, 133000000000000000 / 10000 - 11644473600000)
  assert.equal(rows[1].command, prompt)
  assert.equal(delivery.isAgyPrintRun(rows[1].command), false)
  assert.equal(rows[2].started, null)
  assert.equal(rows[2].command, null)
  assert.equal(rows[3].started, null)
  assert.equal(delivery.isAgyPrintRun(rows[3].command), true)
})

test("agy StopHold reads agy's processes only until StopWait's own end, so a slow read does not carry a headless run past it", () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const srv = await f.startStandInServer(100)
  const run = await agyRun(f, agyLayouts[0], 'agy -p "Ask me one question and nothing else: Blue or green?"')
  // The hook started 27 s ago and its process read never answers (a gate nobody opens): it gives up at StopWait's end.
  const started = Date.now() - 27_000
  const gate = join(f.home, 'process-gate-never')
  const res = await f.spawnAsync('StopHold', {}, { deadlineMs: 60_000, args: ['--hook-started', String(started)], env: { AGENT_BOARD_HOOK_PARENT: String(run.parent), AGENT_BOARD_TEST_PROCESS_GATE: gate } })
  run.kill()
  assert.equal(res.status, 0, res.stderr)
  assert.ok(existsSync(`${gate}.waiting`), 'the read was waiting on the gate')
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.ok(Date.now() - started < 30_000, `ended ${Date.now() - started} ms after the hook started`)
  assert.ok(srv.pingHolds.every(one => one === undefined), 'no hold started')
}))

// The rows read in time and only agy's command line read runs out (a slow `ps -o args=`, macOS): a command line that could
// not be read reads as a window, so a read that took all of StopWait's time must not start the long hold on it.
test("agy StopHold starts no hold when agy's command line read runs out at StopWait's own end", () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const srv = await f.startStandInServer(100)
  // agy's own row has no command line: the one its read would have given, had it answered.
  const run = await agyRun(f, agyLayouts[0], '')
  const started = Date.now() - 27_000
  const gate = join(f.home, 'command-gate-never')
  const res = await f.spawnAsync('StopHold', {}, { deadlineMs: 60_000, args: ['--hook-started', String(started)], env: { AGENT_BOARD_HOOK_PARENT: String(run.parent), AGENT_BOARD_TEST_COMMAND_GATE: gate } })
  run.kill()
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.ok(Date.now() - started < 30_000, `ended ${Date.now() - started} ms after the hook started`)
  assert.ok(srv.pingHolds.every(one => one === undefined), 'no hold started')
}))

// agy's command line read runs out of its own time well before StopWait's end (a hung `ps -o args=`, macOS): the read could not
// say the run is headless, so it must not read as a window and start the long hold.
test("agy StopHold starts no hold when agy's command line read runs out of its own time before StopWait's end", () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const srv = await f.startStandInServer(100)
  const run = await agyRun(f, agyLayouts[0], '')
  const started = Date.now()
  const gate = join(f.home, 'command-gate-never')
  const res = await f.spawnAsync('StopHold', {}, { deadlineMs: 60_000, args: ['--hook-started', String(started)], env: { AGENT_BOARD_HOOK_PARENT: String(run.parent), AGENT_BOARD_TEST_COMMAND_GATE: gate } })
  run.kill()
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  // The read's own time (5 s here) ends it, far from StopWait's end at 29 s.
  assert.ok(Date.now() - started < 20_000, `ended ${Date.now() - started} ms after the hook started`)
  assert.ok(srv.pingHolds.every(one => one === undefined), 'no hold started')
}))

test("agy StopHold ends a headless agy -p run at StopWait's own end, counted from the hook's start, however long the reads before it took", async () => {
  for (const layout of agyLayouts.slice(0, 1)) {
    await fixture('antigravity-cli', async f => {
      f.say('Blue or green?')
      f.writeWaitingBlock()
      const srv = await f.startStandInServer(100)
      const run = await agyRun(f, layout, 'agy -p "Ask me one question and nothing else: Blue or green?"')
      // The hook started 26.5 s ago (a slow start, slow process reads): StopWait's end, 29 s from it, is 2.5 s away, well within its 28 s cap.
      const started = Date.now() - 26_500
      const res = await f.spawnAsync('StopHold', {}, { deadlineMs: 60_000, args: ['--hook-started', String(started)], env: { AGENT_BOARD_HOOK_PARENT: String(run.parent) } })
      run.kill()
      assert.equal(res.status, 0, res.stderr)
      assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {}, layout.name)
      assert.ok(srv.pingHolds.some(one => one !== undefined), `${layout.name}: the short hold did look`)
      assert.ok(Date.now() - started < 30_000, `${layout.name}: ended ${Date.now() - started} ms after the hook started`)
    })
  }
})

// StopHold's first claim is StopWait's (#2045): an answer queued before the turn ended is handed over at once, whatever agy's
// processes or its queue say, and only a key agy logs after the hook started gives it back. Two cases are left as on main: the
// answer goes in ahead of text the person sent with Enter as the model wrote, and agy killed in the hook's first moments.
test("agy StopHold's first claim does what StopWait's does with an answer queued before the turn ended", async () => {
  const cases = {
    'agy alive': () => ({}),
    "agy's process already gone": async () => {
      const ended = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true })
      await new Promise(done => ended.once('exit', done))
      return { AGENT_BOARD_HOOK_PARENT: String(ended.pid) }
    },
    'text the person sent still queued in agy': f => {
      f.logLine(`Forwarding user message to conversation ${session} (items=1, media=0)`)
      f.logLine('HandleUserInput called with text: "synthetic queued text"')
      return {}
    },
    'more than one read logged after the person sent text': f => {
      f.logLine(`Forwarding user message to conversation ${session} (items=1, media=0)`)
      f.logLine('HandleUserInput called with text: "synthetic queued text"')
      const filler = `I1130 00:00:00.000000    1 main.go:1] synthetic ${'z'.repeat(200)}\n`
      appendFileSync(f.agyLog, filler.repeat(Math.ceil((1024 * 1024 + 4096) / filler.length)))
      return {}
    },
  }
  for (const [name, setUp] of Object.entries(cases)) {
    for (const event of ['StopWait', 'StopHold']) {
      await fixture('antigravity-cli', async f => {
        f.say('Blue or green?')
        f.writeWaitingBlock()
        const env = await setUp(f)
        const srv = await f.startStandInServer(100)
        srv.queueReply('msg-before-hook', 'Blue before the hook')
        const res = await f.spawnAsync(event, {}, { deadlineMs: 9000, env })
        assert.equal(res.status, 0, res.stderr)
        const out = JSON.parse(res.stdout.trim() || '{}')
        assert.equal(out.decision, 'continue', `${event}, ${name}: ${res.stdout}`)
        assert.match(out.reason, /Blue before the hook/, `${event}, ${name}`)
        assert.equal(srv.mailboxTurnCalls.length, 1, `${event}, ${name}: one claim`)
        assert.equal(srv.pingCount, 0, `${event}, ${name}: no hold`)
      })
    }
  }
})

// Reading agy's processes takes seconds on Windows, so a turn that does not end on a question, or whose answer was queued
// before it ended, never waits for it (#2045). The test's gate would hold the read until the hook's time ran out.
test("agy StopHold does not read agy's processes when no question waits or an answer was queued before the turn ended", async () => {
  for (const name of ['no question', 'answer queued']) {
    await fixture('antigravity-cli', async f => {
      f.say('Blue or green?')
      if (name === 'answer queued') f.writeWaitingBlock()
      const gate = join(f.home, 'process-gate')
      const srv = await f.startStandInServer(100)
      if (name === 'answer queued') srv.queueReply('msg-before-hook', 'Blue before the hook')
      const res = await f.spawnAsync('StopHold', {}, { deadlineMs: 9000, env: { AGENT_BOARD_TEST_PROCESS_GATE: gate } })
      assert.equal(res.status, 0, res.stderr)
      assert.equal(existsSync(`${gate}.waiting`), false, `${name}: agy's processes were read`)
      if (name === 'answer queued') assert.match(JSON.parse(res.stdout.trim()).reason, /Blue before the hook/)
      else assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
      assert.ok(srv.pingHolds.every(one => one === undefined), 'no hold')
    })
  }
})

// A claim's lease is 30 s, and a try after it changes nothing; the long hold's end is hours away, so the give-back stops at
// the lease, for both holds (#2045). The test shortens the lease to 2 s, as it may the 30 s hold's cap.
test("agy give-back stops trying at the claim's lease when the board refuses every try, for both holds", async () => {
  await Promise.all(['StopWait', 'StopHold'].map(event =>
    fixture('antigravity-cli', async f => {
      f.say('Blue or green?')
      f.writeWaitingBlock()
      let srv
      let claimedAt = null
      let releases = 0
      srv = await f.startStandInServer(event === 'StopHold' ? null : 100, {
        onAction: action => {
          // The person presses Esc as the hold claims the answer, and the board then refuses every give-back.
          if (action === 'mailbox-turn' && claimedAt === null && srv.storeState().messages.some(one => one.status === 'queued')) { claimedAt = Date.now(); f.cancelInLog() }
          if (action === 'mailbox-release') { releases += 1; return { status: 500, body: { error: 'SYNTHETIC_REFUSED' } } }
          return null
        },
      })
      const pending = f.spawnAsync(event, {}, { deadlineMs: 20_000, env: { AGENT_BOARD_GIVE_BACK_LEASE_MS: '2000' } })
      await waitFor(() => srv.pingHolds.some(one => one !== undefined))
      srv.queueReply('msg-refused', 'Blue the board will not take back')
      const res = await pending
      const endedAt = Date.now()
      assert.equal(res.status, 0, res.stderr)
      assert.ok(claimedAt !== null, `${event}: the hold claimed the answer`)
      assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {}, event)
      assert.ok(releases >= 1, `${event}: give-backs ${releases}`)
      assert.ok(endedAt - claimedAt < 6000, `${event}: the give-back went on ${endedAt - claimedAt} ms past a claim with a 2 s lease`)
    })))
})

// A key the person presses while the long hold's later claim is on its way: the claim is given back, so the answer waits for
// the next turn rather than going into a turn the person took (#2045).
test('agy StopHold gives back an answer its later claim took as the person pressed Esc or sent their own text with alt+m', async () => {
  await Promise.all(['cancelInLog', 'sendNowInLog'].map(key =>
    fixture('antigravity-cli', async f => {
      f.say('Blue or green?')
      f.writeWaitingBlock()
      let srv
      let isPressed = false
      srv = await f.startStandInServer(null, {
        onAction: action => {
          if (action === 'mailbox-turn' && !isPressed && srv.storeState().messages.some(one => one.status === 'queued')) { isPressed = true; f[key]() }
          return null
        },
      })
      const pending = f.spawnAsync('StopHold', {}, { deadlineMs: 9000 })
      await waitFor(() => srv.pingHolds.some(one => one !== undefined))
      srv.queueReply(`msg-in-flight-${key}`, 'Blue as the key landed')
      const res = await pending
      assert.equal(res.status, 0, res.stderr)
      assert.ok(isPressed, key)
      assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {}, key)
      assert.ok(srv.mailboxTurnCalls.some(one => one.hasMessage), `${key}: the hold claimed the answer`)
      assert.equal(srv.storeState().messages.find(one => one.id === `msg-in-flight-${key}`).status, 'queued', key)
      assert.equal(srv.pingEnds.filter(one => one === '1').length, 1, key)
    })))
})

test('agy StopHold says it ended when the board took its first look but answered too late, so the card does not keep reading now', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  let looks = 0
  const srv = await f.startStandInServer(null, { pingAt: headers => headers['x-board-hold'] !== undefined && headers['x-board-hold-end'] === undefined && ++looks === 1 ? Date.now() + 700 : undefined })
  const res = await f.spawnAsync('StopHold', {}, { deadlineMs: 9000 })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.equal(looks, 1)
  assert.equal(srv.pingEnds.filter(one => one === '1').length, 1)
}))

test('agy StopHold does not start when agy logged more than one read after the person sent text, so it cannot tell whether that text still waits', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  f.logLine(`Forwarding user message to conversation ${session} (items=1, media=0)`)
  f.logLine('HandleUserInput called with text: "synthetic queued text"')
  const filler = `I1130 00:00:00.000000    1 main.go:1] synthetic ${'z'.repeat(200)}\n`
  appendFileSync(f.agyLog, filler.repeat(Math.ceil((1024 * 1024 + 4096) / filler.length)))
  const srv = await f.startStandInServer(null)
  const t0 = Date.now()
  const res = await f.spawnAsync('StopHold', {}, { deadlineMs: 9000 })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.ok(Date.now() - t0 < 3000, 'no hold over text that may still wait')
  assert.ok(srv.pingHolds.every(one => one === undefined), 'the card never read now')
}))

test("agy StopHold keeps holding past the 30 s hold's cap and takes a later answer, where StopWait has ended", async () => {
  await Promise.all(['StopWait', 'StopHold'].map(event =>
    fixture('antigravity-cli', async f => {
      f.say('Blue or green?')
      f.writeWaitingBlock()
      const srv = await f.startStandInServer(event === 'StopWait' ? 100 : null)
      // The 30 s hold's cap, shortened for this test process to 1 s; the answer comes 2.5 s after the hold started.
      const pending = f.spawnAsync(event, {}, { deadlineMs: 9000, env: { AGENT_BOARD_STOP_WAIT_CAP_MS: '1000' } })
      await waitFor(() => srv.pingHolds.some(one => one !== undefined))
      await new Promise(done => setTimeout(done, 2500))
      const looksAfterCap = srv.pingHolds.filter(one => one !== undefined).length
      srv.queueReply(`msg-${event}`, `Blue after the cap ${event}`)
      const res = await pending
      assert.equal(res.status, 0, res.stderr)
      if (event === 'StopWait') {
        assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {}, event)
        assert.equal(srv.storeState().messages.find(one => one.id === `msg-${event}`).status, 'queued')
      } else {
        assert.match(JSON.parse(res.stdout.trim()).reason, /Blue after the cap StopHold/)
        // Its looks, which make the card read now, kept coming after the cap.
        assert.ok(looksAfterCap >= 2, `looks ${looksAfterCap}`)
      }
      // Each look says which hold it is, so only the long one's card says typing ends the wait; the end word says neither.
      const looks = srv.pingHolds.map((one, i) => one !== undefined && srv.pingEnds[i] === undefined ? srv.pingLongs[i] : null).filter(one => one !== null)
      assert.ok(looks.length > 0)
      assert.ok(looks.every(one => one === (event === 'StopHold' ? '1' : undefined)), `${event}: ${looks.join(',')}`)
      assert.ok(srv.pingEnds.every((one, i) => one !== '1' || srv.pingLongs[i] === undefined), `${event}: an end word said it was the long hold`)
    })))
})

test('agy StopHold ends and claims nothing once agy logs that it is shutting down', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const srv = await f.startStandInServer(null)
  const pending = f.spawnAsync('StopHold', {}, { deadlineMs: 9000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  f.logLine('Got signal terminated, shutting down')
  const quitAt = Date.now()
  await new Promise(done => setTimeout(done, 100))
  srv.queueReply('msg-after-quit', 'Blue after quit')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.ok(Date.now() - quitAt < 3000, 'the hold ended soon after agy began to quit')
  assert.equal(srv.storeState().messages.find(one => one.id === 'msg-after-quit').status, 'queued')
}))

test("agy long hold reads the conversation's mark until two reads in a row agree before it starts: a fold between the database and log reads gives the folded files, one failed read among agreeing ones is read again, and reads that never agree give none", async () => {
  const meta = await importTs('../scripts/antigravity-meta.ts')
  const fs = createRequire(import.meta.url)('node:fs')
  const home = mkdtempSync(join(tmpdir(), 'agy-fold-race-'))
  const conversations = join(home, '.gemini', 'antigravity-cli', 'conversations')
  const id = 'synthetic-fold-race'
  const db = join(conversations, `${id}.db`)
  const wal = join(conversations, `${id}.db-wal`)
  const read = () => meta.antigravityConversationMark(undefined, home, id)
  const realLstat = fs.lstatSync
  try {
    mkdirSync(conversations, { recursive: true })
    writeFileSync(db, 'd'.repeat(4096))
    writeFileSync(wal, 'w'.repeat(8192))
    const before = read()
    // agy folds the log into the database between the mark's two file reads: the database is read before the fold, the log after it.
    let hasFolded = false
    fs.lstatSync = (path, ...rest) => {
      if (!hasFolded && String(path).endsWith('.db-wal')) {
        hasFolded = true
        writeFileSync(db, 'd'.repeat(12288))
        rmSync(wal)
      }
      return realLstat(path, ...rest)
    }
    syncBuiltinESMExports()
    const marks = []
    let settled
    try {
      settled = delivery.settledMark(() => {
        const mark = read()
        marks.push(mark)
        return mark
      })
    } finally {
      fs.lstatSync = realLstat
      syncBuiltinESMExports()
    }
    assert.ok(hasFolded, 'the fold ran between the two reads')
    assert.equal(marks[0], `${before.split('|')[0]}|`, 'the first read pairs the database from before the fold with no log')
    // The read across the fold is not taken as the mark: reads go on until two agree, and the folded files are the mark.
    const folded = read()
    assert.notEqual(folded, marks[0])
    assert.equal(settled, folded)
    // One failed read among agreeing ones is read again; reads that never agree, or that all fail, give no mark.
    const sequence = reads => { let at = 0; return () => reads[Math.min(at++, reads.length - 1)] }
    assert.equal(delivery.settledMark(sequence(['A', null, 'A', 'A'])), 'A')
    assert.equal(delivery.settledMark(sequence([null, 'A', 'A'])), 'A')
    let count = 0
    assert.equal(delivery.settledMark(() => `${count++}:1|`), null)
    assert.equal(count, 4, 'at most four reads')
    assert.equal(delivery.settledMark(() => null), null)
  } finally {
    fs.lstatSync = realLstat
    syncBuiltinESMExports()
    rmSync(home, { recursive: true, force: true })
  }
})

test("agy long hold looks at agy's log alone, read last, so a fold, agy's database write after Esc, or a database that goes ends it only through the log; the 30 s hold also ends on any change of the conversation's mark", () => {
  const was = '4096:1|24752:2'
  // A fold, agy's database write after Esc with a smaller log, a database that cannot be read, no mark at all.
  for (const mark of ['12288:3|', '12288:3|4152:4', '|24752:2', null]) {
    assert.equal(delivery.turnLook(was, true, () => mark, () => false), false, `long hold, mark ${mark}`)
    assert.equal(delivery.turnLook(was, false, () => mark, () => false), true, `30 s hold, mark ${mark}`)
  }
  assert.equal(delivery.turnLook(was, false, () => was, () => false), false)
  // agy's log decides for both, and a log that cannot tell ends both.
  for (const isLong of [true, false]) {
    assert.equal(delivery.turnLook(was, isLong, () => was, () => true), true)
    assert.equal(delivery.turnLook(was, isLong, () => was, () => null), true)
    const order = []
    delivery.turnLook(was, isLong, () => { order.push('mark'); return was }, () => { order.push('log'); return false })
    assert.deepEqual(order, isLong ? ['log'] : ['mark', 'log'], 'the log is read once, after any mark read')
  }
})

test("agy's log watch reads on past the size it took as the look began, so an Esc line agy wrote while the hook stalled after taking that size ends the hold", async () => {
  const meta = await importTs('../scripts/antigravity-meta.ts')
  const fs = createRequire(import.meta.url)('node:fs')
  const home = mkdtempSync(join(tmpdir(), 'agy-log-stall-'))
  const log = join(home, '.gemini', 'antigravity-cli', 'cli.log')
  const id = 'synthetic-log-stall'
  const realFstat = fs.fstatSync
  try {
    mkdirSync(dirname(log), { recursive: true })
    writeFileSync(log, 'I1130 00:00:00.000000    1 main.go:1] synthetic start\n')
    for (const isLong of [true, false]) {
      const watch = meta.antigravityLogWatch(undefined, home, id, isLong)
      assert.equal(watch(), false)
      // The look takes the log's size, the hook stalls, and agy logs Esc meanwhile.
      let hasStalled = false
      fs.fstatSync = (...args) => {
        const stat = realFstat(...args)
        if (!hasStalled) {
          hasStalled = true
          appendFileSync(log, `I1130 00:00:01.000000    1 conversation_manager.go:2194] Cancelling in-progress response for conversation ${id}\n`)
        }
        return stat
      }
      syncBuiltinESMExports()
      let look
      try { look = watch() } finally {
        fs.fstatSync = realFstat
        syncBuiltinESMExports()
      }
      assert.ok(hasStalled, 'the line was written after the look took the size')
      assert.equal(look, true, `${isLong ? 'long' : '30 s'} hold: the look read the Esc line written after it took the size`)
    }
  } finally {
    fs.fstatSync = realFstat
    syncBuiltinESMExports()
    rmSync(home, { recursive: true, force: true })
  }
})

test("agy's log watch cannot tell after sixteen reads of new lines in one look, and the hold ends", async () => {
  const meta = await importTs('../scripts/antigravity-meta.ts')
  const home = mkdtempSync(join(tmpdir(), 'agy-log-flood-'))
  const log = join(home, '.gemini', 'antigravity-cli', 'cli.log')
  try {
    mkdirSync(dirname(log), { recursive: true })
    writeFileSync(log, 'I1130 00:00:00.000000    1 main.go:1] synthetic start\n')
    const watch = meta.antigravityLogWatch(undefined, home, 'synthetic-log-flood', true)
    assert.equal(watch(), false)
    // More new lines than sixteen reads of 1 MiB hold: the look cannot tell whether an Esc line lies past them.
    appendFileSync(log, Buffer.alloc(17 * 1_048_576, 'I1130 00:00:00.000000    1 main.go:1] synthetic line\n'))
    assert.equal(watch(), null)
    // A look that cannot tell ends the hold, whatever the mark says.
    assert.equal(delivery.turnLook('10:1|50:2', true, () => '10:1|50:2', () => null), true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("agy's log watch cannot tell while the line it read last is unfinished and could still take the turn, and reads on quiet past one that could not", async () => {
  const meta = await importTs('../scripts/antigravity-meta.ts')
  const home = mkdtempSync(join(tmpdir(), 'agy-log-half-'))
  const log = join(home, '.gemini', 'antigravity-cli', 'cli.log')
  const id = 'synthetic-log-half'
  const prefix = 'I1130 00:00:01.000000    1 conversation_manager.go:2194] '
  try {
    mkdirSync(dirname(log), { recursive: true })
    for (const isLong of [true, false]) {
      // [what agy has written of a line so far, what a look then answers for this hold]
      const cases = [
        [`${prefix}Cancelling in-progress resp`, null],
        [`${prefix}Cancelling in-progress response for conversation ${id}`, null],
        [`${prefix}Forwarding mid-turn user message immediately to conv`, null],
        ['I1130 00:00:0', null],
        [`${prefix}HandleUserInput called with te`, isLong ? null : false],
        [`${prefix}synthetic str`, false],
        [`${prefix}Cancelling in-progress response for conversation other-conversation`, false],
      ]
      for (const [part, answer] of cases) {
        writeFileSync(log, 'I1130 00:00:00.000000    1 main.go:1] synthetic start\n')
        const watch = meta.antigravityLogWatch(undefined, home, id, isLong)
        assert.equal(watch(), false)
        appendFileSync(log, part)
        assert.equal(watch(), answer, `${isLong ? 'long' : '30 s'} hold, ${part}`)
      }
      // The Esc line, once finished, takes the turn.
      writeFileSync(log, 'I1130 00:00:00.000000    1 main.go:1] synthetic start\n')
      const watch = meta.antigravityLogWatch(undefined, home, id, isLong)
      assert.equal(watch(), false)
      appendFileSync(log, `${prefix}synthetic str`)
      assert.equal(watch(), false)
      appendFileSync(log, `ing\n${prefix}Cancelling in-progress response for conversation ${id}\n`)
      assert.equal(watch(), true)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("agy's log watch reads quiet an unfinished cancel line that names a longer id beginning with its own conversation's, which can never take its turn", async () => {
  const meta = await importTs('../scripts/antigravity-meta.ts')
  const home = mkdtempSync(join(tmpdir(), 'agy-log-alike-'))
  const log = join(home, '.gemini', 'antigravity-cli', 'cli.log')
  const id = 'synthetic-log-alike'
  const prefix = 'I1130 00:00:01.000000    1 conversation_manager.go:2194] '
  try {
    mkdirSync(dirname(log), { recursive: true })
    for (const isLong of [true, false]) {
      // [what agy has written of a line so far, what a look then answers for this hold]
      const cases = [
        [`${prefix}Cancelling in-progress response for conversation ${id}-later`, false],
        [`${prefix}Cancelling in-progress response for conversation ${id}2`, false],
        [`${prefix}Cancelling conversation ${id}-later (`, false],
        [`${prefix}Forwarding mid-turn user message immediately to conversation ${id}-later (items=1`, false],
        [`${prefix}Cancelling in-progress response for conversation ${id}`, null],
        [`${prefix}Cancelling in-progress response for conversation ${id}\r`, null],
        [`${prefix}Cancelling conversation ${id} (reason`, null],
        [`${prefix}Got signal terminated, shutting down`, isLong ? null : false],
        [`${prefix}Got signal termin`, isLong ? null : false],
        [`${prefix}Got signal terminated, shutting down twice`, false],
        [`${prefix}CLI program exited, shutting down now`, false],
      ]
      for (const [part, answer] of cases) {
        writeFileSync(log, 'I1130 00:00:00.000000    1 main.go:1] synthetic start\n')
        const watch = meta.antigravityLogWatch(undefined, home, id, isLong)
        assert.equal(watch(), false)
        appendFileSync(log, part)
        assert.equal(watch(), answer, `${isLong ? 'long' : '30 s'} hold, ${JSON.stringify(part)}`)
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("agy long hold's log watch reads a whole line of typed text longer than 64 KiB that agy wrote after the look took the log's size, and cannot tell while such a line is unfinished", async () => {
  const meta = await importTs('../scripts/antigravity-meta.ts')
  const fs = createRequire(import.meta.url)('node:fs')
  const home = mkdtempSync(join(tmpdir(), 'agy-log-long-'))
  const log = join(home, '.gemini', 'antigravity-cli', 'cli.log')
  const id = 'synthetic-log-long'
  const typed = `I1130 00:00:01.000000    1 server.go:88] HandleUserInput called with text: "${'x'.repeat(70_000)}"`
  const realFstat = fs.fstatSync
  try {
    mkdirSync(dirname(log), { recursive: true })
    writeFileSync(log, 'I1130 00:00:00.000000    1 main.go:1] synthetic start\n')
    const watch = meta.antigravityLogWatch(undefined, home, id, true)
    assert.equal(watch(), false)
    // The look takes the log's size, then agy writes the whole line at once.
    let hasWritten = false
    fs.fstatSync = (...args) => {
      const stat = realFstat(...args)
      if (!hasWritten) {
        hasWritten = true
        appendFileSync(log, `${typed}\n`)
      }
      return stat
    }
    syncBuiltinESMExports()
    let look
    try { look = watch() } finally {
      fs.fstatSync = realFstat
      syncBuiltinESMExports()
    }
    assert.ok(hasWritten)
    assert.equal(look, true, 'the typed line was read whole')
    // The same line still being written, longer than any other line agy writes, cannot be told yet.
    writeFileSync(log, 'I1130 00:00:00.000000    1 main.go:1] synthetic start\n')
    const later = meta.antigravityLogWatch(undefined, home, id, true)
    assert.equal(later(), false)
    appendFileSync(log, typed.slice(0, 10_000))
    assert.equal(later(), null)
  } finally {
    fs.fstatSync = realFstat
    syncBuiltinESMExports()
    rmSync(home, { recursive: true, force: true })
  }
})

test("agy StopHold watches on after agy folds the conversation's write-ahead log into its database, and hands over a later answer", () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const srv = await f.startStandInServer(null)
  const pending = f.spawnAsync('StopHold', {}, { deadlineMs: 9000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  // agy folds the log into the database with no key pressed: the database is written, the write-ahead log goes.
  const conversations = join(f.home, '.gemini', 'antigravity-cli', 'conversations')
  writeFileSync(join(conversations, `${session}.db`), 'synthetic database after the fold\n')
  rmSync(join(conversations, `${session}.db-wal`), { force: true })
  await new Promise(done => setTimeout(done, 1000))
  srv.queueReply('msg-after-fold', 'Blue after the fold')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.match(JSON.parse(res.stdout.trim()).reason, /Blue after the fold/)
}))

test("agy long hold takes its first mark only once two reads agree, so a fold between the first mark's two reads does not stop the hold from starting", () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  // agy folds the log into the database as the hook reads the first mark: the database is read before the fold, the log after it.
  const trigger = join(f.home, 'fs-race.trigger')
  writeFileSync(trigger, '')
  const srv = await f.startStandInServer(null)
  const pending = f.spawnAsync('StopHold', {}, { deadlineMs: 9000, env: fsRace(f, 'fold-first-mark') })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  assert.ok(!existsSync(trigger), 'agy folded the log as the hook read the first mark')
  assert.ok(!existsSync(join(dirname(f.database), `${session}.db-wal`)))
  srv.queueReply('msg-first-fold', 'Blue after the first fold')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.match(JSON.parse(res.stdout.trim()).reason, /Blue after the first fold/)
}))

test("agy StopHold does not start when the conversation's database cannot be read, even with its write-ahead log there", () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  rmSync(f.database)
  const srv = await f.startStandInServer(null)
  const t0 = Date.now()
  const res = await f.spawnAsync('StopHold', {}, { deadlineMs: 6000 })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.ok(Date.now() - t0 < 3000, 'no hold with no database to watch')
  assert.ok(srv.pingHolds.every(one => one === undefined), 'the card never read now')
}))

test("agy StopHold watches agy's log alone once it started: the conversation's database written, or gone, with no line in agy's log does not end it, and a later answer is handed over", () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const srv = await f.startStandInServer(null)
  const pending = f.spawnAsync('StopHold', {}, { deadlineMs: 9000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  // A database write of the size agy makes after Esc, then the database gone: agy logged nothing, so the turn was not taken.
  f.stopTurn()
  await new Promise(done => setTimeout(done, 500))
  rmSync(f.database)
  await new Promise(done => setTimeout(done, 1000))
  srv.queueReply('msg-database-quiet-log', 'Blue with a quiet log')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.match(JSON.parse(res.stdout.trim()).reason, /Blue with a quiet log/)
}))

test("agy hold watches on over an unfinished line that can no longer take its turn, a cancel naming a longer id that begins with its conversation's or a shutdown line with more after it, and hands over a later answer, for both holds", async () => {
  const prefix = 'I1130 00:00:01.000000    1 conversation_manager.go:2194] '
  const cases = [
    ['StopHold', `${prefix}Cancelling in-progress response for conversation ${session}-later`],
    ['StopHold', `${prefix}CLI program exited, shutting down now`],
    ['StopWait', `${prefix}Cancelling in-progress response for conversation ${session}-later`],
    ['StopWait', `${prefix}CLI program exited, shutting down now`],
  ]
  await Promise.all(cases.map(([event, part]) =>
    fixture('antigravity-cli', async f => {
      f.say('Blue or green?')
      f.writeWaitingBlock()
      const srv = await f.startStandInServer(event === 'StopHold' ? null : 100)
      const pending = f.spawnAsync(event, {}, { deadlineMs: 9000 })
      await waitFor(() => srv.pingHolds.some(one => one !== undefined))
      // agy is part way through a line that, whatever it writes next, cannot take this turn; the hold's looks read on past it.
      appendFileSync(f.agyLog, part)
      await new Promise(done => setTimeout(done, 1000))
      srv.queueReply('msg-look-alike', 'Blue past a look-alike line')
      const res = await pending
      const name = `${event}, ${part.slice(prefix.length)}`
      assert.equal(res.status, 0, res.stderr)
      assert.match(JSON.parse(res.stdout.trim() || '{}').reason ?? '', /Blue past a look-alike line/, `${name}: the hold ended early`)
      assert.notEqual(srv.storeState().messages.find(one => one.id === 'msg-look-alike').status, 'queued', `${name}: the answer was handed over`)
    })))
})

test("agy StopHold gives back an answer its later claim took when agy logged Esc while the hook stalled after taking the log's size", () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const trigger = join(f.home, 'fs-race.trigger')
  let srv
  let isArmed = false
  srv = await f.startStandInServer(null, {
    // The person presses Esc as the hold claims the answer, and agy logs it just after the hook's next look took the log's size.
    onAction: action => {
      if (action === 'mailbox-turn' && !isArmed && srv.storeState().messages.some(one => one.status === 'queued')) { isArmed = true; writeFileSync(trigger, `${escLine}\n`) }
      return null
    },
  })
  const pending = f.spawnAsync('StopHold', {}, { deadlineMs: 9000, env: fsRace(f, 'log-after-size') })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  srv.queueReply('msg-esc-stall', 'Blue as agy logged Esc')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.ok(isArmed)
  assert.ok(!existsSync(trigger), 'agy logged Esc after the look took the size')
  assert.match(readFileSync(f.agyLog, 'utf8'), /Cancelling in-progress response/)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.ok(srv.mailboxTurnCalls.some(one => one.hasMessage), 'the hold claimed the answer')
  assert.equal(srv.storeState().messages.find(one => one.id === 'msg-esc-stall').status, 'queued')
}))

test("agy hold gives back an answer its later claim took when agy had written only part of its Esc line at the look's last read, for both holds", async () => {
  await Promise.all(['StopHold', 'StopWait'].map(event =>
    fixture('antigravity-cli', async f => {
      f.say('Blue or green?')
      f.writeWaitingBlock()
      const trigger = join(f.home, 'fs-race.trigger')
      let srv
      let isArmed = false
      srv = await f.startStandInServer(event === 'StopHold' ? null : 100, {
        // The person presses Esc as the hold claims the answer; agy has written part of its line when the hook's look reads it.
        onAction: action => {
          if (action === 'mailbox-turn' && !isArmed && srv.storeState().messages.some(one => one.status === 'queued')) { isArmed = true; writeFileSync(trigger, escLine.slice(0, -session.length - 12)) }
          return null
        },
      })
      const pending = f.spawnAsync(event, {}, { deadlineMs: 9000, env: fsRace(f, 'log-after-size') })
      await waitFor(() => srv.pingHolds.some(one => one !== undefined))
      srv.queueReply('msg-half-esc', 'Blue as agy began its Esc line')
      const res = await pending
      assert.equal(res.status, 0, res.stderr)
      assert.ok(isArmed)
      assert.ok(!existsSync(trigger), `${event}: agy began its Esc line after the look took the size`)
      assert.doesNotMatch(readFileSync(f.agyLog, 'utf8'), /Cancelling in-progress response for conversation/)
      assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {}, `${event}: the answer went to the cancelled turn`)
      assert.ok(srv.mailboxTurnCalls.some(one => one.hasMessage), `${event}: the hold claimed the answer`)
      assert.equal(srv.storeState().messages.find(one => one.id === 'msg-half-esc').status, 'queued')
    })))
})

test('agy StopHold does not start while text the person sent as the model wrote is still queued in agy, so their text runs first', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  // The person sent text with Enter while the model still wrote; agy has not passed it on yet.
  f.logLine(`Forwarding user message to conversation ${session} (items=1, media=0)`)
  f.logLine('HandleUserInput called with text: "synthetic queued text"')
  const srv = await f.startStandInServer(null)
  const t0 = Date.now()
  const res = await f.spawnAsync('StopHold', {}, { deadlineMs: 9000 })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.ok(Date.now() - t0 < 3000, 'no hold over the queued text')
  assert.ok(srv.pingHolds.every(one => one === undefined), 'the card never read now')
}))

test('agy StopHold starts once agy passed on everything the person sent', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  f.logLine('HandleUserInput called with text: "synthetic prompt"')
  f.logLine(`Forwarding user message to conversation ${session} (items=1, media=0)`)
  f.logLine('HandleUserInput called with text: "synthetic text sent as the model wrote"')
  f.logLine('Auto-flush: sending 1 queued input(s) (combinedLength=29, media=0, oneShotModel="")')
  const srv = await f.startStandInServer(null)
  const pending = f.spawnAsync('StopHold', {}, { deadlineMs: 9000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  srv.queueReply('msg-all-passed', 'Blue once all passed')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.match(JSON.parse(res.stdout.trim()).reason, /Blue once all passed/)
}))

test('agy hold does not start when no database of the conversation is found, so it cannot miss a stopped turn', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  f.dropConversation()
  const srv = await f.startStandInServer(100)
  const res = await f.spawnAsync('StopWait', {}, { deadlineMs: 4000 })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  // It looked at the mailbox once, found nothing, and made no look at the board: the card keeps `nextTurn`.
  assert.equal(srv.mailboxTurnCalls.length, 1)
  assert.ok(srv.mailboxTurnCalls.every(one => !one.hasMessage))
  assert.equal(srv.pingCount, 0)
}))

// The hook's first look runs before the database is checked, so with agy's log there the log alone decides, as on main.
test('agy hook hands over an answer queued before the turn ended when no database of the conversation is found and agy logged nothing of the turn', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  f.dropConversation()
  const srv = await f.startStandInServer(100)
  srv.queueReply('msg-no-database', 'Blue with no database')
  const res = await f.spawnAsync('StopWait', {}, { deadlineMs: 4000 })
  assert.equal(res.status, 0, res.stderr)
  const out = JSON.parse(res.stdout.trim())
  assert.equal(out.decision, 'continue')
  assert.match(out.reason, /Blue with no database/)
  assert.equal(srv.pingCount, 0)
}))

test("agy hold does not start when agy's log is not found, so it cannot miss a cancel or sent text", () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  rmSync(f.agyLog, { force: true })
  const srv = await f.startStandInServer(100)
  const res = await f.spawnAsync('StopWait', {}, { deadlineMs: 4000 })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.equal(srv.mailboxTurnCalls.length, 1)
  assert.ok(srv.mailboxTurnCalls.every(one => !one.hasMessage))
  assert.equal(srv.pingCount, 0)
}))

test("agy hold ends and claims nothing once agy's log can no longer be read as a file", () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const srv = await f.startStandInServer(100)
  const pending = f.spawnAsync('StopWait', {}, { deadlineMs: 9000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  // The log is replaced by a folder: the hold can no longer tell whether the turn was taken.
  rmSync(f.agyLog, { force: true })
  mkdirSync(f.agyLog)
  const lostAt = Date.now()
  await new Promise(done => setTimeout(done, 100))
  srv.queueReply('msg-after-lost-log', 'Blue after the log went')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.ok(Date.now() - lostAt < 3000, 'the hold ended soon after the log went')
  assert.equal(srv.storeState().messages.find(one => one.id === 'msg-after-lost-log').status, 'queued')
  assert.ok(srv.mailboxTurnCalls.every(one => !one.hasMessage))
}))

test("agy hold ends and claims nothing, without waiting on it, once agy's log is replaced by a named pipe", { skip: process.platform === 'win32' && 'a named pipe is made with mkfifo, which Windows does not have', timeout: 30_000 }, () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const srv = await f.startStandInServer(100)
  const pending = f.spawnAsync('StopWait', {}, { deadlineMs: 9000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  // A pipe with no writer: opening it for reading without O_NONBLOCK would wait for ever.
  rmSync(f.agyLog, { force: true })
  assert.equal(spawnSync('mkfifo', [f.agyLog]).status, 0)
  const lostAt = Date.now()
  await new Promise(done => setTimeout(done, 100))
  srv.queueReply('msg-after-pipe', 'Blue after the pipe')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.ok(Date.now() - lostAt < 3000, 'the hold ended soon after the log was replaced')
  assert.equal(srv.storeState().messages.find(one => one.id === 'msg-after-pipe').status, 'queued')
  assert.equal(srv.pingEnds.filter(one => one === '1').length, 1)
}))

test("agy hold sees a cancel even when agy logs more than 1 MiB after it before the hold's next look", () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const srv = await f.startStandInServer(100)
  const pending = f.spawnAsync('StopWait', {}, { deadlineMs: 9000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  // The cancel, then more than 1 MiB of other work, all between two looks.
  f.cancelInLog()
  for (let i = 0; i < 12; i++) f.logLine(`synthetic busy line ${i} ${'x'.repeat(100_000)}`)
  await new Promise(done => setTimeout(done, 100))
  srv.queueReply('msg-after-cancel-then-busy', 'Blue after a cancel and a busy log')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.equal(srv.storeState().messages.find(one => one.id === 'msg-after-cancel-then-busy').status, 'queued')
}))

test('agy hold gives an answer back again when its first give-back fails', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  let srv
  let isStopped = false
  let releases = 0
  srv = await f.startStandInServer(100, {
    onAction: action => {
      if (action === 'mailbox-turn' && !isStopped && srv.storeState().messages.some(one => one.status === 'queued')) { isStopped = true; f.cancelInLog() }
      // The board's answer to the first give-back is lost.
      if (action === 'mailbox-release' && ++releases === 1) return { status: 500, body: { error: 'SYNTHETIC_LOST' } }
      return null
    },
  })
  const pending = f.spawnAsync('StopWait', {}, { deadlineMs: 9000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  srv.queueReply('msg-release-again', 'Blue given back twice')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.ok(isStopped)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.ok(srv.mailboxTurnCalls.some(one => one.hasMessage), 'the hold claimed the answer')
  assert.ok(releases >= 2, `give-backs: ${releases}`)
  assert.equal(srv.storeState().messages.find(one => one.id === 'msg-release-again').status, 'queued')
}))

test("agy hold gives back an answer queued before the turn ended when agy's log says the turn was taken as the hook claimed it", () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  let srv
  let isStopped = false
  srv = await f.startStandInServer(100, {
    onAction: action => {
      if (action === 'mailbox-turn' && !isStopped && srv.storeState().messages.some(one => one.status === 'queued')) { isStopped = true; f.cancelInLog() }
      return null
    },
  })
  // The answer is queued before the hook starts, so its first look claims it.
  srv.queueReply('msg-before-hook', 'Blue before the hook')
  const res = await f.spawnAsync('StopWait', {}, { deadlineMs: 9000 })
  assert.equal(res.status, 0, res.stderr)
  assert.ok(isStopped)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.ok(srv.mailboxTurnCalls[0]?.hasMessage, 'the first look claimed the answer')
  assert.equal(srv.storeState().messages.find(one => one.id === 'msg-before-hook').status, 'queued')
  assert.equal(srv.pingCount, 0)
}))

test("agy hold does not start when agy's log says the person sent their own text into the turn (alt+m) during the hook's first look, so a later answer waits for the next turn", () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  let isSent = false
  const srv = await f.startStandInServer(100, {
    // alt+m while the hook's first look at the mailbox waits for the board: agy's database does not change.
    onAction: action => {
      if (action === 'mailbox-turn' && !isSent) { isSent = true; f.sendNowInLog() }
      return null
    },
  })
  const pending = f.spawnAsync('StopWait', {}, { deadlineMs: 6000 })
  await waitFor(() => isSent)
  await new Promise(done => setTimeout(done, 300))
  srv.queueReply('msg-after-early-send', 'Blue after an early alt+m')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.equal(srv.storeState().messages.find(one => one.id === 'msg-after-early-send').status, 'queued')
  assert.ok(srv.mailboxTurnCalls.every(one => !one.hasMessage))
  assert.ok(srv.pingHolds.every(one => one === undefined), 'the hold never told the board it was looking')
}))

test('agy hold keeps giving an answer back until the board takes it, while the hook still has time to end', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  let srv
  let isStopped = false
  let releases = 0
  srv = await f.startStandInServer(100, {
    onAction: (action, count) => {
      if (action === 'mailbox-turn' && !isStopped && srv.storeState().messages.some(one => one.status === 'queued')) { isStopped = true; f.cancelInLog() }
      // The board refuses the first five give-backs.
      if (action === 'mailbox-release') {
        releases = count
        if (count <= 5) return { status: 500, body: { error: 'SYNTHETIC_BUSY' } }
      }
      return null
    },
  })
  const pending = f.spawnAsync('StopWait', {}, { deadlineMs: 9000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  srv.queueReply('msg-release-sixth', 'Blue given back on the sixth try')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.ok(isStopped)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.equal(releases, 6)
  assert.equal(srv.storeState().messages.find(one => one.id === 'msg-release-sixth').status, 'queued')
}))

test('agy hold gives an answer back again when the board took its first give-back but answered it with an error', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  let srv
  let isStopped = false
  let releases = 0
  srv = await f.startStandInServer(100, {
    onAction: action => {
      if (action === 'mailbox-turn' && !isStopped && srv.storeState().messages.some(one => one.status === 'queued')) { isStopped = true; f.cancelInLog() }
      return null
    },
    // The board gives the answer back, then answers the hold with an error.
    onApplied: (action, count) => {
      if (action !== 'mailbox-release') return null
      releases = count
      return count === 1 ? { status: 500, body: { error: 'SYNTHETIC_REPLY_LOST' } } : null
    },
  })
  const pending = f.spawnAsync('StopWait', {}, { deadlineMs: 9000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  srv.queueReply('msg-release-reply-lost', 'Blue given back, reply lost')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.ok(isStopped)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.equal(releases, 2)
  assert.equal(srv.storeState().messages.find(one => one.id === 'msg-release-reply-lost').status, 'queued')
}))

// The board gives the answer back, then the connection to the hold is cut before its answer (#2045).
test('agy hold gives an answer back again when the board took its first give-back but the connection was cut before its answer', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  let srv
  let isStopped = false
  let releases = 0
  srv = await f.startStandInServer(100, {
    onAction: action => {
      if (action === 'mailbox-turn' && !isStopped && srv.storeState().messages.some(one => one.status === 'queued')) { isStopped = true; f.cancelInLog() }
      return null
    },
    onApplied: (action, count) => {
      if (action !== 'mailbox-release') return null
      releases = count
      return count === 1 ? 'cut' : null
    },
  })
  const pending = f.spawnAsync('StopWait', {}, { deadlineMs: 9000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  srv.queueReply('msg-release-cut', 'Blue given back, reply lost')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.ok(isStopped)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.equal(releases, 2)
  const kept = srv.storeState().messages.filter(one => one.id === 'msg-release-cut')
  assert.equal(kept.length, 1)
  assert.equal(kept[0].status, 'queued')
  assert.notEqual(kept[0].error, 'HOLDER_LOST')
}))

// The board gives the answer back and never answers; the hook's own timer ends that request, at most 1.5 s later (#2045).
// The board answers the give-back after 200 ms, longer than a turn-start hook's 150 ms wait for the board (#2045).
test('agy hold waits for a board that answers its give-back after 200 ms, so it gives the answer back once', () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  let srv
  let isStopped = false
  let releases = 0
  srv = await f.startStandInServer(100, {
    onAction: action => {
      if (action === 'mailbox-turn' && !isStopped && srv.storeState().messages.some(one => one.status === 'queued')) { isStopped = true; f.cancelInLog() }
      return null
    },
    onApplied: (action, count) => {
      if (action !== 'mailbox-release') return null
      releases = count
      return count === 1 ? { after: 200 } : null
    },
  })
  const pending = f.spawnAsync('StopWait', {}, { deadlineMs: 9000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  srv.queueReply('msg-release-slow', 'Blue given back to a slow board')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.ok(isStopped)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.equal(releases, 1)
  assert.equal(srv.storeState().messages.find(one => one.id === 'msg-release-slow').status, 'queued')
}))

test("agy hold gives an answer back again when the board took its first give-back but never answered before the hook's request timed out", () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  let srv
  let isStopped = false
  let releases = 0
  srv = await f.startStandInServer(100, {
    onAction: action => {
      if (action === 'mailbox-turn' && !isStopped && srv.storeState().messages.some(one => one.status === 'queued')) { isStopped = true; f.cancelInLog() }
      return null
    },
    onApplied: (action, count) => {
      if (action !== 'mailbox-release') return null
      releases = count
      return count === 1 ? 'silent' : null
    },
  })
  const pending = f.spawnAsync('StopWait', {}, { deadlineMs: 12000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  srv.queueReply('msg-release-silent', 'Blue given back, reply lost')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.ok(isStopped)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.equal(releases, 2)
  const kept = srv.storeState().messages.filter(one => one.id === 'msg-release-silent')
  assert.equal(kept.length, 1)
  assert.equal(kept[0].status, 'queued')
  assert.notEqual(kept[0].error, 'HOLDER_LOST')
}))

// What becomes of an answer the hold claimed as the person took the turn, when the hook ends with its give-back unanswered
// (#2084). The hold claims it, agy's log says the turn was cancelled, and every give-back meets `release`; the claim's time is
// kept, so a test can read the store when the claim's 30 s lease has passed.
const giveBackWorld = (release, check) => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  let srv
  let isStopped = false
  let claimed = null
  let claimRef = null
  const tries = []
  srv = await f.startStandInServer(100, {
    // Only the give-backs of the hold's claim, by its ref, are tries, counted from 1. A late take that claimed nothing hands its
    // own ref back (#990), which gives back nothing and is applied as it comes, even when the board reads it after the claim.
    onAction: (action, _count, body) => {
      if (action !== 'mailbox-release' || claimRef === null || body.ref !== claimRef) return null
      tries.push(tries.length + 1)
      return release.before?.(tries.length) ?? null
    },
    // The person takes the turn as the hold claims the answer, not as a look reaches the board: on a loaded runner a look can
    // reach this board after its 150 ms, and the board then claims nothing (mailboxAction's `before`), so the hold looks again.
    onApplied: (action, _count, body) => {
      if (action === 'mailbox-turn' && claimed === null) {
        claimed = srv.storeState().messages.find(one => one.id === 'msg-given-back' && one.status === 'uncertain' && one.ref === body.ref)?.claimed ?? null
        if (claimed !== null) { isStopped = true; claimRef = body.ref; f.cancelInLog() }
      }
      return action === 'mailbox-release' && claimRef !== null && body.ref === claimRef ? release.after?.(tries.length) ?? null : null
    },
  })
  const pending = f.spawnAsync('StopWait', {}, { deadlineMs: 6000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  srv.queueReply('msg-given-back', 'Blue as the turn was taken')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.ok(isStopped)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.ok(claimed > 0, 'the hold claimed the answer')
  assert.ok(tries.length >= 1, 'the hook gave the answer back')
  await check({ srv, tries, claimed, answer: () => srv.storeState().messages.find(one => one.id === 'msg-given-back') })
})
// The answer's record once the claim's lease has passed and the next save prunes the store, and what a hook's next take
// then gets.
const afterLease = (state, claimed) => {
  const at = claimed + tsMod.MAILBOX_LEASE_MS + 1000
  const pruned = tsMod.pruneMessages(state, at)
  const taken = tsMod.mailboxAction(pruned, 'mailbox-turn', { agent: 'antigravity', session, surface: 'agy TUI', ref: 'ba9876543210' }, at)
  return { one: pruned.messages.find(one => one.id === 'msg-given-back'), taken: taken.result.message }
}

// Each runs until the hook's deadline, so they run side by side, each with its own home and stand-in board.
describe('agy give-back when the hook ends with it unanswered (#2084)', { concurrency: true }, () => {
  // The board reads every try but applies none before the hook gives up on it.
  test("agy give-back that reaches a running board as the hook ends, within the claim's lease, leaves the answer queued", () => giveBackWorld({ before: () => 'held' }, ({ srv, tries, claimed, answer }) => {
    assert.equal(srv.held.length, tries.length)
    assert.equal(answer().status, 'uncertain')
    // The board applies the last try after the hook ended, while the lease still runs.
    assert.ok(Date.now() - claimed < tsMod.MAILBOX_LEASE_MS)
    srv.applyHeld(srv.held.at(-1), Date.now())
    assert.equal(answer().status, 'queued')
    assert.equal(answer().error, '')
    const later = afterLease(srv.storeState(), claimed)
    assert.equal(later.one.status, 'queued')
    assert.equal(later.taken?.id, 'msg-given-back')
  }))

  test("agy give-back that reaches a running board only after the claim's lease leaves the answer Unsure (HOLDER_LOST), never delivered", () => giveBackWorld({ before: () => 'held' }, ({ srv, claimed, answer }) => {
    srv.applyHeld(srv.held.at(-1), claimed + tsMod.MAILBOX_LEASE_MS)
    assert.equal(answer().status, 'uncertain', 'a give-back past the lease changes nothing')
    assert.ok(answer().ref !== undefined)
    const later = afterLease(srv.storeState(), claimed)
    assert.equal(later.one.status, 'uncertain')
    assert.equal(later.one.error, 'HOLDER_LOST')
    assert.equal(later.taken, null)
  }))

  for (const [how, release] of [['the connection is cut before the board reads it', 'cut'], ["the hook's request times out before the board applies it", 'held']]) {
    test(`agy give-back that never reaches a running board (${how}) leaves the answer Unsure (HOLDER_LOST) after the claim's lease, never delivered`, () => giveBackWorld({ before: () => release }, ({ srv, tries, claimed, answer }) => {
      assert.ok(tries.length >= 2, `tries: ${tries.length}`)
      // Nothing reached the store: a board runs, so the hook writes none itself.
      assert.equal(answer().status, 'uncertain')
      assert.equal(answer().error, '')
      const later = afterLease(srv.storeState(), claimed)
      assert.equal(later.one.status, 'uncertain')
      assert.equal(later.one.error, 'HOLDER_LOST')
      assert.equal(later.taken, null)
    }))
  }

  // The board applies the first try, but its answer is cut; it reads the later tries and applies none.
  test('agy give-back whose first try the board applied and whose later tries went unanswered leaves the answer queued', () => giveBackWorld({
    before: count => count === 1 ? null : 'held',
    after: count => count === 1 ? 'cut' : null,
  }, ({ srv, tries, claimed, answer }) => {
    assert.ok(tries.length >= 2, `tries: ${tries.length}`)
    assert.equal(answer().status, 'queued')
    // A later try the board applies after all changes nothing.
    for (const one of srv.held) srv.applyHeld(one, Date.now())
    assert.equal(answer().status, 'queued')
    const later = afterLease(srv.storeState(), claimed)
    assert.equal(later.one.status, 'queued')
    assert.equal(later.one.error, '')
    assert.equal(later.taken?.id, 'msg-given-back')
  }))

  test('agy give-back with no board running writes the store itself within the claim\'s lease and leaves the answer queued', () => fixture('antigravity-cli', async f => {
    f.say('Blue or green?')
    f.writeWaitingBlock()
    let srv
    let isStopped = false
    let claimRef = null
    let releases = 0
    srv = await f.startStandInServer(100, {
      // Only a give-back of the hold's claim, by its ref: a late take that claimed nothing hands its own ref back (#990), and on
      // a loaded runner the board may read that after the claim.
      onAction: (action, count, body) => {
        if (action === 'mailbox-release' && claimRef !== null && body.ref === claimRef) releases += 1
        return null
      },
      // The board stops right after it handed the hold the answer, as the person cancels the turn.
      onApplied: (action, count, body) => {
        if (action === 'mailbox-turn' && !isStopped && srv.storeState().messages.some(one => one.status === 'uncertain' && one.ref === body.ref)) {
          isStopped = true
          claimRef = body.ref
          f.cancelInLog()
          srv.stop()
        }
        return null
      },
    })
    const pending = f.spawnAsync('StopWait', {}, { deadlineMs: 6000 })
    await waitFor(() => srv.pingHolds.some(one => one !== undefined))
    srv.queueReply('msg-given-back', 'Blue as the turn was taken')
    const res = await pending
    assert.equal(res.status, 0, res.stderr)
    assert.ok(isStopped)
    assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
    assert.equal(releases, 0, 'no give-back reached the stopped board')
    const one = f.one('msg-given-back')
    assert.equal(one.status, 'queued')
    assert.equal(one.error, '')
    assert.equal(one.ref, undefined)
  }))
})

test("agy hold gives back an answer queued before the turn ended when agy logs more than one look reads as the hook claims it", () => fixture('antigravity-cli', async f => {
  // The fixture's hook waits for the board's answer until a gate file appears (AGENT_BOARD_TEST_TAKE_GATE), which no test here writes, and
  // sends a `before` the board reads as not passed, so a loaded runner cannot make the board answer with no claim or the hook stop
  // waiting first (#2551).
  f.say('Blue or green?')
  f.writeWaitingBlock()
  let isBusy = false
  const srv = await f.startStandInServer(100, {
    // agy's log grows by more than 16 MiB while the hook's first look waits for the board's answer: more than one look reads. It
    // grows once the board took the look, and by setting its size, not by writing 17 MiB, so the board still answers at once: a
    // write of that size took up to 359 ms on a loaded machine, and the look then timed out (#2183).
    onApplied: action => {
      if (action === 'mailbox-turn' && !isBusy) {
        isBusy = true
        truncateSync(f.agyLog, statSync(f.agyLog).size + 17 * 1_048_576)
      }
      return null
    },
  })
  srv.queueReply('msg-before-busy-log', 'Blue before a busy log')
  const res = await f.spawnAsync('StopWait', {}, { deadlineMs: 9000 })
  const status = () => srv.storeState().messages.find(one => one.id === 'msg-before-busy-log').status
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  // The look read the claim, so the give-back is the hold's.
  assert.doesNotMatch(res.stderr, /mailbox deferred/, 'the first look stopped waiting for the board')
  assert.ok(isBusy)
  assert.ok(srv.mailboxTurnCalls[0]?.hasMessage, 'the first look claimed the answer')
  assert.equal(status(), 'queued')
  assert.equal(srv.pingCount, 0)
}))

test("agy hold gives back an answer queued before the turn ended when agy's log can no longer be read as the hook claims it", () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  let isLost = false
  const srv = await f.startStandInServer(100, {
    // The log is replaced by a folder while the hook's first look waits for the board.
    onAction: action => {
      if (action === 'mailbox-turn' && !isLost) {
        isLost = true
        rmSync(f.agyLog, { force: true })
        mkdirSync(f.agyLog)
      }
      return null
    },
  })
  srv.queueReply('msg-before-lost-log', 'Blue before the log went')
  const res = await f.spawnAsync('StopWait', {}, { deadlineMs: 9000 })
  assert.equal(res.status, 0, res.stderr)
  assert.ok(isLost)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.ok(srv.mailboxTurnCalls[0]?.hasMessage, 'the first look claimed the answer')
  assert.equal(srv.storeState().messages.find(one => one.id === 'msg-before-lost-log').status, 'queued')
  assert.equal(srv.pingCount, 0)
}))

test("agy hold ends and claims nothing once agy's log is written anew and grows past where the hold had read", () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const srv = await f.startStandInServer(100)
  const pending = f.spawnAsync('StopWait', {}, { deadlineMs: 9000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  // agy starts again and writes its log from the start: the person's text is before where the hold had read up to.
  const agyLine = text => `I1130 00:00:00.000000    1 conversation_manager.go:2194] ${text}\n`
  writeFileSync(f.agyLog, agyLine(`Forwarding mid-turn user message immediately to conversation ${session} (items=1, media=0)`)
    + agyLine(`synthetic ${'z'.repeat(4000)}`))
  const rewrittenAt = Date.now()
  await new Promise(done => setTimeout(done, 100))
  srv.queueReply('msg-after-rewrite', 'Blue after the log was written anew')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.ok(Date.now() - rewrittenAt < 3000, 'the hold ended soon after the log was written anew')
  assert.equal(srv.storeState().messages.find(one => one.id === 'msg-after-rewrite').status, 'queued')
}))

test("agy hold that starts part way through a line of agy's log does not read the rest of that line as a line of its own", () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  // agy is part way through a line when the hook starts; the rest of it looks like a cancel of this conversation.
  appendFileSync(f.agyLog, 'I1130 00:00:00.000000    1 conversation_manager.go:2194] HandleUserInput called with text: "')
  const srv = await f.startStandInServer(100)
  const pending = f.spawnAsync('StopWait', {}, { deadlineMs: 9000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  f.cancelInLog()
  srv.queueReply('msg-after-cut-line', 'Blue after a cut line')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.match(JSON.parse(res.stdout.trim()).reason, /Blue after a cut line/)
}))

test('agy hold does not start while agy is part way through writing a cancel line as the hook starts, for both holds, so an answer queued before the turn ended or sent after waits for the next turn', async () => {
  for (const event of ['StopHold', 'StopWait']) {
    for (const isQueued of [true, false]) {
      await fixture('antigravity-cli', async f => {
        f.say('Blue or green?')
        f.writeWaitingBlock()
        // agy has written the start of its cancel line when the hook starts: the hook's look cannot tell yet, so it holds nothing (#2171).
        appendFileSync(f.agyLog, 'I1130 00:00:00.000000    1 conversation_manager.go:2194] Cancelling in-progress response for conversation ')
        const srv = await f.startStandInServer(event === 'StopHold' ? null : 100)
        if (isQueued) srv.queueReply('msg-split-cancel', 'Blue before the cancel line was whole')
        const t0 = Date.now()
        const res = await f.spawnAsync(event, {}, { deadlineMs: 9000 })
        const name = `${event}, answer ${isQueued ? 'queued before' : 'sent after'}`
        assert.equal(res.status, 0, res.stderr)
        assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {}, `${name}: nothing handed over`)
        assert.ok(Date.now() - t0 < 3000, `${name}: no hold over a cancel line agy was writing`)
        assert.ok(srv.pingHolds.every(one => one === undefined), `${name}: the card never read now`)
        if (isQueued) assert.ok(srv.mailboxTurnCalls[0]?.hasMessage, `${name}: the first look claimed the answer`)
        else {
          assert.ok(srv.mailboxTurnCalls.every(one => !one.hasMessage), `${name}: nothing claimed`)
          srv.queueReply('msg-split-cancel', 'Blue after the hook ended')
        }
        assert.equal(srv.storeState().messages.find(one => one.id === 'msg-split-cancel').status, 'queued', `${name}: the answer waits for the next turn`)
      })
    }
  }
})

test("agy hold gives back an answer queued before the turn ended when agy's log is there but cannot be read as the hook starts", () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  // A folder where agy's log should be: the log is there but cannot be read, unlike a log that is not there at all.
  rmSync(f.agyLog, { force: true })
  mkdirSync(f.agyLog)
  const srv = await f.startStandInServer(100)
  srv.queueReply('msg-before-unreadable-log', 'Blue before an unreadable log')
  const res = await f.spawnAsync('StopWait', {}, { deadlineMs: 9000 })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout.trim() || '{}'), {})
  assert.ok(srv.mailboxTurnCalls[0]?.hasMessage, 'the first look claimed the answer')
  assert.equal(srv.storeState().messages.find(one => one.id === 'msg-before-unreadable-log').status, 'queued')
  assert.equal(srv.pingCount, 0)
}))

test("agy hold reads only a whole line in agy's form that names exactly its own conversation", () => fixture('antigravity-cli', async f => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  const srv = await f.startStandInServer(100)
  const pending = f.spawnAsync('StopWait', {}, { deadlineMs: 9000 })
  await waitFor(() => srv.pingHolds.some(one => one !== undefined))
  // Another conversation whose id starts with this one's, the words inside another line, and the words without agy's prefix.
  f.cancelInLog(`${session}-later`)
  f.logLine(`Cancelling conversation ${session}0 (killBackgroundTasks=false)`)
  f.logLine(`HandleUserInput called with text: "Cancelling in-progress response for conversation ${session}"`)
  appendFileSync(f.agyLog, `Cancelling in-progress response for conversation ${session}\n`)
  appendFileSync(f.agyLog, `synthetic ${'y'.repeat(5000)} Cancelling in-progress response for conversation ${session}\n`)
  srv.queueReply('msg-kept-by-lines', 'Blue despite look-alike lines')
  const res = await pending
  assert.equal(res.status, 0, res.stderr)
  assert.match(JSON.parse(res.stdout.trim()).reason, /Blue despite look-alike lines/)
}))

// Esc, then a fast new turn: two holds of one session can be alive for a moment, and the old one's end word must not turn the
// new one's card back to the next turn (#2045). Each hook names its own hold in every look and in its end word.
test("agy hold's end word ends only its own hold, so a newer hold of the same session keeps the card reading now", async () => {
  await holdWorld(w => {
    w.enroll('synthetic-hold-a', 'agy TUI', T)
    const id = w.idOf('synthetic-hold-a')
    assert.equal(w.hub.holdLook(id, T, true, 'a1a1a1a1'), true)
    assert.equal(w.hub.holdLook(id, T + 100, true, 'b2b2b2b2'), true)
    assert.equal(w.hub.holdEnd(id, 'a1a1a1a1'), true)
    assert.deepEqual(w.hub.snapshot(T + 200).holds, [id])
    assert.deepEqual(w.hub.snapshot(T + 200).longHolds, [id])
    assert.equal(w.cardLine('synthetic-hold-a', T + 200), 'now')
    assert.equal(w.cardText('synthetic-hold-a', T + 200, tsMod.EN), tsMod.EN.agyHoldWaiting)
    // The newer hold's own end word ends it at once.
    assert.equal(w.hub.holdEnd(id, 'b2b2b2b2'), true)
    assert.equal(w.cardLine('synthetic-hold-a', T + 300), 'nextTurn')
  })
  await fixture('antigravity-cli', async f => {
    f.say('Blue or green?')
    f.writeWaitingBlock()
    const srv = await f.startStandInServer(null)
    const pending = f.spawnAsync('StopHold', {}, { deadlineMs: 9000 })
    await waitFor(() => srv.pingHolds.some(one => one !== undefined))
    srv.queueReply('msg-run', 'Blue for this hold')
    const res = await pending
    assert.equal(res.status, 0, res.stderr)
    const runs = srv.pingRuns.filter((_, i) => srv.pingHolds[i] !== undefined)
    assert.ok(runs.length >= 2, `looks and end word: ${runs.length}`)
    assert.equal(new Set(runs).size, 1, 'one run in every look and the end word')
    assert.match(runs[0], /^[0-9a-f]{8}$/)
  })
})

test('agy card goes back to nextTurn at once when the hold says it ended', () => holdWorld(w => {
  w.enroll('synthetic-hold-a', 'agy TUI', T)
  w.enroll('synthetic-hold-b', 'agy TUI', T)
  w.hub.holdLook(w.idOf('synthetic-hold-a'), T)
  w.hub.holdLook(w.idOf('synthetic-hold-b'), T)
  assert.equal(w.cardLine('synthetic-hold-a', T + 100), 'now')
  assert.equal(w.hub.holdEnd(w.idOf('synthetic-hold-a')), true)
  assert.equal(w.cardLine('synthetic-hold-a', T + 200), 'nextTurn')
  assert.equal(w.sendLine('synthetic-hold-a', 'm-ended', T + 200), 'nextTurn')
  // Only that session's hold ends; another session's live hold keeps its line, and an unknown or malformed end changes nothing.
  assert.equal(w.cardLine('synthetic-hold-b', T + 200), 'now')
  for (const id of [w.idOf('synthetic-hold-unknown'), 'not-a-mailbox', 7]) assert.equal(w.hub.holdEnd(id), false, String(id))
  assert.deepEqual(w.hub.snapshot(T + 200).holds, [w.idOf('synthetic-hold-b')])
}))

// A turn-end take with no board writes the store itself, and may wait longer for its claim than a turn-start hook's 120 ms,
// as long as the slowest save and the print still fit before the hook ends (#2128). The hook's clock is the test's
// (tests/helpers/agy-store-clock.mjs): a claim takes exactly the milliseconds the test names, on any runner.
const storeClock = (f, deadlineMs, jumps, extra = {}) => {
  const at = Date.now()
  const log = join(f.home, 'claim-log.txt')
  writeFileSync(log, '')
  return {
    deadline: at + deadlineMs,
    env: {
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import="${new URL('./helpers/agy-store-clock.mjs', import.meta.url).href}"`.trim(),
      AGENT_BOARD_TEST_CLOCK_AT: String(at), AGENT_BOARD_TEST_CLAIM_JUMPS: jumps, AGENT_BOARD_TEST_CLAIM_LOG: log, ...extra,
    },
    // The status of the stored message as each of the hook's store claims began.
    claims: () => readFileSync(log, 'utf8').split('\n').filter(Boolean),
  }
}
// One StopWait with no board and an answer queued before the turn ended.
const slowTake = async (f, deadlineMs, jumps, extra) => {
  f.seed('msg-slow-claim', 'agy TUI', 'Blue after a slow claim')
  const clock = storeClock(f, deadlineMs, jumps, extra)
  const res = await f.spawnAsync('StopWait', {}, clock)
  assert.equal(res.status, 0, res.stderr)
  return { res, clock, out: JSON.parse(res.stdout.trim() || '{}') }
}
const assertHandedOver = (res, out) => {
  assert.equal(out.decision, 'continue', res.stderr)
  assert.match(out.reason, /Blue after a slow claim/)
  assert.ok(!res.stderr.includes(tsMod.EN.localAgentMailboxDeferred), res.stderr)
}
const assertDeferred = (f, res, out, id = 'msg-slow-claim') => {
  assert.deepEqual(out, {}, res.stderr)
  assert.ok(res.stderr.includes(tsMod.EN.localAgentMailboxDeferred), res.stderr)
  assert.equal(f.one(id).status, 'queued')
}

test('a turn-end take with no board hands over an answer whose store claim took longer than 120 ms', () => fixture('antigravity-cli', async f => {
  const { res, out } = await slowTake(f, 6000, '500')
  assertHandedOver(res, out)
  assert.equal(res.stdout.trim().split('\n').length, 1, res.stdout)
  assert.notEqual(f.one('msg-slow-claim').status, 'queued')
}))

test('a turn-end take whose store claim outlasts the hook\'s limit leaves the answer queued', () => fixture('antigravity-cli', async f => {
  // 6 s of hook time: the take, and its store claim, wait at most 1.5 s.
  const { res, out, clock } = await slowTake(f, 6000, '1600')
  assertDeferred(f, res, out)
  assert.equal(clock.claims()[0], 'queued')
  assert.deepEqual(readdirSync(f.directory).filter(name => name.startsWith('.message-')), [])
}))

test('a turn-end take with 300 ms left keeps the 120 ms store limit', async () => {
  await fixture('antigravity-cli', async f => {
    const { res, out, clock } = await slowTake(f, 300, '150')
    assertDeferred(f, res, out)
    assert.equal(clock.claims()[0], 'queued')
  })
  // Not less than 120 ms either.
  await fixture('antigravity-cli', async f => {
    const { res, out } = await slowTake(f, 300, '100')
    assertHandedOver(res, out)
  })
})

test('a turn-end take claims the store only while the slowest save still fits before the hook ends', async () => {
  // 3 s left: once the claim is made, reading and removing it and placing the store may take 2,540 ms while Windows holds each
  // file, and 250 ms are kept to print. So 210 ms are left for the claim.
  await fixture('antigravity-cli', async f => {
    const { res, out } = await slowTake(f, 3000, '200')
    assertHandedOver(res, out)
  })
  await fixture('antigravity-cli', async f => {
    const { res, out, clock } = await slowTake(f, 3000, '220')
    assertDeferred(f, res, out)
    assert.equal(clock.claims()[0], 'queued')
  })
})

test('a turn-end take defers while another writer holds the store', () => fixture('antigravity-cli', async f => {
  f.seed('msg-slow-claim', 'agy TUI', 'Blue after a slow claim')
  const held = claims.claimMessageStore(f.directory)
  try {
    const res = await f.spawnAsync('StopWait', {}, storeClock(f, 6000, '0'))
    assert.equal(res.status, 0, res.stderr)
    assertDeferred(f, res, JSON.parse(res.stdout.trim() || '{}'))
  } finally { held.release() }
}))

test('a board that starts during a slow store claim gets the answer unclaimed', () => fixture('antigravity-cli', async f => {
  f.seed('msg-slow-claim', 'agy TUI', 'Blue after a slow claim')
  const before = readFileSync(join(f.directory, 'messages.json'), 'utf8')
  // The claim is slow, yet within the take's limit: only the board's lock, there as the claim lands, stops the write.
  const res = await f.spawnAsync('StopWait', {}, storeClock(f, 6000, '300', { AGENT_BOARD_TEST_CLAIM_LOCK: String(process.pid) }))
  assert.equal(res.status, 0, res.stderr)
  assertDeferred(f, res, JSON.parse(res.stdout.trim() || '{}'))
  assert.equal(readFileSync(join(f.directory, 'messages.json'), 'utf8'), before)
}))

const escWhileClaiming = f => ({ AGENT_BOARD_TEST_CLAIM_ESC_LOG: f.agyLog, AGENT_BOARD_TEST_CLAIM_ESC_LINE: escLine })
const assertGivenBack = (f, res, out, clock) => {
  assert.deepEqual(out, {}, res.stderr)
  assert.ok(!res.stderr.includes(tsMod.EN.localAgentMailboxDeferred), res.stderr)
  // The take claimed the answer, and the give-back's claim found it claimed.
  assert.deepEqual(clock.claims(), ['queued', 'uncertain'])
  const one = f.one('msg-slow-claim')
  assert.equal(one.status, 'queued', res.stderr)
  assert.equal(one.error, '')
  assert.equal(one.ref, undefined)
}

test('an answer claimed slowly after the turn was taken is given back', () => fixture('antigravity-cli', async f => {
  const { res, out, clock } = await slowTake(f, 6000, '500,0', escWhileClaiming(f))
  assertGivenBack(f, res, out, clock)
}))

test('a give-back with no board waits out a slow store claim', () => fixture('antigravity-cli', async f => {
  const { res, out, clock } = await slowTake(f, 6000, '0,500', escWhileClaiming(f))
  assertGivenBack(f, res, out, clock)
}))

test('a give-back\'s last try waits for the store as long as the claim\'s lease lasts, and no longer', async () => {
  // The lease is 30 s. The first try's claim takes 29.4 s, too long; 150 ms later the second has the last 450 ms.
  for (const [jump, status] of [['440', 'queued'], ['460', 'uncertain']]) {
    await fixture('antigravity-cli', async f => {
      const { res, out, clock } = await slowTake(f, 60_000, `0,29400,${jump}`, escWhileClaiming(f))
      assert.deepEqual(out, {}, res.stderr)
      assert.deepEqual(clock.claims(), ['queued', 'uncertain', 'uncertain'])
      assert.equal(f.one('msg-slow-claim').status, status, res.stderr)
    })
  }
})

// A hold with a running board and nothing queued, whose board queues an answer and stops at the look or the end word `when` names.
const holdUntilBoardStops = async (f, deadlineMs, jumps, when) => {
  f.say('Blue or green?')
  f.writeWaitingBlock()
  let srv
  let isStopped = false
  const stop = () => {
    if (isStopped) return
    isStopped = true
    srv.queueReply('msg-slow-claim', 'Blue after a slow claim')
    srv.stop()
  }
  srv = await f.startStandInServer(100, when === 'end'
    ? { onHoldEnd: stop }
    : { pingAt: headers => { if (headers['x-board-hold'] !== undefined) stop() } })
  const clock = storeClock(f, deadlineMs, jumps)
  const res = await f.spawnAsync('StopWait', {}, clock)
  assert.equal(res.status, 0, res.stderr)
  assert.ok(isStopped, 'the board stopped during the hold')
  return { res, clock, out: JSON.parse(res.stdout.trim() || '{}') }
}

test('a hold\'s poll hands over after a slow store claim once the board is gone', () => fixture('antigravity-cli', async f => {
  const { res, out } = await holdUntilBoardStops(f, 6000, '500', 'look')
  assertHandedOver(res, out)
  assert.notEqual(f.one('msg-slow-claim').status, 'queued')
}))

test('the hold\'s last poll defers a claim that leaves no time to print', () => fixture('antigravity-cli', async f => {
  // The hold's wait ends 1 s before the hook does. An answer saved after a slow claim could still wait on the claim's removal
  // when the hook is stopped, and would then read Unsure without having been printed: the last poll keeps the 120 ms.
  const { res, out, clock } = await holdUntilBoardStops(f, 3000, '300', 'end')
  assertDeferred(f, res, out)
  assert.equal(clock.claims()[0], 'queued')
}))

test('a turn-start take keeps the 120 ms store limit', async () => {
  for (const [jump, status] of [['150', 'queued'], ['50', 'accepted']]) {
    await fixture('antigravity-cli', async f => {
      f.seed('msg-slow-claim', 'agy TUI', 'Blue after a slow claim')
      const clock = storeClock(f, 6000, jump)
      Object.assign(f.env, clock.env)
      const res = f.call('PreInvocation', {}, { deadlineMs: 6000 })
      assert.equal(res.status, 0, res.stderr)
      assert.equal(clock.claims()[0], 'queued')
      assert.equal(f.one('msg-slow-claim').status, status, res.stderr)
      assert.equal(res.stderr.includes(tsMod.EN.localAgentMailboxDeferred), status === 'queued', res.stderr)
    })
  }
})
