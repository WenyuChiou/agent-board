import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, sep } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { antigravitySidecarSource } from '../hooks/antigravity-sidecar.ts'

// Setup writes the Antigravity sidecar's two files only when the person says yes (the flag, or the one
// question that defaults to no). It never switches the sidecar on, and a remove takes the files away (#1396).
const installer = fileURLToPath(new URL('../scripts/setup-agent.mjs', import.meta.url))
const TERMS = "Google's terms may not cover it"

const makeEnv = home => {
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') ?? 'PATH'
  return {
    [pathKey]: process.env[pathKey] ?? '',
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT } : {}),
    HOME: home, USERPROFILE: home, TMPDIR: home, TMP: home, TEMP: home,
    LOCALAPPDATA: join(home, 'AppData', 'Local'), APPDATA: join(home, 'AppData', 'Roaming'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, '.codex'), GROK_HOME: join(home, '.grok'),
    HERMES_HOME: join(home, '.hermes'), XDG_CONFIG_HOME: join(home, '.config'),
    OPENCODE_CONFIG_DIR: join(home, '.config', 'opencode'), OPENCLAW_STATE_DIR: join(home, '.openclaw'), DSH_HOME: join(home, '.dsh'),
  }
}
const withHome = (body) => {
  const home = mkdtempSync(join(tmpdir(), 'setup-sidecar-test-'))
  try {
    const run = (args, extra = {}) => spawnSync(process.execPath, [installer, '--home', home, '--lang', extra.lang ?? 'en', ...args], { cwd: home, env: { ...makeEnv(home), ...extra.env }, input: extra.input, encoding: 'utf8', windowsHide: true, timeout: 60000 })
    const dir = join(home, '.gemini', 'config', 'sidecars', 'agent-board')
    body({ home, run, dir })
  } finally { rmSync(home, { recursive: true, force: true }) }
}

test('setup writes no sidecar unless the person asks: a plain apply leaves the folder out', () => withHome(({ run, dir }) => {
  const install = run(['--agent', 'antigravity', '--apply'])
  assert.equal(install.status, 0, install.stderr)
  assert.ok(!existsSync(dir), 'no sidecar folder without a yes')
  assert.ok(!install.stdout.includes(TERMS), install.stdout)
}))

test('with --antigravity-sidecar setup writes sidecar.json and sidecar.mjs, says the terms line, and never enables it', () => withHome(({ home, run, dir }) => {
  const install = run(['--agent', 'antigravity', '--antigravity-sidecar', '--apply'])
  assert.equal(install.status, 0, install.stderr)
  const config = JSON.parse(readFileSync(join(dir, 'sidecar.json'), 'utf8'))
  assert.equal(config.restart_policy, 'always')
  assert.deepEqual(config.args.slice(0, 1), ['sidecar.mjs'])
  assert.equal(config.args[config.args.indexOf('--home') + 1], home)
  assert.ok(!('enabled' in config), 'setup never writes enabled')
  assert.equal(readFileSync(join(dir, 'sidecar.mjs'), 'utf8'), antigravitySidecarSource())
  assert.ok(install.stdout.includes(TERMS), install.stdout)
  assert.ok(install.stdout.includes('Automations'), install.stdout)
}))

test('a later plain setup keeps the sidecar it wrote, and a preview with the flag names it and the terms line', () => withHome(({ run, dir }) => {
  const preview = run(['--agent', 'antigravity', '--antigravity-sidecar'])
  assert.equal(preview.status, 0, preview.stderr)
  assert.ok(preview.stdout.includes('sidecar.json') && preview.stdout.includes(TERMS), preview.stdout)
  assert.ok(!existsSync(dir), 'a preview writes nothing')
  assert.equal(run(['--agent', 'antigravity', '--antigravity-sidecar', '--apply']).status, 0)
  const again = run(['--agent', 'antigravity', '--apply'])
  assert.equal(again.status, 0, again.stderr)
  assert.ok(existsSync(join(dir, 'sidecar.json')) && existsSync(join(dir, 'sidecar.mjs')), 'the second setup keeps the sidecar')
}))

test('--remove takes out both sidecar files setup wrote', () => withHome(({ run, dir }) => {
  assert.equal(run(['--agent', 'antigravity', '--antigravity-sidecar', '--apply']).status, 0)
  assert.ok(existsSync(join(dir, 'sidecar.json')))
  const preview = run(['--remove', '--agent', 'antigravity'])
  assert.ok(preview.stdout.includes('sidecar.json') && preview.stdout.includes('sidecar.mjs'), preview.stdout)
  const removed = run(['--remove', '--agent', 'antigravity', '--apply'])
  assert.equal(removed.status, 0, removed.stderr)
  assert.ok(!existsSync(join(dir, 'sidecar.json')) && !existsSync(join(dir, 'sidecar.mjs')), 'both files are gone')
}))

test('in a terminal the sidecar question defaults to no: an empty second answer writes nothing and the question carries the terms line', () => withHome(({ run, dir }) => {
  // The first answer (yes) is read with the rest of the input; the second read then finds none, which is a no.
  const asked = run(['--agent', 'antigravity'], { input: 'y\n', env: { AGENT_BOARD_SETUP_TTY: '1', AGENT_BOARD_TEST_PID: String(process.pid) } })
  assert.equal(asked.status, 0, asked.stderr)
  assert.ok(asked.stdout.includes(TERMS), asked.stdout)
  assert.ok(asked.stdout.includes('[y/N]'), asked.stdout)
  assert.ok(!existsSync(dir), 'a no writes nothing')
}))

// No Claude Code on PATH, so the only thing a terminal run can offer is Antigravity's own files and the sidecar question.
const TTY = { AGENT_BOARD_SETUP_TTY: '1', AGENT_BOARD_TEST_PID: String(process.pid), [Object.keys(process.env).find(key => key.toLowerCase() === 'path') ?? 'PATH']: '' }

test('in a terminal a yes to both questions writes the sidecar files and says the terms line', () => withHome(({ run, dir }) => {
  const asked = run(['--agent', 'antigravity'], { input: 'y\ny\n', env: TTY })
  assert.equal(asked.status, 0, asked.stderr)
  assert.ok(existsSync(join(dir, 'sidecar.json')) && existsSync(join(dir, 'sidecar.mjs')), asked.stdout)
  assert.ok(asked.stdout.includes('Automations'), asked.stdout)
}))

test('an install made without the sidecar is asked the sidecar question alone on the next setup, and a yes writes its files', () => withHome(({ run, dir }) => {
  assert.equal(run(['--agent', 'antigravity', '--apply']).status, 0)
  assert.ok(!existsSync(dir))
  const asked = run(['--agent', 'antigravity'], { input: 'y\n', env: TTY })
  assert.equal(asked.status, 0, asked.stderr)
  assert.ok(asked.stdout.includes('[y/N]'), asked.stdout)
  assert.ok(existsSync(join(dir, 'sidecar.json')) && existsSync(join(dir, 'sidecar.mjs')), asked.stdout)
  // With the files in place the question is not asked again.
  const again = run(['--agent', 'antigravity'], { input: 'y\n', env: TTY })
  assert.equal(again.status, 0, again.stderr)
  assert.ok(!again.stdout.includes('[y/N]'), again.stdout)
}))

test('a no to the lone sidecar question writes nothing and leaves the question for the next setup', () => withHome(({ run, dir }) => {
  assert.equal(run(['--agent', 'antigravity', '--apply']).status, 0)
  const asked = run(['--agent', 'antigravity'], { input: '\n', env: TTY })
  assert.equal(asked.status, 0, asked.stderr)
  assert.ok(asked.stdout.includes('[y/N]'), asked.stdout)
  assert.ok(!existsSync(dir), 'an empty answer is a no')
  assert.ok(run(['--agent', 'antigravity'], { input: '\n', env: TTY }).stdout.includes('[y/N]'), 'asked again')
}))

// #1642: the sidecar is part of what the preview shows and of what the person answers before setup writes anything, so no
// "done" line comes ahead of its question and a yes writes only the two files the preview named.
const SIDECAR_FILES = ['sidecar.json', 'sidecar.mjs']
// The text a run printed before its first "[y/N]" question, or all of it.
const beforeSidecarQuestion = stdout => stdout.split('[y/N]')[0]
const namesSidecarFiles = text => SIDECAR_FILES.every(name => text.includes(join('sidecars', 'agent-board', name)))
// Runs `change` (Node code, `fs` in scope) once, when setup first reads an answer: after its preview, before any write.
const onFirstAnswer = (home, change) => {
  const preload = join(home, 'change-on-answer.cjs'), mark = join(home, 'changed')
  writeFileSync(preload, `const fs = require('node:fs')\nconst read = fs.readSync\nfs.readSync = (fd, ...rest) => {\n  if (fd === 0 && !fs.existsSync(${JSON.stringify(mark)})) { fs.writeFileSync(${JSON.stringify(mark)}, ''); ${change} }\n  return read(fd, ...rest)\n}\nrequire('node:module').syncBuiltinESMExports()\n`)
  return { NODE_OPTIONS: `--require ${JSON.stringify(preload)}`, mark }
}
// Every file under a folder, as absolute paths.
const filesUnder = folder => readdirSync(folder, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath ?? entry.path, entry.name))
const runChanging = (home, run, args, input, change) => {
  const { mark, ...env } = onFirstAnswer(home, change)
  const result = run(args, { input, env: { ...TTY, ...env } })
  assert.ok(existsSync(mark), 'setup read an answer')
  return result
}

