import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, watch, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { bundleFromDir } from '../scripts/bundle-text.mjs'
import { privateRuntimeFolder, writePrivateRuntimeFile } from '../scripts/runtime-folder.ts'
import { EN } from '../hooks/strings-en.ts'
import { readPrintedLink, withoutSsh } from './helpers/printed-link.mjs'

const repo = fileURLToPath(new URL('..', import.meta.url))
const manifest = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'))

const save = (file, text) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

const makeBox = () => {
  const box = mkdtempSync(join(tmpdir(), 'agent-board-backoff-'))
  const home = join(box, 'home')
  const tmp = join(box, 'tmp')
  for (const dir of [home, tmp]) mkdirSync(dir)
  // Over SSH the launcher prints the forward note before the link (#1283): left out here (#1970).
  const env = {
    ...withoutSsh(process.env),
    HOME: home, USERPROFILE: home, TEMP: tmp, TMP: tmp,
    CLAUDE_PROGRESS_FILE: '', CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CODEX_HOME: join(home, '.codex'), GROK_HOME: join(home, '.grok'), HERMES_HOME: join(home, '.hermes'),
    OPENCLAW_STATE_DIR: join(home, '.openclaw'), DSH_HOME: join(home, '.dsh'),
    XDG_CONFIG_HOME: join(home, '.config'), OPENCODE_CONFIG_DIR: join(home, '.config', 'opencode'),
    XDG_DATA_HOME: join(home, '.local/share'), XDG_STATE_HOME: join(home, '.local/state'),
    XDG_CACHE_HOME: join(home, '.cache'), XDG_RUNTIME_DIR: join(tmp, 'run'),
    APPDATA: join(home, 'AppData/Roaming'), LOCALAPPDATA: join(home, 'AppData/Local'),
    LANG: 'en_US.UTF-8', NO_COLOR: '1', npm_config_update_notifier: 'false',
    AGENT_BOARD_TEST_PID: String(process.pid),
  }
  const cleanup = () => {
    try { rmSync(box, { recursive: true, force: true, maxRetries: 25, retryDelay: 100 }) } catch {}
  }
  return { box, home, tmp, env, cleanup }
}

const asyncFixture = async fn => {
  const f = makeBox()
  try { return await fn(f) }
  finally { f.cleanup() }
}

// The installed package's files: package.json and the files it lists. tests/npm-package.test.mjs checks that `npm pack`
// publishes exactly these, so this test does not start npm itself (#2188: on a loaded Windows runner `npm pack` through
// cmd.exe ran past a minute before the launcher was ever started).
const packedPaths = ['package.json', ...manifest.files]
const packed = f => {
  const pkg = join(f.box, 'package')
  for (const rel of packedPaths) {
    const dest = join(pkg, rel)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(join(repo, rel), dest)
  }
  return pkg
}

// TEMP (#2188): each of the two launcher tests 20 more times on the Windows runner, as #2200 did. Removed by the next commit.
const repeatTemp = (title, ...rest) => {
  test(title, ...rest)
  for (let n = 1; n <= 20; n++) test(`[TEMP repeat ${n}] ${title}`, ...rest)
}

