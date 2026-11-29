import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { bundleFromDir } from '../scripts/bundle-text.mjs'

// Grok Build's Stop hold (#1404): synthetic sessions, the built board script and an in-process stand-in board.
const session = 'synthetic-grok-hold-session'

const importTs = async path => {
  const resolver = registerHooks({ resolve(specifier, context, next) {
    try { return next(specifier, context) } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
      return next(`${specifier}.ts`, context)
    }
  } })
  try { return await import(path) } finally { resolver.deregister() }
}
const tsMod = {
  ...await importTs('../scripts/runtime-folder.ts'),
  ...await importTs('../hooks/hook-messages.ts'),
  ...await importTs('../hooks/messaging.ts'),
  ...await importTs('../hooks/hook-safety.ts'),
  ...await importTs('../scripts/board-messaging.ts'),
  ...await importTs('../hooks/sha256.ts'),
}
const sleep = ms => new Promise(done => setTimeout(done, ms))

const fixture = async fn => {
  const home = mkdtempSync(join(tmpdir(), 'grok-hold-'))
  const servers = [], children = new Set()
  try {
    const root = join(home, '.agent-board')
    const script = join(root, 'agent-board.mjs')
    mkdirSync(root, { recursive: true })
    writeFileSync(script, bundleFromDir(new URL('..', import.meta.url)))
    const progress = join(root, 'progress.md')
    writeFileSync(progress, '')
    const env = {
      ...process.env, HOME: home, USERPROFILE: home, LANG: 'en', CI: '1', NO_COLOR: '1', AGENT_BOARD_SETUP_COMMAND: '',
      XDG_RUNTIME_DIR: join(home, 'runtime'), LOCALAPPDATA: join(home, 'AppData', 'Local'), APPDATA: join(home, 'AppData', 'Roaming'),
    }
    const directory = tsMod.defaultMessagesDirectory(progress, home, env, process.platform)
    const ownerHash = tsMod.sha256(`grok:${session}`)
    const input = fields => JSON.stringify({ sessionId: session, hook_event_name: 'Stop', reason: 'end_turn', stopHookActive: false, lastAssistantMessage: 'Blue or green?', cwd: home, ...fields })
    const argsFor = (event, deadlineMs) => [script, '--home', home, '--data-dir', root, '--progress-file', progress, '--agent', 'grok', '--agent-status',
      '--state', event === 'UserPromptSubmit' ? 'working' : 'waiting', ...(event === 'StopHold' ? ['--event', 'StopHold'] : []), '--hook-deadline', String(Date.now() + deadlineMs)]
    const run = (event, fields = {}, deadlineMs = 6000) => {
      const child = spawn(process.execPath, argsFor(event, deadlineMs), { cwd: home, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      children.add(child)
      const done = new Promise((resolve, reject) => {
        let stdout = '', stderr = ''
        child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
        child.stdout.on('data', d => { stdout += d }); child.stderr.on('data', d => { stderr += d })
        child.on('error', reject)
        child.on('close', (status, signal) => { children.delete(child); resolve({ status, signal, stdout, stderr }) })
      })
      child.stdin.end(input({ ...(event === 'UserPromptSubmit' ? { hook_event_name: 'UserPromptSubmit', prompt: 'synthetic' } : {}), ...fields }))
      return Object.assign(done, { child })
    }
    const writeWaitingBlock = () => writeFileSync(progress, [
      '## Synthetic',
      `<!-- auto session=${ownerHash.slice(0, 8)} agent=grok source=grok-local owner=${ownerHash} state=waiting updated=${new Date().toISOString()} resume=${session} -->`,
      '### Synthetic grok question', '- [?] Blue or green?', `<!-- /auto session=${ownerHash.slice(0, 8)} -->`, '',
    ].join('\n'))
    const startBoard = async (opts = {}) => {
      const token = `synth-token-${servers.length}`
      let store = tsMod.enrollMailbox(opts.store ?? { messages: [] }, 'grok', session, 'CLI', Date.now(), 43_200_000)
      const calls = []
      const server = createServer((req, res) => {
        if (req.headers['x-board-token'] !== token) { res.writeHead(403); return res.end('{}') }
        const action = req.url?.slice('/api/messages/'.length) ?? ''
        let text = ''
        req.on('data', chunk => { text += chunk })
        req.on('end', () => {
          try {
            const body = JSON.parse(text || '{}')
            calls.push(action)
            const override = opts.onAction?.(action, body)
            if (override) { res.writeHead(override.status, { 'content-type': 'application/json' }); return res.end(JSON.stringify(override.body)) }
            const out = tsMod.mailboxAction(store, action, body, Date.now())
            store = out.state
            res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(out.result))
          } catch (error) { res.writeHead(409, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: error.message })) }
        })
      })
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
      servers.push(server)
      const point = () => {
        mkdirSync(directory, { recursive: true })
        writeFileSync(join(directory, 'server.lock'), String(process.pid))
        writeFileSync(join(directory, 'server.owner'), JSON.stringify({ pid: process.pid, url: `http://127.0.0.1:${server.address().port}/?t=${token}` }))
      }
      point()
      return {
        point, calls,
        get store() { return store },
        set store(next) { store = next },
        queue: (id, text = 'Blue please') => {
          const target = store.mailboxes.find(one => one.agent === 'grok' && one.session === session)
          store = tsMod.queueMessage(store, { id, target: target.id, turn: 'session', text }, 'board', target, Date.now()).state
        },
        one: id => store.messages.find(message => message.id === id),
      }
    }
    await fn({ home, root, script, progress, directory, env, ownerHash, run, writeWaitingBlock, startBoard, input })
  } finally {
    for (const child of children) { try { child.kill('SIGKILL') } catch {} }
    for (const server of servers) { try { await new Promise(resolve => { server.close(resolve); server.closeAllConnections?.() }) } catch {} }
    try { rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) } catch {}
  }
}
const claimsFile = f => join(f.root, 'grok-acks', `${f.ownerHash}.json`)
const savedClaims = f => existsSync(claimsFile(f)) ? JSON.parse(readFileSync(claimsFile(f), 'utf8')).claims : []