test('in a terminal the "This will" list names sidecar.json and sidecar.mjs as an optional change before any question (#1642)', () => withHome(({ run, dir }) => {
  const asked = run(['--agent', 'antigravity'], { input: 'n\n', env: TTY })
  const preview = asked.stdout.split('Set these up? [Y/n]')[0]
  assert.notEqual(preview, asked.stdout, 'setup asked its question')
  assert.ok(namesSidecarFiles(preview), preview)
  const will = preview.split('This will:')[1] ?? ''
  assert.match(will, /^- .*Antigravity sidecar.*optional/im, preview)
  assert.ok(!existsSync(dir), 'a preview writes nothing')
}))

test('a no to the main question asks no sidecar question and writes nothing (#1642)', () => withHome(({ home, run, dir }) => {
  const asked = run(['--agent', 'antigravity'], { input: 'n\ny\n', env: TTY })
  assert.ok(asked.stdout.includes('Set these up? [Y/n]'), asked.stdout)
  assert.ok(namesSidecarFiles(asked.stdout.split('Set these up? [Y/n]')[0]), asked.stdout)
  assert.ok(!asked.stdout.includes('[y/N]'), asked.stdout)
  assert.ok(!existsSync(join(home, '.gemini', 'config', 'hooks.json')) && !existsSync(dir), 'a no writes nothing')
}))

test('a yes then a no writes the agent\'s files and no sidecar, and the sidecar question comes before the first done line (#1642)', () => withHome(({ home, run, dir }) => {
  for (const second of ['n\n', '\n', '']) {
    rmSync(join(home, '.gemini'), { recursive: true, force: true })
    rmSync(join(home, '.agent-board'), { recursive: true, force: true })
    const asked = run(['--agent', 'antigravity'], { input: `y\n${second}`, env: TTY })
    assert.equal(asked.status, 0, asked.stderr)
    assert.ok(asked.stdout.includes('[y/N]'), asked.stdout)
    assert.doesNotMatch(beforeSidecarQuestion(asked.stdout), /done\./, asked.stdout)
    assert.match(asked.stdout, /Antigravity files: done\./, asked.stdout)
    assert.doesNotMatch(asked.stdout, /sidecar files: (?:done|not done|failed)/i, asked.stdout)
    assert.ok(existsSync(join(home, '.gemini', 'config', 'hooks.json')), 'Antigravity\'s own files are written')
    assert.ok(!existsSync(dir), `${JSON.stringify(second)} writes no sidecar`)
  }
}))

test('a yes to both questions asks both before any done line and reports the sidecar files with the other parts (#1642)', () => withHome(({ run, dir }) => {
  const asked = run(['--agent', 'antigravity'], { input: 'y\ny\n', env: TTY })
  assert.equal(asked.status, 0, asked.stderr)
  const questions = asked.stdout.lastIndexOf('[y/N]')
  assert.ok(questions > 0 && questions < asked.stdout.indexOf('done.'), asked.stdout)
  const parts = asked.stdout.slice(questions).split('\n').filter(line => /: done\.$/.test(line))
  assert.deepEqual(parts, ['Antigravity files: done.', 'Antigravity sidecar files: done.'], asked.stdout)
  assert.ok(asked.stdout.lastIndexOf(TERMS) > asked.stdout.indexOf('Antigravity sidecar files: done.'), asked.stdout)
  assert.ok(existsSync(join(dir, 'sidecar.json')) && existsSync(join(dir, 'sidecar.mjs')), asked.stdout)
}))

test('a sidecar yes writes no sidecar file when Antigravity\'s own apply fails, and its part line gives the command to run (#1642)', () => withHome(({ home, run, dir }) => {
  // The person's own hooks.json lands while setup waits, so Antigravity's apply stops on it.
  const hooks = join(home, '.gemini', 'config', 'hooks.json')
  const asked = runChanging(home, run, ['--agent', 'antigravity'], 'y\ny\n', `fs.mkdirSync(${JSON.stringify(dirname(hooks))}, { recursive: true }); fs.writeFileSync(${JSON.stringify(hooks)}, 'synthetic person hooks')`)
  assert.equal(asked.status, 1, asked.stdout)
  assert.ok(asked.stdout.includes('[y/N]'), asked.stdout)
  assert.doesNotMatch(asked.stdout, /Antigravity (?:sidecar )?files: done\./, asked.stdout)
  assert.match(asked.stdout, /Antigravity sidecar files: .*--agent antigravity --antigravity-sidecar --apply/, asked.stdout)
  assert.equal(readFileSync(hooks, 'utf8'), 'synthetic person hooks')
  assert.ok(!existsSync(dir), 'no sidecar file')
}))

// Another run's sidecar file lands while setup waits on its answers; the yes must not write over it.
const otherRunWrites = (home, run, dir, name) => {
  const file = join(dir, name), text = `// synthetic ${name} of another run\n`
  const asked = runChanging(home, run, ['--agent', 'antigravity'], 'y\ny\n', `fs.mkdirSync(${JSON.stringify(dir)}, { recursive: true }); fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(text)})`)
  assert.equal(asked.status, 1, asked.stdout)
  assert.ok(asked.stdout.includes('[y/N]'), asked.stdout)
  assert.doesNotMatch(beforeSidecarQuestion(asked.stdout), /done\./, asked.stdout)
  assert.match(asked.stdout, /Antigravity files: done\./, asked.stdout)
  assert.doesNotMatch(asked.stdout, /Antigravity sidecar files: done\./, asked.stdout)
  assert.match(asked.stdout, /Antigravity sidecar files: .*--antigravity-sidecar --apply/, asked.stdout)
  assert.equal(readFileSync(file, 'utf8'), text)
}

test('a sidecar.json another setup wrote while this setup waited is kept, and the sidecar part is not called done (#1642)', () => withHome(({ home, run, dir }) => otherRunWrites(home, run, dir, 'sidecar.json')))

test('in a terminal an edit to sidecar.mjs made after the yes is kept and the sidecar part is reported as not done (#1642)', () => withHome(({ home, run, dir }) => otherRunWrites(home, run, dir, 'sidecar.mjs')))

test('the lone sidecar question follows a line naming sidecar.json and sidecar.mjs (#1642)', () => withHome(({ run, dir }) => {
  assert.equal(run(['--agent', 'antigravity', '--apply']).status, 0)
  for (const [input, isWritten] of [['\n', false], ['y\n', true]]) {
    const asked = run(['--agent', 'antigravity'], { input, env: TTY })
    assert.equal(asked.status, 0, asked.stderr)
    assert.ok(asked.stdout.includes('[y/N]'), asked.stdout)
    const preview = beforeSidecarQuestion(asked.stdout)
    assert.ok(namesSidecarFiles(preview), preview)
    assert.doesNotMatch(preview, /done\./, asked.stdout)
    assert.equal(existsSync(join(dir, 'sidecar.json')) && existsSync(join(dir, 'sidecar.mjs')), isWritten, asked.stdout)
  }
}))

test('where the connector manages Antigravity the preview names the sidecar files as optional before the question (#1642)', () => withHome(({ home, run, dir }) => {
  const { root } = connectorHome(home)
  const before = new Set(filesUnder(home))
  const asked = run(['--agent', 'antigravity'], { input: 'y\n', env: TTY })
  assert.equal(asked.status, 0, asked.stderr)
  const preview = beforeSidecarQuestion(asked.stdout)
  assert.ok(namesSidecarFiles(preview), asked.stdout)
  // Every file the yes adds is one the preview named, the sidecar's own install record included.
  const added = filesUnder(home).filter(file => !before.has(file))
  assert.ok(added.some(file => basename(file) === 'install-antigravity-sidecar.json'), added.join('\n'))
  for (const file of added) assert.ok(preview.includes(join('~', relative(home, file))), `${file} is not in the preview:\n${preview}`)
  assert.ok(existsSync(join(dir, 'sidecar.json')) && existsSync(join(dir, 'sidecar.mjs')), asked.stdout)
  assert.ok(!existsSync(join(home, '.gemini', 'config', 'hooks.json')) && !existsSync(join(root, 'install-antigravity.json')))
}))

