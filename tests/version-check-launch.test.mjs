// The daily version check in a real page server, started the way a person's command starts it (#2619). The check itself is
// tested in tests/version-check.test.mjs.
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { BOARD_SCRIPT } from '../hooks/board-script.ts'
import { guarded, guardHost, launchHome, registryStub, start } from './helpers/launch-kit.mjs'

const LAUNCH = ['--serve', '--no-open', '--no-codex-send']
const CHILD = ['--serve-child', '--no-codex-send']
// Every wait below ends with something the program does. This ends a test whose program never does it.
const options = { timeout: 90_000 }

// A guard host, a registry and a home of the test's own, all of them there before the first program starts. Whatever fails,
// the programs are ended first and each of the others is still cleaned up.
const world = async (t, waits) => {
  const steps = []
  t.after(async () => {
    const failed = []
    for (const step of steps) try { await step() } catch (error) { failed.push(error.message) }
    if (failed.length > 0) throw new Error(failed.join('\n'))
  })
  const host = await guardHost(waits), started = []
  steps.push(() => { for (const { child } of started) child.kill('SIGKILL') }, () => host.close(), () => Promise.all(started.map(({ ended }) => ended)))
  const registry = await registryStub()
  steps.push(() => registry.close())
  const home = launchHome(BOARD_SCRIPT)
  steps.push(() => home.remove())
  const env = guarded(home.env, [host.address], registry.url)
  const node = (args, options) => { const program = start(args, { cwd: home.root, env, ...options }); started.push(program); return program }
  return { host, registry, home, env, node, run: (args, extra) => node([home.script, ...args], { env: { ...env, ...extra } }) }
}

// Reads the board as an open page does. The server starts its check before it answers, and the check writes its record before
// it asks, so the record is there now or this read started no check.
const readBoard = async address => {
  const url = new URL(address)
  const answer = await fetch(new URL('/api/board', url), { headers: { 'x-board-token': url.searchParams.get('t'), 'x-board-page': 'p-synthetic' } })
  assert.equal(answer.status, 200, await answer.text())
}
const checkEnded = async home => { while (home.isChecking()) await pause(20) }

test('a page server that the board command starts asks the registry once when a page reads the board (#2619)', options, async t => {
  const { host, registry, home, run } = await world(t)
  const launched = await run(LAUNCH).ended
  assert.equal(launched.code, 0, launched.error?.message ?? launched.err)
  const server = await host.withArgument('--serve-child')
  // The two places the command starts it from: with a ready file on Windows, else without.
  assert.deepEqual([server.args.includes('--version-check'), server.args.includes('--ready-file')], [true, process.platform === 'win32'])
  assert.equal(existsSync(home.record), false, 'no page has read the board yet')
  const { url } = JSON.parse(readFileSync(home.address, 'utf8'))
  const record = () => JSON.parse(readFileSync(home.record, 'utf8'))
  await readBoard(url)
  await checkEnded(home)
  const first = record()
  assert.equal(first.latest, '999.0.0')
  // A check of its own would write the time it began before the board answers this read.
  await readBoard(url)
  assert.deepEqual(record(), first)
  assert.deepEqual([registry.urls, host.outside], [['/@wenyuchiou%2fagent-board/latest'], []])
})

test('a page server started without the switch, or by a test that names its process, asks nothing (#2619)', options, async t => {
  for (const [args, extra, isAsked] of [
    [[], {}, false],
    [['--version-check'], { AGENT_BOARD_TEST_PID: String(process.pid) }, false],
    // The same read of the board does start the check of a server that has the switch.
    [['--version-check'], {}, true],
  ]) await t.test(`${args.join('') || 'no switch'}, ${Object.keys(extra).join('') || 'no process named'}`, async t => {
    const { host, registry, home, run } = await world(t)
    await readBoard(await run([...CHILD, ...args], extra).line)
    assert.equal(existsSync(home.record), isAsked)
    await checkEnded(home)
    assert.deepEqual([registry.urls.length, host.outside], [isAsked ? 1 : 0, []])
  })
})

