import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bundleFromDir } from '../../scripts/bundle-text.mjs'

// Grok Build's Stop hold (#1404): synthetic sessions, the built board script and an in-process stand-in board, for
// tests/grok-stop-hold.test.mjs and tests/grok-stop-hold-faults.test.mjs (two files keep each under its CI time budget).
export const session = 'synthetic-grok-hold-session'

const importTs = async path => {
  const resolver = registerHooks({ resolve(specifier, context, next) {
    try { return next(specifier, context) } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
      return next(`${specifier}.ts`, context)
    }
  } })
  try { return await import(path) } finally { resolver.deregister() }
}
export const tsMod = {
  ...await importTs('../../scripts/runtime-folder.ts'),
  ...await importTs('../../hooks/hook-messages.ts'),
  ...await importTs('../../hooks/messaging.ts'),
  ...await importTs('../../hooks/hook-safety.ts'),
  ...await importTs('../../scripts/board-messaging.ts'),
  ...await importTs('../../hooks/sha256.ts'),
}
export const sleep = ms => new Promise(done => setTimeout(done, ms))

export const fixture = async fn => {
  const home = mkdtempSync(join(tmpdir(), 'grok-hold-'))
  const servers = [], children = new Set()
  try {
    const root = join(home, '.agent-board')
    const script = join(root, 'agent-board.mjs')
    mkdirSync(root, { recursive: true })
    writeFileSync(script, bundleFromDir(new URL('../..', import.meta.url)))
    const progress = join(root, 'progress.md')
    writeFileSync(progress, '')
    const env = {
      ...process.env, HOME: home, USERPROFILE: home, LANG: 'en', CI: '1', NO_COLOR: '1', AGENT_BOARD_SETUP_COMMAND: '',
      XDG_RUNTIME_DIR: join(home, 'runtime'), LOCALAPPDATA: join(home, 'AppData', 'Local'), APPDATA: join(home, 'AppData', 'Roaming'),
      GROK_HOME: join(home, '.grok'),
    }
    // Grok's list of open windows, as Grok writes it (live): by default this test process stands in for Grok; one entry per
    // pid given, none for null.
    const openWindow = (...pids) => {
      mkdirSync(env.GROK_HOME, { recursive: true })
      const listed = pids.length === 0 ? [process.pid] : pids.filter(pid => pid !== null)
      writeFileSync(join(env.GROK_HOME, 'active_sessions.json'), JSON.stringify(listed.map(pid => ({ session_id: session, pid, cwd: home, opened_at: new Date().toISOString() }))))
    }
    openWindow()
    const directory = tsMod.defaultMessagesDirectory(progress, home, env, process.platform)
    const ownerHash = tsMod.sha256(`grok:${session}`)
    const input = fields => JSON.stringify({ sessionId: session, hook_event_name: 'Stop', reason: 'end_turn', stopHookActive: false, lastAssistantMessage: 'Blue or green?', cwd: home, ...fields })
    const argsFor = (event, deadlineMs) => [script, '--home', home, '--data-dir', root, '--progress-file', progress, '--agent', 'grok', '--agent-status',
      '--state', event === 'UserPromptSubmit' ? 'working' : 'waiting', ...(event === 'StopHold' ? ['--event', 'StopHold'] : []), '--hook-deadline', String(Date.now() + deadlineMs)]
    const run = (event, fields = {}, deadlineMs = 6000, extraEnv = {}) => {
      const child = spawn(process.execPath, argsFor(event, deadlineMs), { cwd: home, env: { ...env, ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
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
        req.on('end', async () => {
          try {
            const body = JSON.parse(text || '{}')
            calls.push(action)
            const override = await opts.onAction?.(action, body)
            if (override) { res.writeHead(override.status, { 'content-type': 'application/json' }); return res.end(JSON.stringify(override.body)) }
            const out = tsMod.mailboxAction(store, action, body, Date.now())
            store = out.state
            // Runs after the board acted and before it answers: where a hook can be killed with the board's change made.
            opts.beforeReply?.(action, out.result)
            res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(out.result))
          } catch (error) { try { res.writeHead(409, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: error.message })) } catch {} }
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
    await fn({ home, root, script, progress, directory, env, ownerHash, run, writeWaitingBlock, startBoard, input, openWindow, children })
  } finally {
    for (const child of children) { try { child.kill('SIGKILL') } catch {} }
    for (const server of servers) { try { await new Promise(resolve => { server.close(resolve); server.closeAllConnections?.() }) } catch {} }
    try { rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) } catch {}
  }
}
// The env for f.run that makes removing one file fail in the board script (tests/helpers/unlink-fails.mjs).
export const unlinkFails = file => ({
  NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import="${new URL('./unlink-fails.mjs', import.meta.url).href}"`.trim(),
  AGENT_BOARD_TEST_UNLINK_FAILS: file,
})
export const claimsFile = f => join(f.root, 'grok-acks', `${f.ownerHash}.json`)
export const savedClaims = f => existsSync(claimsFile(f)) ? JSON.parse(readFileSync(claimsFile(f), 'utf8')).claims : []
// Waits until a hold has looked at the mailbox twice more: it is waiting, with nothing claimed.
export const holding = async (board, timeout = 6000) => {
  const count = () => board.calls.filter(one => one === 'mailbox-turn').length
  const start = count(), until = Date.now() + timeout
  while (count() < start + 2) {
    if (Date.now() > until) throw new Error('the hold never waited')
    await sleep(50)
  }
}
