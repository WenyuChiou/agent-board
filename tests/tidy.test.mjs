import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { request } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const resolveLocal = (specifier, context, nextResolve) => {
  try { return nextResolve(specifier, context) } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.') || /\.[a-z]+$/i.test(specifier)) throw error
    return nextResolve(`${specifier}.ts`, context)
  }
}

// Exercise the source modules, not the generated board bundle.
registerHooks({ resolve: resolveLocal })

const [
  { askersOf },
  { ownBlocks, previewTidy, currentTidyCandidate, stoppedBlocks },
  { parseProgress, STALE_MS },
  { EN },
  { captureHashOf, captureJson, capturePath, emptyQuestions, observeQuestions, questionProofJson, questionProofOf, questionProofPath, questionsJson, questionsPath },
  { answeredJson, answeredPath },
  { sha256 },
  { withLocalLock },
  { blockId },
  { linesOf, removeSpans, scanBlocks },
  { applyUndo, recordBlocks },
] = await Promise.all([
  import('../hooks/board.ts'),
  import('../hooks/tidy.ts'),
  import('../hooks/parse.ts'),
  import('../hooks/strings-en.ts'),
  import('../hooks/questions.ts'),
  import('../hooks/view.ts'),
  import('../hooks/sha256.ts'),
  import('../scripts/local-lock.ts'),
  import('../hooks/inbox.ts'),
  import('../hooks/blocks.ts'),
  import('../hooks/undo.ts'),
])

const BOARD_CLI = fileURLToPath(new URL('../scripts/board-cli.ts', import.meta.url))
const LOADER_CODE = `import { registerHooks } from 'node:module'\nregisterHooks({ resolve: ${resolveLocal.toString()} })\n`
const DAY = 24 * 60 * 60 * 1000
const HOUR = 60 * 60 * 1000
const now = Date.parse('2026-11-06T12:00:00Z')
const block = (session, agent, state, updated, body = `### Synthetic ${session}\n- [x] Finished step`) =>
  `<!-- auto session=${session} agent=${agent} state=${state} updated=${updated} -->\n${body}\n<!-- /auto session=${session} -->\n`
const isoAgo = ms => new Date(Date.now() - ms).toISOString()

const makeTempWorld = (prefix = 'ab-tidy-prune-') => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const run = join(dir, 'run')
  const loader = join(dir, 'ts-loader.mjs')
  mkdirSync(run, { mode: 0o700 })
  writeFileSync(loader, LOADER_CODE)
  const path = join(dir, 'progress.md')
  const env = {
    ...process.env,
    CLAUDE_PROGRESS_FILE: '',
    HOME: dir,
    USERPROFILE: dir,
    TEMP: dir,
    TMP: dir,
    APPDATA: dir,
    LOCALAPPDATA: dir,
    NO_COLOR: '1',
    AGENT_BOARD_TEST_PID: String(process.pid),
    XDG_RUNTIME_DIR: run,
  }
  return {
    dir,
    loader,
    path,
    env,
    cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  }
}

const seedResolved = (world, n, baseMs) => {
  const scope = JSON.stringify(['Synthetic project', 'codex', `res${String(n).padStart(5, '0')}`])
  const words = `Resolved synthetic ask ${n}, OK?`
  const incarnation = 'seed'
  const binding = sha256(JSON.stringify([scope, words, 1, 1, incarnation]))
  const id = `question:${binding}:${n + 1}`
  const source = { project: 'Synthetic project', task: `Resolved task ${n}`, context: '', text: words, agent: 'codex', session: `res${String(n).padStart(5, '0')}`, kind: 'block', data: JSON.stringify({ n }) }
  const open = { id, scope, words, occurrence: 1, copies: 1, isWaiting: true, isPresent: true, isUnresolved: true, firstObserved: baseMs - 10_000, incarnation, source }
  const closed = { ...open, isWaiting: false, isPresent: false, isUnresolved: false, resolvedAt: baseMs - 5_000 }
  return { open, closed }
}

const writeAt = (file, content, mtimeMs) => {
  writeFileSync(file, content)
  const at = new Date(mtimeMs)
  utimesSync(file, at, at)
  return file
}

const listCaptures = (dir, progress) => readdirSync(dir).filter(name => captureHashOf(progress, name) !== null)
const listProofs = (dir, progress, kind) => readdirSync(dir).filter(name => questionProofOf(progress, name)?.kind === kind)