test('in a terminal --antigravity-sidecar lists the sidecar files as planned changes and asks no second question (#1642)', () => withHome(({ run, dir }) => {
  const asked = run(['--agent', 'antigravity', '--antigravity-sidecar'], { input: 'y\ny\n', env: TTY })
  assert.equal(asked.status, 0, asked.stderr)
  assert.ok(namesSidecarFiles(asked.stdout.split('Set these up? [Y/n]')[0]), asked.stdout)
  assert.ok(!asked.stdout.includes('[y/N]'), asked.stdout)
  assert.doesNotMatch(asked.stdout, /optional/i, asked.stdout)
  assert.ok(existsSync(join(dir, 'sidecar.json')) && existsSync(join(dir, 'sidecar.mjs')), asked.stdout)
}))

test('an existing sidecar.json leaves the optional line and the sidecar question out (#1642)', () => withHome(({ run, dir }) => {
  assert.equal(run(['--agent', 'antigravity', '--antigravity-sidecar', '--apply']).status, 0)
  const before = readFileSync(join(dir, 'sidecar.json'), 'utf8')
  const asked = run(['--agent', 'antigravity'], { input: 'y\ny\n', env: TTY })
  assert.equal(asked.status, 0, asked.stderr)
  assert.ok(!asked.stdout.includes('[y/N]'), asked.stdout)
  assert.doesNotMatch(asked.stdout, /optional/i, asked.stdout)
  assert.equal(readFileSync(join(dir, 'sidecar.json'), 'utf8'), before)
}))

test('a sidecar.json deleted after an earlier setup wrote it comes back with the main yes, with no sidecar question and no failed part (#1642)', () => withHome(({ run, dir }) => {
  assert.equal(run(['--agent', 'antigravity', '--antigravity-sidecar', '--apply']).status, 0)
  rmSync(join(dir, 'sidecar.json'))
  const asked = run(['--agent', 'antigravity'], { input: 'y\ny\n', env: TTY })
  assert.equal(asked.status, 0, asked.stdout)
  assert.ok(asked.stdout.includes('Set these up? [Y/n]'), asked.stdout)
  assert.ok(!asked.stdout.includes('[y/N]'), asked.stdout)
  assert.doesNotMatch(asked.stdout, /failed/, asked.stdout)
  assert.match(asked.stdout, /Antigravity files: done\./, asked.stdout)
  assert.ok(existsSync(join(dir, 'sidecar.json')), asked.stdout)
}))

test('a sidecar plan that fails asks no sidecar question, and the preview says it failed with the command to run (#1642)', () => withHome(({ home, run, dir }) => {
  connectorHome(home)
  // A folder where sidecar.mjs would go: the main plan has no sidecar file, and the sidecar's own plan cannot write it.
  mkdirSync(join(dir, 'sidecar.mjs'), { recursive: true })
  const asked = run(['--agent', 'antigravity'], { input: 'y\n', env: TTY })
  assert.ok(!asked.stdout.includes('[y/N]'), asked.stdout)
  assert.match(asked.stdout, /Antigravity sidecar files: (?:failed|skipped)[^\n]*(?:\n.*)*--agent antigravity --antigravity-sidecar --apply/, asked.stdout + asked.stderr)
  assert.ok(!existsSync(join(dir, 'sidecar.json')), asked.stdout)
}))

test('a sidecar plan that stops on a conflict asks no sidecar question, and the preview says it was skipped with the command to run (#1642)', () => withHome(({ home, run, dir }) => {
  // A sidecar.mjs of someone else's and no sidecar.json: the main plan does not touch it, the sidecar's own plan stops on it.
  const theirs = '// a synthetic sidecar.mjs of someone else\n'
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'sidecar.mjs'), theirs)
  const asked = run(['--agent', 'antigravity'], { input: 'y\ny\n', env: TTY })
  assert.equal(asked.status, 0, asked.stderr)
  assert.ok(!asked.stdout.includes('[y/N]'), asked.stdout)
  const preview = asked.stdout.slice(0, asked.stdout.indexOf('This will:'))
  assert.match(preview, /Antigravity sidecar files: skipped: [^\n]*sidecar\.mjs[^\n]*\n[^\n]*--agent antigravity --antigravity-sidecar --apply/, asked.stdout)
  assert.doesNotMatch(asked.stdout, /optional, asked next/, asked.stdout)
  assert.match(asked.stdout, /Antigravity files: done\./, asked.stdout)
  assert.equal(readFileSync(join(dir, 'sidecar.mjs'), 'utf8'), theirs)
  assert.ok(!existsSync(join(dir, 'sidecar.json')), asked.stdout)
  assert.ok(existsSync(join(home, '.gemini', 'config', 'hooks.json')), asked.stdout)
}))

test('piped setup and terminal --apply ask no sidecar question and write no sidecar (#1642)', () => withHome(({ home, run, dir }) => {
  const piped = run(['--agent', 'antigravity'], { input: 'y\ny\n' })
  assert.equal(piped.status, 0, piped.stderr)
  assert.ok(!piped.stdout.includes('[y/N]'), piped.stdout)
  const json = JSON.parse(run(['--agent', 'antigravity', '--json'], { input: 'y\ny\n', env: TTY }).stdout)
  assert.ok(!('sidecarNotice' in json), JSON.stringify(json))
  const applied = run(['--agent', 'antigravity', '--apply'], { input: 'y\ny\n', env: TTY })
  assert.equal(applied.status, 0, applied.stderr)
  assert.ok(!applied.stdout.includes('[y/N]'), applied.stdout)
  assert.ok(existsSync(join(home, '.gemini', 'config', 'hooks.json')) && !existsSync(dir), applied.stdout)
}))

test('a skipped agent does not stop the sidecar a yes asked for, and both questions come before any part line (#1642)', () => withHome(({ home, run, dir }) => {
  mkdirSync(join(home, '.codex'), { recursive: true })
  writeFileSync(join(home, '.codex', 'hooks.json'), 'synthetic conflicting file')
  const asked = run(['--agent', 'codex,antigravity'], { input: 'y\ny\n', env: TTY })
  assert.equal(asked.status, 0, asked.stderr)
  assert.match(asked.stdout, /Codex: skipped: /, asked.stdout)
  assert.doesNotMatch(beforeSidecarQuestion(asked.stdout), /done\./, asked.stdout)
  assert.match(asked.stdout, /Antigravity files: done\.\n(?:.*\n)*Antigravity sidecar files: done\./, asked.stdout)
  assert.ok(existsSync(join(dir, 'sidecar.json')) && existsSync(join(dir, 'sidecar.mjs')), asked.stdout)
  assert.equal(readFileSync(join(home, '.codex', 'hooks.json'), 'utf8'), 'synthetic conflicting file')
}))

test('structured output carries the terms line whenever a run writes the sidecar, also a run that only updates sidecar.mjs', () => withHome(({ home, run, dir }) => {
  const first = JSON.parse(run(['--agent', 'antigravity', '--antigravity-sidecar', '--apply', '--json']).stdout)
  assert.ok(first.sidecarNotice.includes(TERMS), JSON.stringify(first.sidecarNotice))
  // An earlier setup wrote an older sidecar.mjs: its record holds that file's hash, so the next run only updates it.
  const record = join(home, '.agent-board', 'install-antigravity.json')
  const old = '// an older sidecar\n'
  writeFileSync(join(dir, 'sidecar.mjs'), old)
  const text = JSON.parse(readFileSync(record, 'utf8'))
  text.files[join(dir, 'sidecar.mjs')] = createHash('sha256').update(old).digest('hex')
  writeFileSync(record, JSON.stringify(text))
  const later = JSON.parse(run(['--agent', 'antigravity', '--apply', '--json']).stdout)
  assert.deepEqual(later.plans[0].changes.map(change => basename(change.file)).filter(name => name.startsWith('sidecar')), ['sidecar.mjs'])
  assert.ok(later.sidecarNotice.includes(TERMS), JSON.stringify(later))
  assert.ok(!run(['--agent', 'antigravity', '--apply']).stdout.includes(TERMS), 'a run that writes no sidecar file says nothing of it')
}))

test('the Automations description follows the setup language in all three languages', () => withHome(({ run, dir }) => {
  const seen = new Set()
  const words = { en: 'starts a new turn', 'zh-TW': '看板有訊息', 'zh-CN': '看板有消息' }
  for (const lang of ['en', 'zh-TW', 'zh-CN']) {
    const done = run(['--agent', 'antigravity', '--antigravity-sidecar', '--apply'], { lang })
    assert.equal(done.status, 0, done.stderr)
    const description = JSON.parse(readFileSync(join(dir, 'sidecar.json'), 'utf8')).description
    assert.ok(description.includes(words[lang]), `${lang}: ${description}`)
    seen.add(description)
  }
  assert.equal(seen.size, 3, 'a different line in each language')
}))

