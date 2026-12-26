import { codexHomes } from './helpers/codex-env.mjs'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs, { mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const resolveLocal = (s, c, next) => {
  try { return next(s, c) } catch (e) {
    if (e.code !== 'ERR_MODULE_NOT_FOUND' || !s.startsWith('.')) throw e
    return next(s + '.ts', c)
  }
}
const loader = `import { registerHooks } from 'node:module'\nregisterHooks({ resolve: ${resolveLocal.toString()} })\n`
registerHooks({ resolve: resolveLocal })
const { createMcpServer, runMcp, processStart, MCP_VERIFY_WAIT_MS } = await import('../scripts/board-mcp.ts')
const { MCP_LEASE_MS, MCP_TOOLS } = await import('../hooks/mcp-tools.ts')
const { sha256 } = await import('../hooks/sha256.ts')
const { BOARD_JSON_SCHEMA } = await import('../hooks/board-json.ts')
const { createMessaging, parseMessageStore, mcpMailbox, hookMailbox } = await import('../scripts/board-messaging.ts')
const { enrollMailbox, enrollMcp, takeMailboxMessage, mailboxId } = await import('../hooks/hook-messages.ts')
const { queueMessage, deliveryText, shownMessage, SURFACE_IDS } = await import('../hooks/messaging.ts')
const { folderIdentity } = await import('../scripts/folder-identity.ts')
const cwdDigest = cwd => { const identity = folderIdentity(cwd); return identity.folderCanonicalDigest ?? identity.folderDigest }
const { EN } = await import('../hooks/strings-en.ts')
const { ZH_CN } = await import('../hooks/strings-zh-cn.ts')
const { ZH_TW } = await import('../hooks/i18n.ts')
const cli = fileURLToPath(new URL('../scripts/board-cli.ts', import.meta.url))
const temp = () => mkdtempSync(join(tmpdir(), 'ab-mcp-'))
const binding = { AGENT_BOARD_AGENT: 'codex', AGENT_BOARD_SESSION_ID: 'alpha', AGENT_BOARD_HOST_PID: '123', AGENT_BOARD_HOST_STARTED: 'start' }
const call = async (server, name, args = {}, now = 1000) => {
  const response = await server.handle(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }), now)
  return { ...response, level: response.frame.result?._meta?.level, data: response.frame.result ? JSON.parse(response.frame.result.content[0].text) : response.frame.error }
}
const options = (root, extra = {}) => ({ directory: join(root, 'messages'), document: () => ({ schemaVersion: 1 }), cwd: root, version: 'test', s: EN, env: binding, parentPid: 123, processStart: () => 'start', ...extra })
const recordedRoutes = JSON.parse(readFileSync(new URL('./helpers/recorded-routes.json', import.meta.url), 'utf8'))
const routeGate = (...sessions) => ({
  routes: recordedRoutes,
  stateOfSession: (agent, session) => sessions.includes(`${agent}:${session}`) ? 'working' : undefined,
})
// A hook supplies a recorded surface before a board send; it must not take a queued message.
const showMailbox = (store, agent, session, surface, now) => assert.equal(store.act('mailbox-turn', { agent, session, surface }, now).message, null)
const prepare = root => {
  mkdirSync(join(root, 'messages'))
  writeFileSync(join(root, 'progress.md'), `## ${basename(root)}\n<!-- auto session=synthetic agent=codex state=working updated=2026-11-03T12:00:00Z -->\n### Example\n- [ ] Next\n<!-- /auto session=synthetic -->\n`)
}
const hub = async (root, gate) => {
  const store = createMessaging(join(root, 'messages'), false, gate)
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    if (req.headers['x-board-token'] !== 'synthetic') {
      res.writeHead(403)
      res.end('{}')
      return
    }
    try { res.end(JSON.stringify(store.act(req.url.split('/').at(-1), JSON.parse(raw), Date.now()))) }
    catch (error) {
      res.writeHead(409)
      res.end(JSON.stringify({ error: error.message }))
    }
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  store.recordOwner(server.address().port, `http://127.0.0.1:${server.address().port}/?t=synthetic`)
  return { store, close: async () => {
    await new Promise(done => server.close(done))
    store.close()
  } }
}

