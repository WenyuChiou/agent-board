// Real bundled CLI subprocesses in disposable homes; only the requested filesystem calls
// are fault-injected. These are not live agent sessions or actual disk/permission failures.
import { codexHomes } from './helpers/codex-env.mjs'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readdirSync, renameSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BOARD_SCRIPT } from '../hooks/board-script.ts'
import { EN } from '../hooks/strings-en.ts'
import { ZH_TW } from '../hooks/i18n.ts'
import { ZH_CN } from '../hooks/strings-zh-cn.ts'

const NOW = Date.UTC(2026, 9, 17, 12)
const month = `${new Date(NOW).getFullYear()}-${String(new Date(NOW).getMonth() + 1).padStart(2, '0')}`
const FILE = '## Synthetic\n### Keep the evidence\n- [ ] Verify the result\n'
const HISTORY = '# Existing history\nKEEP_OLD_HISTORY_7C4\n'

const fixture = run => {
  const dir = mkdtempSync(join(tmpdir(), 'board-storage-'))
  try {
    const paths = {
      board: join(dir, 'progress.md'),
      archive: join(dir, `progress-archive-${month}.md`),
      journal: join(dir, `progress-journal-${month}.md`),
    }
    for (const [kind, path] of Object.entries(paths)) writeFileSync(path, kind === 'board' ? FILE : HISTORY)
    const script = join(dir, 'agent-board.mjs')
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path: paths.board, lang: 'en' })}\n${BOARD_SCRIPT}`)
    const play = (key, fault = '', lang = 'en', isWatch = false, args = []) => {
      const preload = join(dir, 'fault.cjs')
      writeFileSync(preload, `const fs = require('node:fs')\nconst { syncBuiltinESMExports } = require('node:module')\nDate.now = () => ${NOW}\n${fault}\nsyncBuiltinESMExports()\n`)
      return spawnSync(process.execPath, ['-r', preload, script, '--lang', lang, ...(args.length ? args : isWatch ? ['--watch'] : ['--keys', key])], {
        cwd: dir, encoding: 'utf8', timeout: 10000,
        env: { ...process.env, HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: dir, ...codexHomes(join(dir, '.codex')), CLAUDE_PROGRESS_FILE: paths.board, NO_COLOR: '1' },
      })
    }
    run({ dir, paths, play })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// isUnchanged: the press took back everything it wrote, so it says nothing was changed (#248);
// otherwise it must never say so.
const failed = (result, path, code, lang = 'en', isUnchanged = false, isRead = false) => {
  const s = { en: EN, 'zh-TW': ZH_TW, 'zh-CN': ZH_CN }[lang]
  assert.equal(result.error, undefined)
  assert.equal(result.status, 1, result.stdout + result.stderr)
  const said = result.stdout + result.stderr
  assert.ok(said.includes(path.endsWith('progress.md') ? 'your progress file' : basename(path)), said)
  assert.ok(!said.includes(path), said)
  // A read that fails never says the file is read-only (#342); a write that fails keeps it.
  const why = code === 'EACCES' ? (isRead ? s.storageUnreadable : s.storageReadOnly) : code === 'ENOSPC' ? s.storageFull : s.storageUnknown
  assert.ok(said.includes(why), said)
  assert.ok(!said.includes(code), said)
  assert.ok(!(result.stdout + result.stderr).includes('Done:'))
  assert.ok(!(result.stdout + result.stderr).includes('Archived “'))
  assert.equal(/nothing (was )?changed|沒有改動|没有改动/.test(said), isUnchanged, said)
  if (isUnchanged) assert.ok(said.includes(s.boardSaveFailed(s.fileProgress, why)), said)
}

// A stuck lock, as tests/lock-banner.test.mjs makes one: a dead owner older than the stale time, behind a recovery gate
// a dead owner holds (a live writer's lock shows no banner).
const stuckLockAt = paths => {
  const lock = `${paths.board}.agent-board-lock`
  const deadPid = 2 ** 31 - 1
  const dead = JSON.stringify({ version: 1, pid: deadPid, token: 'a'.repeat(32) })
  writeFileSync(lock, dead)
  // The CLI child measures lock age against the clock frozen by play().
  utimesSync(lock, new Date(NOW), new Date(NOW - 60_000))
  writeFileSync(`${lock}.recover`, dead)
  return { lock, deadPid }
}
// Each draw can try saving the journal. Let the real lock loop spend its budget on a virtual
// clock, give the synthetic owner a deterministic dead-PID result, and print the time waited.
const stuckLockPreload = (deadPid, extra = '') => `
const kill = process.kill
process.kill = (pid, signal) => {
  if (pid === ${deadPid} && signal === 0) throw Object.assign(new Error('synthetic dead lock owner'), { code: 'ESRCH' })
  return kill(pid, signal)
}
const { performance } = require('node:perf_hooks')
const now = performance.now.bind(performance)
let waited = 0
Object.defineProperty(performance, 'now', { value: () => now() + waited })
Atomics.wait = (_array, _index, _value, ms) => { waited += ms; return 'timed-out' }
process.on('exit', () => process.stderr.write('WAITED_MS ' + Math.round(waited) + ' '))
${extra}`
const waitedMs = result => Number(/WAITED_MS (\d+)/.exec(result.stderr)?.[1] ?? NaN)
const DONE_BLOCK = '## Synthetic\n<!-- auto session=a1b2c319 agent=codex state=done updated=2026-10-17T11:00:00Z -->\n### Completed work\n- [x] Saved step\n<!-- /auto session=a1b2c319 -->\n'

test('the terminal board names doctor --fix for a busy lock', () => fixture(({ paths, play }) => {
  writeFileSync(paths.board, DONE_BLOCK)
  const { deadPid } = stuckLockAt(paths)
  const result = play('q', stuckLockPreload(deadPid))
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /A crash left a lock that blocks saving\. Run\s+npx @wenyuchiou\/agent-board doctor --fix\./)
  assert.doesNotMatch(result.stdout, /their history was not saved/)
  assert.equal(readFileSync(paths.journal, 'utf8'), HISTORY)
}))

test('a stuck lock costs the terminal board one lock wait per run, not one per view (#2293)', () => fixture(({ paths, play }) => {
  writeFileSync(paths.board, DONE_BLOCK)
  const { deadPid } = stuckLockAt(paths)
  const result = play('q', stuckLockPreload(deadPid))
  assert.equal(result.status, 0, result.stderr)
  // The lock's wait budget is 2,000 ms; every view after the first finds the same stuck lock and does not wait again.
  const waited = waitedMs(result)
  assert.ok(waited >= 1_000 && waited <= 2_500, `waited ${waited} ms`)
  assert.match(result.stdout, /A crash left a lock that blocks saving\. Run\s+npx @wenyuchiou\/agent-board doctor --fix\./)
}))

test('the terminal board saves its journal once the stuck lock is gone, in the same run (#2293)', () => fixture(({ dir, paths, play }) => {
  writeFileSync(paths.board, DONE_BLOCK)
  const { lock, deadPid } = stuckLockAt(paths)
  // Each view reads the page state once. The first view waits on the stuck lock, the second finds the same lock and
  // does not wait; as the third view starts, the lock is moved aside, as doctor --fix does, and that view must save.
  const pageState = join(dir, 'progress-page-state.json')
  const result = play('j q', stuckLockPreload(deadPid, `
let views = 0
const readFileSync = fs.readFileSync
fs.readFileSync = (file, ...rest) => {
  if (String(file) === ${JSON.stringify(pageState)} && ++views === 3) {
    for (const one of [${JSON.stringify(lock)}, ${JSON.stringify(lock + '.recover')}]) fs.renameSync(one, one + '.moved')
  }
  return readFileSync(file, ...rest)
}`))
  assert.equal(result.status, 0, result.stderr)
  const waited = waitedMs(result)
  assert.ok(waited >= 1_000 && waited <= 2_500, `waited ${waited} ms`)
  const journal = readFileSync(paths.journal, 'utf8')
  assert.ok(journal.startsWith(HISTORY), journal)
  assert.equal(journal.split('Completed work').length - 1, 1, journal)
}))

test('--tidy reports failed persistence and retries an archive-first sweep without duplicate entries', () => fixture(({ paths, play }) => {
  const file = `## Synthetic\n<!-- auto session=a1b2c312 agent=codex state=done updated=${new Date(NOW - 13 * 3600000).toISOString()} -->\n### Old done\n- [x] Finished\n<!-- /auto session=a1b2c312 -->\n`
  writeFileSync(paths.board, file)
  const fault = `const original = fs.renameSync\nfs.renameSync = (from, to) => { if (String(to) === ${JSON.stringify(paths.board)}) throw Object.assign(new Error('injected rename failure'), { code: 'EIO' }); return original(from, to) }`
  failed(play('', fault, 'en', false, ['--tidy']), paths.board, 'EIO')
  assert.equal(readFileSync(paths.board, 'utf8'), file)
  assert.ok(readFileSync(paths.archive, 'utf8').includes('### Old done'))
  assert.equal(readFileSync(paths.journal, 'utf8'), HISTORY)
  const retried = play('', '', 'en', false, ['--tidy'])
  assert.equal(retried.status, 0, retried.stdout + retried.stderr)
  assert.ok(!readFileSync(paths.board, 'utf8').includes('### Old done'))
  assert.equal(readFileSync(paths.archive, 'utf8').split('### Old done').length - 1, 1)
}))

