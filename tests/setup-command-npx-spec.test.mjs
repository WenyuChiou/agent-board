import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { bundleFromDir } from '../scripts/bundle-text.mjs'
import { fixture, fixtureAsync, runNode } from './helpers/setup-fixture.mjs'

// #2563: a command setup prints keeps what the person ran, so `npx @wenyuchiou/agent-board@next setup` prints commands that
// run the version they previewed. npx records the words it was given in its cache folder (`_npx/<hash>/package.json`).
const source = fileURLToPath(new URL('..', import.meta.url))
const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
const name = manifest.name

// The package as npx lays it out, or as a plain folder: the files npm packs, with the version `version`.
// `folderOf` is an npm before 11.2.0: no `_npx` record, only the folder's name (libnpmexec: 16 hex digits of a sha512 of the words typed).
const installPackage = (folder, { version = manifest.version, typed, folderOf } = {}) => {
  const hash = folderOf ? createHash('sha512').update(folderOf).digest('hex').slice(0, 16) : 'a1b2c3d4e5f60718'
  const pkg = typed || folderOf ? join(folder, '_npx', hash, 'node_modules', ...name.split('/')) : join(folder, 'plain', ...name.split('/'))
  mkdirSync(pkg, { recursive: true })
  for (const file of manifest.files) {
    mkdirSync(dirname(join(pkg, file)), { recursive: true })
    cpSync(join(source, file), join(pkg, file))
  }
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ ...manifest, version }))
  if (typed || folderOf) writeFileSync(join(pkg, '..', '..', '..', 'package.json'), JSON.stringify({ dependencies: { [name]: `^${version}` }, ...(typed ? { _npx: { packages: typed } } : {}) }))
  return join(pkg, 'bin', 'agent-board.mjs')
}
const launch = (entry, f, words, lang = 'en') => {
  const result = spawnSync(process.execPath, [entry, ...words, '--lang', lang, '--home', f.env.HOME, '--data-dir', join(f.root, 'data'), '--progress-file', f.env.CLAUDE_PROGRESS_FILE], { env: f.env, encoding: 'utf8', windowsHide: true, timeout: 30_000 })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}
// Every command a person is told to run through npx, as the words after `npx `.
const npxWords = said => said.split(/\r?\n/).flatMap(line => [...line.matchAll(/npx (\S+)/g)].map(one => one[1]))

test('commands the setup preview prints keep the tag the person ran, in every language (#2563)', () => fixture((unused, f) => {
  const entry = installPackage(f.root, { typed: [`${name}@next`] })
  for (const lang of ['en', 'zh-TW', 'zh-CN']) {
    const said = launch(entry, f, ['setup', '--agent', 'codex'], lang)
    assert.match(said, new RegExp(`npx ${name}@next setup .*--agent codex --apply`), said)
    assert.match(said, new RegExp(`npx ${name}@next --home`), said)
    const words = npxWords(said)
    assert.ok(words.length >= 2, said)
    assert.deepEqual([...new Set(words)], [`${name}@next`], said)
  }
}))

test('apply and remove keep the tag the person ran (#2563)', () => fixture((unused, f) => {
  const entry = installPackage(f.root, { typed: [`${name}@next`] })
  const applied = launch(entry, f, ['setup', '--agent', 'codex', '--apply'])
  assert.deepEqual([...new Set(npxWords(applied))], [`${name}@next`], applied)
  const preview = launch(entry, f, ['remove', '--agent', 'codex'])
  assert.match(preview, new RegExp(`Apply this removal: npx ${name}@next remove .*--agent codex --apply`), preview)
  const removed = launch(entry, f, ['remove', '--agent', 'codex', '--apply'])
  assert.deepEqual([...new Set(npxWords(removed))], [`${name}@next`], removed)
  for (const [lang, words] of [['zh-TW', ['setup', '--agent', 'codex', '--apply']], ['zh-CN', ['remove', '--agent', 'codex']]]) {
    const said = launch(entry, f, words, lang)
    assert.deepEqual([...new Set(npxWords(said))], [`${name}@next`], said)
  }
}))