const startCliServe = async (world, extraEnv = {}) => {
  const child = spawn(process.execPath, ['--experimental-transform-types', '--import', pathToFileURL(world.loader).href, BOARD_CLI, '--progress-file', world.path, '--lang', 'en', '--serve-child'], {
    env: { ...world.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const exited = new Promise(done => {
    child.once('exit', code => done(code))
    child.once('error', () => done(null))
  })
  const cleanupStartup = async () => {
    if (child.exitCode === null) {
      try { child.kill() } catch {}
    }
    child.stdout?.destroy()
    child.stderr?.destroy()
    await Promise.race([exited, new Promise(resolveWait => setTimeout(resolveWait, 3_000))])
  }
  let url
  try {
    url = await new Promise((resolveUrl, rejectUrl) => {
      let out = ''
      const timer = setTimeout(() => rejectUrl(new Error(`Timed out waiting for serve-child URL: ${stderr}`)), 15_000)
      child.once('error', error => { clearTimeout(timer); rejectUrl(error) })
      child.stdout.setEncoding('utf8').on('data', chunk => {
        out += chunk
        if (!out.includes('\n')) return
        clearTimeout(timer)
        try {
          resolveUrl(new URL(out.split('\n')[0].trim()))
        } catch (error) {
          rejectUrl(error)
        }
      })
      exited.then(code => { clearTimeout(timer); rejectUrl(new Error(`serve-child exited early (${code}): ${stderr}`)) })
    })
  } catch (error) {
    await cleanupStartup()
    throw error
  }
  const port = Number(url.port)
  const token = url.searchParams.get('t')
  const call = (method, target, body) => new Promise((resolveReq, rejectReq) => {
    const requestPath = method === 'GET' && target === '/api/board' ? '/api/board?shelves=all' : target
    const req = request({
      host: '127.0.0.1', port, method, path: requestPath, agent: false,
      headers: { host: `127.0.0.1:${port}`, 'x-board-token': token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    }, res => {
      let data = ''
      res.setEncoding('utf8').on('data', chunk => { data += chunk })
      res.on('end', () => resolveReq({ status: res.statusCode, body: data, json: () => JSON.parse(data) }))
    })
    req.setTimeout(5_000, () => req.destroy(new Error('HTTP request timed out')))
    req.on('error', rejectReq)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
  const stop = async () => {
    await call('POST', '/api/close', {}).catch(() => undefined)
    const done = await Promise.race([exited, new Promise(resolveWait => setTimeout(() => resolveWait(null), 3_000))])
    if (done === null && child.exitCode === null) {
      try { child.kill() } catch {}
      await Promise.race([exited, new Promise(resolveWait => setTimeout(resolveWait, 1_000))])
    }
    child.stdout?.destroy()
    child.stderr?.destroy()
  }
  return { call, stop }
}

test('tidy skips a hand-kept heading with null auto inside a closed block', () => {
  // The heading-less owner consumes the marker; the only explicit heading is manual.
  const text = '## Synthetic project\n' + block('manual01', 'codex', 'ended', '2026-11-01T12:00:00Z', '- [x] Owner step\n### Hand-kept task\n- [ ] Keep this')
  const tasks = parseProgress(text)[0].tasks
  assert.equal(tasks.length, 2)
  assert.equal(tasks[1].auto, null)
  assert.deepEqual(previewTidy(text, { kind: 'stopped' }, now, EN).candidates, [])
})

test('tidy preserves owner eligibility and agent and age filters after narrowing auto', () => {
  const text = '## Synthetic project\n'
    + block('ended001', 'codex', 'ended', '2026-11-01T12:00:00Z')
    + block('done0001', 'claude', 'done', '2026-11-06T11:00:00Z')
    + block('stale001', 'codex', 'working', '2026-11-01T12:00:00Z')
    + block('live0001', 'codex', 'working', '2026-11-06T11:59:00Z')
    + block('wait0001', 'codex', 'waiting', '2026-11-06T11:59:00Z')
  const sessions = selector => previewTidy(text, selector, now, EN).candidates.map(one => one.ref.session)
  assert.deepEqual(sessions({ kind: 'stopped' }), ['ended001', 'done0001', 'stale001'])
  assert.deepEqual(sessions({ kind: 'agent', value: 'codex' }), ['ended001', 'stale001'])
  assert.deepEqual(sessions({ kind: 'older', days: 3 }), ['ended001', 'stale001'])
  const preview = previewTidy(text, { kind: 'stopped' }, now, EN)
  const candidate = preview.candidates[0]
  assert.deepEqual(candidate.ref, { project: 'Synthetic project', title: 'Synthetic ended001', line: 2, session: 'ended001' })
  assert.equal(candidate.asks, false)
  assert.deepEqual(currentTidyCandidate(text, preview, candidate, EN), candidate)
  assert.equal(currentTidyCandidate(text.replace('state=ended', 'state=working').replace('updated=2026-11-01T12:00:00Z', 'updated=2026-11-06T11:59:00Z'), preview, candidate, EN), undefined)
})

test('board tidy prunes retired captures and superseded copies beyond 16 while preserving archived unanswered questions (#254)', () => {
  const w = makeTempWorld('ab-tidy-cli-')
  try {
    const baseMs = Date.now()
    const board = '## Synthetic project\n'
      + block('open0001', 'codex', 'waiting', isoAgo(HOUR), '### Open task\n- [?] Publish first plan, OK?')
      + block('arch0001', 'codex', 'ended', isoAgo(4 * DAY), '### Ended asking task\n- [x] Draft the plan\n- [?] Keep archived ask, OK?')
    writeFileSync(w.path, board)
    const initial = observeQuestions(emptyQuestions(), parseProgress(board), null, [], baseMs - 60_000, true, 'seed').ledger
    const open = initial.records.find(record => record.words === 'Publish first plan, OK?')
    const arch = initial.records.find(record => record.words === 'Keep archived ask, OK?')
    assert.ok(open && arch)

    const resolved = [0, 1, 2].map(i => seedResolved(w, i, baseMs - 120_000))
    const ledger = { ...initial, next: initial.next + 10, records: [...initial.records, ...resolved.map(r => r.closed)] }
    writeFileSync(questionsPath(w.path), questionsJson(ledger))

    for (const [i, pair] of resolved.entries()) {
      const openText = captureJson(pair.open, 'unresolved')
      const closedText = captureJson(pair.closed, 'resolved')
      const proofText = questionProofJson('retired', sha256(pair.closed.id))
      writeAt(capturePath(w.path, sha256(openText)), openText, baseMs - 500_000 + i * 2_000)
      writeAt(capturePath(w.path, sha256(closedText)), closedText, baseMs - 500_000 + i * 2_000 + 1_000)
      writeAt(questionProofPath(w.path, 'retired', sha256(pair.closed.id)), proofText, baseMs - 500_000 + i * 2_000)
    }
    for (let n = 0; n < 20; n += 1) {
      const rId = `question:${'0'.repeat(63)}${n % 10}:${n + 50}`
      writeAt(questionProofPath(w.path, 'retired', sha256(rId)), questionProofJson('retired', sha256(rId)), baseMs - 400_000 + n * 1_000)
      const cKey = `old acknowledgement ${n}`
      writeAt(questionProofPath(w.path, 'consumed', sha256(cKey)), questionProofJson('consumed', sha256(cKey)), baseMs - 400_000 + n * 1_000)
    }

    const openCurrentText = captureJson(open, 'unresolved')
    const archCurrentText = captureJson(arch, 'unresolved')
    writeAt(capturePath(w.path, sha256(openCurrentText)), openCurrentText, baseMs - 10_000)
    writeAt(capturePath(w.path, sha256(archCurrentText)), archCurrentText, baseMs - 9_000)
    const versions = Array.from({ length: 20 }, (_, version) => ({ ...open, source: { ...open.source, data: JSON.stringify({ version }) } }))
    versions.forEach((record, version) => {
      const txt = captureJson(record, 'unresolved')
      writeAt(capturePath(w.path, sha256(txt)), txt, baseMs - 300_000 + version * 1_000)
    })

    const ran = spawnSync(process.execPath, ['--experimental-transform-types', '--import', pathToFileURL(w.loader).href, BOARD_CLI, '--progress-file', w.path, '--lang', 'en', '--tidy'], {
      env: w.env, encoding: 'utf8', windowsHide: true, timeout: 15_000,
    })
    assert.equal(ran.status, 0, ran.stderr || ran.stdout)

    const updatedProgress = readFileSync(w.path, 'utf8')
    assert.equal(updatedProgress.includes('session=arch0001'), false)
    assert.equal(listCaptures(w.dir, w.path).length, 16)
    assert.equal(listProofs(w.dir, w.path, 'retired').length, 19)
    assert.equal(listProofs(w.dir, w.path, 'consumed').length, 16)
    for (const pair of resolved) {
      assert.equal(readdirSync(w.dir).includes(`progress-questions-source-${sha256(captureJson(pair.closed, 'resolved'))}.json`), false)
      assert.equal(readdirSync(w.dir).includes(`progress-questions-retired-${sha256(pair.closed.id)}.json`), true)
    }
    const stored = JSON.parse(readFileSync(questionsPath(w.path), 'utf8'))
    assert.ok(stored.records.some(record => record.id === open.id && record.isUnresolved))
    assert.ok(stored.records.some(record => record.id === arch.id && record.isUnresolved))
    const archArchiveText = captureJson(arch, 'archived')
    assert.equal(readdirSync(w.dir).includes(`progress-questions-source-${sha256(archArchiveText)}.json`), true)
  } finally { w.cleanup() }
})

test('page server archive and tidy prune redundant question files while keeping archived unanswered questions recoverable (#254)', async () => {
  const w = makeTempWorld('ab-tidy-serve-')
  let server
  try {
    const baseMs = Date.now()
    const board = '## Synthetic project\n'
      + block('open0002', 'codex', 'waiting', isoAgo(HOUR), '### Open serve task\n- [?] Keep live ask, OK?')
      + block('arch0002', 'codex', 'ended', isoAgo(4 * DAY), '### Archived serve task\n- [x] Done\n- [?] Recoverable archive ask, OK?')
    writeFileSync(w.path, board)
    const initial = observeQuestions(emptyQuestions(), parseProgress(board), null, [], baseMs - 60_000, true, 'seed').ledger
    const open = initial.records.find(record => record.words === 'Keep live ask, OK?')
    const arch = initial.records.find(record => record.words === 'Recoverable archive ask, OK?')
    assert.ok(open && arch)
    writeFileSync(questionsPath(w.path), questionsJson(initial))

    const openCurrentText = captureJson(open, 'unresolved')
    const archCurrentText = captureJson(arch, 'unresolved')
    writeAt(capturePath(w.path, sha256(openCurrentText)), openCurrentText, baseMs - 10_000)
    writeAt(capturePath(w.path, sha256(archCurrentText)), archCurrentText, baseMs - 9_000)
    const versions = Array.from({ length: 20 }, (_, version) => ({ ...open, source: { ...open.source, data: JSON.stringify({ version }) } }))
    versions.forEach((record, version) => {
      const txt = captureJson(record, 'unresolved')
      writeAt(capturePath(w.path, sha256(txt)), txt, baseMs - 300_000 + version * 1_000)
    })
    for (let n = 0; n < 20; n += 1) {
      const cKey = `serve old acknowledgement ${n}`
      writeAt(questionProofPath(w.path, 'consumed', sha256(cKey)), questionProofJson('consumed', sha256(cKey)), baseMs - 400_000 + n * 1_000)
    }

    server = await startCliServe(w)
    const first = (await server.call('GET', '/api/board')).json().model
    const archRow = [...first.groups.flatMap(g => g.rows), ...(first.stopped ?? [])].find(r => r.title === 'Archived serve task')
    assert.ok(archRow, 'expected Archived serve task row on initial board')
    const act = await server.call('POST', '/api/act', { key: archRow.key, type: 'archive', text: '', session: '', asked: '', fp: archRow.fp })
    assert.equal(act.status, 200, act.body)

    assert.equal(listCaptures(w.dir, w.path).length, 16)
    assert.equal(listProofs(w.dir, w.path, 'consumed').length, 16)
    const afterBoard = (await server.call('GET', '/api/board')).json().model
    const asks = [...(afterBoard.asks ?? []), ...(afterBoard.reminder ?? []), ...(afterBoard.older ?? []), ...(afterBoard.hidden ?? [])]
    assert.ok(asks.some(q => q.text === 'Recoverable archive ask, OK?' && q.questionId === arch.id), 'archived unanswered question must remain recoverable on board')
    assert.ok(asks.some(q => q.text === 'Keep live ask, OK?' && q.questionId === open.id))

    for (let n = 20; n < 25; n += 1) {
      const cKey = `serve extra acknowledgement ${n}`
      writeAt(questionProofPath(w.path, 'consumed', sha256(cKey)), questionProofJson('consumed', sha256(cKey)), baseMs - 200_000 + n * 1_000)
    }
    assert.equal(listProofs(w.dir, w.path, 'consumed').length, 21)
    const tidied = await server.call('POST', '/api/tidy', {})
    assert.equal(tidied.status, 200, tidied.body)
    assert.equal(listProofs(w.dir, w.path, 'consumed').length, 16)
  } finally {
    await server?.stop().catch(() => undefined)
    w.cleanup()
  }
})

test('page server periodic sweep prunes redundant question files beyond 16 (#254)', async () => {
  const w = makeTempWorld('ab-tidy-sweep-')
  let server
  try {
    const baseMs = Date.now()
    const board = '## Synthetic project\n' + block('open0003', 'codex', 'waiting', isoAgo(HOUR), '### Periodic sweep task\n- [?] Sweep ask stays, OK?')
    writeFileSync(w.path, board)
    const ledger = observeQuestions(emptyQuestions(), parseProgress(board), null, [], baseMs - 60_000, true, 'seed').ledger
    const open = ledger.records[0]
    assert.ok(open)
    writeFileSync(questionsPath(w.path), questionsJson(ledger))

    const openText = captureJson(open, 'unresolved')
    writeAt(capturePath(w.path, sha256(openText)), openText, baseMs - 10_000)
    for (let version = 0; version < 22; version += 1) {
      const txt = captureJson({ ...open, source: { ...open.source, data: JSON.stringify({ version }) } }, 'unresolved')
      writeAt(capturePath(w.path, sha256(txt)), txt, baseMs - 300_000 + version * 1_000)
    }
    for (let n = 0; n < 20; n += 1) {
      const cKey = `sweep old acknowledgement ${n}`
      writeAt(questionProofPath(w.path, 'consumed', sha256(cKey)), questionProofJson('consumed', sha256(cKey)), baseMs - 300_000 + n * 1_000)
    }

    server = await startCliServe(w, { AGENT_BOARD_SWEEP_MS: '20' })
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline && (listCaptures(w.dir, w.path).length > 16 || listProofs(w.dir, w.path, 'consumed').length > 16)) {
      await new Promise(done => setTimeout(done, 25))
    }
    assert.equal(listCaptures(w.dir, w.path).length, 16)
    assert.equal(listProofs(w.dir, w.path, 'consumed').length, 16)
    assert.equal(readdirSync(w.dir).includes(`progress-questions-source-${sha256(openText)}.json`), true)
  } finally {
    await server?.stop().catch(() => undefined)
    w.cleanup()
  }
})

// #2251: a page killed while it held the question-file lock left the lock for 30 s, and the restarted page wrote no
// capture in that time (#921 T6 on Linux). The kill timing is not needed: the lock of an exited process stands in.
test('a restarted page writes its missing capture at once when the page that held the question lock is gone (#2251)', async () => {
  const { questionFilesLockPath } = await import('../scripts/question-prune.ts')
  const w = makeTempWorld('ab-capture-dead-lock-')
  let server
  try {
    const board = '## Synthetic project\n' + block('open0005', 'codex', 'waiting', isoAgo(HOUR), '### Restart task\n- [?] Restart ask, OK?')
    writeFileSync(w.path, board)
    const ledger = observeQuestions(emptyQuestions(), parseProgress(board), null, [], Date.now() - 60_000, true, 'seed').ledger
    assert.equal(ledger.records.length, 1)
    writeFileSync(questionsPath(w.path), questionsJson(ledger))
    const text = captureJson(ledger.records[0], 'unresolved')
    const capture = capturePath(w.path, sha256(text))
    server = await startCliServe(w)
    const exited = spawnSync(process.execPath, ['-e', ''])
    assert.equal(exited.status, 0)
    const lock = questionFilesLockPath(w.path)
    writeFileSync(lock, JSON.stringify({ version: 1, pid: exited.pid, started: Date.now(), token: '0'.repeat(32) }))
    assert.equal(existsSync(capture), false)
    const reply = await server.call('GET', '/api/board')
    assert.equal(reply.status, 200, reply.body)
    const deadline = Date.now() + 5_000
    // The capture lands by rename and the lock goes when the write ends: wait for both.
    while (Date.now() < deadline && (!existsSync(capture) || existsSync(lock))) await new Promise(done => setTimeout(done, 25))
    assert.equal(existsSync(capture) ? readFileSync(capture, 'utf8') : null, text, 'the capture lands well inside the old 30 s')
    assert.equal(existsSync(lock), false, 'the exited owner\'s lock is gone')
  } finally {
    await server?.stop().catch(() => undefined)
    w.cleanup()
  }
})

const writeCliFlushWorker = (world, source) => {
  writeFileSync(world.path, source)
  const raw = readFileSync(BOARD_CLI, 'utf8')
  const entryAt = raw.lastIndexOf('\ntry {\n  await run()\n}')
  const altEntryAt = entryAt !== -1 ? entryAt : raw.lastIndexOf('\r\ntry {\r\n  await run()\r\n}')
  assert.notEqual(altEntryAt, -1, 'board-cli entry point must be stripped before importing in flush worker')
  const stripped = raw.slice(0, altEntryAt).replace(/from '(\.\.?\/[^']+)'/g, (_, rel) => {
    const resolved = join(dirname(BOARD_CLI), rel)
    const target = existsSync(resolved) ? resolved : `${resolved}.ts`
    return `from ${JSON.stringify(pathToFileURL(target).href)}`
  })
  const worker = join(world.dir, 'flush-worker.ts')
  writeFileSync(worker, `globalThis.AGENT_BOARD = ${JSON.stringify({ path: world.path, lang: 'en' })}\n${stripped}\nexport { view, path, flushQuestionCaptures, drainQuestionCaptures, pendingQuestionCaptures };\n`)
  return worker
}

const runCliFlushScript = (world, worker, lockFile, scriptBody) => {
  const driver = join(world.dir, 'run-flush-driver.mjs')
  writeFileSync(driver, `
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const workerUrl = ${JSON.stringify(pathToFileURL(worker).href)}
const progressPath = ${JSON.stringify(world.path)}
const workDir = ${JSON.stringify(world.dir)}
const lockFile = ${JSON.stringify(lockFile)}
const delay = ms => new Promise(done => setTimeout(done, ms))
const landed = () => readdirSync(workDir).filter(name => name.includes('-questions-source-') && name.endsWith('.json'))
const writeLiveLock = () => writeFileSync(lockFile, JSON.stringify({ version: 1, pid: process.pid, started: Date.now(), token: '1'.repeat(32) }))
const holdRetryTimers = () => {
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  const held = []
  globalThis.setTimeout = (fn, ms = 0, ...args) => {
    if (Number(ms) >= 50) {
      const token = {
        cleared: false,
        unref() { return token },
        fire() { if (!token.cleared) fn(...args) },
      }
      held.push(token)
      return token
    }
    return realSetTimeout(fn, ms, ...args)
  }
  globalThis.clearTimeout = handle => {
    if (handle && typeof handle === 'object' && 'cleared' in handle) {
      handle.cleared = true
      return
    }
    return realClearTimeout(handle)
  }
  return {
    held,
    restore() {
      globalThis.setTimeout = realSetTimeout
      globalThis.clearTimeout = realClearTimeout
    },
    releaseAll() {
      for (const token of held.splice(0)) token.fire()
    },
  }
}
const countCaptureBusyLines = fn => {
  let count = 0
  const real = process.stderr.write.bind(process.stderr)
  process.stderr.write = (chunk, ...rest) => {
    if (String(chunk).includes('could not write queued question capture')) count += 1
    return real(chunk, ...rest)
  }
  try { fn() } finally { process.stderr.write = real }
  return count
}

process.argv = [process.execPath, driverUrlPlaceholder(), '--keys', 'q']
function driverUrlPlaceholder() { return ${JSON.stringify(driver)} }
const runtime = await import(workerUrl)
${scriptBody}
`)
  const result = spawnSync(process.execPath, ['--experimental-transform-types', '--import', pathToFileURL(world.loader).href, driver], {
    env: world.env,
    encoding: 'utf8',
    timeout: 25_000,
  })
  assert.equal(result.status, 0, `flush worker failed (status=${result.status}, error=${result.error?.message}):\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`)
}

// #2257: a live writer holding the question-file lock must not make background capture flush ticks block /api/board for 10 s.
test('a busy question lock does not stall the page during a capture flush and captures land once the lock clears (#2257)', async () => {
  const { questionFilesLockPath } = await import('../scripts/question-prune.ts')
  const w = makeTempWorld('ab-capture-busy-lock-')
  let server
  const lock = questionFilesLockPath(w.path)
  try {
    const asks = Array.from({ length: 6 }, (_, i) => `- [?] Busy lock ask ${i + 1}, OK?`).join('\n')
    const board = '## Synthetic project\n' + block('busy0001', 'codex', 'waiting', isoAgo(HOUR), `### Busy task\n${asks}`)
    writeFileSync(w.path, board)
    const ledger = observeQuestions(emptyQuestions(), parseProgress(board), null, [], Date.now() - 60_000, true, 'seed').ledger
    assert.equal(ledger.records.length, 6)
    writeFileSync(questionsPath(w.path), questionsJson(ledger))
    const expected = ledger.records.map(record => {
      const text = captureJson(record, 'unresolved')
      return { file: capturePath(w.path, sha256(text)), text }
    })
    server = await startCliServe(w)
    writeFileSync(lock, JSON.stringify({ version: 1, pid: process.pid, started: Date.now(), token: '1'.repeat(32) }))

    const first = await server.call('GET', '/api/board')
    assert.equal(first.status, 200, first.body)
    assert.equal(expected.every((_, i) => first.body.includes(`Busy lock ask ${i + 1}`)), true)

    await new Promise(done => setTimeout(done, 50))
    const started = performance.now()
    const second = await server.call('GET', '/api/board')
    const elapsedMs = performance.now() - started
    assert.equal(second.status, 200, second.body)
    assert.ok(elapsedMs < 500, `expected /api/board within 500 ms while lock held, took ${elapsedMs.toFixed(1)} ms`)
    assert.equal(listCaptures(w.dir, w.path).length, 0, 'no capture writes while lock is held')

    // Release the lock without sending another request: the retry timer must drain all captures automatically.
    try { rmSync(lock, { force: true }) } catch {}
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline && listCaptures(w.dir, w.path).length < 6) await new Promise(done => setTimeout(done, 25))
    assert.equal(listCaptures(w.dir, w.path).length, 6, 'all 6 queued captures must land once lock clears')
    for (const item of expected) {
      assert.equal(existsSync(item.file) ? readFileSync(item.file, 'utf8') : null, item.text)
    }
  } finally {
    try { rmSync(lock, { force: true }) } catch {}
    await server?.stop().catch(() => undefined)
    w.cleanup()
  }
})

test('a background capture flush backs off on a busy question lock without spinning on views or mid-tick contention (#2257)', async () => {
  const { questionFilesLockPath } = await import('../scripts/question-prune.ts')
  const source6 = `# Progress\n\n## Synthetic\n${block('backoff1', 'codex', 'waiting', isoAgo(HOUR), `### Six questions\n${Array.from({ length: 6 }, (_, i) => `- [?] Backoff ask ${i + 1}, OK?`).join('\n')}`)}`
  const w1 = makeTempWorld('ab-capture-backoff-')
  try {
    const worker1 = writeCliFlushWorker(w1, source6)
    runCliFlushScript(w1, worker1, questionFilesLockPath(w1.path), `
      writeLiveLock()
      let stderrCount = 0
      const realWrite = process.stderr.write.bind(process.stderr)
      process.stderr.write = (chunk, ...rest) => {
        if (String(chunk).includes('could not write queued question capture')) stderrCount += 1
        return realWrite(chunk, ...rest)
      }
      const timers = holdRetryTimers()
      try {
        const started = performance.now()
        const firstView = runtime.view()
        while (stderrCount < 1 && performance.now() - started < 500) {
          await new Promise(done => setImmediate(done))
        }
        const elapsedMs = performance.now() - started
        assert.ok(elapsedMs < 500, 'background flush took ' + elapsedMs + ' ms')
        assert.equal(runtime.pendingQuestionCaptures.size, 6)
        assert.equal(landed().length, 0)
        assert.equal(stderrCount, 1, 'only one LOCK_BUSY failure per busy period before backoff, got ' + stderrCount)
        assert.equal(timers.held.length, 1, 'retry timer must be armed while lock is busy')
        assert.equal(JSON.stringify(firstView).includes('Backoff ask 1'), true)

        // Calling view() while the retry timer is armed must not call setImmediate or attempt another flush.
        let scheduledDuringView = 0
        const realSetImmediate = globalThis.setImmediate
        globalThis.setImmediate = (...args) => {
          scheduledDuringView += 1
          return realSetImmediate(...args)
        }
        let secondView
        let flushReadsAfterView = 0
        const firstQueued = [...runtime.pendingQuestionCaptures.values()][0]
        const realFirstDisposition = firstQueued.disposition
        try {
          secondView = runtime.view()
          Object.defineProperty(firstQueued, 'disposition', {
            configurable: true,
            get() {
              flushReadsAfterView += 1
              return realFirstDisposition
            },
          })
          await new Promise(done => realSetImmediate(done))
          await new Promise(done => realSetImmediate(done))
        } finally {
          globalThis.setImmediate = realSetImmediate
          delete firstQueued.disposition
          firstQueued.disposition = realFirstDisposition
        }
        assert.equal(scheduledDuringView, 0, 'repeated view while retry timer is armed must not call setImmediate')
        assert.equal(flushReadsAfterView, 0, 'repeated view while retry timer is armed must not run any capture flush attempt')
        assert.equal(JSON.stringify(secondView).includes('Backoff ask 6'), true)
        assert.equal(runtime.pendingQuestionCaptures.size, 6)
        assert.equal(stderrCount, 1, 'repeated view while backed off must not spin flush attempts, got ' + stderrCount)
      } finally {
        timers.restore()
        process.stderr.write = realWrite
        try { unlinkSync(lockFile) } catch {}
      }
      timers.releaseAll()
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline && (runtime.pendingQuestionCaptures.size > 0 || landed().length < 6)) await delay(25)
      assert.equal(runtime.pendingQuestionCaptures.size, 0, 'retry timer must drain all queued captures after lock release')
      assert.equal(landed().length, 6)
    `)
  } finally {
    w1.cleanup()
  }

  const source5 = `# Progress\n\n## Synthetic\n${block('backoff2', 'codex', 'waiting', isoAgo(HOUR), `### Five questions\n${Array.from({ length: 5 }, (_, i) => `- [?] Mid-tick ask ${i + 1}, OK?`).join('\n')}`)}`
  const w2 = makeTempWorld('ab-capture-midtick-')
  try {
    const worker2 = writeCliFlushWorker(w2, source5)
    runCliFlushScript(w2, worker2, questionFilesLockPath(w2.path), `
      // Enqueue synchronously without yielding so neither setImmediate nor a retry timer has run yet.
      runtime.view()
      const entries = [...runtime.pendingQuestionCaptures.entries()]
      assert.equal(entries.length, 5)
      const [, secondCapture] = entries[1]
      const realDisposition = secondCapture.disposition
      let lockedMidTick = false
      Object.defineProperty(secondCapture, 'disposition', {
        configurable: true,
        get() {
          if (!lockedMidTick) {
            lockedMidTick = true
            writeLiveLock()
          }
          return realDisposition
        },
      })
      const laterSpies = entries.slice(2).map(([, cap]) => ({ cap, real: cap.disposition }))
      let reachedAfterBusy = 0
      for (const entry of laterSpies) {
        Object.defineProperty(entry.cap, 'disposition', {
          configurable: true,
          get() {
            reachedAfterBusy += 1
            return entry.real
          },
        })
      }
      const timers = holdRetryTimers()
      let stderrCount = 0
      const started = performance.now()
      try {
        try {
          stderrCount = countCaptureBusyLines(() => runtime.flushQuestionCaptures(5))
        } finally {
          delete secondCapture.disposition
          secondCapture.disposition = realDisposition
          for (const entry of laterSpies) {
            delete entry.cap.disposition
            entry.cap.disposition = entry.real
          }
        }
        const elapsedMs = performance.now() - started
        assert.ok(elapsedMs < 500, 'mid-tick flush contention waited ' + elapsedMs + ' ms')
        assert.equal(landed().length, 1, 'only item 1 should land before LOCK_BUSY breaks loop')
        assert.equal(runtime.pendingQuestionCaptures.size, 4, 'items 2-5 remain queued')
        assert.equal(reachedAfterBusy, 0, 'items 3-5 must not be reached after item 2 hits LOCK_BUSY')
        assert.equal(stderrCount, 1, 'only one busy error before stopping tick')
        assert.equal(timers.held.length, 1, 'mid-tick LOCK_BUSY must arm one retry timer')

        // Verify the setImmediate already queued by runtime.view() skips flushing while retry timer is armed.
        let staleImmediateReads = 0
        Object.defineProperty(secondCapture, 'disposition', {
          configurable: true,
          get() {
            staleImmediateReads += 1
            return realDisposition
          },
        })
        try {
          await new Promise(done => setImmediate(done))
          await new Promise(done => setImmediate(done))
        } finally {
          delete secondCapture.disposition
          secondCapture.disposition = realDisposition
        }
        assert.equal(staleImmediateReads, 0, 'already-queued setImmediate callback must skip flushing while retry timer is armed')
      } finally {
        timers.restore()
        try { unlinkSync(lockFile) } catch {}
      }
      timers.releaseAll()
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline && (runtime.pendingQuestionCaptures.size > 0 || landed().length < 5)) await delay(25)
      assert.equal(runtime.pendingQuestionCaptures.size, 0, 'retry timer must finish draining items 2-5')
      assert.equal(landed().length, 5)
    `)
  } finally {
    w2.cleanup()
  }

  // Row 1: lock free, 6 queued -> 5 land in first tick, setImmediate drains 6th.
  const w3 = makeTempWorld('ab-capture-free-')
  try {
    const worker3 = writeCliFlushWorker(w3, source6)
    runCliFlushScript(w3, worker3, questionFilesLockPath(w3.path), `
      runtime.view()
      runtime.flushQuestionCaptures(5)
      assert.equal(landed().length, 5, 'free lock lands budget (5) in same tick')
      assert.equal(runtime.pendingQuestionCaptures.size, 1, '6th remains queued for next setImmediate tick')
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline && (runtime.pendingQuestionCaptures.size > 0 || landed().length < 6)) await delay(25)
      assert.equal(runtime.pendingQuestionCaptures.size, 0)
      assert.equal(landed().length, 6)
    `)
  } finally {
    w3.cleanup()
  }

  // Row 2: exited-pid lock reclaimed immediately under waitMs: 0.
  const w4 = makeTempWorld('ab-capture-dead-')
  try {
    const worker4 = writeCliFlushWorker(w4, source5)
    runCliFlushScript(w4, worker4, questionFilesLockPath(w4.path), `
      const exited = spawnSync(process.execPath, ['-e', ''])
      assert.equal(exited.status, 0)
      writeFileSync(lockFile, JSON.stringify({ version: 1, pid: exited.pid, started: Date.now(), token: '0'.repeat(32) }))
      runtime.view()
      const failures = countCaptureBusyLines(() => runtime.flushQuestionCaptures(5))
      assert.equal(failures, 0, 'exited lock must be reclaimed under waitMs: 0')
      assert.equal(existsSync(lockFile), false, 'stale lock must be removed')
      assert.equal(runtime.pendingQuestionCaptures.size, 0)
      assert.equal(landed().length, 5)
    `)
  } finally {
    w4.cleanup()
  }

  // Row 9: non-lock-busy error (EISDIR) counts 5 attempts, stops without arming retry timer, and drains on next view.
  const w5 = makeTempWorld('ab-capture-eisdir-')
  try {
    const worker5 = writeCliFlushWorker(w5, source5)
    runCliFlushScript(w5, worker5, questionFilesLockPath(w5.path), `
      runtime.view()
      const blocked = []
      try {
        for (const key of runtime.pendingQuestionCaptures.keys()) {
          const dir = join(workDir, 'progress-questions-source-' + createHash('sha256').update(key).digest('hex') + '.json')
          mkdirSync(dir)
          blocked.push(dir)
        }
        let tickFailures = 0
        const realWriteTick = process.stderr.write.bind(process.stderr)
        process.stderr.write = (chunk, ...rest) => {
          if (String(chunk).includes('could not write queued question capture')) tickFailures += 1
          return realWriteTick(chunk, ...rest)
        }
        try {
          await delay(50)
        } finally {
          process.stderr.write = realWriteTick
        }
        assert.equal(tickFailures, 5, 'non-busy errors count toward full budget of 5')
        assert.equal(runtime.pendingQuestionCaptures.size, 5)

        let extraStderr = 0
        const realWrite = process.stderr.write.bind(process.stderr)
        process.stderr.write = (chunk, ...rest) => {
          if (String(chunk).includes('could not write queued question capture')) extraStderr += 1
          return realWrite(chunk, ...rest)
        }
        try {
          await delay(200)
        } finally {
          process.stderr.write = realWrite
        }
        assert.equal(extraStderr, 0, 'non-busy errors must not arm retry timer or spin setImmediate')
      } finally {
        for (const dir of blocked) try { rmdirSync(dir) } catch {}
      }
      runtime.view()
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline && (runtime.pendingQuestionCaptures.size > 0 || landed().length < 5)) await delay(25)
      assert.equal(runtime.pendingQuestionCaptures.size, 0)
      assert.equal(landed().length, 5)
    `)
  } finally {
    w5.cleanup()
  }
})

// #2625: a blocked capture flush waits longer after each busy retry, and the abandoned recovery gate that blocks it can
// be moved by `doctor --fix`. Inside the flush worker the retry timers are held, and each held one keeps the delay it was
// armed with, so the test reads the delays and fires the retries by hand.
const HOLD_DELAYS = `
const holdDelays = () => {
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  const held = []
  globalThis.setTimeout = (fn, ms = 0, ...args) => {
    if (Number(ms) >= 50) {
      const token = { cleared: false, ms: Number(ms), isUnref: false, unref() { token.isUnref = true; return token }, fire() { if (!token.cleared) fn(...args) } }
      held.push(token)
      return token
    }
    return realSetTimeout(fn, ms, ...args)
  }
  globalThis.clearTimeout = handle => {
    if (handle && typeof handle === 'object' && 'cleared' in handle) { handle.cleared = true; return }
    return realClearTimeout(handle)
  }
  return { held, restore() { globalThis.setTimeout = realSetTimeout; globalThis.clearTimeout = realClearTimeout } }
}
const fireNext = timers => {
  const next = timers.held.shift()
  assert.ok(next, 'a retry is armed')
  next.fire()
  return next.ms
}
const nextTick = () => new Promise(done => setImmediate(done))
const captureFile = key => join(workDir, 'progress-questions-source-' + createHash('sha256').update(key).digest('hex') + '.json')
`

test('a blocked capture flush waits longer after each busy retry, up to a cap (#2625)', async () => {
  const { questionFilesLockPath } = await import('../scripts/question-prune.ts')
  const source6 = `# Progress\n\n## Synthetic\n${block('growth01', 'codex', 'waiting', isoAgo(HOUR), `### Six questions\n${Array.from({ length: 6 }, (_, i) => `- [?] Growth ask ${i + 1}, OK?`).join('\n')}`)}`
  const w = makeTempWorld('ab-capture-growth-')
  try {
    const worker = writeCliFlushWorker(w, source6)
    runCliFlushScript(w, worker, questionFilesLockPath(w.path), `${HOLD_DELAYS}
      writeLiveLock()
      let stderrCount = 0
      const realWrite = process.stderr.write.bind(process.stderr)
      process.stderr.write = (chunk, ...rest) => {
        if (String(chunk).includes('could not write queued question capture')) stderrCount += 1
        return realWrite(chunk, ...rest)
      }
      const timers = holdDelays()
      const delays = []
      try {
        runtime.view()
        const started = performance.now()
        while (timers.held.length === 0 && performance.now() - started < 500) await nextTick()
        assert.equal(timers.held.length, 1, 'a retry is armed while the lock is busy')
        for (let n = 0; n < 8; n += 1) {
          delays.push(fireNext(timers))
          assert.equal(timers.held.length, 1, 'every busy retry arms the next one')
        }
      } finally {
        timers.restore()
        process.stderr.write = realWrite
        try { unlinkSync(lockFile) } catch {}
      }
      for (let n = 1; n < delays.length; n += 1) assert.ok(delays[n] >= delays[n - 1], 'a retry delay never shrinks: ' + delays.join(', '))
      assert.ok(delays[2] > 100, 'the third retry waits longer than 100 ms: ' + delays.join(', '))
      assert.ok(Math.max(...delays) <= 5_000, 'the delay stops growing well inside the 5 s landing window: ' + delays.join(', '))
      assert.equal(stderrCount, 1, 'one stderr line for the whole busy period, got ' + stderrCount)
      assert.equal(runtime.pendingQuestionCaptures.size, 6)
      assert.equal(landed().length, 0)
    `)
  } finally {
    w.cleanup()
  }
})

test('the capture retry delay starts over once the lock clears (#2625)', async () => {
  const { questionFilesLockPath } = await import('../scripts/question-prune.ts')
  const source6 = `# Progress\n\n## Synthetic\n${block('growth02', 'codex', 'waiting', isoAgo(HOUR), `### Six questions\n${Array.from({ length: 6 }, (_, i) => `- [?] Restart ask ${i + 1}, OK?`).join('\n')}`)}`
  const w = makeTempWorld('ab-capture-reset-')
  try {
    const worker = writeCliFlushWorker(w, source6)
    runCliFlushScript(w, worker, questionFilesLockPath(w.path), `${HOLD_DELAYS}
      writeLiveLock()
      const timers = holdDelays()
      const delays = []
      try {
        runtime.view()
        const started = performance.now()
        while (timers.held.length === 0 && performance.now() - started < 500) await nextTick()
        const keys = [...runtime.pendingQuestionCaptures.keys()]
        assert.equal(keys.length, 6)
        for (let n = 0; n < 6; n += 1) delays.push(fireNext(timers))
        assert.ok(delays.at(-1) > delays[0], 'the delay grew while the lock stayed busy: ' + delays.join(', '))
        // The lock clears and the next retry lands one tick's budget; the lock is back before the last capture is tried.
        unlinkSync(lockFile)
        fireNext(timers)
        assert.equal(landed().length, 5, 'a retry on a free lock lands its five')
        assert.equal(runtime.pendingQuestionCaptures.size, 1)
        writeLiveLock()
        for (let n = 0; n < 3; n += 1) await nextTick()
        assert.equal(timers.held.length, 1, 'the last capture meets the busy lock and arms a retry')
        assert.equal(timers.held[0].ms, delays[0], 'the new busy period starts at the first delay again, not at ' + delays.at(-1))
        unlinkSync(lockFile)
        fireNext(timers)
        assert.equal(runtime.pendingQuestionCaptures.size, 0)
        assert.equal(landed().length, 6)
        for (const key of keys) assert.equal(readFileSync(captureFile(key), 'utf8'), key, 'each capture holds its exact bytes')
      } finally {
        timers.restore()
        try { unlinkSync(lockFile) } catch {}
      }
    `)
  } finally {
    w.cleanup()
  }
})

test('one capture tick attempts exactly five in queue order and drops none (#2625, guard)', async () => {
  const { questionFilesLockPath } = await import('../scripts/question-prune.ts')
  const source12 = `# Progress\n\n## Synthetic\n${block('order001', 'codex', 'waiting', isoAgo(HOUR), `### Twelve questions\n${Array.from({ length: 12 }, (_, i) => `- [?] Order ask ${i + 1}, OK?`).join('\n')}`)}`
  const w = makeTempWorld('ab-capture-order-')
  try {
    const worker = writeCliFlushWorker(w, source12)
    runCliFlushScript(w, worker, questionFilesLockPath(w.path), `${HOLD_DELAYS}
      runtime.view()
      const keys = [...runtime.pendingQuestionCaptures.keys()]
      assert.equal(keys.length, 12)
      runtime.flushQuestionCaptures(5)
      assert.deepEqual(keys.filter(key => existsSync(captureFile(key))), keys.slice(0, 5), 'the first five in queue order landed')
      assert.deepEqual([...runtime.pendingQuestionCaptures.keys()], keys.slice(5), 'the other seven are still queued, in order')
    `)
  } finally {
    w.cleanup()
  }
})

test('the capture retry timer never keeps the process alive (#2625, guard)', async () => {
  const { questionFilesLockPath } = await import('../scripts/question-prune.ts')
  const source6 = `# Progress\n\n## Synthetic\n${block('unref001', 'codex', 'waiting', isoAgo(HOUR), `### Six questions\n${Array.from({ length: 6 }, (_, i) => `- [?] Unref ask ${i + 1}, OK?`).join('\n')}`)}`
  const w = makeTempWorld('ab-capture-unref-')
  try {
    const worker = writeCliFlushWorker(w, source6)
    runCliFlushScript(w, worker, questionFilesLockPath(w.path), `${HOLD_DELAYS}
      writeLiveLock()
      const timers = holdDelays()
      try {
        runtime.view()
        const started = performance.now()
        while (timers.held.length === 0 && performance.now() - started < 500) await nextTick()
        const armed = [timers.held[0]]
        for (let n = 0; n < 3; n += 1) { fireNext(timers); armed.push(timers.held[0]) }
        assert.ok(armed.every(timer => timer !== undefined && timer.isUnref), 'every retry timer is unref()ed')
      } finally {
        timers.restore()
        try { unlinkSync(lockFile) } catch {}
      }
    `)
  } finally {
    w.cleanup()
  }
})

test('queued captures land without a restart once --fix moves the abandoned question gate (#2625)', async () => {
  const { questionFilesLockPath } = await import('../scripts/question-prune.ts')
  const w = makeTempWorld('ab-capture-gate-')
  let server
  const lock = questionFilesLockPath(w.path)
  const gate = `${lock}.recover`
  try {
    const asks = Array.from({ length: 6 }, (_, i) => `- [?] Gate ask ${i + 1}, OK?`).join('\n')
    const board = '## Synthetic project\n' + block('gate0001', 'codex', 'waiting', isoAgo(HOUR), `### Gate task\n${asks}`)
    writeFileSync(w.path, board)
    const ledger = observeQuestions(emptyQuestions(), parseProgress(board), null, [], Date.now() - 60_000, true, 'seed').ledger
    assert.equal(ledger.records.length, 6)
    writeFileSync(questionsPath(w.path), questionsJson(ledger))
    const expected = ledger.records.map(record => {
      const text = captureJson(record, 'unresolved')
      return { file: capturePath(w.path, sha256(text)), text }
    })
    server = await startCliServe(w)
    const exited = spawnSync(process.execPath, ['-e', ''])
    assert.equal(exited.status, 0)
    const dead = JSON.stringify({ version: 1, pid: exited.pid, started: Date.now() - 120_000, token: '0'.repeat(32) })
    writeAt(lock, dead, Date.now() - 120_000)
    // A gate with no readable owner is one a writer never clears by itself (#2256); doctor --fix moves it.
    const unreadable = '\0'.repeat(92)
    writeAt(gate, unreadable, Date.now() - 120_000)
    const reply = await server.call('GET', '/api/board')
    assert.equal(reply.status, 200, reply.body)
    await new Promise(done => setTimeout(done, 400))
    assert.equal(listCaptures(w.dir, w.path).length, 0, 'the abandoned gate keeps the captures queued')

    const fixed = spawnSync(process.execPath, ['--experimental-transform-types', '--import', pathToFileURL(w.loader).href, BOARD_CLI, '--doctor', '--fix', '--json', '--progress-file', w.path, '--home', w.dir, '--lang', 'en'], {
      env: w.env, encoding: 'utf8', timeout: 30_000, windowsHide: true,
    })

    // No request and no restart: the page's own retry takes the lock back.
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline && listCaptures(w.dir, w.path).length < 6) await new Promise(done => setTimeout(done, 25))
    assert.equal(listCaptures(w.dir, w.path).length, 6, 'all 6 queued captures land once the gate is moved: ' + fixed.stdout.slice(0, 400) + fixed.stderr.slice(0, 400))
    for (const item of expected) assert.equal(existsSync(item.file) ? readFileSync(item.file, 'utf8') : null, item.text)
    assert.equal(existsSync(gate), false, 'the gate is moved aside')
    const asides = readdirSync(w.dir).filter(name => name.startsWith(`${basename(gate)}.doctor-`) && name.endsWith('.aside'))
    assert.equal(asides.length, 1)
    assert.equal(readFileSync(join(w.dir, asides[0]), 'utf8'), unreadable)
  } finally {
    await server?.stop().catch(() => undefined)
    w.cleanup()
  }
})

