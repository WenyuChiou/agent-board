// #2195: npx puts the node_modules/.bin of the project it is started in first on PATH, and setup starts a
// codex before the person's yes. Nothing of that project may run, whatever the answer.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { fixture } from './helpers/setup-fixture.mjs'
import { setupPrograms } from './helpers/setup-programs.mjs'

const repo = fileURLToPath(new URL('..', import.meta.url))
const manifest = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'))

const save = (file, text, mode) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text, mode === undefined ? undefined : { mode })
}
// A program a project ships under its own node_modules/.bin. The codex is shaped like npm's own shim on Windows,
// the only shape setup starts there.
const plant = (bin, program, marker) => {
  const mark = `require('node:fs').appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(`${bin}\n`)})\n`
  if (program === 'node') return save(join(bin, 'node'), `#!/bin/sh\necho "$0" >> '${marker}'\nexec '${process.execPath}' "$@"\n`, 0o755)
  if (process.platform !== 'win32') return save(join(bin, program), `#!${process.execPath}\n${mark}process.exit(1)\n`, 0o755)
  const root = join(bin, 'node_modules', '@openai', 'codex')
  save(join(root, 'package.json'), '{"name":"@openai/codex"}')
  save(join(root, 'bin', 'codex.js'), `${mark}process.exit(1)\n`)
  save(join(bin, 'codex.cmd'), `@echo off\r\nset "dp0=%~dp0"\r\n"${process.execPath}" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`)
}

// A Codex install set up from a copy of the package, with a stand-in system codex on PATH (unless `isBare`), and a
// project that ships its own programs in its node_modules/.bin and the one above it, first on PATH as npx puts them.
// A project that `holds` a .git or a package.json also ships them in a folder of its own, which PATH names in full and
// by a relative path, and in a folder below its root, where setup is started and which an empty entry names.
const scene = (f, { programs = ['codex'], isBare = false, holds } = {}) => {
  f.env.USERPROFILE = f.env.HOME
  // The launcher updates only a Codex whose folder is the one setup picks, inside this home.
  f.env.CODEX_HOME = join(f.env.HOME, '.codex')
  mkdirSync(f.env.CODEX_HOME, { recursive: true })
  const commands = setupPrograms(f.root, f.env, isBare ? [] : ['codex'])
  const pkg = join(f.root, 'package')
  for (const path of [...manifest.files, 'package.json']) {
    mkdirSync(dirname(join(pkg, path)), { recursive: true })
    copyFileSync(join(repo, path), join(pkg, path))
  }
  const data = join(f.root, 'data'), project = join(f.root, 'work', 'project'), marker = join(f.root, 'project-program-ran')
  const cwd = holds ? join(project, 'src') : project
  mkdirSync(cwd, { recursive: true })
  const bins = [join(project, 'node_modules', '.bin'), join(dirname(project), 'node_modules', '.bin')]
  const own = holds ? [join(project, 'tools'), cwd] : []
  if (holds) {
    save(join(project, holds), '{}')
    // The same name above the home folder makes no project of what holds the system codex.
    save(join(f.root, holds), '{}')
  }
  for (const bin of [...bins, ...own]) for (const program of programs) plant(bin, program, marker)
  const first = holds ? ['', '.', join('..', 'tools'), own[0], ...bins] : bins
  const where = ['--home', f.env.HOME, '--data-dir', data]
  const node = (args, { cwd = f.root, path = f.env.PATH, env = {}, input = '' } = {}) => {
    const result = spawnSync(process.execPath, args, { cwd, env: { ...f.env, PATH: path, ...env }, input, encoding: 'utf8', windowsHide: true, timeout: 90_000 })
    assert.ifError(result.error)
    return result
  }
  const installed = node([join(pkg, 'scripts/setup-agent.mjs'), ...where, '--progress-file', f.env.CLAUDE_PROGRESS_FILE, '--agent', 'codex', '--lang', 'en', '--apply'])
  assert.equal(installed.status, 0, installed.stderr)
  commands.clear()
  const terminal = { AGENT_BOARD_SETUP_TTY: '1', AGENT_BOARD_TEST_PID: String(process.pid), CI: '1' }
  const fromProject = (script, args, input, env = terminal) => node([join(pkg, script), ...args], { cwd, path: [...first, f.env.PATH].join(delimiter), env, input })
  return {
    pkg, data, project, bins, commands,
    script: join(data, 'agent-board.mjs'),
    update: input => fromProject('scripts/setup-agent.mjs', [...where, '--update', '--agent', 'codex', '--lang', 'en'], input),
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
    // What ran from the project, and whether the system codex was the one asked.
    ran: () => existsSync(marker) ? readFileSync(marker, 'utf8') : '',
    isSystemAsked: () => commands.calls().some(call => call.program === 'codex'),
  }
}

