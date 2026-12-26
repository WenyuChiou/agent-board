// Real bundled CLI subprocesses in disposable homes; only the requested filesystem calls
// are fault-injected. These are not live agent sessions or actual disk/permission failures.
import { codexHomes } from './helpers/codex-env.mjs'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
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
    const holderEnded = join(dir, 'holder-ended')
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
// The contender's wait for the lock is counted from the end of the other program, however long that one works on a slow computer:
// its clock stands still until then, and runs again when that program has ended, also after a crash (#2852).
if (${JSON.stringify(role !== first)}) {
  const real = performance.now.bind(performance), at = real()
  let ended
  performance.now = () => {
    if (ended === undefined && fs.existsSync(${JSON.stringify(holderEnded)})) ended = real()
    return ended === undefined ? at : at + real() - ended
  }
}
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
      holder.child.on('close', () => writeFileSync(holderEnded, ''))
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
const ZEROS = '\0'.repeat(4096)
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

test('a damaged board without a copy takes the next report as before (#2771)', () => lostFixture(({ copy, note, report, board, zero, times, torn }) => {
  report('synthetic-one', 'First task')
  rmSync(copy)
  zero('', board())
  report('synthetic-two', 'Second task')
  for (const word of ['### Kept by hand', '- [ ] Water the plants', '### First task', '### Second task']) assert.equal(times(word), 1, `${word}: ${board()}`)
  assert.deepEqual([board().includes(ZEROS), torn(), existsSync(copy), existsSync(note)], [true, [], false, false])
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

test('two reports that find the zeros restore the board once (#2771)', async () => {
  await new Promise((resolve, reject) => {
    // fixture() removes the folder when its callback returns, so the two runs are waited for by the callback's own loop.
    lostFixture(({ dir, report, board, zero, times, torn }) => {
      report('synthetic-one', 'First task')
      const whole = board()
      for (const [left, sessions] of [['', ['synthetic-two', 'synthetic-three']], [whole.replace('Buy soil', 'Buy more soil'), ['synthetic-four', 'synthetic-five']]]) {
        zero('', left)
        const runs = sessions.map(session => boardRun(dir, ['--codex-report', '--session', session], reported(session)))
        const { env, cwd } = runs[0][2]
        // Both reports get their environment from this process: written into the command, it passed the length Windows allows on a CI runner.
        const pair = `const { spawn } = require('node:child_process')
  for (const [args, input] of ${JSON.stringify(runs.map(([, args, options]) => [args, options.input]))}) { const child = spawn(process.execPath, args, { stdio: ['pipe', 'ignore', 'inherit'] }); child.on('exit', code => { if (code) process.exitCode = 1 }); child.stdin.end(input) }`
        const ran = spawnSync(process.execPath, ['-e', pair], { encoding: 'utf8', timeout: 20_000, env, cwd })
        assert.equal(ran.error, undefined)
        assert.equal(ran.status, 0, ran.stderr)
        for (const word of ['### Kept by hand', '### First task', ...sessions.map(session => `### ${session}`)]) assert.equal(times(word), 1, `${word}: ${board()}`)
        assert.equal(torn().length, left === '' ? 0 : 1)
      }
    })
    resolve()
  })
})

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

const noticesOf = act => JSON.parse(act(['--json'])).notices
const minuteOf = ms => { const at = new Date(ms), two = value => String(value).padStart(2, '0'); return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}` }
test('a board that came back from its copy says so, and from when it is, while it is damaged and for a day after (#2771)', () => lostFixture(({ copy, note, act, report, zero, age }) => {
  report('synthetic-one', 'First task')
  assert.deepEqual(noticesOf(act), [])
  age(3)
  const line = `The board file was damaged, probably when the computer stopped. The board is back as it was at ${minuteOf(statSync(copy).mtimeMs)}. An AI's newer changes return with its next report; check the tasks you keep by hand.`
  zero()
  assert.deepEqual(noticesOf(act), [line])
  assert.ok(act(['--print']).replace(/\s+/g, ' ').includes(line))
  report('synthetic-one', 'First task', 'Second step')
  assert.deepEqual(noticesOf(act), [line])
  const said = JSON.parse(readFileSync(note, 'utf8'))
  const saidAt = hours => writeFileSync(note, JSON.stringify({ ...said, at: new Date(Date.now() - hours * 3_600_000).toISOString() }))
  saidAt(23)
  assert.deepEqual(noticesOf(act), [line])
  saidAt(25)
  assert.deepEqual(noticesOf(act), [])
  for (const text of ['', '{"version":1,', '[]', JSON.stringify({ ...said, copyAt: 'yesterday' }), JSON.stringify({ ...said, version: 2 })]) {
    writeFileSync(note, text)
    assert.deepEqual(noticesOf(act), [], text)
  }
}))