test('drainQuestionCaptures waits once for a brief writer and stops immediately when the question lock stays busy (#2257)', async () => {
  const { questionFilesLockPath } = await import('../scripts/question-prune.ts')
  const source = `# Progress\n\n## Synthetic\n${block('drain001', 'codex', 'waiting', isoAgo(HOUR), `### Five questions\n${Array.from({ length: 5 }, (_, i) => `- [?] Drain ask ${i + 1}, OK?`).join('\n')}`)}`

  // Subcase A: brief writer (< 2 s) finishes and first drain waits once and lands all 5 captures.
  const wBrief = makeTempWorld('ab-capture-drain-brief-')
  try {
    const workerBrief = writeCliFlushWorker(wBrief, source)
    runCliFlushScript(wBrief, workerBrief, questionFilesLockPath(wBrief.path), `
      const childCode = \`
        const { writeFileSync, unlinkSync } = require('node:fs');
        writeFileSync(\${JSON.stringify(lockFile)}, JSON.stringify({ version: 1, pid: process.pid, started: Date.now(), token: '2'.repeat(32) }));
        process.stdout.write('LOCKED\\\\n');
        setTimeout(() => { try { unlinkSync(\${JSON.stringify(lockFile)}); } catch {} process.exit(0); }, 250);
      \`
      const holder = spawn(process.execPath, ['-e', childCode], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      try {
        await new Promise((resolveReady, rejectReady) => {
          let out = ''
          const timer = setTimeout(() => rejectReady(new Error('holder did not print LOCKED')), 5_000)
          holder.stdout.setEncoding('utf8').on('data', chunk => {
            out += chunk
            if (out.includes('LOCKED')) { clearTimeout(timer); resolveReady() }
          })
          holder.once('error', err => { clearTimeout(timer); rejectReady(err) })
        })
        runtime.view()
        runtime.drainQuestionCaptures()
        assert.equal(runtime.pendingQuestionCaptures.size, 0, 'drainQuestionCaptures must wait for brief writer and drain all captures')
        assert.equal(landed().length, 5)
      } finally {
        if (holder.exitCode === null) try { holder.kill() } catch {}
        holder.stdout?.destroy()
        holder.stderr?.destroy()
        try { unlinkSync(lockFile) } catch {}
      }
    `)
  } finally {
    wBrief.cleanup()
  }

  // Subcase B: persistent live writer (> 2 s) waits once (~2 s) and breaks instead of 5 x 2 s.
  const wBusy = makeTempWorld('ab-capture-drain-busy-')
  try {
    const workerBusy = writeCliFlushWorker(wBusy, source)
    runCliFlushScript(wBusy, workerBusy, questionFilesLockPath(wBusy.path), `
      writeLiveLock()
      runtime.view()
      const started = performance.now()
      let failures = 0
      try {
        failures = countCaptureBusyLines(() => runtime.drainQuestionCaptures())
      } finally {
        try { unlinkSync(lockFile) } catch {}
      }
      const elapsedMs = performance.now() - started
      assert.equal(failures, 1, 'drainQuestionCaptures must stop after first LOCK_BUSY instead of 5 attempts, got ' + failures)
      assert.ok(elapsedMs < 5_000, 'drainQuestionCaptures waited too long: ' + elapsedMs + ' ms')
      assert.equal(runtime.pendingQuestionCaptures.size, 5)
    `)
  } finally {
    wBusy.cleanup()
  }
})

