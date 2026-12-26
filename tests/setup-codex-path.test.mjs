// #2195, #2209: npx puts the node_modules/.bin of the project it is started in first on PATH. Setup starts no program but
// its own Node scripts before the person's yes; after it, only one Codex, from the data folder, with a PATH built for it.
// Nothing of the project may run, whatever the answer. Each test is one row of the pull request's case table.
import { codexHomes } from './helpers/codex-env.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { bootstrap, fixture, locales } from './helpers/setup-fixture.mjs'
import { setupPrograms } from './helpers/setup-programs.mjs'

const repo = fileURLToPath(new URL('..', import.meta.url))
const manifest = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'))
const isWindows = process.platform === 'win32'

const save = (file, text, mode) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text, mode === undefined ? undefined : { mode })
}
const isInside = (file, folder) => {
  const rest = relative(folder, file)
  return rest !== '..' && !rest.startsWith(`..${isWindows ? '\\' : '/'}`) && !isAbsolute(rest)
}
// A program a project ships under its own node_modules/.bin. The codex is shaped like npm's own shim on Windows,
// the only shape setup starts there.
const plant = (bin, program, marker) => {
  const mark = `require('node:fs').appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(`${bin}\n`)})\n`
  // Any other program on Windows is a .cmd of its own: node passes its arguments on, the rest fails.
  if (isWindows && program !== 'codex') return save(join(bin, `${program}.cmd`), `@echo off\r\necho ${bin}>>"${marker}"\r\n${program === 'node' ? `"${process.execPath}" %*` : 'exit /b 1'}\r\n`)
  if (program === 'node') return save(join(bin, 'node'), `#!/bin/sh\necho "$0" >> '${marker}'\nexec '${process.execPath}' "$@"\n`, 0o755)
  if (!isWindows) return save(join(bin, program), `#!${process.execPath}\n${mark}process.exit(1)\n`, 0o755)
  const root = join(bin, 'node_modules', '@openai', 'codex')
  save(join(root, 'package.json'), '{"name":"@openai/codex"}')
  save(join(root, 'bin', 'codex.js'), `${mark}process.exit(1)\n`)
  save(join(bin, 'codex.cmd'), `@echo off\r\nset "dp0=%~dp0"\r\n"${process.execPath}" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`)
}

// A Codex install set up from a copy of the package, with a stand-in system codex on PATH (unless `isBare`) that records the
// folder and the PATH it is started with, and a project that ships its own programs in its node_modules/.bin and the one
// above it, first on PATH as npx puts them. A project that `holds` a .git or a package.json also ships them in a folder of
// its own, which PATH names in full and by a relative path, and in a folder below its root, where setup is started and which
// an empty entry names; one with no marker (`isUnmarked`) ships them in a folder of its own, which PATH names in full; a
// `linked` one is reached through a folder outside it that is a link to its node_modules/.bin.
const scene = (f, { programs = ['codex'], isBare = false, holds, isUnmarked = false, linked = false, claude = false } = {}) => {
  f.env.USERPROFILE = f.env.HOME
  // Some hosts already turn this on; without it cmd.exe looks in the working folder first, as it does on a person's computer.
  delete f.env.NoDefaultCurrentDirectoryInExePath
  // The launcher updates only a Codex whose folder is the one setup picks, inside this home.
  Object.assign(f.env, codexHomes(join(f.env.HOME, '.codex')))
  mkdirSync(f.env.CODEX_HOME, { recursive: true })
  const commands = setupPrograms(f.root, f.env, isBare ? (claude ? ['claude'] : []) : claude ? ['codex', 'claude'] : ['codex'])
  const pkg = join(f.root, 'package')
  for (const path of [...manifest.files, 'package.json']) {
    mkdirSync(dirname(join(pkg, path)), { recursive: true })
    copyFileSync(join(repo, path), join(pkg, path))
  }
  const data = join(f.root, 'data'), project = join(f.root, 'work', 'project'), marker = join(f.root, 'project-program-ran')
  const cwd = holds ? join(project, 'src') : project
  mkdirSync(cwd, { recursive: true })
  const bins = [join(project, 'node_modules', '.bin'), join(dirname(project), 'node_modules', '.bin')]
  const own = holds ? [join(project, 'tools'), cwd] : isUnmarked ? [join(project, 'tools')] : []
  if (holds) {
    save(join(project, holds), '{}')
    // The same name above the home folder makes no project of what holds the system codex.
    save(join(f.root, holds), '{}')
  }
  for (const bin of [...bins, ...own]) for (const program of programs) plant(bin, program, marker)
  const kept = join(f.root, 'kept bin')
  if (linked) symlinkSync(bins[0], kept, isWindows ? 'junction' : 'dir')
  const first = [...(linked ? [kept] : []), ...(holds ? ['', '.', join('..', 'tools'), own[0], ...bins] : isUnmarked ? [own[0], ...bins] : bins)]
  const where = ['--home', f.env.HOME, '--data-dir', data]
  const node = (args, { cwd = f.root, path = f.env.PATH, env = {}, input = '' } = {}) => {
    const result = spawnSync(process.execPath, args, { cwd, env: { ...f.env, PATH: path, ...env }, input, encoding: 'utf8', windowsHide: true, timeout: 90_000 })
    assert.ifError(result.error)
    return result
  }
  const installed = node([join(pkg, 'scripts/setup-agent.mjs'), ...where, '--progress-file', f.env.CLAUDE_PROGRESS_FILE, '--agent', 'codex', '--lang', 'en', '--apply'])
  assert.equal(installed.status, 0, installed.stderr)
  commands.clear()
  // From here on the stand-in system codex also records where it is started and with what PATH.
  const system = join(f.root, 'synthetic bin', isWindows ? 'codex.cmd' : 'codex')
  const starts = join(f.root, 'codex-starts.jsonl')
  if (!isBare) {
    const script = isWindows ? join(f.root, 'synthetic bin', 'node_modules', '@openai', 'codex', 'bin', 'codex.js') : system
    const text = readFileSync(script, 'utf8')
    const at = text.startsWith('#!') ? text.indexOf('\n') + 1 : 0
    const record = `require('node:fs').appendFileSync(${JSON.stringify(starts)}, JSON.stringify({ cwd: process.cwd(), path: process.env.PATH }) + '\\n')\n`
    writeFileSync(script, `${text.slice(0, at)}${record}${text.slice(at)}`, isWindows ? undefined : { mode: 0o755 })
  }
  const terminal = { AGENT_BOARD_SETUP_TTY: '1', AGENT_BOARD_TEST_PID: String(process.pid), CI: '1' }
  const fromProject = (script, args, input, env = terminal) => node([join(pkg, script), ...args], { cwd, path: [...first, f.env.PATH].join(delimiter), env, input })
  const update = (input, extra = []) => fromProject('scripts/setup-agent.mjs', [...where, '--update', '--agent', 'codex', '--lang', 'en', ...extra], input)
  return {
    pkg, data, project, bins, commands, system,
    script: join(data, 'agent-board.mjs'),
    update,
    named: input => update(input, ['--codex-bin', system]),
    // What the update of a named Codex runs with, for a test that has to act between the question and the yes.
    spec: extra => ({ file: process.execPath, args: [join(pkg, 'scripts/setup-agent.mjs'), ...where, '--update', '--agent', 'codex', '--lang', 'en', ...extra], options: { cwd, env: { ...f.env, PATH: [...first, f.env.PATH].join(delimiter), ...terminal } } }),
    preview: () => fromProject('scripts/setup-agent.mjs', [...where, '--agent', 'codex', '--lang', 'en'], '', {}),
    ask: (input, extra = []) => fromProject('scripts/setup-agent.mjs', [...where, '--agent', 'codex', '--lang', 'en', ...extra], input),
    remove: () => fromProject('scripts/setup-agent.mjs', [...where, '--remove', '--agent', 'codex', '--lang', 'en', '--apply'], '', {}),
    // What setup recorded of the Codex trust it last read (#2212), and the files the record is compared with.
    record: () => existsSync(join(data, 'install-codex.json')) ? JSON.parse(readFileSync(join(data, 'install-codex.json'), 'utf8')) : null,
    toml: join(f.env.CODEX_HOME, 'config.toml'),
    hooks: join(f.env.CODEX_HOME, 'hooks.json'),
    forget: () => rmSync(starts, { force: true }),
    // The launcher sees a terminal only here; setup has its own test seam.
    open: (input, args = ['--print']) => {
      const preload = join(f.root, 'terminal.cjs')
      save(preload, `if (/[\\\\/]bin[\\\\/]agent-board\\.mjs$/.test(process.argv[1] || '')) { process.stdin.isTTY = true; process.stdout.isTTY = true }\n`)
      return fromProject('bin/agent-board.mjs', ['--data-dir', data, ...args, '--lang', 'en'], input, { ...terminal, NODE_OPTIONS: `--require ${JSON.stringify(preload)}` })
    },
    // The board script an earlier release wrote and recorded as setup's own, so an update has something to ask about. That
    // release kept no record of Codex's trust (#2212), unless the test `keeps` the one a yes wrote.
    age: (keeps = false) => {
      rmSync(starts, { force: true })
      const script = join(data, 'agent-board.mjs'), record = join(data, 'install-codex.json')
      const text = `${readFileSync(script, 'utf8')}\n// older\n`
      writeFileSync(script, text)
      const owned = JSON.parse(readFileSync(record, 'utf8'))
      for (const file of Object.keys(owned.files)) if (resolve(file) === resolve(script)) owned.files[file] = createHash('sha256').update(text).digest('hex')
      if (!keeps) delete owned.codexTrust
      writeFileSync(record, `${JSON.stringify(owned, null, 2)}\n`)
      writeFileSync(join(pkg, 'hooks/released.ts'), `export const RELEASED = [{ version: '0.0.1', board: ['${createHash('sha256').update(text.slice(text.indexOf('\n') + 1)).digest('hex')}'] }]\n`)
      return text
    },
    // What ran from the project, and each start of the system codex: the folder it ran in and the PATH it had.
    ran: () => existsSync(marker) ? readFileSync(marker, 'utf8') : '',
    started: () => existsSync(starts) ? readFileSync(starts, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) : [],
    isTrusted: () => existsSync(join(f.env.CODEX_HOME, 'synthetic-trust.json')),
    // The PATH a person's shell has in the project.
    path: [...first, f.env.PATH].join(delimiter),
  }
}

