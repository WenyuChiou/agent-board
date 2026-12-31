import { codexHomes } from './helpers/codex-env.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, test } from 'node:test'

const resolveLocal = (specifier, context, next) => {
  try {
    return next(specifier, context)
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
    return next(`${specifier}.ts`, context)
  }
}
registerHooks({ resolve: resolveLocal })

const { BOARD_SCRIPT } = await import('../hooks/board-script.ts')
const { EN } = await import('../hooks/strings-en.ts')
const { ZH_CN } = await import('../hooks/strings-zh-cn.ts')
const { ZH_TW } = await import('../hooks/i18n.ts')
const { boardScreen, emptyBoardState } = await import('../hooks/board.ts')
const { parseProgress } = await import('../hooks/parse.ts')
const { buildView } = await import('../hooks/view.ts')
const { addressFileName } = await import('../hooks/receiver.ts')
const {
  address,
  claimMessages,
  deliveryText,
  PEER_PAIR_BUDGET,
  queueMessage,
  textHash,
} = await import('../hooks/messaging.ts')
const { enrollMailbox, mailboxId } = await import('../hooks/hook-messages.ts')
const { parseMessageStore } = await import('../hooks/queued-store.ts')
const { createMessaging } = await import('../scripts/board-messaging.ts')
const { folderIdentity } = await import('../scripts/folder-identity.ts')
const { isPrivateDacl, runningAccount } = await import('../scripts/private-folder.ts')
const {
  defaultMessagesDirectory,
  privateRuntimeFolder,
  writePrivateRuntimeFile,
} = await import('../scripts/runtime-folder.ts')

const workspaceDigestOf = dir => {
  const identity = folderIdentity(dir)
  return identity.folderCanonicalDigest ?? identity.folderDigest
}

const recordedRoutes = JSON.parse(readFileSync(new URL('./helpers/recorded-routes.json', import.meta.url), 'utf8'))

const tempRoot = (prefix = 'ab-cli-send-') => mkdtempSync(join(tmpdir(), prefix))

const isoAgo = (now, deltaMs = 60_000) => new Date(now - deltaMs).toISOString()

const autoBlock = ({ agent, session, project, title, dir, updatedIso, state = 'working', step = '- [~] Active check' }) =>
  `## ${project}\n<!-- auto session=${session} agent=${agent} state=${state} updated=${updatedIso}${dir ? ` dir=${dir}` : ''} -->\n### ${title}\n${step}\n<!-- /auto session=${session} -->\n`

let sharedWorkRoot
const getSharedWorkRoot = () => {
  if (!sharedWorkRoot) sharedWorkRoot = tempRoot('ab-cli-shared-')
  return sharedWorkRoot
}

const addressFolderFor = runtimeDir => (
  process.platform === 'win32' ? join(runtimeDir, 'agent-board') : runtimeDir
)

const writeAddressFile = (file, text) => {
  if (process.platform === 'win32') writePrivateRuntimeFile(file, text)
  else writeFileSync(file, text, { mode: 0o600, flag: 'wx' })
}

let sharedRuntimeDir
const getSharedRuntimeDir = () => {
  if (!sharedRuntimeDir) {
    const candidate = join(getSharedWorkRoot(), 'runtime')
    mkdirSync(candidate, { recursive: true, mode: 0o700 })
    const cacheDir = addressFolderFor(candidate)
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
    if (process.platform === 'win32') privateRuntimeFolder(cacheDir)
    else {
      chmodSync(candidate, 0o700)
      chmodSync(cacheDir, 0o700)
    }
    sharedRuntimeDir = candidate
  }
  return sharedRuntimeDir
}

let sharedScriptPath
const getSharedBoardScript = () => {
  if (!sharedScriptPath) {
    sharedScriptPath = join(getSharedWorkRoot(), 'agent-board.mjs')
    writeFileSync(sharedScriptPath, BOARD_SCRIPT)
  }
  return sharedScriptPath
}

after(() => {
  if (sharedWorkRoot) {
    rmSync(sharedWorkRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    sharedWorkRoot = undefined
    sharedRuntimeDir = undefined
    sharedScriptPath = undefined
  }
})

const baseChildEnv = (root, extra = {}, omit = []) => {
  const home = extra.HOME ?? join(root, 'home')
  const runtimeDir = extra.XDG_RUNTIME_DIR ?? sharedRuntimeDir ?? join(root, 'runtime')
  const env = {
    ...process.env,
    AGENT_BOARD_TEST_PID: String(process.pid),
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    ...codexHomes(join(home, '.codex')),
    XDG_RUNTIME_DIR: runtimeDir,
    AGENT_BOARD_AGENT: '',
    AGENT_BOARD_SESSION_ID: '',
    AGENT_BOARD_CONNECTION_ID: '',
    AGENT_BOARD_CONNECTION_SECRET: '',
    AGENT_BOARD_HOST_PID: '',
    AGENT_BOARD_HOST_STARTED: '',
    CODEX_THREAD_ID: '',
    CLAUDE_SESSION_ID: '',
    ...extra,
  }
  for (const key of omit) delete env[key]
  return env
}

const runCli = async (root, cliArgs, { cwd = root, env = {}, omit = [], timeoutMs = 15_000 } = {}) => {
  const scriptPath = getSharedBoardScript()
  const child = spawn(
    process.execPath,
    [scriptPath, ...cliArgs],
    { cwd, env: baseChildEnv(root, env, omit), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  )
  const exited = once(child, 'exit')
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill() } catch {}
    }
  }, timeoutMs)
  try {
    const [status] = await exited
    return { status: status ?? 1, stdout, stderr }
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill() } catch {}
    }
    await exited.catch(() => {})
  }
}

const closeServer = server => (server.listening ? new Promise(done => {
  server.close(() => done())
  server.closeAllConnections?.()
}) : Promise.resolve())

const postJson = async (url, token, action, payload) => {
  const base = new URL(url)
  const res = await fetch(`http://127.0.0.1:${base.port}/api/messages/${action}`, {
    method: 'POST',
    headers: { 'x-board-token': token, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const data = await res.json().catch(() => ({}))
  return { status: res.status, data }
}

const startHub = async (root, {
  progressPath = join(root, 'progress.md'),
  messagesDir = join(root, 'messages'),
  runtimeDir = getSharedRuntimeDir(),
  reportsOf = () => [],
  gate = { routes: recordedRoutes, stateOfSession: () => 'working' },
} = {}) => {
  mkdirSync(messagesDir, { recursive: true })
  const cacheDir = addressFolderFor(runtimeDir)
  const store = createMessaging(messagesDir, false, gate)
  const token = 'test-hub-token'
  const server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.headers['x-board-token'] !== token) {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end('{}')
      return
    }
    if (req.method === 'GET' && reqUrl.pathname === '/api/ping') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ messagesDirectory: messagesDir, pageAgo: null, wantsKeyedPage: false }))
      return
    }
    if (req.method === 'POST' && reqUrl.pathname.startsWith('/api/messages/')) {
      const action = reqUrl.pathname.slice('/api/messages/'.length)
      let raw = ''
      for await (const chunk of req) raw += chunk
      try {
        const body = raw === '' ? {} : JSON.parse(raw)
        const result = store.act(action, body, Date.now(), reportsOf())
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(result))
      } catch (error) {
        res.writeHead(409, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : 'MESSAGE_FAILED' }))
      }
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{}')
  })
  try {
    await new Promise((done, fail) => {
      const onError = error => fail(error)
      server.once('error', onError)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', onError)
        done()
      })
    })
    const { port } = server.address()
    const url = `http://127.0.0.1:${port}/?t=${token}`
    const resolvedProgress = resolve(progressPath)
    const addressFile = join(cacheDir, addressFileName(resolvedProgress))
    writeAddressFile(addressFile, JSON.stringify({ pid: process.pid, port, url, path: resolvedProgress, built: '' }))
    store.recordOwner(port, url)
    return {
      store,
      url,
      token,
      port,
      post: (action, payload) => postJson(url, token, action, payload),
      close: async () => {
        await closeServer(server)
        store.close()
      },
    }
  } catch (error) {
    await closeServer(server).catch(() => {})
    try { store.close() } catch {}
    throw error
  }
}

const waitUntil = async (fn, timeoutMs = 12_000, stepMs = 40) => {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      const result = await fn()
      if (result) return result
    } catch (error) {
      lastError = error
    }
    await new Promise(done => setTimeout(done, stepMs))
  }
  throw lastError ?? new Error('Timed out waiting for condition')
}

const startServeHub = async (root, {
  progressPath = join(root, 'progress.md'),
  messagesDir = join(root, 'messages'),
  runtimeDir = join(root, 'runtime'),
  homeDir = join(root, 'home'),
  lang = 'en',
} = {}) => {
  mkdirSync(messagesDir, { recursive: true })
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') chmodSync(runtimeDir, 0o700)
  mkdirSync(homeDir, { recursive: true })
  const scriptPath = getSharedBoardScript()
  const env = baseChildEnv(root, { HOME: homeDir, USERPROFILE: homeDir, XDG_RUNTIME_DIR: runtimeDir })
  const child = spawn(
    process.execPath,
    [
      scriptPath,
      '--serve-child', '--no-codex-send',
      '--lang', lang,
      '--progress-file', progressPath,
      '--messages-dir', messagesDir,
    ],
    { cwd: dirname(root), env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  )
  const exited = once(child, 'exit').catch(() => {})
  let stderr = ''
  let stdout = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  const addrPath = join(addressFolderFor(runtimeDir), addressFileName(resolve(progressPath)))
  try {
    const info = await waitUntil(async () => {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`--serve-child exited early (${child.exitCode ?? child.signalCode}): ${stderr}\n${stdout}`)
      if (!existsSync(addrPath)) return null
      const parsed = JSON.parse(readFileSync(addrPath, 'utf8'))
      const res = await fetch(`http://127.0.0.1:${parsed.port}/api/ping`, {
        headers: { 'x-board-token': new URL(parsed.url).searchParams.get('t') ?? '' },
        signal: AbortSignal.timeout(1000),
      })
      return res.ok ? parsed : null
    }, 15_000, 50)
    const token = new URL(info.url).searchParams.get('t') ?? ''
    return {
      url: info.url,
      token,
      port: info.port,
      post: (action, payload) => postJson(info.url, token, action, payload),
      close: async () => {
        try {
          await fetch(`http://127.0.0.1:${info.port}/api/close`, {
            method: 'POST',
            headers: { 'x-board-token': token, 'content-type': 'application/json' },
            body: '{}',
            signal: AbortSignal.timeout(3000),
          })
        } catch {}
        if (child.exitCode === null && child.signalCode === null) {
          await Promise.race([exited, new Promise(done => setTimeout(done, 1500))])
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill() } catch {}
          }
          await exited
        }
      },
    }
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill() } catch {}
    }
    await exited
    throw error
  }
}