test('--tidy archives eligible blocks when completion observations cannot be read and preserves manual tasks', () => {
  for (const code of ['EACCES', 'EIO', null]) fixture(({ dir, paths, play }) => {
    const manual = '### Completed manual\n- [x] Finished\n'
    const block = `<!-- auto session=a1b2c315 agent=codex state=done updated=${new Date(NOW - 13 * 3600000).toISOString()} -->\n### Old done\n- [x] Finished\n<!-- /auto session=a1b2c315 -->\n`
    writeFileSync(paths.board, `## Synthetic\n${manual}${block}`)
    const seen = join(dir, 'progress-seen.json')
    const key = createHash('sha256').update(JSON.stringify(['Synthetic', 'Completed manual', [['done', 'Finished']]])).digest('hex')
    const record = JSON.stringify({ seen: { [key]: NOW - 25 * 3600000 } })
    writeFileSync(seen, record)
    const fault = `const original = fs.readFileSync\nfs.readFileSync = (file, ...args) => { if (String(file) === ${JSON.stringify(seen)}) throw Object.assign(new Error('injected observation read failure'), ${JSON.stringify(code === null ? {} : { code })}); return original(file, ...args) }`
    const result = play('', fault, 'en', false, ['--tidy'])
    assert.equal(result.error, undefined)
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.equal(result.stderr, '')
    const after = readFileSync(paths.board, 'utf8')
    assert.ok(after.includes(manual), after)
    assert.ok(!after.includes('### Old done'), after)
    const archive = readFileSync(paths.archive, 'utf8')
    assert.ok(archive.includes('### Old done'), archive)
    assert.ok(!archive.includes('### Completed manual'), archive)
    assert.equal(readFileSync(seen, 'utf8'), record)
    assert.equal(readFileSync(paths.journal, 'utf8'), HISTORY)
    const again = play('', fault, 'en', false, ['--tidy'])
    assert.equal(again.status, 0, again.stdout + again.stderr)
    assert.equal(readFileSync(paths.board, 'utf8'), after)
    assert.equal(readFileSync(paths.archive, 'utf8'), archive)
    assert.equal(readFileSync(seen, 'utf8'), record)
  })
})

test('Confirm done leaves every step open when its journal cannot be replaced and retries without duplicate ticks', () => fixture(({ paths, play }) => {
  const file = FILE + '- [~] Second new step\n- [-] Canceled\n- [x] Already done\n'
  writeFileSync(paths.board, file)
  const fault = `const original = fs.renameSync\nfs.renameSync = (from, to) => { if (String(to) === ${JSON.stringify(paths.journal)}) throw Object.assign(new Error('injected rename failure'), { code: 'EIO' }); return original(from, to) }`
  failed(play('d', fault), paths.journal, 'EIO')
  assert.equal(readFileSync(paths.board, 'utf8'), file)
  assert.equal(readFileSync(paths.journal, 'utf8'), HISTORY)
  assert.equal(play('d').status, 0)
  const history = readFileSync(paths.journal, 'utf8')
  assert.equal(history.split('Verify the result').length - 1, 1)
  assert.equal(history.split('Second new step').length - 1, 1)
  assert.ok(!history.includes('Canceled') && !history.includes('Already done'))
  assert.equal(readFileSync(paths.board, 'utf8'), file.replace('[ ]', '[x]').replace('[~]', '[x]'))
}))

for (const kind of ['board', 'archive', 'journal']) {
  for (const code of ['EACCES', 'EIO']) {
    test(`an ${code} reading the ${kind} aborts the action and preserves every existing file`, () => fixture(({ dir, paths, play }) => {
      const before = Object.fromEntries(Object.entries(paths).map(([name, path]) => [name, readFileSync(path, 'utf8')]))
      const fault = `const original = fs.readFileSync\nfs.readFileSync = (path, ...args) => { if (String(path) === ${JSON.stringify(paths[kind])}) throw Object.assign(new Error('injected read failure'), { code: '${code}' }); return original(path, ...args) }`
      failed(play(kind === 'archive' ? 'a' : 'x', fault), paths[kind], code, 'en', false, true)
      for (const [name, path] of Object.entries(paths)) assert.equal(readFileSync(path, 'utf8'), before[name])
      assert.ok(!readdirSync(dir).some(name => name.endsWith('.board-tmp')))
    }))
  }
}

for (const kind of ['board', 'archive', 'journal']) {
  for (const operation of ['write', 'rename']) {
    // A failed board replacement takes back the tick's journal line, so it says nothing was
    // changed (#248); the history files fail after nothing was taken back. The titles stay as
    // they are because the #211 changelog fragment names them.
    test(`a failed ${kind} temp ${operation} preserves old bytes and reports incomplete persistence`, () => fixture(({ dir, paths, play }) => {
      const target = paths[kind]
      const before = readFileSync(target, 'utf8')
      const code = operation === 'write' ? 'ENOSPC' : 'EIO'
      // Simulate a short temp write followed by ENOSPC, rather than only a failure
      // before a temp exists. The destination is still the real fixture file.
      const fault = operation === 'write'
        ? `const original = fs.writeFileSync\nfs.writeFileSync = (path, data, ...args) => { if (String(path).startsWith(${JSON.stringify(target + '.')}) && String(path).endsWith('.board-tmp')) { original(path, 'partial', ...args); throw Object.assign(new Error('injected full disk'), { code: '${code}' }) } return original(path, data, ...args) }`
        : `const original = fs.renameSync\nfs.renameSync = (from, to) => { if (String(to) === ${JSON.stringify(target)}) throw Object.assign(new Error('injected rename failure'), { code: '${code}' }); return original(from, to) }`
      failed(play(kind === 'archive' ? 'a' : 'x', fault), target, code, 'en', kind === 'board')
      assert.equal(readFileSync(target, 'utf8'), before)
      assert.ok(!readdirSync(dir).some(name => name.endsWith('.board-tmp')))
      if (kind !== 'board') assert.equal(readFileSync(paths.board, 'utf8'), FILE)
      else assert.equal(readFileSync(paths.journal, 'utf8'), HISTORY)
      assert.ok(readFileSync(paths.archive, 'utf8').includes('KEEP_OLD_HISTORY_7C4'))
      assert.ok(readFileSync(paths.journal, 'utf8').includes('KEEP_OLD_HISTORY_7C4'))
      const recovered = play(kind === 'archive' ? 'a' : 'x')
      assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr)
      const history = readFileSync(kind === 'archive' ? paths.archive : paths.journal, 'utf8')
      const marker = kind === 'archive' ? '### Keep the evidence' : 'Verify the result'
      assert.equal(history.split(marker).length - 1, 1, history)
    }))
  }
}

test('an archive saved before a failed board replacement survives retry without a duplicate entry', () => fixture(({ paths, play }) => {
  const fault = `const original = fs.renameSync\nfs.renameSync = (from, to) => { if (String(to) === ${JSON.stringify(paths.board)}) throw Object.assign(new Error('injected rename failure'), { code: 'EIO' }); return original(from, to) }`
  failed(play('a', fault), paths.board, 'EIO')
  assert.equal(readFileSync(paths.board, 'utf8'), FILE)
  assert.ok(readFileSync(paths.archive, 'utf8').includes('### Keep the evidence'))
  const retry = play('a')
  assert.equal(retry.status, 0, retry.stdout + retry.stderr)
  assert.equal(readFileSync(paths.archive, 'utf8').split('### Keep the evidence').length - 1, 1)
  assert.ok(!readFileSync(paths.board, 'utf8').includes('### Keep the evidence'))
}))

for (const kind of ['longer last step', 'additional step']) {
  test(`an archive entry with a ${kind} does not suppress a distinct shorter task`, () => fixture(({ paths, play }) => {
    const longer = kind === 'longer last step' ? FILE : `${FILE}- [ ] Preserve the extra evidence\n`
    const shorter = kind === 'longer last step' ? FILE.replace('Verify the result', 'Verify') : FILE
    writeFileSync(paths.board, longer)
    assert.equal(play('a').status, 0)
    const before = readFileSync(paths.archive, 'utf8')
    writeFileSync(paths.board, shorter)
    const result = play('a')
    assert.equal(result.status, 0, result.stdout + result.stderr)
    const after = readFileSync(paths.archive, 'utf8')
    assert.ok(after.startsWith(before.trimEnd()), after)
    assert.equal(after.split('### Keep the evidence').length - 1, 2, after)
    assert.ok(!readFileSync(paths.board, 'utf8').includes('### Keep the evidence'))
  }))
}

test('a read-back error reports uncertainty without replacing saved history with empty text', () => fixture(({ paths, play }) => {
  const fault = `let replaced = false\nconst rename = fs.renameSync\nconst read = fs.readFileSync\nfs.renameSync = (from, to) => { rename(from, to); if (String(to) === ${JSON.stringify(paths.archive)}) replaced = true }\nfs.readFileSync = (path, ...args) => { if (replaced && String(path) === ${JSON.stringify(paths.archive)}) throw Object.assign(new Error('injected verification failure'), { code: 'EIO' }); return read(path, ...args) }`
  failed(play('a', fault), paths.archive, 'EIO')
  assert.equal(readFileSync(paths.board, 'utf8'), FILE)
  assert.ok(readFileSync(paths.archive, 'utf8').includes('KEEP_OLD_HISTORY_7C4'))
  assert.ok(readFileSync(paths.archive, 'utf8').includes('### Keep the evidence'))
  assert.equal(play('a').status, 0)
  assert.equal(readFileSync(paths.archive, 'utf8').split('### Keep the evidence').length - 1, 1)
}))

test('only ENOENT permits a new journal or archive to be created', () => fixture(({ paths, play }) => {
  rmSync(paths.journal)
  assert.equal(play('x').status, 0)
  assert.ok(readFileSync(paths.journal, 'utf8').includes('Verify the result'))
  writeFileSync(paths.board, FILE)
  rmSync(paths.archive)
  assert.equal(play('a').status, 0)
  assert.ok(readFileSync(paths.archive, 'utf8').includes('### Keep the evidence'))
}))

test('replacing board and history retains their POSIX permission bits despite a restrictive umask', { skip: process.platform === 'win32' }, () => fixture(({ paths, play }) => {
  for (const path of Object.values(paths)) chmodSync(path, 0o640)
  assert.equal(play('x', 'process.umask(0o077)').status, 0)
  writeFileSync(paths.board, FILE)
  assert.equal(play('a', 'process.umask(0o077)').status, 0)
  for (const path of Object.values(paths)) assert.equal(statSync(path).mode & 0o777, 0o640)
}))

test('the error and recovery notice keeps the affected path and error code in every language', () => fixture(({ paths, play }) => {
  const fault = `const original = fs.renameSync\nfs.renameSync = (from, to) => { if (String(to) === ${JSON.stringify(paths.archive)}) throw Object.assign(new Error('injected failure'), { code: 'EACCES' }); return original(from, to) }`
  for (const lang of ['en', 'zh-TW', 'zh-CN']) failed(play('a', fault, lang), paths.archive, 'EACCES', lang)
}))