repeatTemp('launcher waits for a slow 0-byte address record after claim backoff and reuses the server without starting a second child', { timeout: 120_000 }, async () => {
  await asyncFixture(async f => {
    const pkg = packed(f)
    const boardScript = join(f.home, '.agent-board/agent-board.mjs')
    const progressPath = join(f.home, '.agent-board/progress.md')
    const prelude = `globalThis.AGENT_BOARD = ${JSON.stringify({ path: progressPath, lang: 'en', codexRoot: dirname(boardScript) })}\n`
    save(boardScript, `${prelude}${bundleFromDir(pkg)}`)
    save(progressPath, '# Progress\n')

    const runDir = join(f.tmp, 'run')
    mkdirSync(runDir, { mode: 0o700 })
    const recordDir = process.platform === 'win32' ? join(runDir, 'agent-board') : runDir
    mkdirSync(recordDir, { mode: 0o700, recursive: true })
    if (process.platform === 'win32') privateRuntimeFolder(recordDir)
    const recordName = `agent-board-${createHash('sha256').update(resolve(progressPath)).digest('hex').slice(0, 16)}.json`
    const recordPath = join(recordDir, recordName)
    const stagedPath = join(recordDir, `staged-${recordName}`)
    const messagesDir = recordPath.replace(/\.json$/, '-messages')
    mkdirSync(messagesDir, { mode: 0o700, recursive: true })
    const rawScript = readFileSync(boardScript, 'utf8')
    const cut = rawScript.indexOf('\n')
    const built = createHash('sha256').update((rawScript.startsWith('globalThis.AGENT_BOARD = ') ? (cut >= 0 ? rawScript.slice(cut + 1) : '') : rawScript).replace(/\r\n/g, '\n')).digest('hex')

    const nonce = randomBytes(16).toString('hex')
    const claimName = `.message-claim-${process.pid}-${nonce}.json`
    writeFileSync(join(messagesDir, claimName), `${JSON.stringify({ version: 1, pid: process.pid, nonce })}\n`, { mode: 0o600 })

    const posts = []
    const linkTokens = []
    let answerPing = false
    const sockets = new Set()
    const fake = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/api/ping') {
        if (!answerPing) return
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ path: resolve(progressPath), built, allowResume: false, codexSend: true, messagesDirectory: resolve(messagesDir) }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/package') {
        let body = ''
        req.on('data', chunk => { body += chunk })
        req.on('end', () => {
          try { posts.push(JSON.parse(body)) } catch { posts.push(null) }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end('{}')
        })
        return
      }
      // #1650: the launcher asks the running board for a one-use link, with the record's token.
      if (req.method === 'POST' && url.pathname === '/api/open-link') {
        linkTokens.push(req.headers['x-board-token'] ?? null)
        req.resume()
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ url: `http://127.0.0.1:${port}/open/slowrecordlink` }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/close') {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end('{}')
        return
      }
      res.writeHead(404)
      res.end()
    })
    fake.on('connection', socket => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    })
    await new Promise(done => fake.listen(0, '127.0.0.1', done))
    const port = fake.address().port
    const fakeUrl = `http://127.0.0.1:${port}/?t=slowrecordtoken`
    const writeRecord = file => {
      const text = JSON.stringify({ pid: 2147483647, port, url: fakeUrl, path: resolve(progressPath), built })
      if (process.platform === 'win32') writePrivateRuntimeFile(file, text)
      else writeFileSync(file, text, { mode: 0o600 })
    }
    const sleep = ms => new Promise(done => setTimeout(done, ms))
    const waitFor = async (check, timeoutMs, what) => {
      const until = Date.now() + timeoutMs
      while (Date.now() < until) {
        if (check()) return
        await sleep(5)
      }
      throw new Error(`timed out waiting for ${what}`)
    }

    const baselineMtime = statSync(messagesDir).mtimeMs
    const childClaimed = () => {
      try {
        if (statSync(messagesDir).mtimeMs !== baselineMtime) return true
        return readdirSync(messagesDir).some(name => name.startsWith('.message-claim-') && name !== claimName)
      } catch { return false }
    }

    let claimCreates = 0
    let watcher = null
    try {
      watcher = watch(messagesDir, (event, filename) => {
        if (event !== 'rename' || typeof filename !== 'string' || !filename.startsWith('.message-claim-') || filename === claimName) return
        try { if (existsSync(join(messagesDir, filename))) claimCreates++ } catch {}
      })
    } catch {}

    let launcher = null
    const runLauncher = () => new Promise((resolvePromise, rejectPromise) => {
      launcher = spawn(process.execPath, [join(pkg, 'bin/agent-board.mjs')], { cwd: f.box, env: { ...f.env, CI: '0' }, windowsHide: true })
      let stdout = ''
      let stderr = ''
      launcher.stdout.setEncoding('utf8')
      launcher.stdout.on('data', chunk => { stdout += chunk })
      launcher.stderr.setEncoding('utf8')
      launcher.stderr.on('data', chunk => { stderr += chunk })
      const timer = setTimeout(() => {
        launcher.kill()
        rejectPromise(new Error(`the launcher did not exit in time: ${stderr}`))
      }, 25000)
      launcher.once('error', error => {
        clearTimeout(timer)
        rejectPromise(error)
      })
      launcher.once('close', code => {
        clearTimeout(timer)
        resolvePromise({ code, stdout, stderr })
      })
    })

    try {
      // Pre-stage a valid private record so atomic rename takes < 1 ms after the slow 0-byte delay.
      writeRecord(stagedPath)
      const before = claimCreates
      const run = runLauncher()
      await waitFor(childClaimed, 15000, 'the launcher child to claim the message store')
      await sleep(500)
      writeRecord(recordPath)
      await waitFor(() => !existsSync(recordPath), 15000, 'the wait loop to delete the address record')
      // Write a 0-byte reservation as writePrivateRuntimeFile does before ACL checks finish, hold it past the 50-200 ms backoff, then publish.
      writeFileSync(recordPath, '', { mode: 0o600 })
      answerPing = true
      await sleep(500)
      renameSync(stagedPath, recordPath)

      const result = await run
      assert.equal(result.code, 0, result.stderr)
      // The reused server's one-use link is printed, never the page's token (#1650).
      readPrintedLink(result, { wordings: [EN.boardPageLink], expected: `http://127.0.0.1:${port}/open/slowrecordlink`, secrets: ['slowrecordtoken'] })
      assert.ok(linkTokens.length >= 1 && linkTokens.every(token => token === 'slowrecordtoken'), JSON.stringify(linkTokens))
      assert.equal(posts.length, 1, JSON.stringify(posts))
      assert.equal(posts[0]?.version, manifest.version)
      assert.ok(claimCreates - before <= 1, `the launcher started ${claimCreates - before} children in the slow 0-byte backoff scenario`)
    } finally {
      if (launcher !== null && launcher.exitCode === null) launcher.kill()
      watcher?.close()
      for (const socket of sockets) socket.destroy()
      await new Promise(done => fake.close(done))
    }
  })
})