test('question-file pruning removes stale torn ledgers and day-old temps only when verified and ledger is readable (#254)', async () => {
  const { pruneQuestionFiles } = await import('../scripts/question-prune.ts')
  const w = makeTempWorld('ab-prune-leftovers-')
  try {
    const ledgerName = 'progress-questions.json'
    writeFileSync(questionsPath(w.path), questionsJson(emptyQuestions()))
    const torn = [1, 2, 3, 4, 5].map(n => join(w.dir, `${ledgerName}.torn-${now - n * HOUR}-synthetic`))
    torn.forEach((file, index) => writeAt(file, index === 3 ? questionsJson(emptyQuestions()) : '{"version":1,"rec', now - index * 1_000))
    const weekOld = writeAt(join(w.dir, `${ledgerName}.torn-${now - 8 * DAY}-old`), '{"version":1,"rec', now - 8 * DAY)
    const oldTemp = writeAt(join(w.dir, `${ledgerName}.tmp-1234-1`), '{"version":1}', now - 2 * DAY)
    const youngTemp = writeAt(join(w.dir, `${ledgerName}.tmp-1234-2`), '{"version":1}', now - HOUR)

    const res1 = pruneQuestionFiles({ path: w.path, now })
    assert.equal(res1.leftoversRemoved, 3)
    assert.equal(readdirSync(w.dir).includes(`${ledgerName}.torn-${now - 4 * HOUR}-synthetic`), true) // valid ledger kept
    assert.equal(readdirSync(w.dir).includes(`${ledgerName}.torn-${now - 5 * HOUR}-synthetic`), false)
    assert.equal(readdirSync(w.dir).includes(`${ledgerName}.torn-${now - 8 * DAY}-old`), false)
    assert.equal(readdirSync(w.dir).includes(`${ledgerName}.tmp-1234-1`), false)
    assert.equal(readdirSync(w.dir).includes(`${ledgerName}.tmp-1234-2`), true)

    // Without a readable main ledger, a day-old temp copy must stay.
    writeFileSync(questionsPath(w.path), '{"version":1,"broken":')
    const keptTemp = writeAt(join(w.dir, `${ledgerName}.4321.1.board-tmp`), '{"version":1}', now - 2 * DAY)
    const res2 = pruneQuestionFiles({ path: w.path, now })
    assert.equal(res2.leftoversRemoved, 0)
    assert.equal(readdirSync(w.dir).includes(`${ledgerName}.4321.1.board-tmp`), true)
    assert.ok(keptTemp && oldTemp && weekOld && youngTemp)
  } finally { w.cleanup() }
})