for (const operation of ['statSync', 'chmodSync']) {
  test(`a failed ${operation} preserves original permission metadata and file bytes`, () => fixture(({ dir, paths, play }) => {
    const before = readFileSync(paths.archive, 'utf8')
    const mode = statSync(paths.archive).mode
    const fault = `const original = fs.${operation}\nfs.${operation} = (path, ...args) => { if (String(path).startsWith(${JSON.stringify(paths.archive)})) throw Object.assign(new Error('injected metadata failure'), { code: 'EACCES' }); return original(path, ...args) }`
    failed(play('a', fault), paths.archive, 'EACCES')
    assert.equal(readFileSync(paths.archive, 'utf8'), before)
    assert.equal(statSync(paths.archive).mode, mode)
    assert.equal(readFileSync(paths.board, 'utf8'), FILE)
    assert.ok(!readdirSync(dir).some(name => name.endsWith('.board-tmp')))
  }))
}

test('a read error without an errno is not mistaken for a missing file', () => fixture(({ paths, play }) => {
  const fault = `const original = fs.readFileSync\nfs.readFileSync = (path, ...args) => { if (String(path) === ${JSON.stringify(paths.board)}) throw new Error('injected unknown failure'); return original(path, ...args) }`
  failed(play('x', fault), paths.board, 'UNKNOWN')
  assert.equal(readFileSync(paths.board, 'utf8'), FILE)
}))

test('a journal read that fails only when persisting a tick leaves that step unticked', () => fixture(({ paths, play }) => {
  // pin() and press() each read the journal for the view, before the action's read.
  const fault = `let reads = 0\nconst original = fs.readFileSync\nfs.readFileSync = (path, ...args) => { if (String(path) === ${JSON.stringify(paths.journal)} && ++reads > 2) throw Object.assign(new Error('injected journal read failure'), { code: 'EIO' }); return original(path, ...args) }`
  failed(play('x', fault), paths.journal, 'EIO')
  assert.equal(readFileSync(paths.board, 'utf8'), FILE)
  assert.equal(readFileSync(paths.journal, 'utf8'), HISTORY)
}))

test('a pre-existing temp is neither truncated nor deleted by a failed board action', () => fixture(({ dir, paths, play }) => {
  const fault = `const temp = ${JSON.stringify(paths.board)} + '.' + process.pid + '.' + Date.now().toString(36) + '.board-tmp'\nfs.writeFileSync(temp, 'FOREIGN_TEMP')`
  failed(play('x', fault), paths.board, 'EEXIST', 'en', true)
  assert.equal(readFileSync(paths.board, 'utf8'), FILE)
  assert.equal(readFileSync(paths.journal, 'utf8'), HISTORY)
  const temp = readdirSync(dir).find(name => name.endsWith('.board-tmp'))
  assert.ok(temp)
  assert.equal(readFileSync(join(dir, temp), 'utf8'), 'FOREIGN_TEMP')
}))

test('watch recovers on its next redraw after a read error and restores raw mode on quit', () => fixture(({ paths, play }) => {
  // Mock the TTY boundary only; the real watch loop, timer and bundled filesystem code run.
  const fault = `let reads = 0\nconst original = fs.readFileSync\nfs.readFileSync = (path, ...args) => { if (String(path) === ${JSON.stringify(paths.board)} && ++reads === 1) throw Object.assign(new Error('injected transient read failure'), { code: 'EIO' }); return original(path, ...args) }\nObject.defineProperty(process.stdin, 'isTTY', { value: true })\nObject.defineProperty(process.stdout, 'isTTY', { value: true })\nprocess.stdin.setRawMode = value => { if (!value) process.stderr.write('RAW_RESTORED\\n') }\nsetTimeout(() => process.stdin.emit('data', 'q'), 2300)`
  const result = play('', fault, 'en', true)
  assert.equal(result.error, undefined)
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.ok(result.stderr.includes(EN.fileProgress) && !result.stderr.includes(paths.board) && result.stderr.includes(EN.storageUnknown))
  assert.ok(result.stdout.includes('Keep the evidence'), result.stdout)
  assert.ok(result.stderr.includes('RAW_RESTORED'))
  assert.equal(readFileSync(paths.board, 'utf8'), FILE)
}))

test('watch can quit while its board remains unreadable', () => fixture(({ paths, play }) => {
  const fault = `const original = fs.readFileSync\nfs.readFileSync = (path, ...args) => { if (String(path) === ${JSON.stringify(paths.board)}) throw Object.assign(new Error('injected persistent read failure'), { code: 'EACCES' }); return original(path, ...args) }\nObject.defineProperty(process.stdin, 'isTTY', { value: true })\nObject.defineProperty(process.stdout, 'isTTY', { value: true })\nprocess.stdin.setRawMode = value => { if (!value) process.stderr.write('RAW_RESTORED\\n') }\nsetTimeout(() => process.stdin.emit('data', 'q'), 50)`
  const result = play('', fault, 'en', true)
  failed(result, paths.board, 'EACCES', 'en', false, true)
  assert.ok(result.stderr.includes('RAW_RESTORED'))
}))