// The connector's record says it hooked Antigravity, so setup leaves that agent's hooks to it.
const connectorHome = home => {
  const root = join(home, '.agent-board')
  mkdirSync(root, { recursive: true })
  mkdirSync(join(home, '.gemini', 'antigravity'), { recursive: true })
  const progress = join(home, '.claude', 'progress.md')
  const record = { version: 1, revision: 1, disabled: false, owned: {}, notified: [], connectedProgress: progress, setup: { agents: [{ agent: 'antigravity', label: 'Antigravity', hook: 'configured', board: 'none' }], problems: [], node: process.version } }
  writeFileSync(join(root, 'legacy-connect.json'), JSON.stringify(record))
  return { root, progress }
}

test('where the connector manages Antigravity, a yes writes the sidecar files without taking over its hooks, and remove takes them out', () => withHome(({ home, run, dir }) => {
  const { root, progress } = connectorHome(home)
  const asked = run(['--agent', 'antigravity'], { input: 'y\n', env: TTY })
  assert.equal(asked.status, 0, asked.stderr)
  assert.ok(existsSync(join(dir, 'sidecar.json')) && existsSync(join(dir, 'sidecar.mjs')), asked.stdout)
  const config = JSON.parse(readFileSync(join(dir, 'sidecar.json'), 'utf8'))
  assert.equal(config.args[config.args.indexOf('--progress-file') + 1], progress)
  assert.ok(!existsSync(join(home, '.gemini', 'config', 'hooks.json')), 'the connector keeps its hooks')
  assert.ok(!existsSync(join(root, 'install-antigravity.json')), 'no install record of the agent itself')
  const preview = JSON.parse(run(['--agent', 'antigravity', '--json']).stdout)
  assert.equal(preview.plans[0].managedBy, 'connector')
  assert.deepEqual(preview.plans[0].changes, [])
  const removed = run(['--remove', '--agent', 'antigravity', '--apply'])
  assert.equal(removed.status, 0, removed.stderr + removed.stdout)
  assert.ok(!existsSync(join(dir, 'sidecar.json')) && !existsSync(join(dir, 'sidecar.mjs')), 'both files are gone')
  assert.ok(!existsSync(join(root, 'install-antigravity-sidecar.json')))
}))

test('the flag writes the sidecar files for a connector-managed Antigravity and the structured output carries the terms line', () => withHome(({ home, run, dir }) => {
  connectorHome(home)
  const applied = JSON.parse(run(['--agent', 'antigravity', '--antigravity-sidecar', '--apply', '--json']).stdout)
  assert.equal(applied.plans[0].managedBy, 'connector')
  assert.ok(applied.sidecarNotice.includes(TERMS), JSON.stringify(applied))
  assert.ok(existsSync(join(dir, 'sidecar.json')))
  assert.ok(!existsSync(join(home, '.gemini', 'config', 'hooks.json')))
}))

test('the sidecar sends its wake line in the setup language: zh-TW for a zh-TW setup, the English line by default', () => withHome(({ run, dir }) => {
  const english = run(['--agent', 'antigravity', '--antigravity-sidecar', '--apply'])
  assert.equal(english.status, 0, english.stderr)
  const englishSource = readFileSync(join(dir, 'sidecar.mjs'), 'utf8')
  assert.ok(englishSource.includes('const WAKE_LINE = "Agent Board: a message from the board is attached to this turn. Follow it."'), 'the default is the English line')
  assert.equal(englishSource, antigravitySidecarSource())
}))

test('a zh-TW setup writes the zh-TW wake line into the sidecar', () => withHome(({ run, dir }) => {
  const install = run(['--agent', 'antigravity', '--antigravity-sidecar', '--apply'], { lang: 'zh-TW' })
  assert.equal(install.status, 0, install.stderr)
  const source = readFileSync(join(dir, 'sidecar.mjs'), 'utf8')
  assert.ok(source.includes('const WAKE_LINE = "Agent Board：看板的訊息已附在這一輪，請照著處理。"'), source.split('\n').find(line => line.startsWith('const WAKE_LINE')))
  assert.ok(!source.includes('a message from the board is attached'), 'no English line in a zh-TW sidecar')
}))

// A preload the installer's processes load through NODE_OPTIONS: it plays a person who edits sidecar.mjs at one
// moment of the apply, so the tests can show that setup reads each file again before its change and checks it after.
const seam = (home, body) => {
  const file = join(home, 'seam.mjs')
  writeFileSync(file, `import fs from 'node:fs'\nimport { syncBuiltinESMExports } from 'node:module'\n${body}\nsyncBuiltinESMExports()\n`)
  return { NODE_OPTIONS: `--import ${pathToFileURL(file).href}` }
}
const EDIT = '// the person edited this file\n'

test('an edit to sidecar.mjs made after setup planned is kept: setup fails instead of writing over it', () => withHome(({ home, run, dir }) => {
  connectorHome(home)
  // The edit lands when setup opens its temporary copy of sidecar.mjs, after the plan and the batch check.
  const env = seam(home, `const open = fs.openSync
let done = false
fs.openSync = (file, ...rest) => {
  const at = typeof file === 'string' && file.endsWith('.tmp') ? file.lastIndexOf('sidecar.mjs.') : -1
  if (!done && at >= 0) { done = true; fs.writeFileSync(file.slice(0, at) + 'sidecar.mjs', ${JSON.stringify(EDIT)}) }
  return open(file, ...rest)
}`)
  const install = run(['--agent', 'antigravity', '--antigravity-sidecar', '--apply'], { env })
  assert.notEqual(install.status, 0, install.stdout)
  assert.equal(readFileSync(join(dir, 'sidecar.mjs'), 'utf8'), EDIT)
}))

test('an edit to sidecar.mjs made while remove runs is kept: remove fails instead of deleting it', () => withHome(({ home, run, dir }) => {
  connectorHome(home)
  assert.equal(run(['--agent', 'antigravity', '--antigravity-sidecar', '--apply']).status, 0)
  // The edit lands right after remove took out sidecar.json, before it reaches sidecar.mjs.
  const env = seam(home, `const unlink = fs.unlinkSync
fs.unlinkSync = file => {
  unlink(file)
  if (typeof file === 'string' && file.endsWith('sidecar.json')) fs.writeFileSync(file.slice(0, -'sidecar.json'.length) + 'sidecar.mjs', ${JSON.stringify(EDIT)})
}`)
  const removed = run(['--remove', '--agent', 'antigravity', '--apply'], { env })
  assert.notEqual(removed.status, 0, removed.stdout)
  assert.equal(readFileSync(join(dir, 'sidecar.mjs'), 'utf8'), EDIT)
}))

test('setup fails when sidecar.mjs does not hold the text it wrote right after the write', () => withHome(({ home, run }) => {
  connectorHome(home)
  const env = seam(home, `const rename = fs.renameSync
fs.renameSync = (from, to) => {
  rename(from, to)
  if (typeof to === 'string' && to.endsWith('sidecar.mjs')) fs.writeFileSync(to, ${JSON.stringify(EDIT)})
}`)
  const install = run(['--agent', 'antigravity', '--antigravity-sidecar', '--apply'], { env })
  assert.notEqual(install.status, 0, install.stdout)
}))

// Setup stopped because a file changed under it, not for another reason.
const stoppedOnChange = result => {
  assert.notEqual(result.status, 0, result.stdout)
  assert.match(`${result.stdout}${result.stderr}`, /a file changed, or another setup was running, while setup worked/)
}
// A standalone install (no connector) goes through setup's main writer, not the sidecar-only one (#1488).
// The preload edits one file the first time setup opens that file's temporary copy, after the plan and the batch check.
const editOnOpen = (home, name) => seam(home, `const open = fs.openSync
let done = false
fs.openSync = (file, ...rest) => {
  const at = typeof file === 'string' && file.endsWith('.tmp') ? file.lastIndexOf(${JSON.stringify(`${name}.`)}) : -1
  if (!done && at >= 0) { done = true; fs.writeFileSync(file.slice(0, at) + ${JSON.stringify(name)}, ${JSON.stringify(EDIT)}) }
  return open(file, ...rest)
}`)

for (const name of ['sidecar.json', 'sidecar.mjs', 'hooks.json']) {
  test(`a standalone install keeps an edit to ${name} made after setup planned: setup fails instead of writing over it`, () => withHome(({ home, run, dir }) => {
    const hooks = join(home, '.gemini', 'config', 'hooks.json')
    const file = name === 'hooks.json' ? hooks : join(dir, name)
    const install = run(['--agent', 'antigravity', '--antigravity-sidecar', '--apply'], { env: editOnOpen(home, name) })
    stoppedOnChange(install)
    assert.equal(readFileSync(file, 'utf8'), EDIT)
  }))
}

for (const name of ['sidecar.mjs', 'hooks.json']) {
  test(`a standalone install fails when ${name} does not hold the text it wrote right after the write`, () => withHome(({ home, run }) => {
    const env = seam(home, `const rename = fs.renameSync
fs.renameSync = (from, to) => {
  rename(from, to)
  if (typeof to === 'string' && to.endsWith(${JSON.stringify(name)})) fs.writeFileSync(to, ${JSON.stringify(EDIT)})
}`)
    const install = run(['--agent', 'antigravity', '--antigravity-sidecar', '--apply'], { env })
    stoppedOnChange(install)
  }))
}

