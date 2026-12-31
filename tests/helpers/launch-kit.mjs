// Starts the board as a person's command does, without AGENT_BOARD_TEST_PID, for the tests that need what that variable turns
// off (#2619). Every program loads launch-guard.mjs first, so none outlives the test process and none reaches npm.
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const listen = server => new Promise((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', () => done(server.address().port)))

// What the programs hold on to: `address` goes into LAUNCH_GUARD. `programs` are those that said hello, in order, each with
// its arguments and `gone`, which settles once the system has closed its connection. One that `waits` says yes to stays at its
// first line, before any code of its own.
export const guardHost = async (waits = () => false) => {
  const [key, answer] = [randomBytes(16), randomBytes(16)].map(bytes => bytes.toString('hex'))
  const programs = []
  const outside = []
  const wanted = []
  const held = new Set()
  const server = createServer({ allowHalfOpen: true }, socket => {
    let text = ''
    const program = { gone: new Promise(done => { for (const event of ['end', 'close', 'error']) socket.on(event, done) }), end: () => socket.end(), drop: () => socket.destroy() }
    held.add(program)
    program.gone.then(() => { held.delete(program); socket.end() })
    socket.setEncoding('utf8').on('data', chunk => {
      const lines = (text + chunk).split('\n')
      text = lines.pop()
      for (const line of lines) {
        if (!line.startsWith(key)) { program.drop(); return } // not a program of this test
        const said = JSON.parse(line.slice(key.length))
        // Heard first and ended then, so a test that sees the program end finds the address here.
        if (said.outside !== undefined) { outside.push(said.outside); program.end(); continue }
        programs.push(Object.assign(program, said))
        if (!waits(said.args)) socket.write(answer)
        for (const look of wanted) look()
      }
    })
  })
  const port = await listen(server)
  return {
    address: `${port}:${key}:${answer}`,
    programs,
    outside,
    // The first program with this argument, one that is still to come included.
    withArgument: argument => new Promise(done => {
      const look = () => { const found = programs.find(({ args }) => args.includes(argument)); if (found) done(found) }
      wanted.push(look)
      look()
    }),
    // Ends every program and waits until each is gone. One that has not said hello yet has run nothing of its own: it finds
    // nobody to hold on to and ends too. One that lives on is a guard that does not work: it is killed, while its open
    // connection says that its process id is still its own, and the test fails.
    close: async () => {
      const closed = new Promise(done => server.close(done))
      for (const { pid, end, drop } of held) pid === undefined ? drop() : end()
      const late = []
      const limit = setTimeout(() => { for (const { pid, args } of held) { late.push(args.join(' ')); process.kill(pid, 'SIGKILL') } }, 30_000)
      await closed
      clearTimeout(limit)
      if (late.length > 0) throw new Error(`these programs did not end with the test process: ${late.join('; ')}`)
    },
  }
}

// A registry on this computer; `urls` are its requests.
export const registryStub = async () => {
  const urls = []
  const server = createHttpServer((req, res) => {
    urls.push(req.url)
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"version":"999.0.0"}')
  })
  const port = await listen(server)
  return { url: `http://127.0.0.1:${port}`, urls, close: () => new Promise(done => { server.close(done); server.closeAllConnections() }) }
}

// A home with a board and its script. `address` is the file the page server says its address in, `record` the version check's.
// `isChecking`: a check holds its claim from before its request until it has kept the answer.
export const launchHome = boardScript => {
  const root = mkdtempSync(join(tmpdir(), 'board-launch-'))
  const at = (...names) => join(root, ...names)
  for (const name of ['run', 'home', 'tmp']) mkdirSync(at(name), { mode: 0o700 })
  const runtime = process.platform === 'win32' ? at('run', 'agent-board') : at('run')
  mkdirSync(runtime, { recursive: true })
  const progress = at('progress.md')
  writeFileSync(progress, '# Progress\n\n## demo\n\n### A task\n\n- [ ] A step\n')
  const script = at('agent-board.mjs')
  writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path: progress, lang: 'en' })}\n${boardScript}`)
  const stem = join(runtime, `agent-board-${createHash('sha256').update(progress).digest('hex').slice(0, 16)}`)
  // Only what a program needs to run on this computer. With the home, the settings and the temporary folder of its own, no
  // window (SSH_CONNECTION) and no Codex or OpenClaw, a page server meets none of this account's agents or files.
  const machine = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec'].filter(key => process.env[key] !== undefined)
  const env = {
    ...Object.fromEntries(machine.map(key => [key, process.env[key]])),
    HOME: at('home'), USERPROFILE: at('home'), APPDATA: at('home', 'AppData', 'Roaming'), LOCALAPPDATA: at('home', 'AppData', 'Local'),
    XDG_CONFIG_HOME: at('home', '.config'), XDG_DATA_HOME: at('home', '.local', 'share'), XDG_CACHE_HOME: at('home', '.cache'), XDG_RUNTIME_DIR: at('run'),
    TEMP: at('tmp'), TMP: at('tmp'), TMPDIR: at('tmp'),
    CLAUDE_PROGRESS_FILE: '', NO_COLOR: '1', no_proxy: '*', SSH_CONNECTION: 'synthetic', AGENT_BOARD_OPENCLAW_BIN: 'off',
  }
  return { root, script, env, address: `${stem}.json`, record: `${stem}-version-check.json`, isChecking: () => readdirSync(runtime).some(name => name.endsWith('.claim')), remove: () => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) }
}

export const guarded = (env, hosts, registry) => ({
  ...env, npm_config_registry: registry, LAUNCH_GUARD: hosts.join(','), NODE_OPTIONS: `--import=${new URL('./launch-guard.mjs', import.meta.url)}`,
})

// `line`: the first line the program writes; it fails at once when the program cannot start (#2621) or ends without one.
// `ended`: what it left, `error` included. The one that starts a program also ends it, by its handle, after `ms`, as an `error`:
// one that hangs in its own exit has closed the connection of launch-guard.mjs already (#1478).
export const start = (args, options, ms = 75_000) => {
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...options })
  // Not spawn's own `timeout`: when the program cannot start, its timer runs on and holds the test process for that time.
  const limit = setTimeout(() => { left.error = new Error(`still there after ${ms} ms`); child.kill('SIGKILL') }, ms)
  const left = { out: '', err: '' }
  const line = new Promise((done, fail) => {
    child.stdout?.setEncoding('utf8').on('data', text => { left.out += text; if (left.out.includes('\n')) done(left.out.split('\n')[0]) })
    child.stderr?.setEncoding('utf8').on('data', text => { left.err += text })
    child.once('error', fail)
    child.once('close', () => fail(new Error(`the program ended without a line: ${left.err}`)))
  })
  line.catch(() => {})
  const ended = new Promise(done => {
    child.once('error', error => done({ ...left, error }))
    child.once('close', (code, signal) => done({ ...left, code, signal }))
  })
  void ended.then(() => clearTimeout(limit))
  return { child, line, ended }
}