for (const key of ['x', 'd']) for (const first of ['reporter', 'board']) {
  test(`a ${key === 'x' ? 'tick' : 'done'} and a report keep both files when ${first} pauses after its final check`, { timeout: 10000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'board-shared-write-'))
    const children = []
    const paused = join(dir, 'paused')
    const release = join(dir, 'release')
    const blocked = join(dir, 'blocked')
    const progress = join(dir, 'progress.md')
    const journal = join(dir, `progress-journal-${month}.md`)
    const script = join(dir, 'agent-board.mjs')
    const long = `Synthetic full report ${'evidence '.repeat(20)}`.trim()
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:AGENT_BOARD_|CLAUDE_|CODEX_|XDG_|GROK_|HERMES_|OPENCODE_|OPENCLAW_|DSH_)/i.test(name))),
      HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: dir,
      LOCALAPPDATA: join(dir, 'AppData', 'Local'), APPDATA: join(dir, 'AppData', 'Roaming'),
      ...codexHomes(join(dir, '.codex')), XDG_CONFIG_HOME: dir, XDG_RUNTIME_DIR: join(dir, 'runtime'),
      CLAUDE_PROGRESS_FILE: progress, CODEX_THREAD_ID: 'synthetic-storage-reporter',
      NO_COLOR: '1', AGENT_BOARD_TEST_PID: String(process.pid), AGENT_BOARD_NO_OPEN: '1',
    }
    const launch = role => {
      const preload = join(dir, `${role}.cjs`)
      // Pause inside the real rename, after the production final-content check.
      // The contender either finishes (old code) or proves it met the shared lock.
      writeFileSync(preload, `const fs = require('node:fs')
const { performance } = require('node:perf_hooks')
const { syncBuiltinESMExports } = require('node:module')
Date.now = () => ${NOW}
const rename = fs.renameSync
const open = fs.openSync
let didPause = false
fs.renameSync = (from, to) => {
  if (${JSON.stringify(role === first)} && !didPause && String(to) === ${JSON.stringify(role === 'reporter' ? journal : progress)}) {
    didPause = true
    fs.writeFileSync(${JSON.stringify(paused)}, 'after-final-check')
    const until = performance.now() + 5000
    while (!fs.existsSync(${JSON.stringify(release)})) {
      if (performance.now() >= until) throw new Error('SYNTHETIC_BARRIER_TIMEOUT')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
    }
  }
  return rename(from, to)
}
fs.openSync = (file, flags, ...args) => {
  try { return open(file, flags, ...args) } catch (error) {
    if (${JSON.stringify(role !== first)} && flags === 'wx' && String(file) === ${JSON.stringify(`${progress}.agent-board-lock`)} && ['EEXIST', 'EPERM'].includes(error.code)) fs.writeFileSync(${JSON.stringify(blocked)}, 'contender-blocked')
    throw error
  }
}
syncBuiltinESMExports()
`)
      const args = role === 'reporter' ? ['--report', '--agent', 'codex', '--home', dir] : ['--keys', key]
      const child = spawn(process.execPath, ['-r', preload, script, ...args], { cwd: dir, env, windowsHide: true })
      const state = { child, isClosed: false, stdout: '', stderr: '', code: null, error: null }
      child.stdout.on('data', data => { state.stdout += data })
      child.stderr.on('data', data => { state.stderr += data })
      child.on('error', error => { state.error = error })
      state.closed = new Promise(resolve => child.on('close', code => { state.code = code; state.isClosed = true; resolve() }))
      child.stdin.end(role === 'reporter' ? JSON.stringify({ project: 'Synthetic', title: 'Reported work', state: 'working', steps: [`- [~] ${long}`] }) : undefined)
      children.push(state)
      return state
    }
    const waitFor = async (condition, child) => {
      const until = performance.now() + 5000
      while (!condition()) {
        assert.equal(child.isClosed, false, child.stdout + child.stderr)
        assert.ok(performance.now() < until, 'synthetic rendezvous did not arrive')
        await new Promise(resolve => setTimeout(resolve, 5))
      }
    }
    try {
      writeFileSync(progress, FILE)
      writeFileSync(journal, HISTORY)
      writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path: progress, lang: 'en' })}\n${BOARD_SCRIPT}`)
      const holder = launch(first)
      await waitFor(() => existsSync(paused), holder)
      const contender = launch(first === 'reporter' ? 'board' : 'reporter')
      await waitFor(() => contender.isClosed || existsSync(blocked), holder)
      writeFileSync(release, 'continue')
      await Promise.all(children.map(state => state.closed))
      for (const state of children) {
        assert.equal(state.error, null)
        assert.equal(state.code, 0, state.stdout + state.stderr)
      }
      const board = readFileSync(progress, 'utf8')
      assert.ok(board.includes('- [x] Verify the result'), board)
      assert.ok(board.includes('### Reported work'), board)
      const history = readFileSync(journal, 'utf8')
      assert.ok(history.includes('KEEP_OLD_HISTORY_7C4'), history)
      assert.equal(history.split(' · Verify the result').length - 1, 1, history)
      assert.equal(history.split(long).length - 1, 1, history)
      assert.equal(existsSync(`${progress}.agent-board-lock`), false)
    } finally {
      writeFileSync(release, 'cleanup')
      for (const state of children) if (!state.isClosed) state.child.kill()
      await Promise.all(children.map(state => state.closed))
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

// #2771: a hard stop of the computer left progress.md at its full length with only zeros in it. The board keeps one copy
// beside it and puts it back. These run on the real clock, since the copy's age is a file time.
const HAND = '# Progress\n\n## Synthetic\n\n### Kept by hand\n- [ ] Water the plants\n- [x] Buy soil\n'
const boardRun = (dir, args, input, preload = '') => {
  const fault = join(dir, 'fault.cjs')
  if (preload) writeFileSync(fault, `const fs = require('node:fs')\nconst path = require('node:path')\n${preload}\nrequire('node:module').syncBuiltinESMExports()\n`)
  return [process.execPath, [...(preload ? ['-r', fault] : []), join(dir, 'agent-board.mjs'), '--lang', 'en', ...args], {
    cwd: dir, encoding: 'utf8', timeout: 20_000, ...(input === undefined ? {} : { input: JSON.stringify(input) }),
    env: { ...process.env, HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: dir, ...codexHomes(join(dir, '.codex')), CLAUDE_PROGRESS_FILE: join(dir, 'progress.md'), NO_COLOR: '1' },
  }]
}
const reported = (title, step = 'Next') => ({ project: 'Synthetic', title, state: 'working', steps: [`- [ ] ${step}`] })
const lostFixture = run => fixture(({ dir, paths }) => {
  writeFileSync(paths.board, HAND)
  const copy = `${paths.board}.last-good`, note = join(dir, 'progress-restored.json')
  const act = (args, input, preload) => {
    const ran = spawnSync(...boardRun(dir, args, input, preload))
    assert.equal(ran.status, 0, ran.stdout + ran.stderr)
    return ran.stdout
  }
  const report = (session, title, step, preload) => act(['--codex-report', '--session', session], reported(title, step), preload)
  const board = () => readFileSync(paths.board, 'utf8')
  const zero = (after = '', before = '') => writeFileSync(paths.board, `${before}${'\0'.repeat(Math.max(4096, statSync(paths.board).size))}${after}`)
  const times = word => board().split(word).length - 1
  const age = minutes => { const at = new Date(Date.now() - minutes * 60_000); utimesSync(copy, at, at) }
  const torn = () => readdirSync(dir).filter(name => name.startsWith('progress.md.torn-')).map(name => readFileSync(join(dir, name), 'utf8'))
  run({ dir, paths, copy, note, act, report, board, zero, times, age, torn })
})

test('a zero-filled board is put back from its last good copy (#2771)', () => lostFixture(({ copy, note, report, board, zero, times }) => {
  report('synthetic-one', 'First task')
  const whole = board()
  assert.equal(readFileSync(copy, 'utf8'), whole)
  assert.equal(existsSync(note), false)
  zero()
  report('synthetic-two', 'Second task')
  assert.ok(board().startsWith(whole.trimEnd()), board())
  assert.equal(times('### Second task'), 1)
  assert.equal(board().includes('\0'), false)
  const said = JSON.parse(readFileSync(note, 'utf8'))
  assert.equal(said.copyAt, statSync(copy).mtime.toISOString())
  assert.equal(readFileSync(copy, 'utf8'), whole, 'the copy it came from stays until the next one is due')
}))

test('a hook event puts a zero-filled board back too, also when its own block does not change (#2771)', () => lostFixture(({ copy, act, board, zero, times }) => {
  const start = { session_id: 'synthetic-hook', hook_event_name: 'SessionStart' }
  act(['--codex-event'], start)
  const whole = board()
  assert.equal(readFileSync(copy, 'utf8'), whole)
  zero()
  act(['--codex-event'], start)
  assert.ok(board().includes('### Kept by hand'), board())
  assert.equal(times('<!-- auto session='), 1)
}))

test('a report to a zero-filled board does not write after the zeros (#2771)', () => lostFixture(({ copy, note, report, board, zero }) => {
  zero()
  report('synthetic-one', 'Only task')
  assert.equal(board().includes('\0'), false)
  assert.ok(board().includes('### Only task'))
  assert.equal(JSON.parse(readFileSync(note, 'utf8')).copyAt, null)
  assert.equal(existsSync(copy), false, 'a board that came back with no copy is copied by the next report')
  report('synthetic-one', 'Only task', 'Second step')
  assert.equal(readFileSync(copy, 'utf8'), board())
}))

test('text written after the zeros is kept (#2771)', () => lostFixture(({ report, board, zero, times, torn }) => {
  report('synthetic-one', 'First task', 'Old step')
  report('synthetic-two', 'Second task')
  const newer = board().slice(board().indexOf('<!-- auto session='), board().indexOf('-->\n', board().indexOf('<!-- /auto session=')) + 4).replace('Old step', 'Newer step')
  assert.ok(newer.includes('### First task') && !newer.includes('Second task'), newer)
  zero(`\n## Synthetic\n${newer}\n## Elsewhere\n\n### Written by hand later\n- [ ] Call back\n`)
  report('synthetic-two', 'Second task', 'Another step')
  for (const word of ['### First task', '### Second task', '### Kept by hand', '### Written by hand later', 'Newer step', '## Elsewhere']) assert.equal(times(word), 1, `${word}: ${board()}`)
  // The copy's part comes last, as a section of its own, and what the board has newer or has no place for is in the file.
  assert.equal(times('## Synthetic'), 2)
  assert.ok(board().indexOf('Newer step') < board().indexOf('### Kept by hand'), board())
  assert.equal(times('Old step') + times('# Progress'), 0)
  assert.ok(torn()[0].includes('Old step') && torn()[0].includes('# Progress'), torn()[0])
}))

test('a board whose end is zeros keeps the newer tasks before them, and what the copy says otherwise goes to a file of its own (#2771)', () => lostFixture(({ report, board, zero, times, torn }) => {
  report('synthetic-one', 'First task', 'Old step')
  const whole = board()
  zero('', whole.replace('Old step', 'Newer step').replace('- [ ] Water the plants', '- [x] Water the plants'))
  report('synthetic-two', 'Second task')
  assert.equal(times('Newer step'), 1)
  assert.equal(times('Old step'), 0)
  assert.equal(times('- [x] Water the plants'), 1)
  assert.equal(times('- [ ] Water the plants'), 0)
  assert.equal(torn().length, 1)
  for (const word of ['Old step', '- [ ] Water the plants']) assert.ok(torn()[0].includes(word), torn()[0])
}))

test('a damaged board without a copy takes the next report as before (#2771)', () => lostFixture(({ copy, note, report, board, zero, times, torn }) => {
  report('synthetic-one', 'First task')
  rmSync(copy)
  zero('', board())
  report('synthetic-two', 'Second task')
  for (const word of ['### Kept by hand', '- [ ] Water the plants', '### First task', '### Second task']) assert.equal(times(word), 1, `${word}: ${board()}`)
  assert.deepEqual([board().includes(ZEROS), torn(), existsSync(copy), existsSync(note)], [true, [], false, false])
}))

test('an open question before a comment that the zeros cut stays in sight, without a copy and with one (#2771)', () => lostFixture(({ paths, copy, act, report, board }) => {
  for (const kept of [null, HAND]) {
    rmSync(copy, { force: true })
    if (kept !== null) writeFileSync(copy, kept)
    writeFileSync(paths.board, `## Synthetic\n## Work\n- [?] Deploy? <!--${ZEROS}`)
    assert.match(act(['--print']), /Deploy\?/)
    report('synthetic-one', 'First task')
    assert.ok(board().includes('### First task') && board().includes('Kept by hand') === (kept !== null), board())
    assert.match(act(['--print']), /Deploy\?/)
  }
}))

test('a hand-kept title that is still on the board does not come back beside it, and a new task before the zeros stays (#2771)', () => lostFixture(({ paths, copy, report, board, times, torn }) => {
  const twice = '## Synthetic\n\n### Call\n- [ ] First call\n\n### Other\n- [ ] Else\n\n### Call\n- [ ] Second call\n'
  writeFileSync(copy, twice)
  writeFileSync(paths.board, `${twice.slice(0, twice.lastIndexOf('### Call'))}${'\0'.repeat(4096)}`)
  report('synthetic-one', 'First task')
  for (const word of ['### Call', 'First call', '### Other', '### First task']) assert.equal(times(word), 1, `${word}: ${board()}`)
  assert.ok(torn()[0].includes('Second call'), torn()[0])
  // Without a copy, a title on each side of the hole.
  rmSync(copy)
  writeFileSync(paths.board, `## Synthetic\n\n### Call\n- [ ] First call\n\n### Other\n- [ ] Else\n${'\0'.repeat(4096)}\n## Synthetic\n\n### Call\n- [ ] Second call\n`)
  report('synthetic-one', 'First task')
  assert.equal(times('### Call'), 2, board())
  // The task that stands last before the zeros is not in the copy, so it is not left out.
  writeFileSync(copy, HAND)
  writeFileSync(paths.board, `${HAND}\n### Added since\n- [ ] New by hand\n${'\0'.repeat(4096)}`)
  report('synthetic-one', 'First task')
  for (const word of ['### Kept by hand', '### Added since', 'New by hand']) assert.equal(times(word), 1, `${word}: ${board()}`)
}))

test('a few stray zeros at an end of a whole board change nothing on it (#2771)', () => lostFixture(({ paths, copy, note, report, board, times }) => {
  report('synthetic-one', 'First task')
  const whole = readFileSync(copy, 'utf8')
  for (const [before, after] of [['', '\0'], ['\0', ''], ['', '\0\0\0']]) {
    writeFileSync(paths.board, `${before}${whole.replace('- [ ] Water the plants', '- [x] Water the plants\n- [ ] Added by hand')}${after}`)
    report('synthetic-one', 'First task', 'Second step')
    for (const word of ['- [x] Water the plants', '- [ ] Added by hand', 'Second step']) assert.equal(times(word), 1, `${word}: ${board()}`)
    assert.equal(existsSync(note), false)
  }
}))