test('the line about a damaged board stands above the tasks, where a full terminal does not cut it off (#2771)', () => lostFixture(({ paths, act, report, zero }) => {
  const tasks = Array.from({ length: 12 }, (_, n) => `## project-${n}\n\n### Task ${n}\n- [?] Which way for ${n}?\n- [~] Step ${n}\n`)
  writeFileSync(paths.board, tasks.join('\n'))
  report('synthetic-one', 'First task')
  zero()
  const printed = act(['--print'])
  const said = printed.indexOf('The board file was damaged'), task = printed.indexOf('project-0')
  assert.ok(said > 0 && task > said, printed)
  // Cut into rows of the terminal's width, so a board that fills the screen loses no row of it to a long line.
  const rows = printed.slice(said, task).split('\n')
  assert.ok(rows.every(row => row.length <= 80) && rows.length > 2, printed)
  assert.match(JSON.parse(act(['--json'])).notices[0], /^The board file was damaged/)
}))

test('a failure that a person can act on keeps its place on the terminal board, before the line about a damaged board (#2771)', () => lostFixture(({ paths, act, report, board, zero }) => {
  report('synthetic-one', 'First task')
  zero()
  report('synthetic-one', 'Second task')
  const said = 'The board file was damaged', cut = 'progress.md', printed = () => act(['--print']).replace(/\s+/g, ' ')
  assert.equal(noticesOf(act).length, 1)
  assert.ok(printed().includes(said))
  const whole = board()
  writeFileSync(paths.board, `${whole}\n<!-- auto session=`)
  const both = noticesOf(act)
  assert.equal(both.length, 2)
  assert.ok(both[0].includes(cut) && both[1].startsWith(said), JSON.stringify(both))
  // A terminal has few rows, so there the failure is shown as it always was, and the explanation once it is gone.
  assert.ok(printed().includes(both[0]) && !printed().includes(said), printed())
  writeFileSync(paths.board, whole)
  assert.ok(printed().includes(said))
}))

test('a zero-filled board without a copy says that its tasks are gone (#2771)', () => lostFixture(({ act, report, zero }) => {
  const line = "The board file was damaged, probably when the computer stopped, and there was no copy, so its tasks are gone. An AI's task returns with its next report; write the tasks you keep by hand again."
  zero()
  assert.deepEqual(noticesOf(act), [line])
  report('synthetic-one', 'Only task')
  assert.deepEqual(noticesOf(act), [line])
}))