test('grok hold waits without holding a claim', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const hold = f.run('StopHold', {}, 8000)
  await sleep(1800)
  assert.equal(board.store.messages.length, 0)
  assert.ok(board.calls.filter(one => one === 'mailbox-turn').length >= 2, 'it polled')
  board.queue('m-wait')
  const out = JSON.parse((await hold).stdout.trim())
  assert.equal(out.decision, 'block')
  assert.match(out.reason, /Blue please/)
}))

test('grok hold ignores a Stop that is not end_turn', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  board.queue('m-kept')
  for (const reason of ['cancelled', 'shutdown', 'channel_closed']) {
    const res = await f.run('StopHold', { reason })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(res.stdout, '', reason)
  }
  assert.equal(board.one('m-kept').status, 'queued')
  assert.equal(board.calls.includes('mailbox-turn'), false)
  // The answer kept is the one the session's next end_turn Stop takes.
  const next = await f.run('StopHold')
  assert.match(JSON.parse(next.stdout.trim()).reason, /Blue please/)
}))

test('grok hold runs after the reporter in the written hook file', () => fixture(async f => {
  const home = join(f.home, 'setup-home')
  mkdirSync(home)
  const setup = spawnSync(process.execPath, [join(process.cwd(), 'scripts', 'setup-agent.mjs'), '--home', home, '--codex-dir', join(home, '.codex'), '--grok-dir', join(home, '.grok'),
    '--hermes-dir', join(home, '.hermes'), '--agent', 'grok', '--apply'], { env: { ...f.env, HOME: home, USERPROFILE: home }, encoding: 'utf8', windowsHide: true, timeout: 30000 })
  assert.equal(setup.status, 0, setup.stderr + setup.stdout)
  const config = JSON.parse(readFileSync(join(home, '.grok', 'hooks', 'agent-board-local.json'), 'utf8'))
  const stop = config.hooks.Stop.flatMap(group => group.hooks)
  assert.equal(stop.length, 2)
  assert.doesNotMatch(stop[0].command, /StopHold/)
  assert.match(stop[1].command, /--hook-event.{1,4}StopHold/)
  assert.equal(stop[0].timeout, 10)
  assert.equal(stop[1].timeout, 14400)
}))

test('grok hold blocks with one answer and accepts it', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  board.queue('m-one', 'Choose Blue')
  const res = await f.run('StopHold')
  assert.equal(res.status, 0, res.stderr)
  const out = JSON.parse(res.stdout.trim())
  assert.equal(out.decision, 'block')
  const nonce = board.one('m-one').nonce
  assert.match(out.reason, new RegExp(`ACK ${nonce}`))
  assert.equal(board.one('m-one').status, 'accepted')
  assert.deepEqual(savedClaims(f).map(one => one.id), ['m-one'])
}))

test('grok hold hands over one answer per Stop', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  board.queue('m-a', 'First')
  const res = await f.run('StopHold')
  assert.equal(res.stdout.trim().split('\n').length, 1, 'one block, then the hook exits')
  const first = JSON.parse(res.stdout.trim())
  assert.match(first.reason, /First/)
  board.queue('m-b', 'Second')
  await sleep(500)
  assert.equal(board.one('m-b').status, 'queued')
  const second = JSON.parse((await f.run('StopHold', { stopHookActive: true })).stdout.trim())
  assert.match(second.reason, /Second/)
}))