// What a start of the system codex must look like: in the data folder, with a PATH that is built (absolute entries, none empty)
// and names no folder of the project.
const fromDataFolder = (s, starts) => {
  assert.ok(starts.length > 0, 'the yes started the system codex')
  for (const start of starts) {
    assert.equal(realpathSync.native(start.cwd), realpathSync.native(s.data), 'the codex ran in the data folder')
    const entries = start.path.split(delimiter)
    assert.ok(entries.length > 0 && entries.every(entry => isAbsolute(entry)), `every PATH entry is absolute: ${start.path}`)
    assert.deepEqual(entries.filter(entry => isInside(realpathSync.native(entry), realpathSync.native(s.project)) || s.bins.includes(entry)), [], 'no PATH entry is in the project')
  }
}
// The older script is asked to update: a no starts no program and leaves it as it was, a yes starts only the system codex.
const answered = (s, run) => {
  const before = s.age()
  s.commands.clear()
  const declined = run('n\n')
  assert.equal(s.ran(), '', `answered n\n${declined.stdout}\n${declined.stderr}`)
  assert.deepEqual(s.started(), [], `answered n: no program started before the yes\n${declined.stderr}`)
  assert.match(declined.stdout, /\[y\/N\]/, declined.stderr)
  assert.equal(readFileSync(s.script, 'utf8'), before, 'declined, the older script is left as it was')
  const accepted = run('y\n')
  assert.equal(accepted.status, 0, accepted.stderr)
  assert.equal(s.ran(), '', `answered y\n${accepted.stdout}\n${accepted.stderr}`)
  assert.notEqual(readFileSync(s.script, 'utf8'), before, 'accepted, the update wrote the board script')
  fromDataFolder(s, s.started())
  return accepted
}

test('a codex in the project\'s node_modules/.bin is never started, whether the answer is n or y', () => fixture((_, f) => {
  const s = scene(f)
  answered(s, s.open)
  answered(s, s.update)
}))

test('a codex in a project folder that PATH names in full is never started', () => fixture((_, f) => {
  const s = scene(f, { holds: '.git' })
  answered(s, s.update)
}))

test('a codex that is a link into the project is never started', () => fixture((_, f) => {
  const s = scene(f, { linked: true })
  answered(s, s.update)
}))

test('a relative or empty PATH entry never leads to a started program', () => fixture((_, f) => {
  const s = scene(f, { holds: 'package.json' })
  answered(s, s.update)
}))

test('a codex in a folder with no .git and no package.json is refused like any project\'s', () => fixture((_, f) => {
  const s = scene(f, { isUnmarked: true })
  answered(s, s.update)
}))

test('with only a project\'s codex on PATH, setup starts none and names --codex-bin', () => fixture((_, f) => {
  const s = scene(f, { isBare: true })
  const before = s.age()
  const accepted = s.update('y\n')
  assert.equal(s.ran(), '', `${accepted.stdout}\n${accepted.stderr}`)
  assert.deepEqual(s.started(), [])
  assert.match(accepted.stdout, /--codex-bin/, 'the step names --codex-bin')
  assert.match(accepted.stdout, /not used unless you name it with --codex-bin/, 'and says why')
  // One short line with nothing to look up or fill in, not the missing-Codex line's lookup commands (#2310).
  const said = accepted.stdout.split(/\r?\n/).filter(line => line.includes('--codex-bin'))
  assert.equal(said.length, 1, accepted.stdout)
  assert.ok(said[0].length < 160, said[0])
  assert.doesNotMatch(said[0], /where\.exe|command -v/, said[0])
  assert.notEqual(readFileSync(s.script, 'utf8'), before, accepted.stderr)
}))

// The same project on a computer that has no setup yet (#2373): the question, a no, a yes and the preview each say why this
// Codex is left alone, once and in the person's language, and promise no approval of hooks that nothing can approve.
test('a first setup that finds only a project\'s codex says so once, in every language, and starts none', () => fixture((_, f) => {
  const s = scene(f, { isBare: true })
  for (const [index, lang] of locales.entries()) for (const kind of ['no', 'yes', 'preview']) {
    const name = `${lang}, ${kind}`, home = join(f.root, `fresh ${lang} ${kind}`), data = join(home, '.agent-board')
    const env = { ...f.env, ...codexHomes(join(home, '.codex')), HOME: home, USERPROFILE: home, CLAUDE_PROGRESS_FILE: join(home, 'progress.md'), PATH: s.path,
      ...(kind === 'preview' ? {} : { AGENT_BOARD_SETUP_TTY: '1', AGENT_BOARD_TEST_PID: String(process.pid), CI: '1' }) }
    save(join(env.CODEX_HOME, 'config.toml'), 'model = "synthetic"\n')
    const said = spawnSync(process.execPath, [join(s.pkg, 'scripts/setup-agent.mjs'), '--home', home, '--data-dir', data, '--agent', 'codex', '--lang', lang],
      { cwd: s.project, env, input: { no: 'n\n', yes: 'y\n', preview: '' }[kind], encoding: 'utf8', windowsHide: true, timeout: 90_000 })
    assert.equal(said.status, 0, `${name}\n${said.stdout}\n${said.stderr}`)
    const own = bootstrap[index].codexProjectOnly
    const lines = said.stdout.split(/\r?\n/).filter(line => line.includes(own))
    assert.equal(lines.length, 1, `${name}: said once\n${said.stdout}`)
    assert.ok(lines[0].length < 160, `${name}: ${lines[0].length} characters`)
    if (kind === 'preview') assert.match(lines[0], /^\s*\d+\. /, `${name}: a numbered step\n${said.stdout}`)
    assert.ok(!said.stdout.includes(bootstrap[index].codexMissing), `${name}: not the words for no Codex at all\n${said.stdout}`)
    // The question about an approval names the Codex it would ask; what stands around that name is enough to know it by.
    const asked = bootstrap[index].trustPartAt.replace('{host}', 'Codex').split('{codex}')[1]
    for (const promise of [bootstrap[index].trustPart.replace('{host}', 'Codex'), asked, '--codex-trust'])
      assert.ok(!said.stdout.includes(promise), `${name}: no approval is promised (${promise})\n${said.stdout}`)
    assert.equal(existsSync(join(data, 'agent-board.mjs')), kind === 'yes', `${name}: only a yes writes the board script`)
    assert.equal(s.ran(), '', name)
  }
}))