test('a standalone remove keeps sidecar.mjs when it is edited after sidecar.json went: remove fails instead of deleting it', () => withHome(({ home, run, dir }) => {
  assert.equal(run(['--agent', 'antigravity', '--antigravity-sidecar', '--apply']).status, 0)
  const env = seam(home, `const unlink = fs.unlinkSync
fs.unlinkSync = file => {
  unlink(file)
  if (typeof file === 'string' && file.endsWith('sidecar.json')) fs.writeFileSync(file.slice(0, -'sidecar.json'.length) + 'sidecar.mjs', ${JSON.stringify(EDIT)})
}`)
  const removed = run(['--remove', '--agent', 'antigravity', '--apply'], { env })
  stoppedOnChange(removed)
  assert.equal(readFileSync(join(dir, 'sidecar.mjs'), 'utf8'), EDIT)
}))

test('a standalone remove keeps hooks.json when it is edited after another file went: remove fails instead of deleting it', () => withHome(({ home, run }) => {
  assert.equal(run(['--agent', 'antigravity', '--apply']).status, 0)
  const hooks = join(home, '.gemini', 'config', 'hooks.json')
  const env = seam(home, `const unlink = fs.unlinkSync
let done = false
fs.unlinkSync = file => {
  unlink(file)
  if (!done && typeof file === 'string' && !file.endsWith('hooks.json') && fs.existsSync(${JSON.stringify(hooks)})) { done = true; fs.writeFileSync(${JSON.stringify(hooks)}, ${JSON.stringify(EDIT)}) }
}`)
  const removed = run(['--remove', '--agent', 'antigravity', '--apply'], { env })
  stoppedOnChange(removed)
  assert.equal(readFileSync(hooks, 'utf8'), EDIT)
}))

// Hermes's skills folder linked to the shared one gives one file two names in one batch. The second write finds the
// text the first wrote, which loses nothing, so setup goes through (codex_468 on #1594). Its remove finishes through
// both names: the first removal records the real path for a link too, so the second name finds its own removal (#1610).
test('a Hermes skills folder linked to the shared skills folder installs without a false changed-file stop', () => withHome(({ home, run }) => {
  mkdirSync(join(home, '.agents', 'skills'), { recursive: true })
  mkdirSync(join(home, '.hermes'), { recursive: true })
  symlinkSync(join(home, '.agents', 'skills'), join(home, '.hermes', 'skills'), 'junction')
  const install = run(['--agent', 'hermes', '--apply'])
  assert.equal(install.status, 0, `${install.stdout}${install.stderr}`)
  const skill = readFileSync(join(home, '.agents', 'skills', 'agent-board', 'SKILL.md'), 'utf8')
  assert.equal(readFileSync(join(home, '.hermes', 'skills', 'agent-board', 'SKILL.md'), 'utf8'), skill)
}))

// A Hermes SKILL.md that is a file link to the shared one: removing the shared file first leaves the link dangling, and
// remove still takes the link away instead of skipping it (Greptile on #1594). File links need a privilege on Windows.
test('a Hermes SKILL.md linked to the shared SKILL.md leaves no dangling link after remove', t => withHome(({ home, run }) => {
  assert.equal(run(['--agent', 'hermes', '--apply']).status, 0)
  const shared = join(home, '.agents', 'skills', 'agent-board', 'SKILL.md')
  const own = join(home, '.hermes', 'skills', 'agent-board', 'SKILL.md')
  rmSync(own)
  try { symlinkSync(shared, own, 'file') } catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('this account cannot make file links'); return }
    throw error
  }
  const removed = run(['--remove', '--agent', 'hermes', '--apply'])
  assert.equal(removed.status, 0, `${removed.stdout}${removed.stderr}`)
  assert.throws(() => lstatSync(own), { code: 'ENOENT' })
}))

// A file-link SKILL.md in a linked skills folder has two names in one batch: the first removal unlinks the link, and
// the second name finds it gone. The first removal records the link's real path too, so the second name finds its own
// removal and the batch finishes (#1610). File links need a privilege on Windows.
test('a remove through both names of a file-link SKILL.md in a linked skills folder finishes', t => withHome(({ home, run }) => {
  mkdirSync(join(home, '.agents', 'skills'), { recursive: true })
  mkdirSync(join(home, '.hermes'), { recursive: true })
  symlinkSync(join(home, '.agents', 'skills'), join(home, '.hermes', 'skills'), 'junction')
  const install = run(['--agent', 'hermes', '--apply'])
  assert.equal(install.status, 0, `${install.stdout}${install.stderr}`)
  const shared = join(home, '.agents', 'skills', 'agent-board', 'SKILL.md')
  const own = join(home, '.hermes', 'skills', 'agent-board', 'SKILL.md')
  const kept = join(home, 'kept-skill.md')
  writeFileSync(kept, readFileSync(shared))
  rmSync(shared)
  try { symlinkSync(kept, shared, 'file') } catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('this account cannot make file links'); return }
    throw error
  }
  const removed = run(['--remove', '--agent', 'hermes', '--apply'])
  assert.equal(removed.status, 0, `${removed.stdout}${removed.stderr}`)
  assert.throws(() => lstatSync(shared), { code: 'ENOENT' })
  assert.throws(() => lstatSync(own), { code: 'ENOENT' })
}))

test('a remove stops when another program takes a file between setup\'s last re-read and its unlink', () => withHome(({ home, run }) => {
  assert.equal(run(['--agent', 'hermes', '--apply']).status, 0)
  const first = join(home, '.agent-board', 'agent-board.mjs')
  // Another program takes the file just as setup unlinks it: the unlink finds it gone, and setup stops instead of
  // counting the file as removed by itself (#1611).
  const env = seam(home, `const unlink = fs.unlinkSync
fs.unlinkSync = file => {
  if (String(file) === ${JSON.stringify(first)}) { unlink(file); unlink(file) }
  else unlink(file)
}`)
  const removed = run(['--remove', '--agent', 'hermes', '--apply'], { env })
  stoppedOnChange(removed)
  // Setup stopped before its next removal: the install record is still there for the next run.
  assert.ok(existsSync(join(home, '.agent-board', 'install-hermes.json')))
}))

// A deletion between the validation read and the second snapshot is not setup's removal: the validated snapshot says
// the file was there, so the unlink must catch it instead of skipping it (F1). The worker file is dropped after the
// board script, so the first unlink marks the removal as started.
test('a remove stops when another program deletes a file between setup\'s validation read and its unlink', () => withHome(({ home, run }) => {
  assert.equal(run(['--agent', 'hermes', '--apply']).status, 0)
  const first = join(home, '.agent-board', 'agent-board.mjs')
  const victim = join(home, '.agent-board', 'agent-board-hook.mjs')
  const env = seam(home, `const unlink = fs.unlinkSync, read = fs.readFileSync
let started = false, done = false
fs.unlinkSync = file => { unlink(file); if (String(file) === ${JSON.stringify(first)}) started = true }
fs.readFileSync = (file, ...rest) => {
  const out = read(file, ...rest)
  if (!done && started && String(file) === ${JSON.stringify(victim)}) { done = true; unlink(${JSON.stringify(victim)}) }
  return out
}`)
  const removed = run(['--remove', '--agent', 'hermes', '--apply'], { env })
  stoppedOnChange(removed)
  // Setup stopped before its next removal: the install record is still there for the next run.
  assert.ok(existsSync(join(home, '.agent-board', 'install-hermes.json')))
}))

// Hermes's skills folder linked to the shared one, and the shared SKILL.md a file link: setup plans both names as that
// link, and its first write replaces the link with a regular file. The second name then finds this batch's own bytes in
// a regular file, which loses nothing, so a language change updates both (Greptile on #1594). File links need a
// privilege on Windows.
test('a Hermes skills folder linked to the shared one whose SKILL.md is a file link updates both names on a language change', t => withHome(({ home, run }) => {
  mkdirSync(join(home, '.agents', 'skills'), { recursive: true })
  mkdirSync(join(home, '.hermes'), { recursive: true })
  symlinkSync(join(home, '.agents', 'skills'), join(home, '.hermes', 'skills'), 'junction')
  const install = run(['--agent', 'hermes', '--apply'])
  assert.equal(install.status, 0, `${install.stdout}${install.stderr}`)
  const shared = join(home, '.agents', 'skills', 'agent-board', 'SKILL.md')
  const own = join(home, '.hermes', 'skills', 'agent-board', 'SKILL.md')
  const english = readFileSync(shared)
  const kept = join(home, 'kept-skill.md')
  writeFileSync(kept, english)
  rmSync(shared)
  try { symlinkSync(kept, shared, 'file') } catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('this account cannot make file links'); return }
    throw error
  }
  const update = run(['--agent', 'hermes', '--apply'], { lang: 'zh-TW' })
  assert.equal(update.status, 0, `${update.stdout}${update.stderr}`)
  const now = readFileSync(shared)
  assert.notDeepEqual(now, english)
  assert.deepEqual(readFileSync(own), now)
}))