test('grok continuation Stop reads the ACK line', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  board.queue('m-ack')
  await f.run('StopHold')
  const nonce = board.one('m-ack').nonce
  await f.run('StopHold', { stopHookActive: true, lastAssistantMessage: `ACK ${nonce}\nChosen: Blue.` })
  assert.equal(board.one('m-ack').status, 'acknowledged')
  board.queue('m-noack')
  await f.run('StopHold', { stopHookActive: true })
  // A reply with no ACK line spends the claim; the card stays Delivered.
  await f.run('StopHold', { stopHookActive: true, lastAssistantMessage: 'No acknowledgement here' })
  assert.notEqual(board.one('m-noack').status, 'acknowledged')
  assert.deepEqual(savedClaims(f), [])
}))

test('grok continuation Stop takes a queued answer under the cap', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  board.queue('m-first')
  await f.run('StopHold')
  board.queue('m-second', 'Second answer')
  const res = await f.run('StopHold', { stopHookActive: true })
  assert.match(JSON.parse(res.stdout.trim()).reason, /Second answer/)
  // With nothing queued, a continuation never holds: the row still shows the question the last turn answered (live).
  const polls = () => board.calls.filter(one => one === 'mailbox-turn').length
  const before = polls()
  const idle = await f.run('StopHold', { stopHookActive: true }, 8000)
  assert.equal(idle.status, 0, idle.stderr)
  assert.equal(idle.stdout, '')
  assert.equal(polls(), before + 1, 'one look, no hold')
  board.queue('m-third', 'Third answer')
  assert.equal(board.one('m-third').status, 'queued')
}))

test('grok answer queued after the continuation limit waits for the floor', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  board.queue('m-eighth')
  await f.run('StopHold', { stopHookActive: true })
  // Grok ends the turn after the 8th block and fires no Stop; the hook keeps no counter. A later answer stays queued.
  board.queue('m-late', 'Late answer')
  assert.equal(board.one('m-late').status, 'queued')
  const floor = await f.run('StopHold', { lastAssistantMessage: 'A statement, no question.' })
  assert.match(JSON.parse(floor.stdout.trim()).reason, /Late answer/)
}))

test('grok hold continues with no board page open', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const hold = f.run('StopHold', {}, 9000)
  await sleep(2500)
  board.point()
  board.queue('m-reopened', 'After reopening')
  assert.match(JSON.parse((await hold).stdout.trim()).reason, /After reopening/)
}))

test('grok hold ends when the board stops', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const hold = f.run('StopHold', {}, 9000)
  await sleep(1500)
  assert.ok(board.calls.includes('mailbox-turn'), 'it was holding')
  rmSync(join(f.directory, 'server.lock'))
  const started = Date.now()
  const res = await hold
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.ok(Date.now() - started < 3500)
}))

test('grok hold survives a board restart with nothing claimed', () => fixture(async f => {
  f.writeWaitingBlock()
  const first = await f.startBoard()
  const hold = f.run('StopHold', {}, 10000)
  await sleep(1500)
  const second = await f.startBoard({ store: first.store })
  second.queue('m-after-restart', 'After restart')
  const out = JSON.parse((await hold).stdout.trim())
  assert.match(out.reason, /After restart/)
  assert.equal(second.one('m-after-restart').status, 'accepted')
}))

test('grok claim lost to a board restart reads Unsure', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard({ onAction: action => action === 'mailbox-accept' ? { status: 409, body: { error: 'CLAIM_LOST' } } : undefined })
  board.queue('m-restart')
  const res = await f.run('StopHold')
  assert.equal(JSON.parse(res.stdout.trim()).decision, 'block')
  assert.equal(board.one('m-restart').status, 'uncertain')
  board.store = tsMod.restartMessages(board.store, Date.now())
  assert.deepEqual([board.one('m-restart').status, board.one('m-restart').error], ['uncertain', 'BOARD_RESTARTED'])
  // Never handed out again, and the late accept is refused.
  const again = await f.run('StopHold', { lastAssistantMessage: 'No question here.' })
  assert.equal(again.stdout, '')
  assert.equal(tsMod.takeMailboxMessage(board.store, 'grok', session, 'CLI', Date.now() + 1000, 43_200_000, '222222', 'b1b2c3d4e5f6').message, null)
}))

test('grok hold killed before a claim leaves the answer queued', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const hold = f.run('StopHold', {}, 9000)
  await sleep(1500)
  assert.ok(board.calls.includes('mailbox-turn'), 'it was holding')
  hold.child.kill('SIGKILL')
  await hold
  board.queue('m-after-kill')
  await sleep(1500)
  assert.equal(board.one('m-after-kill').status, 'queued')
  const floor = await f.run('StopHold', { lastAssistantMessage: 'No question.' })
  assert.match(JSON.parse(floor.stdout.trim()).reason, /Blue please/)
}))