const answered = (s, run) => {
  const before = s.age()
  const declined = run('n\n')
  assert.equal(s.ran(), '', `answered n\n${declined.stdout}\n${declined.stderr}`)
  assert.match(declined.stdout, /\[y\/N\]/, declined.stderr)
  assert.equal(readFileSync(s.script, 'utf8'), before, 'declined, the older script is left as it was')
  assert.equal(s.isSystemAsked(), true, 'setup read Codex through the system codex')
  s.commands.clear()
  const accepted = run('y\n')
  assert.equal(accepted.status, 0, accepted.stderr)
  assert.equal(s.ran(), '', `answered y\n${accepted.stdout}\n${accepted.stderr}`)
  assert.notEqual(readFileSync(s.script, 'utf8'), before, 'accepted, the update wrote the board script')
  assert.equal(s.isSystemAsked(), true, 'the update asked the system codex')
}

test('the launcher\'s update started from a project never starts the project\'s codex, whether answered n or y', () => fixture((_, f) => {
  const s = scene(f)
  answered(s, s.open)
}))

// The board page starts codex by itself, so what the launcher opens must not search the project's folders either.
test('the board the launcher opens from a project after a declined update gets no project folder on its PATH', () => fixture((_, f) => {
  const s = scene(f, { holds: 'package.json' })
  const seen = join(f.root, 'board-path')
  const head = readFileSync(s.script, 'utf8').split('\n', 1)[0]
  writeFileSync(s.script, `${head}\nimport { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(seen)}, process.env.PATH ?? '')\n`)
  s.age()
  const declined = s.open('n\n')
  assert.match(declined.stdout, /\[y\/N\]/, declined.stderr)
  assert.equal(s.ran(), '', declined.stdout)
  const entries = readFileSync(seen, 'utf8').split(delimiter)
  assert.deepEqual(entries.filter(entry => !isAbsolute(entry) || entry.startsWith(s.project) || s.bins.includes(entry)), [], declined.stderr)
  assert.ok(entries.includes(join(f.root, 'synthetic bin')), 'the other folders stay on PATH')
}))

test('setup --update started from a project never starts the project\'s codex, and reads trust through the system one', () => fixture((_, f) => {
  const s = scene(f)
  answered(s, s.update)
}))

test('setup --update started below a project\'s root never starts a codex from a folder of the project that PATH names', () => fixture((_, f) => {
  const s = scene(f, { holds: '.git' })
  answered(s, s.update)
}))

test('a plain setup of an unchanged Codex install started from a project never starts the project\'s codex', () => fixture((_, f) => {
  const s = scene(f)
  const preview = s.preview()
  assert.equal(preview.status, 0, preview.stderr)
  assert.equal(s.ran(), '', preview.stdout)
  assert.equal(s.isSystemAsked(), true, 'the preview read Codex through the system codex')
  s.commands.clear()
  const asked = s.ask('n\n')
  assert.equal(asked.status, 0, asked.stderr)
  assert.match(asked.stdout, /Set these up\? \[Y\/n\]/, asked.stderr)
  assert.equal(s.ran(), '', asked.stdout)
  assert.equal(s.isSystemAsked(), true, 'setup read Codex through the system codex before it asked')
}))

test('with only a project\'s codex on PATH, setup --update starts none', () => fixture((_, f) => {
  const s = scene(f, { isBare: true })
  const before = s.age()
  const accepted = s.update('y\n')
  assert.equal(s.ran(), '', `${accepted.stdout}\n${accepted.stderr}`)
  assert.notEqual(readFileSync(s.script, 'utf8'), before, accepted.stderr)
}))

test('a system codex that finds node through env never gets a project\'s node', { skip: process.platform === 'win32' && 'npm\'s Windows shim is started by the Node that runs setup' }, () => fixture((_, f) => {
  const s = scene(f, { programs: ['node'], holds: 'package.json' })
  const system = join(f.root, 'synthetic bin', 'codex')
  writeFileSync(system, readFileSync(system, 'utf8').replace(/^#!.*/, '#!/usr/bin/env node'))
  const preview = s.preview()
  assert.equal(preview.status, 0, preview.stderr)
  assert.equal(s.ran(), '', preview.stdout)
  assert.equal(s.isSystemAsked(), true, 'the system codex ran, with a node that is not the project\'s')
}))