// The stand-in for a test process that is killed: it starts the board command as the test above does, and holds its programs
// the same way. The test holds them too, and the stand-in, so it sees each one end. The stand-in gives the command less time than
// it has itself, so it is still there to end a command that hangs.
const TESTER = `
import { guardHost, start } from ${JSON.stringify(new URL('./helpers/launch-kit.mjs', import.meta.url))}
const { LAUNCH_GUARD } = process.env
const host = await guardHost()
try {
  const { code, error, err } = await start(JSON.parse(process.argv[1]), { env: { ...process.env, LAUNCH_GUARD: \`\${host.address},\${LAUNCH_GUARD}\` } }, 60_000).ended
  process.stdout.write(\`launched \${error?.message ?? (code === 0 ? code : code + ' ' + err)}\\n\`)
} finally {
  await new Promise(() => {}) // killed here, before its cleanup has ended anything
}
`
for (const [moment, argument] of [['when the command starts', '--serve'], ['when the page server starts', '--serve-child'], ['in its finally, with the page open', undefined]]) {
  test(`every program ends when the test process is killed ${moment} (#2619)`, options, async t => {
    const { host, home, node } = await world(t, args => args.includes(argument))
    const tester = node(['--input-type=module', '-e', TESTER, JSON.stringify([home.script, ...LAUNCH])])
    if (argument === undefined) {
      assert.equal(await tester.line, 'launched 0')
      await readBoard(JSON.parse(readFileSync(home.address, 'utf8')).url)
    } else {
      // Held at its first line until the test process is gone. A line of the tester's before that says what went wrong.
      const said = await Promise.race([host.withArgument(argument).then(() => 'held'), tester.line])
      assert.equal(said, 'held')
      assert.equal(existsSync(home.address), false)
    }
    tester.child.kill('SIGKILL')
    await tester.ended
    await Promise.all(host.programs.map(({ gone }) => gone))
    const kinds = host.programs.map(({ args }) => ['--serve-child', '--serve'].find(one => args.includes(one)) ?? 'tester')
    // Once the command got that far there is a page server, or a second one when the first could not start; a server that was
    // only starting has no address.
    assert.deepEqual([...new Set(kinds)], ['tester', '--serve', ...(argument === '--serve' ? [] : ['--serve-child'])])
    assert.equal(existsSync(home.address), argument === undefined)
  })
}

test('no program starts without a test process to hold on to and a registry on this computer (#2619, #2620)', options, async t => {
  const { env, host, node } = await world(t)
  const [port, key, answer] = host.address.split(':'), wrong = '0'.repeat(32)
  const gone = await guardHost()
  await gone.close()
  for (const change of [
    { LAUNCH_GUARD: undefined },
    { LAUNCH_GUARD: '' },
    { LAUNCH_GUARD: gone.address },
    { LAUNCH_GUARD: `${port}:${wrong}:${answer}` },
    { LAUNCH_GUARD: `${port}:${key}:${wrong}` },
    { npm_config_registry: undefined },
    { npm_config_registry: 'https://registry.npmjs.org' },
    { npm_config_registry: 'http://127.0.0.1.example.invalid' },
    { npm_config_registry: 'http://127.0.0.1:65536' },
    // An address to a URL reader, and none to the version check, which then asks npm.
    { npm_config_registry: ` ${env.npm_config_registry}` },
  ]) {
    const { out, code, error } = await node(['-e', 'process.stdout.write("ran")'], { env: { ...env, ...change } }).ended
    assert.deepEqual([out, code === 0, error], ['', false, undefined], JSON.stringify(change))
  }
  const { out, code, err } = await node(['-e', 'process.stdout.write("ran")']).ended
  assert.deepEqual([out, code], ['ran', 0], err)
})

test('a program that asks another computer is stopped before the connection (#2620)', options, async t => {
  const { host, node } = await world(t)
  for (const address of ['http://one.example.invalid', 'https://two.example.invalid']) {
    const { out, code, error } = await node(['-e', `fetch(${JSON.stringify(address)}).catch(error => { process.stdout.write(String(error.cause?.message ?? error.message)) }); setInterval(() => {}, 1000)`]).ended
    assert.deepEqual([/ENOTFOUND|EAI_AGAIN/.test(out), code === 0, error], [false, false, undefined], out)
  }
  assert.deepEqual(host.outside, ['one.example.invalid', 'two.example.invalid'])
})

test('a program that cannot start fails the wait at once and leaves nothing (#2621)', options, async t => {
  const { host, home, node } = await world(t)
  const { line, ended } = node([home.script, ...CHILD], { cwd: `${home.root}-missing` })
  await assert.rejects(line, { code: 'ENOENT' })
  assert.equal((await ended).error.code, 'ENOENT')
  assert.deepEqual(host.programs, [])
})