// U+FFFD written as UTF-8 (EF BF BD) and a lone FF byte decode to the same text, so only the bytes tell them apart.
// The batch check and the re-read before each write compare a path's kind, link and bytes with what setup saw when it
// planned (#1488).
const FFFD = Buffer.from([0xef, 0xbf, 0xbd])
const withFF = bytes => { const at = bytes.indexOf(FFFD); return Buffer.concat([bytes.subarray(0, at), Buffer.from([0xff]), bytes.subarray(at + 3)]) }
// The preload swaps EF BF BD for FF in one file the first time setup opens that file's temporary copy.
const byteEditOnOpen = (home, name) => seam(home, `const open = fs.openSync
let done = false
fs.openSync = (file, ...rest) => {
  const at = typeof file === 'string' && file.endsWith('.tmp') ? file.lastIndexOf(${JSON.stringify(`${name}.`)}) : -1
  if (!done && at >= 0) {
    done = true
    const real = file.slice(0, at) + ${JSON.stringify(name)}
    const bytes = fs.readFileSync(real), i = bytes.indexOf(Buffer.from([0xef, 0xbf, 0xbd]))
    fs.writeFileSync(real, Buffer.concat([bytes.subarray(0, i), Buffer.from([0xff]), bytes.subarray(i + 3)]))
  }
  return open(file, ...rest)
}`)

test('a standalone install keeps a one-byte edit to hooks.json that decodes the same: setup fails instead of writing over it', () => withHome(({ home, run }) => {
  const hooks = join(home, '.gemini', 'config', 'hooks.json')
  mkdirSync(join(home, '.gemini', 'config'), { recursive: true })
  // The person's own entry, which setup keeps beside its own, holds U+FFFD.
  const own = Buffer.concat([Buffer.from('{\n  "my-hooks": { "note": "a'), FFFD, Buffer.from('b" }\n}\n')])
  writeFileSync(hooks, own)
  const install = run(['--agent', 'antigravity', '--apply'], { env: byteEditOnOpen(home, 'hooks.json') })
  stoppedOnChange(install)
  assert.deepEqual(readFileSync(hooks), withFF(own))
}))

test('the sidecar-only writer keeps a one-byte edit to sidecar.mjs that decodes the same: setup fails instead of writing over it', () => withHome(({ home, run, dir }) => {
  const { root } = connectorHome(home)
  assert.equal(run(['--agent', 'antigravity', '--antigravity-sidecar', '--apply']).status, 0)
  // An older sidecar.mjs holding U+FFFD, under the hash the sidecar's record keeps, so this setup plans to update it.
  const file = join(dir, 'sidecar.mjs')
  const old = Buffer.concat([Buffer.from('// an older sidecar '), FFFD, Buffer.from('\n')])
  writeFileSync(file, old)
  const recordFile = join(root, 'install-antigravity-sidecar.json')
  const record = JSON.parse(readFileSync(recordFile, 'utf8'))
  record.files[Object.keys(record.files).find(key => key.endsWith('sidecar.mjs'))] = createHash('sha256').update(old).digest('hex')
  writeFileSync(recordFile, `${JSON.stringify(record, null, 2)}\n`)
  const install = run(['--agent', 'antigravity', '--antigravity-sidecar', '--apply'], { env: byteEditOnOpen(home, 'sidecar.mjs') })
  stoppedOnChange(install)
  assert.deepEqual(readFileSync(file), withFF(old))
}))

// The sidecar-only removal checks the file's bytes just before it unlinks (#1607). The preload swaps EF BF BD for FF in
// sidecar.mjs when setup unlinks sidecar.json, which comes first, after the batch check and before sidecar.mjs's turn.
const byteEditOnUnlink = home => seam(home, `const unlink = fs.unlinkSync
let done = false
fs.unlinkSync = (file, ...rest) => {
  if (!done && typeof file === 'string' && file.endsWith('sidecar.json')) {
    done = true
    const other = file.slice(0, -'sidecar.json'.length) + 'sidecar.mjs'
    const bytes = fs.readFileSync(other), i = bytes.indexOf(Buffer.from([0xef, 0xbf, 0xbd]))
    fs.writeFileSync(other, Buffer.concat([bytes.subarray(0, i), Buffer.from([0xff]), bytes.subarray(i + 3)]))
  }
  return unlink(file, ...rest)
}`)

test('the sidecar-only removal keeps a one-byte edit to sidecar.mjs that decodes the same: setup fails instead of removing it (#1607)', () => withHome(({ home, run, dir }) => {
  const { root } = connectorHome(home)
  assert.equal(run(['--agent', 'antigravity', '--antigravity-sidecar', '--apply']).status, 0)
  // An older sidecar.mjs holding U+FFFD, under the hash the sidecar's record keeps, so this removal plans to take it out.
  const file = join(dir, 'sidecar.mjs')
  const old = Buffer.concat([Buffer.from('// an older sidecar '), FFFD, Buffer.from('\n')])
  writeFileSync(file, old)
  const recordFile = join(root, 'install-antigravity-sidecar.json')
  const record = JSON.parse(readFileSync(recordFile, 'utf8'))
  record.files[Object.keys(record.files).find(key => key.endsWith('sidecar.mjs'))] = createHash('sha256').update(old).digest('hex')
  writeFileSync(recordFile, `${JSON.stringify(record, null, 2)}\n`)
  const removed = run(['--remove', '--agent', 'antigravity', '--apply'], { env: byteEditOnUnlink(home) })
  stoppedOnChange(removed)
  assert.deepEqual(readFileSync(file), withFF(old), 'sidecar.mjs stays with the byte the person put there')
}))

test('the sidecar-only removal keeps a sidecar.mjs that became a link to the same bytes: setup fails instead of removing the link (#1607)', t => withHome(({ home, run, dir }) => {
  const probe = join(home, 'probe.txt')
  writeFileSync(probe, '')
  try { symlinkSync(probe, join(home, 'probe-link.txt'), 'file') } catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('this account cannot make file links'); return }
    throw error
  }
  connectorHome(home)
  assert.equal(run(['--agent', 'antigravity', '--antigravity-sidecar', '--apply']).status, 0)
  const file = join(dir, 'sidecar.mjs'), copy = join(home, 'sidecar-copy.mjs')
  const bytes = readFileSync(file)
  // When setup unlinks sidecar.json, which comes first, after the batch check: sidecar.mjs becomes a link to a copy of
  // its own bytes. Main compared the text through the link, so it removed the link.
  const env = seam(home, `const unlink = fs.unlinkSync
let done = false
fs.unlinkSync = (file, ...rest) => {
  if (!done && typeof file === 'string' && file.endsWith('sidecar.json')) {
    done = true
    const other = file.slice(0, -'sidecar.json'.length) + 'sidecar.mjs'
    fs.writeFileSync(${JSON.stringify(copy)}, fs.readFileSync(other))
    unlink(other)
    fs.symlinkSync(${JSON.stringify(copy)}, other, 'file')
  }
  return unlink(file, ...rest)
}`)
  const removed = run(['--remove', '--agent', 'antigravity', '--apply'], { env })
  stoppedOnChange(removed)
  assert.equal(lstatSync(file).isSymbolicLink(), true, 'sidecar.mjs is still the link')
  assert.equal(readlinkSync(file), copy, 'the link still points at the copy')
  assert.deepEqual(readFileSync(copy), bytes, 'the copy holds the same bytes')
}))