test('the rest of a damaged board is saved before the board is put back, and without it the board stays as it is (#2771)', () => lostFixture(({ dir, paths, note, report, board, zero, times, torn }) => {
  report('synthetic-one', 'First task')
  zero('', board().replace('Buy soil', 'Buy more soil'))
  const damaged = board()
  // The disk refuses the file that the rest goes to, so neither a report nor a press may replace the board.
  const refused = `const original = fs.renameSync
fs.renameSync = (from, to) => { if (String(to).includes('.torn-')) throw Object.assign(new Error('synthetic refusal'), { code: 'ENOSPC' }); return original(from, to) }`
  for (const [args, input] of [[['--codex-report', '--session', 'synthetic-two'], reported('Second task')], [['--keys', 'down x']]]) {
    spawnSync(...boardRun(dir, args, input, refused))
    assert.equal(board(), damaged, args[0])
    assert.equal(existsSync(note), false)
  }
  // Another program writes between the save and the replace, once: the change is made again, and one file holds the rest.
  report('synthetic-two', 'Second task', 'Next', `const original = fs.renameSync
let isDone = false
fs.renameSync = (from, to) => { original(from, to); if (!isDone && String(to).includes('.torn-')) { isDone = true; fs.writeFileSync(${JSON.stringify(paths.board)}, ${JSON.stringify(HAND)}) } }`)
  assert.equal(times('### Second task'), 1)
  assert.equal(torn().length, 1)
  assert.ok(torn()[0].includes('Buy soil'))
}))

test('a board with a hole of zeros stays as it is around the hole, and the copy adds what the hole took (#2771)', () => lostFixture(({ paths, report, board, times, age, torn }) => {
  for (const [session, title] of [['synthetic-one', 'First task'], ['synthetic-two', 'Second task'], ['synthetic-three', 'Third task']]) {
    report(session, title, `Old step of ${title}`)
    age(6)
  }
  report('synthetic-three', 'Third task', 'Old step of Third task')
  const newer = board().replaceAll('Old step', 'Newer step')
  // The hole goes from inside the second block to the end of the third one's first line, over the end of the hand-kept part.
  const from = newer.indexOf('Newer step of Second task') + 5, to = newer.indexOf('### Third task') - 1
  assert.ok(from > newer.indexOf('Newer step of First task') && to > from, newer)
  const head = newer.slice(0, from), rest = `${newer.slice(to)}\n### Kept by hand\n- [x] Water the plants\n`
  writeFileSync(paths.board, `${head}${'\0'.repeat(4096)}${rest}`)
  report('synthetic-four', 'Fourth task')
  assert.ok(board().startsWith(`${head}\n[...]${rest.trimEnd()}`), board())
  for (const word of ['### First task', '### Second task', '### Fourth task', 'Newer step of First task']) assert.equal(times(word), 1, `${word}: ${board()}`)
  // The third block lost its first line, and its rest is there: the copy's whole one is in the file, with the older ones.
  assert.deepEqual([times('Newer step of Third task'), times('Old step of Third task')], [1, 0], board())
  assert.equal(torn().length, 1)
  for (const word of ['Old step of First task', 'Old step of Second task', 'Old step of Third task']) assert.ok(torn()[0].includes(word), word)
}))

test('two reports that find the zeros restore the board once (#2771)', async () => {
  await new Promise((resolve, reject) => {
    // fixture() removes the folder when its callback returns, so the two runs are waited for by the callback's own loop.
    lostFixture(({ dir, report, board, zero, times, torn }) => {
      report('synthetic-one', 'First task')
      zero('', board().replace('Buy soil', 'Buy more soil'))
      const runs = ['synthetic-two', 'synthetic-three'].map(session => boardRun(dir, ['--codex-report', '--session', session], reported(session)))
      const { env, cwd } = runs[0][2]
      // Both reports get their environment from this process: written into the command, it passed the length Windows allows on a CI runner.
      const pair = `const { spawn } = require('node:child_process')
for (const [args, input] of ${JSON.stringify(runs.map(([, args, options]) => [args, options.input]))}) { const child = spawn(process.execPath, args, { stdio: ['pipe', 'ignore', 'inherit'] }); child.on('exit', code => { if (code) process.exitCode = 1 }); child.stdin.end(input) }`
      const ran = spawnSync(process.execPath, ['-e', pair], { encoding: 'utf8', timeout: 20_000, env, cwd })
      assert.equal(ran.error, undefined)
      assert.equal(ran.status, 0, ran.stderr)
      for (const word of ['### Kept by hand', '### First task', '### synthetic-two', '### synthetic-three']) assert.equal(times(word), 1, `${word}: ${board()}`)
      assert.equal(torn().length, 1)
    })
    resolve()
  })
})

test('a block written during the restore is not written over (#2771)', () => lostFixture(({ paths, report, board, zero, times }) => {
  report('synthetic-one', 'First task')
  zero()
  // Another program adds to the file between this report's read and its replace, once.
  report('synthetic-two', 'Second task', 'Next', `const original = fs.renameSync
let isDone = false
const board = ${JSON.stringify(paths.board)}
const realFsync = fs.fsyncSync
fs.fsyncSync = fd => { if (!isDone) { isDone = true; fs.appendFileSync(board, '\\n## Late\\n\\n### Added meanwhile\\n- [ ] Keep me\\n') } return realFsync(fd) }`)
  for (const word of ['### Kept by hand', '### First task', '### Second task', '### Added meanwhile']) assert.equal(times(word), 1, `${word}: ${board()}`)
}))

test('an emptied board is not put back by itself (#2771)', () => lostFixture(({ paths, copy, note, report, board }) => {
  report('synthetic-one', 'First task')
  const whole = readFileSync(copy, 'utf8')
  writeFileSync(paths.board, '')
  report('synthetic-two', 'Second task')
  assert.equal(board().includes('### Kept by hand'), false)
  assert.equal(board().includes('### First task'), false)
  assert.equal(existsSync(note), false)
  assert.equal(readFileSync(copy, 'utf8'), whole)
}))

test('a board with no file stays new (#2771)', () => lostFixture(({ paths, note, act, report, board }) => {
  rmSync(paths.board)
  assert.match(act(['--print']), /No agent has reported to this board yet/)
  report('synthetic-one', 'First task')
  assert.ok(board().includes('### First task'))
  assert.equal(existsSync(note), false)
}))

test('the last good copy is made again when it is older than five minutes (#2771)', () => lostFixture(({ copy, report, board, age }) => {
  report('synthetic-one', 'First task')
  const first = readFileSync(copy, 'utf8')
  report('synthetic-one', 'First task', 'Second step')
  assert.equal(readFileSync(copy, 'utf8'), first)
  age(6)
  report('synthetic-one', 'First task', 'Third step')
  assert.equal(readFileSync(copy, 'utf8'), board())
}))

test('a damaged board never replaces the last good copy (#2771)', () => lostFixture(({ paths, copy, report, board, age }) => {
  report('synthetic-one', 'First task')
  const whole = readFileSync(copy, 'utf8')
  writeFileSync(paths.board, board().replace('Buy soil', 'Buy\0soil'))
  age(6)
  report('synthetic-one', 'First task', 'Second step')
  assert.ok(board().includes('Second step'))
  assert.equal(readFileSync(copy, 'utf8'), whole)
}))

test('a command that only reads shows the tasks of a zero-filled board and writes nothing (#2771)', () => lostFixture(({ dir, act, report, board, zero }) => {
  report('synthetic-one', 'First task')
  zero()
  const lost = board(), files = () => readdirSync(dir).filter(name => name.startsWith('progress')).sort()
  const there = files()
  for (const args of [['--print'], ['--json'], ['--chat']]) {
    const shown = act(args)
    for (const title of ['First task', 'Kept by hand']) assert.ok(shown.includes(title), `${args[0]}: ${shown}`)
    assert.equal(board(), lost, args[0])
    assert.deepEqual(files(), there, args[0])
  }
  act(['--status'])
  assert.equal(board(), lost, '--status')
  assert.deepEqual(files(), there, '--status')
}))

test('a press on the terminal board puts a zero-filled board back (#2771)', () => lostFixture(({ note, act, report, board, zero }) => {
  report('synthetic-one', 'First task')
  const whole = board()
  zero()
  act(['--keys', 'down x'])
  assert.equal(board().replace(/- \[x\] Water the plants.*/, '- [ ] Water the plants'), whole)
  assert.ok(board().includes('- [x] Water the plants'), board())
  assert.equal(existsSync(note), true)
}))

// The page server makes its copies beside its other work, and a press in a terminal copies from a program of its own.
test('a copy that waited for the disk does not take the place of a newer one from another program (#2771)', async () => {
  const resolver = registerHooks({ resolve(specifier, context, next) {
    try { return next(specifier, context) } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
      return next(`${specifier}.ts`, context)
    }
  } })
  const { copyPath, keepCopy, keepCopyLater } = await import('../scripts/last-good.ts').finally(() => resolver.deregister())
  const dir = mkdtempSync(join(tmpdir(), 'agent-board-copy-'))
  const progress = join(dir, 'progress.md'), copied = () => readFileSync(copyPath(progress), 'utf8')
  const settled = async () => { for (let tries = 0; tries < 400 && readdirSync(dir).some(name => name.endsWith('.tmp')); tries += 1) await delay(10); assert.deepEqual(readdirSync(dir), ['progress.md.last-good']) }
  try {
    keepCopyLater(progress, Buffer.from('an older board\n'))
    const until = Date.now() + 50
    while (Date.now() <= until);
    keepCopy(progress, Buffer.from('a newer board\n'))
    await delay(50)
    await settled()
    assert.equal(copied(), 'a newer board\n')
    for (const word of ['one', 'two', 'three']) keepCopyLater(progress, Buffer.from(`${word}\n`))
    for (let tries = 0; tries < 400 && copied() !== 'three\n'; tries += 1) await delay(10)
    await settled()
    assert.equal(copied(), 'three\n', 'its own copies stay in order')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a press on the board makes the copy again at once, so a restore does not undo it (#2771)', () => lostFixture(({ copy, act, report, board, zero }) => {
  report('synthetic-one', 'First task')
  act(['--keys', 'down x'])
  assert.equal(readFileSync(copy, 'utf8'), board())
  assert.ok(!board().includes('- [ ] Water the plants'), board())
  zero()
  report('synthetic-one', 'First task', 'Second step')
  assert.ok(board().includes('- [x] Water the plants'), board())
}))