test('question-file pruning caps removals at 200 per sweep across leftovers, captures and proofs (#254)', async () => {
  const { PRUNED_PER_SWEEP, pruneQuestionFiles } = await import('../scripts/question-prune.ts')
  const w = makeTempWorld('ab-prune-cap-')
  try {
    assert.equal(PRUNED_PER_SWEEP, 200)
    const ledgerName = 'progress-questions.json'
    writeFileSync(questionsPath(w.path), questionsJson(emptyQuestions()))
    writeFileSync(answeredPath(w.path), answeredJson([]))
    for (let n = 0; n < 150; n += 1) {
      writeAt(join(w.dir, `${ledgerName}.torn-${now - 8 * DAY - n}-${4000 + n}`), '{"version":1,"rec', 1000 + n)
    }
    for (let n = 0; n < 96; n += 1) {
      const cKey = `cap proof ${n}`
      writeAt(questionProofPath(w.path, 'consumed', sha256(cKey)), questionProofJson('consumed', sha256(cKey)), 2000 + n * 10)
    }
    const first = pruneQuestionFiles({ path: w.path, now })
    assert.equal(first.removed, 200)
    assert.equal(first.leftoversRemoved, 150)
    assert.equal(first.proofsRemoved, 50)
    assert.equal(listProofs(w.dir, w.path, 'consumed').length, 46)

    const second = pruneQuestionFiles({ path: w.path, now })
    assert.equal(second.removed, 30)
    assert.equal(second.proofsRemoved, 30)
    assert.equal(listProofs(w.dir, w.path, 'consumed').length, 16)
  } finally { w.cleanup() }
})