const registerReceiver = async (hub, { agent, session, dir: _dir, scope = 'session', turn = scope === 'session' ? 'session' : 'turn-1', surface = 'CLI' }) => {
  const res = await hub.post('register', { agent, session, scope, turn, surface, origin: 'local' })
  assert.equal(res.status, 200, JSON.stringify(res.data))
  return res.data
}

const pollAndAck = async (hub, reg, reply = 'Done') => {
  const polled = await hub.post('poll', { connection: reg.id, secret: reg.secret, turn: reg.turn })
  assert.equal(polled.status, 200, JSON.stringify(polled.data))
  for (const msg of polled.data.messages) {
    const acked = await hub.post('receipt', {
      connection: reg.id,
      secret: reg.secret,
      id: msg.id,
      nonce: msg.nonce,
      status: 'acknowledged',
      reply: `ACK ${msg.nonce} ${reply}`,
    })
    assert.equal(acked.status, 200, JSON.stringify(acked.data))
  }
  return polled.data.messages
}

const readDaclSddl = targetDir => {
  const icacls = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe')
  const holder = mkdtempSync(join(dirname(resolve(targetDir)), '.acl-check-'))
  const saved = join(holder, 'dacl.txt')
  try {
    execFileSync(icacls, [resolve(targetDir), '/save', saved, '/L'], { encoding: 'utf8', windowsHide: true })
    const lines = readFileSync(saved).toString('utf16le').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean)
    assert.equal(lines.length, 2, `Unexpected icacls output: ${lines.join(' | ')}`)
    assert.ok(lines[1].startsWith('D:'), `Missing DACL SDDL: ${lines[1]}`)
    return lines[1]
  } finally {
    try { rmSync(holder, { recursive: true, force: true }) } catch {}
  }
}

