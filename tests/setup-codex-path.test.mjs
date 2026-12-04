// #2195, #2209: npx puts the node_modules/.bin of the project it is started in first on PATH. Setup starts no program but
// its own Node scripts before the person's yes; after it, only one Codex, from the data folder, with a PATH built for it.
// Nothing of the project may run, whatever the answer. Each test is one row of the pull request's case table.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fixture } from './helpers/setup-fixture.mjs'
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
  f.env.CODEX_HOME = join(f.env.HOME, '.codex')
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
    preview: () => fromProject('scripts/setup-agent.mjs', [...where, '--agent', 'codex', '--lang', 'en'], '', {}),
    ask: input => fromProject('scripts/setup-agent.mjs', [...where, '--agent', 'codex', '--lang', 'en'], input),
    // The launcher sees a terminal only here; setup has its own test seam.
    open: input => {
      const preload = join(f.root, 'terminal.cjs')
      save(preload, `if (/[\\\\/]bin[\\\\/]agent-board\\.mjs$/.test(process.argv[1] || '')) { process.stdin.isTTY = true; process.stdout.isTTY = true }\n`)
      return fromProject('bin/agent-board.mjs', ['--data-dir', data, '--print', '--lang', 'en'], input, { ...terminal, NODE_OPTIONS: `--require ${JSON.stringify(preload)}` })
    },
    // The board script an earlier release wrote and recorded as setup's own, so an update has something to ask about.
    age: () => {
      rmSync(starts, { force: true })
      const script = join(data, 'agent-board.mjs'), record = join(data, 'install-codex.json')
      const text = `${readFileSync(script, 'utf8')}\n// older\n`
      writeFileSync(script, text)
      const owned = JSON.parse(readFileSync(record, 'utf8'))
      for (const file of Object.keys(owned.files)) if (resolve(file) === resolve(script)) owned.files[file] = createHash('sha256').update(text).digest('hex')
      delete owned.version
      writeFileSync(record, `${JSON.stringify(owned, null, 2)}\n`)
      writeFileSync(join(pkg, 'hooks/released.ts'), `export const RELEASED = [{ version: '0.0.1', board: ['${createHash('sha256').update(text.slice(text.indexOf('\n') + 1)).digest('hex')}'] }]\n`)
      return text
    },
    // What ran from the project, and each start of the system codex: the folder it ran in and the PATH it had.
    ran: () => existsSync(marker) ? readFileSync(marker, 'utf8') : '',
    started: () => existsSync(starts) ? readFileSync(starts, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) : [],
    isTrusted: () => existsSync(join(f.env.CODEX_HOME, 'synthetic-trust.json')),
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
  assert.notEqual(readFileSync(s.script, 'utf8'), before, accepted.stderr)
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

test('a codex the person named starts only after the yes, from the data folder', () => fixture((_, f) => {
  const s = scene(f)
  answered(s, s.named)
}))

test('an unchanged install whose receipt matches asks for no approval and starts no codex', { skip: 'needs the receipt of #2212, which is not built here' }, () => {})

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

test('the board opened after a declined update starts no program of the project', () => fixture((_, f) => {
  const s = scene(f)
  // The pieces of the board that find and start Codex, which the board the launcher opens reaches.
  const url = file => JSON.stringify(pathToFileURL(join(repo, file)).href)
  const head = readFileSync(s.script, 'utf8').split('\n', 1)[0]
  writeFileSync(s.script, `${head}
import { resolveCodexExecutable } from ${url('scripts/codex-receiver.mjs')}
import { isUnderWorkingFolder, useCodexFolder } from ${url('scripts/setup-discovery.mjs')}
import { readCodexVersion } from ${url('scripts/codex-host.ts')}
useCodexFolder(${JSON.stringify(s.data)})
await readCodexVersion(resolveCodexExecutable({ isRefused: isUnderWorkingFolder }))
`)
  s.age()
  const declined = s.open('n\n')
  assert.match(declined.stdout, /\[y\/N\]/, declined.stderr)
  assert.equal(s.ran(), '', `${declined.stdout}\n${declined.stderr}`)
  fromDataFolder(s, s.started())
}))