test('question-file pruning re-reads covers and proofs before unlink and aborts when damaged (#254)', async () => {
  const { pruneQuestionFiles } = await import('../scripts/question-prune.ts')
  const w = makeTempWorld('ab-prune-recheck-')
  try {
    const board = '## Synthetic project\n' + block('recheck1', 'codex', 'waiting', isoAgo(HOUR), '### Recheck\n- [?] Recheck ask, OK?')
    const ledger = observeQuestions(emptyQuestions(), parseProgress(board), null, [], now - 10_000, true, 'seed').ledger
    const open = ledger.records[0]
    assert.ok(open)
    writeFileSync(questionsPath(w.path), questionsJson(ledger))
    writeFileSync(answeredPath(w.path), answeredJson([]))

    const versions = Array.from({ length: 20 }, (_, version) => ({ ...open, source: { ...open.source, data: JSON.stringify({ version }) } }))
    const files = versions.map((record, version) => {
      const text = captureJson(record, 'unresolved')
      return writeAt(capturePath(w.path, sha256(text)), text, now - 100_000 + version * 1_000)
    })
    const coverFile = files[19]
    const damagedRes = pruneQuestionFiles({
      path: w.path,
      now,
      beforeSweepCommit: () => writeFileSync(coverFile, '{"broken":true'),
    })
    assert.equal(damagedRes.removed, 0)
    assert.equal(damagedRes.abortedReason, 'recheck-failed')
    assert.equal(listCaptures(w.dir, w.path).length, 20)

    // Restore valid cover and instead damage a redundant proof mid-sweep.
    const validCoverText = captureJson(versions[19], 'unresolved')
    writeAt(coverFile, validCoverText, now - 100_000 + 19 * 1_000)
    const proofFiles = Array.from({ length: 20 }, (_, n) => {
      const cKey = `recheck proof ${n}`
      return writeAt(questionProofPath(w.path, 'consumed', sha256(cKey)), questionProofJson('consumed', sha256(cKey)), now - 100_000 + n * 1_000)
    })
    const badProof = proofFiles[0]
    const damagedProofRes = pruneQuestionFiles({
      path: w.path,
      now,
      beforeSweepCommit: () => writeFileSync(badProof, '{"broken":true'),
    })
    assert.equal(damagedProofRes.removed, 0)
    assert.equal(damagedProofRes.abortedReason, 'recheck-failed')
    assert.equal(listProofs(w.dir, w.path, 'consumed').length, 20)
    assert.equal(listCaptures(w.dir, w.path).length, 20)
  } finally { w.cleanup() }
})