// Case 1
test('--send delivers as unverified with no task title', async () => {
  const root = tempRoot()
  let hub
  try {
    const ws = join(root, 'workspace')
    mkdirSync(ws, { recursive: true })
    const now = Date.now()
    const progressPath = join(root, 'progress.md')
    writeFileSync(progressPath, [
      autoBlock({ agent: 'claude', session: 'sess-alpha-101', project: 'Alpha', title: 'Secret target title', dir: ws, updatedIso: isoAgo(now, 60_000) }),
      autoBlock({ agent: 'codex', session: 'sess-sender-102', project: 'Alpha', title: 'Secret sender rollout', dir: ws, updatedIso: isoAgo(now, 30_000) }),
    ].join('\n'))
    const reports = [
      { agent: 'claude', session: 'sess-alpha-101', updated: now - 60_000, dir: ws, title: 'Secret target title' },
      { agent: 'codex', session: 'sess-sender-102', updated: now - 30_000, dir: ws, title: 'Secret sender rollout' },
    ]
    hub = await startHub(root, { progressPath, reportsOf: () => reports })
    await registerReceiver(hub, { agent: 'claude', session: 'sess-alpha-101', dir: ws })

    const res = await runCli(root, ['--lang', 'en', '--progress-file', progressPath, '--messages-dir', join(root, 'messages'), '--send', 'claude', 'Please review parser'], { cwd: ws })
    assert.equal(res.status, 0, res.stderr)
    assert.ok(res.stdout.startsWith('Sent to Claude Code · Alpha · '), res.stdout)
    assert.ok(!res.stdout.includes('Secret target title'), res.stdout)
    assert.ok(!res.stdout.includes('Secret sender rollout'), res.stdout)

    const { messages } = hub.store.snapshot(Date.now(), reports)
    assert.equal(messages.length, 1)
    assert.equal(messages[0].from, 'unverified')
    assert.equal(messages[0].senderTitle, undefined)
    const polled = await hub.post('poll', {
      connection: hub.store.snapshot(Date.now(), reports).connections[0].id,
      secret: undefined,
    })
    assert.equal(polled.status, 409)

    const fullMsg = { ...parseMessageStore(readFileSync(join(root, 'messages', 'messages.json'), 'utf8'), Date.now()).messages[0], nonce: 'abc123' }
    const text = deliveryText(fullMsg, EN)
    const lines = text.split('\n')
    assert.equal(lines[0], EN.messagesDeliveryAgent('unverified'))
    assert.equal(lines[2], EN.cliSendNoReplyLoop)
    assert.ok(!text.includes('Secret sender rollout'))
    assert.ok(lines.indexOf(EN.cliSendNoReplyLoop) < lines.findIndex(line => line.startsWith('<<<AB-')))
  } finally {
    if (hub) await hub.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})

// Case 2
test('--send ignores session values in the environment', async () => {
  const root = tempRoot()
  let hub
  try {
    const ws = join(root, 'workspace')
    mkdirSync(ws, { recursive: true })
    const now = Date.now()
    const progressPath = join(root, 'progress.md')
    writeFileSync(progressPath, [
      autoBlock({ agent: 'codex', session: 'sess-env-201', project: 'RepoEnv', title: 'Private sender task', dir: ws, updatedIso: isoAgo(now) }),
      autoBlock({ agent: 'claude', session: 'sess-target-202', project: 'RepoEnv', title: 'Review task', dir: ws, updatedIso: isoAgo(now) }),
    ].join('\n'))
    const reports = [
      { agent: 'codex', session: 'sess-env-201', updated: now - 60_000, dir: ws, title: 'Private sender task' },
      { agent: 'claude', session: 'sess-target-202', updated: now - 60_000, dir: ws, title: 'Review task' },
    ]
    hub = await startHub(root, { progressPath, reportsOf: () => reports })
    const targetReg = await registerReceiver(hub, { agent: 'claude', session: 'sess-target-202', dir: ws })

    const spoofEnv = {
      CODEX_THREAD_ID: 'sess-env-201',
      CLAUDE_SESSION_ID: 'sess-env-201',
      AGENT_BOARD_AGENT: 'codex',
      AGENT_BOARD_SESSION_ID: 'sess-env-201',
      AGENT_BOARD_HOST_PID: String(process.ppid),
      AGENT_BOARD_HOST_STARTED: '999999',
    }
    const enRes = await runCli(root, ['--lang', 'en', '--progress-file', progressPath, '--messages-dir', join(root, 'messages'), '--send', 'claude', 'Spoof check'], { cwd: ws, env: spoofEnv })
    assert.equal(enRes.status, 0, enRes.stderr)
    const polledEn = await pollAndAck(hub, targetReg)
    assert.equal(polledEn.length, 1)
    assert.equal(polledEn[0].text, 'Spoof check')

    const stored = parseMessageStore(readFileSync(join(root, 'messages', 'messages.json'), 'utf8'), Date.now()).messages
    assert.equal(stored.length, 1)
    for (const one of stored) {
      assert.equal(one.from, 'unverified')
      assert.equal(one.senderTitle, undefined)
      const renderedEn = deliveryText({ ...one, nonce: one.nonce || '111aaa' }, EN)
      const renderedTw = deliveryText({ ...one, nonce: one.nonce || '111aaa' }, ZH_TW)
      assert.equal(renderedEn.split('\n')[0], EN.messagesDeliveryAgent('unverified'))
      assert.equal(renderedTw.split('\n')[0], ZH_TW.messagesDeliveryAgent('unverified'))
      assert.ok(!renderedEn.includes('Private sender task'))
    }
  } finally {
    if (hub) await hub.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})

// #1776 round cap: the hub cannot prove who sends a message, so peer-send names a sender only where main did, and a retry of a
// saved id never works the sender out again. Each case below runs in a hub of its own; the sessions a case names are reported
// in one workspace, and a case adds the reports it needs to `reports`.
const PEER_SENDER = 'codex:sess-ps-s'
const withPeerHub = async run => {
  const root = tempRoot()
  let hub
  try {
    const ws = join(root, 'workspace')
    mkdirSync(ws, { recursive: true })
    const reports = []
    const reported = (agent, session, dir = ws) => reports.push({ agent, session, updated: Date.now() - 10_000, dir, title: 'Synthetic' })
    // The sender and a live target are the sessions most cases use; a hook mailbox gets its report in the case that needs one.
    reported('codex', 'sess-ps-s')
    reported('claude', 'sess-ps-t')
    hub = await startHub(root, { reportsOf: () => reports })
    const digest = workspaceDigestOf(ws)
    const fromOf = id => hub.store.snapshot(Date.now(), reports).messages.find(one => one.id === id)?.from
    const storedCount = () => hub.store.snapshot(Date.now(), reports).messages.length
    const enrollMcp = (agent, session) => hub.store.act('mcp-enroll', { agent, session, surface: 'mcp', owner: '123:start', folderDigest: digest, until: Date.now() + 60_000 }, Date.now())
    const send = (id, agent, session, extra = {}) => hub.post('peer-send', { agent, session, text: 'Hi', id, from: PEER_SENDER, folderDigest: digest, ...extra })
    await run({ root, ws, hub, digest, reports, reported, fromOf, storedCount, enrollMcp, send })
  } finally {
    if (hub) await hub.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
}

// Rows 1 and 2
test('peer-send refuses connection credentials and stores nothing', () => withPeerHub(async ({ ws, hub, storedCount, send }) => {
  const sender = await registerReceiver(hub, { agent: 'codex', session: 'sess-ps-s', dir: ws })
  await registerReceiver(hub, { agent: 'claude', session: 'sess-ps-t', dir: ws })
  const credentialed = (id, reg) => send(id, 'claude', 'sess-ps-t', { from: undefined, source: reg.id, secret: reg.secret })
  const alone = await credentialed('creds-alone', sender)
  assert.equal(alone.status, 409, JSON.stringify(alone.data))
  assert.equal(alone.data.error, 'UNKNOWN_FIELD')
  // A second registration of the session makes both connections contested; neither one's credentials send anything either.
  const duplicate = await registerReceiver(hub, { agent: 'codex', session: 'sess-ps-s', dir: ws })
  for (const [id, reg] of [['creds-first', sender], ['creds-second', duplicate]]) {
    const sent = await credentialed(id, reg)
    assert.equal(sent.status, 409, JSON.stringify(sent.data))
    assert.equal(sent.data.error, 'UNKNOWN_FIELD')
  }
  assert.equal(storedCount(), 0)
}))

// Row 3
test('credentials from registering an unconnected session cannot name it as a peer sender', () => withPeerHub(async ({ root, ws, hub, reported, storedCount, send }) => {
  const elsewhere = join(root, 'other-project')
  mkdirSync(elsewhere, { recursive: true })
  reported('codex', 'sess-ps-x', elsewhere)
  const registered = await registerReceiver(hub, { agent: 'codex', session: 'sess-ps-x', dir: elsewhere })
  await registerReceiver(hub, { agent: 'claude', session: 'sess-ps-t', dir: ws })
  const sent = await send('creds-unconnected', 'claude', 'sess-ps-t', { from: undefined, source: registered.id, secret: registered.secret, crossProject: true })
  assert.equal(sent.status, 409, JSON.stringify(sent.data))
  assert.equal(sent.data.error, 'UNKNOWN_FIELD')
  assert.equal(storedCount(), 0)
}))

// Row 4
test('peer-send keeps a named sender only for an MCP mailbox whose own folder digest the caller names', () => withPeerHub(async ({ fromOf, storedCount, enrollMcp, send }) => {
  enrollMcp('cursor', 'sess-ps-m1')
  const named = await send('named-mailbox', 'cursor', 'sess-ps-m1')
  assert.equal(named.status, 200, JSON.stringify(named.data))
  assert.equal(fromOf('named-mailbox'), PEER_SENDER)
  // Another folder's digest is refused before anything is stored.
  const other = await send('other-folder', 'cursor', 'sess-ps-m1', { folderDigest: 'b'.repeat(64) })
  assert.equal(other.status, 409, JSON.stringify(other.data))
  assert.equal(other.data.error, 'WORKSPACE_MISMATCH')
  assert.equal(storedCount(), 1)
}))

// Row 5
test('peer-send to a hook mailbox with no folder digest of its own is stored as unverified', () => withPeerHub(async ({ hub, reported, fromOf, send }) => {
  reported('cursor', 'sess-ps-h1')
  hub.store.act('mailbox-turn', { agent: 'cursor', session: 'sess-ps-h1', surface: 'hook' }, Date.now())
  // The folder a report names may let the message in, but it proves nothing about who sent it.
  const sent = await send('named-hook', 'cursor', 'sess-ps-h1')
  assert.equal(sent.status, 200, JSON.stringify(sent.data))
  assert.equal(fromOf('named-hook'), 'unverified')
  // The hook's next turn takes the message, and what it hands the agent names no sender.
  const taken = hub.store.act('mailbox-turn', { agent: 'cursor', session: 'sess-ps-h1', surface: 'hook' }, Date.now()).message
  assert.equal(taken?.id, 'named-hook')
  assert.equal(taken.from, 'unverified')
  assert.equal(deliveryText(taken, EN).split('\n')[0], EN.messagesDeliveryAgent('unverified'))
  hub.store.act('mailbox-accept', { agent: 'cursor', session: 'sess-ps-h1', id: taken.id, nonce: taken.nonce }, Date.now())
  const stored = hub.store.snapshot(Date.now()).messages.find(one => one.id === 'named-hook')
  assert.deepEqual([stored.status, stored.from], ['accepted', 'unverified'])
}))

// Row 6
test('peer-send to a mailbox whose workspace nothing records is refused', () => withPeerHub(async ({ hub, storedCount, send }) => {
  hub.store.act('mailbox-turn', { agent: 'cursor', session: 'sess-ps-h2', surface: 'hook' }, Date.now())
  const sent = await send('unrecorded-hook', 'cursor', 'sess-ps-h2')
  assert.equal(sent.status, 409, JSON.stringify(sent.data))
  assert.equal(sent.data.error, 'WORKSPACE_UNKNOWN')
  assert.equal(storedCount(), 0)
}))

// Row 7
test('peer-send to a live session stores a named sender as unverified', () => withPeerHub(async ({ ws, hub, fromOf, send }) => {
  await registerReceiver(hub, { agent: 'claude', session: 'sess-ps-t', dir: ws })
  const sent = await send('named-live', 'claude', 'sess-ps-t')
  assert.equal(sent.status, 200, JSON.stringify(sent.data))
  assert.equal(fromOf('named-live'), 'unverified')
}))

// Row 8
test('a cross-project peer-send is stored as unverified', () => withPeerHub(async ({ ws, hub, fromOf, enrollMcp, send }) => {
  await registerReceiver(hub, { agent: 'claude', session: 'sess-ps-t', dir: ws })
  enrollMcp('cursor', 'sess-ps-m2')
  // One target per send: a pair has one open message at a time.
  for (const [id, agent, session] of [['cross-live', 'claude', 'sess-ps-t'], ['cross-mailbox', 'cursor', 'sess-ps-m2']]) {
    const sent = await send(id, agent, session, { crossProject: true })
    assert.equal(sent.status, 200, JSON.stringify(sent.data))
    assert.equal(fromOf(id), 'unverified', id)
  }
}))

// Row 9
test('an exact retry of a saved named peer message before the recipient registers returns its receipt', () => withPeerHub(async ({ fromOf, storedCount, enrollMcp, send }) => {
  enrollMcp('cursor', 'sess-ps-m7')
  const first = await send('retry-unregistered', 'cursor', 'sess-ps-m7')
  assert.equal(first.status, 200, JSON.stringify(first.data))
  assert.equal(fromOf('retry-unregistered'), PEER_SENDER)
  // The recipient has its MCP mailbox and no live connection, before the retry and after it.
  const retry = await send('retry-unregistered', 'cursor', 'sess-ps-m7')
  assert.equal(retry.status, 200, JSON.stringify(retry.data))
  assert.equal(retry.data.id, 'retry-unregistered')
  assert.equal(fromOf('retry-unregistered'), PEER_SENDER)
  assert.equal(storedCount(), 1)
}))

// Row 10
test('an exact retry of a saved peer message returns its receipt after the recipient registers', () => withPeerHub(async ({ ws, hub, fromOf, storedCount, enrollMcp, send }) => {
  enrollMcp('cursor', 'sess-ps-m3')
  const first = await send('retry-registers', 'cursor', 'sess-ps-m3')
  assert.equal(first.status, 200, JSON.stringify(first.data))
  assert.equal(fromOf('retry-registers'), PEER_SENDER)
  await registerReceiver(hub, { agent: 'cursor', session: 'sess-ps-m3', dir: ws })
  const retry = await send('retry-registers', 'cursor', 'sess-ps-m3')
  assert.equal(retry.status, 200, JSON.stringify(retry.data))
  assert.equal(retry.data.id, 'retry-registers')
  assert.equal(fromOf('retry-registers'), PEER_SENDER)
  assert.equal(storedCount(), 1)
}))

// Row 11
test('a retry of a saved unverified message stays unverified when the recipient\'s connection has gone', () => withPeerHub(async ({ ws, hub, fromOf, storedCount, enrollMcp, send }) => {
  enrollMcp('gemini', 'sess-ps-m4')
  const live = await registerReceiver(hub, { agent: 'gemini', session: 'sess-ps-m4', dir: ws })
  const first = await send('retry-gone', 'gemini', 'sess-ps-m4')
  assert.equal(first.status, 200, JSON.stringify(first.data))
  assert.equal(fromOf('retry-gone'), 'unverified')
  await pollAndAck(hub, live)
  const left = await hub.post('disconnect', { connection: live.id, secret: live.secret, turn: live.turn })
  assert.equal(left.status, 200, JSON.stringify(left.data))
  // The session's MCP mailbox now stands alone, and would name the sender; the saved message did not.
  const retry = await send('retry-gone', 'gemini', 'sess-ps-m4')
  assert.equal(retry.status, 200, JSON.stringify(retry.data))
  assert.equal(fromOf('retry-gone'), 'unverified')
  assert.equal(storedCount(), 1)
}))

// Row 12
test('a retry of a saved id that names another sender is refused and the saved sender stays', () => withPeerHub(async ({ fromOf, enrollMcp, send }) => {
  enrollMcp('cursor', 'sess-ps-m5')
  const first = await send('retry-other', 'cursor', 'sess-ps-m5')
  assert.equal(first.status, 200, JSON.stringify(first.data))
  for (const from of ['codex:sess-ps-other', 'unverified']) {
    const retry = await send('retry-other', 'cursor', 'sess-ps-m5', { from })
    assert.equal(retry.status, 409, `${from}: ${JSON.stringify(retry.data)}`)
    assert.equal(retry.data.error, 'ID_CONFLICT')
    assert.equal(fromOf('retry-other'), PEER_SENDER)
  }
}))

// Row 13
test('a retry of a saved unverified message returns its receipt whatever sender it names', () => withPeerHub(async ({ fromOf, storedCount, enrollMcp, send }) => {
  enrollMcp('cursor', 'sess-ps-m6')
  const first = await send('retry-unverified', 'cursor', 'sess-ps-m6', { from: 'unverified' })
  assert.equal(first.status, 200, JSON.stringify(first.data))
  for (const from of [PEER_SENDER, 'codex:sess-ps-other', 'unverified']) {
    const retry = await send('retry-unverified', 'cursor', 'sess-ps-m6', { from })
    assert.equal(retry.status, 200, `${from}: ${JSON.stringify(retry.data)}`)
    assert.equal(fromOf('retry-unverified'), 'unverified')
  }
  assert.equal(storedCount(), 1)
}))

// Row 14
test('--send ignores connection values in the environment', async () => {
  const root = tempRoot()
  let hub
  try {
    const ws = join(root, 'workspace')
    mkdirSync(ws, { recursive: true })
    const now = Date.now()
    const progressPath = join(root, 'progress.md')
    writeFileSync(progressPath, [
      autoBlock({ agent: 'codex', session: 'sess-env-211', project: 'RepoEnv', title: 'Sender task', dir: ws, updatedIso: isoAgo(now) }),
      autoBlock({ agent: 'claude', session: 'sess-env-212', project: 'RepoEnv', title: 'Review task', dir: ws, updatedIso: isoAgo(now) }),
    ].join('\n'))
    const reports = [
      { agent: 'codex', session: 'sess-env-211', updated: now - 60_000, dir: ws, title: 'Sender task' },
      { agent: 'claude', session: 'sess-env-212', updated: now - 60_000, dir: ws, title: 'Review task' },
    ]
    hub = await startHub(root, { progressPath, reportsOf: () => reports })
    const senderReg = await registerReceiver(hub, { agent: 'codex', session: 'sess-env-211', dir: ws })
    const targetReg = await registerReceiver(hub, { agent: 'claude', session: 'sess-env-212', dir: ws })

    const res = await runCli(root, ['--lang', 'en', '--progress-file', progressPath, '--messages-dir', join(root, 'messages'), '--send', 'claude', 'Connection check'], {
      cwd: ws,
      env: { AGENT_BOARD_CONNECTION_ID: senderReg.id, AGENT_BOARD_CONNECTION_SECRET: senderReg.secret },
    })
    assert.equal(res.status, 0, res.stderr)
    const polled = await pollAndAck(hub, targetReg)
    assert.equal(polled.length, 1)
    assert.equal(polled[0].from, 'unverified')
    assert.equal('senderTitle' in polled[0], false)
  } finally {
    if (hub) await hub.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})

// Case 5
test('--send stops at the pair budget and says why', async () => {
  const root = tempRoot()
  let hub
  try {
    const ws = join(root, 'workspace')
    mkdirSync(ws, { recursive: true })
    const now = Date.now()
    const progressPath = join(root, 'progress.md')
    writeFileSync(progressPath, autoBlock({ agent: 'claude', session: 'sess-budget-501', project: 'BudgetRepo', title: 'Receiver', dir: ws, updatedIso: isoAgo(now) }))
    const reports = [{ agent: 'claude', session: 'sess-budget-501', updated: now - 30_000, dir: ws, title: 'Receiver' }]
    hub = await startHub(root, { progressPath, reportsOf: () => reports })
    const targetReg = await registerReceiver(hub, { agent: 'claude', session: 'sess-budget-501', dir: ws })

    const digest = workspaceDigestOf(ws)
    for (let i = 1; i < PEER_PAIR_BUDGET; i++) {
      const seeded = await hub.post('peer-send', {
        agent: 'claude',
        session: 'sess-budget-501',
        text: `Ping ${i}`,
        id: `budget-seed-${i}`,
        from: 'unverified',
        folderDigest: digest,
      })
      assert.equal(seeded.status, 200, JSON.stringify(seeded.data))
      await pollAndAck(hub, targetReg, `Ack ${i}`)
    }
    const lastAllowed = await runCli(root, ['--lang', 'en', '--progress-file', progressPath, '--messages-dir', join(root, 'messages'), '--send', 'claude', `Ping ${PEER_PAIR_BUDGET}`], { cwd: ws })
    assert.equal(lastAllowed.status, 0, lastAllowed.stderr)
    await pollAndAck(hub, targetReg, `Ack ${PEER_PAIR_BUDGET}`)

    const overEn = await runCli(root, ['--lang', 'en', '--progress-file', progressPath, '--messages-dir', join(root, 'messages'), '--send', 'claude', 'Over budget'], { cwd: ws })
    assert.equal(overEn.status, 1)
    assert.equal(overEn.stderr.trim(), EN.cliSendBudget)

    const overTw = await runCli(root, ['--lang', 'zh-TW', '--progress-file', progressPath, '--messages-dir', join(root, 'messages'), '--send', 'claude', 'Over budget TW'], { cwd: ws })
    assert.equal(overTw.status, 1)
    assert.equal(overTw.stderr.trim(), ZH_TW.cliSendBudget)

    // A board-originated message to the session resets the pair budget.
    const boardSend = await hub.post('send', {
      id: 'board-reset-1',
      target: targetReg.id,
      turn: targetReg.turn,
      text: 'Human checkpoint',
    })
    assert.equal(boardSend.status, 200)
    await pollAndAck(hub, targetReg, 'Ack human')

    const afterReset = await runCli(root, ['--lang', 'en', '--progress-file', progressPath, '--messages-dir', join(root, 'messages'), '--send', 'claude', 'Fresh turn'], { cwd: ws })
    assert.equal(afterReset.status, 0, afterReset.stderr)
  } finally {
    if (hub) await hub.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})

// Case 6
test('--message-ack is not a board command', async () => {
  const root = tempRoot()
  try {
    const enAck = await runCli(root, ['--lang', 'en', '--message-ack', 'deadbe', 'Done'])
    assert.equal(enAck.status, 2)
    assert.ok(enAck.stderr.includes(EN.boardUnknownFlag('--message-ack')), enAck.stderr)

    const twAck = await runCli(root, ['--lang', 'zh-TW', '--message-ack', 'deadbe'])
    assert.equal(twAck.status, 2)
    assert.ok(twAck.stderr.includes(ZH_TW.boardUnknownFlag('--message-ack')), twAck.stderr)

    // --send remains the recognized CLI messaging command (fails on base where --send is unknown).
    const enSendMissing = await runCli(root, ['--lang', 'en', '--send'])
    assert.equal(enSendMissing.status, 1)
    assert.equal(enSendMissing.stderr.trim(), EN.cliSendMissingTarget)

    for (const table of [EN, ZH_TW, ZH_CN]) {
      assert.equal('cliSendAckInvalid' in table, false)
      assert.equal('cliSendAckNotFound' in table, false)
      assert.equal('cliSendAcked' in table, false)
      assert.ok(table.localAgentSkill('agent-board').includes('--send'))
      assert.equal(table.localAgentSkill('agent-board').includes('--message-ack'), false)
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})

// Case 7
test('--send lists ambiguous candidates without task titles', async () => {
  const root = tempRoot()
  try {
    const ws = join(root, 'workspace')
    const messagesDir = join(root, 'messages')
    mkdirSync(ws, { recursive: true })
    mkdirSync(messagesDir, { recursive: true })
    const now = Date.now()
    const progressPath = join(root, 'progress.md')
    writeFileSync(progressPath, [
      autoBlock({ agent: 'claude', session: 'sess-cand-701', project: 'AlphaOne', title: 'SecretAlphaTask C:\\Users\\alice\\alpha.ts', dir: ws, updatedIso: isoAgo(now, 60_000) }),
      autoBlock({ agent: 'claude', session: 'sess-cand-702', project: 'GammaTwo', title: 'SecretGammaTask /home/bob/gamma.ts', dir: ws, updatedIso: isoAgo(now, 120_000) }),
      autoBlock({ agent: 'codex', session: 'sess-cand-703', project: 'Build', title: 'SecretBuildTask', dir: ws, updatedIso: isoAgo(now, 30_000) }),
    ].join('\n'))
    let state = { messages: [], mailboxes: [] }
    state = enrollMailbox(state, 'claude', 'sess-cand-701', 'cli', now, 600_000)
    state = enrollMailbox(state, 'claude', 'sess-cand-702', 'cli', now, 600_000)
    state = enrollMailbox(state, 'codex', 'sess-cand-703', 'cli', now, 600_000)
    writeFileSync(join(messagesDir, 'messages.json'), JSON.stringify({ version: 2, ...state }))

    const ambiguous = await runCli(root, ['--lang', 'en', '--progress-file', progressPath, '--messages-dir', messagesDir, '--send', 'claude', 'Check status'], { cwd: ws })
    assert.equal(ambiguous.status, 1)
    assert.ok(ambiguous.stderr.startsWith(EN.cliSendAmbiguous('claude')), ambiguous.stderr)
    assert.ok(ambiguous.stderr.includes('Claude Code · AlphaOne · '), ambiguous.stderr)
    assert.ok(ambiguous.stderr.includes('Claude Code · GammaTwo · '), ambiguous.stderr)
    for (const forbidden of ['SecretAlphaTask', 'SecretGammaTask', 'alpha.ts', 'gamma.ts', 'sess-cand-701', 'sess-cand-702']) {
      assert.equal(ambiguous.stderr.includes(forbidden), false, `Leaked ${forbidden} in: ${ambiguous.stderr}`)
    }

    const exact = await runCli(root, ['--lang', 'en', '--progress-file', progressPath, '--messages-dir', messagesDir, '--send', 'Build', 'Exact match'], { cwd: ws })
    assert.equal(exact.status, 0, exact.stderr)
    assert.ok(exact.stdout.startsWith('Sent to Codex · Build · '), exact.stdout)
    assert.equal(exact.stdout.includes('SecretBuildTask'), false)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})

// Case 8
test('--send still finds a target by a word of its title', async () => {
  const root = tempRoot()
  try {
    const ws = join(root, 'workspace')
    const messagesDir = join(root, 'messages')
    mkdirSync(ws, { recursive: true })
    mkdirSync(messagesDir, { recursive: true })
    const now = Date.now()
    const progressPath = join(root, 'progress.md')
    writeFileSync(progressPath, [
      autoBlock({ agent: 'claude', session: 'sess-word-801', project: 'SharedRepo', title: 'Refactor authentication middleware', dir: ws, updatedIso: isoAgo(now, 60_000) }),
      autoBlock({ agent: 'codex', session: 'sess-word-802', project: 'SharedRepo', title: 'Polish stylesheet layout', dir: ws, updatedIso: isoAgo(now, 120_000) }),
    ].join('\n'))
    let state = { messages: [], mailboxes: [] }
    state = enrollMailbox(state, 'claude', 'sess-word-801', 'cli', now, 600_000)
    state = enrollMailbox(state, 'codex', 'sess-word-802', 'cli', now, 600_000)
    writeFileSync(join(messagesDir, 'messages.json'), JSON.stringify({ version: 2, ...state }))

    const res = await runCli(root, ['--lang', 'en', '--progress-file', progressPath, '--messages-dir', messagesDir, '--send', 'authentication', 'Check JWT'], { cwd: ws })
    assert.equal(res.status, 0, res.stderr)
    assert.ok(res.stdout.startsWith('Sent to Claude Code · SharedRepo · '), res.stdout)
    assert.equal(res.stdout.includes('Refactor authentication middleware'), false)

    const saved = parseMessageStore(readFileSync(join(messagesDir, 'messages.json'), 'utf8'), Date.now()).messages
    assert.equal(saved.length, 1)
    assert.equal(saved[0].to, 'claude:sess-word-801')
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})

// Case 9
test('--send retried with the same --id delivers once', async () => {
  const root = tempRoot()
  let hub
  let lostServer
  try {
    const ws = join(root, 'workspace')
    mkdirSync(ws, { recursive: true })
    const now = Date.now()
    const progressPath = join(root, 'progress.md')
    writeFileSync(progressPath, autoBlock({ agent: 'claude', session: 'sess-idemp-901', project: 'RetryRepo', title: 'Target task', dir: ws, updatedIso: isoAgo(now) }))
    const reports = [{ agent: 'claude', session: 'sess-idemp-901', updated: now - 30_000, dir: ws, title: 'Target task' }]
    hub = await startHub(root, { progressPath, reportsOf: () => reports })
    const targetReg = await registerReceiver(hub, { agent: 'claude', session: 'sess-idemp-901', dir: ws })

    const argsFirst = ['--lang', 'en', '--progress-file', progressPath, '--messages-dir', join(root, 'messages'), '--send', 'claude', 'First delivery', '--id', 'stable-retry-001']
    const first = await runCli(root, argsFirst, { cwd: ws })
    assert.equal(first.status, 0, first.stderr)
    const retry = await runCli(root, argsFirst, { cwd: ws })
    assert.equal(retry.status, 0, retry.stderr)
    assert.equal(hub.store.snapshot(Date.now(), reports).messages.length, 1)

    const conflict = await hub.post('peer-send', {
      agent: 'claude',
      session: 'sess-idemp-901',
      text: 'Different body',
      id: 'stable-retry-001',
      from: 'unverified',
      folderDigest: workspaceDigestOf(ws),
    })
    assert.equal(conflict.status, 409)
    assert.equal(conflict.data.error, 'ID_CONFLICT')

    // Saved --id retries still succeed after the recipient acknowledges and leaves the hub.
    await pollAndAck(hub, targetReg, 'Acked before leaving')
    const left = await hub.post('disconnect', { connection: targetReg.id, secret: targetReg.secret, turn: targetReg.turn })
    assert.equal(left.status, 200)
    assert.equal(hub.store.snapshot(Date.now(), reports).connections.length, 0)

    const afterLeave = await runCli(root, argsFirst, { cwd: ws })
    assert.equal(afterLeave.status, 0, afterLeave.stderr)
    assert.ok(afterLeave.stdout.startsWith('Sent to Claude Code · RetryRepo · '), afterLeave.stdout)
    assert.equal(hub.store.snapshot(Date.now(), reports).messages.length, 1)

    const wrongBodyAfterLeave = await runCli(root, ['--lang', 'en', '--progress-file', progressPath, '--messages-dir', join(root, 'messages'), '--send', 'claude', 'Different body', '--id', 'stable-retry-001'], { cwd: ws })
    assert.equal(wrongBodyAfterLeave.status, 1)
    assert.equal(wrongBodyAfterLeave.stderr.trim(), EN.cliSendRefused('ID_CONFLICT'))

    const wrongTargetAfterLeave = await runCli(root, ['--lang', 'en', '--progress-file', progressPath, '--messages-dir', join(root, 'messages'), '--send', 'codex', 'First delivery', '--id', 'stable-retry-001'], { cwd: ws })
    assert.equal(wrongTargetAfterLeave.status, 1)
    assert.equal(wrongTargetAfterLeave.stderr.trim(), EN.cliSendRefused('ID_CONFLICT'))

    // Offline retries with a saved --id also succeed after the target mailbox expires.
    const expRoot = join(root, 'expired')
    const expProgress = join(expRoot, 'progress.md')
    const expMessages = join(expRoot, 'messages')
    mkdirSync(expMessages, { recursive: true })
    writeFileSync(expProgress, autoBlock({ agent: 'claude', session: 'sess-exp-903', project: 'ExpRepo', title: 'Expired mailbox target', dir: ws, updatedIso: isoAgo(now) }))
    let expState = { messages: [], mailboxes: [] }
    expState = enrollMailbox(expState, 'claude', 'sess-exp-903', 'cli', now, 600_000)
    writeFileSync(join(expMessages, 'messages.json'), JSON.stringify({ version: 2, ...expState }))
    const expArgs = ['--lang', 'en', '--progress-file', expProgress, '--messages-dir', expMessages, '--send', 'claude', 'Offline saved', '--id', 'offline-retry-001']
    const expFirst = await runCli(root, expArgs, { cwd: ws })
    assert.equal(expFirst.status, 0, expFirst.stderr)
    const savedExp = JSON.parse(readFileSync(join(expMessages, 'messages.json'), 'utf8'))
    assert.equal(savedExp.messages.length, 1)
    assert.equal(savedExp.messages[0].id, 'offline-retry-001')
    assert.equal(savedExp.messages[0].from, 'unverified')
    const expiredAt = Date.now() - 10_000
    savedExp.mailboxes = savedExp.mailboxes.map(one => ({ ...one, expires: expiredAt }))
    writeFileSync(join(expMessages, 'messages.json'), JSON.stringify(savedExp))

    const expRetry = await runCli(root, expArgs, { cwd: ws })
    assert.equal(expRetry.status, 0, expRetry.stderr)
    assert.ok(expRetry.stdout.startsWith('Sent to Claude Code · ExpRepo · '), expRetry.stdout)
    const afterExpRetry = JSON.parse(readFileSync(join(expMessages, 'messages.json'), 'utf8'))
    assert.equal(afterExpRetry.messages.length, 1)
    assert.equal(afterExpRetry.messages[0].id, 'offline-retry-001')
    assert.equal(afterExpRetry.messages[0].from, savedExp.messages[0].from)
    assert.equal(afterExpRetry.messages[0].updated, savedExp.messages[0].updated)
    assert.equal(afterExpRetry.mailboxes.length, 1)
    assert.equal(afterExpRetry.mailboxes[0].expires, expiredAt)

    const expWrongBody = await runCli(root, ['--lang', 'en', '--progress-file', expProgress, '--messages-dir', expMessages, '--send', 'claude', 'Tampered', '--id', 'offline-retry-001'], { cwd: ws })
    assert.equal(expWrongBody.status, 1)
    assert.equal(expWrongBody.stderr.trim(), EN.cliSendRefused('ID_CONFLICT'))

    const expWrongTarget = await runCli(root, ['--lang', 'en', '--progress-file', expProgress, '--messages-dir', expMessages, '--send', 'codex', 'Offline saved', '--id', 'offline-retry-001'], { cwd: ws })
    assert.equal(expWrongTarget.status, 1)
    assert.equal(expWrongTarget.stderr.trim(), EN.cliSendRefused('ID_CONFLICT'))
    const afterExpConflict = JSON.parse(readFileSync(join(expMessages, 'messages.json'), 'utf8'))
    assert.equal(afterExpConflict.messages.length, 1)
    assert.equal(afterExpConflict.messages[0].from, savedExp.messages[0].from)
    assert.equal(afterExpConflict.messages[0].updated, savedExp.messages[0].updated)
    assert.equal(afterExpConflict.mailboxes.length, 1)
    assert.equal(afterExpConflict.mailboxes[0].expires, expiredAt)

    // Dropped HTTP response on peer-send reports uncertain status naming the retry --id.
    const lostRoot = join(root, 'lost')
    const lostProgress = join(lostRoot, 'progress.md')
    const lostMessages = join(lostRoot, 'messages')
    const lostRuntime = getSharedRuntimeDir()
    const lostCacheDir = addressFolderFor(lostRuntime)
    mkdirSync(lostMessages, { recursive: true })
    writeFileSync(lostProgress, autoBlock({ agent: 'claude', session: 'sess-lost-902', project: 'LostRepo', title: 'Lost target', dir: ws, updatedIso: isoAgo(now) }))
    let lostState = { messages: [], mailboxes: [] }
    lostState = enrollMailbox(lostState, 'claude', 'sess-lost-902', 'cli', now, 600_000)
    writeFileSync(join(lostMessages, 'messages.json'), JSON.stringify({ version: 2, ...lostState }))
    const lostDigest = workspaceDigestOf(ws)
    lostServer = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (reqUrl.pathname === '/api/ping') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ messagesDirectory: lostMessages, pageAgo: null, wantsKeyedPage: false }))
        return
      }
      if (reqUrl.pathname === '/api/messages/targets') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          connections: [],
          mailboxes: [{ id: mailboxId('claude', 'sess-lost-902'), agent: 'claude', session: 'sess-lost-902', surface: 'cli', turn: 'mailbox', scope: 'mailbox', expires: Date.now() + 600_000, folderDigest: lostDigest }],
        }))
        return
      }
      if (reqUrl.pathname === '/api/messages/peer-send') {
        req.socket.destroy()
        return
      }
      res.writeHead(404).end()
    })
    await new Promise(done => lostServer.listen(0, '127.0.0.1', done))
    const { port: lostPort } = lostServer.address()
    const lostUrl = `http://127.0.0.1:${lostPort}/?t=lost-token`
    const lostLockStore = createMessaging(lostMessages, false)
    try {
      const resolvedLost = resolve(lostProgress)
      writeAddressFile(join(lostCacheDir, addressFileName(resolvedLost)), JSON.stringify({ pid: process.pid, port: lostPort, url: lostUrl, path: resolvedLost, built: '' }))
      lostLockStore.recordOwner(lostPort, lostUrl)
      const lostRes = await runCli(root, ['--lang', 'en', '--progress-file', lostProgress, '--messages-dir', lostMessages, '--send', 'claude', 'Maybe delivered', '--id', 'lost-resp-001'], {
        cwd: ws,
        env: { XDG_RUNTIME_DIR: lostRuntime },
      })
      assert.equal(lostRes.status, 1)
      assert.equal(lostRes.stderr.trim(), EN.cliSendUncertain('lost-resp-001'))
      assert.equal(lostRes.stderr.includes('Not sent'), false)
    } finally {
      lostLockStore.close()
    }
  } finally {
    if (lostServer) await closeServer(lostServer)
    if (hub) await hub.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})

