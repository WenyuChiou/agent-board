import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'
import { suite, test } from 'node:test'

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
const { parseProgress } = await import('../hooks/parse.ts')
const { buildView } = await import('../hooks/view.ts')
const { SURFACE_IDS, claimMessages, enrollMailbox, queueMessage, sendDecision, shownMessage } = await import('../hooks/messaging.ts')
const { enrollMailbox: initMailbox } = await import('../hooks/hook-messages.ts')
const { routeText, rowReceipt, serveModel, servePage } = await import('../hooks/serve.ts')
const { checkLiveResumeRecord, disallowedPermissionFlag, isLoopbackUrl, parseResumeOutput, parseRunOutput, runBackgroundResume, runSendPlan } = await import('../scripts/background-resume.ts')
const { createMessaging } = await import('../scripts/board-messaging.ts')
const { pageDom } = await import('./e2e/lib/surfaces.mjs')

const RECORDED_REOPEN_ROUTES = [
  {
    agent: 'cursor',
    kind: 'live',
    routes: {
      idle: { line: 'reopen', record: 'docs/validation/synthetic-cursor-reopen.md', surfaces: [SURFACE_IDS.cli] },
      working: { line: 'none', record: null, surfaces: [] },
      ended: { line: 'reopen', record: 'docs/validation/synthetic-cursor-reopen.md', surfaces: [SURFACE_IDS.cli] },
    },
  },
]

const UNRECORDED_REOPEN_ROUTES = [
  {
    agent: 'cursor',
    kind: 'live',
    routes: {
      idle: { line: 'reopen', record: null, surfaces: [] },
      working: { line: 'none', record: null, surfaces: [] },
      ended: { line: 'reopen', record: null, surfaces: [] },
    },
  },
]

const writeFakeCli = (dir, body) => {
  const file = join(dir, 'fake-ai.mjs')
  writeFileSync(file, body, 'utf8')
  try {
    chmodSync(file, 0o755)
  } catch {}
  return file
}

const makeTempDir = () => mkdtempSync(join(tmpdir(), 'ab-1402-'))

test('isLoopbackUrl accepts loopback HTTP board addresses and rejects LAN or external URLs', () => {
  assert.equal(isLoopbackUrl('http://127.0.0.1:4123/?t=secret'), true)
  assert.equal(isLoopbackUrl('http://localhost:4123/?t=secret'), true)
  assert.equal(isLoopbackUrl('http://[::1]:4123/?t=secret'), true)
  assert.equal(isLoopbackUrl('http://192.168.1.44:4123/?t=secret'), false)
  assert.equal(isLoopbackUrl('http://10.0.0.5:4123/?t=secret'), false)
  assert.equal(isLoopbackUrl('https://127.0.0.1:4123/?t=secret'), false)
  assert.equal(isLoopbackUrl('http://user:pass@127.0.0.1:4123/?t=secret'), false)
  assert.equal(isLoopbackUrl('http://127.0.0.1/?t=secret'), false)
  assert.equal(isLoopbackUrl('not-a-url'), false)
})

test('disallowedPermissionFlag detects wider permission modes and allows default flags', () => {
  assert.equal(disallowedPermissionFlag(['cursor-agent', '--resume', 'abc-123']), null)
  assert.equal(disallowedPermissionFlag(['codex', 'exec', 'resume', '--skip-git-repo-check', 'abc-123', '-']), null)
  assert.equal(disallowedPermissionFlag(['cursor-agent', '--resume', '--yolo']), '--yolo')
  assert.equal(disallowedPermissionFlag(['claude', '--dangerously-skip-permissions', '--resume']), '--dangerously-skip-permissions')
  assert.equal(disallowedPermissionFlag(['codex', '--full-auto', 'resume']), '--full-auto')
  assert.equal(disallowedPermissionFlag(['cursor-agent', '--permission-mode=bypassPermissions']), '--permission-mode=bypassPermissions')
  assert.equal(disallowedPermissionFlag(['codex', '--approval-mode', 'never']), '--approval-mode')
  assert.equal(disallowedPermissionFlag(['hermes', '--auto-approve']), '--auto-approve')
  assert.equal(disallowedPermissionFlag(['hermes', '-y']), '-y')
  assert.equal(disallowedPermissionFlag(['cursor-agent', '--resume', '--', '--yolo']), null)
})

test('parseResumeOutput extracts exact ACK line and single-line reply summary', () => {
  const separate = parseResumeOutput('ACK abc123\nFixed the config.\nAll tests pass.\n', 'abc123')
  assert.equal(separate.ack, 'ACK abc123')
  assert.equal(separate.reply, 'Fixed the config. All tests pass.')
  assert.equal(separate.receiptReply, 'ACK abc123 Fixed the config. All tests pass.')

  const inline = parseResumeOutput('Thinking...\nACK abc123 Ready in your window.\n', 'abc123')
  assert.equal(inline.ack, 'ACK abc123 Ready in your window.')
  assert.equal(inline.reply, 'Ready in your window.')
  assert.equal(inline.receiptReply, 'ACK abc123 Ready in your window.')

  const missing = parseResumeOutput('Done without ACK line.\n', 'abc123')
  assert.equal(missing.ack, null)
  assert.equal(missing.reply, 'Done without ACK line.')
  assert.equal(missing.receiptReply, null)
})