test('a board edited before the zeros while a press mends it is mended again from the new text (#2771)', () => lostFixture(({ paths, report, act, board, times, torn }) => {
  report('synthetic-one', 'First task')
  const damaged = `${HAND}\n<!-- auto session=first${'\0'.repeat(4096)}`
  writeFileSync(paths.board, damaged)
  // Another program writes other text before the zeros, once, after the press has saved the rest. That text is the cut-off
  // first line of a block, which no board shows, so both reads mend to the same text.
  act(['--keys', 'down x'], undefined, `const original = fs.renameSync
let isDone = false
fs.renameSync = (from, to) => { original(from, to); if (!isDone && String(to).includes('.torn-')) { isDone = true; fs.writeFileSync(${JSON.stringify(paths.board)}, ${JSON.stringify(damaged.replace('session=first', 'session=again'))}) } }`)
  assert.equal(times('### First task'), 1, board())
  assert.equal(board().includes('\0'), false)
  assert.ok(torn().some(text => text.includes('session=again')), torn().join('\n---\n'))
}))

// The block of one conversation as the board holds it, with another step and time.
const versionOf = (block, step, updated) => block.replace('- [ ] Next', `- [ ] ${step}`).replace(/ updated=\S+/, updated === '' ? '' : ` updated=${updated}`)
const blockOf = text => /<!-- auto [\s\S]*?<!-- \/auto [^\n]*-->/.exec(text)[0]

// A second block of the same conversation, as another reporter of that AI writes it.
const twinOf = (block, step, updated, state = 'working', more = '') => [
  `<!-- auto session=synthone agent=codex source=turns state=${state}${/ resume=\S+/.exec(block)[0]}${more} updated=${updated} -->`,
  '### First task', step, '<!-- /auto session=synthone -->',
].join('\n')

test('a conversation with two blocks comes from the damaged board with both of them, and its next report is taken (#2771)', () => lostFixture(({ paths, copy, report, board, times }) => {
  report('synthetic-one', 'First task')
  const whole = board(), block = blockOf(whole)
  const old = [versionOf(block, 'Old step', '2099-01-01T10:00:00.000Z'), twinOf(block, '- [ ] Twin step', '2099-01-01T10:01:00.000Z')]
  writeFileSync(copy, whole.replace(block, () => old.join('\n\n')))
  writeFileSync(paths.board, `${whole.replace(block, () => [versionOf(block, 'Newer step', '2099-01-01T10:02:00.000Z'), old[1]].join('\n\n'))}${'\0'.repeat(4096)}`)
  report('synthetic-two', 'Second task')
  assert.deepEqual([times('Newer step'), times('Twin step'), times('Old step')], [1, 1, 0], board())
  report('synthetic-one', 'First task', 'Reported after it')
  assert.equal(times('Reported after it'), 1, board())
}))

test('work that was finished before the loss does not come back as unfinished from the copy (#2771)', () => lostFixture(({ paths, copy, report, board, times }) => {
  report('synthetic-one', 'First task')
  const whole = board(), block = blockOf(whole)
  const working = twinOf(block, '- [ ] Unfinished step', '2099-01-01T10:00:00.000Z')
  // The same block finished; then the finished report of the other reporter alone, which took the working block off the board.
  for (const finished of [twinOf(block, '- [x] Finished step', '2099-01-01T10:01:00.000Z', 'done'), versionOf(block, 'Finished step', '2099-01-01T10:01:00.000Z').replace('- [ ]', '- [x]').replace('state=working', 'state=done')]) {
    writeFileSync(copy, whole.replace(block, () => working))
    writeFileSync(paths.board, `${whole.replace(block, () => finished)}${'\0'.repeat(4096)}`)
    report('synthetic-two', 'Second task')
    assert.deepEqual([times('Finished step'), times('Unfinished step')], [1, 0], board())
  }
}))

test('two blocks of one conversation that were written after the zeros both stay, with the question and the run mark of the older one (#2771)', () => lostFixture(({ copy, report, board, zero, times }) => {
  report('synthetic-one', 'First task')
  const whole = board(), block = blockOf(whole)
  for (const isCopied of [true, false]) {
    if (isCopied) writeFileSync(copy, whole)
    else renameSync(copy, `${copy}.gone`)
    zero(`\n## Synthetic\n\n${twinOf(block, '- [?] Which port?', '2099-01-01T10:00:00.000Z', 'waiting', ' origin=run')}\n\n${versionOf(block, 'Newest step', '2099-01-01T10:01:00.000Z')}\n`)
    report('synthetic-two', 'Second task')
    assert.deepEqual([times('- [?] Which port?'), times(' origin=run'), times('Newest step'), times('- [ ] Next')], [1, 1, 1, 1], board())
  }
}))

test('a block that the zeros took goes to the file when the damaged board still holds another one of its conversation (#2771)', () => lostFixture(({ paths, copy, report, board, times, torn }) => {
  report('synthetic-one', 'First task')
  const whole = board(), block = blockOf(whole)
  writeFileSync(copy, whole.replace(block, () => [block, twinOf(block, '- [?] Which port?', '2020-01-01T10:00:00.000Z', 'waiting')].join('\n\n')))
  writeFileSync(paths.board, `${whole}${'\0'.repeat(4096)}`)
  report('synthetic-two', 'Second task')
  assert.deepEqual([times('- [?] Which port?'), times('- [ ] Next')], [0, 2], board())
  assert.ok(torn().some(text => text.includes('- [?] Which port?')))
}))

test('what a damaged board still says of a conversation stays, whatever its time, and the older or newer copy of it goes to the file (#2771)', () => lostFixture(({ paths, copy, report, board, times, torn }) => {
  report('synthetic-one', 'First task')
  const whole = board(), block = blockOf(whole)
  writeFileSync(copy, whole.replace(block, () => versionOf(block, 'Copied step', '2099-01-02T00:00:00.000Z')))
  writeFileSync(paths.board, `${whole.replace(block, () => versionOf(block, 'Stale step', '2099-01-01T00:00:00.000Z'))}${'\0'.repeat(4096)}`)
  report('synthetic-two', 'Second task')
  assert.deepEqual([times('Copied step'), times('Stale step')], [0, 1], board())
  assert.ok(torn().some(text => text.includes('Copied step')))
}))

test('a conversation that moved to another project after the copy stays under it after a restore (#2771)', () => lostFixture(({ paths, copy, act, report, board, zero, times }) => {
  report('synthetic-one', 'First task')
  act(['--codex-report', '--session', 'synthetic-one'], { ...reported('First task'), project: 'Elsewhere' })
  assert.ok(readFileSync(copy, 'utf8').indexOf('## Elsewhere') < 0)
  const moved = board()
  const isUnder = name => {
    const before = board().slice(0, board().indexOf('### First task'))
    assert.equal(before.slice(before.lastIndexOf('\n## ') + 1).split(/\r?\n/)[0], `## ${name}`, board())
    assert.equal(times('### First task'), 1, board())
  }
  writeFileSync(paths.board, `${moved}${'\0'.repeat(4096)}`)
  report('synthetic-two', 'Second task')
  isUnder('Elsewhere')
  // The same for a block that a program added after a file of zeros.
  zero(`\n## Third place\n\n${versionOf(blockOf(moved), 'Added step', '2099-01-02T00:00:00.000Z')}\n`)
  report('synthetic-two', 'Second task')
  isUnder('Third place')
}))

// The rule itself, without a disk: the damaged text stays, and the copy adds what it holds nothing of.
const restored = async (copy, damaged) => {
  const resolver = registerHooks({ resolve(specifier, context, next) {
    try { return next(specifier, context) } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
      return next(`${specifier}.ts`, context)
    }
  } })
  const { lostBoard, restoredBoard } = await import('../hooks/lost-board.ts').finally(() => resolver.deregister())
  return restoredBoard(copy, lostBoard(damaged))
}
const ZEROS = '\0'.repeat(4096)
const autoBlock = (tag, step, minute, resume = tag) => `<!-- auto session=${tag} agent=codex state=working resume=${resume} updated=2026-01-01T10:0${minute}:00.000Z -->\n### Task ${tag}\n- [ ] ${step}\n<!-- /auto session=${tag} -->\n`
const ONE = autoBlock('aaaaaaaa', 'One', 1), TWO = autoBlock('bbbbbbbb', 'Two', 2)

test('two blocks with one time keep the order that they have in a damaged board (#2771)', async () => {
  const pair = [autoBlock('aaaaaaaa', 'One', 1, 'same-conversation'), autoBlock('bbbbbbbb', 'Two', 1, 'same-conversation')]
  const damaged = `# Progress\n\n## Work\n\n${pair[1]}\n${pair[0]}`
  assert.deepEqual(await restored(`# Progress\n\n## Work\n\n${pair.join('\n')}`, `${damaged}${ZEROS}`), { board: damaged, unused: [] })
})

test('a project heading that was renamed since the copy stays renamed, and its tasks do not come twice (#2771)', async () => {
  const text = name => `# Progress\n\n## ${name}\n\n### By hand\n- [ ] Step\n\n${ONE}`
  const { board } = await restored(`${text('Old name')}\n${TWO}`, `${text('New name')}${ZEROS}`)
  assert.equal(board, `${text('New name')}\n## Old name\n\n${TWO}\n`)
})

test('a block after a hole stays under the heading before it (#2771)', async () => {
  const { board } = await restored(`## First\n\n${ONE}\n## Second\n\n${TWO}`, `## First\n\nA line${ZEROS}\n\n${TWO}`)
  assert.equal(board, `## First\n\nA line\n[...]\n\n${TWO}\n## First\n\n${ONE}\n`)
})

test('a board whose hole begins and ends in one line is not mended, so that line stays as it was read (#2771)', async () => {
  const copy = '## Work\n### Release\n- [ ] Ship\n- [?] Ship today?\n'
  for (const damaged of [`## Work\n- [?] Ship<!--${ZEROS}--> today?\n`, `## Work\n- [?] Ship${ZEROS} today?\n`, `## Work\n- [?] Ship${ZEROS}-->\n`]) {
    assert.equal(await restored(copy, damaged), null, damaged)
  }
})