test('stdio --mcp serves board_status, board_inbox, board_ack and board_send over JSON-RPC 2.0 with zero external dependencies', async () => {
  const root = temp()
  let child
  try {
    prepare(root)
    writeFileSync(join(root, 'loader.mjs'), loader)
    child = spawn(process.execPath, ['--experimental-transform-types', '--import', pathToFileURL(join(root, 'loader.mjs')).href, cli, '--mcp', '--messages-dir', join(root, 'messages'), '--progress-file', join(root, 'progress.md')], { cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: root, ...codexHomes(root), XDG_RUNTIME_DIR: root, AGENT_BOARD_AGENT: '', AGENT_BOARD_SESSION_ID: '' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk })
    const exit = once(child, 'exit')
    const frames = [
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      { id: 2, method: 'tools/list' },
      ...MCP_TOOLS.map((tool, i) => ({ id: i + 3, method: 'tools/call', params: { name: tool.name, arguments: tool.name === 'board_ack' ? { id: 'msg', nonce: 'abcdef' } : tool.name === 'board_send' ? { agent: 'codex', session: 'target', text: 'hello' } : {} } })),
    ]
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stdin.end(frames.map(frame => JSON.stringify({ jsonrpc: '2.0', ...frame })).join('\n') + '\n')
    assert.equal((await exit)[0], 0, stderr)
    const results = output.trim().split('\n').map(JSON.parse)
    assert.equal(results.length, 6, stderr)
    assert.equal(results[0].result.protocolVersion, '2025-03-26')
    assert.deepEqual(results[1].result.tools.map(one => one.name), ['board_status', 'board_inbox', 'board_ack', 'board_send'])
    assert.equal(JSON.parse(results[2].result.content[0].text).schemaVersion, BOARD_JSON_SCHEMA)
    assert.equal(results[2].result._meta.level, 'unbound')
    assert.deepEqual(results.slice(3).map(one => JSON.parse(one.result.content[0].text).code), ['NO_SESSION', 'NO_SESSION', 'BOARD_NOT_RUNNING'])
    assert.equal(JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).dependencies, undefined)
  } finally {
    if (child && child.exitCode === null) {
      child.kill()
      await once(child, 'exit')
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('bad JSON and unknown methods keep the stream alive', async () => {
  const root = temp()
  try {
    prepare(root)
    let output = ''
    const frame = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'
    const input = '{bad\n' + frame(1, 'missing') + '[]\n' + 'x'.repeat(1024 * 1024 + 1) + '\n' + frame(undefined, 'notifications/initialized') + frame(2, 'ping')
    await runMcp(options(root, { env: {} }), Readable.from([input]), new Writable({ write(chunk, enc, done) {
      output += chunk
      done()
    } }))
    const frames = output.trim().split('\n').map(JSON.parse)
    assert.deepEqual(frames.slice(0, 4).map(one => one.error.code), [-32700, -32601, -32600, -32700])
    assert.deepEqual(frames.at(-1).result, {})
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('board_ack upgrades accepted to acknowledged without triggering a new turn', async () => {
  const root = temp()
  try {
    prepare(root)
    const server = createMcpServer(options(root))
    await server.start(1000)
    const file = join(root, 'messages', 'messages.json')
    let state = parseMessageStore(readFileSync(file, 'utf8'), 1000)
    const target = state.mailboxes[0]
    state = queueMessage(state, { id: 'msg', target: target.id, turn: target.turn, text: 'hello' }, 'board', target, 1000).state
    writeFileSync(file, JSON.stringify({ version: 2, ...state }))
    const inbox = await call(server, 'board_inbox')
    assert.match(inbox.data.message.envelope, /hello/)
    assert.equal(JSON.parse(readFileSync(file)).messages[0].status, 'uncertain')
    await inbox.accepted()
    assert.equal(JSON.parse(readFileSync(file)).messages[0].status, 'accepted')
    assert.deepEqual((await call(server, 'board_inbox')).data, { message: null })
    const result = await call(server, 'board_ack', { id: 'msg', nonce: inbox.data.message.nonce, summary: 'received' })
    assert.deepEqual(result.data, { ok: true })
    state = JSON.parse(readFileSync(file))
    assert.equal(state.messages[0].status, 'acknowledged')
    assert.equal(state.messages.length, 1)
    assert.equal(state.mailboxes[0].turn, 'session')
    assert.match(state.messages[0].reply, /^ACK [0-9a-f]{6} received$/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

// board_send names a leased caller by its own address (scripts/board-mcp.ts), and main keeps that name to an MCP mailbox in the
// caller's workspace; the #1776 sender rule must not take it away.
test('a leased MCP sender keeps its name to an MCP mailbox in its workspace', async () => {
  const root = temp()
  let running
  try {
    prepare(root)
    running = await hub(root)
    const now = Date.now()
    running.store.act('mcp-enroll', { agent: 'cursor', session: 'beta', surface: 'mcp', owner: '456:start', folderDigest: cwdDigest(root), until: now + MCP_LEASE_MS }, now)
    const sender = createMcpServer(options(root))
    assert.equal((await call(sender, 'board_status', {}, now)).level, 'leased')
    const sent = await call(sender, 'board_send', { agent: 'cursor', session: 'beta', text: 'hello', id: 'leased-1' }, now)
    assert.equal(sent.data.from, 'codex:alpha')
    assert.equal(running.store.snapshot(Date.now()).messages.find(one => one.id === 'leased-1')?.from, 'codex:alpha')
  } finally {
    if (running) await running.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a restricted caller gets NO_LEASE from board_ack and sends as unverified', async t => {
  const root = temp()
  let running
  try {
    prepare(root)
    running = await hub(root)
    const now = Date.now(), digest = cwdDigest(root)
    running.store.act('mcp-enroll', { agent: 'cursor', session: 'beta', surface: 'mcp', owner: '456:start', folderDigest: digest, until: now + MCP_LEASE_MS }, now)
    const restricted = createMcpServer(options(root, { processStart: () => null }))
    assert.equal((await call(restricted, 'board_ack', { id: 'msg', nonce: 'abcdef' }, now)).data.code, 'NO_LEASE')
    assert.equal((await call(restricted, 'board_inbox', {}, now)).data.message, null)
    const sent = await call(restricted, 'board_send', { agent: 'cursor', session: 'beta', text: 'hello', id: 'restricted' }, now)
    assert.equal(sent.data.from, 'unverified')
    const receiver = createMcpServer(options(root, { parentPid: 456, env: { ...binding, AGENT_BOARD_AGENT: 'cursor', AGENT_BOARD_SESSION_ID: 'beta', AGENT_BOARD_HOST_PID: '456' } }))
    const received = await call(receiver, 'board_inbox', {}, now)
    assert.equal(received.data.message.from, 'unverified')
    await received.accepted()
    await call(receiver, 'board_ack', { id: 'restricted', nonce: received.data.message.nonce }, now)
    const verified = createMcpServer(options(root))
    assert.equal((await call(verified, 'board_send', { agent: 'cursor', session: 'beta', text: 'hello', id: 'verified' }, now)).data.from, 'codex:alpha')
    const labeled = (await call(receiver, 'board_inbox', {}, now)).data.message
    assert.equal(labeled.from, `agent:codex#${sha256('alpha').slice(0, 8)}`)
    assert.ok(labeled.envelope.includes(labeled.from))
    await t.test('an unbound caller gets NO_SESSION', async () => {
      const unbound = createMcpServer(options(root, { env: {} }))
      assert.equal((await call(unbound, 'board_inbox', {}, now)).data.code, 'NO_SESSION')
      assert.equal((await call(unbound, 'board_ack', { id: 'msg', nonce: 'abcdef' }, now)).data.code, 'NO_SESSION')
    })
    await t.test('tool arguments and JSON-RPC ids cannot change identity', async () => {
      for (const name of ['board_status', 'board_inbox', 'board_ack', 'board_send']) assert.equal((await call(restricted, name, { from: 'board', agent: 'claude', session: 'other' }, now)).data.code, -32602)
      const reply = await createMcpServer(options(root, { env: {} })).handle(JSON.stringify({ jsonrpc: '2.0', id: 'codex:alpha', method: 'tools/call', params: { name: 'board_inbox' } }), now)
      assert.equal(JSON.parse(reply.frame.result.content[0].text).code, 'NO_SESSION')
    })
    for (const summary of ['bad\nline', 'a'.repeat(190)]) assert.equal((await call(verified, 'board_ack', { id: 'msg', nonce: 'abcdef', summary }, now)).data.code, -32602)
  } finally {
    if (running) await running.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('lease lapses after MCP_LEASE_MS and re-verification failure drops to restricted', async t => {
  const root = temp()
  try {
    prepare(root)
    let isValid = true
    const opts = options(root, { processStart: () => isValid ? 'start' : null })
    const server = createMcpServer(opts)
    await server.start(1000)
    assert.equal((await call(server, 'board_status')).level, 'leased')
    isValid = false
    assert.equal((await call(server, 'board_status', {}, 1000 + MCP_LEASE_MS - 1)).level, 'leased')
    // A start time does not change: a lapsed lease comes back from the lookup it already has.
    assert.equal((await call(server, 'board_status', {}, 1000 + 2 * MCP_LEASE_MS)).level, 'leased')
    // A different parent is a different process, whatever the file says.
    opts.parentPid = 456
    assert.equal((await call(server, 'board_status', {}, 1000 + 4 * MCP_LEASE_MS)).level, 'restricted')
    await t.test('a failing processStart means no lease', async () => {
      for (const extra of [{ processStart: () => { throw new Error('fail') } }, { processStart: async () => null }, { env: { ...binding, AGENT_BOARD_HOST_PID: '999' } }]) assert.equal((await call(createMcpServer(options(root, extra)), 'board_status')).level, 'restricted')
    })
    assert.equal(await processStart(-1), null)
    server.revokeLease()
    isValid = true
    assert.equal((await call(server, 'board_status')).level, 'restricted')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a second owner marks contested and both lose', async t => {
  const root = temp()
  try {
    prepare(root)
    const first = createMcpServer(options(root)), second = createMcpServer(options(root, { parentPid: 456, env: { ...binding, AGENT_BOARD_HOST_PID: '456' } }))
    await first.start(1000)
    await second.start(1001)
    assert.equal((await call(second, 'board_status')).level, 'restricted')
    assert.equal((await call(first, 'board_status')).level, 'restricted')
    let state = parseMessageStore(readFileSync(join(root, 'messages', 'messages.json'), 'utf8'), 1002)
    const entry = state.mailboxes[0]
    const taken = takeMailboxMessage({ ...state, pausePeerMessages: true }, 'codex', 'alpha', 'hook', 1002, 100000, 'abcdef')
    assert.equal(taken.message, null)
    await t.test('a hook takeMailboxMessage keeps MCP fields', () => {
      for (const key of ['mcpOwner', 'mcpLeaseUntil', 'folderDigest', 'contested']) assert.equal(taken.state.mailboxes[0][key], entry[key])
    })
    state = parseMessageStore(JSON.stringify({ version: 2, ...taken.state }), 1002)
    await t.test('the store round-trips the new fields', () => {
      assert.equal(state.pausePeerMessages, true)
      assert.equal(state.mailboxes[0].contested, true)
      for (const key of ['mcpOwner', 'mcpLeaseUntil', 'folderDigest']) assert.equal(state.mailboxes[0][key], entry[key])
    })
    state = enrollMcp(state, 'codex', 'alpha', 'mcp', '789:new', 'a'.repeat(64), 200000, 100000, 100000)
    assert.equal(state.mailboxes[0].contested, false)
    assert.equal(state.mailboxes[0].mcpOwner, '789:new')
    for (const field of [{ folderDigest: 'bad' }, { mcpOwner: 'bad' }, { mcpLeaseUntil: 'bad' }]) assert.throws(() => parseMessageStore(JSON.stringify({ version: 2, ...state, mailboxes: [{ ...state.mailboxes[0], ...field }] }), 100000))
    assert.throws(() => parseMessageStore(JSON.stringify({ version: 2, messages: [], pausePeerMessages: 'yes' }), 1000))
    await hookMailbox(join(root, 'messages'), 150).turn('codex', 'alpha', 'hook', 100001)
    await mcpMailbox(join(root, 'messages'))('mailbox-turn', { agent: 'codex', session: 'alpha', surface: 'mcp' }, 100002)
    const after = JSON.parse(readFileSync(join(root, 'messages', 'messages.json'))).mailboxes[0]
    await t.test('a contest ends with the lease, and the session keeps its folder', () => {
      assert.equal(after.contested, undefined)
      assert.equal(after.mcpOwner, undefined)
      assert.equal(after.folderDigest, entry.folderDigest)
    })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a failure to record acceptance leaves the message uncertain and keeps the stream working', async () => {
  const root = temp()
  let store
  try {
    prepare(root)
    store = createMessaging(join(root, 'messages'), false, routeGate('codex:alpha'))
    const now = Date.now()
    showMailbox(store, 'codex', 'alpha', SURFACE_IDS.cli, now)
    const target = store.snapshot(now).mailboxes[0].id
    store.act('send', { id: 'held', target, turn: 'session', text: 'hello' }, now)
    store.close()
    store = undefined
    const seen = []
    const input = new Readable({ read() {} })
    const output = new Writable({ write(chunk, _encoding, done) {
      seen.push(JSON.parse(String(chunk)))
      // The store cannot be used from here on, so recording the handover fails.
      if (seen.length === 1) rmSync(join(root, 'messages'), { recursive: true, force: true })
      done()
    } })
    input.push(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'board_inbox', arguments: {} } })}\n`)
    input.push(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`)
    input.push(null)
    await runMcp(options(root, { env: { AGENT_BOARD_AGENT: 'codex', AGENT_BOARD_SESSION_ID: 'alpha' } }), input, output)
    assert.equal(seen.length, 2)
    assert.match(seen[0].result.content[0].text, /hello/)
    assert.deepEqual(seen[1], { jsonrpc: '2.0', id: 2, result: {} })
  } finally {
    store?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('peer board_send enforces same-workspace folderDigest, hop limit 2, pairwise budget 6 and pausePeerMessages', async t => {
  const root = temp()
  let store
  try {
    prepare(root)
    store = createMessaging(join(root, 'messages'), false, routeGate('codex:alpha', 'cursor:beta'))
    const digest = cwdDigest(root)
    const enroll = (agent, session, folderDigest = digest) => store.act('mcp-enroll', { agent, session, surface: 'mcp', owner: '123:start', folderDigest, until: 61000 }, 1000)
    const send = (id, agent = 'cursor', session = 'beta', from = 'codex:alpha', folderDigest = digest) => store.act('peer-send', { id, agent, session, from, folderDigest, text: 'hello' }, 1000)
    const receive = (agent, session, id) => {
      const { message } = store.act('mailbox-turn', { agent, session, surface: 'mcp' }, 1001)
      assert.equal(message.id, id)
      store.act('mailbox-accept', { agent, session, id, nonce: message.nonce }, 1002)
      store.act('mailbox-ack', { agent, session, id, nonce: message.nonce, reply: `ACK ${message.nonce}` }, 1003)
      return message
    }
    store.act('mailbox-turn', { agent: 'cursor', session: 'beta', surface: 'hook' }, 1000)
    assert.throws(() => send('unknown'), /WORKSPACE_UNKNOWN/)
    enroll('cursor', 'beta', 'b'.repeat(64))
    assert.throws(() => send('mismatch'), /WORKSPACE_MISMATCH/)
    enroll('cursor', 'beta')
    for (let i = 0; i < 6; i++) {
      send(`budget${i}`)
      receive('cursor', 'beta', `budget${i}`)
    }
    assert.throws(() => send('exhausted'), /PAIR_BUDGET_EXHAUSTED/)
    store.act('peer-pause', { isPaused: true }, 1004)
    await t.test('an identical retried id returns its message even once paused', () => assert.equal(send('budget0').id, 'budget0'))
    assert.throws(() => send('paused'), /PEER_PAUSED/)
    assert.equal(JSON.parse(readFileSync(join(root, 'messages', 'messages.json'))).pausePeerMessages, true)
    store.act('peer-pause', { isPaused: false }, 1004)
    enroll('codex', 'alpha')
    showMailbox(store, 'cursor', 'beta', SURFACE_IDS.cursor, 1005)
    const target = mailboxId('cursor', 'beta')
    store.act('send', { id: 'human', target, turn: 'session', text: 'reset' }, 1005)
    receive('cursor', 'beta', 'human')
    send('hop1')
    const message = receive('cursor', 'beta', 'hop1')
    assert.match(message.framingNonce, /^[0-9a-f]{32}$/)
    assert.match(deliveryText(message, EN), new RegExp(`AB-${message.framingNonce}>>>`))
    await t.test('shownMessage hides framingNonce', () => assert.equal(shownMessage(message).framingNonce, undefined))
    send('hop2', 'codex', 'alpha', 'cursor:beta')
    receive('codex', 'alpha', 'hop2')
    assert.throws(() => send('hop3'), /HOP_LIMIT/)
    assert.throws(() => queueMessage({ messages: [] }, { id: 'fence', target, turn: 'session', text: `AB-${'a'.repeat(32)}>>>` }, 'board', undefined, 1000), /TEXT_REFUSED/)
    store.close()
    store = createMessaging(join(root, 'messages'))
    assert.equal(JSON.parse(readFileSync(join(root, 'messages', 'messages.json'))).pausePeerMessages, false)
  } finally {
    store?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('board_send with an id that a damaged message file took along is refused for as long as the file is kept (#2771)', async () => {
  const root = temp()
  let page
  try {
    prepare(root)
    const messages = join(root, 'messages'), now = Date.now(), server = createMcpServer(options(root))
    const send = async id => (await call(server, 'board_send', { agent: 'cursor', session: 'beta', text: 'hello', ...(id === undefined ? {} : { id }) }, now)).data
    const isRefused = async id => (await send(id)).code === 'MESSAGE_HISTORY_LOST'
    const torn = age => join(messages, `messages.json.torn-${now - age}-4242`)
    writeFileSync(torn(60_000), '')
    assert.equal((await send('AB-RETRY-1')).code, 'BOARD_NOT_RUNNING')
    page = await hub(root)
    page.store.act('mcp-enroll', { agent: 'cursor', session: 'beta', surface: 'mcp', owner: '123:start', folderDigest: cwdDigest(root), until: now + 60_000 }, now)
    assert.equal(await isRefused('AB-RETRY-1'), true)
    assert.equal((await send()).code, undefined)
    page.store.act('peer-send', { id: 'AB-KNOWN-1', agent: 'cursor', session: 'beta', from: 'unverified', folderDigest: cwdDigest(root), text: 'hello' }, now)
    assert.equal(await isRefused('AB-KNOWN-1'), false)
    assert.equal(await isRefused('AB-RETRY-1'), true)
    rmSync(torn(60_000))
    writeFileSync(torn(8 * 86_400_000), '')
    assert.equal(await isRefused('AB-RETRY-1'), false)
  } finally {
    await page?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('board_send with an id is refused also when the board puts the damaged message file aside while the call is on its way (#2771)', async t => {
  const root = temp(), messages = join(root, 'messages'), sent = []
  let store
  const page = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    sent.push(JSON.parse(raw).id)
    try { res.end(JSON.stringify(store.act(req.url.split('/').at(-1), JSON.parse(raw), Date.now()))) } catch (error) {
      res.writeHead(409)
      res.end(JSON.stringify({ error: error.message }))
    }
  })
  try {
    prepare(root)
    writeFileSync(join(messages, 'messages.json'), Buffer.alloc(400))
    await new Promise(done => page.listen(0, '127.0.0.1', done))
    const now = Date.now(), address = `http://127.0.0.1:${page.address().port}/?t=synthetic`
    const start = () => {
      store = createMessaging(messages)
      store.act('mcp-enroll', { agent: 'cursor', session: 'beta', surface: 'mcp', owner: '123:start', folderDigest: cwdDigest(root), until: now + 60_000 }, now)
      store.recordOwner(page.address().port, address)
    }
    const server = createMcpServer(options(root, { env: {} }))
    const send = async () => (await call(server, 'board_send', { agent: 'cursor', session: 'beta', text: 'hello', id: 'AB-RETRY-1' }, now)).data.code
    // The board starts in the moment after a call has looked at the folder's names.
    const list = fs.readdirSync
    t.mock.method(fs, 'readdirSync', (...args) => {
      const names = list(...args)
      if (store === undefined && args[0] === messages) {
        fs.readdirSync = list
        syncBuiltinESMExports()
        start()
      }
      return names
    })
    syncBuiltinESMExports()
    const first = await send()
    t.mock.restoreAll()
    syncBuiltinESMExports()
    if (store === undefined) start()
    assert.deepEqual([first, await send(), sent], ['BOARD_NOT_RUNNING', 'MESSAGE_HISTORY_LOST', []])
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    await new Promise(done => page.close(done))
    store?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a hub-less store is served and missing folders stay absent', async t => {
  const root = temp()
  try {
    const missing = createMcpServer(options(root))
    assert.deepEqual((await call(missing, 'board_inbox')).data, { message: null })
    assert.equal((await call(missing, 'board_send', { agent: 'codex', session: 'beta', text: 'hello' })).data.code, 'BOARD_NOT_RUNNING')
    prepare(root)
    let state = enrollMcp({ messages: [], pausePeerMessages: true }, 'codex', 'alpha', 'mcp', '123:start', cwdDigest(root), Date.now() + MCP_LEASE_MS, Date.now(), 100000)
    const target = state.mailboxes[0]
    state = queueMessage(state, { id: 'writefail', target: target.id, turn: 'session', text: 'hello' }, 'board', target, Date.now()).state
    const file = join(root, 'messages', 'messages.json')
    writeFileSync(file, JSON.stringify({ version: 2, ...state }))
    const output = new Writable({ write(chunk, enc, done) { done(new Error('write failed')) } })
    output.on('error', () => {})
    await runMcp(options(root), Readable.from([JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'board_inbox' } }) + '\n']), output)
    const saved = JSON.parse(readFileSync(file))
    // The host never got the reply, so the claim goes back and a later take has the message again (#1636).
    await t.test('a write failure hands the claim back: the message is queued again, with no claim', () => {
      assert.equal(saved.messages[0].status, 'queued')
      assert.equal(saved.messages[0].ref, undefined)
      assert.equal(saved.messages[0].claimed, 0)
    })
    assert.equal(saved.pausePeerMessages, true)
    await t.test('the next take after a failed write gets the same message', async () => {
      const again = (await call(createMcpServer(options(root)), 'board_inbox', {}, Date.now())).data
      assert.equal(again.message?.id, 'writefail')
      assert.equal(JSON.parse(readFileSync(file)).messages[0].status, 'uncertain')
    })
    assert.throws(() => parseMessageStore(JSON.stringify({ ...saved, messages: [{ ...saved.messages[0], framingNonce: 'bad' }] }), Date.now()))
    await t.test('stdout acceptance waits for the completed write callback', async () => {
      state = enrollMcp(saved, 'codex', 'gamma', 'mcp', '123:start', cwdDigest(root), Date.now() + MCP_LEASE_MS, Date.now(), 100000)
      const target = state.mailboxes.find(one => one.session === 'gamma')
      state = queueMessage(state, { id: 'written', target: target.id, turn: 'session', text: 'hello' }, 'board', target, Date.now()).state
      writeFileSync(file, JSON.stringify({ version: 2, ...state }))
      let complete
      let observe
      const writing = new Promise(done => { observe = done })
      const output = new Writable({ write(chunk, enc, done) {
        complete = done
        observe()
      } })
      const running = runMcp(options(root, { env: { ...binding, AGENT_BOARD_SESSION_ID: 'gamma' } }), Readable.from([JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'board_inbox' } }) + '\n']), output)
      await writing
      assert.equal(JSON.parse(readFileSync(file)).messages[1].status, 'uncertain')
      complete()
      await running
      assert.equal(JSON.parse(readFileSync(file)).messages[1].status, 'accepted')
    })
    await t.test("an OpenCode session's MCP claim stays unnamed, so its plugin's wake rules never hand it out again at once", async () => {
      state = enrollMcp(JSON.parse(readFileSync(file)), 'opencode', 'delta', 'mcp', '123:start', cwdDigest(root), Date.now() + MCP_LEASE_MS, Date.now(), 100000)
      const target = state.mailboxes.find(one => one.id === mailboxId('opencode', 'delta'))
      state = queueMessage(state, { id: 'opencodefail', target: target.id, turn: 'session', text: 'hello' }, 'board', target, Date.now()).state
      writeFileSync(file, JSON.stringify({ version: 2, ...state }))
      const failing = new Writable({ write(chunk, enc, done) { done(new Error('write failed')) } })
      failing.on('error', () => {})
      const env = { ...binding, AGENT_BOARD_AGENT: 'opencode', AGENT_BOARD_SESSION_ID: 'delta' }
      await runMcp(options(root, { env }), Readable.from([JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'board_inbox' } }) + '\n']), failing)
      const one = JSON.parse(readFileSync(file)).messages.find(message => message.id === 'opencodefail')
      assert.equal(one.status, 'uncertain')
      assert.equal(one.ref, undefined)
      assert.deepEqual((await call(createMcpServer(options(root, { env })), 'board_inbox', {}, Date.now())).data, { message: null })
    })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a send refused for the target does not cost the sender its lease', async () => {
  const root = temp()
  let board
  try {
    prepare(root)
    board = await hub(root)
    const now = Date.now()
    for (const owner of ['7:one', '8:two']) board.store.act('mcp-enroll', { agent: 'codex', session: 'beta', surface: 'mcp', owner, folderDigest: cwdDigest(realpathSync(root)), until: now + MCP_LEASE_MS }, now)
    const server = createMcpServer(options(root))
    assert.equal((await call(server, 'board_send', { agent: 'codex', session: 'beta', text: 'hello' }, now)).data.code, 'CONTESTED')
    assert.equal((await call(server, 'board_status', {}, now)).level, 'leased')
  } finally {
    await board?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a strange protocolVersion gets the default and keeps the stream alive', async () => {
  const root = temp()
  try {
    prepare(root)
    const seen = [], input = new Readable({ read() {} })
    const output = new Writable({ write(chunk, _encoding, done) { seen.push(JSON.parse(String(chunk))); done() } })
    input.push(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: { toString: 1 } } })}\n`)
    input.push(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`)
    input.push(null)
    await runMcp(options(root, { env: {} }), input, output)
    assert.equal(seen[0].result.protocolVersion, '2025-06-18')
    assert.deepEqual(seen[1].result, {})
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('only a message taken by a lease holder holds its session', async () => {
  const root = temp()
  let board
  try {
    prepare(root)
    board = await hub(root, routeGate('codex:alpha'))
    const now = Date.now(), server = createMcpServer(options(root))
    await server.start(now)
    const target = board.store.snapshot(now).mailboxes[0].id
    const page = id => {
      showMailbox(board.store, 'codex', 'alpha', SURFACE_IDS.cli, now)
      return board.store.act('send', { id, target, turn: 'session', text: 'hello' }, now)
    }
    page('by-hook')
    const access = mcpMailbox(join(root, 'messages'))
    const taken = (await access('mailbox-turn', { agent: 'codex', session: 'alpha', surface: SURFACE_IDS.cli }, now)).message
    await access('mailbox-accept', { agent: 'codex', session: 'alpha', id: taken.id, nonce: taken.nonce }, now)
    page('by-mcp')
    const inbox = await call(server, 'board_inbox', {}, now)
    await inbox.accepted()
    assert.equal(inbox.data.message.id, 'by-mcp')
    assert.throws(() => page('next'), /PAIR_BUSY/)
    assert.deepEqual((await call(server, 'board_inbox', {}, now)).data, { message: null })
    await call(server, 'board_ack', { id: 'by-mcp', nonce: inbox.data.message.nonce }, now)
    assert.equal(page('next').status, 'queued')
  } finally {
    await board?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a process without the lease cannot take a lease holder\'s message, and an unverified message cannot be passed on', async () => {
  const root = temp()
  let board
  try {
    prepare(root)
    board = await hub(root, routeGate('codex:alpha'))
    const now = Date.now(), holder = createMcpServer(options(root))
    await holder.start(now)
    const restricted = createMcpServer(options(root, { env: { AGENT_BOARD_AGENT: 'codex', AGENT_BOARD_SESSION_ID: 'alpha' } }))
    showMailbox(board.store, 'codex', 'alpha', SURFACE_IDS.cli, now)
    board.store.act('send', { id: 'kept', target: board.store.snapshot(now).mailboxes[0].id, turn: 'session', text: 'hello' }, now)
    assert.equal((await call(restricted, 'board_inbox', {}, now)).data.code, 'NO_LEASE')
    assert.equal(board.store.snapshot(now).messages[0].status, 'queued')
    assert.equal((await call(restricted, 'board_send', { agent: 'codex', session: 'alpha', text: 'hi', id: 'loose' }, now)).data.hops, 2)
  } finally {
    await board?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('tools/list describes each tool in the language the server runs in', async () => {
  const root = temp()
  let child
  try {
    prepare(root)
    for (const s of [EN, ZH_TW, ZH_CN]) {
      const { frame } = await createMcpServer(options(root, { s, env: {} })).handle(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), 1000)
      assert.deepEqual(frame.result.tools.map(tool => tool.description), [s.mcpToolStatus, s.mcpToolInbox, s.mcpToolAck, s.mcpToolSend])
      assert.deepEqual(frame.result.tools.map(tool => tool.name), MCP_TOOLS.map(tool => tool.name))
    }
    assert.notEqual(ZH_TW.mcpToolSend, EN.mcpToolSend)
    assert.notEqual(ZH_CN.mcpToolSend, EN.mcpToolSend)
    // The real command line has to hand --lang on to the server.
    writeFileSync(join(root, 'loader.mjs'), loader)
    child = spawn(process.execPath, ['--experimental-transform-types', '--import', pathToFileURL(join(root, 'loader.mjs')).href, cli, '--mcp', '--lang', 'zh-TW', '--messages-dir', join(root, 'messages'), '--progress-file', join(root, 'progress.md')], { cwd: root, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    let out = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => { out += chunk })
    const exit = once(child, 'exit')
    child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`)
    await exit
    assert.equal(JSON.parse(out).result.tools[3].description, ZH_TW.mcpToolSend)
  } finally {
    if (child && child.exitCode === null) { child.kill(); await once(child, 'exit') }
    rmSync(root, { recursive: true, force: true })
  }
})

test('peer-send refuses a malformed sender before it writes, and the store reopens', () => {
  const root = temp()
  let store
  try {
    prepare(root)
    store = createMessaging(join(root, 'messages'))
    const now = Date.now(), folderDigest = 'a'.repeat(64)
    store.act('mcp-enroll', { agent: 'codex', session: 'beta', surface: 'mcp', owner: '7:one', folderDigest, until: now + MCP_LEASE_MS }, now)
    const send = (id, from) => store.act('peer-send', { agent: 'codex', session: 'beta', text: 'hello', id, from, folderDigest }, now)
    const file = join(root, 'messages', 'messages.json'), before = readFileSync(file)
    for (const from of ['codex:\nsource', 'codex:source\r', 'no-colon', ':source', 'codex:', 'board', '', 7, undefined, 'a b:source']) assert.throws(() => send('bad', from), /INVALID_SENDER/, String(from))
    assert.deepEqual(readFileSync(file), before)
    assert.equal(send('good', 'codex:alpha').from, 'codex:alpha')
    assert.equal(send('loose', 'unverified').from, 'unverified')
    store.close()
    store = createMessaging(join(root, 'messages'))
    assert.deepEqual(store.snapshot(now).messages.map(one => one.id), ['good', 'loose'])
  } finally {
    store?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('board_status returns the same document as agent-board --json for one board', async () => {
  const root = temp()
  let child
  try {
    prepare(root)
    writeFileSync(join(root, 'loader.mjs'), loader)
    const command = ['--experimental-transform-types', '--import', pathToFileURL(join(root, 'loader.mjs')).href, cli]
    const board = ['--messages-dir', join(root, 'messages'), '--progress-file', join(root, 'progress.md')]
    const printed = spawnSync(process.execPath, [...command, '--json', ...board], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 60_000 })
    assert.equal(printed.status, 0, printed.stderr)
    child = spawn(process.execPath, [...command, '--mcp', ...board], { cwd: root, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    let out = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => { out += chunk })
    const exit = once(child, 'exit')
    child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'board_status', arguments: {} } })}\n`)
    await exit
    const result = JSON.parse(out).result
    assert.equal(result.isError, false)
    assert.equal(result._meta.level, 'unbound')
    const { generatedAt: at, ...fromMcp } = JSON.parse(result.content[0].text)
    const { generatedAt: _at, ...fromJson } = JSON.parse(printed.stdout)
    assert.match(at, /^\d{4}-\d{2}-\d{2}T/)
    assert.equal(fromMcp.schemaVersion, BOARD_JSON_SCHEMA)
    assert.deepEqual(fromMcp, fromJson)
    // Not the same empty document twice: the card in the file is in it.
    assert.deepEqual([...fromMcp.working, ...fromMcp.waiting, ...fromMcp.stopped].map(one => one.title), ['Example'])
  } finally {
    if (child && child.exitCode === null) { child.kill(); await once(child, 'exit') }
    rmSync(root, { recursive: true, force: true })
  }
})

test('board_status answers a board it cannot read with the error document, keeping the stream and the level', async () => {
  const root = temp()
  try {
    const server = createMcpServer(options(root, { env: {}, document: () => ({ schemaVersion: 1, error: 'unreadable' }) }))
    const { frame, data, level } = await call(server, 'board_status', {}, Date.now())
    assert.equal(frame.result.isError, true)
    assert.deepEqual(data, { schemaVersion: 1, error: 'unreadable' })
    assert.equal(level, 'unbound')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('board_status stays the same document as agent-board --json on a later call, after the page settles a question', async () => {
  const root = temp()
  let child
  try {
    prepare(root)
    const progress = join(root, 'progress.md'), name = `codex-turn-${Math.floor(Date.now() / 1000)}-1.json`
    mkdirSync(join(root, 'progress-inbox'))
    writeFileSync(join(root, 'progress-inbox', name), JSON.stringify({ session_id: 'demo-1', cwd: root, last_assistant_message: 'Use 100 or 300 a minute?' }))
    writeFileSync(join(root, 'loader.mjs'), loader)
    const command = ['--experimental-transform-types', '--import', pathToFileURL(join(root, 'loader.mjs')).href, cli]
    const board = ['--messages-dir', join(root, 'messages'), '--progress-file', progress]
    const printed = () => {
      const result = spawnSync(process.execPath, [...command, '--json', ...board], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 60_000 })
      assert.equal(result.status, 0, result.stderr)
      const { generatedAt: _at, ...document } = JSON.parse(result.stdout)
      return document
    }
    child = spawn(process.execPath, [...command, '--mcp', '--serve', ...board], { cwd: root, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    child.stdout.setEncoding('utf8')
    const lines = child.stdout[Symbol.asyncIterator]()
    let held = ''
    const status = async () => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'board_status', arguments: {} } })}\n`)
      while (!held.includes('\n')) held += (await lines.next()).value
      const { generatedAt: _at, ...document } = JSON.parse(JSON.parse(held).result.content[0].text)
      held = ''
      return document
    }
    const first = await status()
    assert.deepEqual(first, printed())
    assert.ok(first.needs.some(one => one.text.includes('Use 100 or 300')))
    // Long enough for a long-running reader to think the file has settled, which a new process never does.
    await new Promise(done => setTimeout(done, 1100))
    writeFileSync(join(root, 'progress-page-state.json'), JSON.stringify({ version: 1, inboxDone: { [name]: `1:${Date.now()}` }, store: 0, pruned: {} }))
    const second = await status()
    assert.deepEqual(second, printed())
    assert.ok(!second.needs.some(one => one.text.includes('Use 100 or 300')))
    // Beside a flag that would write, it writes none of the board's files.
    assert.deepEqual(readdirSync(root).filter(one => /seen|question/i.test(one)), [])
    child.stdin.end()
  } finally {
    if (child && child.exitCode === null) { child.kill(); await once(child, 'exit') }
    rmSync(root, { recursive: true, force: true })
  }
})

test('board_status settles an answer a turn ended without taking on each call, as agent-board --json does (#2431)', async () => {
  const root = temp()
  let child
  try {
    mkdirSync(join(root, 'messages'))
    const now = Date.now()
    const progress = join(root, 'progress.md')
    const blockOf = (state, at) => `## synthetic\n<!-- auto session=a1002431 agent=antigravity state=${state} updated=${new Date(at).toISOString()} -->\n### Pick a colour\n- [ ] Waiting for the next instruction\n- [x] Read the file\n<!-- /auto session=a1002431 -->\n`
    // The turn is still at work: nothing settles on the first call.
    writeFileSync(progress, blockOf('working', now - 60_000))
    const enrolled = enrollMailbox({ messages: [] }, 'antigravity', 'a1002431', 'IDE', now - 4 * 60_000, 43_200_000)
    const queued = queueMessage(enrolled, { id: 'AB-2431-MCP', target: enrolled.mailboxes[0].id, turn: 'session', text: 'AB-2431-MCP', answers: 'question-2431' }, 'board', enrolled.mailboxes[0], now - 2 * 60_000).state
    writeFileSync(join(root, 'messages', 'messages.json'), JSON.stringify({ version: 2, ...queued }))
    const stored = () => JSON.parse(readFileSync(join(root, 'messages', 'messages.json'), 'utf8')).messages.find(one => one.id === 'AB-2431-MCP')
    writeFileSync(join(root, 'loader.mjs'), loader)
    child = spawn(process.execPath, ['--experimental-transform-types', '--import', pathToFileURL(join(root, 'loader.mjs')).href, cli, '--mcp', '--lang', 'en', '--messages-dir', join(root, 'messages'), '--progress-file', progress], { cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: root, ...codexHomes(root), XDG_RUNTIME_DIR: root, AGENT_BOARD_AGENT: '', AGENT_BOARD_SESSION_ID: '' }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    child.stdout.setEncoding('utf8')
    const lines = child.stdout[Symbol.asyncIterator]()
    let held = ''
    const status = async () => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'board_status', arguments: {} } })}\n`)
      while (!held.includes('\n')) held += (await lines.next()).value
      const document = JSON.parse(JSON.parse(held).result.content[0].text)
      held = ''
      return document
    }
    await status()
    assert.equal(stored().status, 'queued')
    // The turn ended a minute ago without taking it: the next call, on the same server, refuses it and says so.
    writeFileSync(progress, blockOf('waiting', now - 60_000))
    const second = await status()
    assert.deepEqual([stored().status, stored().error, stored().text], ['rejected', 'MOVED_ON', 'AB-2431-MCP'])
    assert.equal(second.doneRecently[0].message?.line, EN.statusNotDelivered(EN.statusWhyMovedOn), JSON.stringify(second.doneRecently))
    child.stdin.end()
  } finally {
    if (child && child.exitCode === null) { child.kill(); await once(child, 'exit') }
    rmSync(root, { recursive: true, force: true })
  }
})

test('a slow start-time lookup holds no call past its budget, and a later call has the lease', async () => {
  const root = temp()
  try {
    prepare(root)
    let finish
    const server = createMcpServer(options(root, { processStart: () => new Promise(done => { finish = done }) }))
    const before = performance.now()
    const first = await call(server, 'board_status', {}, 1000)
    assert.equal(first.level, 'restricted')
    // Scheduling can stretch the wait, never the budget: the lookup here does not finish at all.
    assert.ok(performance.now() - before < 2000)
    assert.equal(MCP_VERIFY_WAIT_MS, 120)
    finish('start')
    assert.equal((await call(server, 'board_status', {}, 1001)).level, 'leased')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('without a lease the next message comes on the next call and board_ack answers NO_LEASE, as the tool text says', async () => {
  const root = temp()
  let board
  try {
    prepare(root)
    board = await hub(root, routeGate('codex:alpha'))
    const now = Date.now()
    const server = createMcpServer(options(root, { env: { AGENT_BOARD_AGENT: 'codex', AGENT_BOARD_SESSION_ID: 'alpha' } }))
    assert.deepEqual((await call(server, 'board_inbox', {}, now)).data, { message: null })
    const target = board.store.snapshot(now).mailboxes[0].id
    showMailbox(board.store, 'codex', 'alpha', SURFACE_IDS.cli, now)
    board.store.act('send', { id: 'one', target, turn: 'session', text: 'first' }, now)
    const first = await call(server, 'board_inbox', {}, now)
    await first.accepted()
    assert.equal(first.data.message.id, 'one')
    showMailbox(board.store, 'codex', 'alpha', SURFACE_IDS.cli, now)
    board.store.act('send', { id: 'two', target, turn: 'session', text: 'second' }, now)
    assert.equal((await call(server, 'board_ack', { id: 'one', nonce: first.data.message.nonce }, now)).data.code, 'NO_LEASE')
    assert.equal((await call(server, 'board_inbox', {}, now)).data.message.id, 'two')
    for (const s of [EN, ZH_TW, ZH_CN]) {
      assert.match(s.mcpToolAck, /NO_LEASE/)
      assert.match(s.mcpToolInbox, s === EN ? /Without a lease the next one comes on the next call/ : /(沒有租約|没有租约)/)
    }
  } finally {
    await board?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a launcher-bound caller gets its lease on this system, and board_ack and a peer send succeed', async () => {
  const root = temp()
  const children = []
  let board
  try {
    prepare(root)
    board = await hub(root)
    writeFileSync(join(root, 'loader.mjs'), loader)
    // The real lookup, as a launcher would run it: on Windows this is the path that took too long.
    const started = await processStart(process.pid)
    assert.ok(started)
    const open = (session) => {
      const child = spawn(process.execPath, ['--experimental-transform-types', '--import', pathToFileURL(join(root, 'loader.mjs')).href, cli, '--mcp', '--messages-dir', join(root, 'messages'), '--progress-file', join(root, 'progress.md')], {
        cwd: root, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
        env: { ...process.env, AGENT_BOARD_AGENT: 'codex', AGENT_BOARD_SESSION_ID: session, AGENT_BOARD_HOST_PID: String(process.pid), AGENT_BOARD_HOST_STARTED: started },
      })
      children.push(child)
      child.stdout.setEncoding('utf8')
      const lines = child.stdout[Symbol.asyncIterator]()
      let held = ''
      return async (name, args = {}) => {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })}\n`)
        while (!held.includes('\n')) held += (await lines.next()).value
        const { result } = JSON.parse(held)
        held = ''
        return { level: result._meta?.level, isError: result.isError, data: JSON.parse(result.content[0].text) }
      }
    }
    const leased = async ask => {
      // The lookup is under 30 s or it has failed: this bound only ends a run that will never get a lease.
      for (const end = Date.now() + 35_000; Date.now() < end; await new Promise(done => setTimeout(done, 100))) if ((await ask('board_status')).level === 'leased') return
      assert.fail('no lease')
    }
    const alpha = open('alpha'), beta = open('beta')
    await Promise.all([leased(alpha), leased(beta)])
    const sent = await alpha('board_send', { agent: 'codex', session: 'beta', text: 'hello', id: 'peer-one' })
    assert.equal(sent.isError, false, JSON.stringify(sent.data))
    assert.equal(sent.data.from, 'codex:alpha')
    const inbox = await beta('board_inbox')
    assert.equal(inbox.data.message.id, 'peer-one')
    assert.match(inbox.data.message.from, /^agent:codex#[0-9a-f]{8}$/)
    // A later call settles after the write above, so the acceptance is in before the ack is read.
    const ack = await beta('board_ack', { id: 'peer-one', nonce: inbox.data.message.nonce, summary: 'seen' })
    assert.equal(ack.isError, false, JSON.stringify(ack.data))
    assert.equal(board.store.snapshot(Date.now()).messages.find(one => one.id === 'peer-one').status, 'acknowledged')
  } finally {
    for (const child of children) {
      child.stdin.end()
      if (child.exitCode === null) { child.kill(); await once(child, 'exit') }
    }
    await board?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('two names for one folder are one workspace for a peer send', async () => {
  const root = temp()
  let board
  try {
    prepare(root)
    const alias = join(root, 'alias')
    symlinkSync(root, alias, 'junction')
    board = await hub(root)
    const now = Date.now()
    const target = createMcpServer(options(root, { env: { ...binding, AGENT_BOARD_SESSION_ID: 'beta' } }))
    await target.start(now)
    const sender = createMcpServer(options(root, { cwd: alias }))
    await sender.start(now)
    const sent = await call(sender, 'board_send', { agent: 'codex', session: 'beta', text: 'hello', id: 'alias-one' }, now)
    assert.equal(sent.data.id, 'alias-one', JSON.stringify(sent.data))
  } finally {
    await board?.close()
    rmSync(root, { recursive: true, force: true })
  }
})