test('a board with text left beside the zeros says where its copy is until the zeros are gone (#2771)', () => lostFixture(({ paths, copy, note, act, report, board, zero, age }) => {
  report('synthetic-one', 'First task')
  age(3)
  const line = `Part of progress.md was damaged, probably when the computer stopped, and some tasks may be missing. A copy from ${minuteOf(statSync(copy).mtimeMs)} is in progress.md.last-good: take what you need from there.`
  zero(HAND)
  assert.deepEqual(noticesOf(act), [line])
  age(60)
  const saidAt = minuteOf(statSync(copy).mtimeMs)
  report('synthetic-two', 'Second task')
  assert.ok(board().includes('\0'))
  assert.deepEqual(noticesOf(act), [line.replace(/A copy from \S+ \S+/, `A copy from ${saidAt}`)])
  assert.equal(existsSync(note), false)
  writeFileSync(paths.board, board().replaceAll('\0', ''))
  assert.deepEqual(noticesOf(act), [])
  // Fewer zeros than a disk loses at once are a program's own mistake, which doctor names.
  writeFileSync(paths.board, `${board()}\0`)
  assert.deepEqual(noticesOf(act), [])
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

// What a computer crash took is not known when text is left beside the zeros, so nothing of the copy is put between it.
test('a board with text left beside the zeros takes the next report as before, and its whole copy goes to a file of its own (#2771)', () => lostFixture(({ dir, paths, copy, note, report, board, times, torn }) => {
  report('synthetic-one', 'First task')
  const whole = board(), kept = whole.replace('Buy soil', 'Only in the copy'), cut = whole.indexOf('### First task')
  for (const damaged of [
    `${whole}${ZEROS}`,
    `${ZEROS}\n${whole}`,
    `${whole.slice(0, whole.indexOf('### Kept'))}${ZEROS}${whole.slice(whole.indexOf('- [x] Buy soil'))}`,
    `${whole.slice(0, cut + 9)}${ZEROS}`,
  ]) {
    for (const name of readdirSync(dir).filter(one => one.includes('.torn-'))) rmSync(join(dir, name))
    writeFileSync(copy, kept)
    writeFileSync(paths.board, damaged)
    report('synthetic-two', 'Second task')
    assert.ok(board().startsWith(damaged.trimEnd()), JSON.stringify(board().replace(ZEROS, '[zeros]')))
    assert.deepEqual([times('### Second task'), times('Only in the copy'), torn(), readFileSync(copy, 'utf8'), existsSync(note)], [1, 0, [kept], kept, false])
  }
  // A first line of a block that the zeros cut goes out with them, as before, and the copy is in its file by then.
  writeFileSync(copy, kept)
  writeFileSync(paths.board, `${whole.slice(0, whole.indexOf(' source='))}${ZEROS}`)
  report('synthetic-two', 'Second task')
  assert.deepEqual([board().includes('\0'), times('### Kept by hand'), times('### Second task'), torn().includes(kept)], [false, 1, 1, true])
  // A person takes the zeros out: the copy is made again when it is due, as before, and the old text stays in its file.
  writeFileSync(paths.board, whole)
  utimesSync(copy, new Date(Date.now() - 6 * 60_000), new Date(Date.now() - 6 * 60_000))
  report('synthetic-two', 'Second task')
  assert.equal(readFileSync(copy, 'utf8'), board())
  assert.ok(torn().includes(kept))
}))

test('the copy is saved before a damaged board is written, and when that fails the board stays as it is (#2771)', () => lostFixture(({ dir, paths, copy, report, board, times, torn }) => {
  report('synthetic-one', 'First task')
  const damaged = `${board().replace('Buy soil', 'Buy more soil')}${ZEROS}`, kept = readFileSync(copy, 'utf8')
  writeFileSync(paths.board, damaged)
  // The disk refuses the file that the copy goes to, so neither a report nor a press may write the board.
  const refused = `const { openSync } = fs
fs.openSync = (...args) => { if (String(args[0]).includes('.torn-')) throw Object.assign(new Error('synthetic refusal'), { code: 'ENOSPC' }); return openSync(...args) }`
  for (const [args, input] of [[['--codex-report', '--session', 'synthetic-two'], reported('Second task')], [['--keys', 'down x']]]) {
    spawnSync(...boardRun(dir, args, input, refused))
    assert.deepEqual([board(), readFileSync(copy, 'utf8'), torn()], [damaged, kept, []], args[0])
  }
  // A board that cannot be replaced after that, twice, and then a report that lands: one saved file, and the copy stays.
  for (let tries = 0; tries < 2; tries += 1) {
    spawnSync(...boardRun(dir, ['--codex-report', '--session', 'synthetic-two'], reported('Second task'), `const { renameSync } = fs
fs.renameSync = (from, to) => { if (String(to) === ${JSON.stringify(paths.board)}) throw Object.assign(new Error('synthetic refusal'), { code: 'ENOSPC' }); return renameSync(from, to) }`))
    assert.deepEqual([board(), readFileSync(copy, 'utf8'), torn()], [damaged, kept, [kept]], String(tries))
  }
  report('synthetic-two', 'Second task')
  assert.deepEqual([times('### Second task'), readFileSync(copy, 'utf8'), torn()], [1, kept, [kept]])
  const clear = () => { for (const file of readdirSync(dir).filter(one => one.includes('.torn-') || one.endsWith('.last-good'))) rmSync(join(dir, file)) }
  // Another program puts its own file in the copy's place, or takes the copy or the saved file away, while the text is
  // saved: the report is taken and nobody's text is lost.
  const other = '## Work\n### Other\n- [ ] Check logs\n'
  for (const [act, saved, there] of [
    [`fs.writeFileSync(copy + '.other', ${JSON.stringify(other)}); fs.renameSync(copy + '.other', copy)`, [kept], other],
    [`fs.renameSync(copy, copy + '-elsewhere')`, [kept], null],
    [`fs.renameSync(torn, torn + '-elsewhere')`, [kept, kept], kept],
    // Another file takes the name of the saved text as it is written: the text is saved once more.
    [`fs.writeFileSync(torn + '-new', 'other'); fs.renameSync(torn + '-new', torn)`, ['other', kept], kept],
  ]) {
    clear()
    writeFileSync(copy, kept)
    writeFileSync(paths.board, damaged)
    report('synthetic-two', 'Second task', 'Next', `const { closeSync, openSync } = fs
const copy = ${JSON.stringify(copy)}
let torn = null, saving = null
fs.openSync = (file, ...rest) => { const fd = openSync(file, ...rest); if (torn === null && String(file).includes('.torn-')) { torn = file; saving = fd } return fd }
fs.closeSync = fd => { closeSync(fd); if (fd === saving) { saving = null; ${act} } }`)
    assert.deepEqual([times('### Second task'), torn(), existsSync(copy) ? readFileSync(copy, 'utf8') : null], [1, saved, there], act)
  }
  // Another program writes between the save and the replace, once: the change is made again on what that program wrote.
  clear()
  writeFileSync(copy, kept)
  writeFileSync(paths.board, damaged)
  report('synthetic-two', 'Second task', 'Next', `const { closeSync, openSync } = fs
let saving = null, isDone = false
fs.openSync = (file, ...rest) => { const fd = openSync(file, ...rest); if (!isDone && String(file).includes('.torn-')) saving = fd; return fd }
fs.closeSync = fd => { closeSync(fd); if (fd === saving) { saving = null; isDone = true; fs.writeFileSync(${JSON.stringify(paths.board)}, ${JSON.stringify(HAND)}) } }`)
  assert.deepEqual([times('### Second task'), times('Buy soil'), times('Buy more soil'), torn()], [1, 1, 0, [kept]])
  const setUp = other => {
    clear()
    if (other !== undefined) writeFileSync(name, other)
    writeFileSync(copy, kept)
    writeFileSync(paths.board, damaged)
  }
  // Another file of that name stays as it is: a hard stop cut it, or a person wrote in it. One that holds the text is enough.
  const name = `${paths.board}.torn-${createHash('sha256').update(kept).digest('hex').slice(0, 16)}`
  for (const [other, saved] of [['', ['', kept]], [`${kept}> Check staging first\n`, [`${kept}> Check staging first\n`, kept]], [kept, [kept]]]) {
    setUp(other)
    report('synthetic-one', 'First task')
    report('synthetic-two', 'Second task')
    assert.deepEqual([torn(), readFileSync(copy, 'utf8')], [saved, kept])
  }
  // The same when that file comes at the last moment, just before the copy gets the name.
  setUp()
  report('synthetic-one', 'First task', 'Next', `const { openSync, writeFileSync } = fs
fs.openSync = (file, ...rest) => { if (String(file) === ${JSON.stringify(name)} && rest[0] === 'wx' && !fs.existsSync(file)) writeFileSync(file, 'note'); return openSync(file, ...rest) }`)
  assert.deepEqual(torn(), ['note', kept])
}))

test('a link or a folder where the copy of a damaged board would be saved does not count as saved (#2771)', () => lostFixture(({ paths, copy, report, times }) => {
  report('synthetic-one', 'First task')
  const kept = readFileSync(copy, 'utf8'), name = `${paths.board}.torn-${createHash('sha256').update(kept).digest('hex').slice(0, 16)}`
  // A link to the copy itself, which is made again later; a folder where the account may make no links.
  try { symlinkSync(copy, name) } catch { mkdirSync(name) }
  writeFileSync(paths.board, `${HAND}${ZEROS}`)
  report('synthetic-two', 'Second task')
  assert.deepEqual([times('### Second task'), readFileSync(`${name}-2`, 'utf8')], [1, kept])
}))

test('a large file or a link to one that has the name of the saved copy is not read (#2771)', () => lostFixture(({ dir, paths, copy, report, times }) => {
  report('synthetic-one', 'First task')
  const kept = readFileSync(copy, 'utf8'), name = `${paths.board}.torn-${createHash('sha256').update(kept).digest('hex').slice(0, 16)}`
  // Any open of it for reading fails the report, as one that takes longer than the hook has would.
  const unread = (session, title) => report(session, title, 'Next', `const { openSync } = fs
fs.openSync = (file, ...rest) => { if (file === ${JSON.stringify(name)} && rest[0] !== 'wx') process.exit(3); return openSync(file, ...rest) }`)
  const large = join(dir, 'large')
  writeFileSync(large, `${kept}more`)
  for (const [session, title, take] of [['synthetic-two', 'Second task', () => writeFileSync(name, `${kept}more`)], ['synthetic-three', 'Third task', () => { try { symlinkSync(large, name) } catch { mkdirSync(name) } }]]) {
    take()
    writeFileSync(paths.board, `${HAND}${ZEROS}`)
    unread(session, title)
    assert.deepEqual([times(`### ${title}`), readFileSync(`${name}-2`, 'utf8')], [1, kept])
    for (const file of [name, `${name}-2`]) renameSync(file, `${file}-${session}`)
  }
}))

test('a pipe that takes the place of the saved copy holds no report (#2771)', { skip: process.platform === 'win32' }, () => lostFixture(({ dir, paths, copy, report, times }) => {
  report('synthetic-one', 'First task')
  const kept = readFileSync(copy, 'utf8'), name = `${paths.board}.torn-${createHash('sha256').update(kept).digest('hex').slice(0, 16)}`
  writeFileSync(name, kept)
  writeFileSync(paths.board, `${HAND}${ZEROS}`)
  const pipe = join(dir, 'pipe')
  assert.equal(spawnSync('mkfifo', [pipe]).status, 0)
  report('synthetic-two', 'Second task', 'Next', `const { openSync } = fs
fs.openSync = (file, ...rest) => { if (file === ${JSON.stringify(name)} && rest[0] !== 'wx') fs.renameSync(${JSON.stringify(pipe)}, file); return openSync(file, ...rest) }`)
  assert.deepEqual([times('### Second task'), readFileSync(`${name}-2`, 'utf8')], [1, kept])
}))

test('a saved copy that is replaced or emptied while it is read back does not count as saved (#2771)', () => lostFixture(({ paths, copy, report, times }) => {
  report('synthetic-one', 'First task')
  const kept = readFileSync(copy, 'utf8'), name = `${paths.board}.torn-${createHash('sha256').update(kept).digest('hex').slice(0, 16)}`
  // Moved away with another file in its place, then emptied where it is.
  const during = (session, title, change) => report(session, title, 'Next', `const { openSync, readSync, renameSync } = fs
let reading = null
fs.openSync = (file, ...rest) => { const fd = openSync(file, ...rest); if (file === ${JSON.stringify(name)} && rest[0] !== 'wx') reading = fd; return fd }
fs.readSync = (from, ...rest) => {
  const found = readSync(from, ...rest)
  if (from === reading) { reading = null; ${change} }
  return found
}`)
  writeFileSync(paths.board, `${HAND}${ZEROS}`)
  during('synthetic-two', 'Second task', `renameSync(${JSON.stringify(name)}, ${JSON.stringify(`${name}-elsewhere`)}); fs.writeFileSync(${JSON.stringify(name)}, 'other')`)
  assert.deepEqual([times('### Second task'), readFileSync(name, 'utf8'), readFileSync(`${name}-2`, 'utf8')], [1, 'other', kept])
  for (const file of [name, `${name}-2`]) renameSync(file, `${file}-first`)
  writeFileSync(paths.board, `${HAND}${ZEROS}`)
  during('synthetic-three', 'Third task', `fs.truncateSync(${JSON.stringify(name)})`)
  assert.deepEqual([times('### Third task'), readFileSync(name, 'utf8'), readFileSync(`${name}-2`, 'utf8')], [1, '', kept])
}))

test('text that another program writes while a zero-filled board is put back stays (#2771)', () => lostFixture(({ paths, report, board, zero, times, torn }) => {
  report('synthetic-one', 'First task')
  const whole = board()
  for (const [write, isBack] of [[`fs.appendFileSync(board, '\\n## Late\\n\\n### Added meanwhile\\n- [ ] Keep me\\n')`, false], [`fs.writeFileSync(board, ${JSON.stringify(`${HAND}\n### Added meanwhile\n- [ ] Keep me\n`)})`, true]]) {
    zero()
    // Between this report's read and its replace, once.
    report('synthetic-two', 'Second task', 'Next', `let isDone = false
const board = ${JSON.stringify(paths.board)}
const realFsync = fs.fsyncSync
fs.fsyncSync = fd => { if (!isDone) { isDone = true; ${write} } return realFsync(fd) }`)
    assert.deepEqual([times('### Added meanwhile'), times('- [ ] Keep me'), times('### Second task'), times('### Kept by hand')], [1, 1, 1, isBack ? 1 : 0], board())
    assert.deepEqual(torn(), [whole])
  }
}))

test('a press on a damaged board is saved, its text stays, and what was archived does not come back (#2771)', () => lostFixture(({ paths, copy, act, report, board, torn }) => {
  const kept = '## Work\n### Pack\n- [ ] Ship\n### Send\n- [ ] Post\n'
  writeFileSync(copy, kept)
  writeFileSync(paths.board, `## Work\n### Pack\n- [ ] Ship${ZEROS}`)
  act(['--keys', 'x'])
  assert.match(board(), /^## Work\n### Pack\n- \[x\] Ship\0{4096} <!-- done [^\n]+-->\n$/)
  assert.deepEqual([torn(), readFileSync(copy, 'utf8')], [[kept], kept])
  // Confirm Done reads the board again after its own write.
  writeFileSync(copy, kept)
  writeFileSync(paths.board, `## Work\n\n<!-- auto session=aaaaaaaa agent=codex state=waiting resume=aaaaaaaa updated=2026-01-01T10:01:00.000Z -->\n### Task\n- [x] Ship\n<!-- /auto session=aaaaaaaa -->\n\n${ZEROS}`)
  assert.match(act(['--keys', 'i d']), /Confirmed “Task” done\./)
  assert.ok(/state=done/.test(board()) && board().includes(ZEROS), board())
  // The archived task was all that stood beside the zeros.
  for (const [before, left] of [[`## Work\n${ZEROS}\n`, true], [`${ZEROS}\n## Work\n\n`, false]]) {
    writeFileSync(copy, kept)
    writeFileSync(paths.board, `${before}### Pack\n- [ ] Ship\n`)
    act(['--keys', 'a'])
    // A board that this empties leaves the copy, which it did not take, until the next one is made.
    assert.deepEqual([board() !== '', /Pack/.test(board()), readFileSync(copy, 'utf8')], [left, false, kept])
    report('synthetic-one', 'First task')
    assert.doesNotMatch(board(), /Pack|Send/)
  }
  // The text of the copy is the same each time, so one file holds it.
  assert.deepEqual(torn(), [kept])
}))

test('a hook event that comes a second time changes nothing on a damaged board (#2771)', () => lostFixture(({ paths, copy, act, board }) => {
  const turn = { session_id: 'synthetic-hook', turn_id: 'synthetic-turn' }
  act(['--codex-event'], { ...turn, hook_event_name: 'UserPromptSubmit', prompt: 'Go on' })
  const stop = { ...turn, hook_event_name: 'Stop', last_assistant_message: 'Done.' }
  act(['--codex-event'], stop)
  const damaged = `## Work\n${ZEROS}`, kept = readFileSync(copy, 'utf8')
  writeFileSync(paths.board, damaged)
  act(['--codex-event'], stop)
  assert.deepEqual([board(), readFileSync(copy, 'utf8')], [damaged, kept])
}))

test('a hook event that comes a second time puts a zero-filled board back as its copy has it (#2771)', () => lostFixture(({ paths, copy, act, board, zero }) => {
  const turn = { session_id: 'synthetic-hook', turn_id: 'synthetic-turn' }
  act(['--codex-event'], { ...turn, hook_event_name: 'UserPromptSubmit', prompt: 'Go on' })
  const stop = { ...turn, hook_event_name: 'Stop', last_assistant_message: 'Done.' }
  act(['--codex-event'], stop)
  // A line that somebody wrote in the block, which the session's own record does not know.
  const noted = board().replace(/^### .+$/m, '$&\n> Check staging first')
  writeFileSync(paths.board, noted)
  writeFileSync(copy, noted)
  zero()
  act(['--codex-event'], stop)
  assert.equal(board(), noted)
}))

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
  for (const stray of ['', '\0']) {
    writeFileSync(paths.board, '## Synthetic\n\n### Kept by hand\n- [ ] Water the plants\n')
    writeFileSync(copy, board())
    writeFileSync(paths.board, `${stray}\n${board()}`)
    act(['--keys', 'a'])
    assert.equal(board().replaceAll('\0', '').trim(), '', board())
    assert.equal(existsSync(copy), false)
    assert.equal(act(['--print']).includes('Kept by hand'), false)
  }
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