// waitForPublishedRecord reads `performance.now` and `setTimeout` at each call, so these cases run it on a clock that
// moves only when it sleeps: what they check is how long it waits by its own clock, which a loaded runner cannot stretch
// (#2188: one 20 ms sleep took over a second on a loaded Windows runner, and a 120 ms wait read as 1455 ms).
const onFakeClock = async run => {
  const real = { now: performance.now, setTimeout: globalThis.setTimeout }
  let now = 1_000
  const sleeps = []
  performance.now = () => now
  globalThis.setTimeout = (done, ms = 0) => {
    sleeps.push(ms)
    now += ms
    return real.setTimeout.call(globalThis, done, 0)
  }
  try { return await run({ started: now, elapsed: () => now - 1_000, sleeps }) }
  finally {
    performance.now = real.now
    globalThis.setTimeout = real.setTimeout
  }
}

test('launcher retries immediately after claim backoff when no address record exists', async () => {
  const { waitForPublishedRecord } = await import('../scripts/backoff-publish.ts')
  await asyncFixture(async f => {
    const missing = join(f.tmp, 'missing-record.json')
    let calls = 0
    await onFakeClock(async ({ started, elapsed, sleeps }) => {
      const found = await waitForPublishedRecord(missing, async () => {
        calls++
        return null
      }, started + 5000, 500, 20)
      assert.equal(found, null)
      assert.equal(calls, 1)
      assert.deepEqual(sleeps, [], `expected immediate return, slept ${JSON.stringify(sleeps)}`)
      assert.equal(elapsed(), 0)
    })
  })
})

repeatTemp('launcher stops waiting after claim backoff when a 0-byte address record stays empty past the publish deadline', async () => {
  const { waitForPublishedRecord } = await import('../scripts/backoff-publish.ts')
  await asyncFixture(async f => {
    const empty = join(f.tmp, 'empty-record.json')
    writeFileSync(empty, '')
    let calls = 0
    await onFakeClock(async ({ started, elapsed, sleeps }) => {
      const found = await waitForPublishedRecord(empty, async () => {
        calls++
        return null
      }, started + 5000, 120, 20)
      assert.equal(found, null)
      assert.equal(calls, 0)
      // It sleeps in 20 ms steps until the 120 ms publish window is over, and stops there, far before the 5 s deadline.
      assert.ok(sleeps.every(ms => ms === 20), JSON.stringify(sleeps))
      assert.equal(elapsed(), 120, `expected the publish wait to stop at 120 ms, waited ${elapsed()} ms`)
    })
  })
})

test('launcher retries immediately after claim backoff when a non-empty corrupt address record sits on disk', async () => {
  const { waitForPublishedRecord } = await import('../scripts/backoff-publish.ts')
  await asyncFixture(async f => {
    const corrupt = join(f.tmp, 'corrupt-record.json')
    writeFileSync(corrupt, '{broken')
    let calls = 0
    await onFakeClock(async ({ started, elapsed, sleeps }) => {
      const found = await waitForPublishedRecord(corrupt, async () => {
        calls++
        return null
      }, started + 5000, 500, 20)
      assert.equal(found, null)
      assert.equal(calls, 1)
      assert.deepEqual(sleeps, [], `expected immediate return, slept ${JSON.stringify(sleeps)}`)
      assert.equal(elapsed(), 0)
    })
  })
})