const takeWithoutAccept = (board, id) => {
  board.queue(id)
  const taken = tsMod.takeMailboxMessage(board.store, 'grok', session, 'CLI', Date.now(), 43_200_000, 'abcdef', 'a1b2c3d4e5f6')
  board.store = taken.state
  return taken
}

test('grok claim with its hook killed before the block reads Unsure', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  // The hold takes through the same leased claim: one it hands over is accepted, then read at the next Stop.
  board.queue('m-first')
  const first = await f.run('StopHold')
  assert.equal(JSON.parse(first.stdout.trim()).decision, 'block')
  await f.run('StopHold', { stopHookActive: true, lastAssistantMessage: `ACK ${board.one('m-first').nonce}` })
  assert.equal(board.one('m-first').status, 'acknowledged')
  const taken = takeWithoutAccept(board, 'm-lost')
  assert.equal(taken.message.id, 'm-lost')
  const pruned = tsMod.pruneMessages(board.store, Date.now() + tsMod.MAILBOX_LEASE_MS)
  const lost = pruned.messages.find(one => one.id === 'm-lost')
  assert.deepEqual([lost.status, lost.error], ['uncertain', 'HOLDER_LOST'])
  assert.equal(tsMod.takeMailboxMessage(pruned, 'grok', session, 'CLI', Date.now() + 2 * tsMod.MAILBOX_LEASE_MS, 43_200_000, '111111', 'a1b2c3d4e5f6').message, null)
}))

test('grok hook killed after the block is never sent twice', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard({ onAction: action => action === 'mailbox-accept' ? { status: 409, body: { error: 'BOARD_BUSY' } } : undefined })
  board.queue('m-printed')
  const res = await f.run('StopHold')
  assert.equal(JSON.parse(res.stdout.trim()).decision, 'block')
  const nonce = board.one('m-printed').nonce
  // The code was saved before the accept, so the next Stop that shows the ACK reads it.
  assert.deepEqual(savedClaims(f).map(one => one.nonce), [nonce])
  const next = await f.run('StopHold', { stopHookActive: true, lastAssistantMessage: 'No question.' })
  assert.equal(next.stdout, '', 'never resent')
}))

test('grok prompt hook never claims a message', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  board.queue('m-prompt')
  const res = await f.run('UserPromptSubmit', {})
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout.includes('block'), false)
  assert.equal(board.one('m-prompt').status, 'queued')
  assert.equal(board.calls.includes('mailbox-turn'), false)
  const stop = await f.run('StopHold')
  assert.match(JSON.parse(stop.stdout.trim()).reason, /Blue please/)
}))

test('grok hold stops taking before its deadline', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const started = Date.now()
  const hold = f.run('StopHold', {}, 3200)
  await sleep(1700)
  assert.ok(board.calls.includes('mailbox-turn'), 'it was holding')
  board.queue('m-too-late')
  const res = await hold
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.equal(board.one('m-too-late').status, 'queued')
  assert.ok(Date.now() - started < 3200)
}))

test('grok session-end Stop keeps a queued answer', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  board.queue('m-quit')
  const res = await f.run('StopHold', { reason: 'shutdown' })
  assert.equal(res.stdout, '')
  assert.equal(board.one('m-quit').status, 'queued')
  const next = await f.run('StopHold')
  assert.match(JSON.parse(next.stdout.trim()).reason, /Blue please/)
}))

test('two grok holds on one session hand an answer over once', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const a = f.run('StopHold', {}, 9000), b = f.run('StopHold', {}, 9000)
  await sleep(1500)
  board.queue('m-twice')
  const [one, two] = await Promise.all([a, b].map(async hold => hold.then(r => r.stdout.trim())).map(async p => {
    const text = await Promise.race([p, sleep(4000).then(() => '')])
    return text
  }))
  const blocks = [one, two].filter(text => text.includes('"block"'))
  assert.equal(blocks.length, 1)
  assert.equal(board.one('m-twice').status, 'accepted')
}))

test('grok end_turn Stop delivers an answer left queued', () => fixture(async f => {
  // No question waiting and no hold: the floor still takes it before any question check.
  const board = await f.startBoard()
  board.queue('m-floor', 'Left queued')
  const res = await f.run('StopHold', { lastAssistantMessage: 'Done, nothing to ask.' })
  const out = JSON.parse(res.stdout.trim())
  assert.equal(out.decision, 'block')
  assert.match(out.reason, /Left queued/)
  const nonce = board.one('m-floor').nonce
  await f.run('StopHold', { stopHookActive: true, lastAssistantMessage: `ACK ${nonce}\nok` })
  assert.equal(board.one('m-floor').status, 'acknowledged')
  assert.equal(readdirSync(f.root).includes('grok-acks'), true)
}))