test('a system codex never gets the project\'s node, and its PATH is never empty', { skip: isWindows && 'npm\'s Windows shim is started by the Node that runs setup' }, () => fixture((_, f) => {
  const s = scene(f, { programs: ['node'], holds: 'package.json' })
  writeFileSync(s.system, readFileSync(s.system, 'utf8').replace(/^#!.*/, '#!/usr/bin/env node'), { mode: 0o755 })
  answered(s, s.update)
}))

test('on Windows a program run through cmd.exe never takes node from the folder setup was started in', { skip: !isWindows && 'cmd.exe looks in the working folder first only on Windows' }, () => fixture((_, f) => {
  const s = scene(f, { claude: true })
  // A claude that starts node by its name, as npm's does, and a node.cmd in the project that cmd.exe would find first there.
  writeFileSync(join(f.root, 'synthetic bin', 'claude.cmd'), '@echo off\r\nnode "%~dp0claude.cjs" %*\r\n')
  writeFileSync(join(s.project, 'node.cmd'), `@echo off\r\necho %~dp0>>"${join(f.root, 'project-program-ran')}"\r\n"${process.execPath}" %*\r\n`)
  const asked = s.ask('y\n')
  assert.equal(asked.status, 0, `${asked.stdout}\n${asked.stderr}`)
  assert.ok(s.commands.calls().some(call => call.program === 'claude'), `claude ran\n${asked.stdout}`)
  assert.equal(s.ran(), '', asked.stdout)
}))

test('a claude or node of the project is never started when setup installs the plugin', () => fixture((_, f) => {
  const s = scene(f, { claude: true, programs: ['claude', 'node'] })
  // The system claude starts node by its name, as npm's does, so the node on its PATH decides what runs.
  const claude = join(f.root, 'synthetic bin', isWindows ? 'claude.cmd' : 'claude')
  if (isWindows) writeFileSync(claude, '@echo off\r\nnode "%~dp0claude.cjs" %*\r\n')
  else writeFileSync(claude, readFileSync(claude, 'utf8').replace(/^#!.*/, '#!/usr/bin/env node'), { mode: 0o755 })
  const asked = s.ask('y\n')
  assert.equal(asked.status, 0, `${asked.stdout}\n${asked.stderr}`)
  assert.ok(s.commands.calls().some(call => call.program === 'claude'), `the system claude ran\n${asked.stdout}`)
  assert.equal(s.ran(), '', asked.stdout)
}))

test('a named codex that is a link is shown and started as its real file', () => fixture((_, f) => {
  const s = scene(f)
  // The folder is the link (a junction on Windows, which needs no privilege), so the named file is one the person reaches through it.
  const folder = join(f.root, 'a link')
  symlinkSync(dirname(s.system), folder, isWindows ? 'junction' : 'dir')
  const link = join(folder, basename(s.system))
  const line = `Ask Codex at ${realpathSync.native(s.system)}`
  s.age()
  const declined = s.update('n\n', ['--codex-bin', link])
  assert.ok(declined.stdout.includes(line), `the question prints the real file\n${declined.stdout}`)
  assert.deepEqual(s.started(), [], 'no program started before the yes')
  const accepted = s.update('y\n', ['--codex-bin', link])
  assert.equal(accepted.status, 0, accepted.stderr)
  assert.equal(s.isTrusted(), true, 'the yes started that Codex and approved the hooks')
  fromDataFolder(s, s.started())
}))

test('a codex the person named starts only after the yes, from the data folder', () => fixture((_, f) => {
  const s = scene(f)
  answered(s, s.named)
}))

// #2212: the yes that asked Codex records the hook hashes it reported. A later setup compares that record with config.toml's
// trusted_hash entries, the board's hooks.json and the Codex program, by reading files only: all equal is trusted, anything
// else is unknown and the question names the Codex its yes asks.
const trustedOnce = s => {
  const first = s.ask('y\n')
  assert.equal(first.status, 0, first.stderr)
  assert.equal(s.isTrusted(), true, 'the yes asked Codex and approved the hooks')
  const recorded = s.record().codexTrust
  assert.ok(recorded && typeof recorded === 'object', `the yes recorded the hashes Codex reported\n${JSON.stringify(s.record(), null, 2)}`)
  assert.equal(recorded.codex, realpathSync.native(s.system), 'the record names the Codex the yes asked')
  assert.ok(Object.keys(recorded.hooks).length > 0 && Object.values(recorded.hooks).every(one => /^sha256:[a-f0-9]{64}$/.test(one)), 'one hash per hook')
  s.forget()
  s.commands.clear()
  return recorded
}
const asksCodex = (s, why) => {
  const declined = s.ask('n\n')
  assert.ok(declined.stdout.includes(`Ask Codex at ${realpathSync.native(s.system)}`), `${why}: the question names the Codex its yes asks\n${declined.stdout}`)
  assert.deepEqual(s.started(), [], `${why}: no program started before the yes\n${declined.stderr}`)
  assert.equal(s.ran(), '', declined.stdout)
}

// npm's Codex as setup finds it (#2212): outside Windows a PATH link to the package's bin/codex.js (the stand-in moved into
// the package), on Windows the shim setupPrograms writes; beside it the platform package with the native program the launcher
// runs, which here is never started.
const npmCodex = s => {
  const bin = dirname(s.system), system = process.platform === 'android' ? 'linux' : process.platform
  const root = isWindows ? join(bin, 'node_modules', '@openai', 'codex') : join(bin, 'lib', 'node_modules', '@openai', 'codex')
  const triple = { 'linux-x64': 'x86_64-unknown-linux-musl', 'linux-arm64': 'aarch64-unknown-linux-musl', 'darwin-x64': 'x86_64-apple-darwin', 'darwin-arm64': 'aarch64-apple-darwin', 'win32-x64': 'x86_64-pc-windows-msvc', 'win32-arm64': 'aarch64-pc-windows-msvc' }[`${system}-${process.arch}`]
  const platform = join(dirname(root), `codex-${system}-${process.arch}`)
  const launcher = join(root, 'bin', 'codex.js'), native = join(platform, 'vendor', triple, 'bin', isWindows ? 'codex.exe' : 'codex')
  if (!isWindows) {
    save(launcher, readFileSync(s.system, 'utf8'), 0o755)
    save(join(root, 'package.json'), '{"name":"@openai/codex","version":"0.0.1"}')
    save(join(platform, 'package.json'), `{"name":"@openai/codex","version":"0.0.1-${system}-${process.arch}"}`)
    save(native, 'native stand-in, never started\n', 0o755)
    rmSync(s.system)
    symlinkSync(launcher, s.system)
  }
  const versions = version => {
    writeFileSync(join(root, 'package.json'), `{"name":"@openai/codex","version":"${version}"}`)
    writeFileSync(join(platform, 'package.json'), `{"name":"@openai/codex","version":"${version}-${system}-${process.arch}"}`)
  }
  return { root, platform, launcher, native, versions }
}

test('an unchanged install whose record matches asks for no approval and starts no codex', () => fixture((_, f) => {
  const s = scene(f)
  trustedOnce(s)
  const again = s.ask('')
  assert.equal(again.status, 0, again.stderr)
  assert.doesNotMatch(again.stdout, /\[Y\/n\]|\[y\/N\]/, `nothing to ask\n${again.stdout}`)
  assert.doesNotMatch(again.stdout, /--codex-trust|Ask Codex at/, `no trust step\n${again.stdout}`)
  const preview = s.preview()
  assert.equal(preview.status, 0, preview.stderr)
  assert.doesNotMatch(preview.stdout, /--codex-trust/, `the preview has no trust step either\n${preview.stdout}`)
  const update = s.update('')
  assert.equal(update.status, 0, update.stderr)
  assert.doesNotMatch(update.stdout, /\[y\/N\]|Ask Codex at/, `the update asks nothing\n${update.stdout}`)
  assert.deepEqual(s.started(), [], 'no program started')
  assert.deepEqual(s.commands.calls(), [], 'no stand-in program was called')
  assert.equal(s.ran(), '', again.stdout)
}))

test('a changed hook, a changed Codex, a missing record or an unreadable config.toml is unknown, never trusted', () => fixture((_, f) => {
  const s = scene(f)
  trustedOnce(s)
  const toml = readFileSync(s.toml, 'utf8'), record = readFileSync(join(s.data, 'install-codex.json'), 'utf8'), hooks = readFileSync(s.hooks, 'utf8')
  writeFileSync(s.toml, toml.replace(/sha256:a{64}/, `sha256:${'b'.repeat(64)}`))
  asksCodex(s, 'a trusted_hash that differs')
  writeFileSync(s.toml, toml.replace(/^enabled = .*$/m, '').replace(/(trusted_hash = .*)/, '$1\nenabled = false'))
  asksCodex(s, 'a hook turned off')
  writeFileSync(s.toml, toml.replace(/(trusted_hash = .*)/, '$1\n"enabled" = false'))
  asksCodex(s, 'a hook turned off with a quoted key')
  rmSync(s.toml)
  mkdirSync(s.toml)
  asksCodex(s, 'a config.toml that cannot be read')
  rmSync(s.toml, { recursive: true })
  writeFileSync(s.toml, toml)
  const owned = JSON.parse(record)
  delete owned.codexTrust
  writeFileSync(join(s.data, 'install-codex.json'), `${JSON.stringify(owned, null, 2)}\n`)
  asksCodex(s, 'no record')
  writeFileSync(join(s.data, 'install-codex.json'), `${JSON.stringify({ ...owned, codexTrust: 'invalid' }, null, 2)}\n`)
  asksCodex(s, 'a record of another shape')
  writeFileSync(join(s.data, 'install-codex.json'), record)
  // Another tool's hook beside the board's: setup keeps it, and Codex hashes what it reads anew.
  const other = JSON.parse(hooks)
  other.hooks.SessionStart.push({ hooks: [{ type: 'command', command: 'echo another tool' }] })
  writeFileSync(s.hooks, JSON.stringify(other, null, 2))
  asksCodex(s, 'a changed hooks.json')
  writeFileSync(s.hooks, hooks)
  // Another Codex behind the same path: on Windows the package behind an unchanged npm shim, which is what the host starts.
  const started = isWindows ? join(dirname(s.system), 'node_modules', '@openai', 'codex', 'bin', 'codex.js') : realpathSync.native(s.system)
  const shim = isWindows ? readFileSync(s.system) : null
  appendFileSync(started, '// changed\n')
  if (shim) assert.deepEqual(readFileSync(s.system), shim, 'the shim itself is unchanged')
  asksCodex(s, 'another Codex program at the recorded path')
}))

test('a record taken with one Codex home or one Codex does not speak for another (#2212 review)', () => fixture((_, f) => {
  const s = scene(f)
  trustedOnce(s)
  // Another Codex named with --codex-bin: the copy of the system one, elsewhere.
  const other = join(f.root, 'other bin')
  cpSync(dirname(s.system), other, { recursive: true })
  const named = join(other, basename(s.system))
  const declined = s.ask('n\n', ['--codex-bin', named])
  assert.ok(declined.stdout.includes(`Ask Codex at ${realpathSync.native(named)}`), `another named Codex is asked\n${declined.stdout}`)
  assert.deepEqual(s.started(), [], declined.stderr)
  // The Codex home copied, bytes and hashes alike, to a folder setup is pointed at.
  const moved = join(f.root, 'moved codex')
  cpSync(f.env.CODEX_HOME, moved, { recursive: true })
  const again = s.ask('n\n', ['--codex-dir', moved])
  assert.match(again.stdout, /Ask Codex at /, `a moved home reads as unknown\n${again.stdout}`)
  assert.deepEqual(s.started(), [], again.stderr)
}))

test('a record for one Codex does not speak for the one setup falls back to (#2212 review round 2)', () => fixture((_, f) => {
  const s = scene(f)
  // The first yes named Codex A, outside PATH; the Codex on PATH is B.
  const other = join(f.root, 'recorded bin')
  cpSync(dirname(s.system), other, { recursive: true })
  const named = join(other, basename(s.system))
  const first = s.ask('y\n', ['--codex-bin', named])
  assert.equal(first.status, 0, first.stderr)
  assert.equal(s.record().codexTrust?.codex, realpathSync.native(named), 'the record names A')
  s.forget()
  const kept = s.ask('')
  assert.doesNotMatch(kept.stdout, /Ask Codex at/, `A, unchanged, is the Codex setup uses, and the record holds for it\n${kept.stdout}`)
  if (!isWindows) {
    // A can no longer run, so setup uses B; A's size and time are as recorded, and say nothing of B.
    chmodSync(named, 0o644)
    asksCodex(s, 'the recorded Codex lost its execute bit')
    chmodSync(named, 0o755)
  }
  rmSync(other, { recursive: true })
  asksCodex(s, 'the recorded Codex is gone')
}))

test('an npm Codex is the native program it runs: another program or version under the same launcher is unknown (#2212 review round 2)', () => fixture((_, f) => {
  const s = scene(f)
  const npm = npmCodex(s)
  // A whole-second time, so the limit below can give a replaced program the same one.
  utimesSync(npm.native, 1_700_000_000, 1_700_000_000)
  const recorded = trustedOnce(s)
  assert.deepEqual(recorded.program?.npm && { root: recorded.program.npm.root, native: recorded.program.npm.native.path, version: recorded.program.npm.version }, { root: realpathSync.native(npm.root), native: realpathSync.native(npm.native), version: '0.0.1' }, 'the record holds the package and the native program its launcher runs')
  const kept = s.ask('')
  assert.equal(kept.status, 0, kept.stderr)
  assert.doesNotMatch(kept.stdout, /\[Y\/n\]|\[y\/N\]|Ask Codex at|--codex-trust/, `the record holds: no trust step\n${kept.stdout}`)
  assert.deepEqual(s.started(), [], 'no program started')
  const again = () => {
    const yes = s.ask('y\n')
    assert.equal(yes.status, 0, yes.stderr)
    assert.ok(s.record().codexTrust, `the yes recorded the trust again\n${yes.stdout}`)
    s.forget()
  }
  // The platform package's native program replaced; the launcher's bytes and time as they were.
  const launcher = readFileSync(npm.launcher), launcherTime = statSync(npm.launcher).mtimeMs
  appendFileSync(npm.native, 'another build\n')
  assert.deepEqual([readFileSync(npm.launcher), statSync(npm.launcher).mtimeMs], [launcher, launcherTime], 'the launcher is unchanged')
  asksCodex(s, 'another native program under the same launcher')
  again()
  // The launcher is the same across versions: only the package's version changed.
  writeFileSync(join(npm.root, 'package.json'), '{"name":"@openai/codex","version":"0.0.2"}')
  asksCodex(s, 'another package version under the same launcher')
  again()
  // Upgraded in place, through the same PATH link or shim: both versions and the native program.
  npm.versions('0.0.3')
  writeFileSync(npm.native, 'native 0.0.3\n')
  utimesSync(npm.native, 1_700_000_000, 1_700_000_000)
  asksCodex(s, 'Codex upgraded in place')
  again()
  // A limit docs/CODEX.md names: the same version's native program replaced by hand with the same size and time is not seen.
  writeFileSync(npm.native, 'NATIVE 0.0.3\n')
  utimesSync(npm.native, 1_700_000_000, 1_700_000_000)
  const limit = s.ask('')
  assert.doesNotMatch(limit.stdout, /Ask Codex at/, `equal size and time read as the same program\n${limit.stdout}`)
  // The platform package's package.json gone: unknown, and setup still completes, recording no trust it cannot tie to a program.
  rmSync(join(npm.platform, 'package.json'))
  asksCodex(s, 'a platform package that cannot be read')
  const completed = s.ask('y\n')
  assert.equal(completed.status, 0, completed.stderr)
  assert.ok(s.started().length > 0, `this yes started Codex\n${completed.stdout}`)
  assert.equal(s.record().codexTrust, undefined, 'no record for a Codex setup cannot tell')
  s.forget()
  // A bundled install, as bin/codex.js falls back to (Greptile on a40b6153): no platform package, the native program in the
  // package's own vendor folder, which the package's version covers.
  rmSync(npm.platform, { recursive: true })
  const bundled = join(npm.root, relative(npm.platform, npm.native))
  save(bundled, 'bundled native\n', 0o755)
  again()
  assert.equal(s.record().codexTrust.program?.npm?.native?.path, realpathSync.native(bundled), 'the record holds the bundled program')
  assert.equal(s.record().codexTrust.program.npm.platformVersion, null)
  const bundledKept = s.ask('')
  assert.doesNotMatch(bundledKept.stdout, /Ask Codex at/, `an unchanged bundled install needs no question\n${bundledKept.stdout}`)
  assert.deepEqual(s.started(), [], 'no program started')
  appendFileSync(bundled, 'another build\n')
  asksCodex(s, 'another bundled native program')
}))

test('an update whose plan rewrites hooks.json reads the trust as unknown, though the record holds (#2212 review round 2)', () => fixture((_, f) => {
  const s = scene(f)
  trustedOnce(s)
  // An earlier release's own hook, as hooks.json and the install record hold it, and a record taken with that hooks.json.
  const older = text => text.replace('\\"--hook-version\\" \\"1\\"', '\\"--hook-version\\" \\"0\\"')
  const hooksText = older(readFileSync(s.hooks, 'utf8'))
  assert.notEqual(hooksText, readFileSync(s.hooks, 'utf8'), 'the hook names its version')
  writeFileSync(s.hooks, hooksText)
  const owned = s.record()
  owned.groups = JSON.parse(older(JSON.stringify(owned.groups)))
  owned.codexTrust.hooksJson = createHash('sha256').update(hooksText).digest('hex')
  writeFileSync(join(s.data, 'install-codex.json'), `${JSON.stringify(owned, null, 2)}\n`)
  s.age(true)
  const update = s.update('n\n')
  // The commands it changes go to the details file the question names (#2146).
  assert.match(readFileSync(join(s.data, 'update-details.txt'), 'utf8'), /the SessionStart hook runs another command/, `the update rewrites hooks.json\n${update.stdout}`)
  assert.ok(update.stdout.includes(`Ask Codex at ${realpathSync.native(s.system)}`), `Codex has not seen the new definitions: unknown\n${update.stdout}`)
  assert.deepEqual(s.started(), [], update.stderr)
  // The update's plan, as the board's page reads it, says the same.
  const json = s.update('', ['--json'])
  assert.equal(JSON.parse(json.stdout).plans[0].update?.trust, 'unknown', json.stdout)
}))

test('a Codex upgraded in place while the yes asks it records no trust (#2212 review round 3)', () => fixture((_, f) => {
  const s = scene(f)
  // The stand-in rewrites its own program each time it starts while the marker is there, as an upgrade during the read would.
  const script = isWindows ? join(dirname(s.system), 'node_modules', '@openai', 'codex', 'bin', 'codex.js') : s.system
  const marker = join(f.root, 'upgrade-while-asked'), text = readFileSync(script, 'utf8'), at = text.startsWith('#!') ? text.indexOf('\n') + 1 : 0
  const upgrade = `if (require('node:fs').existsSync(${JSON.stringify(marker)})) require('node:fs').appendFileSync(__filename, '// upgraded\\n')\n`
  writeFileSync(script, `${text.slice(0, at)}${upgrade}${text.slice(at)}`, isWindows ? undefined : { mode: 0o755 })
  writeFileSync(marker, '')
  const during = s.ask('y\n')
  assert.equal(during.status, 0, during.stderr)
  assert.equal(s.isTrusted(), true, 'the yes asked Codex and approved the hooks')
  assert.equal(s.record().codexTrust, undefined, `a Codex that changed during the read records nothing\n${during.stdout}`)
  rmSync(marker)
  const after = s.ask('y\n')
  assert.equal(after.status, 0, after.stderr)
  assert.ok(s.record().codexTrust, 'with no upgrade the yes records the trust')
}))

test('the record survives an update and is removed with the Codex install', () => fixture((_, f) => {
  const s = scene(f)
  const recorded = trustedOnce(s)
  const aged = s.age(true)
  const update = s.update('y\n')
  assert.equal(update.status, 0, update.stderr)
  // The update wrote its files: the board script an earlier release wrote is replaced, and the record holds the new bytes.
  const written = readFileSync(s.script)
  assert.notEqual(written.toString('utf8'), aged, `the update replaced the older board script\n${update.stdout}`)
  const files = s.record().files, key = Object.keys(files).find(file => resolve(file) === resolve(s.script))
  assert.equal(files[key], createHash('sha256').update(written).digest('hex'), 'the install record holds the new script\'s hash')
  assert.deepEqual(s.record().codexTrust, recorded, 'the update kept the record')
  assert.deepEqual(s.started(), [], `the record let the update start no Codex\n${update.stdout}`)
  const removed = s.remove()
  assert.equal(removed.status, 0, removed.stderr)
  assert.equal(s.record(), null, 'the record went with the install')
}))

test('a second run with no --codex-bin asks the Codex the first yes used, not one on PATH', () => fixture((_, f) => {
  const s = scene(f)
  // A second Codex outside PATH, the copy of the system one, writing its starts to a file of its own.
  const other = join(f.root, 'recorded bin')
  cpSync(dirname(s.system), other, { recursive: true })
  const named = join(other, basename(s.system))
  const script = isWindows ? join(other, 'node_modules', '@openai', 'codex', 'bin', 'codex.js') : named
  writeFileSync(script, readFileSync(script, 'utf8').replace('codex-starts.jsonl', 'recorded-starts.jsonl'), isWindows ? undefined : { mode: 0o755 })
  const first = s.ask('y\n', ['--codex-bin', named])
  assert.equal(first.status, 0, first.stderr)
  assert.equal(s.record().codexTrust?.codex, realpathSync.native(named), 'the record names the Codex the person named')
  // The trust can no longer be read from files, so the next run asks Codex: the one recorded.
  writeFileSync(s.toml, '')
  s.forget()
  rmSync(join(f.root, 'recorded-starts.jsonl'), { force: true })
  const declined = s.ask('n\n')
  assert.ok(declined.stdout.includes(`Ask Codex at ${realpathSync.native(named)}`), `the question names the recorded Codex\n${declined.stdout}`)
  assert.equal(existsSync(join(f.root, 'recorded-starts.jsonl')), false, 'the n started no Codex')
  const accepted = s.ask('y\n')
  assert.equal(accepted.status, 0, accepted.stderr)
  assert.ok(existsSync(join(f.root, 'recorded-starts.jsonl')), 'the yes started the recorded Codex')
  assert.deepEqual(s.started(), [], 'the Codex on PATH was never started')
  // A recorded Codex that is gone is passed over for the one on PATH.
  rmSync(other, { recursive: true })
  writeFileSync(s.toml, '')
  asksCodex(s, 'the recorded Codex is gone')
}))

test('without a matching receipt the question names the Codex it will ask, and asks it only after the yes', () => fixture((_, f) => {
  const s = scene(f)
  const line = `Ask Codex at ${realpathSync.native(s.system)}`
  s.age()
  const update = s.update('n\n')
  assert.ok(update.stdout.includes(line), `the update's question names the Codex\n${update.stdout}`)
  const declined = s.ask('n\n')
  assert.deepEqual(s.started(), [], `no program started before the yes\n${declined.stderr}`)
  assert.ok(declined.stdout.includes(line), `the question names the Codex\n${declined.stdout}`)
  assert.equal(s.isTrusted(), false)
  const accepted = s.ask('y\n')
  assert.equal(accepted.status, 0, accepted.stderr)
  assert.equal(s.ran(), '', accepted.stdout)
  assert.equal(s.isTrusted(), true, 'the yes asked Codex and approved the hooks')
  fromDataFolder(s, s.started())
}))

test('a preview with no terminal starts no codex', () => fixture((_, f) => {
  const s = scene(f)
  const preview = s.preview()
  assert.equal(preview.status, 0, preview.stderr)
  assert.equal(s.ran(), '', preview.stdout)
  assert.deepEqual(s.started(), [], 'the preview started no program')
  assert.match(preview.stdout, /--codex-trust/, 'the next steps keep the trust step')
}))

test('the older board opened after a declined update is handed a checked codex', () => fixture((_, f) => {
  const s = scene(f)
  // The board script an earlier release wrote is a stand-in that writes down what the launcher handed it.
  const handed = join(f.root, 'handed.json')
  const head = readFileSync(s.script, 'utf8').split('\n', 1)[0]
  writeFileSync(s.script, `${head}
import { writeFileSync } from 'node:fs'
const path = Object.entries(process.env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? ''
writeFileSync(${JSON.stringify(handed)}, JSON.stringify({ codex: process.env.AGENT_BOARD_CODEX_BIN, path, startedIn: process.env.AGENT_BOARD_STARTED_IN }))
`)
  s.age()
  const declined = s.open('n\n')
  assert.match(declined.stdout, /\[y\/N\]/, declined.stderr)
  assert.equal(s.ran(), '', `${declined.stdout}\n${declined.stderr}`)
  assert.deepEqual(s.started(), [], 'the launcher started no program of the project')
  const given = JSON.parse(readFileSync(handed, 'utf8'))
  assert.equal(given.codex, realpathSync.native(s.system), 'the older board is handed the system codex, not the project\'s')
  assert.equal(given.path.split(delimiter)[0], dirname(process.execPath), 'Node\'s folder comes first on its PATH')
  assert.equal(realpathSync.native(given.startedIn), realpathSync.native(s.project), 'and it is told the folder the person started in')
}))

test('the older board is handed no codex when only the project has one', () => fixture((_, f) => {
  const s = scene(f, { isBare: true })
  const handed = join(f.root, 'handed.json')
  const head = readFileSync(s.script, 'utf8').split('\n', 1)[0]
  writeFileSync(s.script, `${head}
import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(handed)}, JSON.stringify({ codex: process.env.AGENT_BOARD_CODEX_BIN }))
`)
  s.age()
  // With no Codex there is no choice to ask about, so opening the board would update it (#2146): `stop` runs the older board as it is.
  const stopped = s.open('', ['stop'])
  assert.equal(s.ran(), '', `${stopped.stdout}\n${stopped.stderr}`)
  assert.equal(JSON.parse(readFileSync(handed, 'utf8')).codex, '', 'an empty value turns Codex off for the older board')
}))

// A program the repository's own modules run in a child process, started from `cwd` with the project's programs first on PATH.
const probe = (s, f, text, { cwd = s.project, env = {} } = {}) => {
  const url = file => JSON.stringify(pathToFileURL(join(repo, file)).href)
  const file = join(f.root, 'probe.mjs')
  writeFileSync(file, text(url))
  const result = spawnSync(process.execPath, [file], { cwd, env: { ...f.env, PATH: s.path, ...env }, encoding: 'utf8', windowsHide: true, timeout: 90_000 })
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  return JSON.parse(result.stdout)
}

test('a recorded Codex that is a Node entry needs no execute bit, and any other recorded file outside Windows does (#2212 review)', { skip: isWindows && 'Windows has no execute bit' }, () => fixture((_, f) => {
  const s = scene(f)
  const entry = join(f.root, 'opt', 'codex', 'entry.js'), bare = join(f.root, 'opt', 'codex', 'codex')
  save(entry, '', 0o644)
  save(bare, '', 0o644)
  const find = recorded => url => `import { findProgram } from ${url('scripts/child-start.mjs')}
console.log(JSON.stringify(findProgram('codex', { recorded: ${JSON.stringify(recorded)}, searches: [] }) ?? null))`
  assert.equal(probe(s, f, find(entry)), realpathSync.native(entry), 'a readable Node entry is taken')
  assert.equal(probe(s, f, find(bare)), null, 'a file that cannot run is passed over')
}))

test('a board started from a project never takes that project\'s codex', () => fixture((_, f) => {
  const s = scene(f)
  // What the board's own start-up asks for its receiver (scripts/board-cli.ts codexReceiverExecutable), from the project's folder,
  // and from the board's folder with the project's handed down, as the page server it starts runs.
  const find = url => `import { findProgram } from ${url('scripts/child-start.mjs')}
import { resolveCodexExecutable } from ${url('scripts/codex-receiver.mjs')}
console.log(JSON.stringify(findProgram('codex', { searches: [[resolveCodexExecutable, {}]] }) ?? null))`
  const system = realpathSync.native(join(f.root, 'synthetic bin'))
  for (const found of [probe(s, f, find), probe(s, f, find, { cwd: s.data, env: { AGENT_BOARD_STARTED_IN: s.project } })]) {
    assert.ok(found !== null && isInside(realpathSync.native(found), system), `the system codex was chosen: ${found}`)
  }
}))

test('a board started from a project never takes that project\'s codex, when the project has the only one', () => fixture((_, f) => {
  const s = scene(f, { isBare: true })
  const find = url => `import { findProgram } from ${url('scripts/child-start.mjs')}
import { resolveCodexExecutable } from ${url('scripts/codex-receiver.mjs')}
console.log(JSON.stringify(findProgram('codex', { searches: [[resolveCodexExecutable, {}]] }) ?? null))`
  assert.equal(probe(s, f, find), null, 'with only the project\'s codex on PATH the board finds none')
  assert.equal(s.ran(), '', 'and starts nothing')
}))

// `onRefused` for a caller with a search of its own (#2374): setup's wording hangs on it, and a search that got the plain check
// would find the same program and report nothing.
test('a search of the caller\'s own reports the file it refuses and the next search still finds one; a named program is not checked (#2374)', () => fixture((_, f) => {
  const s = scene(f)
  const inProject = join(s.bins[0], isWindows ? 'codex.cmd' : 'codex')
  const found = probe(s, f, url => `import { findProgram } from ${url('scripts/child-start.mjs')}
const seen = [], refused = []
const look = (file, isRefused) => {
  const isOut = isRefused(file)
  seen.push([file, isOut])
  return isOut ? undefined : file
}
const searches = [[look, ${JSON.stringify(inProject)}], [look, ${JSON.stringify(s.system)}]]
const onRefused = file => { refused.push(file) }
const chosen = findProgram('codex', { searches, onRefused })
const own = refused.splice(0)
const named = findProgram('codex', { named: ${JSON.stringify(inProject)}, searches, onRefused })
console.log(JSON.stringify({ chosen, own, named, seen, after: refused }))`)
  assert.equal(found.chosen, realpathSync.native(s.system), 'the next search\'s program is used')
  assert.deepEqual(found.own, [inProject], 'the refused file is reported once, as the search named it')
  assert.deepEqual(found.seen, [[inProject, true], [s.system, false]], 'each search got its own argument and the answer, and a named program starts no search')
  assert.equal(found.named, realpathSync.native(inProject), 'a named program is used as named')
  assert.deepEqual(found.after, [], 'and is reported to nobody')
  assert.equal(s.ran(), '')
}))

test('Settings never uses a codex the check refused', () => fixture((_, f) => {
  const s = scene(f, { isBare: true })
  // Settings approves Codex's hooks for an install setup made: with only the project's codex on PATH, it has no Codex to ask.
  const change = url => `import { registerHooks } from 'node:module'
registerHooks({ resolve: (specifier, context, next) => /^\\.\\.?\\//.test(specifier) && !/\\.[a-z]+$/i.test(specifier) ? next(specifier + '.ts', context) : next(specifier, context) })
const { createSettingsAgents } = await import(${url('scripts/settings-agents.ts')})
const { EN } = await import(${url('hooks/strings-en.ts')})
const agents = createSettingsAgents({ args: ['--home', ${JSON.stringify(f.env.HOME)}, '--data-dir', ${JSON.stringify(s.data)}], progress: ${JSON.stringify(f.env.CLAUDE_PROGRESS_FILE)}, script: ${JSON.stringify(s.script)}, words: () => EN, readProgress: () => '' })
console.log(JSON.stringify(await agents.change('codex', 'setup')))`
  const result = probe(s, f, change)
  assert.notEqual(result.status, 200, `Settings had no Codex to ask: ${JSON.stringify(result)}`)
  assert.equal(s.ran(), '', 'the project\'s codex did not start')
  assert.deepEqual(s.started(), [])
}))

test('doctor reads the approval setup recorded as given, and one that no longer matches as unknown, with no Codex started (#2611)', () => fixture((_, f) => {
  const s = scene(f)
  trustedOnce(s)
  const doctor = (...extra) => {
    const { checks } = JSON.parse(s.open('', ['--doctor', '--json', ...extra]).stdout)
    const { trust, status } = checks.find(check => check.check === 'setup' && check.agent === 'codex')
    return [trust, status]
  }
  assert.deepEqual(doctor(), ['trusted', 'ok'], 'the files are as the yes left them')
  const other = join(f.root, 'other bin')
  cpSync(dirname(s.system), other, { recursive: true })
  assert.deepEqual(doctor('--codex-bin', s.system), ['trusted', 'ok'], 'the Codex the yes asked, named')
  assert.deepEqual(doctor('--codex-bin', join(other, basename(s.system))), ['unknown', 'not-checked'], 'another Codex named: the record does not speak for it')
  const toml = readFileSync(s.toml, 'utf8')
  writeFileSync(s.toml, toml.replace(/sha256:a{64}/, `sha256:${'b'.repeat(64)}`))
  assert.deepEqual(doctor(), ['unknown', 'not-checked'], 'another hash than the recorded one')
  writeFileSync(s.toml, toml.replace(/^.*trusted_hash.*$/gm, ''))
  assert.deepEqual(doctor(), ['untrusted', 'finding'], 'no approval in config.toml')
  assert.deepEqual(s.started(), [], 'no program started')
  assert.deepEqual(s.commands.calls(), [], 'no stand-in program was called')
}))

test('no program starts before the yes', () => fixture((_, f) => {
  const s = scene(f)
  const marker = join(f.root, 'stand-in-ran')
  const standIn = join(f.root, 'stand-in.mjs')
  writeFileSync(standIn, `import { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(marker)}, 'ran\\n')\n`)
  const gate = url => `import { existsSync, readFileSync } from 'node:fs'
import { permitStarts, startProgram, startProgramSync } from ${url('scripts/child-start.mjs')}
const program = ${JSON.stringify(standIn)}, marker = ${JSON.stringify(marker)}
const tried = fn => { try { fn(); return 'started' } catch (error) { return error.code } }
const count = () => existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\\n').length : 0
const before = [tried(() => startProgramSync(program, [])), tried(() => startProgram(program, [])), tried(() => startProgramSync(program, [], { beforeYes: 'recorded-node' }))]
const ranBefore = count()
permitStarts()
startProgramSync(program, [])
console.log(JSON.stringify({ before, ranBefore, ranAfter: count() }))`
  assert.deepEqual(probe(s, f, gate), { before: ['START_BEFORE_YES', 'START_BEFORE_YES', 'START_BEFORE_YES'], ranBefore: 0, ranAfter: 1 })
}))

test('the claude that installs the plugin gets the checked git\'s folder on its PATH and never the project\'s', () => fixture((_, f) => {
  const s = scene(f, { claude: true, programs: ['git'] })
  // The stand-in claude writes down the PATH it was started with.
  const claude = isWindows ? join(f.root, 'synthetic bin', 'claude.cjs') : join(f.root, 'synthetic bin', 'claude')
  const line = 'record({ program: "claude", args: process.argv.slice(2) })'
  const text = readFileSync(claude, 'utf8')
  assert.ok(text.includes(line), 'the stand-in claude records its calls')
  writeFileSync(claude, text.replace(line, `${line}\nrecord({ program: 'claude-path', path: process.env.PATH })`), isWindows ? undefined : { mode: 0o755 })
  // A system-like folder holds the git that setup may use; the project's git is first on PATH.
  const folder = join(f.root, 'system git')
  save(join(folder, isWindows ? 'git.cmd' : 'git'), isWindows ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n', isWindows ? undefined : 0o755)
  // Before the system folders, where a machine may hold a git of its own.
  f.env.PATH = [folder, f.env.PATH].join(delimiter)
  const before = s.preview()
  assert.equal(before.status, 0, before.stderr)
  assert.deepEqual(s.commands.calls().filter(call => call.program.startsWith('claude')), [], 'before the yes no claude started')
  const asked = s.ask('y\n')
  assert.equal(asked.status, 0, `${asked.stdout}\n${asked.stderr}`)
  const paths = s.commands.calls().filter(call => call.program === 'claude-path').map(call => call.path.split(delimiter))
  assert.ok(paths.length > 0, `claude ran after the yes\n${asked.stdout}`)
  const project = realpathSync.native(s.project)
  for (const entries of paths) {
    assert.ok(entries.some(entry => realpathSync.native(entry) === realpathSync.native(folder)), `the checked git's folder is on claude's PATH: ${entries}`)
    assert.deepEqual(entries.filter(entry => isInside(realpathSync.native(entry), project) || s.bins.includes(entry)), [], 'no folder of the project is on claude\'s PATH')
  }
  assert.equal(s.ran(), '', 'nothing of the project ran')
}))

test('setup started from the home folder still finds a codex and claude installed under home', () => fixture((_, f) => {
  const s = scene(f, { isBare: true })
  // Tools a person installs for themselves (~/.local/bin, npm's folder in the user profile) lie under the home folder.
  const bin = join(f.env.HOME, '.local', 'bin')
  for (const name of ['codex', 'claude']) save(join(bin, isWindows ? `${name}.cmd` : name), isWindows ? '@echo off' : '#!/bin/sh\nexit 0', isWindows ? undefined : 0o755)
  const find = url => `import { findProgram } from ${url('scripts/child-start.mjs')}
console.log(JSON.stringify({ codex: findProgram('codex') ?? null, claude: findProgram('claude', { extensions: ['.exe', '.cmd'] }) ?? null }))`
  const found = probe(s, f, find, { cwd: f.env.HOME, env: { PATH: [bin, s.path].join(delimiter) } })
  for (const name of ['codex', 'claude']) assert.ok(found[name] !== null && isInside(realpathSync.native(found[name]), realpathSync.native(bin)), `${name} under home was found: ${found[name]}`)
}))

test('a home and a start folder reached through a link are compared by their real paths', () => fixture((_, f) => {
  const s = scene(f, { isBare: true })
  // The person's home and project are named by links (a short 8.3 name, a linked profile folder): a codex under the real home
  // is found, and the project's own, found through the link the setup was started in, is refused.
  const bin = join(f.env.HOME, '.local', 'bin')
  save(join(bin, isWindows ? 'codex.cmd' : 'codex'), isWindows ? '@echo off' : '#!/bin/sh\nexit 0', isWindows ? undefined : 0o755)
  const homeLink = join(f.root, 'home link'), projectLink = join(f.root, 'project link')
  symlinkSync(f.env.HOME, homeLink, isWindows ? 'junction' : 'dir')
  symlinkSync(s.project, projectLink, isWindows ? 'junction' : 'dir')
  const find = url => `import { findProgram } from ${url('scripts/child-start.mjs')}
console.log(JSON.stringify(findProgram('codex') ?? null))`
  const homeEnv = { HOME: homeLink, USERPROFILE: homeLink }
  const home = join(homeLink, '.local', 'bin')
  const both = probe(s, f, find, { cwd: projectLink, env: { ...homeEnv, PATH: [join(projectLink, 'node_modules', '.bin'), home, s.path].join(delimiter) } })
  assert.ok(both !== null && isInside(realpathSync.native(both), realpathSync.native(bin)), `the codex under home was found: ${both}`)
  const only = probe(s, f, find, { cwd: projectLink, env: { ...homeEnv, PATH: [join(projectLink, 'node_modules', '.bin'), s.path].join(delimiter) } })
  assert.equal(only, null, 'the project\'s own codex, reached through the link, is refused')
}))

test('a named codex link repointed between the question and the yes changes nothing that runs', () => fixture((_, f) => {
  const s = scene(f)
  const folder = join(f.root, 'a link'), other = join(f.root, 'other bin')
  symlinkSync(dirname(s.system), folder, isWindows ? 'junction' : 'dir')
  // Another codex that writes down that it ran, which the link is pointed at once the question is on the screen.
  plant(other, 'codex', join(f.root, 'project-program-ran'))
  s.age()
  const wrapper = join(f.root, 'repoint.mjs')
  writeFileSync(wrapper, `import { spawn } from 'node:child_process'
import { rmdirSync, symlinkSync, unlinkSync } from 'node:fs'
const c = JSON.parse(process.argv[2])
const child = spawn(c.file, c.args, { ...c.options, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
let out = '', isDone = false
child.stdout.on('data', chunk => {
  out += chunk
  if (isDone || !out.includes('[y/N]')) return
  isDone = true
  try { unlinkSync(c.link) } catch { rmdirSync(c.link) }
  symlinkSync(c.other, c.link, c.type)
  child.stdin.write('y' + String.fromCharCode(10))
})
child.stderr.on('data', chunk => { out += chunk })
child.on('close', status => { process.stdout.write(JSON.stringify({ status, out })); process.exit(0) })
setTimeout(() => { child.kill(); process.stdout.write(JSON.stringify({ status: 'timeout', out })); process.exit(0) }, 80000)
`)
  const spec = s.spec(['--codex-bin', join(folder, basename(s.system))])
  const run = spawnSync(process.execPath, [wrapper, JSON.stringify({ ...spec, link: folder, other, type: isWindows ? 'junction' : 'dir' })], { encoding: 'utf8', windowsHide: true, timeout: 90_000 })
  assert.notEqual(run.stdout, '', run.stderr)
  const result = JSON.parse(run.stdout)
  assert.equal(result.status, 0, result.out)
  assert.equal(s.ran(), '', `the codex the link was repointed to never ran\n${result.out}`)
  assert.equal(s.isTrusted(), true, 'the codex the question named was asked and approved the hooks')
}))

test('a link outside the start folder to a shim whose package is in the project is refused', t => fixture((_, f) => {
  const s = scene(f, { isBare: true })
  // The shim and its package lie outside the project; the package folder is a link into it. Another link names the shim.
  const shimFolder = join(f.root, 'shim bin'), shim = join(shimFolder, isWindows ? 'codex.cmd' : 'codex')
  save(shim, isWindows ? '@echo off' : '#!/bin/sh\nexit 0', isWindows ? undefined : 0o755)
  const inside = join(s.project, 'shipped codex')
  mkdirSync(inside, { recursive: true })
  mkdirSync(join(shimFolder, 'node_modules', '@openai'), { recursive: true })
  symlinkSync(inside, join(shimFolder, 'node_modules', '@openai', 'codex'), isWindows ? 'junction' : 'dir')
  const alias = join(f.root, 'alias bin', basename(shim))
  mkdirSync(dirname(alias), { recursive: true })
  try { symlinkSync(shim, alias, 'file') } catch (error) { return t.skip(`file links are not allowed here: ${error.code}`) }
  const ask = url => `import { isRefused } from ${url('scripts/child-start.mjs')}
console.log(JSON.stringify({ real: isRefused(${JSON.stringify(shim)}), alias: isRefused(${JSON.stringify(alias)}) }))`
  assert.deepEqual(probe(s, f, ask), { real: true, alias: true })
}))

test('a cmd program takes no word holding a percent sign or a line break, gets /v:off, and starts nothing', { skip: !isWindows && 'only a .cmd run through cmd.exe expands %' }, () => fixture((_, f) => {
  const s = scene(f)
  const marker = join(f.root, 'cmd-ran')
  const program = join(f.root, 'stand-in.cmd')
  writeFileSync(program, `@echo off\r\necho ran>>"${marker}"\r\n`)
  const gate = url => `import { permitStarts, prepare, startProgramSync } from ${url('scripts/child-start.mjs')}
permitStarts()
const tried = args => { try { startProgramSync(${JSON.stringify(program)}, args); return 'started' } catch (error) { return error.code } }
console.log(JSON.stringify([tried(['%PATH%']), tried(['line' + String.fromCharCode(10)]), tried(['line' + String.fromCharCode(13)]), tried(['plain']), prepare(${JSON.stringify(program)}, ['plain'])[1].slice(0, 4)]))`
  // cmd also gets /v:off, so a !NAME! is never expanded either, whatever the registry says.
  assert.deepEqual(probe(s, f, gate), ['START_UNSAFE_WORD', 'START_UNSAFE_WORD', 'START_UNSAFE_WORD', 'started', ['/d', '/v:off', '/s', '/c']])
  assert.equal(readFileSync(marker, 'utf8').trim().split(/\r?\n/).length, 1, 'only the plain start ran')
}))

const makePe = ({ characteristics = 0x0022, rsrcText = '', exportNames = [], importDll = '' } = {}) => {
  const buf = Buffer.alloc(4096)
  buf[0] = 0x4d
  buf[1] = 0x5a
  const peOff = 0x80
  buf.writeUInt32LE(peOff, 0x3c)
  buf.write('PE\0\0', peOff, 'latin1')
  buf.writeUInt16LE(0x8664, peOff + 4)
  buf.writeUInt16LE(2, peOff + 6)
  buf.writeUInt16LE(240, peOff + 20)
  buf.writeUInt16LE(characteristics, peOff + 22)
  const optOff = peOff + 24
  buf.writeUInt16LE(0x020b, optOff)
  buf.writeUInt32LE(16, optOff + 108)
  const secOff = optOff + 240
  buf.write('.rdata\0\0', secOff, 'latin1')
  buf.writeUInt32LE(0x400, secOff + 8)
  buf.writeUInt32LE(0x1000, secOff + 12)
  buf.writeUInt32LE(0x400, secOff + 16)
  buf.writeUInt32LE(0x400, secOff + 20)
  buf.write('.rsrc\0\0\0', secOff + 40, 'latin1')
  buf.writeUInt32LE(0x800, secOff + 48)
  buf.writeUInt32LE(0x2000, secOff + 52)
  buf.writeUInt32LE(0x800, secOff + 56)
  buf.writeUInt32LE(0x800, secOff + 60)
  if (rsrcText) Buffer.from(rsrcText, 'utf16le').copy(buf, 0x800)
  let rdataCursor = 0x400
  if (exportNames.length > 0) {
    const expRaw = rdataCursor
    const namesPtrRaw = expRaw + 40
    let strRaw = namesPtrRaw + exportNames.length * 4
    buf.writeUInt32LE(exportNames.length, expRaw + 24)
    buf.writeUInt32LE(0x1000 + (namesPtrRaw - 0x400), expRaw + 32)
    for (let i = 0; i < exportNames.length; i += 1) {
      buf.writeUInt32LE(0x1000 + (strRaw - 0x400), namesPtrRaw + i * 4)
      const strBytes = Buffer.from(`${exportNames[i]}\0`, 'utf8')
      strBytes.copy(buf, strRaw)
      strRaw += strBytes.length
    }
    buf.writeUInt32LE(0x1000 + (expRaw - 0x400), optOff + 112)
    buf.writeUInt32LE(strRaw - expRaw, optOff + 116)
    rdataCursor = (strRaw + 15) & ~15
  }
  if (importDll) {
    const impRaw = rdataCursor
    const nameRaw = impRaw + 40
    buf.writeUInt32LE(0x1000 + (nameRaw - 0x400), impRaw + 12)
    Buffer.from(`${importDll}\0`, 'utf8').copy(buf, nameRaw)
    buf.writeUInt32LE(0x1000 + (impRaw - 0x400), optOff + 120)
    buf.writeUInt32LE(40, optOff + 124)
  }
  return buf
}

const makeElf64 = ({ type = 3, entry = 0x1000n, stripped = false, dynstr = '\0' } = {}) => {
  const buf = Buffer.alloc(4096)
  buf.write('\x7fELF', 0, 'latin1')
  buf[4] = 2
  buf[5] = 1
  buf[6] = 1
  buf.writeUInt16LE(type, 16)
  buf.writeUInt16LE(0x3e, 18)
  buf.writeUInt32LE(1, 20)
  buf.writeBigUInt64LE(entry, 24)
  buf.writeUInt16LE(64, 52)
  buf.writeUInt16LE(56, 54)
  buf.writeUInt16LE(64, 58)
  const strRaw = 0x400
  const strBytes = Buffer.from(dynstr, 'utf8')
  strBytes.copy(buf, strRaw)
  if (stripped) {
    const phoff = 64
    buf.writeBigUInt64LE(BigInt(phoff), 32)
    buf.writeUInt16LE(2, 56)
    buf.writeUInt32LE(1, phoff)
    buf.writeBigUInt64LE(0n, phoff + 8)
    buf.writeBigUInt64LE(0x400000n, phoff + 16)
    buf.writeBigUInt64LE(0x1000n, phoff + 32)
    buf.writeBigUInt64LE(0x1000n, phoff + 40)
    const dynRaw = 0x200
    buf.writeUInt32LE(2, phoff + 56)
    buf.writeBigUInt64LE(BigInt(dynRaw), phoff + 56 + 8)
    buf.writeBigUInt64LE(BigInt(0x400000 + dynRaw), phoff + 56 + 16)
    buf.writeBigUInt64LE(48n, phoff + 56 + 32)
    buf.writeBigUInt64LE(48n, phoff + 56 + 40)
    buf.writeBigInt64LE(5n, dynRaw)
    buf.writeBigUInt64LE(BigInt(0x400000 + strRaw), dynRaw + 8)
    buf.writeBigInt64LE(10n, dynRaw + 16)
    buf.writeBigUInt64LE(BigInt(strBytes.length), dynRaw + 24)
    buf.writeBigInt64LE(0n, dynRaw + 32)
    buf.writeBigInt64LE(0n, dynRaw + 40)
  } else {
    const shoff = 0x800
    buf.writeBigUInt64LE(BigInt(shoff), 40)
    buf.writeUInt16LE(3, 60)
    const sh1 = shoff + 64
    buf.writeUInt32LE(11, sh1 + 4)
    buf.writeBigUInt64LE(0x300n, sh1 + 24)
    buf.writeBigUInt64LE(24n, sh1 + 32)
    buf.writeUInt32LE(2, sh1 + 40)
    const sh2 = shoff + 128
    buf.writeUInt32LE(3, sh2 + 4)
    buf.writeBigUInt64LE(BigInt(strRaw), sh2 + 24)
    buf.writeBigUInt64LE(BigInt(strBytes.length), sh2 + 32)
  }
  return buf
}

const makeMachO64 = ({ filetype = 2, symstr = '\0', dylib = '', segmentEnd = 0 } = {}) => {
  const buf = Buffer.alloc(4096)
  buf.writeUInt32LE(0xfeedfacf, 0)
  buf.writeUInt32LE(0x01000007, 4)
  buf.writeUInt32LE(3, 8)
  buf.writeUInt32LE(filetype, 12)
  let cmdOff = 32
  let ncmds = 0
  const strOff = 0x400
  const strBytes = Buffer.from(symstr, 'utf8')
  strBytes.copy(buf, strOff)
  buf.writeUInt32LE(0x2, cmdOff)
  buf.writeUInt32LE(24, cmdOff + 4)
  buf.writeUInt32LE(0x300, cmdOff + 8)
  buf.writeUInt32LE(1, cmdOff + 12)
  buf.writeUInt32LE(strOff, cmdOff + 16)
  buf.writeUInt32LE(strBytes.length, cmdOff + 20)
  cmdOff += 24
  ncmds += 1
  if (dylib) {
    const nameBytes = Buffer.from(`${dylib}\0`, 'utf8')
    const cmdSize = (24 + nameBytes.length + 7) & ~7
    buf.writeUInt32LE(0xc, cmdOff)
    buf.writeUInt32LE(cmdSize, cmdOff + 4)
    buf.writeUInt32LE(24, cmdOff + 8)
    nameBytes.copy(buf, cmdOff + 24)
    cmdOff += cmdSize
    ncmds += 1
  }
  if (segmentEnd) {
    buf.writeUInt32LE(0x19, cmdOff)
    buf.writeUInt32LE(72, cmdOff + 4)
    buf.writeBigUInt64LE(0x100000000n, cmdOff + 24)
    buf.writeBigUInt64LE(BigInt(segmentEnd), cmdOff + 32)
    buf.writeBigUInt64LE(BigInt(segmentEnd), cmdOff + 48)
    cmdOff += 72
    ncmds += 1
  }
  buf.writeUInt32LE(ncmds, 16)
  buf.writeUInt32LE(cmdOff - 32, 20)
  return buf
}

const makeFatMachO = slices => {
  const headerSize = (8 + slices.length * 20 + 0xfff) & ~0xfff
  let total = headerSize
  for (const slice of slices) total += slice.length
  const buf = Buffer.alloc(total)
  buf.writeUInt32BE(0xcafebabe, 0)
  buf.writeUInt32BE(slices.length, 4)
  let offset = headerSize
  for (let i = 0; i < slices.length; i += 1) {
    const entry = 8 + i * 20
    // Each entry names its slice's own CPU type and subtype.
    buf.writeUInt32BE(slices[i].readUInt32LE(4), entry)
    buf.writeUInt32BE(slices[i].readUInt32LE(8), entry + 4)
    buf.writeUInt32BE(offset, entry + 8)
    buf.writeUInt32BE(slices[i].length, entry + 12)
    slices[i].copy(buf, offset)
    offset += slices[i].length
  }
  return buf
}

test('isNodeExecutable rejects a Node file cut short, whichever part is missing (#2215)', async () => {
  const { isNodeExecutable } = await import('../scripts/node-executable.ts')
  const dir = mkdtempSync(join(tmpdir(), 'node-exec-cut-'))
  try {
    const check = (name, buf, platform) => {
      const file = join(dir, name)
      writeFileSync(file, buf, { mode: 0o755 })
      return isNodeExecutable(file, { platform })
    }
    // Each file still holds everything the check looks for; only bytes the system maps at the end are gone.
    const pe = Buffer.concat([makePe({ rsrcText: 'Node.js JavaScript Runtime' }), Buffer.alloc(4096)])
    pe.writeUInt32LE(0x1800, 0x80 + 24 + 240 + 40 + 16)
    assert.equal(check('whole.exe', pe, 'win32'), true, 'the whole PE file is accepted')
    assert.equal(check('cut.exe', pe.subarray(0, pe.length - 1), 'win32'), false, 'a PE file cut inside a section is rejected')
    // Its first section is memory only: a size, and no place in the file.
    pe.writeUInt32LE(0x10000, 0x80 + 24 + 240 + 16)
    pe.writeUInt32LE(0, 0x80 + 24 + 240 + 20)
    assert.equal(check('memory.exe', pe, 'win32'), true, 'a PE section with no place in the file is not a missing part')

    const elf = Buffer.concat([makeElf64({ type: 3, stripped: true, dynstr: '\0node_module_register\0_ZN4node5StartEiPPc\0' }), Buffer.alloc(4096)])
    elf.writeBigUInt64LE(0x2000n, 64 + 32)
    elf.writeBigUInt64LE(0x2000n, 64 + 40)
    assert.equal(check('whole-elf', elf, 'linux'), true, 'the whole ELF file is accepted')
    assert.equal(check('cut-elf', elf.subarray(0, elf.length - 1), 'linux'), false, 'an ELF file cut inside a loaded segment is rejected')
    // A third segment that is memory only: no file bytes, at an offset past the end.
    elf.writeUInt16LE(3, 56)
    elf.writeUInt32LE(1, 64 + 112)
    elf.writeBigUInt64LE(0x10000n, 64 + 112 + 8)
    elf.writeBigUInt64LE(0x410000n, 64 + 112 + 16)
    elf.writeBigUInt64LE(0x1000n, 64 + 112 + 40)
    assert.equal(check('memory-elf', elf, 'linux'), true, 'an ELF segment with no file bytes is not a missing part')

    const macho = Buffer.concat([makeMachO64({ symstr: '\0_node_module_register\0__ZN4node5StartEiPPc\0', segmentEnd: 8192 }), Buffer.alloc(4096)])
    assert.equal(check('whole-macho', macho, 'darwin'), true, 'the whole Mach-O file is accepted')
    assert.equal(check('cut-macho', macho.subarray(0, macho.length - 1), 'darwin'), false, 'a Mach-O file cut inside a segment is rejected')
    // x86_64 and x86_64h: macOS refuses a file with the same CPU twice.
    const haswell = Buffer.from(macho)
    haswell.writeUInt32LE(8, 8)
    const fat = makeFatMachO([macho, haswell])
    assert.equal(check('whole-fat', fat, 'darwin'), true, 'the whole universal file is accepted')
    assert.equal(check('cut-fat', fat.subarray(0, fat.length - 1), 'darwin'), false, 'a universal file cut in its second Node slice is rejected')

    // This computer's own Node, cut in half: a Linux build may end in symbols that no start needs.
    const size = statSync(process.execPath).size
    const own = join(dir, isWindows ? 'own-cut.exe' : 'own-cut')
    copyFileSync(process.execPath, own)
    truncateSync(own, Math.floor(size / 2))
    if (!isWindows) chmodSync(own, 0o755)
    assert.equal(isNodeExecutable(own), false, 'the running Node cut short is rejected')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('isNodeExecutable identifies Node binaries across PE, ELF, and Mach-O formats without starting them (#2215)', async () => {
  const { isNodeExecutable } = await import('../scripts/node-executable.ts')
  const dir = mkdtempSync(join(tmpdir(), 'node-exec-check-'))
  try {
    assert.equal(isNodeExecutable(process.execPath), true, 'running Node executable is accepted')
    const renamed = join(dir, isWindows ? 'node22.exe' : 'node22')
    copyFileSync(process.execPath, renamed)
    if (!isWindows) chmodSync(renamed, 0o755)
    assert.equal(isNodeExecutable(renamed), true, 'copied and renamed Node executable is accepted')

    try {
      const linked = join(dir, isWindows ? 'node-link.exe' : 'node-link')
      symlinkSync(process.execPath, linked)
      assert.equal(isNodeExecutable(linked), true, 'symlink to Node executable is accepted')
    } catch (error) {
      if (error?.code !== 'EPERM' && error?.code !== 'ENOTSUP') throw error
    }

    if (!isWindows) {
      const nonExec = join(dir, 'node-nonexec')
      copyFileSync(process.execPath, nonExec)
      chmodSync(nonExec, 0o644)
      assert.equal(isNodeExecutable(nonExec), false, 'non-executable copy on POSIX is rejected')
    }

    const systemShell = isWindows
      ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')
      : '/bin/sh'
    assert.equal(isNodeExecutable(systemShell), false, 'system shell is rejected')

    const scriptSh = join(dir, 'fake-node.sh')
    writeFileSync(scriptSh, '#!/bin/sh\necho node\n', { mode: 0o755 })
    assert.equal(isNodeExecutable(scriptSh), false, 'shell script is rejected')

    const scriptCmd = join(dir, 'fake-node.cmd')
    writeFileSync(scriptCmd, '@echo off\r\necho node\r\n')
    assert.equal(isNodeExecutable(scriptCmd), false, 'cmd script is rejected')

    const truncated = join(dir, 'truncated')
    writeFileSync(truncated, Buffer.alloc(64))
    assert.equal(isNodeExecutable(truncated), false, 'small file is rejected')
    assert.equal(isNodeExecutable(dir), false, 'directory is rejected')
    assert.equal(isNodeExecutable(join(dir, 'missing')), false, 'missing path is rejected')

    const writeTmp = (name, buf) => {
      const file = join(dir, name)
      writeFileSync(file, buf, { mode: 0o755 })
      return file
    }

    assert.equal(isNodeExecutable(writeTmp('pe-rsrc.exe', makePe({ rsrcText: 'Node.js JavaScript Runtime' })), { platform: 'win32' }), true)
    assert.equal(isNodeExecutable(writeTmp('pe-exp.exe', makePe({ exportNames: ['node_module_register', '?Start@node@@YAHHPEAPEAD@Z'] })), { platform: 'win32' }), true)
    assert.equal(isNodeExecutable(writeTmp('pe-imp.exe', makePe({ importDll: 'libnode.dll' })), { platform: 'win32' }), true)
    assert.equal(isNodeExecutable(writeTmp('pe-dll.dll', makePe({ characteristics: 0x2022, rsrcText: 'Node.js JavaScript Runtime' })), { platform: 'win32' }), false)
    assert.equal(isNodeExecutable(writeTmp('pe-other.exe', makePe({ exportNames: ['napi_module_register'] })), { platform: 'win32' }), false)
    const corruptPe = Buffer.alloc(4096)
    corruptPe.write('MZ', 0, 'latin1')
    corruptPe.writeUInt32LE(0xffffff00, 0x3c)
    assert.equal(isNodeExecutable(writeTmp('pe-corrupt.exe', corruptPe), { platform: 'win32' }), false)

    assert.equal(isNodeExecutable(writeTmp('elf-pie', makeElf64({ type: 3, dynstr: '\0node_module_register\0_ZN4node5StartEiPPc\0' })), { platform: 'linux' }), true)
    assert.equal(isNodeExecutable(writeTmp('elf-libnode', makeElf64({ type: 2, dynstr: '\0libnode.so.115\0_ZN4node5StartEiPPc\0' })), { platform: 'linux' }), true)
    assert.equal(isNodeExecutable(writeTmp('elf-stripped', makeElf64({ type: 3, stripped: true, dynstr: '\0node_module_register\0_ZN4node5StartEiPPc\0' })), { platform: 'linux' }), true)
    assert.equal(isNodeExecutable(writeTmp('elf-so.so', makeElf64({ type: 3, entry: 0n, dynstr: '\0node_module_register\0_ZN4node5StartEiPPc\0' })), { platform: 'linux' }), false)
    assert.equal(isNodeExecutable(writeTmp('elf-other', makeElf64({ type: 3, dynstr: '\0napi_module_register\0' })), { platform: 'linux' }), false)
    const corruptElf = Buffer.alloc(4096)
    corruptElf.write('\x7fELF', 0, 'latin1')
    corruptElf[4] = 2
    corruptElf[5] = 1
    corruptElf.writeUInt16LE(3, 16)
    corruptElf.writeBigUInt64LE(0xffffffffn, 40)
    assert.equal(isNodeExecutable(writeTmp('elf-corrupt', corruptElf), { platform: 'linux' }), false)

    assert.equal(isNodeExecutable(writeTmp('macho-exec', makeMachO64({ filetype: 2, symstr: '\0_node_module_register\0__ZN4node5StartEiPPc\0' })), { platform: 'darwin' }), true)
    assert.equal(isNodeExecutable(writeTmp('macho-dylib-ref', makeMachO64({ filetype: 2, dylib: '/opt/homebrew/opt/node/lib/libnode.127.dylib', symstr: '\0__ZN4node5StartEiPPc\0' })), { platform: 'darwin' }), true)
    assert.equal(isNodeExecutable(writeTmp('macho-fat', makeFatMachO([
      makeMachO64({ filetype: 2, symstr: '\0_other_symbol\0' }),
      makeMachO64({ filetype: 2, symstr: '\0_node_module_register\0__ZN4node5StartEiPPc\0' }),
    ])), { platform: 'darwin' }), true)
    assert.equal(isNodeExecutable(writeTmp('macho-dylib.dylib', makeMachO64({ filetype: 6, symstr: '\0_node_module_register\0__ZN4node5StartEiPPc\0' })), { platform: 'darwin' }), false)
    assert.equal(isNodeExecutable(writeTmp('macho-other', makeMachO64({ filetype: 2, symstr: '\0_napi_module_register\0' })), { platform: 'darwin' }), false)
    const corruptMachO = Buffer.alloc(4096)
    corruptMachO.writeUInt32LE(0xfeedfacf, 0)
    corruptMachO.writeUInt32LE(2, 12)
    corruptMachO.writeUInt32LE(99, 16)
    corruptMachO.writeUInt32LE(0x00100000, 20)
    assert.equal(isNodeExecutable(writeTmp('macho-corrupt', corruptMachO), { platform: 'darwin' }), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