test('question-file pruning aborts when ledger or answered changes mid-sweep or answered is unreadable (#254)', async () => {
  const { pruneQuestionFiles } = await import('../scripts/question-prune.ts')
  const w = makeTempWorld('ab-prune-abort-')
  try {
    writeFileSync(questionsPath(w.path), questionsJson(emptyQuestions()))
    writeFileSync(answeredPath(w.path), '{"broken":')
    for (let n = 0; n < 20; n += 1) {
      const cKey = `abort proof ${n}`
      writeAt(questionProofPath(w.path, 'consumed', sha256(cKey)), questionProofJson('consumed', sha256(cKey)), now - 100_000 + n * 1_000)
    }
    const invalidAns = pruneQuestionFiles({ path: w.path, now })
    assert.equal(invalidAns.removed, 0)
    assert.equal(invalidAns.abortedReason, 'answered-unreadable')
    assert.equal(listProofs(w.dir, w.path, 'consumed').length, 20)

    writeFileSync(answeredPath(w.path), answeredJson([]))
    const changedLedger = pruneQuestionFiles({
      path: w.path,
      now,
      beforeSweepCommit: () => writeFileSync(questionsPath(w.path), questionsJson({ ...emptyQuestions(), next: 2 })),
    })
    assert.equal(changedLedger.removed, 0)
    assert.equal(changedLedger.abortedReason, 'changed')
    assert.equal(listProofs(w.dir, w.path, 'consumed').length, 20)

    const changedAnswered = pruneQuestionFiles({
      path: w.path,
      now,
      beforeSweepCommit: () => writeFileSync(answeredPath(w.path), answeredJson(['another-key'])),
    })
    assert.equal(changedAnswered.removed, 0)
    assert.equal(changedAnswered.abortedReason, 'changed')
    assert.equal(listProofs(w.dir, w.path, 'consumed').length, 20)
  } finally { w.cleanup() }
})

test('question-file pruning skips while question captures or proofs are pending (#254)', async () => {
  const { pruneQuestionFiles } = await import('../scripts/question-prune.ts')
  const w = makeTempWorld('ab-prune-pending-')
  try {
    writeFileSync(questionsPath(w.path), questionsJson(emptyQuestions()))
    writeFileSync(answeredPath(w.path), answeredJson([]))
    for (let n = 0; n < 20; n += 1) {
      const cKey = `pending proof ${n}`
      writeAt(questionProofPath(w.path, 'consumed', sha256(cKey)), questionProofJson('consumed', sha256(cKey)), now - 100_000 + n * 1_000)
    }
    const r1 = pruneQuestionFiles({ path: w.path, now, hasPending: () => true })
    assert.equal(r1.removed, 0)
    assert.equal(r1.abortedReason, 'pending')

    let pendingNow = false
    const r2 = pruneQuestionFiles({
      path: w.path,
      now,
      hasPending: () => pendingNow,
      beforeSweepCommit: () => { pendingNow = true },
    })
    assert.equal(r2.removed, 0)
    assert.equal(r2.abortedReason, 'pending')
    assert.equal(listProofs(w.dir, w.path, 'consumed').length, 20)
  } finally { w.cleanup() }
})

test('question-file pruning refuses to unlink non-regular entries and continues safely when a target vanishes with ENOENT (#254)', async () => {
  const { pruneQuestionFiles } = await import('../scripts/question-prune.ts')
  const w = makeTempWorld('ab-prune-nonreg-')
  try {
    writeFileSync(questionsPath(w.path), questionsJson(emptyQuestions()))
    writeFileSync(answeredPath(w.path), answeredJson([]))
    const dirLeftover = join(w.dir, `progress-questions.json.torn-${now - 8 * DAY}-dir`)
    mkdirSync(dirLeftover)

    const outside = join(w.dir, 'outside-target.txt')
    writeFileSync(outside, 'keep-me')
    const symlinkLeftover = join(w.dir, `progress-questions.json.torn-${now - 8 * DAY}-link`)
    let symlinkMade = false
    try {
      symlinkSync(outside, symlinkLeftover)
      symlinkMade = true
    } catch {}

    const proofPaths = Array.from({ length: 19 }, (_, n) => {
      const cKey = `vanish proof ${n}`
      return writeAt(questionProofPath(w.path, 'consumed', sha256(cKey)), questionProofJson('consumed', sha256(cKey)), now - 100_000 + n * 1_000)
    })
    const removedCallbacks = []
    let firstDeleted = false
    const res = pruneQuestionFiles({
      path: w.path,
      now,
      beforeUnlink: target => {
        if (!firstDeleted && target === proofPaths[0]) {
          firstDeleted = true
          rmSync(target)
        }
      },
      onRemoved: names => removedCallbacks.push(...names),
    })
    assert.equal(res.proofsRemoved, 2)
    assert.equal(readdirSync(w.dir).includes(`progress-questions.json.torn-${now - 8 * DAY}-dir`), true)
    if (symlinkMade) {
      assert.equal(readdirSync(w.dir).includes(`progress-questions.json.torn-${now - 8 * DAY}-link`), true)
      assert.equal(readFileSync(outside, 'utf8'), 'keep-me')
    }
    assert.equal(listProofs(w.dir, w.path, 'consumed').length, 16)
    assert.equal(removedCallbacks.length, 2)
  } finally { w.cleanup() }
})

test('question-file pruning fast-paths at or below the floor of 16 without reading captures or proofs (#254)', async () => {
  const { pruneQuestionFiles } = await import('../scripts/question-prune.ts')
  const w = makeTempWorld('ab-prune-floor-')
  try {
    // Deliberately unreadable ledger and corrupt capture at floor: fast path must skip Phase B reads.
    writeFileSync(questionsPath(w.path), '{"corrupt":')
    writeFileSync(answeredPath(w.path), '{"corrupt":')
    for (let n = 0; n < 16; n += 1) {
      const hash = `${n.toString(16).padStart(2, '0')}${'a'.repeat(62)}`
      writeAt(capturePath(w.path, hash), '{"corrupt":', now - 10_000 + n * 100)
      writeAt(questionProofPath(w.path, 'retired', hash), '{"corrupt":', now - 10_000 + n * 100)
      writeAt(questionProofPath(w.path, 'consumed', hash), '{"corrupt":', now - 10_000 + n * 100)
    }
    const res = pruneQuestionFiles({ path: w.path, now })
    assert.equal(res.removed, 0)
    assert.equal(res.abortedReason, undefined)
    assert.equal(listCaptures(w.dir, w.path).length, 16)
    assert.equal(listProofs(w.dir, w.path, 'retired').length, 16)
    assert.equal(listProofs(w.dir, w.path, 'consumed').length, 16)
  } finally { w.cleanup() }
})

test('question-file pruning aborts when a capture is added before commit or the question-files lock is held (#254)', async () => {
  const { pruneQuestionFiles, questionFilesLockPath } = await import('../scripts/question-prune.ts')
  const w = makeTempWorld('ab-prune-capture-race-')
  try {
    writeFileSync(questionsPath(w.path), questionsJson(emptyQuestions()))
    writeFileSync(answeredPath(w.path), answeredJson([]))
    const oldestRecord = {
      id: 'ab-prune-race-0',
      words: 'Approve migration?',
      asked: '2026-11-01T10:00:00Z',
      updated: '2026-11-01T10:01:00Z',
      scope: JSON.stringify(['proj', 'claude', 'r0000001']),
      resolved: 'answered',
    }
    for (let n = 0; n < 17; n += 1) {
      const id = n === 0 ? oldestRecord.id : `ab-prune-race-${n}`
      writeAt(questionProofPath(w.path, 'retired', sha256(id)), questionProofJson('retired', sha256(id)), now - 100_000 + n * 1_000)
    }

    const r1 = pruneQuestionFiles({
      path: w.path,
      now,
      beforeSweepCommit: () => {
        const capText = captureJson(oldestRecord, 'resolved')
        writeFileSync(capturePath(w.path, sha256(capText)), capText)
      },
    })
    assert.equal(r1.removed, 0)
    assert.equal(r1.proofsRemoved, 0)
    assert.equal(r1.abortedReason, 'changed')
    assert.equal(existsSync(questionProofPath(w.path, 'retired', sha256(oldestRecord.id))), true)

    rmSync(capturePath(w.path, sha256(captureJson(oldestRecord, 'resolved'))))
    const lockFile = questionFilesLockPath(w.path)
    const r2 = withLocalLock(lockFile, () => pruneQuestionFiles({ path: w.path, now, lockWaitMs: 0 }))
    assert.equal(r2.removed, 0)
    assert.equal(r2.proofsRemoved, 0)
    assert.equal(r2.abortedReason, 'locked')
    assert.equal(listProofs(w.dir, w.path, 'retired').length, 17)

    let sawLock = false
    const r3 = pruneQuestionFiles({
      path: w.path,
      now,
      beforeUnlink: () => {
        sawLock = existsSync(lockFile)
      },
    })
    assert.equal(sawLock, true)
    assert.equal(existsSync(lockFile), false)
    assert.equal(r3.proofsRemoved, 1)
    assert.equal(existsSync(questionProofPath(w.path, 'retired', sha256(oldestRecord.id))), false)
    assert.equal(listProofs(w.dir, w.path, 'retired').length, 16)
  } finally { w.cleanup() }
})

// What Archive all under Stopped may take (#2682), by the titles of the blocks: never one that `--tidy --stopped` leaves.
const titlesOf = (text, { askers = [], staleMs = STALE_MS } = {}) => {
  const taken = stoppedBlocks(ownBlocks(text, parseProgress(text)), askers, now, staleMs)
  const bulk = previewTidy(text, { kind: 'stopped' }, now, EN, staleMs).candidates.map(one => one.ref.session)
  for (const one of taken) assert.ok(bulk.includes(one.span.session), `${one.task.title}: --tidy --stopped leaves it`)
  return taken.map(one => one.task.title)
}
const agoAt = ms => new Date(now - ms).toISOString()
const OPEN = '- [x] First step\n- [ ] Next step'