test('a sidecar record holding a byte that is not valid UTF-8 stops setup and removal, which name install-antigravity-sidecar.json (#1607)', () => withHome(({ home, run }) => {
  const { root } = connectorHome(home)
  assert.equal(run(['--agent', 'antigravity', '--antigravity-sidecar', '--apply']).status, 0)
  const recordFile = join(root, 'install-antigravity-sidecar.json')
  const kept = Buffer.concat([Buffer.from('{\n  "note": "caf'), Buffer.of(0xff), Buffer.from(readFileSync(recordFile, 'utf8').replace(/^\{\n/, '",\n'))])
  writeFileSync(recordFile, kept)
  // Each command is checked before the next one runs.
  for (const [when, args] of [['--apply', ['--agent', 'antigravity', '--antigravity-sidecar', '--apply']], ['removal', ['--remove', '--agent', 'antigravity', '--apply']]]) {
    const result = run(args)
    assert.notEqual(result.status, 0, `${when}: ${result.stdout}`)
    assert.match(result.stderr, /install-antigravity-sidecar\.json/, `${when}: names the record: ${result.stderr}`)
    assert.deepEqual(readFileSync(recordFile), kept, `${when}: the record stays byte for byte`)
  }
}))

test('the sidecar-only removal keeps a sidecar.json holding a byte that is not valid UTF-8 where its record has a private-use character (#1607)', () => withHome(({ home, run, dir }) => {
  const { root } = connectorHome(home)
  assert.equal(run(['--agent', 'antigravity', '--antigravity-sidecar', '--apply']).status, 0)
  // The record names a sidecar.json holding U+10FEFF; the person's file holds FF there instead.
  const file = join(dir, 'sidecar.json')
  const text = readFileSync(file, 'utf8')
  const at = text.indexOf('"') + 1
  const edited = Buffer.concat([Buffer.from(text.slice(0, at)), Buffer.from([0xff]), Buffer.from(text.slice(at))])
  const named = Buffer.concat([Buffer.from(text.slice(0, at)), Buffer.from('\u{10FEFF}'), Buffer.from(text.slice(at))])
  writeFileSync(file, edited)
  const recordFile = join(root, 'install-antigravity-sidecar.json')
  const record = JSON.parse(readFileSync(recordFile, 'utf8'))
  record.files[Object.keys(record.files).find(key => key.endsWith('sidecar.json'))] = createHash('sha256').update(named).digest('hex')
  writeFileSync(recordFile, `${JSON.stringify(record, null, 2)}\n`)
  run(['--remove', '--agent', 'antigravity', '--apply'])
  assert.deepEqual(readFileSync(file), edited, 'sidecar.json stays with the byte the person put there')
}))

// A link to a path that is not there: on Windows a junction to a missing folder, which needs no privilege.
const LINK_TYPE = process.platform === 'win32' ? 'junction' : 'file'

test('a standalone remove keeps a dangling link that replaced sidecar.mjs: remove fails instead of deleting it', t => withHome(({ home, run, dir }) => {
  const probe = join(home, 'probe-link')
  try { symlinkSync(join(home, 'nowhere'), probe, LINK_TYPE) } catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('this account cannot make links'); return }
    throw error
  }
  rmSync(probe, { force: true })
  assert.equal(run(['--agent', 'antigravity', '--antigravity-sidecar', '--apply']).status, 0)
  const file = join(dir, 'sidecar.mjs'), missing = join(home, 'missing-folder')
  // Right after remove took out sidecar.json, another process puts a link to nowhere where sidecar.mjs was.
  const env = seam(home, `const unlink = fs.unlinkSync
fs.unlinkSync = file => {
  unlink(file)
  if (typeof file === 'string' && file.split(/[\\\\/]/).pop() === 'sidecar.json') {
    const mjs = file.slice(0, -'sidecar.json'.length) + 'sidecar.mjs'
    unlink(mjs)
    fs.symlinkSync(${JSON.stringify(missing)}, mjs, ${JSON.stringify(LINK_TYPE)})
  }
}`)
  const removed = run(['--remove', '--agent', 'antigravity', '--apply'], { env })
  stoppedOnChange(removed)
  assert.ok(lstatSync(file).isSymbolicLink(), 'the link is still there')
  assert.ok(readlinkSync(file).endsWith('missing-folder'), readlinkSync(file))
}))

test('a standalone install stops when hooks.json became a link to a file holding the planned text', t => withHome(({ home, run }) => {
  const probe = join(home, 'probe.txt')
  writeFileSync(probe, '')
  try { symlinkSync(probe, join(home, 'probe-link.txt'), 'file') } catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('this account cannot make file links'); return }
    throw error
  }
  const hooks = join(home, '.gemini', 'config', 'hooks.json'), planned = join(home, 'planned.json')
  // Once setup wrote hooks.json's temporary copy, another process puts a link where hooks.json goes, to a file holding
  // exactly that text: writing over it would turn the link into a plain file.
  const env = seam(home, `const open = fs.openSync, write = fs.writeFileSync
let fd = -1, done = false
fs.openSync = (file, ...rest) => {
  const got = open(file, ...rest)
  if (!done && typeof file === 'string' && file.endsWith('.tmp') && file.includes('hooks.json.')) fd = got
  return got
}
fs.writeFileSync = (target, data, ...rest) => {
  write(target, data, ...rest)
  if (!done && target === fd) {
    done = true
    write(${JSON.stringify(planned)}, data)
    if (fs.existsSync(${JSON.stringify(hooks)})) fs.unlinkSync(${JSON.stringify(hooks)})
    fs.symlinkSync(${JSON.stringify(planned)}, ${JSON.stringify(hooks)}, 'file')
  }
}`)
  const install = run(['--agent', 'antigravity', '--apply'], { env })
  stoppedOnChange(install)
  assert.ok(lstatSync(hooks).isSymbolicLink(), 'the link is still there')
  assert.equal(readlinkSync(hooks), planned)
}))

// A removal may find a path already gone, or the same link with its target gone, only where the path's planned real
// path is a file this batch itself removed (codex_476 on #1594). The preload plays another program that removes one
// file right after remove takes out the board's own agent-board.mjs, its first removal. It waits for that exact path:
// Node 22's recursive rmSync calls fs.unlinkSync too, and the setup helper clears its temporary folder that way after
// the plan, before the apply has planned.
const removeOnFirstUnlink = (home, victim) => seam(home, `const unlink = fs.unlinkSync
const first = ${JSON.stringify(join(home, '.agent-board', 'agent-board.mjs'))}
let done = false
fs.unlinkSync = file => { unlink(file); if (!done && String(file) === first) { done = true; unlink(${JSON.stringify(victim)}) } }`)

test('a remove keeps a Hermes SKILL.md file link whose target another program deleted after setup planned: remove fails instead of deleting it', t => withHome(({ home, run }) => {
  assert.equal(run(['--agent', 'hermes', '--apply']).status, 0)
  const own = join(home, '.hermes', 'skills', 'agent-board', 'SKILL.md'), copy = join(home, 'copy-skill.md')
  writeFileSync(copy, readFileSync(own))
  rmSync(own)
  try { symlinkSync(copy, own, 'file') } catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('this account cannot make file links'); return }
    throw error
  }
  const removed = run(['--remove', '--agent', 'hermes', '--apply'], { env: removeOnFirstUnlink(home, copy) })
  stoppedOnChange(removed)
  assert.ok(lstatSync(own).isSymbolicLink(), 'the link is still there')
  assert.equal(readlinkSync(own), copy)
}))

// Two separate links to one target: removing the shared link must not record the target as gone, or a later outside
// deletion of the target would let setup remove the Hermes link too (F2). The shared link goes first, so the target
// is deleted right after its unlink; the Hermes link must then stop the batch instead of going.
test('a remove keeps a Hermes SKILL.md file link whose target another program deleted after a separate shared link to it went', t => withHome(({ home, run }) => {
  assert.equal(run(['--agent', 'hermes', '--apply']).status, 0)
  const shared = join(home, '.agents', 'skills', 'agent-board', 'SKILL.md')
  const own = join(home, '.hermes', 'skills', 'agent-board', 'SKILL.md')
  const copy = join(home, 'copy-skill.md')
  writeFileSync(copy, readFileSync(shared))
  rmSync(shared)
  rmSync(own)
  try {
    symlinkSync(copy, shared, 'file')
    symlinkSync(copy, own, 'file')
  } catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('this account cannot make file links'); return }
    throw error
  }
  const env = seam(home, `const unlink = fs.unlinkSync
fs.unlinkSync = file => {
  unlink(file)
  if (String(file) === ${JSON.stringify(shared)}) unlink(${JSON.stringify(copy)})
}`)
  const removed = run(['--remove', '--agent', 'hermes', '--apply'], { env })
  stoppedOnChange(removed)
  assert.ok(lstatSync(own).isSymbolicLink(), 'the Hermes link is still there')
  assert.equal(readlinkSync(own), copy)
  assert.ok(existsSync(join(home, '.agent-board', 'install-hermes.json')))
}))

test('a remove stops when another program deleted a planned Hermes SKILL.md after setup planned', () => withHome(({ home, run }) => {
  assert.equal(run(['--agent', 'hermes', '--apply']).status, 0)
  const own = join(home, '.hermes', 'skills', 'agent-board', 'SKILL.md')
  const removed = run(['--remove', '--agent', 'hermes', '--apply'], { env: removeOnFirstUnlink(home, own) })
  stoppedOnChange(removed)
  // Setup stopped before its next removal: the install record is still there for the next run.
  assert.ok(existsSync(join(home, '.agent-board', 'install-hermes.json')))
}))