test('parseRunOutput reads the ACK in the last part of the output, and in the first part only when the last has none and the output was cut (#2486)', () => {
  const ack = 'ACK abc123'
  // A run of 8,000 characters or less keeps the same part twice: read as before, also when it ends in the code with no newline.
  for (const short of [`${ack}\nDone.\n`, ack, `${ack}\nThe code I used is ${ack}`, `${ack}${ack}`]) {
    assert.deepEqual(parseRunOutput({ stdout: short, stdoutHead: short }, 'abc123'), parseResumeOutput(short, 'abc123'))
  }
  // A long reply: the ACK is only in the first part, and the reading is the first part's.
  const body = 'Blue it is\n'.repeat(1000)
  const long = parseRunOutput({ stdout: body.slice(-8000), stdoutHead: `${ack}\n${body}`.slice(0, 8000) }, 'abc123')
  assert.equal(long.ack, ack)
  assert.ok(long.receiptReply.startsWith('ACK abc123 Blue it is'), long.receiptReply)
  // The ACK in both parts: the last part's reading, as before, which has the whole reply.
  const both = `${'w'.repeat(7980)}\n${ack} Blue it is, and the tests pass.\n`
  assert.equal(parseRunOutput({ stdout: both.slice(-8000), stdoutHead: both.slice(0, 8000) }, 'abc123').receiptReply, 'ACK abc123 Blue it is, and the tests pass.')
  // The ACK in the last part only (printed late) is still found there.
  assert.ok(parseRunOutput({ stdout: `${body.slice(-100)}${ack}\nDone.\n`, stdoutHead: body.slice(0, 8000) }, 'abc123').receiptReply.endsWith(' Done.'))
  // The ACK and a long reply on one line: the first part ends in the middle of that line, and its ACK still counts. So does one
  // before a long second line.
  const line = 'x'.repeat(9000)
  for (const output of [`${ack} ${line}\n`, `${ack}\n${line}\n`]) {
    assert.equal(parseRunOutput({ stdout: output.slice(-8000), stdoutHead: output.slice(0, 8000) }, 'abc123').receiptReply?.slice(0, 14), 'ACK abc123 xxx')
  }
  // The first part may end in the middle of a longer, wrong code, also when the code is there twice: that line is no ACK. The
  // right one there is still read where the last part holds it. Only empty lines come before, so it is the first line with words.
  const cutAt = code => `${'\n'.repeat(7990)}ACK ${code}\n`
  const twice = `${'\n'.repeat(7980)}${ack}${ack}\n${'y'.repeat(9000)}\n`
  assert.ok(twice.slice(0, 8000).endsWith(`\n${ack}${ack}`))
  assert.equal(parseRunOutput({ stdout: twice.slice(-8000), stdoutHead: twice.slice(0, 8000) }, 'abc123').receiptReply, null)
  for (const [output, isRead] of [[`${cutAt('abc1234')}${'y'.repeat(9000)}\n`, false], [`${cutAt('abc123')}${'y'.repeat(100)}\n`, true]]) {
    assert.ok(output.slice(0, 8000).endsWith(`\n${ack}`))
    assert.equal(parseRunOutput({ stdout: output.slice(-8000), stdoutHead: output.slice(0, 8000) }, 'abc123').receiptReply !== null, isRead)
  }
  // In the first part the ACK counts only where the reply is asked to start with it. A reply that shows the line further down, as
  // an example, has not confirmed anything.
  for (const start of [`The line to send is:\n\`\`\`\n${ack}\n\`\`\`\n`, `Blue it is\n${ack} Done.\n`, `  ${ack}\n`, `${ack}4\n${ack}\n`]) {
    const quoted = `${start}${body}`
    assert.equal(parseRunOutput({ stdout: quoted.slice(-8000), stdoutHead: quoted.slice(0, 8000) }, 'abc123').receiptReply, null, start)
  }
  // A whole ACK at the start counts, after empty lines too, also when the first part ends in the code told once more.
  for (const start of [`${ack} `, `\n\n${ack} `, `${ack}\n`, `\r\n${ack}\r\n`]) {
    const again = `${start}${'x'.repeat(7989 - start.length)} ${ack}${line}\n`
    assert.ok(again.slice(0, 8000).endsWith(` ${ack}`))
    assert.equal(parseRunOutput({ stdout: again.slice(-8000), stdoutHead: again.slice(0, 8000) }, 'abc123').receiptReply?.slice(0, 14), 'ACK abc123 xxx', JSON.stringify(start))
  }
  // No ACK in either part: the last part's reading.
  assert.deepEqual(parseRunOutput({ stdout: 'The end.\n', stdoutHead: 'The start.\n' }, 'abc123'), parseResumeOutput('The end.\n', 'abc123'))
})