test('Archive all takes only a closed block with one open task and nothing that asks (#2682)', () => {
  const one = (session, title, { state = 'ended', body = `### ${title}\n${OPEN}` } = {}) => block(session, 'codex', state, agoAt(HOUR), body)
  const takes = {
    'a plain stopped one': one('a1', 'Plain'),
    'one with a line the board does not know': one('a2', 'Noted', { body: `### Noted\nA line of text.\n${OPEN}` }),
    'one whose context only writes about the mark': one('a3', 'Writes', { body: `### Writes\n> Context: a step with [?] asks\n${OPEN}` }),
  }
  const leaves = {
    'a second task that asks': one('b1', 'Holds', { body: `### Holds\n${OPEN}\n### Mine\n- [?] Publish?` }),
    'a second task that is finished': one('b2', 'Holds done', { body: `### Holds done\n${OPEN}\n### Mine\n- [x] Done` }),
    'a second heading without a step': one('b3', 'Holds a heading', { body: `### Holds a heading\n${OPEN}\n### Mine` }),
    'a step that asks': one('b4', 'Asks', { body: '### Asks\n- [?] Publish?' }),
    'a step that asks, with a comment in its brackets': one('b9', 'Asks quietly', { body: `### Asks quietly\n${OPEN}\n- [<!--tag-->?] Publish?` }),
    'a finished one': one('b5', 'Finished', { body: '### Finished\n- [x] First step' }),
    'a state of done': one('b6', 'Done', { state: 'done' }),
    'no title': one('b7', '', { body: OPEN }),
    'no end line': one('b8', 'Open').replace(/<!-- \/auto.*\n/, ''),
  }
  // Before the first project too, where a task the person keeps has no project to be found by.
  for (const under of ['', '## Synthetic\n']) {
    for (const [what, text] of Object.entries(takes)) assert.equal(titlesOf(`# Progress\n\n${under}${text}`).length, 1, `${what}, ${under || 'no project'}`)
    for (const [what, text] of Object.entries(leaves)) assert.deepEqual(titlesOf(`# Progress\n\n${under}${text}`), [], `${what}, ${under || 'no project'}`)
  }
  assert.deepEqual(titlesOf(`# Progress\n\n## A\n${one('c1', 'First copy')}\n## B\n${one('c1', 'Second copy')}\n${one('c2', 'Single')}`), ['Single'], 'one session on two blocks names neither')
  // Of a task the person keeps outside the block nothing is asked: it does not leave.
  assert.deepEqual(titlesOf(`# Progress\n\n## A\n${one('d1', 'Plain')}\n### Mine\n- [?] Publish?`), ['Plain'])
})

test('Archive all takes a session that has ended or was quiet for 12 hours, and leaves every other (#2682)', () => {
  const live = (state, ms) => `# Progress\n\n## A\n${block('e1', 'codex', state, agoAt(ms), `### T\n${OPEN}`)}`
  assert.deepEqual(titlesOf(live('ended', 60_000)), ['T'], 'ended a minute ago')
  // paused: a state the board does not know, which another program may write.
  for (const state of ['working', 'waiting', 'paused']) {
    assert.deepEqual(titlesOf(live(state, 60_000)), [], `${state}, a minute ago`)
    assert.deepEqual(titlesOf(live(state, HOUR)), [], `${state}, an hour ago`)
    assert.deepEqual(titlesOf(live(state, STALE_MS)), [], `${state}, at the limit`)
    assert.deepEqual(titlesOf(live(state, STALE_MS + 1)), ['T'], `${state}, past the limit`)
    assert.deepEqual(titlesOf(live(state, STALE_MS + HOUR), { staleMs: 2 * STALE_MS }), [], `${state}, under a longer limit of the person's own`)
    assert.deepEqual(titlesOf(live(state, -HOUR)), [], `${state}, a time in the future proves nothing`)
    assert.deepEqual(titlesOf(live(state, HOUR).replace(/ updated=\S+/, '')), [], `${state}, no time proves nothing`)
  }
})

test('Archive all leaves the session a question belongs to, whichever of its three ids the question card has (#2682)', () => {
  const full = 'f1110001-2222-4333-8444-555566667777', fnv = blockId('codex', full)
  const text = (resume, agent = 'codex') => `# Progress\n\n## A\n${block('f1', agent, 'ended', agoAt(HOUR), `### Asks\n${OPEN}`).replace(' state=', `${resume ? ` resume=${resume}` : ''} state=`)}\n${block('f2', 'codex', 'ended', agoAt(HOUR), `### Without id\n${OPEN}`)}\n${block('f3', 'grok', 'ended', agoAt(HOUR), `### Other agent\n${OPEN}`)}`
  const all = ['Asks', 'Without id', 'Other agent'], card = (session, more = {}) => ({ agent: 'codex', session, where: 'other', ...more })
  const left = (written, view) => titlesOf(written, { askers: askersOf({ waiting: [], ...view }) })
  assert.deepEqual(left(text(full), { waiting: [card('f1')] }), ['Without id', 'Other agent'], 'the id of the block')
  assert.deepEqual(left(text(full), { waiting: [card('f1110001', { nativeSession: full })] }), ['Without id', 'Other agent'], 'the full id, beside the short name a card shows')
  for (const list of ['waiting', 'reminder', 'older', 'provisional']) assert.deepEqual(left(text(full), { [list]: [card(fnv, { isInbox: true })] }), ['Without id', 'Other agent'], `the id made from the full one, on a card under ${list}`)
  // A block may carry the full id as its session and no resume=: the inbox names it by the id made from that one.
  const long = text().replaceAll('session=f1 ', `session=${full} `).replaceAll('session=f1 -->', `session=${full} -->`)
  assert.deepEqual(left(long, { older: [card(fnv, { isInbox: true })] }), ['Without id', 'Other agent'], 'the full id as the id of the block')
  assert.deepEqual(left(text(full), { waiting: [{ ...card('f1'), agent: 'grok' }] }), all, 'another agent with that id is another session')
  // An inbox question whose session no block names may be of any block of its agent that lacks the full id.
  assert.deepEqual(left(text(), { older: [card(fnv, { isInbox: true })] }), ['Other agent'])
  // One kept from an archived session keeps that session when it is on the board again, and no other.
  assert.deepEqual(left(text(full), { older: [card(fnv, { isInbox: true, isKept: true })] }), ['Without id', 'Other agent'], 'kept, its session back')
  assert.deepEqual(left(text(), { older: [card(fnv, { isInbox: true, isKept: true })] }), all, 'kept, its session gone')
  // A question that is hidden, left by a block that is gone, or written by hand holds nothing.
  assert.deepEqual(left(text(), { hidden: [card(fnv, { isInbox: true })] }), all, 'hidden')
  assert.deepEqual(left(text(), { older: [card('f9')] }), all, 'of a block that is gone')
  assert.deepEqual(left(text(), { waiting: [{ agent: '', session: '', where: 'manual' }] }), all, 'by hand')
})

test('the fingerprint of a block changes with its project and with every line of it (#2682)', () => {
  const printOf = text => ownBlocks(text, parseProgress(text)).blocks[0].print
  const text = `# Progress\n\n## A\n${block('g1', 'codex', 'ended', agoAt(HOUR), `### T\n> Context: apple\n${OPEN}`)}`
  assert.match(printOf(text), /^[0-9a-f]{32}$/)
  assert.equal(printOf(text), printOf(`${text}\n### Another\n- [ ] x\n`))
  for (const [from, to] of [['## A', '## B'], ['apple', 'pear'], ['state=ended', 'state=waiting'], ['First step', 'First  step']]) assert.notEqual(printOf(text), printOf(text.replace(from, to)), from)
})

// After another write, Undo of Archive all judges no session's identity: a marker that was not there right after the press refuses.
test('Undo of Archive all after another write puts the blocks back when every block on the board stood there before, and is refused for any other (#2682)', () => {
  const full = 'a1110001-2222-4333-8444-555566667777'
  const one = (title, session, more = '', body = OPEN) => `<!-- auto session=${session}${more} state=ended updated=${agoAt(HOUR)} -->\n### ${title}\n${body}\n<!-- /auto session=${session} -->`
  const undo = (left, write, there = []) => {
    const before = `# Progress\n\n## A\n${[left, ...there].join('\n\n')}\n\n### Mine\n- [ ] Open\n`
    const spans = scanBlocks(linesOf(before)).slice(0, 1), after = removeSpans(before, spans), now = write(after)
    assert.notEqual(now, after, 'the write changed something')
    return applyUndo(now, recordBlocks(before, after, spans, { archiveEntries: [] }), false)
  }
  const adds = block => text => text.replace('### Mine', `${block}\n\n### Mine`)
  const left = one('Left', 'a1110001', ` agent=codex resume=${full}`), beside = one('Beside', 'b2220001', ' agent=codex')
  const goesOn = {
    'a session that stayed writes its next step': [left, text => text.replace('### Beside', '### Beside, next step').replace(/updated=\S+/, `updated=${agoAt(0)}`), [beside]],
    'a task kept by hand is edited': [left, text => text.replace('- [ ] Open\n', '- [x] Open\n- [ ] Next\n'), [beside]],
    'another session leaves': [left, text => text.replace(beside, ''), [beside]],
    'a copy with the same full id, there before the press, stays as it is': [left, text => `${text}- [ ] More\n`, [one('Copy', 'c3330009', ` agent=codex resume=${full}`)]],
  }
  for (const [what, [own, write, there]] of Object.entries(goesOn)) {
    const undone = undo(own, write, there)
    assert.ok(undone.ok && undone.text.includes(own), `${what}: ${JSON.stringify(undone)}`)
  }
  const refused = {
    'the same block again': [left, adds(left)],
    'the same id with another AI': [left, adds(one('Back', 'a1110001', ' agent=grok'))],
    'the full id under another short id': [left, adds(one('Back', 'c3330009', ` agent=codex resume=${full}`))],
    'resume= after the full id as its session': [one('Left', full), adds(one('Back', 'a1110001', ` agent=claude resume=${full}`))],
    'the full id as its session after resume=': [one('Left', 'a1110001', ` agent=claude resume=${full}`), adds(one('Back', full))],
    'an old block that names its session by a digest, back from the inbox': [one('Left', '6cff5a7b', ` agent=codex owner=${'0'.repeat(64)}`), adds(one('Back', '638cf3ea', ` agent=codex resume=${full}`))],
    'a session of another AI that nobody has seen': [left, adds(one('New', 'd4440001', ' agent=grok'))],
    'a block that stayed, now with a full id': [left, text => text.replace('session=b2220001 agent=codex', `session=b2220001 agent=codex resume=${full}`), [beside]],
    'a second block with the marker of one that stayed': [left, adds(beside), [beside]],
    'a second section of the project\'s name since the press': [left, text => `${text}\n## A\n### Twin\n- [ ] Open\n`],
    'a second section of the project\'s name from before the press': [left, text => `${text}- [ ] More\n`, ['## A\n### Twin\n- [ ] Open']],
  }
  for (const [what, [own, write, there]] of Object.entries(refused)) assert.deepEqual(undo(own, write, there), { ok: false, reason: 'changed' }, what)
})