test('a hand-kept task that the zeros cut stays as far as it is there, and a title without a step gives way to the task of the copy (#2771)', async () => {
  const copy = '## Work\n\n### By hand\n- [ ] Water the plants\n- [ ] Buy soil\n', whole = ['### By hand', '- [ ] Water the plants', '- [ ] Buy soil', '']
  for (const own of ['## Work\n\n### By hand\n- [x] Water the plants\n- [ ] Bu', '## Work\n\n### By hand\n- [ ] Water the plants\n']) {
    assert.deepEqual(await restored(copy, `${own}${ZEROS}`), { board: own, unused: whole })
  }
  for (const title of ['### By', '### By hand', '### By hand\n']) {
    assert.deepEqual(await restored(copy, `## Home\n\n${ONE}\n${title}${ZEROS}`), { board: `## Home\n\n${ONE}\n${copy}\n`, unused: [] }, title)
  }
  // A title that the copy does not know stays.
  assert.equal((await restored(copy, `## Home\n\n### New${ZEROS}`)).board, `## Home\n\n### New\n\n${copy}\n`)
})

test('a block that the zeros cut gets its last line, and one cut before its title gives way to the block of the copy (#2771)', async () => {
  const copy = `## Work\n\n${ONE}\n${TWO}`, newer = autoBlock('bbbbbbbb', 'Newer', 5)
  for (const length of [newer.indexOf('Newer') + 5, newer.lastIndexOf('<!--'), newer.lastIndexOf('session')]) {
    const { board, unused } = await restored(copy, `## Work\n\n${ONE}\n${newer.slice(0, length)}${ZEROS}`)
    assert.equal(board, `## Work\n\n${ONE}\n${newer}`, String(length))
    assert.ok(unused.includes('- [ ] Two'))
  }
  assert.deepEqual(await restored(copy, `## Work\n\n${ONE}\n${TWO.slice(0, -1)}${ZEROS}`), { board: copy.slice(0, -1), unused: [] })
  assert.equal((await restored(copy, `## Work\n\n${ONE}\n${newer.slice(0, newer.indexOf('###'))}${ZEROS}`)).board, `## Work\n\n${ONE}\n## Work\n\n${TWO}\n`)
})

test('a finished block that the zeros took does not hide the question of the block after it (#2771)', async () => {
  const done = autoBlock('aaaaaaaa', 'One', 1, 'same-conversation').replace('state=working', 'state=done').replace('- [ ]', '- [x]')
  const asked = autoBlock('bbbbbbbb', 'Which port?', 1, 'same-conversation').replace('state=working', 'state=waiting').replace('- [ ]', '- [?]')
  const { board, unused } = await restored(`## Work\n\n${done}\n${asked}`, `## Work\n\n${ZEROS}\n${asked}`)
  assert.equal(board, `## Work\n\n[...]\n${asked}`)
  assert.ok(unused.includes('- [x] One'))
})

test('a last line that ends before the zeros is whole, and a letter whose last byte looks like a space keeps it (#2771)', async () => {
  const bytes = text => Buffer.from(text).toString('latin1')
  for (const [copied, damaged] of [['Buy 100', 'Buy 1'], ['React with \u{1f600}', 'React with \u{1f620}'], ['Order \u4e0a', 'Order \u00e0']]) {
    const own = bytes(`## Work\n\n### By hand\n- [ ] ${damaged}\n`)
    const { board, unused } = await restored(bytes(`## Work\n\n### By hand\n- [ ] ${copied}\n`), `${own}${ZEROS}`)
    assert.equal(board, own, damaged)
    assert.ok(unused.includes(bytes(`- [ ] ${copied}`)), damaged)
  }
})

test('a step without a title above it is a task, and its older form does not come back beside it (#2771)', async () => {
  const other = '## Other\n\n- [ ] Call back\n'
  for (const own of ['## Work\n- [x] Deploy?\n', '## Work\n- [ ] Check the log\n- [x] Deploy?\n', '## Renamed\n- [x] Deploy?\n']) {
    const { board, unused } = await restored(`## Work\n- [?] Deploy?\n\n${other}`, `${own}${ZEROS}`)
    assert.equal(board, own)
    for (const step of ['- [?] Deploy?', '- [ ] Call back']) assert.ok(unused.includes(step), own)
  }
  // The hole took the title, or the first line of the block, and left the answered step.
  for (const [asked, left] of [['### Release\n- [?] Deploy?\n', '- [x] Deploy?\n'], [ONE.replace('- [ ]', '- [?]'), '- [x] One\n'], [ONE.replace('- [ ]', '- [?]'), '<!-- /auto session=aaaaaaaa -->\n']]) {
    const { board, unused } = await restored(`## Work\n\n${asked}`, `## Work\n\n${ZEROS}\n${left}`)
    assert.equal(board, `## Work\n\n[...]\n${left}`)
    assert.ok(unused.some(line => line.startsWith('- [?] ')), left)
  }
})

test('a task of the copy above every project heading gets no project from the damaged board (#2771)', async () => {
  const { board, unused } = await restored(`${ONE}\n## Work\n\n${TWO}`, `# Progress\n\n## Home\n\n### By hand\n- [ ] Step\n${ZEROS}`)
  assert.equal(board, `# Progress\n\n## Home\n\n### By hand\n- [ ] Step\n\n## Work\n\n${TWO}\n`)
  assert.ok(unused.includes('- [ ] One'))
})

test('a task that the zeros cut gets no rest from another project, nor when two tasks could be the one (#2771)', async () => {
  const alpha = '## Alpha\n- [ ] Review\n- [?] Deploy Alpha?\n', own = `${alpha}- [ ] Log\n## Beta\n- [ ] Review\n`
  assert.equal((await restored(alpha, `${own}${ZEROS}`)).board, own)
  const call = (...steps) => `### Call\n${steps.map(step => `- ${step}\n`).join('')}\n`
  const two = `## Work\n\n${call('[ ] First', '[x] Which day?')}${call('[ ] First')}`
  assert.equal((await restored(`## Work\n\n${call('[ ] First', '[?] Which day?')}${call('[ ] First', '[ ] Second')}`, `${two.trimEnd()}\n${ZEROS}`)).board, `${two.trimEnd()}\n`)
})

test('of two hand-kept tasks with one title neither comes back beside the other, whatever comment names their writer (#2771)', async () => {
  const call = (step, writer) => `### Call <!-- session=${writer} agent=codex -->\n- ${step}\n`, both = `## Work\n\n${call('[?] First?', 'aaaaaaaa')}\n${call('[?] Second?', 'bbbbbbbb')}`
  const own = `## Work\n\n${call('[x] Second?', 'bbbbbbbb')}\n${ONE}`
  const { board, unused } = await restored(both, `${own}${ZEROS}`)
  assert.equal(board, own)
  for (const step of ['- [?] First?', '- [?] Second?']) assert.ok(unused.includes(step))
  // Both come back when the board has none of them.
  assert.equal((await restored(both, `## Work\n\n${ONE}${ZEROS}`)).board, `## Work\n\n${ONE}\n${both}\n`)
})

test('a loss in a board that can be read in two ways is not mended, and a file of zeros gets such a copy back whole (#2771)', async () => {
  const bytes = text => Buffer.from(text).toString('latin1')
  const live = '\n## Live\n### Release\n- [?] Deploy?\n', asked = '<!-- auto session=aaaaaaaa agent=codex state=waiting updated=2026-12-20T10:00:00Z -->\n'
  for (const [copy, damaged] of [
    // The zeros can have taken one end of a fence, or a fence can hide what looks like a project.
    [`## Work\n### Prep\n- [x] Build\n~~~\nA\n~~~\n### Release\n~~~\nB\n~~~\n- [?] Ship?\n`, `## Work\n### Prep\n- [x] Build\n~~~\n${ZEROS}\n~~~\n- [x] Ship?\n`],
    [`## Work\n~~~\n## Keep this note\n~~~\n### Live\n- [ ] File\n`, `## Work\n${ZEROS}\n### Live\n- [ ] File\n`],
    [`## Work\n\n${ONE}\n\`\`\`\n## Not a heading\n`, `## Work\n\n${TWO}${ZEROS}`],
    // A reader takes a wide space for a space, and a reporter does not.
    [`## Files\n\n### Old\n- [ ] File\n\u3000~~~\n## Example\n\u3000~~~\n${live}`, `${ZEROS}${live}`],
    [`## Files\n\n### Old\n- [ ] File\n\u00a0\`\`\`\nexample\n\`\`\`\n`, `## Files\n${ZEROS}`],
    [`## Old\n### Before\n- [x]\u3000Ship\n${live}`, `${ZEROS}${live}`],
    [`## Work\n${asked}###\u3000Release\n- [ ] Build\n<!-- /auto session=aaaaaaaa -->\n`, `## Work\n${asked}###\u3000Release\n- [?] Deploy?\n${ZEROS}`],
    // A comment before other text, over two lines, or without an end.
    [`## Work\n${asked}<!-- note -->### Release\n- [ ] Build\n<!-- /auto session=aaaaaaaa -->\n`, `## Work\n${asked}<!-- note -->### Release\n- [?] Deploy?\n${ZEROS}`],
    [`## Old\n### Before\n- [x] Done\n<!-- note\n-->${live}`, `${ZEROS}\n${live}`],
    [`## Old\n\n${ONE}`, `- [ ] No project\n${ZEROS}\n<!-- note\n`],
    [`## Old\n\n${ONE}`, `## Work\n<!-->\n### Live\n- [ ] File\n${ZEROS}`],
  ]) {
    assert.equal(await restored(bytes(copy), bytes(damaged)), null, damaged)
    assert.deepEqual(await restored(bytes(copy), ZEROS), { board: bytes(copy), unused: [] })
  }
  // A comment alone on its line, or at the end of one, hides nothing else.
  const noted = `## Work\n<!-- kept by hand -->\n### By hand <!-- session=aaaaaaaa -->\n- [ ] Step\n`
  assert.equal((await restored(`${noted}\n${TWO}`, `${noted}${ZEROS}`)).board, `${noted}\n## Work\n\n${TWO}\n`)
})