test('--send with the id of a message that went with a damaged message file sends nothing twice (#2771)', async () => {
  const root = tempRoot()
  let hub
  try {
    const ws = join(root, 'workspace'), now = Date.now(), progressPath = join(root, 'progress.md'), session = 'sess-torn-910'
    mkdirSync(ws, { recursive: true })
    writeFileSync(progressPath, autoBlock({ agent: 'claude', session, project: 'TornRepo', title: 'Target task', dir: ws, updatedIso: isoAgo(now) }))
    const reports = [{ agent: 'claude', session, updated: now - 30_000, dir: ws, title: 'Target task' }]
    const send = (...more) => runCli(root, ['--lang', 'en', '--progress-file', progressPath, '--messages-dir', join(root, 'messages'), '--send', 'claude', 'Only once', ...more], { cwd: ws })
    const count = () => hub.store.snapshot(Date.now(), reports).messages.length
    hub = await startHub(root, { progressPath, reportsOf: () => reports })
    const receiver = await registerReceiver(hub, { agent: 'claude', session, dir: ws })
    assert.equal((await send('--id', 'torn-retry-001')).status, 0)
    await pollAndAck(hub, receiver, 'Got it')
    await hub.close()
    const file = join(root, 'messages', 'messages.json')
    writeFileSync(file, Buffer.alloc(readFileSync(file).length))
    rmSync(join(addressFolderFor(getSharedRuntimeDir()), addressFileName(resolve(progressPath))), { force: true })
    hub = await startHub(root, { progressPath, reportsOf: () => reports })
    await registerReceiver(hub, { agent: 'claude', session, dir: ws })
    const retry = await send('--id', 'torn-retry-001')
    assert.equal(retry.status, 1)
    assert.equal(retry.stderr.trim(), EN.cliSendForgotten)
    assert.equal(count(), 0)
    // Without the id it is a new message, and its own id is known from then on.
    const fresh = await send()
    assert.equal(fresh.status, 0, fresh.stderr)
    assert.equal(count(), 1)
    const again = await send('--id', hub.store.snapshot(Date.now(), reports).messages[0].id)
    assert.equal(again.status, 0, again.stderr)
    assert.equal(count(), 1)
  } finally {
    if (hub) await hub.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})

// Case 10
test('--send refuses --id without a value', async () => {
  const root = tempRoot()
  let trackerServer
  let trackerLockStore
  try {
    const messagesDir = join(root, 'messages')
    const runtimeDir = getSharedRuntimeDir()
    const cacheDir = addressFolderFor(runtimeDir)
    const progressPath = join(root, 'progress.md')
    mkdirSync(messagesDir, { recursive: true })
    writeFileSync(progressPath, '## Empty\n')

    let hits = 0
    trackerServer = createServer((_req, res) => {
      hits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    })
    await new Promise(done => trackerServer.listen(0, '127.0.0.1', done))
    const { port } = trackerServer.address()
    const url = `http://127.0.0.1:${port}/?t=no-hit`
    trackerLockStore = createMessaging(messagesDir, false)
    const resolvedProgress = resolve(progressPath)
    writeAddressFile(join(cacheDir, addressFileName(resolvedProgress)), JSON.stringify({ pid: process.pid, port, url, path: resolvedProgress, built: '' }))
    trackerLockStore.recordOwner(port, url)

    const uncreatedDir = join(root, 'must-not-read-or-create')
    const forms = [
      ['--lang', 'en', '--progress-file', progressPath, '--messages-dir', uncreatedDir, '--send', 'codex', 'hello', '--id'],
      ['--lang', 'en', '--progress-file', progressPath, '--messages-dir', uncreatedDir, '--send', 'codex', 'hello', '--id', '--cross-project'],
      ['--lang', 'en', '--progress-file', progressPath, '--messages-dir', uncreatedDir, '--id', '--cross-project'],
      ['--lang', 'en', '--progress-file', progressPath, '--messages-dir', uncreatedDir, '--send', 'codex', 'hello', '--id', 'invalid/id!'],
    ]
    for (const cliArgs of forms) {
      const res = await runCli(root, cliArgs, { env: { XDG_RUNTIME_DIR: runtimeDir } })
      assert.equal(res.status, 1, `Expected exit 1 for ${cliArgs.join(' ')}`)
      assert.equal(res.stdout, '', `Expected empty stdout for ${cliArgs.join(' ')}`)
      assert.equal(res.stderr.trim(), EN.boardUsage.trim())
    }
    assert.equal(hits, 0)
    assert.equal(existsSync(uncreatedDir), false)
  } finally {
    if (trackerLockStore) trackerLockStore.close()
    if (trackerServer) await closeServer(trackerServer)
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})

// Case 11
test('--send offline makes the default message folder private on Windows', { skip: process.platform !== 'win32' }, async () => {
  const root = tempRoot()
  try {
    const homeDir = join(root, 'home')
    const claudeDir = join(homeDir, '.claude')
    const ws = join(root, 'workspace')
    mkdirSync(claudeDir, { recursive: true })
    mkdirSync(ws, { recursive: true })
    const now = Date.now()
    const progressPath = join(claudeDir, 'progress.md')
    writeFileSync(progressPath, autoBlock({ agent: 'claude', session: 'sess-acl-11', project: 'WinAclRepo', title: 'ACL target', dir: ws, updatedIso: isoAgo(now) }))

    const env = baseChildEnv(root, { HOME: homeDir, USERPROFILE: homeDir, CLAUDE_CONFIG_DIR: claudeDir }, ['XDG_RUNTIME_DIR', 'AGENT_BOARD_MESSAGE_FOLDER'])
    const defaultDir = defaultMessagesDirectory(progressPath, homeDir, env, 'win32')
    mkdirSync(defaultDir, { recursive: true })
    let state = { messages: [], mailboxes: [] }
    state = enrollMailbox(state, 'claude', 'sess-acl-11', 'cli', now, 600_000)
    writeFileSync(join(defaultDir, 'messages.json'), JSON.stringify({ version: 2, ...state }))

    const icacls = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe')
    execFileSync(icacls, [defaultDir, '/grant', '*S-1-1-0:(OI)(CI)F', '/L'], { encoding: 'utf8', windowsHide: true })
    const beforeDacl = readDaclSddl(defaultDir)
    assert.ok(beforeDacl.includes('WD'), beforeDacl)

    const res = await runCli(root, ['--lang', 'en', '--progress-file', progressPath, '--send', 'claude', 'Offline private check'], {
      cwd: ws,
      env: { HOME: homeDir, USERPROFILE: homeDir, CLAUDE_CONFIG_DIR: claudeDir },
      omit: ['XDG_RUNTIME_DIR', 'AGENT_BOARD_MESSAGE_FOLDER'],
    })
    assert.equal(res.status, 0, res.stderr)

    const whoami = execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true })
    const acc = runningAccount(whoami, process.env.COMPUTERNAME ?? '', hostname())
    assert.ok(acc, `Could not parse account from whoami: ${whoami}`)
    const afterDacl = readDaclSddl(defaultDir)
    assert.equal(afterDacl.includes('WD'), false, afterDacl)
    assert.equal(isPrivateDacl(afterDacl, acc.sid, acc.own), true, afterDacl)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})

// Case 12
test('--send refuses cross-project agent sends unless --cross-project is given', async () => {
  const root = tempRoot()
  let hub
  try {
    const repoOne = join(root, 'repo-one')
    const repoTwo = join(root, 'repo-two')
    mkdirSync(repoOne, { recursive: true })
    mkdirSync(repoTwo, { recursive: true })
    const now = Date.now()
    const progressPath = join(root, 'progress.md')
    writeFileSync(progressPath, [
      autoBlock({ agent: 'codex', session: 'sess-cp-1', project: 'RepoOne', title: 'Sender', dir: repoOne, updatedIso: isoAgo(now) }),
      autoBlock({ agent: 'claude', session: 'sess-cp-2', project: 'RepoTwo', title: 'Target', dir: repoTwo, updatedIso: isoAgo(now) }),
    ].join('\n'))
    const reports = [
      { agent: 'codex', session: 'sess-cp-1', updated: now - 30_000, dir: repoOne, title: 'Sender' },
      { agent: 'claude', session: 'sess-cp-2', updated: now - 30_000, dir: repoTwo, title: 'Target' },
    ]
    hub = await startHub(root, { progressPath, reportsOf: () => reports })
    const targetReg = await registerReceiver(hub, { agent: 'claude', session: 'sess-cp-2', dir: repoTwo })

    const blocked = await runCli(root, ['--lang', 'en', '--progress-file', progressPath, '--messages-dir', join(root, 'messages'), '--send', 'claude', 'Cross Blocked'], { cwd: repoOne })
    assert.equal(blocked.status, 1)
    assert.equal(blocked.stderr.trim(), EN.cliSendCrossProject)

    const received = []
    const flagAsBody = await runCli(root, ['--lang', 'en', '--progress-file', progressPath, '--messages-dir', join(root, 'messages'), '--send', 'claude', '--json', '--cross-project'], { cwd: repoOne })
    assert.equal(flagAsBody.status, 0, flagAsBody.stderr)
    assert.ok(flagAsBody.stdout.startsWith('Sent to Claude Code · RepoTwo · '), flagAsBody.stdout)
    received.push(...(await pollAndAck(hub, targetReg)).map(one => one.text))

    const dashDashBody = await runCli(root, ['--lang', 'en', '--progress-file', progressPath, '--messages-dir', join(root, 'messages'), '--cross-project', '--send', 'claude', '--', '--json'], { cwd: repoOne })
    assert.equal(dashDashBody.status, 0, dashDashBody.stderr)
    received.push(...(await pollAndAck(hub, targetReg)).map(one => one.text))

    assert.deepEqual(received, ['--json', '--json'])
  } finally {
    if (hub) await hub.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})

// Retained 14
test('terminal print and --chat show the latest message state without exposing session ids or nonces', async () => {
  const root = tempRoot()
  try {
    const ws = join(root, 'workspace')
    const messagesDir = join(root, 'messages')
    mkdirSync(ws, { recursive: true })
    mkdirSync(messagesDir, { recursive: true })
    const now = Date.now()
    const progressPath = join(root, 'progress.md')
    const rows = [
      { agent: 'codex', session: 'sess-leak-sender-0', project: 'ProjFrom', title: 'Sender Task' },
      { agent: 'claude', session: 'sess-leak-q-1', project: 'ProjQueued', title: 'Queued Task' },
      { agent: 'gemini', session: 'sess-leak-a-2', project: 'ProjAccepted', title: 'Accepted Task' },
      { agent: 'cursor', session: 'sess-leak-ok-3', project: 'ProjAcked', title: 'Acked Task' },
      { agent: 'codex', session: 'sess-leak-u-4', project: 'ProjUncertain', title: 'Uncertain Task' },
      { agent: 'claude', session: 'sess-leak-r-5', project: 'ProjRejected', title: 'Rejected Task' },
    ]
    writeFileSync(progressPath, rows.map(r => autoBlock({ ...r, dir: ws, updatedIso: isoAgo(now) })).join('\n'))

    const senderAddr = address('codex', 'sess-leak-sender-0')
    const messages = [
      {
        id: 'st-queued',
        target: 'conn-q',
        turn: 't1',
        from: senderAddr,
        to: address('claude', 'sess-leak-q-1'),
        text: 'queued body',
        hash: textHash('queued body'),
        origin: 'local',
        hops: 1,
        claimed: 0,
        nonce: '',
        framingNonce: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
        status: 'queued',
        updated: now - 10_000,
        reply: '',
        error: '',
      },
      {
        id: 'st-accepted',
        target: 'conn-a',
        turn: 't1',
        from: 'board',
        to: address('gemini', 'sess-leak-a-2'),
        text: 'accepted body',
        hash: textHash('accepted body'),
        origin: 'local',
        hops: 1,
        claimed: now - 9_000,
        nonce: 'aa11bb',
        status: 'accepted',
        updated: now - 8_000,
        reply: '',
        error: '',
      },
      {
        id: 'st-acked',
        target: 'conn-ok',
        turn: 't1',
        from: 'board',
        to: address('cursor', 'sess-leak-ok-3'),
        text: 'acked body',
        hash: textHash('acked body'),
        origin: 'local',
        hops: 1,
        claimed: now - 7_000,
        nonce: 'cc22dd',
        status: 'acknowledged',
        updated: now - 6_000,
        reply: 'Finished check',
        error: '',
      },
      {
        id: 'st-uncertain',
        target: 'conn-u',
        turn: 't1',
        from: 'board',
        to: address('codex', 'sess-leak-u-4'),
        text: 'uncertain body',
        hash: textHash('uncertain body'),
        origin: 'local',
        hops: 1,
        claimed: now - 5_000,
        nonce: 'ee33ff',
        status: 'uncertain',
        updated: now - 4_000,
        reply: '',
        error: 'LOST',
      },
      {
        id: 'st-rejected',
        target: 'conn-r',
        turn: 't1',
        from: 'board',
        to: address('claude', 'sess-leak-r-5'),
        text: 'rejected body',
        hash: textHash('rejected body'),
        origin: 'local',
        hops: 1,
        claimed: 0,
        nonce: '',
        status: 'rejected',
        updated: now - 3_000,
        reply: '',
        error: 'OFFLINE',
      },
    ]
    // Ensure a valid claimMessages reference exists on store types too.
    assert.equal(typeof claimMessages, 'function')
    assert.equal(typeof queueMessage, 'function')
    writeFileSync(join(messagesDir, 'messages.json'), JSON.stringify({ version: 2, messages, mailboxes: [] }))

    const printCapped = await runCli(root, ['--lang', 'en', '--print', '--no-color', '--progress-file', progressPath, '--messages-dir', messagesDir])
    assert.equal(printCapped.status, 0, printCapped.stderr)
    assert.ok(printCapped.stdout.includes(EN.groupMore(1)), printCapped.stdout)
    assert.ok(printCapped.stdout.includes(EN.statusQueued(EN.statusWhenNow)), printCapped.stdout)
    assert.equal(printCapped.stdout.includes('sess-leak-'), false, printCapped.stdout)

    const printRes = await runCli(root, ['--lang', 'en', '--print', '--all', '--no-color', '--progress-file', progressPath, '--messages-dir', messagesDir])
    assert.equal(printRes.status, 0, printRes.stderr)
    const chatRes = await runCli(root, ['--lang', 'en', '--chat', '--no-color', '--progress-file', progressPath, '--messages-dir', messagesDir])
    assert.equal(chatRes.status, 0, chatRes.stderr)

    for (const out of [printRes.stdout, chatRes.stdout]) {
      assert.ok(out.includes('ProjFrom'), out)
      assert.ok(out.includes(EN.statusQueued(EN.statusWhenNow)), out)
      assert.ok(out.includes(EN.statusDelivered('just now')) || /Delivered · \d/.test(out), out)
      assert.ok(out.includes(EN.statusRead('Finished check')), out)
      assert.ok(out.includes(EN.statusUnsure(EN.statusWhyNoAnswer)), out)
      assert.ok(out.includes(EN.statusNotDelivered(EN.statusWhyRefused)), out)
      assert.equal(out.includes(EN.messagesAccepted), false, out)
      for (const secret of ['sess-leak-', 'a1b2c3d4e5f60718293a4b5c6d7e8f90', 'aa11bb', 'cc22dd', 'ee33ff']) {
        assert.equal(out.includes(secret), false, `Exposed ${secret} in:\n${out}`)
      }
    }
    assert.equal(printRes.stdout.split(EN.statusUnsure(EN.statusWhyNoAnswer)).length - 1, 1, printRes.stdout)
    assert.equal(printRes.stdout.split(EN.statusRead('Finished check')).length - 1, 1, printRes.stdout)
    assert.equal(printRes.stdout.split(EN.statusNotDelivered(EN.statusWhyRefused)).length - 1, 1, printRes.stdout)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})

// Retained 15
test('--send matches same-workspace MCP mailbox alongside a live connection and across symlinked paths', async () => {
  const root = tempRoot()
  let hub
  try {
    const homeDir = join(root, 'home')
    const realWs = join(root, 'real-ws')
    const aliasWs = join(root, 'alias-ws')
    const messagesDir = join(root, 'messages')
    const runtimeDir = join(root, 'runtime')
    mkdirSync(realWs, { recursive: true })
    symlinkSync(realWs, aliasWs, process.platform === 'win32' ? 'junction' : 'dir')

    const now = Date.now()
    const progressPath = join(root, 'progress.md')
    writeFileSync(progressPath, [
      autoBlock({ agent: 'gemini', session: 'sess-mcp-15', project: 'SymlinkRepo', title: 'MCP + Live', dir: realWs, updatedIso: isoAgo(now) }),
      autoBlock({ agent: 'codex', session: 'sess-alias-16', project: 'SymlinkRepo', title: 'Alias Cwd', dir: aliasWs, updatedIso: isoAgo(now) }),
    ].join('\n'))

    hub = await startServeHub(root, { progressPath, messagesDir, runtimeDir, homeDir })
    const canonicalDigest = workspaceDigestOf(realpathSync(aliasWs))
    assert.equal(workspaceDigestOf(aliasWs), canonicalDigest)

    const enroll = await hub.post('mcp-enroll', {
      agent: 'gemini',
      session: 'sess-mcp-15',
      surface: 'mcp',
      owner: '12345:133000000000000000',
      folderDigest: canonicalDigest,
      until: Date.now() + 300_000,
    })
    assert.equal(enroll.status, 200, JSON.stringify(enroll.data))
    const liveReg = await registerReceiver(hub, { agent: 'gemini', session: 'sess-mcp-15', dir: realWs, surface: 'ide' })

    const sendRes = await runCli(root, ['--lang', 'en', '--progress-file', progressPath, '--messages-dir', messagesDir, '--send', 'gemini', 'Symlink workspace hello'], {
      cwd: aliasWs,
      env: { HOME: homeDir, USERPROFILE: homeDir, XDG_RUNTIME_DIR: runtimeDir },
    })
    assert.equal(sendRes.status, 0, sendRes.stderr)

    // Live connection is preferred over the co-resident MCP mailbox.
    const livePolled = await pollAndAck(hub, liveReg)
    assert.equal(livePolled.length, 1)
    assert.equal(livePolled[0].text, 'Symlink workspace hello')

    // Offline symlinked --messages-dir must be refused as UNSAFE_MESSAGE_DIRECTORY.
    const unsafeDir = join(root, 'symlink-messages')
    const targetDir = join(root, 'real-offline-messages')
    mkdirSync(targetDir, { recursive: true })
    symlinkSync(targetDir, unsafeDir, process.platform === 'win32' ? 'junction' : 'dir')
    const offlineProgress = join(root, 'offline-sym.md')
    writeFileSync(offlineProgress, autoBlock({ agent: 'codex', session: 'sess-sym-off', project: 'SymOff', title: 'Offline', dir: realWs, updatedIso: isoAgo(now) }))
    const unsafeRes = await runCli(root, ['--lang', 'en', '--progress-file', offlineProgress, '--messages-dir', unsafeDir, '--send', 'codex', 'Refused symlink'], {
      cwd: realWs,
      env: { HOME: homeDir, USERPROFILE: homeDir, XDG_RUNTIME_DIR: runtimeDir },
    })
    assert.equal(unsafeRes.status, 1)
    assert.ok(unsafeRes.stderr.includes('UNSAFE_MESSAGE_DIRECTORY'), unsafeRes.stderr)
  } finally {
    if (hub) await hub.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})

// #1776 review (codex_877, codex_881): a file, folder or project option with no value after it, at any of its places, has no
// value. The board stops with its usage line instead of falling back to the default board, which `--tidy` would then rewrite.
test('a file, folder or project option followed by another option stops with the usage line and leaves the default board as it was', async () => {
  const root = tempRoot()
  try {
    const board = join(root, 'home', '.claude', 'progress.md')
    const prior = join(root, 'prior.md')
    mkdirSync(dirname(board), { recursive: true })
    // A finished block two days old: --tidy archives it, so a run that reached a board would change it.
    const block = `<!-- auto session=a1b2c3d4 agent=codex state=done updated=${new Date(Date.now() - 48 * 3600_000).toISOString()} -->\n### Finished task\n- [x] first step\n<!-- /auto session=a1b2c3d4 -->\n`
    const text = `## Synthetic project\n${block}`
    writeFileSync(board, text)
    writeFileSync(prior, text)
    const forms = [
      ['--lang', 'en', '--progress-file', '--read-trust', '--tidy'],
      ['--lang', 'en', '--progress-file', '--tidy'],
      ['--lang', 'en', '--messages-dir', '--tidy'],
      ['--lang', 'en', '--json', '--days', '7', '--project', '--read-trust'],
      ['--lang', 'en', '--progress-file', prior, '--progress-file', '--read-trust', '--tidy'],
      ['--lang', 'en', '--home', '--tidy'],
      ['--lang', 'en', '--data-dir', '--read-trust', '--tidy'],
      // A hook command's name does not let a board read or a send that runs before it take the default board, and a
      // setup never takes a known option such as -h as its board (#1776 review, codex_883).
      ['--lang', 'en', '--progress-file', '--codex-event', '--json'],
      ['--lang', 'en', '--progress-file', '--report', '--send', 'claude', 'synthetic'],
      ['--lang', 'en', '--codex-setup', '--progress-file', '-h', '--json'],
    ]
    for (const cliArgs of forms) {
      const res = await runCli(root, cliArgs)
      assert.equal(res.status, 1, `exit 1 for ${cliArgs.join(' ')}: ${res.stderr}`)
      assert.equal(res.stdout, '', `no output for ${cliArgs.join(' ')}`)
      assert.equal(res.stderr.trim(), EN.boardUsage.trim(), cliArgs.join(' '))
      for (const path of [board, prior]) assert.equal(readFileSync(path, 'utf8'), text, `${cliArgs.join(' ')} left ${path} as it was`)
    }
    // The control: the same board named with its value is tidied.
    const tidied = await runCli(root, ['--lang', 'en', '--progress-file', prior, '--tidy'])
    assert.equal(tidied.status, 0, tidied.stderr)
    assert.notEqual(readFileSync(prior, 'utf8'), text, 'the control tidied the named board')
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})

// #2034: after an accepted message's receiver disconnects, the terminal board and --chat show Unsure once, never Waiting for a reply.
test("terminal board and --chat show Unsure once after an accepted message's receiver disconnects (#2034)", async () => {
  const root = tempRoot()
  let hub
  try {
    const ws = join(root, 'workspace')
    const messagesDir = join(root, 'messages')
    mkdirSync(ws, { recursive: true })
    const now = Date.now()
    const progressPath = join(root, 'progress.md')
    writeFileSync(progressPath, autoBlock({ agent: 'claude', session: 'sess-disc-2034', project: 'DiscRepo', title: 'Disconnected target', dir: ws, updatedIso: isoAgo(now) }))
    const reports = [{ agent: 'claude', session: 'sess-disc-2034', updated: now - 30_000, dir: ws, title: 'Disconnected target' }]
    hub = await startHub(root, { progressPath, messagesDir, reportsOf: () => reports })
    const targetReg = await registerReceiver(hub, { agent: 'claude', session: 'sess-disc-2034', dir: ws })

    const sendRes = await runCli(root, ['--lang', 'en', '--progress-file', progressPath, '--messages-dir', messagesDir, '--send', 'claude', 'Check connection drop'], { cwd: ws })
    assert.equal(sendRes.status, 0, sendRes.stderr)

    const polled = await hub.post('poll', { connection: targetReg.id, secret: targetReg.secret, turn: targetReg.turn })
    assert.equal(polled.status, 200, JSON.stringify(polled.data))
    assert.equal(polled.data.messages.length, 1)
    const msg = polled.data.messages[0]
    const accepted = await hub.post('receipt', {
      connection: targetReg.id,
      secret: targetReg.secret,
      id: msg.id,
      nonce: msg.nonce,
      status: 'accepted',
    })
    assert.equal(accepted.status, 200, JSON.stringify(accepted.data))

    const disconnected = await hub.post('disconnect', { connection: targetReg.id, secret: targetReg.secret, turn: targetReg.turn })
    assert.equal(disconnected.status, 200, JSON.stringify(disconnected.data))

    const snap = hub.store.snapshot(Date.now(), reports)
    assert.equal(snap.messages.length, 1)
    assert.equal(snap.messages[0].status, 'accepted')
    assert.equal(snap.messages[0].error, 'DISCONNECTED')

    const printRes = await runCli(root, ['--lang', 'en', '--print', '--no-color', '--progress-file', progressPath, '--messages-dir', messagesDir])
    assert.equal(printRes.status, 0, printRes.stderr)
    const chatRes = await runCli(root, ['--lang', 'en', '--chat', '--no-color', '--progress-file', progressPath, '--messages-dir', messagesDir])
    assert.equal(chatRes.status, 0, chatRes.stderr)
    const screenOut = boardScreen(
      buildView(parseProgress(readFileSync(progressPath, 'utf8')), [], null, Date.now(), 0, {}, EN),
      [],
      emptyBoardState,
      EN,
      { width: 100, isColor: false, messaging: snap },
    )

    const expectedUnsure = EN.statusUnsure(EN.statusWhyDelivered)
    for (const [surface, out] of [['--print', printRes.stdout], ['--chat', chatRes.stdout], ['boardScreen', screenOut]]) {
      assert.equal(out.includes(expectedUnsure), true, `${surface} should show "${expectedUnsure}":\n${out}`)
      assert.equal(out.split(expectedUnsure).length - 1, 1, `${surface} should show Unsure line once:\n${out}`)
      assert.equal(out.split('Unsure').length - 1, 1, `${surface} should have no second Unsure beside it:\n${out}`)
      assert.equal(out.includes(EN.messagesAccepted), false, `${surface} should not show Waiting for a reply:\n${out}`)
    }
  } finally {
    if (hub) await hub.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})

// An AI's message to a Claude Code session, with the plugin's own receiver and the real message hub (#2910).
const agentMessages = async run => {
  const { createReceiver } = await import('../hooks/receiver.ts')
  const { RECEIVER_ROUTES } = await import('../hooks/receiver-routes.ts')
  const root = tempRoot('ab-agent-claude-')
  const hub = createMessaging(join(root, 'messages'), false, { routes: RECEIVER_ROUTES, stateOfSession: () => 'idle' })
  const box = { at: Date.parse('2026-12-31T12:00:00Z'), isBusy: false, submitted: [], kept: undefined }
  const load = () => createReceiver({
    session: async () => 'c2910001',
    address: async () => ({ origin: 'http://127.0.0.1:1', token: 'synthetic' }),
    call: async (_, action, body) => {
      try { return { status: 200, json: hub.act(action, body, box.at) } } catch (error) { return { status: 409, json: { error: error.message } } }
    },
    isBusy: () => box.isBusy,
    now: async () => box.at,
    submit: async text => { box.submitted.push(text); return {} },
    load: async () => box.kept,
    save: async state => { box.kept = state },
  })
  let receiver = load()
  const kit = {
    box,
    reload: () => { receiver = load() },
    send: (id, text) => hub.act('peer-send', { agent: 'claude', session: 'c2910001', text, id, from: 'codex:c2910002', crossProject: true }, box.at).status,
    // Every two seconds, as the plugin does.
    tick: async ms => { for (const end = box.at + ms; ;) { box.at = Math.min(end, box.at + 2_000); await receiver.tick(); if (box.at === end) return } },
    of: id => { const { status, error } = hub.snapshot(box.at).messages.find(one => one.id === id); return [status, error ?? ''] },
    // The turn Claude Code starts with the words it was handed, and how it ends.
    turn: async (text, answer, isAborted = false) => {
      box.isBusy = true
      const isDelivery = await receiver.turnStarted(text, 't1')
      box.isBusy = false
      return [isDelivery, (await receiver.turnEnded('t1', answer, isAborted)).isDelivery]
    },
  }
  try { await kit.tick(0); await run(kit) } finally { hub.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) }
}
const ackIn = text => /ACK [0-9a-f]{6}\b/.exec(text)[0]
const givenOnce = async (kit, words) => {
  assert.equal(kit.send('AB-2910-1', words), 'queued')
  await kit.tick(2_000)
  assert.equal(kit.box.submitted.length, 1)
  return kit.box.submitted[0]
}

test('a message of another AI that Claude answers with its ACK line reads as answered, and the next one is taken (#2910)', () => agentMessages(async kit => {
  const text = await givenOnce(kit, 'Is the build green?')
  assert.deepEqual(await kit.turn(text, `${ackIn(text)}\nIt is green.`), [true, true])
  assert.deepEqual(kit.of('AB-2910-1'), ['acknowledged', ''])
  assert.equal(kit.send('AB-2910-2', 'And the docs?'), 'queued')
  await kit.tick(40_000)
  assert.deepEqual(kit.of('AB-2910-1'), ['acknowledged', ''])
  assert.equal(kit.box.submitted.length, 2)
}))

test('a message of another AI whose turn begins after the board gave up waiting for it is still answered by its ACK line (#2910)', () => agentMessages(async kit => {
  const text = await givenOnce(kit, 'Is the build green?')
  await kit.tick(30_000)
  assert.deepEqual(kit.of('AB-2910-1'), ['uncertain', 'DELIVERY_UNCERTAIN'])
  assert.deepEqual(await kit.turn(text, `${ackIn(text)}\nIt is green.`), [true, true])
  assert.deepEqual(kit.of('AB-2910-1'), ['acknowledged', ''])
}))

for (const [how, answer, isAborted, error] of [['without the ACK line', 'It is green.', false, 'ACK_MISSING'], ['until the person stops its turn', 'It is', true, 'TURN_ABORTED']]) {
  test(`a message of another AI that Claude answers ${how} says so when the turn ends, and the next one is taken (#2910)`, () => agentMessages(async kit => {
    const text = await givenOnce(kit, 'Is the build green?')
    assert.deepEqual(await kit.turn(text, answer, isAborted), [true, true])
    assert.deepEqual(kit.of('AB-2910-1'), ['uncertain', error])
    assert.equal(kit.send('AB-2910-2', 'And the docs?'), 'queued')
    await kit.tick(20_000)
    assert.deepEqual(kit.box.submitted.map(one => one.includes('And the docs?')), [false, true])
  }))
}

for (const [which, wait, status] of [['waits for its turn', 0, ['accepted', '']], ['the board gave up waiting for', 30_000, ['uncertain', 'DELIVERY_UNCERTAIN']]]) {
  test(`a typed turn that quotes a marker line or the ACK line, its own too, is not taken for the message of another AI that ${which} (#2910)`, () => agentMessages(async kit => {
    const text = await givenOnce(kit, 'Is the build green?')
    await kit.tick(wait)
    const own = /<<<AB-[0-9a-f]{32}/.exec(text)[0]
    // The hub draws both numbers at random: once in 16 million times the marker's begins with the ACK's, and then it does count.
    const nonce = ackIn(text).slice(4)
    const other = nonce.startsWith('0') ? '1a1b2c' : '0a1b2c'
    const isPlain = !own.startsWith(`<<<AB-${nonce}`)
    const quoted = [`What does ${own} mean?`, `What does this line mean?\n${own}`, `Why ${ackIn(text)}?\n${own}`].filter(() => isPlain)
    for (const typed of [`What does this mean?\n<<<AB-${other}\nhello\nAB-${other}>>>`, `Why did it say ${ackIn(text)}?`, ...quoted]) {
      assert.deepEqual(await kit.turn(typed, 'A marker.'), [false, false])
      assert.deepEqual(kit.of('AB-2910-1'), status)
    }
    assert.deepEqual(await kit.turn(text, `${ackIn(text)}\nIt is green.`), [true, true])
    assert.deepEqual(kit.of('AB-2910-1'), ['acknowledged', ''])
  }))
}

test('a message of another AI whose turn begins after the plugin was loaded again is answered by its ACK line (#2910)', () => agentMessages(async kit => {
  const text = await givenOnce(kit, 'Is the build green?')
  kit.reload()
  assert.deepEqual(await kit.turn(text, `${ackIn(text)}\nIt is green.`), [true, true])
  await kit.tick(2_000)
  assert.deepEqual(kit.of('AB-2910-1'), ['acknowledged', ''])
}))