test('a plain npx run keeps its bare name, and a version the person typed stays as typed (#2563)', () => fixture((unused, f) => {
  const bare = launch(installPackage(f.root, { typed: [name] }), f, ['setup', '--agent', 'codex'])
  assert.deepEqual([...new Set(npxWords(bare))], [name], bare)
  const exact = launch(installPackage(f.root, { typed: [`${name}@0.24.2`] }), f, ['setup', '--agent', 'codex'])
  assert.deepEqual([...new Set(npxWords(exact))], [`${name}@0.24.2`], exact)
}))

test('with no npx record a stable version is never written into a command, a pre-release names itself, and a record that is not this package is not used (#2563)', () => fixture((unused, f) => {
  const stable = launch(installPackage(f.root, { version: '0.26.0' }), f, ['setup', '--agent', 'codex'])
  assert.deepEqual([...new Set(npxWords(stable))], [name], stable)
  const pre = launch(installPackage(f.root, { version: '0.27.0-beta.1' }), f, ['setup', '--agent', 'codex'])
  assert.deepEqual([...new Set(npxWords(pre))], [`${name}@0.27.0-beta.1`], pre)
  for (const typed of [[`${name}@>=0.25 <0.27`], ['file:../pack/agent-board-0.26.0.tgz'], [`${name}-other@next`], []]) {
    const said = launch(installPackage(f.root, { typed }), f, ['setup', '--agent', 'codex'])
    assert.deepEqual([...new Set(npxWords(said))], [name], `${JSON.stringify(typed)}\n${said}`)
  }
}))

// The older-board notice (and the update setup starts) names what the person typed, not the running version (#2563).
test('the older-board update notice keeps the tag the person ran, and with no npx record pins the running version (#2563)', () => fixture((unused, f) => {
  const notice = (typed, lang = 'en') => {
    const entry = installPackage(f.root, { typed })
    const pkg = join(dirname(entry), '..')
    const data = join(f.root, 'data')
    mkdirSync(data, { recursive: true })
    writeFileSync(join(data, 'install-codex.json'), '{}')
    const text = `globalThis.AGENT_BOARD = ${JSON.stringify({ codexRoot: data, lang })}\n${bundleFromDir(pkg)}\n// older`
    writeFileSync(join(data, 'agent-board.mjs'), text)
    const digest = createHash('sha256').update(text.slice(text.indexOf('\n') + 1)).digest('hex')
    writeFileSync(join(pkg, 'hooks', 'released.ts'), `export const RELEASED = [{ version: '0.0.1', board: ['${digest}'] }]\n`)
    const result = spawnSync(process.execPath, [entry, '--json', '--data-dir', data, '--lang', lang], { env: { ...f.env, AGENT_BOARD_TEST_PID: String(process.pid) }, encoding: 'utf8', windowsHide: true, timeout: 30_000 })
    assert.ifError(result.error)
    assert.match(result.stderr, /is from 0\.0\.1\. To update it, run this in a terminal and answer y if it asks: /, result.stderr)
    return result.stderr
  }
  assert.deepEqual([...new Set(npxWords(notice([`${name}@next`])))], [`${name}@next`])
  assert.deepEqual([...new Set(npxWords(notice([name])))], [name])
  assert.deepEqual([...new Set(npxWords(notice(undefined)))], [`${name}@${manifest.version}`])
}))

// npm before 11.2.0 writes no `_npx` record (#2563): the folder's name, the hash of what was typed, says which words it was.
// The runs go side by side so the file stays inside its time budget.
test('with no `_npx` record the cache folder name tells the tag the person ran, and a name no typed words give is not used (#2563)', () => fixtureAsync(async (unused, f) => {
  const said = async (folderOf, i) => {
    const entry = installPackage(join(f.root, `old-${i}`), { version: '0.26.0', folderOf })
    const result = await runNode([entry, 'setup', '--agent', 'codex', '--lang', 'en', '--home', f.env.HOME, '--data-dir', join(f.root, `data-${i}`), '--progress-file', f.env.CLAUDE_PROGRESS_FILE], { env: f.env })
    assert.equal(result.status, 0, result.stderr)
    return [...new Set(npxWords(result.stdout))]
  }
  // A folder made for other words (here a range) matches none of the likely ones: today's answer stays.
  const cases = [[`${name}@next`, `${name}@next`], [`${name}@0.26.0`, `${name}@0.26.0`], [`${name}@>=0.25 <0.27`, name]]
  const got = await Promise.all(cases.map(([typed], i) => said(typed, i)))
  assert.deepEqual(got, cases.map(([, expected]) => [expected]))
}))