suite('background resume CLI stand-in', { concurrency: 1 }, () => {
test('owner limits: refused off loopback (LAN flag and non-loopback URL) without spawning', async () => {
  const dir = makeTempDir()
  const marker = join(dir, 'spawned.txt')
  const script = writeFakeCli(dir, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'ran');`)
  const previous = process.env.AGENT_BOARD_CURSOR
  process.env.AGENT_BOARD_CURSOR = script
  try {
    const receipts = []
    const onLan = await runBackgroundResume(
      { agent: 'cursor', command: 'cursor-agent', resumeFlag: '--resume', conversation: 'conv-1234', cwd: dir, surface: SURFACE_IDS.cli },
      { message: { id: 'm-lan', text: 'Continue', nonce: '112233' }, isLan: true, state: 'idle', routes: RECORDED_REOPEN_ROUTES, recordReceipt: r => { receipts.push(r) }, s: EN },
    )
    assert.equal(onLan.ok, false)
    assert.equal(onLan.started, false)
    assert.equal(onLan.status, 'rejected')
    assert.equal(onLan.error, 'LOOPBACK_ONLY')

    const offLoopback = await runBackgroundResume(
      { agent: 'cursor', command: 'cursor-agent', resumeFlag: '--resume', conversation: 'conv-1234', cwd: dir, surface: SURFACE_IDS.cli },
      { message: { id: 'm-remote', text: 'Continue', nonce: '112233' }, boardUrl: 'http://192.168.1.9:4312/?t=tok', state: 'idle', routes: RECORDED_REOPEN_ROUTES, recordReceipt: r => { receipts.push(r) }, s: EN },
    )
    assert.equal(offLoopback.ok, false)
    assert.equal(offLoopback.started, false)
    assert.equal(offLoopback.status, 'rejected')
    assert.equal(offLoopback.error, 'LOOPBACK_ONLY')
    assert.equal(existsSync(marker), false)
    assert.equal(receipts.length, 2)
  } finally {
    if (previous === undefined) delete process.env.AGENT_BOARD_CURSOR
    else process.env.AGENT_BOARD_CURSOR = previous
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

test('owner limits: refused on non-default permission mode flags without spawning', async () => {
  const dir = makeTempDir()
  const marker = join(dir, 'spawned.txt')
  const script = writeFakeCli(dir, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'ran');`)
  const previous = process.env.AGENT_BOARD_CURSOR
  process.env.AGENT_BOARD_CURSOR = script
  try {
    for (const extraArgs of [['--yolo'], ['--dangerously-skip-permissions'], ['--permission-mode', 'bypassPermissions'], ['--full-auto']]) {
      const outcome = await runBackgroundResume(
        { agent: 'cursor', command: 'cursor-agent', resumeFlag: '--resume', conversation: 'conv-1234', cwd: dir, surface: SURFACE_IDS.cli, extraArgs },
        { message: { id: 'm-perm', text: 'Continue', nonce: 'abc111' }, isLan: false, state: 'idle', routes: RECORDED_REOPEN_ROUTES, s: EN },
      )
      assert.equal(outcome.ok, false)
      assert.equal(outcome.started, false)
      assert.equal(outcome.status, 'rejected')
      assert.equal(outcome.error, 'PERMISSION_MODE_DISALLOWED')
    }
    const planOutcome = await runSendPlan({ agent: 'codex', command: 'codex', args: ['exec', 'resume', '--full-auto', '11111111-2222-4333-8444-555555555555', '-'], stdin: 'Hi', cwd: dir, isShell: false }, EN, 'Codex')
    assert.equal(planOutcome.ok, false)
    assert.ok(planOutcome.note.includes(EN.servePermissionRestricted))
    assert.equal(existsSync(marker), false)
  } finally {
    if (previous === undefined) delete process.env.AGENT_BOARD_CURSOR
    else process.env.AGENT_BOARD_CURSOR = previous
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

test('owner limits: refused mid-turn (working state, running flag, active turn lock, unknown state)', async () => {
  const dir = makeTempDir()
  const marker = join(dir, 'spawned.txt')
  const script = writeFakeCli(dir, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'ran');`)
  const previous = process.env.AGENT_BOARD_CURSOR
  process.env.AGENT_BOARD_CURSOR = script
  try {
    const workingState = await runBackgroundResume(
      { agent: 'cursor', command: 'cursor-agent', resumeFlag: '--resume', conversation: 'conv-1234', cwd: dir, surface: SURFACE_IDS.cli },
      { message: { id: 'm-work', text: 'Continue', nonce: 'aabbcc' }, state: 'working', routes: RECORDED_REOPEN_ROUTES, s: EN },
    )
    assert.equal(workingState.ok, false)
    assert.equal(workingState.error, 'TURN_IN_PROGRESS')
    assert.equal(workingState.started, false)

    const runningFlag = await runBackgroundResume(
      { agent: 'cursor', command: 'cursor-agent', resumeFlag: '--resume', conversation: 'conv-1234', cwd: dir, surface: SURFACE_IDS.cli },
      { message: { id: 'm-flag', text: 'Continue', nonce: 'aabbcc' }, state: 'idle', isTurnRunning: true, routes: RECORDED_REOPEN_ROUTES, s: EN },
    )
    assert.equal(runningFlag.ok, false)
    assert.equal(runningFlag.error, 'TURN_IN_PROGRESS')

    const activeTurns = new Set(['cursor:conv-1234'])
    const concurrentTurn = await runBackgroundResume(
      { agent: 'cursor', command: 'cursor-agent', resumeFlag: '--resume', conversation: 'conv-1234', cwd: dir, surface: SURFACE_IDS.cli },
      { message: { id: 'm-lock', text: 'Continue', nonce: 'aabbcc' }, state: 'idle', activeTurns, routes: RECORDED_REOPEN_ROUTES, s: EN },
    )
    assert.equal(concurrentTurn.ok, false)
    assert.equal(concurrentTurn.error, 'TURN_IN_PROGRESS')

    const unknownState = await runBackgroundResume(
      { agent: 'cursor', command: 'cursor-agent', resumeFlag: '--resume', conversation: 'conv-1234', cwd: dir, surface: SURFACE_IDS.cli },
      { message: { id: 'm-unk', text: 'Continue', nonce: 'aabbcc' }, state: undefined, routes: RECORDED_REOPEN_ROUTES, s: EN },
    )
    assert.equal(unknownState.ok, false)
    assert.equal(unknownState.error, 'STATE_UNKNOWN')
    assert.equal(existsSync(marker), false)

    // sendDecision also blocks a reopen route while the session is working, even if misconfigured.
    const misconfigured = [{ agent: 'cursor', kind: 'live', routes: { idle: { line: 'reopen', record: 'docs/validation/x.md', surfaces: [SURFACE_IDS.cli] }, working: { line: 'reopen', record: 'docs/validation/x.md', surfaces: [SURFACE_IDS.cli] }, ended: { line: 'none', record: null, surfaces: [] } } }]
    const target = { id: 'conn-1', agent: 'cursor', session: 'conv-1234', surface: SURFACE_IDS.cli, turn: 'session', scope: 'session', expires: 1000 }
    const decision = sendDecision('conn-1', [target], [], () => 'working', misconfigured, 500)
    assert.equal(decision.canSend, false)
    assert.equal(decision.reason, 'TURN_RUNNING')
  } finally {
    if (previous === undefined) delete process.env.AGENT_BOARD_CURSOR
    else process.env.AGENT_BOARD_CURSOR = previous
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

test('owner limits: live record required before helper spawns or card offers Send', async () => {
  const dir = makeTempDir()
  const marker = join(dir, 'spawned.txt')
  const script = writeFakeCli(dir, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'ran');`)
  const previous = process.env.AGENT_BOARD_CURSOR
  process.env.AGENT_BOARD_CURSOR = script
  try {
    const unrecorded = await runBackgroundResume(
      { agent: 'cursor', command: 'cursor-agent', resumeFlag: '--resume', conversation: 'conv-1234', cwd: dir, surface: SURFACE_IDS.cli },
      { message: { id: 'm-unrec', text: 'Continue', nonce: 'dd1122' }, state: 'idle', routes: UNRECORDED_REOPEN_ROUTES, s: EN },
    )
    assert.equal(unrecorded.ok, false)
    assert.equal(unrecorded.error, 'NO_RECORDED_ROUTE')
    assert.equal(existsSync(marker), false)

    assert.equal(checkLiveResumeRecord('cursor', 'idle', RECORDED_REOPEN_ROUTES, SURFACE_IDS.cli).ok, true)
    assert.equal(checkLiveResumeRecord('cursor', 'idle', UNRECORDED_REOPEN_ROUTES, SURFACE_IDS.cli).ok, false)
    assert.equal(checkLiveResumeRecord('cursor', 'working', RECORDED_REOPEN_ROUTES, SURFACE_IDS.cli).ok, false)

    const now = Date.now()
    const file = `## Demo\n<!-- auto session=abcdef01 agent=cursor resume=conv-1234 state=waiting updated=${new Date(now).toISOString()} -->\n### Background resume check\n- [?] Continue?\n<!-- /auto session=abcdef01 -->\n`
    const view = buildView(parseProgress(file), [], null, now, 0, {}, EN)
    const connections = [{ id: 'conn-cursor', agent: 'cursor', session: 'conv-1234', surface: SURFACE_IDS.cli, turn: 'session', scope: 'session', expires: now + 60_000 }]
    const group = { now, repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [] }

    const copyModel = serveModel(view, [], EN, new Set(), false, { connections, mailboxes: [], messages: [] }, false, group, UNRECORDED_REOPEN_ROUTES)
    assert.equal(copyModel.asks[0].send, 'none')
    assert.equal(copyModel.asks[0].delivery, undefined)

    const sendModel = serveModel(view, [], EN, new Set(), false, { connections, mailboxes: [], messages: [] }, false, group, RECORDED_REOPEN_ROUTES)
    assert.equal(sendModel.asks[0].send, 'connected')
    assert.equal(sendModel.asks[0].line, 'reopen')
    assert.ok(sendModel.asks[0].delivery !== undefined)
  } finally {
    if (previous === undefined) delete process.env.AGENT_BOARD_CURSOR
    else process.env.AGENT_BOARD_CURSOR = previous
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

test('runs resume CLI in background, reads reply and ACK line, records receipt, and handles missing ACK or timeout', async () => {
  const dir = makeTempDir()
  const storeDir = join(dir, 'messages')
  const recordedCall = join(dir, 'call.json')
  const script = writeFakeCli(dir, `
import { writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
writeFileSync(${JSON.stringify(recordedCall)}, JSON.stringify({ args, cwd: process.cwd() }))
if (args.at(-1)?.includes('MISSING_ACK')) {
  console.log('Ran without printing the ack code')
  process.exit(0)
}
if (args.at(-1)?.includes('SLOW_TURN')) {
  setTimeout(() => console.log('too late'), 10000)
} else {
  const match = /ACK ([0-9a-f]+)/.exec(args.at(-1) || '')
  console.log('ACK ' + match[1])
  console.log('Updated config.json in workspace.')
}
`)
  const previous = process.env.AGENT_BOARD_CURSOR
  process.env.AGENT_BOARD_CURSOR = script
  let messaging
  try {
    messaging = createMessaging(storeDir, false, { routes: RECORDED_REOPEN_ROUTES, stateOfSession: () => 'idle' })
    const now = Date.now()
    const registered = messaging.act('register', { agent: 'cursor', session: 'conv-1234', surface: SURFACE_IDS.cli, turn: 'session', scope: 'session' }, now)
    const sent = messaging.act('send', { id: 'msg-reopen-1', target: registered.id, turn: 'session', text: 'Please apply the patch' }, now)
    assert.equal(sent.line, 'reopen')

    const polled = messaging.act('poll', { connection: registered.id, secret: registered.secret, turn: 'session' }, now)
    assert.equal(polled.messages.length, 1)
    const claimed = polled.messages[0]

    const outcome = await runBackgroundResume(
      { agent: 'cursor', command: 'cursor-agent', resumeFlag: '--resume', conversation: 'conv-1234', cwd: dir, surface: SURFACE_IDS.cli },
      {
        message: claimed,
        isLan: false,
        state: 'idle',
        routes: RECORDED_REOPEN_ROUTES,
        recordReceipt: receipt => {
          messaging.act('receipt', {
            connection: registered.id,
            secret: registered.secret,
            id: receipt.id,
            nonce: receipt.nonce,
            status: receipt.status,
            ...(receipt.receiptReply ? { reply: receipt.receiptReply } : {}),
            ...(receipt.error ? { error: receipt.error } : {}),
          }, Date.now())
        },
        s: EN,
      },
    )

    assert.equal(outcome.ok, true)
    assert.equal(outcome.status, 'acknowledged')
    assert.equal(outcome.ack, `ACK ${claimed.nonce}`)
    assert.equal(outcome.reply, 'Updated config.json in workspace.')
    assert.equal(outcome.receiptReply, `ACK ${claimed.nonce} Updated config.json in workspace.`)

    const inv = JSON.parse(readFileSync(recordedCall, 'utf8'))
    assert.equal(inv.args[0], '--resume')
    assert.equal(inv.args[1], 'conv-1234')
    assert.ok(inv.args[2].includes(`ACK ${claimed.nonce}`))
    assert.ok(inv.args[2].includes('Please apply the patch'))
    assert.equal(inv.cwd.toLowerCase(), dir.toLowerCase())

    const stored = messaging.snapshot(Date.now()).messages.find(m => m.id === 'msg-reopen-1')
    assert.equal(stored.status, 'acknowledged')
    assert.equal(stored.reply, 'Updated config.json in workspace.')

    // Missing ACK line -> recorded uncertain, never acknowledged.
    const noAck = await runBackgroundResume(
      { agent: 'cursor', command: 'cursor-agent', resumeFlag: '--resume', conversation: 'conv-1234', cwd: dir, surface: SURFACE_IDS.cli },
      { message: { id: 'msg-reopen-2', text: 'MISSING_ACK', nonce: 'f00ba9' }, state: 'idle', routes: RECORDED_REOPEN_ROUTES, s: EN },
    )
    assert.equal(noAck.ok, false)
    assert.equal(noAck.started, true)
    assert.equal(noAck.status, 'uncertain')
    assert.equal(noAck.error, 'ACK_REQUIRED')

    // Timeout -> killed and recorded uncertain.
    const timedOut = await runBackgroundResume(
      { agent: 'cursor', command: 'cursor-agent', resumeFlag: '--resume', conversation: 'conv-1234', cwd: dir, surface: SURFACE_IDS.cli },
      { message: { id: 'msg-reopen-3', text: 'SLOW_TURN', nonce: 'dead99' }, state: 'idle', routes: RECORDED_REOPEN_ROUTES, maxWaitMs: 200, killWaitMs: 1000, s: EN },
    )
    assert.equal(timedOut.ok, false)
    assert.equal(timedOut.started, true)
    assert.equal(timedOut.status, 'uncertain')
    assert.equal(timedOut.error, 'EXIT_TIMEOUT')
  } finally {
    messaging?.close()
    if (previous === undefined) delete process.env.AGENT_BOARD_CURSOR
    else process.env.AGENT_BOARD_CURSOR = previous
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

test('a reply of 9,000 characters with the right ACK on its first line is acknowledged, and one without it stays uncertain (#2486)', async () => {
  const dir = makeTempDir()
  const script = writeFakeCli(dir, `
const args = process.argv.slice(2)
const match = /ACK ([0-9a-f]+)/.exec(args.at(-1) || '')
console.log(args.at(-1)?.includes('NO_ACK') ? 'Blue it is' : 'ACK ' + match[1])
for (let n = 0; n < 9000 / 11; n += 1) console.log('Blue it is')
if (args.at(-1)?.includes('FAILS_AT_END')) { console.log('boom'); process.exitCode = 1 }
`)
  const previous = process.env.AGENT_BOARD_CURSOR
  process.env.AGENT_BOARD_CURSOR = script
  try {
    const target = { agent: 'cursor', command: 'cursor-agent', resumeFlag: '--resume', conversation: 'conv-1234', cwd: dir, surface: SURFACE_IDS.cli }
    const acknowledged = await runBackgroundResume(target, { message: { id: 'msg-long-1', text: 'Continue', nonce: 'abc123' }, state: 'idle', routes: RECORDED_REOPEN_ROUTES, s: EN })
    assert.equal(acknowledged.ok, true)
    assert.equal(acknowledged.status, 'acknowledged')
    assert.equal(acknowledged.ack, 'ACK abc123')
    assert.ok(acknowledged.receiptReply.startsWith('ACK abc123 Blue it is'), acknowledged.receiptReply)

    const missing = await runBackgroundResume(target, { message: { id: 'msg-long-2', text: 'NO_ACK', nonce: 'abc123' }, state: 'idle', routes: RECORDED_REOPEN_ROUTES, s: EN })
    assert.equal(missing.ok, false)
    assert.equal(missing.status, 'uncertain')
    assert.equal(missing.error, 'ACK_REQUIRED')

    // A run that fails after a long reply keeps the ACK from its first part, and says why from its last part.
    const failed = await runBackgroundResume(target, { message: { id: 'msg-long-3', text: 'FAILS_AT_END', nonce: 'abc123' }, state: 'idle', routes: RECORDED_REOPEN_ROUTES, s: EN })
    assert.equal(failed.ok, false)
    assert.equal(failed.error, 'EXIT_FAILED')
    assert.equal(failed.ack, 'ACK abc123')
    assert.ok(failed.reply.endsWith('Blue it is boom'), failed.reply.slice(-40))
    assert.ok(failed.note.endsWith('boom'), failed.note.slice(-40))
  } finally {
    if (previous === undefined) delete process.env.AGENT_BOARD_CURSOR
    else process.env.AGENT_BOARD_CURSOR = previous
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})
})

test('an idle Codex card says its message goes in within a few seconds while a Codex window is open, and within about 10 minutes otherwise, in EN, ZH_TW and ZH_CN (#1506, #1578, #1652)', async () => {
  const { agentLabel } = await import('../hooks/strings.ts')
  for (const s of [EN, ZH_TW, ZH_CN]) {
    // Codex's daemon receiver takes `afterWait` on idle because it watches a thread for about 10 minutes, or longer if configured (#1814).
    assert.equal(routeText('afterWait', true, 'codex', s, 'idle', undefined, SURFACE_IDS.codexDaemon), s.serveLineSoon)
    assert.notEqual(s.serveLineSoon, s.serveLineNow)
    // Route line `now` keeps its immediate meaning on every surface, never silently reading as ~10 minutes.
    assert.equal(routeText('now', true, 'codex', s, 'idle', undefined, SURFACE_IDS.codexDaemon), s.serveLineNow)
    // Another Codex surface has no such watch, also when only Copy is offered (codex_389).
    assert.equal(routeText('now', true, 'codex', s, 'idle', undefined, SURFACE_IDS.codexSession), s.serveLineNow)
    assert.equal(routeText('now', false, 'codex', s, 'idle', 'SURFACE_UNKNOWN', 'Synthetic Codex'), `${s.serveLineNow} ${s.serveLineUnrecorded}`)
    // A turn in progress and the other agents keep their lines.
    assert.equal(routeText('now', true, 'codex', s, 'working', undefined, SURFACE_IDS.codexDaemon), s.serveLineNowWorking)
    assert.equal(routeText('now', true, 'opencode', s), s.serveLineNow)
  }
  // The start waits on the receiver reading a person's Codex on the thread, so the line names that, and that the message stays
  // queued until then, in each language (codex_392, codex_393).
  assert.ok(EN.serveLineSoon.startsWith('A message goes in within seconds while its window is open, or within about 10 minutes otherwise, waiting here until then'))
  assert.ok(ZH_TW.serveLineSoon.includes('在那之前留在看板排隊'))
  assert.ok(ZH_TW.serveLineSoon.includes('幾秒內'))
  assert.ok(ZH_TW.serveLineSoon.includes('約 10 分鐘'))
  assert.ok(ZH_CN.serveLineSoon.includes('几秒内'))
  assert.ok(ZH_CN.serveLineSoon.includes('约 10 分钟'))
  assert.ok(ZH_CN.serveLineSoon.includes('在那之前留在看板排队'))
})

// The hold reason a receiver's poll gives (#1511): the card names it instead of a time, in each language.
const HOLDS = ['watching', 'cannot-tell', 'busy']
const holdOf = (s, reason, name = 'Codex') => reason === 'busy' ? s.serveHoldBusy : reason === 'cannot-tell' ? s.serveHoldCannotTell : s.serveHoldWatching

test('routeText gives a distinct line per hold reason in en, zh-TW and zh-CN, and the ordinary line with none', () => {
  for (const s of [EN, ZH_TW, ZH_CN]) {
    const daemon = HOLDS.map(reason => routeText('afterWait', true, 'codex', s, 'idle', undefined, SURFACE_IDS.codexDaemon, reason))
    const now = HOLDS.map(reason => routeText('now', true, 'codex', s, 'idle', undefined, SURFACE_IDS.codexSession, reason))
    // On the daemon's wait each reason keeps the note that a turn started just as it goes in may take it.
    assert.deepEqual(daemon, HOLDS.map(reason => `${holdOf(s, reason)} ${s.serveHoldMayJoin}`))
    assert.deepEqual(now, HOLDS.map(reason => holdOf(s, reason)))
    for (const lines of [daemon, now]) {
      assert.equal(new Set(lines).size, 3)
      for (const line of lines) assert.ok(!line.includes('Codex') && line.length > 10, line)
    }
    assert.ok(!daemon.includes(s.serveLineSoon) && !now.includes(s.serveLineNow))
    // With no reason the lines are as they were.
    assert.equal(routeText('afterWait', true, 'codex', s, 'idle', undefined, SURFACE_IDS.codexDaemon, undefined), s.serveLineSoon)
    assert.equal(routeText('now', true, 'codex', s, 'idle', undefined, SURFACE_IDS.codexSession), s.serveLineNow)
  }
  for (const reason of HOLDS) {
    assert.notEqual(holdOf(ZH_TW, reason), holdOf(EN, reason))
    assert.notEqual(holdOf(ZH_CN, reason), holdOf(EN, reason))
    assert.notEqual(holdOf(ZH_CN, reason), holdOf(ZH_TW, reason))
  }
})

test('no hold reason line names a time the receiver did not give, in en, zh-TW and zh-CN', () => {
  for (const s of [EN, ZH_TW, ZH_CN]) for (const reason of HOLDS) {
    const line = `${holdOf(s, reason)} ${s.serveHoldMayJoin}`
    assert.doesNotMatch(line, /[0-9]|minute|second|分鐘|分钟|秒/, line)
  }
})

test('routeText keeps the STATE_UNKNOWN, SHADOWED and TURN_RUNNING lines when the connection also holds for a reason', () => {
  for (const s of [EN, ZH_TW, ZH_CN]) for (const reason of HOLDS) {
    assert.equal(routeText('afterWait', false, 'codex', s, 'idle', 'STATE_UNKNOWN', SURFACE_IDS.codexDaemon, reason), s.serveLineStateUnknown)
    assert.equal(routeText('afterWait', false, 'codex', s, 'idle', 'SHADOWED', SURFACE_IDS.codexDaemon, reason), s.serveLineShadowed)
    assert.equal(routeText('now', false, 'codex', s, 'working', 'TURN_RUNNING', SURFACE_IDS.codexSession, reason), s.serveSendBusy)
    // The same route, live with no refusal, names the reason: the refusal is what keeps it off.
    assert.equal(routeText('afterWait', true, 'codex', s, 'idle', undefined, SURFACE_IDS.codexDaemon, reason), `${holdOf(s, reason)} ${s.serveHoldMayJoin}`)
  }
})

test('routeText gives a route not shown live its ordinary Copy-only line, whatever the hold reason, and a line that asks for something keeps its words', async () => {
  const { agentLabel } = await import('../hooks/strings.ts')
  for (const s of [EN, ZH_TW, ZH_CN]) for (const reason of HOLDS) {
    assert.equal(routeText('afterWait', false, 'codex', s, 'idle', 'SURFACE_UNKNOWN', 'Synthetic Codex', reason), `${s.serveLineSoon} ${s.serveLineUnrecorded}`)
    assert.equal(routeText('now', false, 'codex', s, 'idle', 'NO_RECORD', 'Synthetic Codex', reason), `${s.serveLineNow} ${s.serveLineUnrecorded}`)
    assert.equal(routeText('nextTurn', false, 'codex', s, 'idle', 'SURFACE_UNKNOWN', 'Synthetic Codex', reason), s.serveCodexCopyHint)
    // A live route that waits for the step's end, the next turn, the chat to open or a reopen says what it waits for.
    assert.equal(routeText('stepEnd', true, 'opencode', s, 'working', undefined, undefined, reason), routeText('stepEnd', true, 'opencode', s, 'working'))
    assert.equal(routeText('nextTurn', true, 'grok', s, 'idle', undefined, undefined, reason), routeText('nextTurn', true, 'grok', s, 'idle'))
    assert.equal(routeText('chatOpen', true, 'grok', s, 'idle', undefined, undefined, reason), routeText('chatOpen', true, 'grok', s, 'idle'))
    assert.equal(routeText('reopen', true, 'codex', s, 'idle', undefined, SURFACE_IDS.codexApp, reason), s.serveLineReopenCodexApp)
    // Live, with a line that is only a time, the same reason is named: what keeps it off above is the route, not the reason.
    assert.equal(routeText('now', true, 'opencode', s, 'working', undefined, undefined, reason), holdOf(s, reason, agentLabel('opencode', s)))
  }
})

// A message queued on the Codex daemon's wait, and the connection it was sent to.
const heldReceipt = (s, connection, message = {}, now = 1_000_000, routeLine) => {
  const session = '99999999-9999-4999-8999-999999999999'
  const one = { id: 'AB-HOLD-1', to: `codex:${session}`, target: 'conn-held', status: 'queued', updated: now - 1000, claimed: 0, error: '', reply: '', text: 'Synthetic hold.', line: 'afterWait', ...message }
  const live = { id: 'conn-held', agent: 'codex', session, scope: 'turn', surface: SURFACE_IDS.codexDaemon, turn: 'turn1', expires: now + 10_000, contested: false, ...connection }
  return rowReceipt('codex', session, [one], now, s, undefined, undefined, [live], undefined, routeLine).receipt
}

test('rowReceipt adds the target connection\'s hold reason after Queued, for each reason', () => {
  for (const s of [EN, ZH_TW, ZH_CN]) {
    const plain = heldReceipt(s, {})
    assert.ok(plain.shown.line.startsWith(s.statusQueued('')), plain.shown.line)
    for (const reason of HOLDS) {
      const held = heldReceipt(s, { reason })
      assert.equal(held.shown.line, `${plain.shown.line} · ${holdOf(s, reason)}`)
      assert.deepEqual([held.shown.state, held.shown.tone, held.status, held.when, held.text], [plain.shown.state, plain.shown.tone, plain.status, plain.when, plain.text])
      // A message that would go in at once does not say "now" while it is held.
      const now = { line: 'now' }
      assert.equal(heldReceipt(s, {}, now).shown.line, s.statusQueued(s.statusWhenNow))
      assert.equal(heldReceipt(s, { reason }, now).shown.line, s.statusQueued(holdOf(s, reason)))
    }
  }
})

test('rowReceipt ignores a hold reason on a connection the message was not sent to, or one that is contested or expired', () => {
  const plain = heldReceipt(EN, {})
  for (const reason of HOLDS) {
    assert.deepEqual(heldReceipt(EN, { reason, id: 'conn-other' }), plain, 'another connection')
    assert.deepEqual(heldReceipt(EN, { reason, contested: true }), plain, 'contested')
    assert.deepEqual(heldReceipt(EN, { reason, expires: 1_000_000 }), plain, 'expired')
    // The live, uncontested connection it was sent to does give its reason.
    assert.notDeepEqual(heldReceipt(EN, { reason }), plain, 'the target')
  }
})

test('rowReceipt does not repeat a hold reason the task row\'s route line already names', () => {
  const plain = heldReceipt(EN, {})
  for (const reason of HOLDS) {
    // A task row shows its route line above the receipt: a line that names the reason leaves the receipt as it is.
    assert.deepEqual(heldReceipt(EN, { reason }, {}, 1_000_000, `${holdOf(EN, reason)} ${EN.serveHoldMayJoin}`), plain)
    // It does not say "now" under that line, in any language.
    for (const s of [EN, ZH_TW, ZH_CN]) assert.equal(heldReceipt(s, { reason }, { line: 'now' }, 1_000_000, holdOf(s, reason)).shown.line, s.statusQueued('').replace(' · ', ''))
    // A line that names another reason, or none, still leaves the receipt to say this one.
    const other = HOLDS.find(one => one !== reason)
    assert.equal(heldReceipt(EN, { reason }, {}, 1_000_000, holdOf(EN, other)).shown.line, `${plain.shown.line} · ${holdOf(EN, reason)}`)
    assert.equal(heldReceipt(EN, { reason }, {}, 1_000_000, EN.serveLineStepEnd).shown.line, `${plain.shown.line} · ${holdOf(EN, reason)}`)
  }
})

test('rowReceipt leaves a receipt that is not shown as queued unchanged, whatever the hold reason', () => {
  const cases = {
    delivered: { status: 'accepted' },
    read: { status: 'acknowledged', reply: 'ACK AB-HOLD-1 Done.' },
    refused: { status: 'rejected', error: 'REFUSED' },
    claimed: { status: 'uncertain', claimed: 999_000, line: 'now' },
    unsure: { status: 'queued', line: 'now', updated: 1_000_000 - 30_000 },
    wake: { status: 'queued', wake: 'started', line: 'now' },
  }
  for (const [label, message] of Object.entries(cases)) {
    const plain = heldReceipt(EN, {}, message)
    for (const reason of HOLDS) assert.deepEqual(heldReceipt(EN, { reason }, message), plain, label)
  }
  // The same connection's reason does reach a receipt that reads Queued.
  for (const reason of HOLDS) assert.ok(heldReceipt(EN, { reason }).shown.line.endsWith(holdOf(EN, reason)))
})

// Codex has no idle-only turn/start, so a turn the person starts in the same moment can take the message; the owner kept that
// window (2026-11-18), and the card says so plainly.
test('a Codex card says a message sent while the person starts a turn may join that turn, in en, zh-TW and zh-CN (#1370)', () => {
  assert.ok(EN.serveLineSoon.endsWith(', and may join a turn you start at that moment.'))
  assert.ok(ZH_TW.serveLineSoon.endsWith('若你剛好在那時開始一輪，訊息可能併進那一輪。'))
  assert.ok(ZH_CN.serveLineSoon.endsWith('若你刚好在那时开始一轮，消息可能并进那一轮。'))
})

test('a background-turn card says before sending to open the AI window, then shows the board\'s status line, in EN, ZH_TW, and ZH_CN', async () => {
  for (const s of [EN, ZH_TW, ZH_CN]) {
    const lineText = routeText('reopen', true, 'cursor', s)
    assert.equal(lineText, s.serveLineReopen)
    const now = Date.now()
    const file = `## Demo\n<!-- auto session=abcdef01 agent=cursor resume=conv-1234 state=waiting updated=${new Date(now).toISOString()} -->\n### Background wording\n- [?] Continue?\n<!-- /auto session=abcdef01 -->\n`
    const view = buildView(parseProgress(file), [], null, now, 0, {}, s)
    const connections = [{ id: 'conn-cursor', agent: 'cursor', session: 'conv-1234', surface: SURFACE_IDS.cli, turn: 'session', scope: 'session', expires: now + 60_000 }]
    const group = { now, repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [] }

    // Before sending: card route line explains background turn and opening the AI window.
    const preModel = serveModel(view, [], s, new Set(), false, { connections, mailboxes: [], messages: [] }, false, group, RECORDED_REOPEN_ROUTES)
    const preDom = await pageDom(servePage(s, 'synthetic-nonce'), preModel, async () => ({ ok: true, json: async () => ({ ok: true }) }))
    assert.ok(preDom.text().includes(s.serveLineReopen))

    // Taken: the card reads Delivered, in the board's words.
    const runningMessages = [{ id: 'm-1', target: 'conn-cursor', turn: 'session', from: 'board', to: 'cursor:conv-1234', text: 'Continue', hash: '0'.repeat(64), origin: 'local', status: 'accepted', updated: now, reply: '', error: '', hops: 0, claimed: now - 10, line: 'reopen' }]
    const runningModel = serveModel(view, [], s, new Set(), false, { connections, mailboxes: [], messages: runningMessages }, false, group, RECORDED_REOPEN_ROUTES)
    const runningDom = await pageDom(servePage(s, 'synthetic-nonce'), runningModel, async () => ({ ok: true, json: async () => ({ ok: true }) }))
    assert.equal(runningModel.asks[0].receipt.shown.state, 'delivered')
    assert.ok(runningDom.text().includes(runningModel.asks[0].receipt.shown.line), runningDom.text())

    // Finished: the card reads Read, with the reply.
    const doneMessages = [{ id: 'm-1', target: 'conn-cursor', turn: 'session', from: 'board', to: 'cursor:conv-1234', text: '', hash: '0'.repeat(64), origin: 'local', status: 'acknowledged', updated: now, reply: 'Done in background.', error: '', hops: 0, claimed: now - 10, line: 'reopen' }]
    const doneModel = serveModel(view, [], s, new Set(), false, { connections, mailboxes: [], messages: doneMessages }, false, group, RECORDED_REOPEN_ROUTES)
    const doneDom = await pageDom(servePage(s, 'synthetic-nonce'), doneModel, async () => ({ ok: true, json: async () => ({ ok: true }) }))
    assert.equal(doneModel.asks[0].receipt.shown.line, s.statusRead('Done in background.'))
    assert.ok(doneDom.text().includes(s.statusRead('Done in background.')), doneDom.text())
  }
})