// A chain of links H -> S -> C: the shared link goes first and leaves the Hermes link dangling, and remove still
// takes the Hermes link away, because the break is explained by setup's own removal of the shared link. The saved
// copy stays, and the install record goes with the finished removal. File links need a privilege on Windows.
test('a remove through a chain of SKILL.md links finishes: the Hermes link to the shared link to a saved copy goes with it', t => withHome(({ home, run }) => {
  assert.equal(run(['--agent', 'hermes', '--apply']).status, 0)
  const shared = join(home, '.agents', 'skills', 'agent-board', 'SKILL.md')
  const own = join(home, '.hermes', 'skills', 'agent-board', 'SKILL.md')
  const copy = join(home, 'saved-skill.md')
  const skill = readFileSync(shared)
  writeFileSync(copy, skill)
  rmSync(shared)
  rmSync(own)
  try {
    symlinkSync(copy, shared, 'file')
    symlinkSync(shared, own, 'file')
  } catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('this account cannot make file links'); return }
    throw error
  }
  const removed = run(['--remove', '--agent', 'hermes', '--apply'])
  assert.equal(removed.status, 0, `${removed.stdout}${removed.stderr}`)
  assert.throws(() => lstatSync(shared), { code: 'ENOENT' })
  assert.throws(() => lstatSync(own), { code: 'ENOENT' })
  assert.deepEqual(readFileSync(copy), skill)
  assert.ok(!existsSync(join(home, '.agent-board', 'install-hermes.json')), 'the install record is gone')
}))

// A link text with `hop/..` in it names the file the OS reaches through `hop`, not the file a lexical
// collapse names: the shared skill is a regular file, `hop` links to a folder holding the copy, and the
// Hermes link reads that copy through `hop/..`. Removing the shared skill must not let setup accept the
// dangling Hermes link when another program deleted the copy (Greptile 4627685622). The link text is
// built by string concatenation, not join, so `hop/..` survives into the link itself.
// POSIX-only: Win32 resolves `hop/..` lexically before following the junction — CreateFileW normalizes
// `..` in the path string first, without taking reparse points into account — so on Windows the link
// reads the shared skill, not the copy, and the layout this test needs does not exist there. The
// implementation names the same entry the OS reads on each platform (realpathSync.native), so there is
// no divergence to test on Windows; the P1 is a POSIX case.
test('a remove keeps a Hermes SKILL.md link whose text reaches its copy through a hop link when another program deleted the copy', t => withHome(({ home, run }) => {
  if (process.platform === 'win32') { t.skip('Win32 collapses hop/.. lexically before following the junction, so the link reads the shared skill, not the copy'); return }
  assert.equal(run(['--agent', 'hermes', '--apply']).status, 0)
  const sharedDir = join(home, '.agents', 'skills', 'agent-board')
  const shared = join(sharedDir, 'SKILL.md')
  const own = join(home, '.hermes', 'skills', 'agent-board', 'SKILL.md')
  const copies = join(home, 'copies')
  const subdir = join(copies, 'subdir')
  const copy = join(copies, 'SKILL.md')
  const skill = readFileSync(shared)
  mkdirSync(subdir, { recursive: true })
  writeFileSync(copy, skill)
  rmSync(own)
  const linkText = `${join(sharedDir, 'hop')}${sep}..${sep}SKILL.md`
  try {
    symlinkSync(subdir, join(sharedDir, 'hop'), LINK_TYPE)
    symlinkSync(linkText, own, 'file')
  } catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('this account cannot make links'); return }
    throw error
  }
  const env = seam(home, `const unlink = fs.unlinkSync
fs.unlinkSync = file => {
  unlink(file)
  if (String(file) === ${JSON.stringify(shared)}) unlink(${JSON.stringify(copy)})
}`)
  const removed = run(['--remove', '--agent', 'hermes', '--apply'], { env })
  stoppedOnChange(removed)
  assert.ok(lstatSync(own).isSymbolicLink(), 'the Hermes link is still there')
  assert.equal(readlinkSync(own), linkText)
  assert.ok(existsSync(join(home, '.agent-board', 'install-hermes.json')))
}))

// The install record is removed only when it read as one when setup planned, as on main: a dangling link there is not
// in the plan, and stays (codex_476 on #1594). A junction on Windows, which needs no privilege.
test('a Hermes remove keeps a dangling link where the install record goes', t => withHome(({ home, run }) => {
  mkdirSync(join(home, '.agent-board'), { recursive: true })
  const record = join(home, '.agent-board', 'install-hermes.json')
  try { symlinkSync(join(home, 'missing-folder'), record, LINK_TYPE) } catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('this account cannot make links'); return }
    throw error
  }
  // setup-agent applies only a plan with changes, so the helper runs the remove itself, as the board's --codex-remove does.
  const helper = fileURLToPath(new URL('../scripts/setup-codex.mjs', import.meta.url))
  const removed = spawnSync(process.execPath, [helper, '--home', home, '--codex-remove', '--agent', 'hermes', '--json', '--apply'], { cwd: home, env: makeEnv(home), encoding: 'utf8', windowsHide: true, timeout: 60000 })
  assert.equal(removed.status, 0, `${removed.stdout}${removed.stderr}`)
  assert.ok(lstatSync(record).isSymbolicLink(), 'the link is still there')
  assert.ok(readlinkSync(record).endsWith('missing-folder'), readlinkSync(record))
}))

// #2146: an update keeps an installed sidecar current, where setup installed Antigravity and where the connector manages it
// (only the sidecar's own record), without asking: the sidecar's files are the release's own. sidecar.json, which holds the
// person's switch, keeps its bytes when the release's text for it did not change.
const ageSidecar = (dir, recordFile) => {
  const file = join(dir, 'sidecar.mjs'), older = `${readFileSync(file, 'utf8')}\n// an earlier release\n`
  writeFileSync(file, older)
  const record = JSON.parse(readFileSync(recordFile, 'utf8'))
  assert.equal(record.files[file], createHash('sha256').update(readFileSync(file).subarray(0, -'\n// an earlier release\n'.length)).digest('hex'), 'the record holds the hash of the bytes setup wrote')
  record.files[file] = createHash('sha256').update(older).digest('hex')
  writeFileSync(recordFile, `${JSON.stringify(record, null, 2)}\n`)
}
test('an update refreshes an installed Antigravity sidecar', () => {
  withHome(({ home, run, dir }) => {
    assert.equal(run(['--agent', 'antigravity', '--antigravity-sidecar', '--apply']).status, 0)
    ageSidecar(dir, join(home, '.agent-board', 'install-antigravity.json'))
    const config = readFileSync(join(dir, 'sidecar.json'))
    const updated = run(['--update'], { input: '', env: TTY })
    assert.equal(updated.status, 0, `${updated.stderr}\n${updated.stdout}`)
    assert.equal(updated.stdout.includes('[y/N]'), false, updated.stdout)
    assert.equal(readFileSync(join(dir, 'sidecar.mjs'), 'utf8'), antigravitySidecarSource())
    assert.ok(readFileSync(join(dir, 'sidecar.json')).equals(config), 'sidecar.json keeps its bytes')
  })
  withHome(({ home, run, dir }) => {
    const { root } = connectorHome(home)
    assert.equal(run(['--agent', 'antigravity'], { input: 'y\n', env: TTY }).status, 0)
    const recordFile = join(root, 'install-antigravity-sidecar.json')
    ageSidecar(dir, recordFile)
    const updated = run(['--update'], { input: '', env: TTY })
    assert.equal(updated.status, 0, `${updated.stderr}\n${updated.stdout}`)
    assert.equal(updated.stdout.includes('[y/N]'), false, updated.stdout)
    assert.equal(readFileSync(join(dir, 'sidecar.mjs'), 'utf8'), antigravitySidecarSource(), updated.stdout)
    const record = JSON.parse(readFileSync(recordFile, 'utf8'))
    assert.equal(record.files[join(dir, 'sidecar.mjs')], createHash('sha256').update(antigravitySidecarSource()).digest('hex'), 'the record names the new bytes')
    assert.ok(!existsSync(join(root, 'install-antigravity.json')) && !existsSync(join(home, '.gemini', 'config', 'hooks.json')), 'the connector keeps its Antigravity')
  })
})

// #2146: with the connector off (`/progress connect remove`), the sidecar's record alone would plan a whole Antigravity
// install: the update writes no hooks and no install record for it, and leaves its sidecar as it is.
test('an update leaves an Antigravity alone whose connector is off and that has only the sidecar\'s record', () => withHome(({ home, run, dir }) => {
  const { root } = connectorHome(home)
  assert.equal(run(['--agent', 'antigravity'], { input: 'y\n', env: TTY }).status, 0)
  ageSidecar(dir, join(root, 'install-antigravity-sidecar.json'))
  const older = readFileSync(join(dir, 'sidecar.mjs'))
  const connect = join(root, 'legacy-connect.json')
  writeFileSync(connect, JSON.stringify({ ...JSON.parse(readFileSync(connect, 'utf8')), disabled: true, setup: { agents: [], problems: [], node: process.version } }))
  const updated = run(['--update'], { input: '', env: TTY })
  assert.equal(updated.status, 0, updated.stderr)
  assert.match(updated.stdout, /nothing to update/, updated.stdout)
  assert.ok(!existsSync(join(root, 'install-antigravity.json')), `no install record\n${updated.stdout}`)
  assert.ok(!existsSync(join(home, '.gemini', 'config', 'hooks.json')), 'no hooks written')
  assert.ok(readFileSync(join(dir, 'sidecar.mjs')).equals(older), 'the sidecar is left as it is')
}))