test('a damaged board with a code fence takes the next report as before, and its whole copy goes to a file of its own (#2771)', () => lostFixture(({ paths, copy, note, report, board, torn }) => {
  writeFileSync(paths.board, `${HAND}\n~~~\nA note\n~~~\n`)
  report('synthetic-one', 'First task')
  const whole = readFileSync(copy, 'utf8'), damaged = `${whole.slice(0, whole.lastIndexOf('~~~') + 4)}${ZEROS}`
  writeFileSync(paths.board, damaged)
  report('synthetic-two', 'Second task')
  assert.ok(board().includes(ZEROS) && board().includes('### Second task'))
  assert.deepEqual([torn(), existsSync(copy), existsSync(note)], [[whole], false, false])
  // The write that takes out the last zeros makes no new copy in its place, and the next one makes the copy of its own board.
  writeFileSync(copy, whole)
  writeFileSync(paths.board, `${damaged.slice(0, damaged.indexOf('\0'))}<!-- auto session=aaaaaaaa${ZEROS}`)
  report('synthetic-two', 'Third task')
  assert.equal(board().includes('\0'), false)
  assert.ok(torn().includes(whole) && !existsSync(copy))
  report('synthetic-two', 'Fourth task')
  assert.equal(readFileSync(copy, 'utf8'), board())
}))

test('an archived task does not come back when the archive takes out the code fence that kept a damaged board from its copy (#2771)', () => lostFixture(({ paths, copy, act, board, torn }) => {
  const task = '### Pack\n- [ ] Ship\n'
  writeFileSync(copy, `## Work\n${task}`)
  writeFileSync(paths.board, `## Work\n${ZEROS}\n${task}~~~\nNote\n~~~\n`)
  act(['--keys', 'a'])
  assert.doesNotMatch(board(), /Pack/)
  assert.deepEqual([torn(), existsSync(copy)], [[`## Work\n${task}`], false])
}))

// The copy goes away with the first write to a damaged board that was not put together with it, so the board must read the
// same without it: here only the copy is not plain.
const FENCED = '## Work\n### Pack\n- [ ] Ship\n~~~\nNote\n~~~\n'

test('a press on a damaged board that was not put together with its copy is saved, and its text stays (#2771)', () => lostFixture(({ paths, copy, act, board, torn }) => {
  writeFileSync(copy, FENCED)
  writeFileSync(paths.board, `## Work\n### Pack\n- [ ] Ship${ZEROS}`)
  act(['--keys', 'x'])
  assert.match(board(), /^## Work\n### Pack\n- \[x\] Ship\0{4096} <!-- done [^\n]+-->\n$/)
  assert.deepEqual([torn(), existsSync(copy)], [[FENCED], false])
  writeFileSync(copy, FENCED)
  writeFileSync(paths.board, `## Work\n\n${autoBlock('aaaaaaaa', 'Ship', 1).replace('- [ ]', '- [x]').replace('state=working', 'state=waiting')}\n${ZEROS}`)
  // Confirm Done reads the board again after its own write, when the copy is gone.
  assert.match(act(['--keys', 'i d']), /Confirmed “Task aaaaaaaa” done\./)
  assert.ok(/state=done/.test(board()) && board().includes(ZEROS) && !existsSync(copy), board())
}))

test('an open question on such a board stays in sight after an unrelated report (#2771)', () => lostFixture(({ paths, copy, act, report, board }) => {
  writeFileSync(copy, FENCED)
  writeFileSync(paths.board, `## Synthetic\n## Work\n### Release\n- [?] Deploy? <!--${ZEROS}`)
  assert.match(act(['--print']), /Deploy\?/)
  report('synthetic-one', 'First task')
  assert.ok(board().includes('### First task') && !existsSync(copy), board())
  assert.match(act(['--print']), /Deploy\?/)
}))

test('a hook event that comes a second time changes nothing on such a board (#2771)', () => lostFixture(({ paths, copy, act, board }) => {
  const turn = { session_id: 'synthetic-hook', turn_id: 'synthetic-turn' }
  act(['--codex-event'], { ...turn, hook_event_name: 'UserPromptSubmit', prompt: 'Go on' })
  const stop = { ...turn, hook_event_name: 'Stop', last_assistant_message: 'Done.' }
  act(['--codex-event'], stop)
  const damaged = `~~~\n${ZEROS}`, kept = readFileSync(copy, 'utf8')
  writeFileSync(paths.board, damaged)
  act(['--codex-event'], stop)
  assert.deepEqual([board(), readFileSync(copy, 'utf8')], [damaged, kept])
}))

test('a step after a hole can belong to a task that lost its title there, so that task goes to the file (#2771)', async () => {
  const own = '## Work\n### Prep\n- [x] Build\n'
  const { board, unused } = await restored(`${own}### Release\n- [?] Ship?\n\n${ONE}`, `${own}${ZEROS}\n- [x] Ship?\n`)
  assert.equal(board, `${own}[...]\n- [x] Ship?\n\n## Work\n\n${ONE}\n`)
  for (const line of ['### Release', '- [?] Ship?']) assert.ok(unused.includes(line), line)
})

test('a title that the zeros left without its steps stays when its task in the copy is under no project (#2771)', async () => {
  const { board, unused } = await restored('# Board\n\n### Call\n- [ ] First\n', `# Board\n\n### Call\n${ZEROS}`)
  assert.equal(board, '# Board\n\n### Call\n')
  assert.ok(unused.includes('- [ ] First'))
})

test('a copy of many thousand lines adds them all to a damaged board (#2771)', async () => {
  const task = at => `### Task ${at}\n${'- [ ] x\n'.repeat(255)}\n`
  const { board } = await restored(`## Work\n\n${Array.from({ length: 800 }, (_, at) => task(at)).join('')}`, `${ZEROS}\n## Live\n### Release\n- [?] Deploy?\n`)
  assert.equal(board.split('- [ ] x').length - 1, 800 * 255)
  assert.ok(board.includes('- [?] Deploy?'))
})

test('free lines of the copy go to the file (#2771)', async () => {
  const copy = `# Progress\n\n> How I use this board\n\n## <!-- Keep this note -->\n## Work\n\nA free line\nAnother one\n\n${ONE}`
  const { board, unused } = await restored(copy, `# Progress\n\n## Work\n\nA free line\n\n${TWO}${ZEROS}`)
  assert.equal(board, `# Progress\n\n## Work\n\nA free line\n\n${TWO}\n## Work\n\n${ONE}\n`)
  for (const line of ['> How I use this board', '## <!-- Keep this note -->', 'Another one']) assert.ok(unused.includes(line))
})

test('the line ends of a damaged board stay, and a first line of a block that the zeros cut hides nothing (#2771)', async () => {
  const kept = `## Work\n\n${TWO}\n`.replaceAll('\n', '\r\n')
  const { board } = await restored(`## Work\n\n${ONE}`, `${kept}<!-- auto session=cccc${ZEROS}`)
  assert.equal(board, `${kept}${`## Work\n\n${ONE}\n`.replaceAll('\n', '\r\n')}`)
})

const lastGood = async () => {
  const resolver = registerHooks({ resolve(specifier, context, next) {
    try { return next(specifier, context) } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
      return next(`${specifier}.ts`, context)
    }
  } })
  return import('../scripts/last-good.ts').finally(() => resolver.deregister())
}

test('a copy of the page does not replace one that a second program writes between its look and its rename (#2771)', async () => {
  const { copyPath, keepCopy, keepCopyLater } = await lastGood()
  const dir = mkdtempSync(join(tmpdir(), 'agent-board-copy-'))
  const progress = join(dir, 'progress.md'), copy = copyPath(progress)
  // The second program takes the lock of the board for its copy, as a press in a terminal does.
  const script = `const { registerHooks } = require('node:module')
registerHooks({ resolve(specifier, context, next) { try { return next(specifier, context) } catch (error) { if (!specifier.startsWith('.')) throw error; return next(specifier + '.ts', context) } } })
Promise.all(${JSON.stringify(['../scripts/last-good.ts', '../scripts/local-lock.ts'].map(file => new URL(file, import.meta.url).href))}.map(url => import(url))).then(([good, lock]) => {
  try { lock.withLocalLock(${JSON.stringify(`${progress}.agent-board-lock`)}, () => good.keepCopy(${JSON.stringify(progress)}, Buffer.from('a newer board\\n')), { waitMs: 200 }) } catch (error) { if (error.message !== 'LOCK_BUSY') throw error; process.exit(3) }
})`
  let second = null
  const write = () => spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 20_000 })
  const look = () => { if (second === null) { second = { status: null }; second = write() } }
  const fs = process.getBuiltinModule('node:fs'), statSync = fs.statSync, stat = fs.promises.stat
  fs.statSync = (file, ...rest) => { try { return statSync(file, ...rest) } finally { if (file === copy) look() } }
  fs.promises.stat = async (file, ...rest) => { try { return await stat(file, ...rest) } finally { if (file === copy) look() } }
  syncBuiltinESMExports()
  try {
    keepCopyLater(progress, Buffer.from('an older board\n'))
    for (let tries = 0; tries < 400 && !(second !== null && second.status !== null && existsSync(copy) && !readdirSync(dir).some(name => name.endsWith('.tmp'))); tries += 1) await delay(10)
    // One that was kept out writes when the page has let go.
    if (second.status === 3) second = write()
    assert.equal(second.status, 0, second.stderr)
    assert.equal(readFileSync(copy, 'utf8'), 'a newer board\n')
  } finally {
    fs.statSync = statSync
    fs.promises.stat = stat
    syncBuiltinESMExports()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a press that archives the only task of a board removes the old copy (#2771)', () => lostFixture(({ paths, copy, act, board }) => {
  writeFileSync(paths.board, '## Synthetic\n\n### Kept by hand\n- [ ] Water the plants\n')
  writeFileSync(copy, board())
  act(['--keys', 'a'])
  assert.equal(board().trim(), '', board())
  assert.equal(existsSync(copy), false)
}))

test('the page removes the copy for an emptied board, and an older copy of it does not come after (#2771)', async () => {
  const { copyPath, keepCopyLater } = await lastGood()
  const dir = mkdtempSync(join(tmpdir(), 'agent-board-copy-'))
  const progress = join(dir, 'progress.md'), copy = copyPath(progress)
  try {
    writeFileSync(progress, '')
    writeFileSync(copy, 'an older board\n')
    keepCopyLater(progress, Buffer.alloc(0))
    assert.equal(existsSync(copy), false)
    // A copy that was still waiting for the disk when the board was emptied.
    keepCopyLater(progress, Buffer.from('an older board\n'))
    await delay(100)
    for (let tries = 0; tries < 400 && readdirSync(dir).some(name => name.endsWith('.tmp')); tries += 1) await delay(10)
    assert.deepEqual(readdirSync(dir), ['progress.md'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
