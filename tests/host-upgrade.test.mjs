import { codexHomes } from './helpers/codex-env.mjs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { delimiter, dirname, join, resolve } from 'node:path'
import { registerHooks } from 'node:module'
import { after, test as nodeTest } from 'node:test'
import assert from 'node:assert/strict'
import { agents, apply, assertBlocks, assertRepeat, assertWaiting, board, checked, cleanup, fixture, insideHome, questionOf, repeatApply, report, repoRoot, run, setup, setupOrder, snapshot, tempFolder } from './e2e/lib/host-journey.mjs'
import { spawnIsolated } from './e2e/lib/spawn.mjs'
import { newestUse, newUses } from '../scripts/setup-discovery.mjs'
import { EN } from '../hooks/strings-en.ts'
import { readPrintedLink, wordingsOf } from './helpers/printed-link.mjs'
import { partTest } from '../scripts/ci-impact.mjs'

// Whole, this file weighed 182.9 s and left one Windows board part at 394.8-438.8 s of its 480 s (#1912).
const test = partTest(nodeTest)

const settingsLoader = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(new URL('../hooks/', import.meta.url).href) && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return nextResolve(`${specifier}.ts`, context)
    return nextResolve(specifier, context)
  },
})
const { settingsPanel } = await import('../hooks/page-settings.ts')
settingsLoader.deregister()

// The upgrade journey of #466. It reads the 0.24.0 files from the release tag, so it stays in
// the board group, whose CI job fetches the tags; the other host journeys are in tests/e2e/.
after(cleanup)

// One extraction per release tag, shared by every test that upgrades from it: the old setup
// runs from the extracted folder and writes into the fixture's own home, so the folder is
// unchanged after a run and sharing it saves an extraction per test (#1303). The tag check
// still runs for each test, so a missing tag skips that test.
const sharedFolders = new Map()
const sharedRelease = (t, tag, label) => {
  const available = spawnSync('git', ['-C', repoRoot, 'cat-file', '-e', `${tag}^{commit}`], { encoding: 'utf8', windowsHide: true })
  assert.ifError(available.error)
  if (available.status !== 0) {
    assert.ok(!process.env.CI, `${tag} is missing in CI; the board job fetches the whole history with its tags`)
    t.skip(`${tag} is missing locally; run git fetch --tags to run this journey`)
    return null
  }
  if (sharedFolders.has(tag)) return sharedFolders.get(tag)
  const folder = tempFolder()
  const archive = spawnSync('git', ['-C', repoRoot, 'archive', '--format=tar', tag, 'scripts', 'hooks', 'bin', 'package.json'], { maxBuffer: 64 * 1024 * 1024, windowsHide: true })
  checked(archive, `archive ${label}`)
  checked(spawnSync('tar', ['-x', '-f', '-'], { cwd: folder, input: archive.stdout, encoding: 'utf8', windowsHide: true }), `extract ${label}`)
  sharedFolders.set(tag, folder)
  return folder
}

test('an upgrade from 0.24.0 in the same home keeps every listed agent\'s card and reports no change on a second apply', async t => {
  const tag = 'agent-board--v0.24.0'
  const oldFolder = sharedRelease(t, tag, '0.24.0')
  if (!oldFolder) return
  const f = fixture(Object.values(agents).filter(agent => agent.id).map(agent => agent.sign))
  await apply(f, setupOrder, oldFolder)
  for (const id of setupOrder) await report(f, id, 'waiting')
  const plan = await apply(f, setupOrder)
  assert.ok(plan.plans.some(target => target.changes.some(change => resolve(change.file) === resolve(f.script) && change.action === 'update')), 'upgrade updates the shared board script')
  const text = await board(f, '--chat')
  for (const id of setupOrder) assertWaiting(text, id)
  await report(f, 'codex', 'waiting')
  assertBlocks(f, setupOrder)
  assertRepeat(await repeatApply(f), setupOrder)
})

// The upgrade journey of #877: 0.24.3 renames the board command to /agent-board and rewrites every
// agent's command and skill files, and the owner's rule is that an update never breaks the board.
// The home is set up by the 0.24.2 tag's own setup, then upgraded by this tree's setup.
const OLD = 'agent-board--v0.24.2'
const upgradeIds = ['codex', 'opencode', 'antigravity']
const oldCommands = { opencode: '.config/opencode/commands/board.md' }
const newCommands = { opencode: '.config/opencode/commands/agent-board.md' }
// Codex and Antigravity have no /board file: their skill is what ran --serve.
const skills = { codex: '.agents/skills/agent-board/SKILL.md', antigravity: '.gemini/config/skills/agent-board/SKILL.md' }
const handKept = ['## Quarterly work', '### Prepare the quarterly report', '- [x] Collect the numbers', '- [ ] Write the summary', '- [?] Send it to Dana or to the whole team?']

const oldRelease = (t, tag = OLD) => sharedRelease(t, tag, tag)

// A home that 0.24.2's setup made for Codex, OpenCode and Antigravity (Claude Code gets
// its /agent-board command from the plugin, so setup writes nothing for it), with one hand-kept task
// that asks a question and one waiting turn each from Codex and Antigravity.
const oldHome = async old => {
  const f = fixture(['.claude', '.codex', '.gemini/antigravity-cli', '.config/opencode'])
  await apply(f, upgradeIds, old)
  for (const id of ['codex', 'antigravity']) await report(f, id, 'waiting')
  appendFileSync(f.progress, `\n${handKept.join('\n')}\n`)
  return f
}

const read = (f, file) => readFileSync(join(f.home, file), 'utf8')
// The flags the first command line in a file passes to the board script.
const flagsIn = (f, file) => {
  const text = read(f, file)
  const at = text.indexOf(f.script)
  assert.ok(at >= 0, `${file} runs the board script`)
  assert.ok(text.slice(Math.max(0, at - 400), at).includes(process.execPath), `${file} runs it with node`)
  return /^["']?((?: --[a-z-]+)*)/.exec(text.slice(at + f.script.length))[1].split(' ').filter(Boolean)
}

const closePage = url => new Promise(done => {
  const address = new URL(url)
  const req = request({ host: '127.0.0.1', port: address.port, method: 'POST', path: '/api/close', headers: { host: address.host, 'x-board-token': address.searchParams.get('t'), 'content-type': 'application/json' } }, res => res.resume().on('end', done))
  req.on('error', done)
  req.end('{}')
})

// Runs the board script the way a command file does and loads the page it prints, then closes it.
const openPage = async (f, script, flags, label) => {
  const stdout = checked(await run(f, [script, ...flags], { timeoutMs: 60000 }), `${label}: board ${flags.join(' ')}`)
  // A command file's flags pick the line: --serve's address line, or the plain command's link.
  const { link: url } = readPrintedLink({ stdout, stderr: '' }, { wordings: wordingsOf(['serveAt', 'boardPageLink', 'serveBrowserNone']) })
  let closeTarget = url
  try {
    const response = await fetch(url)
    const html = await response.text()
    const match = /<script type="application\/json" id="page-session">([^<]+)<\/script>/.exec(html)
    const pageSession = match ? JSON.parse(match[1]) : ''
    const address = new URL(url)
    if (pageSession) closeTarget = `${address.origin}/?t=${pageSession}`
    assert.equal(response.status, 200, `${label}: the page loads`)
    const board = await fetch(`${address.origin}/api/board`, { headers: { 'x-board-token': pageSession } })
    assert.equal(board.status, 200, `${label}: the page's board data loads`)
    const data = JSON.stringify(await board.json())
    assert.ok(data.includes('Prepare the quarterly report'), `${label}: the page shows the hand-kept task`)
    assert.ok(data.includes('Send it to Dana'), `${label}: the page shows its question`)
    for (const id of ['codex', 'antigravity']) assert.ok(data.includes(questionOf(id)), `${label}: the page shows the ${id} question that was waiting`)
  } finally { await closePage(closeTarget) }
}

test('0.24.2 to this release: the old /board files and skills still open the page, setup then retires them, and nothing the person kept is lost (#877)', async t => {
  const old = oldRelease(t)
  if (!old) return
  const f = await oldHome(old)
  // What 0.24.2 wrote: every file that opens the board runs it with --serve, and each /board file exists.
  for (const file of [...Object.values(oldCommands), ...Object.values(skills)]) assert.deepEqual(flagsIn(f, file), ['--serve'], `${file}: 0.24.2 runs --serve`)
  const seeded = readFileSync(f.progress, 'utf8')
  for (const line of handKept) assert.ok(seeded.includes(line), `seeded: ${line}`)

  // The board script of this release, before setup has rewritten a command file: that is the state after
  // the plugin or package updates and before the person runs setup. Every old command line still opens the page.
  const ahead = fixture(['.claude', '.codex', '.gemini/antigravity-cli', '.config/opencode'])
  await apply(ahead, upgradeIds)
  for (const file of [...Object.values(oldCommands), ...Object.values(skills)]) await openPage(f, ahead.script, flagsIn(f, file), `old ${file}`)

  const before = readFileSync(f.progress, 'utf8')
  const plan = await apply(f, upgradeIds)
  assert.equal(readFileSync(f.progress, 'utf8'), before, 'setup leaves progress.md as it was')
  const removed = plan.plans.flatMap(target => target.changes.filter(change => change.action === 'remove')).map(change => resolve(change.file)).sort()
  assert.deepEqual(removed, Object.values(oldCommands).map(file => resolve(join(f.home, file))).sort(), 'setup retires exactly the old /board file')
  for (const file of Object.values(oldCommands)) assert.ok(!existsSync(join(f.home, file)), `${file} is gone`)
  assert.ok(plan.plans.every(target => !target.keptEdited?.length), 'nothing edited was kept, so nothing is named')

  // The new files open the page with no flag, and no file setup wrote still asks for --serve.
  for (const file of [...Object.values(newCommands), ...Object.values(skills)]) {
    assert.deepEqual(flagsIn(f, file), [], `${file}: the new command runs no flag`)
    assert.ok(!read(f, file).includes('--serve'), `${file}: no --serve left`)
    await openPage(f, f.script, flagsIn(f, file), `new ${file}`)
  }
  // --serve itself keeps working for anything that still calls it.
  await openPage(f, f.script, ['--serve'], 'a leftover --serve')

  const text = readFileSync(f.progress, 'utf8')
  for (const line of seeded.split(/\r?\n/).filter(line => line.trim() !== '' && !line.trimStart().startsWith('<!--'))) assert.ok(text.includes(line), `progress.md keeps: ${line}`)
  assertBlocks(f, ['codex', 'antigravity'])
  assertRepeat(await repeatApply(f), upgradeIds)
})

test("an upgrade from 0.24.2 keeps a /board file the person changed and names it in setup's output (#877)", async t => {
  const old = oldRelease(t)
  if (!old) return
  const f = await oldHome(old)
  const edited = join(f.home, oldCommands.opencode)
  appendFileSync(edited, '\n# my own note\n')
  const plan = await apply(f, upgradeIds)
  assert.ok(existsSync(edited), 'the edited /board file stays')
  assert.ok(readFileSync(edited, 'utf8').endsWith('# my own note\n'), 'and keeps its edit')
  const opencode = plan.plans.find(target => target.agent === 'opencode')
  assert.deepEqual(opencode.keptEdited.map(file => resolve(file)), [resolve(edited)], 'the plan names the kept file')
  assert.deepEqual(opencode.conflicts, [])
  const output = await setup(f, ['--apply'])
  assert.ok(output.includes('your edited old /board command; setup leaves it; the command is now /agent-board'), `setup's output names it\n${output}`)
  assert.ok(output.includes('board.md'), output)
  assert.ok(existsSync(join(f.home, newCommands.opencode)), 'the new /agent-board command is there beside it')
  await openPage(f, f.script, flagsIn(f, newCommands.opencode), 'new opencode command')
})

test('an upgrade from 0.24.2 keeps an edited skill, puts the new version beside it, and still upgrades every agent that shares it (#1302)', async t => {
  const old = oldRelease(t)
  if (!old) return
  const f = await oldHome(old)
  const edited = join(f.home, skills.codex), beside = `${edited}.new`
  const oldBoard = readFileSync(f.script, 'utf8')
  appendFileSync(edited, '\n# my own note\n')
  const mine = readFileSync(edited, 'utf8')

  const plan = await apply(f, upgradeIds)
  assert.equal(readFileSync(edited, 'utf8'), mine, 'the line the person added is still on disk')
  assert.ok(!readFileSync(beside, 'utf8').includes('--serve'), 'the new version is beside it')
  for (const target of plan.plans) assert.deepEqual(target.keptText, [{ file: edited, beside }], `${target.agent}: the plan names both files`)
  assert.notEqual(readFileSync(f.script, 'utf8'), oldBoard, 'the shared board script is upgraded')
  assert.ok(existsSync(join(f.home, newCommands.opencode)), 'OpenCode has its new command')
  assert.ok(!read(f, skills.antigravity).includes('--serve'), 'the skill nobody edited is upgraded')

  const output = await setup(f, ['--apply'])
  assert.ok(output.includes('you edited it, so setup leaves your copy as it is'), `setup's output says the file was kept\n${output}`)
  assert.ok(output.includes('SKILL.md.new'), `setup's output says where the new version is\n${output}`)
  await openPage(f, f.script, flagsIn(f, newCommands.opencode), 'new opencode command')
  assertRepeat(await repeatApply(f), upgradeIds)
})

test('an upgrade from 0.24.2 keeps an edited hook runner with the code and hook lines written for it, and says so (#1302)', async t => {
  const old = oldRelease(t)
  if (!old) return
  const f = await oldHome(old)
  const worker = join(f.home, '.agent-board', 'agent-board-hook.mjs')
  const held = [join(f.home, '.config', 'opencode', 'plugins', 'agent-board-local.js'), join(f.home, '.codex', 'hooks.json')]
  appendFileSync(worker, '\n// my own note\n')
  const mine = readFileSync(worker, 'utf8')
  const heldBytes = held.map(file => readFileSync(file, 'utf8'))

  const plan = await apply(f, upgradeIds)
  assert.equal(readFileSync(worker, 'utf8'), mine, 'the line the person added is still on disk')
  held.forEach((file, index) => assert.equal(readFileSync(file, 'utf8'), heldBytes[index], `${file} stays with the kept runner`))
  for (const target of plan.plans) assert.deepEqual(target.keptCode, [worker], `${target.agent}: the plan names the kept runner`)
  assert.ok(!read(f, skills.codex).includes('--serve'), 'text a host only reads still updates')

  const output = await setup(f, ['--apply'])
  assert.ok(output.includes('you edited it and the agent runs it'), `setup's output says the runner was kept\n${output}`)
  assert.ok(output.includes('agent-board-hook.mjs'), output)
  await report(f, 'codex', 'waiting')
  assertWaiting(await board(f, '--chat'), 'codex')
  assertRepeat(await repeatApply(f), upgradeIds)
})

// The same extraction of a released tag, for a release other than 0.24.2.
const taggedRelease = (t, tag, label) => sharedRelease(t, tag, label)

// What a host does with a hook line: runs its command in a shell, with the event on standard input.
const fireHook = (f, command, payload, env) => new Promise((done, fail) => {
  const child = spawnIsolated(command, [], { env: { ...f.env, ...env }, cwd: f.world.root, shell: true, stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''
  const timer = setTimeout(() => child.kill(), 60000)
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  child.once('error', fail)
  child.once('close', status => { clearTimeout(timer); done({ status, stdout, stderr }) })
  child.stdin.end(JSON.stringify(payload))
})
// The first block line one agent's card has in progress.md.
const blockOf = (f, id) => readFileSync(f.progress, 'utf8').split(/\r?\n/).find(line => line.startsWith('<!-- auto session=') && line.includes(` agent=${id} `))

test('a 0.24.2 hook line still reaches the board through a kept hook runner after the upgrade (#1302)', async t => {
  const old = oldRelease(t)
  if (!old) return
  const f = await oldHome(old)
  const worker = join(f.home, '.agent-board', 'agent-board-hook.mjs'), hooks = join(f.home, '.codex', 'hooks.json')
  appendFileSync(worker, '\n// my own note\n')
  const oldBoard = readFileSync(f.script, 'utf8'), heldBytes = readFileSync(hooks, 'utf8')
  assert.ok(blockOf(f, 'codex').includes('state=waiting'), 'the Codex card waits before the hook line fires')

  await apply(f, upgradeIds)
  assert.notEqual(readFileSync(f.script, 'utf8'), oldBoard, 'the board script is the new one')
  assert.equal(readFileSync(hooks, 'utf8'), heldBytes, 'the hook lines stay as 0.24.2 wrote them')
  const command = JSON.parse(heldBytes).hooks.UserPromptSubmit[0].hooks[0].command
  const fired = await fireHook(f, command, { session_id: 'codex-journey-session', hook_event_name: 'UserPromptSubmit', turn_id: 'turn-2', prompt: 'Synthetic follow-up' }, { CODEX_THREAD_ID: 'codex-journey-session' })
  assert.equal(fired.status, 0, `${fired.stderr}\n${fired.stdout}`)
  assert.ok(blockOf(f, 'codex').includes('state=working'), `the kept runner delivered the event to the new board script\n${blockOf(f, 'codex')}`)
})

test('an upgrade from 0.24.2 keeps an edited board script with the runner and hooks written for it (#1302)', async t => {
  const old = oldRelease(t)
  if (!old) return
  const f = await oldHome(old)
  const held = [join(f.home, '.agent-board', 'agent-board-hook.mjs'), join(f.home, '.config', 'opencode', 'plugins', 'agent-board-local.js'), join(f.home, '.codex', 'hooks.json')]
  appendFileSync(f.script, '\n// my own note\n')
  const mine = readFileSync(f.script, 'utf8')
  const heldBytes = held.map(file => readFileSync(file, 'utf8'))
  const olderSkill = read(f, skills.codex)

  const plan = await apply(f, upgradeIds)
  assert.equal(readFileSync(f.script, 'utf8'), mine, 'the line the person added is still on disk')
  held.forEach((file, index) => assert.equal(readFileSync(file, 'utf8'), heldBytes[index], `${file} stays with the kept script`))
  for (const target of plan.plans) assert.deepEqual(target.keptCode, [f.script], `${target.agent}: the plan names the kept script`)
  assert.equal(read(f, skills.codex), olderSkill, 'the skill keeps the words the kept script can answer')
  // The old /board command is the one the kept script answers, so it stays and still runs that script with the flag
  // it knows; no /agent-board command is written for a script that may not know its options (#1698). The page itself
  // is not opened here: a 0.24.2 page server does not close on request.
  assert.ok(existsSync(join(f.home, oldCommands.opencode)), 'OpenCode keeps its /board command')
  assert.deepEqual(flagsIn(f, oldCommands.opencode), ['--serve'], 'the kept /board command still runs the kept script')
  assert.equal(existsSync(join(f.home, newCommands.opencode)), false, 'no /agent-board command is written for the kept script')

  const output = await setup(f, ['--apply'])
  assert.ok(output.includes('you edited it and the agent runs it'), `setup's output says the script was kept\n${output}`)
  await report(f, 'codex', 'waiting')
  assertWaiting(await board(f, '--chat'), 'codex')
  assertRepeat(await repeatApply(f), upgradeIds)
})

test('an upgrade from 0.25.0 keeps an edited skill and an edited board script (#1302)', async t => {
  const old = taggedRelease(t, 'agent-board--v0.25.0', '0.25.0')
  if (!old) return
  const f = await oldHome(old)
  const edited = join(f.home, skills.codex), beside = `${edited}.new`
  const held = [join(f.home, '.agent-board', 'agent-board-hook.mjs'), join(f.home, '.config', 'opencode', 'plugins', 'agent-board-local.js'), join(f.home, '.codex', 'hooks.json')]
  appendFileSync(edited, '\n# my own note\n')
  appendFileSync(f.script, '\n// my own note\n')
  const mineSkill = readFileSync(edited, 'utf8'), mineScript = readFileSync(f.script, 'utf8')
  const heldBytes = held.map(file => readFileSync(file, 'utf8'))

  const plan = await apply(f, upgradeIds)
  assert.equal(readFileSync(edited, 'utf8'), mineSkill, 'the skill line the person added is still on disk')
  assert.ok(existsSync(beside), 'the new skill is beside it')
  assert.deepEqual(plan.plans.find(target => target.agent === 'codex').keptText, [{ file: edited, beside }])
  assert.equal(readFileSync(f.script, 'utf8'), mineScript, 'the board script the person edited is still on disk')
  held.forEach((file, index) => assert.equal(readFileSync(file, 'utf8'), heldBytes[index], `${file} stays with the kept script`))
  for (const target of plan.plans) assert.deepEqual(target.keptCode, [f.script], `${target.agent}: the plan names the kept script`)

  await report(f, 'codex', 'waiting')
  assertWaiting(await board(f, '--chat'), 'codex')
  assertRepeat(await repeatApply(f), upgradeIds)
})

test('an edited plugin kept beside an updated hook runner still reports (#1302)', async t => {
  const old = oldRelease(t)
  if (!old) return
  const f = await oldHome(old)
  await report(f, 'opencode', 'waiting')
  const plugin = join(f.home, '.config', 'opencode', 'plugins', 'agent-board-local.js')
  appendFileSync(plugin, '\n// my own note\n')
  const mine = readFileSync(plugin, 'utf8')
  assert.ok(blockOf(f, 'opencode').includes('state=waiting'), 'the OpenCode card waits before the plugin reports')

  await apply(f, upgradeIds)
  assert.equal(readFileSync(plugin, 'utf8'), mine, 'the edited plugin stays')
  // The call the kept plugin makes to its runner: the runner and the arguments are the ones the plugin names.
  const call = /const args = \[("(?:[^"\\]|\\.)*"), '--hook-version', '(\d+)', mode, '--agent', 'opencode', '--progress-file', ("(?:[^"\\]|\\.)*")\]/.exec(mine)
  assert.ok(call, 'the kept plugin calls its runner with this argument list')
  const result = await run(f, [JSON.parse(call[1]), '--hook-version', call[2], '--agent-status', '--agent', 'opencode', '--progress-file', JSON.parse(call[3]), ...(mine.includes('--hook-deadline') ? ['--hook-deadline', String(Date.now() + 20000)] : [])], { input: JSON.stringify({ session_id: 'opencode-journey-session', state: 'working', prompt_submitted: true }), timeoutMs: 60000 })
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`)
  assert.ok(blockOf(f, 'opencode').includes('state=working'), `the report landed on the board\n${blockOf(f, 'opencode')}`)
})

// The upgrade journey of #1588: 0.24.3 is the release before 0.25.0, and the parity run found
// that an upgrade skips Hermes when config.yaml holds an earlier release's board hooks.
// The home is set up by the 0.24.3 tag's own setup, then upgraded by this tree's setup.
const OLD1588 = 'agent-board--v0.24.3'
const hermesEvents1588 = ['on_session_start', 'pre_llm_call', 'post_llm_call', 'on_session_end', 'post_tool_call']

const oldRelease1588 = t => sharedRelease(t, OLD1588, '0.24.3')

test('an upgrade from 0.24.3 updates a Hermes config of an earlier release whose install record no longer names its hooks (#1588)', async t => {
  const old = oldRelease1588(t)
  if (!old) return
  const f = fixture(['.hermes'])
  await apply(f, ['hermes'], old)
  const config = join(f.home, '.hermes', 'config.yaml')
  const before = readFileSync(config, 'utf8')
  assert.ok(before.includes('agent-board-hook.mjs'), '0.24.3 wrote its board hooks')
  for (const event of hermesEvents1588) assert.ok(before.includes(`  ${event}:`), `0.24.3 wrote ${event}`)
  // The parity home's install record no longer names the hooks (its marketplace entry was
  // replaced), so setup must recognise them by their released command, not by the record.
  const manifest = join(f.home, '.agent-board', 'install-hermes.json')
  const record = JSON.parse(readFileSync(manifest, 'utf8'))
  assert.ok(record.groups?.hooks, '0.24.3 recorded its hooks')
  delete record.groups.hooks
  writeFileSync(manifest, `${JSON.stringify(record, null, 2)}\n`)
  // Run this tree's setup for Hermes and read its plan without the no-conflict assertion,
  // so the failure names the conflict instead of the exit status.
  const result = await run(f, [join(repoRoot, 'scripts', 'setup-agent.mjs'), '--home', f.home, '--codex-dir', join(f.home, '.codex'), '--grok-dir', join(f.home, '.grok'), '--hermes-dir', join(f.home, '.hermes'), '--lang', 'en', '--agent', 'hermes', '--apply', '--json'], { timeoutMs: 120000 })
  assert.ok(result.stdout.trimStart().startsWith('{'), `upgrade prints a JSON plan\n${result.stdout}\n${result.stderr}`)
  const plan = JSON.parse(result.stdout)
  assert.deepEqual(plan.targets, ['hermes'])
  assert.equal(plan.applied, true, 'the upgrade applies instead of skipping Hermes')
  const hermes = plan.plans.find(target => target.agent === 'hermes')
  assert.deepEqual(hermes.conflicts, [], 'no conflict on an earlier release\u2019s board hooks')
  const after = readFileSync(config, 'utf8')
  for (const event of hermesEvents1588) assert.ok(after.includes(`  ${event}:`), `the upgrade keeps ${event}`)
  assert.ok(after.includes('agent-board-hook.mjs'), 'the config still holds the board hooks')
  const repaired = JSON.parse(readFileSync(manifest, 'utf8'))
  assert.deepEqual(Object.keys(repaired.groups.hooks).sort(), [...hermesEvents1588].sort(), 'the upgrade re-records the hooks')
  assertRepeat(await repeatApply(f), ['hermes'])
})

// The moved Node of #1662: the same Node copied to another folder, as an upgrade from a
// second install would run it. Setup from it must keep the hook commands the first install
// wrote, so the approvals Codex bound to them stay, and the trust command from the Node on
// PATH still passes its ownership gate.
// Runs a command with a given executable in the fixture's world, like run() but not the test's Node.
const runWith = (f, executable, args, { input, timeoutMs, env }) => new Promise((resolveRun, reject) => {
  const child = spawnIsolated(executable, args, { env: env ? { ...f.env, ...env } : f.env, cwd: f.world.root, stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = '', stderr = '', failure
  const timer = setTimeout(() => { failure = new Error(`timed out after ${timeoutMs} ms`); child.kill() }, timeoutMs)
  child.on('error', error => { failure = error })
  child.stdin.on('error', error => { if (error.code !== 'EPIPE') failure = error })
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  child.once('close', status => { clearTimeout(timer); if (failure) reject(failure); else resolveRun({ status, stdout, stderr }) })
  child.stdin.end(input)
})

// Runs setup-agent.mjs with a given Node, like setup() but not the test's Node.
const setupFrom = async (f, executable, args = [], env) => {
  const result = await runWith(f, executable, [join(repoRoot, 'scripts', 'setup-agent.mjs'), '--home', f.home, '--codex-dir', join(f.home, '.codex'), '--grok-dir', join(f.home, '.grok'), '--hermes-dir', join(f.home, '.hermes'), '--lang', 'en', ...args], { timeoutMs: 120000, env })
  checked(result, `setup from ${executable} ${args.join(' ')}`)
  const plan = JSON.parse(result.stdout)
  for (const target of plan.plans) {
    assert.deepEqual(target.conflicts, [], `${target.agent}: no setup conflicts`)
    for (const change of target.changes) insideHome(f.home, change.file)
  }
  return plan
}

test('setup from a Node in another folder keeps the Codex hook commands and the trust command still works from the Node on PATH (#1662)', async () => {
  const f = fixture(['.codex'])
  await apply(f, ['codex'])
  const config = join(f.home, '.codex', 'hooks.json')
  const before = readFileSync(config, 'utf8')
  const parsed = JSON.parse(before)
  const events = Object.keys(parsed.hooks)
  assert.equal(events.length, 7, 'All seven Codex hook events are covered')
  for (const event of events) {
    assert.equal(parsed.hooks[event].length, 1, `${event}: the initial install has one board group`)
    assert.equal(parsed.hooks[event][0].hooks[0].type, 'command', `${event}: the board group is a command hook`)
  }
  // The same Node copied to another folder: the Node on PATH stays where it was, so the
  // commands setup wrote still run.
  const movedDir = join(f.world.root, 'moved-node')
  mkdirSync(movedDir, { recursive: true })
  const movedNode = join(movedDir, process.platform === 'win32' ? 'node.exe' : 'node')
  copyFileSync(process.execPath, movedNode)
  if (process.platform !== 'win32') chmodSync(movedNode, 0o755)
  const plan = await setupFrom(f, movedNode, ['--apply', '--json'])
  assert.deepEqual(plan.targets, ['codex'])
  assert.equal(plan.applied, true)
  assert.deepEqual(plan.plans[0].changes, [], 'the moved Node reports no changes')
  assert.equal(readFileSync(config, 'utf8'), before, 'the hook commands stay byte-identical')
  assert.ok(!readFileSync(config, 'utf8').includes(movedNode), 'no hook command names the moved Node')
  // The trust command from the Node on PATH still passes its ownership gate: with no Codex
  // binary in this home it stops at the binary, not at the install. The trust mode runs on
  // the installed board script itself, not through setup-agent.mjs, which always forwards
  // --codex-setup.
  const trust = await run(f, [f.script, '--home', f.home, '--codex-dir', join(f.home, '.codex'), '--grok-dir', join(f.home, '.grok'), '--hermes-dir', join(f.home, '.hermes'), '--agent', 'codex', '--codex-trust', '--json'], { timeoutMs: 60000 })
  assert.notEqual(trust.status, 0)
  assert.match(trust.stderr, /CODEX_BINARY_REQUIRED/)
  assertRepeat(await repeatApply(f), ['codex'])
})

// The commands of the board's hooks in a Codex hooks.json.
const hookCommands = config => Object.values(JSON.parse(readFileSync(config, 'utf8')).hooks).flat().flatMap(group => group.hooks.map(hook => hook.command))
// A copy of the test's Node in its own folder of the fixture's world.
const copyNode = (f, folder) => {
  const node = join(f.world.root, folder, process.platform === 'win32' ? 'node.exe' : 'node')
  mkdirSync(join(f.world.root, folder), { recursive: true })
  copyFileSync(process.execPath, node)
  if (process.platform !== 'win32') chmodSync(node, 0o755)
  return node
}
// A copied Node that a test later puts another file in the place of. On Windows a scanner can hold a program for a while
// after it has ended, and a held file takes no new name (#2282). There the Node stands behind a folder link, which is not
// held: the test takes the link away and leaves the program alone.
const replaceableNode = (f, folder) => {
  if (process.platform !== 'win32') return copyNode(f, folder)
  symlinkSync(dirname(copyNode(f, `${folder}-program`)), join(f.world.root, folder), 'junction')
  return join(f.world.root, folder, 'node.exe')
}
const putInPlaceOf = (node, text) => {
  if (process.platform === 'win32') {
    unlinkSync(dirname(node))
    mkdirSync(dirname(node))
  } else renameSync(node, `${node}-moved-away`)
  writeFileSync(node, text)
  if (process.platform !== 'win32') chmodSync(node, 0o755)
}
const sharedSkill = f => join(f.home, '.agents', 'skills', 'agent-board', 'SKILL.md')

test('setup for Codex and OpenCode from a Node in another folder keeps the shared skill and the hook commands (#1662)', async () => {
  const f = fixture(['.codex', '.config/opencode'])
  await apply(f, ['codex', 'opencode'])
  const config = join(f.home, '.codex', 'hooks.json')
  const before = { config: readFileSync(config, 'utf8'), skill: readFileSync(sharedSkill(f), 'utf8') }
  // OpenCode has no hook commands to read a Node from, so it reads the one the shared skill names.
  const plan = await setupFrom(f, copyNode(f, 'moved-node'), ['--apply', '--json'])
  assert.deepEqual(plan.targets, ['codex', 'opencode'])
  for (const target of plan.plans) assert.deepEqual(target.changes, [], `${target.agent}: the moved Node reports no changes`)
  assert.equal(readFileSync(config, 'utf8'), before.config, 'the hook commands stay byte-identical')
  assert.equal(readFileSync(sharedSkill(f), 'utf8'), before.skill, 'the shared skill still names the Node it was set up from')
  assertRepeat(await repeatApply(f), ['codex', 'opencode'])
})

test('setup from another name for the Node it was set up from keeps the hook commands and the skill as written (#1662)', async () => {
  const f = fixture(['.codex'])
  const firstNode = copyNode(f, 'first-node')
  await setupFrom(f, firstNode, ['--apply', '--json'])
  const config = join(f.home, '.codex', 'hooks.json')
  const before = { config: readFileSync(config, 'utf8'), skill: readFileSync(sharedSkill(f), 'utf8') }
  // A hard link is the same file under another name, as process.execPath reports it.
  const linked = join(f.world.root, 'linked-node', process.platform === 'win32' ? 'node.exe' : 'node')
  mkdirSync(join(f.world.root, 'linked-node'))
  linkSync(firstNode, linked)
  const plan = await setupFrom(f, linked, ['--apply', '--json'])
  assert.deepEqual(plan.plans[0].changes, [], 'the other name reports no changes')
  assert.equal(readFileSync(config, 'utf8'), before.config, 'the hook commands keep the name they were written with')
  assert.equal(readFileSync(sharedSkill(f), 'utf8'), before.skill, 'the skill keeps the name it was written with')
  assert.ok(hookCommands(config).every(command => !command.includes(linked)), 'no hook command names the other name')
  assertRepeat(await repeatApply(f), ['codex'])
})

test('setup does not keep a file that is not Node in the place of the Node it was set up from (#1662)', async () => {
  const f = fixture(['.codex'])
  const firstNode = replaceableNode(f, 'first-node')
  await setupFrom(f, firstNode, ['--apply', '--json'])
  const config = join(f.home, '.codex', 'hooks.json')
  assert.ok(hookCommands(config).every(command => command.includes(firstNode)), 'the hook commands name the first Node')
  putInPlaceOf(firstNode, 'not a program\n')
  const movedNode = copyNode(f, 'moved-node')
  const plan = await setupFrom(f, movedNode, ['--apply', '--json'])
  assert.ok(plan.plans[0].changes.length > 0, 'the hooks and the skill are written again')
  assert.ok(hookCommands(config).every(command => !command.includes(firstNode)), 'no hook command starts the file that is not Node')
  assert.ok(readFileSync(sharedSkill(f), 'utf8').includes(`"${movedNode}"`), 'the skill names the Node that ran setup')
})

// The person's own line in the shared skill: setup keeps that copy as it is and reads no Node from it.
const editSkill = f => appendFileSync(sharedSkill(f), '\n# my own note\n')
// A copy of the test's Node under a name of its own, as some installers name it.
const copyNodeAs = (f, folder, name) => {
  const node = join(f.world.root, folder, process.platform === 'win32' ? `${name}.exe` : name)
  mkdirSync(join(f.world.root, folder), { recursive: true })
  copyFileSync(process.execPath, node)
  if (process.platform !== 'win32') chmodSync(node, 0o755)
  return node
}

test('setup takes no Node from a shared skill the person edited (#1662)', async () => {
  const f = fixture(['.codex'])
  const firstNode = copyNode(f, 'first-node')
  await setupFrom(f, firstNode, ['--apply', '--json'])
  // The person points the skill at a Node of their own: a working one, so only the edit keeps setup from using it.
  const personNode = copyNode(f, 'person-node')
  writeFileSync(sharedSkill(f), readFileSync(sharedSkill(f), 'utf8').replaceAll(firstNode, personNode))
  const mine = readFileSync(sharedSkill(f), 'utf8')
  const movedNode = copyNode(f, 'moved-node')
  await setupFrom(f, movedNode, ['--apply', '--json'])
  assert.equal(readFileSync(sharedSkill(f), 'utf8'), mine, 'the skill the person edited stays as it is')
  const beside = readFileSync(`${sharedSkill(f)}.new`, 'utf8')
  assert.ok(beside.includes(`"${movedNode}"`), 'the new version beside it names the Node that ran setup')
  assert.ok(!beside.includes(personNode), 'the new version does not take the Node from the edited skill')
})

test('setup for Hermes from a Node in another folder keeps the hook commands it wrote, when the shared skill no longer names that Node (#1662)', async () => {
  const f = fixture(['.hermes'])
  await setupFrom(f, copyNode(f, 'first-node'), ['--apply', '--json'])
  const config = join(f.home, '.hermes', 'config.yaml')
  const before = readFileSync(config, 'utf8')
  assert.ok(before.includes('agent-board-hook.mjs'), 'the first install wrote the board hooks')
  editSkill(f)
  const plan = await setupFrom(f, copyNode(f, 'moved-node'), ['--apply', '--json'])
  assert.ok(plan.plans[0].changes.every(change => change.file !== config), 'Hermes config is not rewritten')
  assert.equal(readFileSync(config, 'utf8'), before, 'the hook commands Hermes approved stay byte-identical')
})

test('setup from a Node in another folder keeps the hook commands it wrote for a Node with a name of its own (#1662)', async () => {
  const f = fixture(['.codex'])
  await setupFrom(f, copyNodeAs(f, 'first-node', 'node22'), ['--apply', '--json'])
  const config = join(f.home, '.codex', 'hooks.json')
  const before = { config: readFileSync(config, 'utf8'), skill: readFileSync(sharedSkill(f), 'utf8') }
  const plan = await setupFrom(f, copyNode(f, 'moved-node'), ['--apply', '--json'])
  assert.deepEqual(plan.plans[0].changes, [], 'the moved Node reports no changes')
  assert.equal(readFileSync(config, 'utf8'), before.config, 'the hook commands stay byte-identical')
  assert.equal(readFileSync(sharedSkill(f), 'utf8'), before.skill, 'the shared skill still names the Node it was set up from')
})

test('setup does not start or wait on a recorded non-Node script that ignores stop signals, and replaces it (#1662, #625, #2215)', { skip: process.platform === 'win32' && 'POSIX signals only' }, async () => {
  const f = fixture(['.codex'])
  const firstNode = copyNode(f, 'first-node')
  await setupFrom(f, firstNode, ['--apply', '--json'])
  const config = join(f.home, '.codex', 'hooks.json')
  // Where the Node was, a non-Node script that ignores SIGTERM and never answers: file inspection never starts it (#2215).
  putInPlaceOf(firstNode, "#!/bin/sh\ntrap '' TERM\nexec sleep 90\n")
  const started = performance.now()
  const movedNode = copyNode(f, 'moved-node')
  const plan = await setupFrom(f, movedNode, ['--apply', '--json'])
  assert.ok(performance.now() - started < 30_000, 'setup inspects the file without waiting for the program')
  assert.ok(plan.plans[0].changes.length > 0, 'the non-Node script is replaced')
  assert.ok(hookCommands(config).every(command => !command.includes(firstNode) && command.includes(movedNode)), 'hook commands switch to the running Node')
})

// Preloads a CJS spy into child Node runs that marks both child entry as targetNode and any parent-process child_process launch of targetNode (including --version).
const nodeStartSpy = (f, targetNode, marker) => {
  const spy = join(f.world.root, 'node-start-spy.cjs')
  writeFileSync(spy, [
    "const cp = require('node:child_process');",
    "const { appendFileSync, realpathSync } = require('node:fs');",
    "const { syncBuiltinESMExports } = require('node:module');",
    "const { resolve } = require('node:path');",
    'const target = process.env.AGENT_BOARD_SPY_NODE;',
    'const markerFile = process.env.AGENT_BOARD_SPY_MARKER;',
    'const cmp = text => process.platform === "win32" ? String(text).toLowerCase() : String(text);',
    'const norm = file => { let real; try { real = realpathSync.native(file) } catch { real = resolve(String(file)) } return cmp(real) };',
    'const want = target ? norm(target) : "";',
    'const wantRaw = target ? cmp(target) : "";',
    'const note = label => { if (markerFile) appendFileSync(markerFile, `${label}\\n`) };',
    'if (want && norm(process.execPath) === want) note("exec");',
    'if (want) {',
    '  const wrap = (name, check) => {',
    '    const orig = cp[name];',
    '    cp[name] = function (...args) { if (check(...args)) note(name); return orig.apply(this, args); };',
    '  };',
    '  wrap("spawn", file => norm(file) === want);',
    '  wrap("spawnSync", file => norm(file) === want);',
    '  wrap("execFile", file => norm(file) === want);',
    '  wrap("execFileSync", file => norm(file) === want);',
    '  wrap("exec", cmd => cmp(cmd).includes(want) || cmp(cmd).includes(wantRaw));',
    '  wrap("execSync", cmd => cmp(cmd).includes(want) || cmp(cmd).includes(wantRaw));',
    '  wrap("fork", (_mod, args, opts) => { const given = Array.isArray(args) || args == null ? opts : args; return norm((given && given.execPath) || process.execPath) === want });',
    '  syncBuiltinESMExports();',
    '}',
    '',
  ].join('\n'))
  const preload = spy.replaceAll('\\', '/')
  const requireFlag = preload.includes(' ') ? `--require "${preload}"` : `--require ${preload}`
  const existing = f.env.NODE_OPTIONS ? `${f.env.NODE_OPTIONS} ` : ''
  return {
    NODE_OPTIONS: `${existing}${requireFlag}`,
    AGENT_BOARD_SPY_NODE: targetNode,
    AGENT_BOARD_SPY_MARKER: marker,
  }
}

test('setup preview and interactive question start no recorded Node stand-in and reject a non-Node file in its place (#2215)', async () => {
  const f = fixture(['.codex'])
  const firstNode = replaceableNode(f, 'first-node')
  await setupFrom(f, firstNode, ['--apply', '--json'])
  const config = join(f.home, '.codex', 'hooks.json')
  const manifestPath = join(f.home, '.agent-board', 'install-codex.json')
  const skillPath = sharedSkill(f)
  const beforeConfig = readFileSync(config, 'utf8')
  const beforeManifest = readFileSync(manifestPath, 'utf8')
  const beforeSkill = readFileSync(skillPath, 'utf8')
  const movedNode = copyNode(f, 'moved-node')

  // Part A: valid recorded Node in another folder keeps hook commands unchanged in both preview and declined interactive setup, without starting it.
  const validMarker = join(f.world.root, 'valid-node-ran')
  const validSpyEnv = nodeStartSpy(f, firstNode, validMarker)
  const fakeCodex = join(f.world.root, 'fake-codex')
  writeFileSync(fakeCodex, 'not run\n')
  const validPreview = await setupFrom(f, movedNode, ['--json'], validSpyEnv)
  assert.deepEqual(validPreview.plans[0].changes, [], 'valid moved Node preview reports no changes')
  assert.equal(existsSync(validMarker), false, 'valid recorded Node must not start during preview')
  const declined = await runWith(f, movedNode, [join(repoRoot, 'scripts', 'setup-agent.mjs'), '--home', f.home, '--codex-dir', join(f.home, '.codex'), '--grok-dir', join(f.home, '.grok'), '--hermes-dir', join(f.home, '.hermes'), '--codex-bin', fakeCodex, '--lang', 'en'], { input: 'n\n', timeoutMs: 60000, env: { ...validSpyEnv, AGENT_BOARD_SETUP_TTY: '1' } })
  assert.equal(declined.status, 0, `${declined.stdout}\n${declined.stderr}`)
  assert.ok(declined.stdout.includes('Set these up? [Y/n]'), `interactive setup must show the confirmation question:\n${declined.stdout}`)
  assert.equal(existsSync(validMarker), false, 'valid recorded Node must not start during preview or declined interactive question')
  assert.equal(readFileSync(config, 'utf8'), beforeConfig, 'declined question keeps hooks unchanged')
  assert.equal(readFileSync(manifestPath, 'utf8'), beforeManifest, 'declined question keeps install manifest unchanged')
  assert.equal(readFileSync(skillPath, 'utf8'), beforeSkill, 'declined question keeps shared skill unchanged')
  const spyProbe = await runWith(f, movedNode, ['--input-type=module', '-e', `import { spawnSync } from 'node:child_process'; const r = spawnSync(${JSON.stringify(firstNode)}, ['--version'], { stdio: 'ignore' }); if (r.error || r.status !== 0) process.exit(1)`], { timeoutMs: 30000, env: validSpyEnv })
  assert.equal(spyProbe.status, 0, `${spyProbe.stdout}\n${spyProbe.stderr}`)
  assert.ok(existsSync(validMarker) && readFileSync(validMarker, 'utf8').includes('spawnSync'), 'parent-process spy must detect starting firstNode even with --version')
  // The two-argument fork form (options second) with --version exits before any preload, so only the parent's wrapper can see it (#2215).
  rmSync(validMarker, { force: true })
  const forkModule = join(f.world.root, 'fork-child.mjs')
  writeFileSync(forkModule, 'process.exit(0)\n')
  const forkProbe = await runWith(f, movedNode, ['--input-type=module', '-e', `import { fork } from 'node:child_process'; const child = fork(${JSON.stringify(forkModule)}, { execPath: ${JSON.stringify(firstNode)}, execArgv: ['--version'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }); child.on('exit', code => process.exit(code === 0 ? 0 : 1)); child.on('error', () => process.exit(1))`], { timeoutMs: 30000, env: validSpyEnv })
  assert.equal(forkProbe.status, 0, `${forkProbe.stdout}\n${forkProbe.stderr}`)
  assert.ok(existsSync(validMarker) && readFileSync(validMarker, 'utf8').split('\n').includes('fork'), 'parent-process spy must detect fork(module, options) of firstNode with --version')

  // Part B: marker-writing stand-in at the recorded Node path must never start before the yes and must be rejected.
  const marker = join(f.world.root, 'stand-in-ran')
  const standIn = process.platform === 'win32' ? join(f.world.root, 'first-node', 'stand-in.cmd') : firstNode
  if (process.platform === 'win32') {
    putInPlaceOf(firstNode, 'not a program\n')
    writeFileSync(standIn, `@echo off\r\necho ran>>"${marker}"\r\necho node\r\n`)
    writeFileSync(config, readFileSync(config, 'utf8').replaceAll(JSON.stringify(firstNode).slice(1, -1), JSON.stringify(standIn).slice(1, -1)))
    writeFileSync(manifestPath, readFileSync(manifestPath, 'utf8').replaceAll(JSON.stringify(firstNode).slice(1, -1), JSON.stringify(standIn).slice(1, -1)))
  } else putInPlaceOf(firstNode, `#!/bin/sh\necho ran >> '${marker}'\necho node\n`)
  const standInConfig = readFileSync(config, 'utf8')
  const standInManifest = readFileSync(manifestPath, 'utf8')
  const standInSkill = readFileSync(skillPath, 'utf8')
  const rejectedPreview = await setupFrom(f, movedNode, ['--json'])
  const rejectedQuestion = await runWith(f, movedNode, [join(repoRoot, 'scripts', 'setup-agent.mjs'), '--home', f.home, '--codex-dir', join(f.home, '.codex'), '--grok-dir', join(f.home, '.grok'), '--hermes-dir', join(f.home, '.hermes'), '--lang', 'en'], { input: 'n\n', timeoutMs: 60000, env: { AGENT_BOARD_SETUP_TTY: '1' } })
  assert.equal(rejectedQuestion.status, 0, `${rejectedQuestion.stdout}\n${rejectedQuestion.stderr}`)
  assert.ok(rejectedQuestion.stdout.includes('Set these up? [Y/n]'), `rejected stand-in question must be shown:\n${rejectedQuestion.stdout}`)
  assert.equal(existsSync(marker), false, 'recorded Node stand-in must never run during preview or before the yes')
  assert.ok(rejectedPreview.plans[0].changes.some(change => change.file === config), 'non-Node stand-in in recorded path is rejected and scheduled for replacement')
  assert.equal(readFileSync(config, 'utf8'), standInConfig, 'declined replacement keeps hooks byte-identical')
  assert.equal(readFileSync(manifestPath, 'utf8'), standInManifest, 'declined replacement keeps install manifest byte-identical')
  assert.equal(readFileSync(skillPath, 'utf8'), standInSkill, 'declined replacement keeps shared skill byte-identical')
})

// An installed 0.25.1 board starts the Node its install recorded to check it. Before the yes setup reads Hermes's approvals
// itself, so neither a preview nor a no reaches that board.
test('an upgrade from 0.25.1 for Hermes starts no recorded Node in its preview or when the person says no (#2215)', async t => {
  const old = sharedRelease(t, 'agent-board--v0.25.1', '0.25.1')
  if (!old) return
  const f = fixture(['.hermes'])
  const firstNode = copyNode(f, 'first-node'), movedNode = copyNode(f, 'moved-node')
  const oldSetup = await runWith(f, firstNode, [join(old, 'scripts', 'setup-agent.mjs'), ...isolatedArgs(f), '--agent', 'hermes', '--lang', 'en', '--apply', '--json'], { timeoutMs: 120000 })
  checked(oldSetup, 'setup by 0.25.1')
  const config = join(f.home, '.hermes', 'config.yaml'), allowlist = join(f.home, '.hermes', 'shell-hooks-allowlist.json')
  const before = readFileSync(config, 'utf8')
  const marker = join(f.world.root, 'hermes-node-ran')
  const spyEnv = nodeStartSpy(f, firstNode, marker)
  const setupArgs = [join(repoRoot, 'scripts', 'setup-agent.mjs'), ...isolatedArgs(f), '--agent', 'hermes', '--lang', 'en']
  const preview = async () => {
    const shown = checked(await runWith(f, movedNode, setupArgs, { timeoutMs: 120000, env: spyEnv }), 'the plain preview')
    assert.equal(existsSync(marker), false, 'the preview starts no recorded Node')
    return shown
  }
  assert.match(await preview(), /--hermes-trust/, 'hooks Hermes does not trust keep their trust step')
  checked(await runWith(f, firstNode, [f.script, ...isolatedArgs(f), '--agent', 'hermes', '--hermes-trust', '--apply', '--json'], { timeoutMs: 60000 }), '0.25.1 approves its Hermes hooks')
  const trust = readFileSync(allowlist, 'utf8')
  assert.doesNotMatch(await preview(), /--hermes-trust/, 'hooks Hermes trusts, and this upgrade leaves as they are, need no trust step')

  const declined = checked(await runWith(f, movedNode, setupArgs, { input: 'n\n', timeoutMs: 120000, env: { ...spyEnv, AGENT_BOARD_SETUP_TTY: '1' } }), 'a no at the question')
  assert.ok(declined.includes('Set these up? [Y/n]'), `setup asks first:\n${declined}`)
  assert.equal(existsSync(marker), false, 'a no starts no recorded Node')
  assert.deepEqual([readFileSync(config, 'utf8'), readFileSync(allowlist, 'utf8')], [before, trust], 'a no writes nothing')
  // The spy sees the old board's own check, so a marker that stays away means no start.
  await runWith(f, movedNode, [f.script, ...isolatedArgs(f), '--agent', 'hermes', '--codex-doctor', '--json'], { timeoutMs: 60000, env: spyEnv })
  assert.ok(existsSync(marker), 'the installed 0.25.1 board starts the recorded Node when it is asked')
})

// A setup stopped after config.yaml and before its record: the record names the old commands, which Hermes approved, and the
// file holds the new ones, which it did not.
test('a Hermes setup stopped before its record was written keeps the trust step when it runs again (#2215)', async () => {
  const f = fixture(['.hermes'])
  const firstNode = copyNode(f, 'first-node'), movedNode = copyNode(f, 'moved-node')
  const marker = join(f.world.root, 'hermes-node-ran')
  const setupArgs = progress => [join(repoRoot, 'scripts', 'setup-agent.mjs'), ...isolatedArgs(f), '--agent', 'hermes', '--lang', 'en', '--progress-file', progress]
  const run = async (args, label, node = firstNode, options = {}) => checked(await runWith(f, node, args, { timeoutMs: 120000, ...options }), label)
  const first = join(f.home, 'first', 'progress.md'), second = join(f.home, 'second', 'progress.md')
  await run([...setupArgs(first), '--apply', '--json'], 'setup with the first progress file')
  await run([f.script, ...isolatedArgs(f), '--agent', 'hermes', '--progress-file', first, '--hermes-trust', '--apply', '--json'], 'the board approves its Hermes hooks')
  assert.doesNotMatch(await run(setupArgs(first), 'the preview after the approval'), /--hermes-trust/, 'approved hooks need no trust step')
  const record = join(dirname(f.script), 'install-hermes.json')
  const old = readFileSync(record)
  await run([...setupArgs(second), '--apply', '--json'], 'setup with the second progress file')
  assert.notDeepEqual(readFileSync(record), old, 'the second setup wrote its record')
  writeFileSync(record, old)
  const again = await run(setupArgs(second), 'the preview after the stop', movedNode, { env: nodeStartSpy(f, firstNode, marker) })
  assert.match(again, /--hermes-trust/, 'the new commands are not approved, so the trust step shows')
  assert.equal(existsSync(marker), false, 'the preview starts no recorded Node')
})

test('doctor checks a recorded Node in another folder from its file and never starts that Node (#2215)', async () => {
  const f = fixture(['.codex'])
  const firstNode = replaceableNode(f, 'first-node')
  await setupFrom(f, firstNode, ['--apply', '--json'])
  const movedNode = copyNode(f, 'moved-node')
  const runDoctor = async env => {
    const res = await runWith(f, movedNode, [f.script, '--doctor', '--home', f.home, '--codex-dir', join(f.home, '.codex'), '--grok-dir', join(f.home, '.grok'), '--hermes-dir', join(f.home, '.hermes'), '--json'], { timeoutMs: 60000, env })
    const parsed = JSON.parse(res.stdout)
    return parsed.checks.find(check => check.check === 'setup' && check.agent === 'codex')
  }
  const validMarker = join(f.world.root, 'doctor-valid-node-ran')
  const validSpyEnv = nodeStartSpy(f, firstNode, validMarker)
  const okCheck = await runDoctor(validSpyEnv)
  assert.equal(existsSync(validMarker), false, 'doctor must inspect valid recorded Node from files without starting it')
  assert.equal(okCheck?.installed, true, `doctor must inspect valid recorded Node from files as installed: ${JSON.stringify(okCheck)}`)
  assert.notEqual(okCheck?.code, 'NOT_CHECKED', 'doctor must not defer recorded Node check to NOT_CHECKED')
  const doctorSpyProbe = await runWith(f, movedNode, ['--input-type=module', '-e', `import { spawnSync } from 'node:child_process'; const r = spawnSync(${JSON.stringify(firstNode)}, ['--version'], { stdio: 'ignore' }); if (r.error || r.status !== 0) process.exit(1)`], { timeoutMs: 30000, env: validSpyEnv })
  assert.equal(doctorSpyProbe.status, 0, `${doctorSpyProbe.stdout}\n${doctorSpyProbe.stderr}`)
  assert.ok(existsSync(validMarker) && readFileSync(validMarker, 'utf8').includes('spawnSync'), 'parent-process spy must detect starting firstNode even with --version in doctor test')

  const marker = join(f.world.root, 'doctor-stand-in-ran')
  const standIn = process.platform === 'win32' ? join(f.world.root, 'first-node', 'doctor-stand-in.cmd') : firstNode
  if (process.platform === 'win32') {
    putInPlaceOf(firstNode, 'not a program\n')
    writeFileSync(standIn, `@echo off\r\necho ran>>"${marker}"\r\necho node\r\n`)
    const config = join(f.home, '.codex', 'hooks.json')
    writeFileSync(config, readFileSync(config, 'utf8').replaceAll(JSON.stringify(firstNode).slice(1, -1), JSON.stringify(standIn).slice(1, -1)))
    const manifestPath = join(f.home, '.agent-board', 'install-codex.json')
    writeFileSync(manifestPath, readFileSync(manifestPath, 'utf8').replaceAll(JSON.stringify(firstNode).slice(1, -1), JSON.stringify(standIn).slice(1, -1)))
  } else putInPlaceOf(firstNode, `#!/bin/sh\necho ran >> '${marker}'\necho node\n`)
  const badCheck = await runDoctor()
  assert.equal(existsSync(marker), false, 'doctor must never execute the recorded Node stand-in')
  assert.equal(badCheck?.installed, false, `non-Node recorded path must report installed=false: ${JSON.stringify(badCheck)}`)
  assert.equal(badCheck?.code, 'SETUP_INCOMPLETE', `non-Node recorded path must report SETUP_INCOMPLETE: ${JSON.stringify(badCheck)}`)
})

test('on Windows setup from a Node in another folder keeps the encoded launch it wrote for a Node whose path needs one (#1662)', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const f = fixture(['.codex'])
  // Brackets are not among the characters a hook may start a program by, so the first install encodes the launch.
  await setupFrom(f, copyNode(f, 'node (first)'), ['--apply', '--json'])
  const config = join(f.home, '.codex', 'hooks.json')
  const before = readFileSync(config, 'utf8')
  assert.ok(hookCommands(config).every(command => command.startsWith('powershell.exe ')), 'the first install starts Node inside an encoded launch')
  // With the skill edited, only the encoded launch itself can say which Node the hooks start.
  editSkill(f)
  const plan = await setupFrom(f, copyNode(f, 'moved-node'), ['--apply', '--json'])
  assert.ok(plan.plans[0].changes.every(change => change.file !== config), 'the hooks are not rewritten')
  assert.equal(readFileSync(config, 'utf8'), before, 'the encoded launches stay byte-identical')
})

// The board's hook declarations in this release, by event: everything but the command, which names the fixture's paths.
const codexDeclarations = async () => {
  const f = fixture(['.codex'])
  await apply(f, ['codex'])
  const { hooks } = JSON.parse(readFileSync(join(f.home, '.codex', 'hooks.json'), 'utf8'))
  return Object.fromEntries(Object.entries(hooks).map(([event, [group]]) => [event, group.hooks.map(({ command, ...declared }) => declared)]))
}

const codexHookSlots = async (source, isOlder = false) => {
  const f = fixture(['.codex'])
  await apply(f, ['codex'], source)
  const config = join(f.home, '.codex', 'hooks.json')
  const before = JSON.parse(readFileSync(config, 'utf8'))
  const events = Object.entries(before.hooks)
  assert.equal(events.length, 7, 'All seven Codex hook events are covered')
  for (const [index, [event, groups]] of events.entries()) {
    assert.equal(groups.length, 1, `${event}: the initial install has one board group`)
    const first = { hooks: [{ type: 'command', command: `synthetic-before-${event}`, timeout: 5 }] }
    const last = { hooks: [{ type: 'command', command: `synthetic-after-${event}`, timeout: 5 }] }
    before.hooks[event] = index % 2 === 0 ? [...groups, last] : [first, ...groups, last]
  }
  const text = JSON.stringify(before, null, 2) + '\n'
  writeFileSync(config, text)
  const declarations = isOlder ? await codexDeclarations() : null
  await apply(f, ['codex'])
  // After an older release, the board's hooks keep their slots and commands and take this release's declarations
  // (#1840: the Codex app's Stop waits up to 600 s for the board's answer, so its limit is 610 s); foreign hooks stay as they were.
  const expected = declarations === null ? before : {
    ...before,
    hooks: Object.fromEntries(Object.entries(before.hooks).map(([event, groups]) => [event, groups.map(group =>
      group.hooks.some(hook => hook.command.startsWith('synthetic-')) ? group : { ...group, hooks: group.hooks.map((hook, i) => ({ ...declarations[event][i], command: hook.command })) })])),
  }
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')), expected, 'The board and every foreign hook keep their original slots and declarations')
  if (declarations === null) assert.equal(readFileSync(config, 'utf8'), text, 'An unchanged hook configuration stays byte-identical')
  assertRepeat(await repeatApply(f), ['codex'])
}

test('Codex setup keeps every hook group in its original slot', () => codexHookSlots(repoRoot))

test('Codex 0.25.0 upgrade keeps every hook group in its original slot', async t => {
  const old = oldRelease(t, 'agent-board--v0.25.0')
  if (old) await codexHookSlots(old, true)
})

// J11a of #1303: the 0.25.0 to this release upgrade, with a Codex that answers hooks/list.
// The step count is the commands the person types to finish the upgrade: the setup command
// itself, plus the trust preview and the trust apply whenever the output lists the trust step.
// A stand-in Codex that answers hooks/list from the hooks.json as it is when asked, with the
// trust state from a file the test flips. It reads hooks.json on each call, so an upgrade that
// rewrites the hooks does not stale its answers (the mock in codex-local.test.mjs reads them
// once when it is made). An approval write trusts every hook and is counted in its own file.
const mockCodex = f => {
  const hooksJson = join(f.home, '.codex', 'hooks.json')
  const stateFile = join(f.home, 'mock-codex-state.json')
  const writesFile = join(f.home, 'mock-codex-writes.log')
  writeFileSync(stateFile, JSON.stringify({ trusted: true }))
  const script = `#!/usr/bin/env node
const fs = require('fs');
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  try {
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { capabilities: {} } }) + '\\n');
    } else if (msg.method === 'hooks/list') {
      const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
      const manifest = JSON.parse(fs.readFileSync(${JSON.stringify(hooksJson)}, 'utf8'));
      const expected = Object.entries(manifest.hooks).map(([event, list]) => ({
        event: event[0].toLowerCase() + event.slice(1),
        command: list[0].hooks[0].command,
      }));
      const hooks = expected.map((item, i) => ({
        sourcePath: ${JSON.stringify(hooksJson)},
        eventName: item.event,
        command: item.command,
        key: 'hook-' + i,
        enabled: true,
        currentHash: 'sha256:' + 'a'.repeat(64),
        trustStatus: state.trusted ? 'trusted' : 'untrusted'
      }));
      process.stdout.write(JSON.stringify({ id: msg.id, result: { data: [{ hooks, errors: [] }] } }) + '\\n');
    } else if (msg.method === 'config/batchWrite') {
      fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({ trusted: true }));
      fs.appendFileSync(${JSON.stringify(writesFile)}, 'config/batchWrite\\n');
      process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
    }
  } catch {}
});
`
  const executable = join(f.home, 'bin', 'codex-mock.js')
  mkdirSync(join(f.home, 'bin'), { recursive: true })
  writeFileSync(executable, script, { mode: 0o755 })
  return { executable, stateFile, writesFile }
}

// A home the 0.25.0 tag's own setup made for Codex alone.
const oldCodexHome = async old => {
  const f = fixture(['.codex'])
  await apply(f, ['codex'], old)
  return f
}

// The commands the person types to finish the upgrade: the setup command, plus the trust
// preview and apply whenever the output lists the trust step.
const upgradeSteps = output => 1 + (output.includes('--codex-trust') ? 2 : 0)
const isolatedArgs = f => ['--home', f.home, '--codex-dir', join(f.home, '.codex'), '--grok-dir', join(f.home, '.grok'), '--hermes-dir', join(f.home, '.hermes')]

test('J11a: a 0.25.0 to this release upgrade that keeps Codex trust costs one step and names no trust command (#1303)', async t => {
  const old = taggedRelease(t, 'agent-board--v0.25.0', '0.25.0')
  if (!old) return
  const f = await oldCodexHome(old)
  const mock = mockCodex(f)
  const output = await setup(f, ['--apply', '--codex-bin', mock.executable])
  assert.ok(output.includes("Codex: the board's hooks are still trusted."), `the upgrade says trust held\n${output}`)
  assert.doesNotMatch(output, /--codex-trust/, `no trust command after an upgrade that kept trust\n${output}`)
  assert.equal(upgradeSteps(output), 1, 'one step: the upgrade command')
})

test('J11a: a 0.25.0 to this release upgrade that loses Codex trust names the lost hooks and costs three steps (#1303)', async t => {
  const old = taggedRelease(t, 'agent-board--v0.25.0', '0.25.0')
  if (!old) return
  const f = await oldCodexHome(old)
  const mock = mockCodex(f)
  // The hooks were trusted before the upgrade: the trust preview on the 0.25.0 home says so.
  const before = checked(await run(f, [f.script, ...isolatedArgs(f), '--agent', 'codex', '--codex-trust', '--json', '--codex-bin', mock.executable], { timeoutMs: 60000 }), 'trust preview before the upgrade')
  assert.equal(JSON.parse(before).changes, 0, 'the 0.25.0 hooks were trusted before the upgrade')
  // The upgrade rewrites the board's hooks and Codex no longer trusts them.
  writeFileSync(mock.stateFile, JSON.stringify({ trusted: false }))
  const output = await setup(f, ['--apply', '--codex-bin', mock.executable])
  assert.doesNotMatch(output, /still trusted/, `the upgrade does not claim trust held\n${output}`)
  assert.ok(output.includes('UserPromptSubmit'), `the question names the lost hook\n${output}`)
  assert.ok(output.includes('PostToolUse'), `the question names the new hook\n${output}`)
  assert.match(output, /--codex-trust --codex-bin/, `the trust step is the question\n${output}`)
  assert.equal(upgradeSteps(output), 3, 'three steps: the upgrade, the trust preview, the trust apply')
})

test('J11a: a 0.25.0 to this release upgrade with no Codex to ask keeps the trust step as the question (#1303)', async t => {
  const old = taggedRelease(t, 'agent-board--v0.25.0', '0.25.0')
  if (!old) return
  const f = await oldCodexHome(old)
  // This VM has a real Codex on PATH, so the upgrade runs with a PATH that has no codex on it.
  const output = checked(await run(f, [join(repoRoot, 'scripts', 'setup-agent.mjs'), ...isolatedArgs(f), '--lang', 'en', '--apply'], { timeoutMs: 120000, env: { PATH: '/usr/bin:/bin' } }), 'setup --apply')
  assert.doesNotMatch(output, /still trusted/, `unconfirmed trust is never claimed held\n${output}`)
  assert.match(output, /Codex's program was not found\./, `the question names the missing Codex\n${output}`)
})

test('J11a: a 0.25.0 to this release upgrade that never had Codex trust keeps the trust step (#1303)', async t => {
  const old = taggedRelease(t, 'agent-board--v0.25.0', '0.25.0')
  if (!old) return
  const f = await oldCodexHome(old)
  const mock = mockCodex(f)
  writeFileSync(mock.stateFile, JSON.stringify({ trusted: false }))
  const output = await setup(f, ['--apply', '--codex-bin', mock.executable])
  assert.doesNotMatch(output, /still trusted/, `never-approved hooks are not claimed held\n${output}`)
  assert.match(output, /--codex-trust --codex-bin/, `the first approval stays a step the person takes\n${output}`)
  assert.equal(upgradeSteps(output), 3, 'three steps: the upgrade, the trust preview, the trust apply')
})

// #1799, changed by #2195: a preview starts no Codex, so it cannot know the hooks are trusted and keeps the trust step;
// the quiet path comes back with a receipt (#2212).
test('a setup preview of a 0.25.0 home whose hooks Codex trusts starts no Codex and keeps the trust step, while the apply after it reads Codex back (#1799, #2195)', async t => {
  const old = taggedRelease(t, 'agent-board--v0.25.0', '0.25.0')
  if (!old) return
  const f = await oldCodexHome(old)
  const mock = mockCodex(f)
  // As in the upgrade walk: setup also finds an agent the person has not set up yet, so this run is not a repair.
  mkdirSync(join(f.home, '.cursor'), { recursive: true })
  const hooks = readFileSync(join(f.home, '.codex', 'hooks.json'), 'utf8')
  const preview = await setup(f, ['--codex-bin', mock.executable])
  assert.match(preview, /--apply/, `the preview still names the apply\n${preview}`)
  assert.match(preview, /--codex-trust/, `the trust step stays: no Codex is started to read it\n${preview}`)
  assert.equal(readFileSync(join(f.home, '.codex', 'hooks.json'), 'utf8'), hooks, 'the preview wrote no hook')
  assert.equal(existsSync(mock.writesFile), false, 'the preview wrote no approval')
  const output = await setup(f, ['--apply', '--codex-bin', mock.executable])
  // The apply is the person's own explicit command with the Codex they named, and reads Codex back after it (unchanged by #2195).
  assert.ok(output.includes("Codex: the board's hooks are still trusted."), `the apply agrees\n${output}`)
  assert.doesNotMatch(output, /--codex-trust/, output)
})

test('a setup preview of a 0.25.0 home whose hooks Codex does not trust still names the trust step (#1799)', async t => {
  const old = taggedRelease(t, 'agent-board--v0.25.0', '0.25.0')
  if (!old) return
  const f = await oldCodexHome(old)
  const mock = mockCodex(f)
  writeFileSync(mock.stateFile, JSON.stringify({ trusted: false }))
  const preview = await setup(f, ['--codex-bin', mock.executable])
  assert.match(preview, /--codex-trust --codex-bin/, `the trust step stays while Codex does not trust the hooks\n${preview}`)
})

test('a setup repair preview whose hooks Codex trusts starts no Codex and keeps the trust step (#1799, #2195)', async () => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  await apply(f, ['codex'])
  checked(await run(f, [f.script, ...isolatedArgs(f), '--agent', 'codex', '--codex-trust', '--apply', '--json', '--codex-bin', mock.executable], { timeoutMs: 60000 }), 'the board approves its hooks')
  // A one-agent repair: the board script is gone, and the hooks setup wrote are as they were.
  rmSync(f.script)
  const preview = await setup(f, ['--codex-bin', mock.executable])
  assert.match(preview, /--apply/, `the preview names the repair\n${preview}`)
  assert.match(preview, /--codex-trust/, `the trust step stays: no Codex is started to read it\n${preview}`)
})

test('a setup repair preview keeps the trust step when the Codex it asks fails or never answers (#1799)', async () => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  await apply(f, ['codex'])
  checked(await run(f, [f.script, ...isolatedArgs(f), '--agent', 'codex', '--codex-trust', '--apply', '--json', '--codex-bin', mock.executable], { timeoutMs: 60000 }), 'the board approves its hooks')
  rmSync(f.script)
  // One stand-in stops at once; the other answers initialize and then never answers hooks/list, so the read times out.
  const failing = join(f.home, 'bin', 'codex-fails.js'), silent = join(f.home, 'bin', 'codex-silent.js')
  writeFileSync(failing, 'process.exit(1)\n')
  writeFileSync(silent, `require('readline').createInterface({ input: process.stdin }).on('line', line => { const m = JSON.parse(line); if (m.method === 'initialize') process.stdout.write(JSON.stringify({ id: m.id, result: { capabilities: {} } }) + '\\n') })\n`)
  for (const codex of [failing, silent]) {
    const preview = await setup(f, ['--codex-bin', codex])
    assert.match(preview, /--codex-trust --codex-bin/, `no answer keeps the trust step\n${preview}`)
  }
})

// A Codex found only on PATH: a stand-in that writes a line to a log each time it starts. POSIX only: on Windows setup
// finds codex.exe, .cmd or .ps1, which this stand-in cannot be.
const pathCodex = (f, mock) => {
  const bin = join(f.home, 'path-bin'), log = join(f.home, 'path-codex.log')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'codex'), `#!/bin/sh\necho start >> ${JSON.stringify(log)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(mock.executable)} "$@"\n`, { mode: 0o755 })
  return { env: { PATH: [bin, '/usr/bin', '/bin'].join(':') }, log }
}
const previewWith = async (f, env) => checked(await run(f, [join(repoRoot, 'scripts', 'setup-agent.mjs'), ...isolatedArgs(f), '--lang', 'en'], { timeoutMs: 120000, env }), 'setup preview')

test('a setup preview that also sets up a new agent starts no Codex found only on PATH (#1806)', { skip: process.platform === 'win32' && 'POSIX stand-in' }, async () => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  await apply(f, ['codex'])
  rmSync(f.script)
  mkdirSync(join(f.home, '.cursor'), { recursive: true })
  const codex = pathCodex(f, mock)
  const preview = await previewWith(f, codex.env)
  assert.equal(existsSync(codex.log), false, `the preview started no Codex\n${preview}`)
  assert.match(preview, /--codex-trust/, `without a read the trust step stays\n${preview}`)
})

test('a setup repair preview starts no Codex found only on PATH, and keeps the trust step (#1806)', { skip: process.platform === 'win32' && 'POSIX stand-in' }, async () => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  await apply(f, ['codex'])
  checked(await run(f, [f.script, ...isolatedArgs(f), '--agent', 'codex', '--codex-trust', '--apply', '--json', '--codex-bin', mock.executable], { timeoutMs: 60000 }), 'the board approves its hooks')
  rmSync(f.script)
  // The repair starts no PATH-found Codex before the question: the trust is read only through a path the person
  // named, so with none named the trust step stays (round-3 P1). The mock would answer trusted; no read happens.
  const codex = pathCodex(f, mock)
  const preview = await previewWith(f, codex.env)
  assert.equal(existsSync(codex.log), false, `the preview started no Codex\n${preview}`)
  assert.match(preview, /--apply/, `the preview names the repair\n${preview}`)
  assert.match(preview, /--codex-trust/, `the trust step stays without a named Codex\n${preview}`)
})

test('a setup preview of an unchanged install starts no Codex found only on PATH, and names the trust step (#1806, #2195)', { skip: process.platform === 'win32' && 'POSIX stand-in' }, async () => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  await apply(f, ['codex'])
  checked(await run(f, [f.script, ...isolatedArgs(f), '--agent', 'codex', '--codex-trust', '--apply', '--json', '--codex-bin', mock.executable], { timeoutMs: 60000 }), 'the board approves its hooks')
  // Nothing is removed, but a preview is never a yes: it starts no program, so trust is not known and the step stays (#2195).
  const codex = pathCodex(f, mock)
  const preview = await previewWith(f, codex.env)
  assert.equal(existsSync(codex.log), false, `the preview started no Codex\n${preview}`)
  assert.match(preview, /--codex-trust/, `the trust step stays\n${preview}`)
})

test('a setup preview of an install whose record only needs rewriting starts no Codex found only on PATH, and keeps the trust step (#1806)', { skip: process.platform === 'win32' && 'POSIX stand-in' }, async () => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  await apply(f, ['codex'])
  checked(await run(f, [f.script, ...isolatedArgs(f), '--agent', 'codex', '--codex-trust', '--apply', '--json', '--codex-bin', mock.executable], { timeoutMs: 60000 }), 'the board approves its hooks')
  // The record is current in every field, but its text is not the canonical one: compacted, then without the
  // final newline. Either way the plan rewrites the record alone, so the preview reads no trust through a
  // PATH-found Codex before the question (round-4 P1). The mock would answer trusted; no read happens.
  const record = join(f.home, '.agent-board', 'install-codex.json')
  const stored = readFileSync(record, 'utf8')
  const codex = pathCodex(f, mock)
  for (const rewrite of [JSON.stringify(JSON.parse(stored)), stored.replace(/\n$/, '')]) {
    writeFileSync(record, rewrite)
    const preview = await previewWith(f, codex.env)
    assert.equal(existsSync(codex.log), false, `the preview started no Codex\n${preview}`)
    assert.match(preview, /--apply/, `the preview names the repair\n${preview}`)
    assert.match(preview, /--codex-trust/, `the trust step stays without a named Codex\n${preview}`)
  }
})

test('an update plan starts no Codex found only on PATH and reports the trust as not read (#1806, #2195)', { skip: process.platform === 'win32' && 'POSIX stand-in' }, async () => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  await apply(f, ['codex'])
  checked(await run(f, [f.script, ...isolatedArgs(f), '--agent', 'codex', '--codex-trust', '--apply', '--json', '--codex-bin', mock.executable], { timeoutMs: 60000 }), 'the board approves its hooks')
  // The plan is made before any yes (#2195): it names the Codex it would ask and reads nothing from it.
  writeFileSync(mock.stateFile, JSON.stringify({ trusted: false }))
  const codex = pathCodex(f, mock)
  const plan = JSON.parse(checked(await run(f, [f.script, ...isolatedArgs(f), '--agent', 'codex', '--codex-setup', '--update', '--json', '--lang', 'en'], { timeoutMs: 120000, env: codex.env }), 'update plan'))
  assert.equal(existsSync(codex.log), false, `the update started no Codex\n${JSON.stringify(plan.update)}`)
  assert.equal(plan.update.trust, 'unknown', `the update reports the trust as not read\n${JSON.stringify(plan.update)}`)
})

test('a setup preview that rewrites the board\'s Codex hooks keeps the trust step even while Codex trusts them now (#1799)', async () => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  await apply(f, ['codex'])
  // The hooks setup wrote are gone from hooks.json, so the preview plans to write them again: Codex has not
  // seen those definitions yet, so the preview cannot know it will trust them.
  writeFileSync(join(f.home, '.codex', 'hooks.json'), '{"hooks":{}}\n')
  const preview = await setup(f, ['--codex-bin', mock.executable])
  assert.match(preview, /--codex-trust --codex-bin/, `the trust step stays when setup rewrites the hooks\n${preview}`)
})

// J11a of #1303, round 2: the upgrade asks the Codex the person selected with --codex-dir,
// not the inherited home. This mock answers from the home its environment names, and records
// every home it was asked about, so a read-back for the wrong home is visible: the inherited
// home holds the 0.25.0 hooks of another profile, while the selected directory holds this
// release's hooks and the trust state the test flips.
const mockCodexEnv = f => {
  const homesFile = join(f.home, 'mock-codex-homes.json')
  writeFileSync(homesFile, '[]')
  const methodsFile = join(f.home, 'mock-codex-methods.json')
  writeFileSync(methodsFile, '[]')
  const script = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const home = process.env.CODEX_HOME || ${JSON.stringify(join(f.home, '.codex'))};
const hooksJson = path.join(home, 'hooks.json');
const stateFile = path.join(home, 'mock-codex-state.json');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  try {
    const msg = JSON.parse(line);
    const methods = JSON.parse(fs.readFileSync(${JSON.stringify(methodsFile)}, 'utf8'));
    methods.push(msg.method);
    fs.writeFileSync(${JSON.stringify(methodsFile)}, JSON.stringify(methods));
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { capabilities: {} } }) + '\\n');
    } else if (msg.method === 'hooks/list') {
      const homes = JSON.parse(fs.readFileSync(${JSON.stringify(homesFile)}, 'utf8'));
      homes.push(process.env.CODEX_HOME ?? '(unset)');
      fs.writeFileSync(${JSON.stringify(homesFile)}, JSON.stringify(homes));
      let trusted = false;
      try { trusted = JSON.parse(fs.readFileSync(stateFile, 'utf8')).trusted === true } catch {}
      const manifest = JSON.parse(fs.readFileSync(hooksJson, 'utf8'));
      const expected = Object.entries(manifest.hooks).map(([event, list]) => ({
        event: event[0].toLowerCase() + event.slice(1),
        command: list[0].hooks[0].command,
      }));
      const hooks = expected.map((item, i) => ({
        sourcePath: hooksJson,
        eventName: item.event,
        command: item.command,
        key: 'hook-' + i,
        enabled: true,
        currentHash: 'sha256:' + 'a'.repeat(64),
        trustStatus: trusted ? 'trusted' : 'untrusted'
      }));
      process.stdout.write(JSON.stringify({ id: msg.id, result: { data: [{ hooks, errors: [] }] } }) + '\\n');
    }
  } catch {}
});
`
  const executable = join(f.home, 'bin', 'codex-mock.js')
  mkdirSync(join(f.home, 'bin'), { recursive: true })
  writeFileSync(executable, script, { mode: 0o755 })
  return { executable, homesFile, methodsFile }
}

// A home the 0.25.0 tag's own setup made for Codex alone, in an explicit directory
// that is not the inherited Codex home (the fixture's CODEX_HOME is f.home/.codex).
const oldCodexHomeIn = async old => {
  const f = fixture(['.codex', '.codex-alt'])
  const alt = join(f.home, '.codex-alt')
  const out = checked(await run(f, [join(old, 'scripts', 'setup-agent.mjs'), '--home', f.home, '--codex-dir', alt, '--grok-dir', join(f.home, '.grok'), '--hermes-dir', join(f.home, '.hermes'), '--lang', 'en', '--agent', 'codex', '--apply', '--json'], { timeoutMs: 120000 }), 'old setup --apply')
  const plan = JSON.parse(out)
  assert.deepEqual(plan.targets, ['codex'], 'the old setup targets Codex alone')
  assert.equal(plan.applied, true, 'the old setup applied')
  assert.ok(existsSync(f.script), 'the old setup wrote the board script')
  return { f, alt }
}

const upgradeIn = (f, alt, mock) => run(f, [join(repoRoot, 'scripts', 'setup-agent.mjs'), '--home', f.home, '--codex-dir', alt, '--grok-dir', join(f.home, '.grok'), '--hermes-dir', join(f.home, '.hermes'), '--lang', 'en', '--agent', 'codex', '--apply', '--codex-bin', mock.executable], { timeoutMs: 120000 })

const readBackHomes = mock => JSON.parse(readFileSync(mock.homesFile, 'utf8'))
const readBackMethods = mock => JSON.parse(readFileSync(mock.methodsFile, 'utf8'))
const assertReadBackHome = (mock, alt) => {
  const homes = readBackHomes(mock)
  assert.ok(homes.length >= 1, 'the read-back asked Codex')
  for (const home of homes) assert.equal(resolve(home), resolve(alt), `the read-back asked the selected directory, not ${home}`)
}

test('J11a: a 0.25.0 to this release upgrade in an explicit Codex directory asks that directory, not the inherited home (#1303)', async t => {
  const old = taggedRelease(t, 'agent-board--v0.25.0', '0.25.0')
  if (!old) return
  const { f, alt } = await oldCodexHomeIn(old)
  const mock = mockCodexEnv(f)
  copyFileSync(join(alt, 'hooks.json'), join(f.home, '.codex', 'hooks.json'))
  writeFileSync(join(alt, 'mock-codex-state.json'), JSON.stringify({ trusted: true }))
  writeFileSync(join(f.home, '.codex', 'mock-codex-state.json'), JSON.stringify({ trusted: false }))
  // The selected profile holds a config the preview must not touch: the read-back is
  // read-only, so it sends no approval write and the file's bytes are unchanged.
  const config = join(alt, 'config.toml')
  const configBytes = 'trust = "board"\n'
  writeFileSync(config, configBytes)
  const output = checked(await upgradeIn(f, alt, mock), 'setup --apply')
  assert.ok(output.includes("Codex: the board's hooks are still trusted."), `the upgrade says trust held\n${output}`)
  // The apply read Codex back for trust, so it then names the version Codex gives (this stand-in names none), after the trust
  // line: the version read follows the trust read-back (#2038).
  const lines = output.split('\n')
  const versionLine = lines.findIndex(line => line.startsWith('Codex: names no version, so the board reads it as older than the 0.169.0'))
  assert.ok(versionLine > lines.indexOf("Codex: the board's hooks are still trusted."), `the version line follows the trust line\n${output}`)
  assert.doesNotMatch(output, /--codex-trust/, `no trust command after an upgrade that kept trust\n${output}`)
  assert.equal(upgradeSteps(output), 1, 'one step: the upgrade command')
  assertReadBackHome(mock, alt)
  assert.ok(readBackMethods(mock).includes('hooks/list'), 'the read-back asked Codex for its hooks')
  assert.ok(!readBackMethods(mock).includes('config/batchWrite'), 'the preview sent no approval write')
  assert.equal(readFileSync(config, 'utf8'), configBytes, 'the preview left the selected profile untouched')
})

test('J11a: a 0.25.0 to this release upgrade in an explicit Codex directory that loses trust names the directory in the trust command (#1303)', async t => {
  const old = taggedRelease(t, 'agent-board--v0.25.0', '0.25.0')
  if (!old) return
  const { f, alt } = await oldCodexHomeIn(old)
  const mock = mockCodexEnv(f)
  copyFileSync(join(alt, 'hooks.json'), join(f.home, '.codex', 'hooks.json'))
  writeFileSync(join(alt, 'mock-codex-state.json'), JSON.stringify({ trusted: false }))
  writeFileSync(join(f.home, '.codex', 'mock-codex-state.json'), JSON.stringify({ trusted: false }))
  const output = checked(await upgradeIn(f, alt, mock), 'setup --apply')
  assert.doesNotMatch(output, /still trusted/, `the upgrade does not claim trust held\n${output}`)
  assert.ok(output.includes('UserPromptSubmit'), `the question names the lost hook\n${output}`)
  assert.ok(output.includes('PostToolUse'), `the question names the new hook\n${output}`)
  assert.match(output, /--codex-trust --codex-bin/, `the trust step is the question\n${output}`)
  assert.ok(output.includes('--codex-dir') && (output.includes(`--codex-dir ${alt}`) || output.includes(`--codex-dir '${alt}'`)), `the trust command names the selected directory\n${output}`)
  assert.equal(upgradeSteps(output), 3, 'three steps: the upgrade, the trust preview, the trust apply')
  assertReadBackHome(mock, alt)
})

// setup --update of #1314 (milestone M2), rows 1 to 14 and 25 of the issue's Cases. An update asks one question only
// when a hook's command changes, code a host loads changes, the host's trust needs the person, or the release starts a
// new use of the network or of files; otherwise it updates and prints one line. Nothing is written before the yes.
// J11b updates to a locally built next version: this tree with a higher package version, so the installed files are
// current and only the version moves (state S1). Each case then changes one thing an earlier build would have left.
let nextFolder
const nextBuild = () => {
  if (nextFolder) return nextFolder
  const folder = tempFolder()
  for (const part of ['scripts', 'hooks', 'bin']) cpSync(join(repoRoot, part), join(folder, part), { recursive: true })
  writeFileSync(join(folder, 'package.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')), version: '99.0.0' }, null, 2))
  nextFolder = folder
  return folder
}
// setup --update from a release's files, in a terminal (setup's test seam with piped input) unless told otherwise.
const update = (f, args = [], { source = nextBuild(), input = '', terminal = true, env = {} } = {}) => run(f, [join(source, 'scripts', 'setup-agent.mjs'), ...isolatedArgs(f), '--lang', 'en', '--update', ...args], { input, timeoutMs: 180000, env: { ...(terminal ? { AGENT_BOARD_SETUP_TTY: '1' } : {}), ...env } })
// The steps an update costs the person (moment 1 of the 0.25.1 plan): each question answered, plus the trust preview and
// apply whenever a trust command is printed. 0.25.0 has no version check, so from it learning of the release and typing the
// command count too (J11a); from 0.25.1 on the board starts the update itself (M3), so J11b counts neither.
const updateSteps = (output, isFrom025 = false) => (isFrom025 ? 2 : 0) + output.split('[y/N]').length - 1 + (output.includes('--codex-trust') ? 2 : 0)
const questions = output => output.split('[y/N]').length - 1
// #2146: what an update shows before its answer, and the file that holds what the question leaves out (the old and new hook
// commands, the files the hosts load, the files the person edited). The file is the one thing a question writes before a yes.
const questionText = output => `${output.split('[y/N]')[0]}[y/N]`
const detailsFile = f => join(f.home, '.agent-board', 'update-details.txt')
const withoutDetails = entries => entries.filter(([name]) => name !== '.agent-board/update-details.txt')
const assertShort = text => {
  const lines = text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
  assert.ok(lines.length <= 6, `${lines.length} lines\n${text}`)
  assert.ok([...lines.join('\n')].length <= 400, `${[...lines.join('\n')].length} characters\n${text}`)
  assert.equal(text.includes('eval('), false, text)
  assert.doesNotMatch(text, /[A-Za-z0-9+/=_-]{40,}/, 'no base64 run of 40 characters or more')
}
const sha256 = text => createHash('sha256').update(text).digest('hex')
const recordOf = (f, agent) => join(f.home, '.agent-board', `install-${agent}.json`)
const readRecord = (f, agent) => JSON.parse(readFileSync(recordOf(f, agent), 'utf8'))
const editRecord = (f, agent, change) => {
  const record = readRecord(f, agent)
  change(record)
  writeFileSync(recordOf(f, agent), `${JSON.stringify(record, null, 2)}\n`)
}
const installedAgents = f => readdirSync(join(f.home, '.agent-board')).map(name => /^install-([a-z]+)\.json$/.exec(name)?.[1]).filter(Boolean)
const writesOf = mock => existsSync(mock.writesFile) ? readFileSync(mock.writesFile, 'utf8').split('\n').filter(Boolean).length : 0
// S2: an earlier build wrote another command for one of the board's hooks, in the host's config and in setup's record.
const olderHook = (f, agent, config, index = 0) => {
  const file = join(f.home, config), hooks = JSON.parse(readFileSync(file, 'utf8'))
  let changed
  editRecord(f, agent, record => {
    const event = Object.keys(record.groups)[index], group = record.groups[event]
    const at = hooks.hooks[event].findIndex(entry => JSON.stringify(entry) === JSON.stringify(group))
    assert.ok(at >= 0, `${agent}: the record's ${event} group is in ${config}`)
    const now = group.command ?? group.hooks[0].command, older = `${now} --older-hook`
    const aged = group.command === undefined ? { ...group, hooks: [{ ...group.hooks[0], command: older }] } : { ...group, command: older }
    hooks.hooks[event][at] = aged
    record.groups[event] = aged
    changed = { event, now, older }
  })
  writeFileSync(file, `${JSON.stringify(hooks, null, 2)}\n`)
  return changed
}
// S3: the board script an earlier build wrote, still recorded as setup's own, so an update replaces it.
const olderScript = f => {
  const text = `${readFileSync(f.script, 'utf8')}\n// an earlier build\n`
  writeFileSync(f.script, text)
  for (const agent of installedAgents(f)) editRecord(f, agent, record => {
    for (const file of Object.keys(record.files)) if (resolve(file) === resolve(f.script)) record.files[file] = sha256(text)
  })
}
// A text file an earlier build wrote: an update replaces it without a question, since no host loads it as code.
const olderSkill = f => {
  const file = sharedSkill(f), text = `${readFileSync(file, 'utf8')}\n<!-- an earlier build -->\n`
  writeFileSync(file, text)
  for (const agent of installedAgents(f)) editRecord(f, agent, record => {
    for (const one of Object.keys(record.files)) if (resolve(one) === resolve(file)) record.files[one] = sha256(text)
  })
  return file
}
// S4: records from before the release that added the new uses, so the update names each one.
const beforeUses = f => { for (const agent of installedAgents(f)) editRecord(f, agent, record => { delete record.version }) }

// #2195: Codex's trust is not known before the yes, so an update with nothing else to ask asks the one Codex question.
const askCodex = /- Ask Codex at .* whether it still trusts the board's hooks, and approve them if not\r?\n/
test('J11b: an update with nothing else to ask asks only the one Codex question and counts 1 step (#2195)', async () => {
  const f = fixture(['.codex', '.config/opencode'])
  const mock = mockCodex(f)
  await apply(f, ['codex', 'opencode'])
  const output = checked(await update(f, ['--codex-bin', mock.executable], { input: 'y\n' }), 'setup --update')
  assert.match(output, askCodex, output)
  assert.ok(output.endsWith("Agent Board updated to 99.0.0.\nUpdated the board's files for Codex.\n"), output)
  assert.equal(updateSteps(output), 1, 'one step: the yes')
  for (const agent of ['codex', 'opencode']) assert.equal(readRecord(f, agent).version, newestUse, `${agent}: the record names the newest use's version`)
})

test('a second update of a current home writes nothing and asks only the one Codex question (#2195)', async () => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  await apply(f, ['codex'])
  checked(await update(f, ['--codex-bin', mock.executable], { input: 'y\n' }), 'first update')
  const before = snapshot(f.home)
  const output = checked(await update(f, ['--codex-bin', mock.executable], { input: 'y\n' }), 'second update')
  assert.match(output, askCodex, output)
  assert.ok(output.endsWith('Agent Board is up to date (99.0.0).\n'), output)
  assert.deepEqual(snapshot(f.home), before, 'the second update writes nothing')
})

// #1314: a host folder an earlier setup was given comes back from the install record, so an update run without that flag,
// and with the environment naming the host's usual folder, updates the install where it is instead of stopping on a conflict.
test('an update of an OpenCode installed in a folder setup was given updates it there without the flag', async () => {
  const f = fixture(['custom/opencode'])
  const folder = join(f.home, 'custom', 'opencode')
  await setup(f, ['--agent', 'opencode', '--opencode-dir', folder, '--apply', '--json'])
  const plugin = join(folder, 'plugins', 'agent-board-local.js')
  assert.ok(existsSync(plugin), 'setup wrote the plugin in the folder it was given')
  olderScript(f)
  const output = checked(await update(f, [], { input: '' }), 'setup --update')
  assert.equal(questions(output), 0, output)
  assert.ok(output.includes('Agent Board updated to 99.0.0'), output)
  assert.equal(output.includes('conflict'), false, output)
  assert.equal(readFileSync(f.script, 'utf8').includes('// an earlier build'), false, 'the board script was updated')
  assert.equal(readRecord(f, 'opencode').version, newestUse, 'the record names the newest use\'s version')
  assert.ok(existsSync(plugin), 'the plugin stays in the folder setup was given')
  assert.equal(existsSync(join(f.home, '.config', 'opencode', 'plugins', 'agent-board-local.js')), false, 'nothing was written in the usual folder')
})

// #1314: a skill the person already had in that folder is recorded as the `.new` copy setup wrote beside it, which names the
// folder too; and an update of one agent leaves another host's folder out of the command it prints.
test('an update of a DeepSeek installed in a folder that held its own skill updates it there, and a Codex-only update leaves that folder out', async () => {
  const f = fixture(['.codex', 'custom/dsh/skills/agent-board'])
  const mock = mockCodex(f)
  const folder = join(f.home, 'custom', 'dsh'), skill = join(folder, 'skills', 'agent-board', 'SKILL.md')
  writeFileSync(skill, '# my own skill\n')
  await setup(f, ['--agent', 'codex', '--apply', '--json'])
  await setup(f, ['--agent', 'deepseek', '--deepseek-dir', folder, '--apply', '--json'])
  assert.ok(Object.keys(readRecord(f, 'deepseek').files).some(file => resolve(file) === resolve(`${skill}.new`)), 'setup recorded the copy beside the person\'s skill')
  olderScript(f)
  const codexOnly = await update(f, ['--agent', 'codex', '--codex-bin', mock.executable], { terminal: false })
  assert.equal(codexOnly.status, 3, `${codexOnly.stderr}\n${codexOnly.stdout}`)
  assert.match(codexOnly.stdout, /To update, run this in a terminal and answer y: .*--update/, codexOnly.stdout)
  assert.equal(codexOnly.stdout.includes('--deepseek-dir'), false, codexOnly.stdout)
  const output = checked(await update(f, ['--codex-bin', mock.executable], { input: 'y\n' }), 'setup --update')
  assert.equal(questions(output), 1, output)
  assert.ok(output.includes('Agent Board updated to 99.0.0'), output)
  assert.equal(output.includes('conflict'), false, output)
  assert.equal(readFileSync(f.script, 'utf8').includes('// an earlier build'), false, 'the board script was updated')
  assert.equal(readRecord(f, 'deepseek').version, newestUse, 'the record names the newest use\'s version')
  assert.equal(readFileSync(skill, 'utf8'), '# my own skill\n', 'the person\'s skill stays as it was')
  assert.equal(existsSync(join(f.home, '.dsh')), false, 'nothing was written in the usual folder')
})

// #1314: only what setup writes names a folder. It writes a `.new` copy only beside a text file, so a plugin's `.new` names
// none, and on Windows the shared skill's copy spelled in other case is still the shared skill; a DeepSeek installed in a
// folder setup was given still gets that folder.
test('an update takes a host folder only from what setup writes', async () => {
  const f = fixture(['.config/opencode', 'custom/dsh'])
  const folder = join(f.home, 'custom', 'dsh')
  await setup(f, ['--agent', 'opencode', '--apply', '--json'])
  await setup(f, ['--agent', 'deepseek', '--deepseek-dir', folder, '--apply', '--json'])
  const first = (agent, file) => editRecord(f, agent, record => { record.files = { [file]: sha256('odd'), ...record.files } })
  first('opencode', join(f.home, 'elsewhere', 'plugins', 'agent-board-local.js.new'))
  if (process.platform === 'win32') first('deepseek', join(f.home.toUpperCase(), '.agents', 'skills', 'agent-board', 'SKILL.md.new'))
  olderScript(f)
  const result = await update(f, [], { terminal: false })
  // The odd entries also stop their hosts on a conflict, as before this change, so the command printed may be the retry.
  assert.match(result.stdout, /(?:To update, run this in a terminal and answer y|Retry after fixing the conflicting files): .*--update/, `${result.stderr}\n${result.stdout}`)
  assert.equal(result.stdout.includes('--opencode-dir'), false, result.stdout)
  assert.ok(result.stdout.includes('--deepseek-dir') && result.stdout.includes(folder), result.stdout)
})

// #1314: a record whose entries name more than one folder (the shared skill under another spelling of the home, as a
// junction or a short name gives) names none, so that update stops as it did before rather than print a wrong folder;
// an OpenCode installed in a folder setup was given still gets that folder.
test('an update adds a host folder only when the record names exactly one', async () => {
  const f = fixture(['custom/opencode', '.dsh'])
  const folder = join(f.home, 'custom', 'opencode')
  await setup(f, ['--agent', 'opencode', '--opencode-dir', folder, '--apply', '--json'])
  await setup(f, ['--agent', 'deepseek', '--apply', '--json'])
  editRecord(f, 'deepseek', record => { record.files = { [join(f.home, 'alias', '.agents', 'skills', 'agent-board', 'SKILL.md')]: sha256('shared'), ...record.files } })
  olderScript(f)
  const result = await update(f, [], { terminal: false })
  assert.match(result.stdout, /(?:To update, run this in a terminal and answer y|Retry after fixing the conflicting files): .*--update/, `${result.stderr}\n${result.stdout}`)
  assert.equal(result.stdout.includes('--deepseek-dir'), false, result.stdout)
  assert.ok(result.stdout.includes('--opencode-dir') && result.stdout.includes(folder), result.stdout)
})

// #1785: setup records each host folder it used as `hostDir`, so an update finds it again for every host with a folder flag
// of its own, Codex and Grok included. These runs name only --home, so no folder comes from the call unless the test adds one.
const bareSetup = async (f, args) => checked(await run(f, [join(repoRoot, 'scripts', 'setup-agent.mjs'), '--home', f.home, '--lang', 'en', ...args], { timeoutMs: 120000 }), `setup ${args.join(' ')}`)
const bareUpdate = (f, args = [], { input = 'y\n', terminal = true, env = {} } = {}) => run(f, [join(nextBuild(), 'scripts', 'setup-agent.mjs'), '--home', f.home, '--lang', 'en', '--update', ...args], { input, timeoutMs: 180000, env: { ...(terminal ? { AGENT_BOARD_SETUP_TTY: '1' } : {}), ...env } })
const emptyFolder = (f, ...parts) => { const folder = join(f.home, ...parts); mkdirSync(folder, { recursive: true }); return folder }
const boardHead = f => JSON.parse(readFileSync(f.script, 'utf8').split('\n', 1)[0].replace(/^globalThis\.AGENT_BOARD = /, ''))

test('an update of a Codex installed with --codex-dir updates it there without the flag', async () => {
  const f = fixture(['custom/codex'])
  const folder = join(f.home, 'custom', 'codex'), other = emptyFolder(f, 'other-codex')
  await bareSetup(f, ['--agent', 'codex', '--codex-dir', folder, '--apply', '--json'])
  assert.ok(existsSync(join(folder, 'hooks.json')), 'setup wrote the hooks in the folder it was given')
  // A stand-in Codex that trusts the hooks in the folder it is asked about, so the update asks only about the script.
  const mock = mockCodexEnv(f)
  writeFileSync(join(folder, 'mock-codex-state.json'), JSON.stringify({ trusted: true }))
  olderScript(f)
  const output = checked(await bareUpdate(f, ['--codex-bin', mock.executable], { env: { ...codexHomes(other) } }), 'setup --update')
  assert.ok(output.includes('Agent Board updated to 99.0.0'), output)
  assert.deepEqual([...new Set(JSON.parse(readFileSync(mock.homesFile, 'utf8')))], [folder], 'Codex was asked about the recorded folder only')
  assert.equal(output.includes('conflict'), false, output)
  assert.equal(readFileSync(f.script, 'utf8').includes('// an earlier build'), false, 'the board script was updated')
  assert.equal(readRecord(f, 'codex').version, newestUse, 'the record names the newest use\'s version')
  assert.deepEqual(readdirSync(other), [], 'nothing was written in the folder CODEX_HOME names')
})

test('an update of a Grok installed with a relative --grok-dir updates it there without the flag', async () => {
  const f = fixture(['custom/grok'])
  const folder = join(f.home, 'custom', 'grok'), other = emptyFolder(f, 'other-grok')
  // run() starts in the world's root, which holds the home as host/.
  await bareSetup(f, ['--agent', 'grok', '--grok-dir', join('host', 'custom', 'grok'), '--apply', '--json'])
  assert.ok(existsSync(join(folder, 'hooks', 'agent-board-local.json')), 'setup wrote the hooks in the folder it was given')
  assert.equal(readRecord(f, 'grok').hostDir, folder, 'the record names the folder, resolved')
  olderScript(f)
  const output = checked(await bareUpdate(f, [], { env: { GROK_HOME: other } }), 'setup --update')
  assert.ok(output.includes('Agent Board updated to 99.0.0'), output)
  assert.equal(output.includes('conflict'), false, output)
  assert.equal(readRecord(f, 'grok').version, newestUse, 'the record names the newest use\'s version')
  assert.deepEqual(readdirSync(other), [], 'nothing was written in the folder GROK_HOME names')
})

// #1785 (V-U2 of the 2026-12-02 audit): Grok's folder is resolved as Codex's is, so its recorded config is absolute too
// and names the folder an update reads back.
test('a relative --grok-dir is stored as an absolute folder', async () => {
  const f = fixture(['custom/grok'])
  const folder = join(f.home, 'custom', 'grok')
  // run() starts in the world's root, which holds the home as host/.
  await bareSetup(f, ['--agent', 'grok', '--grok-dir', join('host', 'custom', 'grok'), '--apply', '--json'])
  const record = readRecord(f, 'grok')
  assert.equal(record.hostDir, folder, 'the record names the folder, resolved')
  assert.equal(record.config, join(folder, 'hooks', 'agent-board-local.json'), 'the record names the config by its absolute path')
})

test("a record's hostDir is used before the recorded file paths", async () => {
  const f = fixture(['b/opencode', '.config/opencode'])
  const folder = join(f.home, 'b', 'opencode')
  await bareSetup(f, ['--agent', 'opencode', '--opencode-dir', folder, '--apply', '--json'])
  assert.equal(readRecord(f, 'opencode').hostDir, folder, 'the record names the folder')
  // A look-alike under C, as another spelling of the folder would leave: by the paths alone the record names two folders.
  editRecord(f, 'opencode', record => { record.files = { [join(f.home, 'c', 'opencode', 'plugins', 'agent-board-local.js')]: sha256('look-alike'), ...record.files } })
  olderScript(f)
  const result = await bareUpdate(f, [], { terminal: false })
  assert.match(result.stdout, /(?:To update, run this in a terminal and answer y|Retry after fixing the conflicting files): .*--update/, `${result.stderr}\n${result.stdout}`)
  assert.ok(result.stdout.includes('--opencode-dir') && result.stdout.includes(folder), result.stdout)
  assert.equal(result.stdout.includes(join(f.home, 'c', 'opencode')), false, result.stdout)
})

test('an update of a record from before hostDir takes the folder of its recorded config, and the path match only when there is neither', async () => {
  const f = fixture(['custom/codex', 'custom/opencode'])
  const codexFolder = join(f.home, 'custom', 'codex'), opencodeFolder = join(f.home, 'custom', 'opencode')
  const other = emptyFolder(f, 'other-codex')
  await bareSetup(f, ['--agent', 'codex', '--codex-dir', codexFolder, '--apply', '--json'])
  await bareSetup(f, ['--agent', 'opencode', '--opencode-dir', opencodeFolder, '--apply', '--json'])
  for (const agent of ['codex', 'opencode']) editRecord(f, agent, record => { delete record.hostDir })
  assert.equal(readRecord(f, 'codex').config, join(codexFolder, 'hooks.json'), 'the Codex record names its config')
  assert.equal(readRecord(f, 'opencode').config, undefined, 'the OpenCode record names no config')
  olderScript(f)
  const result = await bareUpdate(f, [], { terminal: false, env: { ...codexHomes(other) } })
  // With no Codex program there is nothing to ask (#2146): the update writes, and each record names the folder it updated.
  assert.match(result.stdout, /^Agent Board updated to 99\.0\.0\.\n/, `${result.stderr}\n${result.stdout}`)
  assert.equal(readRecord(f, 'codex').hostDir, codexFolder, result.stdout)
  assert.equal(readRecord(f, 'opencode').hostDir, opencodeFolder, result.stdout)
  assert.deepEqual(readdirSync(other), [], 'nothing was written in the folder CODEX_HOME names')
})

test("a --<agent>-dir on the call beats the record's hostDir", async () => {
  const f = fixture(['first/opencode', 'second/opencode'])
  const first = join(f.home, 'first', 'opencode'), second = join(f.home, 'second', 'opencode')
  await bareSetup(f, ['--agent', 'opencode', '--opencode-dir', first, '--apply', '--json'])
  assert.equal(readRecord(f, 'opencode').hostDir, first, 'the record names the first folder')
  olderScript(f)
  const result = await bareUpdate(f, ['--opencode-dir', second], { terminal: false })
  assert.match(result.stdout, /(?:To update, run this in a terminal and answer y|Retry after fixing the conflicting files): .*--update/, `${result.stderr}\n${result.stdout}`)
  assert.ok(result.stdout.includes(second), result.stdout)
  assert.equal(result.stdout.includes(first), false, `the record's folder is not added beside the one the call names\n${result.stdout}`)
})

test('setup writes hostDir, resolved, at install and at each update, for each host with a folder flag', async () => {
  const hosts = { codex: 'codex', grok: 'grok', hermes: 'hermes', opencode: 'opencode', openclaw: 'openclaw', deepseek: 'deepseek' }
  const f = fixture(Object.values(hosts).map(name => `dirs/${name}`))
  // Relative to the world's root, where run() starts, so each folder must be resolved to be recorded.
  await bareSetup(f, ['--agent', Object.keys(hosts).join(','), ...Object.entries(hosts).flatMap(([agent, name]) => [`--${agent}-dir`, join('host', 'dirs', name)]), '--apply', '--json'])
  for (const [agent, name] of Object.entries(hosts)) assert.equal(readRecord(f, agent).hostDir, join(f.home, 'dirs', name), `${agent}: install records the folder`)
  // As records from before hostDir: the update finds each folder again from the record's config or file paths and records it.
  for (const agent of Object.keys(hosts)) editRecord(f, agent, record => { delete record.hostDir })
  const mock = mockCodexEnv(f)
  writeFileSync(join(f.home, 'dirs', 'codex', 'mock-codex-state.json'), JSON.stringify({ trusted: true }))
  olderScript(f)
  const output = checked(await bareUpdate(f, ['--codex-bin', mock.executable]), 'setup --update')
  assert.ok(output.includes('Agent Board updated to 99.0.0'), output)
  for (const [agent, name] of Object.entries(hosts)) assert.equal(readRecord(f, agent).hostDir, join(f.home, 'dirs', name), `${agent}: the update records the folder`)
})

test("setup --update keeps the record's progress file when CLAUDE_PROGRESS_FILE names another board, and --progress-file still wins", async () => {
  const f = fixture(['.config/opencode'])
  const otherBoard = join(f.home, 'other', 'progress.md')
  await bareSetup(f, ['--agent', 'opencode', '--apply', '--json'])
  assert.equal(resolve(readRecord(f, 'opencode').progress), resolve(f.progress), 'the install is on the first board')
  olderScript(f)
  checked(await bareUpdate(f, [], { env: { CLAUDE_PROGRESS_FILE: otherBoard } }), 'setup --update with the variable')
  assert.equal(readFileSync(f.script, 'utf8').includes('// an earlier build'), false, 'the update ran')
  assert.equal(resolve(readRecord(f, 'opencode').progress), resolve(f.progress), 'the record stays on the first board')
  assert.equal(resolve(boardHead(f).path), resolve(f.progress), 'the board script stays on the first board')
  checked(await bareUpdate(f, ['--progress-file', otherBoard], { env: { CLAUDE_PROGRESS_FILE: otherBoard } }), 'setup --update with --progress-file')
  assert.equal(resolve(readRecord(f, 'opencode').progress), resolve(otherBoard), '--progress-file moves the record')
  assert.equal(resolve(boardHead(f).path), resolve(otherBoard), '--progress-file moves the board script')
})

// #1785, Greptile on #2001: the trust step an update runs reads the board too, so it stays on the record's board as well.
test("an update that approves Codex's hooks keeps the record's board when CLAUDE_PROGRESS_FILE names another", async () => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  writeFileSync(mock.stateFile, JSON.stringify({ trusted: false }))
  await apply(f, ['codex'])
  const otherBoard = join(f.home, 'other', 'progress.md')
  const output = checked(await update(f, ['--codex-bin', mock.executable], { input: 'y\n', env: { CLAUDE_PROGRESS_FILE: otherBoard } }), 'setup --update')
  assert.match(output, /Approve the board's hooks in Codex: done\./, output)
  assert.equal(writesOf(mock), 1, 'the trust step wrote the approval once')
  assert.equal(resolve(readRecord(f, 'codex').progress), resolve(f.progress), 'the record stays on the first board')
  assert.equal(readRecord(f, 'codex').approved, true, 'the record says the board approved them')
  assert.equal(existsSync(otherBoard), false, 'nothing was written for the other board')
})

test('J11b: a changed hook command asks once, through the Codex approval, and the details file shows the exact commands', async () => {
  const f = fixture(['.codex', '.cursor'])
  const mock = mockCodex(f)
  await apply(f, ['codex', 'cursor'])
  const changed = { codex: olderHook(f, 'codex', '.codex/hooks.json'), cursor: olderHook(f, 'cursor', '.cursor/hooks.json') }
  const output = checked(await update(f, ['--codex-bin', mock.executable], { input: 'y\n' }), 'setup --update')
  assert.equal(questions(output), 1, output)
  assertShort(questionText(output))
  const details = readFileSync(detailsFile(f), 'utf8')
  for (const [agent, one] of Object.entries(changed)) {
    assert.ok(details.includes(`Now: ${one.older}`), `${agent}: the details file shows the old command\n${details}`)
    assert.ok(details.includes(`New: ${one.now}`), `${agent}: the details file shows the new command\n${details}`)
    const hooks = readFileSync(join(f.home, agent === 'codex' ? '.codex' : '.cursor', 'hooks.json'), 'utf8')
    assert.ok(hooks.includes(JSON.stringify(one.now)) && !hooks.includes(JSON.stringify(one.older)), `${agent}: the yes wrote the new command`)
  }
  assert.ok(output.includes('Agent Board updated to 99.0.0.'), output)
  assert.equal(updateSteps(output), 1, 'one step: the yes')
})

test('a changed host-loaded file is named in the details file, not in the question', async () => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  await apply(f, ['codex'])
  olderScript(f)
  const output = checked(await update(f, ['--codex-bin', mock.executable], { input: 'y\n' }), 'setup --update')
  assert.equal(questions(output), 1, output)
  assert.doesNotMatch(output, /agent-board\.mjs/, output)
  assert.match(readFileSync(detailsFile(f), 'utf8'), /agent-board\.mjs/)
  assert.ok(!readFileSync(f.script, 'utf8').includes('// an earlier build'), 'the yes wrote the new board script')
  assert.equal(updateSteps(output), 1, 'one step: the yes')
})

test('J11a: 0.25.0 to current release asks one question for the changed board script and the daily check in 3 steps (#1819)', async t => {
  const old = taggedRelease(t, 'agent-board--v0.25.0', '0.25.0')
  if (!old) return
  const f = await oldCodexHome(old)
  const mock = mockCodex(f)
  const output = checked(await update(f, ['--codex-bin', mock.executable], { source: repoRoot, input: 'y\n' }), 'setup --update')
  assert.equal(questions(output), 1, output)
  assertShort(questionText(output))
  assert.match(readFileSync(detailsFile(f), 'utf8'), /agent-board\.mjs/)
  for (const shipped of ['The board checks npm daily for updates.', '"Check for new versions"']) assert.ok(output.includes(shipped) || readFileSync(detailsFile(f), 'utf8').includes(shipped), `the daily check is named: ${shipped}\n${output}`)
  for (const unshipped of ['the list of your Codex sessions', '"Show Codex sessions"']) {
    assert.equal(output.includes(unshipped), false, `unshipped use must not appear: ${unshipped}\n${output}`)
  }
  assert.match(output, /Agent Board updated to /, output)
  assert.equal(updateSteps(output, true), 3, `three steps: learn of it, the command, the yes\n${output}`)
})

test('several ask conditions at once make one question', async () => {
  const f = fixture(['.codex', '.cursor'])
  const mock = mockCodex(f)
  writeFileSync(mock.stateFile, JSON.stringify({ trusted: false }))
  await apply(f, ['codex', 'cursor'])
  const changed = olderHook(f, 'cursor', '.cursor/hooks.json')
  olderScript(f)
  editRecord(f, 'codex', record => { record.approved = false })
  const output = checked(await update(f, ['--codex-bin', mock.executable], { input: 'y\n' }), 'setup --update')
  assert.equal(questions(output), 1, output)
  assertShort(questionText(output))
  const details = readFileSync(detailsFile(f), 'utf8')
  assert.ok(details.includes(`Now: ${changed.older}`), details)
  assert.match(details, /agent-board\.mjs/)
  assert.match(output, askCodex, output)
  assert.equal(output.includes('Check for new versions'), false, output)
  assert.equal(updateSteps(output), 1, 'one step: the yes')
})

// #2146: the board's own files are the release's, so an update of them asks nothing: it writes them and prints one line.
// Only a host approval or a new use is a real choice, and its question is short; the rest goes to the details file.
test('an update of release-owned files asks nothing and prints one line of 90 characters or less', async () => {
  const f = fixture(['.cursor', '.config/opencode'])
  await apply(f, ['cursor', 'opencode'])
  const changed = olderHook(f, 'cursor', '.cursor/hooks.json')
  olderScript(f)
  // No terminal first: with nothing to ask it updates as it would in one.
  const plain = await update(f, [], { terminal: false })
  assert.equal(plain.status, 0, `${plain.stderr}\n${plain.stdout}`)
  assert.equal(questions(plain.stdout), 0, plain.stdout)
  assert.deepEqual(plain.stdout.split('\n'), ['Agent Board updated to 99.0.0.', "Updated the board's files for Cursor and OpenCode.", ''])
  assert.ok(plain.stdout.trim().split('\n').every(line => line.length <= 90))
  assert.equal(plain.stdout.includes('eval('), false, plain.stdout)
  const hooks = readFileSync(join(f.home, '.cursor', 'hooks.json'), 'utf8')
  assert.ok(hooks.includes(JSON.stringify(changed.now)) && !hooks.includes(JSON.stringify(changed.older)), 'the update wrote the new hook command')
  assert.ok(!readFileSync(f.script, 'utf8').includes('// an earlier build'), 'the update wrote the new board script')
  const before = snapshot(f.home)
  const again = await update(f, [], { input: '' })
  assert.equal(again.status, 0, again.stderr)
  assert.equal(again.stdout, 'Agent Board is up to date (99.0.0).\n')
  assert.deepEqual(snapshot(f.home), before, 'a second update writes nothing')
})

test('a no-question update puts the kept-file lines in the details file and names it on one line', async () => {
  const f = fixture(['.cursor', '.config/opencode'])
  await apply(f, ['cursor', 'opencode'])
  olderScript(f)
  const skill = sharedSkill(f)
  writeFileSync(skill, `${readFileSync(skill, 'utf8')}\nMy own note.\n`)
  const output = checked(await update(f, [], { input: '' }), 'setup --update')
  assert.equal(questions(output), 0, output)
  const lines = output.replace(/\n$/, '').split('\n')
  assert.equal(lines.length, 3, output)
  assert.equal(lines[0], 'Agent Board updated to 99.0.0.')
  assert.equal(lines[1], "Updated the board's files for Cursor and OpenCode.")
  assert.ok(lines[2].length <= 90 && lines[2].includes(join('~', '.agent-board', 'update-details.txt')), output)
  assert.ok(readFileSync(detailsFile(f), 'utf8').includes(join('~', '.agents', 'skills', 'agent-board', 'SKILL.md')), 'the details file names the kept file')
  assert.ok(readFileSync(skill, 'utf8').includes('My own note.'), 'the edited file is kept')
})

// #2455: an update that asked nothing leaves a details file that says what was done, in the past tense, with no question
// text and no raw hook command.
test('the details file of an update that asked nothing is in the past tense, in each language (#2455)', async () => {
  const wants = {
    en: { done: 'was updated. What was done:', ask: 'Before it updates', kept: 'the new version was written to' },
    'zh-TW': { done: '已更新。做了這些事：', ask: '需要你同意', kept: '新版已寫在' },
    'zh-CN': { done: '已更新。做了这些事：', ask: '需要你同意', kept: '新版已写在' },
  }
  for (const [lang, want] of Object.entries(wants)) {
    const f = fixture(['.cursor', '.config/opencode'])
    await apply(f, ['cursor', 'opencode'])
    olderScript(f)
    const skill = sharedSkill(f)
    writeFileSync(skill, `${readFileSync(skill, 'utf8')}\nMy own note.\n`)
    const result = await run(f, [join(nextBuild(), 'scripts', 'setup-agent.mjs'), ...isolatedArgs(f), '--lang', lang, '--update'], { input: '', timeoutMs: 180000, env: { AGENT_BOARD_SETUP_TTY: '1' } })
    checked(result, `setup --update in ${lang}`)
    const details = readFileSync(detailsFile(f), 'utf8')
    assert.ok(details.startsWith('Agent Board '), details)
    assert.ok(details.includes(want.done), `${lang}: says what was done\n${details}`)
    assert.ok(details.includes(want.kept) && details.includes('SKILL.md.new'), `${lang}: names where the new text went\n${details}`)
    assert.equal(details.includes(want.ask), false, `${lang}: no question text\n${details}`)
    assert.equal(details.includes('Buffer.from('), false, `${lang}: no raw command\n${details}`)
  }
})

// #2455 review: an update whose file write failed does not leave a details file that says the files were written.
test('an update whose write failed writes no "was updated" details file (#2455)', async () => {
  const f = fixture(['.cursor', '.config/opencode'])
  await apply(f, ['cursor', 'opencode'])
  olderScript(f)
  const skill = sharedSkill(f)
  writeFileSync(skill, `${readFileSync(skill, 'utf8')}\nMy own note.\n`)
  writeFileSync(detailsFile(f), 'Agent Board 0.0.1 is ready.\n')
  const preload = join(f.home, 'failing-write.cjs')
  writeFileSync(preload, `const fs = require('node:fs')
for (const name of ['linkSync', 'renameSync']) {
  const real = fs[name]
  fs[name] = function (from, to, ...rest) {
    if (String(to).endsWith('.new')) throw new Error('disk full')
    return real.call(this, from, to, ...rest)
  }
}
require('node:module').syncBuiltinESMExports()
`)
  const result = await update(f, [], { env: { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` } })
  assert.notEqual(result.status, 0, `the update reports the failure\n${result.stdout}\n${result.stderr}`)
  assert.equal(readFileSync(detailsFile(f), 'utf8'), 'Agent Board 0.0.1 is ready.\n', `no details file claims a write that failed\n${result.stdout}`)
})

// #2317: the update asks nothing (#2242) and still says which AIs' files it wrote, on one line after the version line.
test("an update names the AIs whose files it changed on one line, in each language (#2317)", async () => {
  const lines = {
    en: "Updated the board's files for Cursor and OpenCode.",
    'zh-TW': '已更新 Cursor 和 OpenCode 的看板檔案。',
    'zh-CN': '已更新 Cursor 和 OpenCode 的看板文件。',
  }
  for (const [lang, line] of Object.entries(lines)) {
    const f = fixture(['.cursor', '.config/opencode'])
    await apply(f, ['cursor', 'opencode'])
    olderScript(f)
    const result = await run(f, [join(nextBuild(), 'scripts', 'setup-agent.mjs'), ...isolatedArgs(f), '--lang', lang, '--update'], { input: '', timeoutMs: 180000, env: { AGENT_BOARD_SETUP_TTY: '1' } })
    const output = checked(result, `setup --update in ${lang}`)
    assert.equal(questions(output), 0, output)
    const shown = output.replace(/\n$/, '').split('\n')
    assert.equal(shown.length, 2, output)
    assert.equal(shown[1], line, output)
  }
})

test('an update of one AI also names the AI that uses the shared file it wrote (#2363)', async () => {
  const f = fixture(['.cursor', '.config/opencode'])
  await apply(f, ['cursor', 'opencode'])
  const older = sha256(readFileSync(olderSkill(f), 'utf8'))
  const output = checked(await update(f, ['--agent', 'cursor']), 'setup --agent cursor --update')
  assert.notEqual(sha256(readFileSync(sharedSkill(f), 'utf8')), older, 'the shared skill is new')
  for (const agent of ['cursor', 'opencode']) assert.ok(Object.keys(readRecord(f, agent).files).some(file => resolve(file) === resolve(sharedSkill(f))), `${agent} uses the shared skill`)
  assert.equal(output, "Agent Board updated to 99.0.0.\nUpdated the board's files for Cursor and OpenCode.\n")
})

test('an update does not name an AI whose shared file the person edited while the question waited (#2363)', async () => {
  const f = fixture(['.cursor', '.config/opencode'])
  await apply(f, ['cursor', 'opencode'])
  olderSkill(f)
  beforeUses(f)
  // The edit lands between the preview and the apply: right before the apply reads the files.
  const preload = join(f.home, 'late-edit.cjs')
  writeFileSync(preload, `if (process.argv.includes('--apply')) require('node:fs').appendFileSync(${JSON.stringify(sharedSkill(f))}, '\\nMy own line\\n')\n`)
  const output = checked(await update(f, ['--agent', 'cursor'], { input: 'y\n', env: { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` } }), 'setup --agent cursor --update')
  assert.match(readFileSync(sharedSkill(f), 'utf8'), /My own line/)
  assert.equal(existsSync(`${sharedSkill(f)}.new`), true)
  assert.match(output, /Updated the board's files for Cursor\.\n/)
})

test('an update names no AI when another setup wrote the files while the question waited (#2363)', async () => {
  const f = fixture(['.cursor'])
  await apply(f, ['cursor'])
  olderSkill(f)
  beforeUses(f)
  // The other setup finishes between the preview and the apply: the same apply runs whole before this one reads the files.
  const preload = join(f.home, 'other-setup.cjs')
  writeFileSync(preload, `if (process.argv.includes('--apply') && !process.env.OTHER_SETUP) require('node:child_process').spawnSync(process.execPath, process.argv.slice(1), { env: { ...process.env, OTHER_SETUP: '1' }, windowsHide: true })\n`)
  const output = checked(await update(f, ['--agent', 'cursor'], { input: 'y\n', env: { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` } }), 'setup --agent cursor --update')
  assert.doesNotMatch(readFileSync(sharedSkill(f), 'utf8'), /an earlier build/, 'the other setup wrote the skill')
  assert.equal(output.includes("Updated the board's files"), false, output)
})

test('an update that makes a deleted progress file again names each AI that uses it (#2363)', async () => {
  const f = fixture(['.cursor', '.config/opencode'])
  await apply(f, ['cursor', 'opencode'])
  // Cursor's part makes the file, so OpenCode's part finds nothing left to write.
  const progress = readRecord(f, 'cursor').progress
  rmSync(progress)
  const output = checked(await update(f, []), 'setup --update')
  assert.equal(existsSync(progress), true)
  assert.match(output, /Updated the board's files for Cursor and OpenCode\.\n/)
})

test('an update does not name an AI that was set up only after it wrote the files (#2363)', async () => {
  const f = fixture(['.cursor'])
  await apply(f, ['cursor'])
  olderSkill(f)
  // The other AI's setup runs right after this update's apply has ended.
  const preload = join(f.home, 'later-setup.cjs')
  writeFileSync(preload, `const child = require('node:child_process')
const real = child.spawnSync
child.spawnSync = (file, args, options) => {
  const result = real(file, args, options)
  if (process.argv[1].endsWith('setup-agent.mjs') && args.includes('--apply') && args.includes('cursor')) real(file, args.map(word => word === 'cursor' ? 'opencode' : word), options)
  return result
}
require('node:module').syncBuiltinESMExports()
`)
  const output = checked(await update(f, ['--agent', 'cursor'], { env: { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` } }), 'setup --agent cursor --update')
  assert.ok(Object.keys(readRecord(f, 'opencode').files).some(file => resolve(file) === resolve(sharedSkill(f))), 'the other AI uses the shared skill now')
  assert.equal(output, "Agent Board updated to 99.0.0.\nUpdated the board's files for Cursor.\n")
})

test('an update whose approval fails still names the AI whose files it wrote (#2368)', async () => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  writeFileSync(mock.stateFile, JSON.stringify({ trusted: false }))
  // A Codex that answers the approval and does not keep it.
  writeFileSync(mock.executable, readFileSync(mock.executable, 'utf8').replace('JSON.stringify({ trusted: true })', 'JSON.stringify({ trusted: false })'))
  await apply(f, ['codex'])
  olderScript(f)
  const older = readFileSync(f.script, 'utf8')
  const result = await update(f, ['--codex-bin', mock.executable], { input: 'y\n' })
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`)
  assert.notEqual(readFileSync(f.script, 'utf8'), older, 'the board script is new')
  const lines = result.stdout.split('[y/N]')[1].trim().split('\n')
  assert.equal(lines[0], "Updated the board's files for Codex.", result.stdout)
  assert.match(lines[1], /: failed\. Run: /)
  assert.doesNotMatch(result.stdout, /Agent Board updated to/)
})

test('an update that could not write the files of one AI names only the other (#2368)', async () => {
  const f = fixture(['.cursor', '.config/opencode'])
  await apply(f, ['cursor', 'opencode'])
  olderScript(f)
  olderHook(f, 'cursor', '.cursor/hooks.json')
  const preload = join(f.home, 'failing-write.cjs')
  writeFileSync(preload, `const fs = require('node:fs')
for (const name of ['linkSync', 'renameSync']) {
  const real = fs[name]
  fs[name] = function (from, to, ...rest) {
    if (/[\\\\/]\\.cursor[\\\\/]hooks\\.json$/.test(String(to))) throw new Error('disk full')
    return real.call(this, from, to, ...rest)
  }
}
require('node:module').syncBuiltinESMExports()
`)
  const result = await update(f, [], { env: { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` } })
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`)
  const lines = result.stdout.trim().split('\n')
  assert.equal(lines[0], "Updated the board's files for OpenCode.", result.stdout)
  assert.match(lines[1], /Cursor.*: failed\. Run: /)
})

test('an update that changed no AI\'s files prints no line naming AIs (#2317)', async () => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  writeFileSync(mock.stateFile, JSON.stringify({ trusted: false }))
  await apply(f, ['codex'])
  // The same build again: only the approval is written, so the update says it updated and names no files.
  const output = checked(await update(f, ['--codex-bin', mock.executable], { input: 'y\n', source: repoRoot }), 'setup --update with the same build')
  assert.match(output, /Agent Board updated to [\d.]+\.\n/, output)
  assert.equal(output.includes("Updated the board's files"), false, output)
})

test('a real choice is 6 lines or less, 400 characters or less, no eval( and no base64 run of 40 characters or more', async () => {
  const f = fixture(['.codex', '.cursor'])
  const mock = mockCodex(f)
  await apply(f, ['codex', 'cursor'])
  const changed = { codex: olderHook(f, 'codex', '.codex/hooks.json'), cursor: olderHook(f, 'cursor', '.cursor/hooks.json') }
  olderScript(f)
  const before = snapshot(f.home)
  const result = await update(f, ['--codex-bin', mock.executable], { input: 'n\n' })
  assert.equal(result.status, 1, result.stderr)
  assert.equal(questions(result.stdout), 1, result.stdout)
  const question = questionText(result.stdout)
  assertShort(question)
  assert.match(question, askCodex)
  assert.ok(question.includes(join('~', '.agent-board', 'update-details.txt')), `the question names the details file\n${question}`)
  const details = readFileSync(detailsFile(f), 'utf8')
  for (const one of Object.values(changed)) assert.ok(details.includes(`Now: ${one.older}`) && details.includes(`New: ${one.now}`), details)
  assert.match(details, /agent-board\.mjs/)
  assert.deepEqual(withoutDetails(snapshot(f.home)), before, 'a no writes nothing but the details file')
  assert.equal(writesOf(mock), 0, 'no approval was written')
})

test('a details file that cannot be written still asks the short question and prints no hook command', async () => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  await apply(f, ['codex'])
  olderHook(f, 'codex', '.codex/hooks.json')
  mkdirSync(detailsFile(f))
  const plain = await update(f, ['--codex-bin', mock.executable], { terminal: false })
  assert.equal(plain.status, 3, `${plain.stderr}\n${plain.stdout}`)
  const question = plain.stdout.split('\nNothing changed.')[0]
  assertShort(question)
  assert.match(question, askCodex)
  assert.match(question, /could not be saved/, question)
  assert.equal(plain.stdout.includes('Now: '), false, plain.stdout)
})

test('a details file setup did not write is kept, and a link there is not followed', async t => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  await apply(f, ['codex'])
  // The person's own file of that name keeps its bytes, and the question says the details were not saved.
  writeFileSync(detailsFile(f), 'my own notes\n')
  const mine = await update(f, ['--codex-bin', mock.executable], { terminal: false })
  assert.equal(mine.status, 3, `${mine.stderr}\n${mine.stdout}`)
  assert.match(mine.stdout, /could not be saved/, mine.stdout)
  assert.equal(readFileSync(detailsFile(f), 'utf8'), 'my own notes\n')
  if (process.platform === 'win32') return t.diagnostic('a link needs a privilege on Windows')
  rmSync(detailsFile(f))
  const target = join(f.home, 'elsewhere.txt')
  writeFileSync(target, 'Agent Board notes somewhere else\n')
  symlinkSync(target, detailsFile(f))
  const linked = await update(f, ['--codex-bin', mock.executable], { terminal: false })
  assert.equal(linked.status, 3, `${linked.stderr}\n${linked.stdout}`)
  assert.match(linked.stdout, /could not be saved/, linked.stdout)
  assert.equal(readFileSync(target, 'utf8'), 'Agent Board notes somewhere else\n', 'the link target keeps its bytes')
  // A file setup wrote is replaced.
  rmSync(detailsFile(f))
  writeFileSync(detailsFile(f), 'Agent Board 0.0.1 is ready.\n')
  const own = await update(f, ['--codex-bin', mock.executable], { terminal: false })
  assert.match(own.stdout, /Details: /, own.stdout)
  assert.notEqual(readFileSync(detailsFile(f), 'utf8'), 'Agent Board 0.0.1 is ready.\n')
})

// Another writer can put its own file there after setup's first read: the read just before the rename sees it, and keeps it.
test('a details file another writer changes during the update keeps its bytes', async () => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  await apply(f, ['codex'])
  writeFileSync(detailsFile(f), 'Agent Board 0.0.1 is ready.\n')
  const preload = join(f.home, 'other-writer.cjs')
  writeFileSync(preload, `const fs = require('node:fs')
const write = fs.writeFileSync
fs.writeFileSync = function (file, ...rest) {
  const result = write.call(this, file, ...rest)
  if (String(file).includes('update-details.txt.') && String(file).endsWith('.tmp')) write(String(file).replace(/\\.\\d+\\.tmp$/, ''), 'written by another writer\\n')
  return result
}
require('node:module').syncBuiltinESMExports()
`)
  const result = await update(f, ['--codex-bin', mock.executable], { terminal: false, env: { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` } })
  assert.equal(result.status, 3, `${result.stderr}\n${result.stdout}`)
  assert.match(result.stdout, /could not be saved/, result.stdout)
  assert.equal(readFileSync(detailsFile(f), 'utf8'), 'written by another writer\n')
  assert.deepEqual(readdirSync(dirname(detailsFile(f))).filter(name => name.endsWith('.tmp')), [], 'no temporary file is left')
})

// The 0.25.1 home of the kit (tests/kit/home-0251.mjs), updated by this tree: what the person set stays as it was.
test('a 0.25.1 home keeps its language, theme, window place, progress.md and queued messages byte-identical', async t => {
  if (!sharedRelease(t, 'agent-board--v0.25.1', '0.25.1')) return
  const { home0251, isBoardOf } = await import('./kit/home-0251.mjs')
  const { runProcess } = await import('./e2e/lib/surfaces.mjs')
  const { defaultMessagesDirectory } = await import('../scripts/runtime-folder.ts')
  const { world, board } = await home0251({ agent: 'opencode', lang: 'en' })
  try {
    const stem = world.path.replace(/\.md$/i, '')
    const queued = join(defaultMessagesDirectory(world.path, world.home, world.env, process.platform), 'queued-0001.json')
    mkdirSync(dirname(queued), { recursive: true })
    const kept = {
      [world.path]: `${readFileSync(world.path, 'utf8')}\n## Home\n### Keep this task\n- [ ] A step\n`,
      [`${stem}-settings.json`]: `${JSON.stringify({ lang: 'zh-TW', theme: 'light' })}\n`,
      [`${stem}-window.json`]: `${JSON.stringify({ x: 40, y: 30, width: 900, height: 700 })}\n`,
      [queued]: `${JSON.stringify({ id: 'm1', text: 'a queued message' })}\n`,
    }
    for (const [file, text] of Object.entries(kept)) writeFileSync(file, text)
    const result = await runProcess(process.execPath, [join(repoRoot, 'scripts', 'setup-agent.mjs'), '--home', world.home, '--update'], { env: { ...world.env, AGENT_BOARD_SETUP_TTY: '1' }, cwd: world.root, input: 'y\n' })
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`)
    assert.equal(questions(result.stdout), 1, 'the one question names the daily check (#1819)')
    assert.match(result.stdout, /Agent Board 已更新到 [\d.]+。\n已更新 OpenCode 的看板檔案。\n$/, 'the version line and the one naming the AI, in the language the person chose')
    assert.equal(isBoardOf(readFileSync(board, 'utf8')), false, 'the update replaced the 0.25.1 board')
    for (const [file, text] of Object.entries(kept)) assert.equal(readFileSync(file, 'utf8'), text, `${file} keeps its bytes`)
  } finally { await world.close() }
})

test('an update from a 0.25.1 home names each AI whose files changed on one line after the version line (#2317)', async t => {
  if (!sharedRelease(t, 'agent-board--v0.25.1', '0.25.1')) return
  const { home0251, isBoardOf } = await import('./kit/home-0251.mjs')
  const { runProcess } = await import('./e2e/lib/surfaces.mjs')
  const { world, board } = await home0251({ agent: 'cursor,opencode', lang: 'en' })
  try {
    const result = await runProcess(process.execPath, [join(repoRoot, 'scripts', 'setup-agent.mjs'), '--home', world.home, '--update'], { env: { ...world.env, AGENT_BOARD_SETUP_TTY: '1' }, cwd: world.root, input: 'y\n' })
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`)
    assert.equal(questions(result.stdout), 1, 'the one question names the daily check (#1819)')
    assert.equal(isBoardOf(readFileSync(board, 'utf8')), false, 'the update replaced the 0.25.1 board')
    assert.match(result.stdout, /Agent Board updated to [\d.]+\.\nUpdated the board's files for Cursor and OpenCode\.\n$/, result.stdout)
  } finally { await world.close() }
})

const hasSettingsSwitch = (html, switchId) => {
  if (typeof switchId !== 'string' || !switchId) return false
  const idPattern = switchId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`<[^>]*\\bid=["']${idPattern}["'][^>]*\\brole=["']switch["']|<[^>]*\\brole=["']switch["'][^>]*\\bid=["']${idPattern}["']`).test(html)
}
const missingSwitches = (uses, html) => uses.filter(entry => !hasSettingsSwitch(html, entry.switchId)).map(entry => entry.id)

test('every newUses entry has a matching switch on the Settings page', () => {
  const html = settingsPanel(EN, 'en')
  assert.deepEqual(newUses.map(one => [one.id, one.version, one.switchId]), [['version-check', '0.27.0', 'settings-version-check-toggle']], 'the daily check is the one use 0.27.0 starts (#1819)')
  assert.deepEqual(missingSwitches(newUses, html), [], 'every active newUses entry must have a switch in Settings')
  assert.deepEqual(missingSwitches([{ id: 'version-check', version: '0.25.1', use: 'useVersionCheck', off: 'useVersionCheckOff' }], html), ['version-check'])
  assert.deepEqual(missingSwitches([{ id: 'notify', version: '0.25.0', use: 'useNotify', off: 'useNotifyOff', switchId: 'settings-notify' }], html), [])
})

test('updating a 0.25.0 home asks the daily check with the one Codex question, and a higher record version stays (#2195, #1819)', async () => {
  const f = fixture(['.codex', '.config/opencode'])
  const mock = mockCodex(f)
  await apply(f, ['codex', 'opencode'])
  beforeUses(f)
  const from0250 = checked(await update(f, ['--codex-bin', mock.executable], { input: 'y\n' }), 'update from 0.25.0 record')
  assert.equal(questions(from0250), 1, from0250)
  assert.match(from0250, askCodex, from0250)
  assert.match(from0250, /The board checks npm daily for updates/, from0250)
  assert.equal(from0250.includes('Show Codex sessions'), false, from0250)

  for (const agent of ['codex', 'opencode']) editRecord(f, agent, record => { record.version = '0.28.0' })
  const higher = checked(await update(f, ['--codex-bin', mock.executable], { input: 'y\n' }), 'update from a higher record')
  assert.ok(higher.endsWith('Agent Board is up to date (99.0.0).\n'), higher)
  assert.equal(questions(higher), 1, higher)
  assert.match(higher, askCodex, higher)
  assert.equal(higher.includes('Check for new versions'), false, higher)
  for (const agent of ['codex', 'opencode']) {
    assert.equal(readRecord(f, agent).version, '0.28.0', `${agent}: keep 0.28.0 instead of going down to ${newestUse}`)
  }
})

test('a 0.26.0 home is asked once about the daily check and a 0.27.0 home is not (#1819)', async t => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  await apply(f, ['codex'])
  assert.equal(readRecord(f, 'codex').version, '0.27.0', 'a home set up by this release is at 0.27.0')
  const current = checked(await update(f, ['--codex-bin', mock.executable], { input: 'y\n' }), 'update of a 0.27.0 record')
  assert.equal(current.includes('Check for new versions') || current.includes('npm daily'), false, `a 0.27.0 home is not asked\n${current}`)

  // The 0.26.0 home is the published release's own setup, from its tag, with no daily check in it.
  const old = sharedRelease(t, 'agent-board--v0.26.0', '0.26.0')
  if (!old) return
  const g = fixture(['.codex'])
  const oldMock = mockCodex(g)
  await apply(g, ['codex'], old)
  const script = join(g.home, '.agent-board', 'agent-board.mjs')
  assert.ok(existsSync(script), 'the board script is where setup put it')
  assert.equal(readFileSync(script, 'utf8').includes('version-check'), false, 'the 0.26.0 board script has no daily check')
  assert.equal(readRecord(g, 'codex').version, '0.0.0', 'the 0.26.0 setup kept no use version')
  // A registry on this computer: nothing the update does may reach it.
  let hits = 0
  const registry = createServer((req, res) => { hits += 1; res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"version":"99.0.0"}') })
  await new Promise(done => registry.listen(0, '127.0.0.1', done))
  const env = { npm_config_registry: `http://127.0.0.1:${registry.address().port}` }
  try {
    const scriptBefore = readFileSync(script), recordBefore = readFileSync(recordOf(g, 'codex'))
    const before = snapshot(g.home)
    const declined = await update(g, ['--codex-bin', oldMock.executable], { input: 'n\n', env })
    assert.equal(declined.status, 1, declined.stderr)
    assert.ok(readFileSync(script).equals(scriptBefore), 'a no leaves the 0.26.0 board script byte for byte as it was')
    assert.ok(readFileSync(recordOf(g, 'codex')).equals(recordBefore), 'a no leaves the install record byte for byte as it was')
    assert.deepEqual(withoutDetails(snapshot(g.home)), withoutDetails(before), 'a no changes nothing: the old board stays')
    assert.equal(readFileSync(script, 'utf8').includes('version-check'), false, 'and it still has no daily check')
    assert.equal(hits, 0, 'a no sent no request')

    const first = checked(await update(g, ['--codex-bin', oldMock.executable], { input: 'y\n', env }), 'first update from 0.26.0')
    assert.equal(questions(first), 1, first)
    assertShort(questionText(first))
    // The person decides at the question, so the question itself says where to turn the new use off (#2608); the details file names the switch.
    const use = 'New: The board checks npm daily for updates. Off switch: '
    assert.ok(questionText(first).includes(`${use}Settings.`), first)
    assert.ok(readFileSync(detailsFile(g), 'utf8').includes(`${use}"Check for new versions" in the board's Settings.`))
    assert.equal(readRecord(g, 'codex').version, '0.27.0')
    assert.equal(readFileSync(script, 'utf8').includes('version-check'), true, 'after the yes the board has the daily check')

    const second = checked(await update(g, ['--codex-bin', oldMock.executable], { input: 'y\n', env }), 'second update after the yes')
    assert.equal(questions(second), 1, 'only the Codex question is left (#2195)')
    assert.equal(second.includes('Check for new versions') || second.includes('npm daily'), false, second)
    assert.ok(second.endsWith('Agent Board is up to date (99.0.0).\n'), second)
    assert.equal(hits, 0, 'setup never asks npm: only the page server does')
  } finally { await new Promise(done => registry.close(done)) }
})

test('an update from a Node in another folder asks only the one Codex question (#2195)', async () => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  await apply(f, ['codex'])
  const config = join(f.home, '.codex', 'hooks.json'), before = readFileSync(config, 'utf8')
  const node = copyNode(f, 'moved-node')
  const result = await runWith(f, node, [join(nextBuild(), 'scripts', 'setup-agent.mjs'), ...isolatedArgs(f), '--lang', 'en', '--update', '--codex-bin', mock.executable], { input: 'y\n', timeoutMs: 180000, env: { AGENT_BOARD_SETUP_TTY: '1' } })
  const output = checked(result, 'setup --update from another Node')
  assert.match(output, askCodex, output)
  assert.ok(output.endsWith("Agent Board updated to 99.0.0.\nUpdated the board's files for Codex.\n"), output)
  assert.equal(readFileSync(config, 'utf8'), before, 'the hook commands stay as written')
})

test("an update asks when the host has never approved the board's hooks", async () => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  writeFileSync(mock.stateFile, JSON.stringify({ trusted: false }))
  await apply(f, ['codex'])
  const output = checked(await update(f, ['--codex-bin', mock.executable], { input: 'y\n' }), 'setup --update')
  assert.equal(questions(output), 1, output)
  assert.match(output, askCodex, output)
  assert.match(output, /Approve the board's hooks in Codex: done\./, output)
  assert.ok(output.includes('Agent Board updated to 99.0.0.\n') && !output.includes('up to date'), `the trust step wrote, so the update is not "up to date"\n${output}`)
  assert.equal(writesOf(mock), 1, 'the trust step wrote the approval once')
  assert.equal(JSON.parse(readFileSync(mock.stateFile, 'utf8')).trusted, true, 'Codex reads the hooks as trusted afterwards')
  assert.equal(readRecord(f, 'codex').approved, true, 'the record says the board approved them')
})

test('J11b: a revoked approval is still revoked after an update, which asks Codex only after the yes (#2195)', async () => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  writeFileSync(mock.stateFile, JSON.stringify({ trusted: false }))
  await apply(f, ['codex'])
  checked(await run(f, [f.script, ...isolatedArgs(f), '--agent', 'codex', '--codex-trust', '--apply', '--json', '--codex-bin', mock.executable], { timeoutMs: 60000 }), 'the board approves its hooks')
  assert.equal(readRecord(f, 'codex').approved, true, 'the record says the board approved them')
  // The person revokes the approval in Codex.
  writeFileSync(mock.stateFile, JSON.stringify({ trusted: false }))
  // An earlier build wrote the skill, so the update has a file to write.
  const skill = olderSkill(f)
  const writes = writesOf(mock)
  const output = checked(await update(f, ['--codex-bin', mock.executable], { input: 'y\n' }), 'setup --update')
  assert.equal(questions(output), 1, output)
  assert.match(output, askCodex, output)
  assert.ok(output.includes('Agent Board updated to 99.0.0.\n'), output)
  assert.ok(!readFileSync(skill, 'utf8').includes('an earlier build'), 'the update wrote the current skill')
  assert.match(output, /Codex: the board's hooks are not approved now.*--codex-trust/, output)
  assert.equal(writesOf(mock), writes, 'the update wrote no approval')
  assert.equal(JSON.parse(readFileSync(mock.stateFile, 'utf8')).trusted, false, 'still revoked')
  // The question is waiting, so the run exits 1 (nothing changed); its JSON still says what it would ask.
  const json = JSON.parse((await update(f, ['--codex-bin', mock.executable, '--json'])).stdout)
  // A run with no yes starts no Codex (#2195): it lists the one Codex question and nothing as revoked or unread; the revoked answer came after the yes above.
  assert.deepEqual([json.revoked, json.unread, json.question.trust], [[], [], ['codex']], 'a run that asked Codex nothing puts the Codex question in the list')
})

test("an update with no Codex program promises no approval, says Codex was not found, and reads no failure (#1801)", async () => {
  const f = fixture(['.codex'])
  await apply(f, ['codex'])
  // This VM has a real Codex on PATH, so the update runs with a PATH that has no codex on it.
  const result = await update(f, [], { input: 'y\n', env: { PATH: '/usr/bin:/bin' } })
  assert.equal(result.status, 0, `the files are updated and nothing failed\n${result.stdout}\n${result.stderr}`)
  assert.doesNotMatch(result.stdout, /Approve the board's hooks in Codex/, `no approval is promised or reported\n${result.stdout}`)
  assert.doesNotMatch(result.stdout, /failed|still trusted|could not read whether/, result.stdout)
  assert.match(result.stdout, /Codex's program was not found\. Install Codex, then run .* again\./, result.stdout)
  assert.doesNotMatch(result.stdout, /--codex-bin|<full path to codex>/, result.stdout)
})

test("an update with no Codex program after the board approved the hooks says Codex was not found and changes no approval (#1801)", async () => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  writeFileSync(mock.stateFile, JSON.stringify({ trusted: false }))
  await apply(f, ['codex'])
  checked(await run(f, [f.script, ...isolatedArgs(f), '--agent', 'codex', '--codex-trust', '--apply', '--json', '--codex-bin', mock.executable], { timeoutMs: 60000 }), 'the board approves its hooks')
  assert.equal(readRecord(f, 'codex').approved, true, 'the record says the board approved them')
  // The Codex that approval asked is gone since, and setup would ask it before PATH (#2212).
  assert.equal(readRecord(f, 'codex').codexTrust?.codex, mock.executable, 'the record names the Codex the approval asked')
  rmSync(mock.executable)
  // No codex on PATH and none named: the update cannot read whether Codex still trusts the hooks.
  const output = checked(await update(f, [], { env: { PATH: '/usr/bin:/bin' } }), 'setup --update')
  assert.equal(questions(output), 0, output)
  assert.match(output, /Codex's program was not found\. Install Codex, then run .* again\./, output)
  assert.doesNotMatch(output, /not approved now|still trusted|could not read whether|failed/, output)
  assert.equal(readRecord(f, 'codex').approved, true, 'the record keeps the approval the board gave')
  const json = JSON.parse(checked(await update(f, ['--json'], { env: { PATH: '/usr/bin:/bin' } }), 'setup --update --json'))
  assert.deepEqual([json.unread, json.revoked], [['codex'], []], 'an approval that cannot be read is listed as unread, not as revoked')
})

test('an update the person declines changes no file and the old hooks still report', async () => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  await apply(f, ['codex'])
  olderScript(f)
  beforeUses(f)
  const before = snapshot(f.home)
  // A no, and an input closed while the question is open.
  for (const input of ['n\n', '']) {
    const result = await update(f, ['--codex-bin', mock.executable], { input })
    assert.equal(result.status, 1, `${JSON.stringify(input)}: ${result.stderr}`)
    assert.equal(questions(result.stdout), 1, result.stdout)
    assert.match(result.stdout, /Nothing changed\. To update, run this in a terminal and answer y: .*--update/, result.stdout)
    assert.deepEqual(withoutDetails(snapshot(f.home)), before, `${JSON.stringify(input)}: no file changed but the details file`)
  }
  await report(f, 'codex', 'waiting')
  assertWaiting(await board(f, '--chat'), 'codex')
})

test('an update with no terminal and something to ask writes nothing and prints the question', async () => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  await apply(f, ['codex'])
  const changed = olderHook(f, 'codex', '.codex/hooks.json')
  olderScript(f)
  const before = snapshot(f.home)
  const plain = await update(f, ['--codex-bin', mock.executable], { terminal: false })
  assert.equal(plain.status, 3, `${plain.stderr}\n${plain.stdout}`)
  assert.equal(plain.stdout.includes('Now: '), false, plain.stdout)
  assertShort(plain.stdout.split('\nNothing changed.')[0])
  const details = readFileSync(detailsFile(f), 'utf8')
  assert.ok(details.includes(`Now: ${changed.older}`) && details.includes(`New: ${changed.now}`) && /agent-board\.mjs/.test(details), details)
  assert.match(plain.stdout, /To update, run this in a terminal and answer y: .*--update/, plain.stdout)
  assert.deepEqual(withoutDetails(snapshot(f.home)), before, 'no file changed but the details file')
  const json = await update(f, ['--codex-bin', mock.executable, '--json'], { terminal: false })
  assert.equal(json.status, 3, json.stderr)
  const answer = JSON.parse(json.stdout)
  assert.equal(answer.applied, false)
  assert.deepEqual(answer.question.hooks, [{ agent: 'codex', event: changed.event, before: [changed.older], after: [changed.now] }])
  assert.ok(answer.question.files.some(file => resolve(file) === resolve(f.script)), json.stdout)
  assert.match(answer.question.command, /--update/)
  assertShort(answer.question.text.join('\n'))
  assert.deepEqual(withoutDetails(snapshot(f.home)), before, 'no file changed but the details file')
})

test('an update given --apply still asks first and writes nothing without a yes', async () => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  await apply(f, ['codex'])
  olderHook(f, 'codex', '.codex/hooks.json')
  olderScript(f)
  const before = snapshot(f.home)
  // --apply is no yes for --update: with no terminal it prints the question, and in a terminal a no still writes nothing.
  const plain = await update(f, ['--codex-bin', mock.executable, '--apply'], { terminal: false })
  assert.equal(plain.status, 3, `${plain.stderr}\n${plain.stdout}`)
  assert.deepEqual(withoutDetails(snapshot(f.home)), before, 'no file changed with no terminal')
  const declined = await update(f, ['--codex-bin', mock.executable, '--apply'], { input: 'n\n' })
  assert.equal(declined.status, 1, declined.stderr)
  assert.equal(questions(declined.stdout), 1, declined.stdout)
  assert.deepEqual(withoutDetails(snapshot(f.home)), before, 'no file changed on a no')
})

test('an update write that Windows refuses for a moment is retried and lands', { skip: process.platform !== 'win32' && 'setup retries refused renames only on Windows' }, async () => {
  const person = '// another program changed this file\n'
  for (const hasOutsideWrite of [false, true]) {
    const f = fixture(['.config/opencode'])
    await apply(f, ['opencode'])
    const wanted = readFileSync(f.script)
    olderScript(f)
    const calls = join(f.world.root, 'rename-calls.txt')
    const preload = f.world.write('update-fault.cjs', `const fs = require('node:fs')
const rename = fs.renameSync
let tries = 0
fs.renameSync = (from, to) => {
  if (to === ${JSON.stringify(f.script)}) {
    fs.writeFileSync(${JSON.stringify(calls)}, String(++tries))
    if (tries === 1) {
      if (${hasOutsideWrite}) fs.writeFileSync(to, ${JSON.stringify(person)})
      throw Object.assign(new Error('busy update target'), { code: 'EPERM' })
    }
  }
  return rename(from, to)
}
require('node:module').syncBuiltinESMExports()
`)
    const env = { NODE_OPTIONS: `${f.env.NODE_OPTIONS} --require ${JSON.stringify(preload)}` }
    if (hasOutsideWrite) {
      const result = await run(f, [join(nextBuild(), 'scripts', 'setup-codex.mjs'), ...isolatedArgs(f), '--lang', 'en', '--agent', 'opencode', '--update', '--apply', '--json'], { timeoutMs: 60000, env })
      assert.equal(result.status, 1, result.stderr)
      assert.equal(JSON.parse(result.stderr).error.code, 'INSTALL_CHANGED')
      assert.equal(readFileSync(f.script, 'utf8'), person)
      assert.equal(readFileSync(calls, 'utf8'), '1')
    } else {
      const result = await update(f, [], { input: 'y\n', env })
      const tries = readFileSync(calls, 'utf8')
      checked(result, `setup --update after ${tries} rename attempts`)
      assert.deepEqual(readFileSync(f.script), wanted)
      assert.equal(tries, '2')
    }
  }
})

test('an update keeps a removed hook group removed and an agent turned off', async () => {
  const f = fixture(['.cursor', '.config/opencode'])
  await apply(f, ['cursor', 'opencode'])
  checked(await run(f, [join(repoRoot, 'scripts', 'setup-agent.mjs'), ...isolatedArgs(f), '--lang', 'en', '--remove', '--agent', 'opencode', '--apply'], { timeoutMs: 120000 }), 'turn OpenCode off')
  const config = join(f.home, '.cursor', 'hooks.json'), hooks = JSON.parse(readFileSync(config, 'utf8'))
  const removed = Object.keys(readRecord(f, 'cursor').groups)[0], removedCommand = hooks.hooks[removed][0].command
  delete hooks.hooks[removed]
  writeFileSync(config, `${JSON.stringify(hooks, null, 2)}\n`)
  const changed = olderHook(f, 'cursor', '.cursor/hooks.json', 1)
  const output = checked(await update(f, [], { input: '' }), 'setup --update')
  assert.equal(questions(output), 0, output)
  const written = readFileSync(config, 'utf8')
  assert.ok(written.includes(JSON.stringify(changed.now)) && !written.includes(JSON.stringify(changed.older)), 'the update wrote the changed hook')
  assert.ok(!written.includes(JSON.stringify(removedCommand)), 'the removed hook is not written back')
  assert.doesNotMatch(output, /OpenCode/, output)
  assert.equal(JSON.parse(readFileSync(config, 'utf8')).hooks[removed], undefined, 'the removed hook group stays removed')
  assert.ok(!existsSync(recordOf(f, 'opencode')) && !existsSync(join(f.home, '.config', 'opencode', 'plugins', 'agent-board-local.js')), 'OpenCode stays off')
  assert.equal(checked(await update(f), 'a second update'), 'Agent Board is up to date (99.0.0).\n')
  assert.equal(JSON.parse(readFileSync(config, 'utf8')).hooks[removed], undefined, 'a second update leaves it removed too')
})

test('an update keeps a removed Codex hook group removed and, after the one Codex question, reads the approval of the hooks still there (#2195)', async () => {
  const f = fixture(['.codex'])
  const mock = mockCodex(f)
  await apply(f, ['codex'])
  checked(await run(f, [f.script, ...isolatedArgs(f), '--agent', 'codex', '--codex-trust', '--apply', '--json', '--codex-bin', mock.executable], { timeoutMs: 60000 }), 'the board approves its hooks')
  const config = join(f.home, '.codex', 'hooks.json'), hooks = JSON.parse(readFileSync(config, 'utf8'))
  const removed = Object.keys(readRecord(f, 'codex').groups)[0]
  delete hooks.hooks[removed]
  writeFileSync(config, `${JSON.stringify(hooks, null, 2)}\n`)
  const output = checked(await update(f, ['--codex-bin', mock.executable], { input: 'y\n' }), 'setup --update')
  assert.match(output, askCodex, output)
  assert.ok(output.endsWith('Agent Board is up to date (99.0.0).\n'), 'the hooks still there are approved: no line about approval, nothing written')
  assert.equal(output.includes('Approve the board'), false, output)
  assert.equal(JSON.parse(readFileSync(config, 'utf8')).hooks[removed], undefined, 'the removed hook group stays removed')
  assert.equal(readRecord(f, 'codex').approved, true)
})

test('an update keeps what the person removed from the Antigravity, OpenClaw, DeepSeek and Hermes configs removed', async () => {
  const f = fixture(['.gemini/antigravity-cli', '.hermes', '.openclaw', '.dsh'])
  await apply(f, ['hermes', 'openclaw', 'antigravity', 'deepseek'])
  checked(await run(f, [f.script, ...isolatedArgs(f), '--agent', 'hermes', '--hermes-trust', '--apply', '--json'], { timeoutMs: 60000 }), 'the board approves its Hermes hooks')
  // Antigravity: the board's hook group.
  const antigravity = join(f.home, '.gemini', 'config', 'hooks.json'), groups = JSON.parse(readFileSync(antigravity, 'utf8'))
  assert.ok(groups['agent-board-local'], 'setup wrote the Antigravity group')
  delete groups['agent-board-local']
  writeFileSync(antigravity, `${JSON.stringify(groups, null, 2)}\n`)
  // OpenClaw: the plugin entry and the path that loads it.
  const openclaw = join(f.home, '.openclaw', 'openclaw.json'), claw = JSON.parse(readFileSync(openclaw, 'utf8'))
  assert.ok(claw.plugins.entries['agent-board-local'], 'setup wrote the OpenClaw entry')
  delete claw.plugins.entries['agent-board-local']
  claw.plugins.load.paths = claw.plugins.load.paths.filter(path => !path.includes('agent-board-local'))
  writeFileSync(openclaw, `${JSON.stringify(claw, null, 2)}\n`)
  // DeepSeek: the marked block, with a line of the person's own left in its place.
  const deepseek = join(f.home, '.dsh', 'cordis.patch.yml'), patch = readRecord(f, 'deepseek').groups.patch
  assert.ok(readFileSync(deepseek, 'utf8').includes(patch), 'setup wrote the DeepSeek block')
  writeFileSync(deepseek, readFileSync(deepseek, 'utf8').replace(patch, '# mine\n'))
  // Hermes: one event's entry and its approval; the other events and theirs stay.
  const hermes = join(f.home, '.hermes', 'config.yaml'), allowlist = join(f.home, '.hermes', 'shell-hooks-allowlist.json')
  const removed = Object.keys(readRecord(f, 'hermes').groups.hooks)[0]
  const lines = readFileSync(hermes, 'utf8').split('\n'), at = lines.indexOf(`  ${removed}:`)
  assert.ok(at > 0, `setup wrote the Hermes ${removed} entry`)
  lines.splice(at, lines.findIndex((line, index) => index > at && !line.startsWith('    ')) - at)
  writeFileSync(hermes, lines.join('\n'))
  const trust = JSON.parse(readFileSync(allowlist, 'utf8'))
  trust.approvals = trust.approvals.filter(entry => entry.event !== removed)
  writeFileSync(allowlist, `${JSON.stringify(trust, null, 2)}\n`)
  const kept = [antigravity, openclaw, deepseek, hermes].map(file => [file, readFileSync(file, 'utf8')])
  assert.equal(checked(await update(f), 'setup --update'), 'Agent Board is up to date (99.0.0).\n', 'nothing to ask, no line about approval, nothing written')
  for (const [file, text] of kept) assert.equal(readFileSync(file, 'utf8'), text, `${file} keeps what the person removed removed`)
  assert.equal(checked(await update(f), 'a second update'), 'Agent Board is up to date (99.0.0).\n')
  for (const [file, text] of kept) assert.equal(readFileSync(file, 'utf8'), text, `${file}: a second update leaves it removed too`)
})

test('an update leaves a Hermes hook whose timeout or matcher the person changed as it is and names it', async () => {
  const f = fixture(['.hermes'])
  await apply(f, ['hermes'])
  checked(await run(f, [f.script, ...isolatedArgs(f), '--agent', 'hermes', '--hermes-trust', '--apply', '--json'], { timeoutMs: 60000 }), 'the board approves its Hermes hooks')
  const hermes = join(f.home, '.hermes', 'config.yaml'), written = readFileSync(hermes, 'utf8')
  for (const [edit, from, to] of [['timeout', /timeout: 10\b/, 'timeout: 1'], ['matcher', /matcher: todo\b/, 'matcher: other']]) {
    assert.match(written, from, `setup wrote the Hermes ${edit}`)
    const edited = written.replace(from, to)
    writeFileSync(hermes, edited)
    const result = await update(f)
    assert.equal(result.status, 1, `${edit}: ${result.stderr}\n${result.stdout}`)
    assert.match(result.stdout, /skipped: setup cannot safely update .*config\.yaml/, `${edit}: the update names the Hermes config\n${result.stdout}`)
    assert.equal(readFileSync(hermes, 'utf8'), edited, `${edit}: the person's ${edit} stays as they set it`)
    writeFileSync(hermes, written)
  }
})

test("an update reads the board's Hermes hook written with quoted option names as the board's own", async () => {
  const f = fixture(['.hermes'])
  await apply(f, ['hermes'])
  checked(await run(f, [f.script, ...isolatedArgs(f), '--agent', 'hermes', '--hermes-trust', '--apply', '--json'], { timeoutMs: 60000 }), 'the board approves its Hermes hooks')
  const hermes = join(f.home, '.hermes', 'config.yaml'), written = readFileSync(hermes, 'utf8')
  assert.match(written, /timeout: 10\b/, 'setup wrote the Hermes timeout')
  assert.match(written, /matcher: todo\b/, 'setup wrote the Hermes matcher')
  // The same values, with the option names quoted as YAML allows.
  const quoted = written.replace(/timeout: 10\b/g, '"timeout": 10').replace(/matcher: todo\b/, "'matcher': todo")
  writeFileSync(hermes, quoted)
  const result = await update(f)
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`)
  assert.doesNotMatch(result.stdout, /skipped/, result.stdout)
  assert.equal(readFileSync(hermes, 'utf8'), quoted, 'nothing to change: the update leaves the file as it is')
})

// An earlier build wrote another command for one of the board's Hermes hooks: in config.yaml, in setup's record and in
// the approval Hermes keeps for it, so an update must rewrite that entry.
const olderHermes = (f, event) => {
  const config = join(f.home, '.hermes', 'config.yaml'), allowlist = join(f.home, '.hermes', 'shell-hooks-allowlist.json')
  const now = readRecord(f, 'hermes').groups.hooks[event], older = `${now} --older-hook`
  const text = readFileSync(config, 'utf8')
  assert.equal(text.split(JSON.stringify(now)).length, 2, `setup wrote the Hermes ${event} command once`)
  writeFileSync(config, text.replace(JSON.stringify(now), JSON.stringify(older)))
  editRecord(f, 'hermes', record => { record.groups.hooks[event] = older })
  const trust = JSON.parse(readFileSync(allowlist, 'utf8'))
  for (const entry of trust.approvals) if (entry.event === event && entry.command === now) entry.command = older
  writeFileSync(allowlist, `${JSON.stringify(trust, null, 2)}\n`)
  return { config, now, older }
}
// Rewrites the line of the Hermes entry that runs `command`.
const editHermesItem = (config, command, change) => {
  const lines = readFileSync(config, 'utf8').split('\n'), at = lines.findIndex(line => line.includes(JSON.stringify(command)))
  assert.ok(at > 0, 'the entry is in config.yaml')
  lines[at] = change(lines[at])
  writeFileSync(config, lines.join('\n'))
  return lines.join('\n')
}
const hermesHome = async () => {
  const f = fixture(['.hermes'])
  await apply(f, ['hermes'])
  checked(await run(f, [f.script, ...isolatedArgs(f), '--agent', 'hermes', '--hermes-trust', '--apply', '--json'], { timeoutMs: 60000 }), 'the board approves its Hermes hooks')
  return f
}

test("an update that must rewrite the board's Hermes hook leaves a timeout the person raised or a matcher they added as it is and names it", async () => {
  // `010` is 8 to Hermes (PyYAML reads a leading zero as octal), though it reads as 10 to Number().
  for (const [edit, change] of [['a raised timeout', line => line.replace('timeout: 10}', 'timeout: 20}')], ['an added matcher', line => line.replace('timeout: 10}', 'timeout: 10, matcher: other}')], ['a timeout with a leading zero', line => line.replace('timeout: 10}', 'timeout: 010}')]]) {
    const f = await hermesHome()
    const { config, older } = olderHermes(f, 'pre_llm_call')
    const edited = editHermesItem(config, older, change)
    const result = await update(f, [], { input: 'y\n' })
    assert.equal(result.status, 1, `${edit}: ${result.stderr}\n${result.stdout}`)
    assert.match(result.stdout, /skipped: setup cannot safely update .*config\.yaml/, `${edit}: the update names the Hermes config\n${result.stdout}`)
    assert.equal(readFileSync(config, 'utf8'), edited, `${edit}: the person's change stays as they set it`)
  }
})

test("an update rewrites the board's Hermes hook for a new command when its options are the release's, written in block style", async () => {
  const f = await hermesHome()
  const { config, now, older } = olderHermes(f, 'pre_llm_call')
  editHermesItem(config, older, line => {
    const indent = /^\s*/.exec(line)[0]
    return `${indent}- command: ${JSON.stringify(older)}\n${indent}  timeout: 10`
  })
  checked(await update(f, [], { input: 'y\n' }), 'setup --update')
  const after = readFileSync(config, 'utf8')
  assert.ok(after.includes(JSON.stringify(now)) && !after.includes(JSON.stringify(older)), `the update wrote the new command\n${after}`)
})

test("an update keeps a timeout the person raised on the board's current Hermes hook and writes nothing", async () => {
  const f = await hermesHome()
  const config = join(f.home, '.hermes', 'config.yaml')
  const edited = editHermesItem(config, readRecord(f, 'hermes').groups.hooks.pre_llm_call, line => line.replace('timeout: 10}', 'timeout: 20}'))
  assert.equal(checked(await update(f), 'setup --update'), 'Agent Board is up to date (99.0.0).\n')
  assert.equal(readFileSync(config, 'utf8'), edited, 'the raised timeout stays')
})

test('an update keeps an edited hook runner with its hooks and still updates the other agents', async () => {
  const f = fixture(['.codex', '.config/opencode'])
  const mock = mockCodex(f)
  await apply(f, ['codex', 'opencode'])
  const worker = join(f.home, '.agent-board', 'agent-board-hook.mjs'), config = join(f.home, '.codex', 'hooks.json')
  olderScript(f)
  appendFileSync(worker, '\n// my own note\n')
  const mine = readFileSync(worker, 'utf8'), hooks = readFileSync(config, 'utf8')
  const output = checked(await update(f, ['--codex-bin', mock.executable], { input: 'y\n' }), 'setup --update')
  assert.equal(questions(output), 1, output)
  assert.equal(readFileSync(worker, 'utf8'), mine, 'the edited runner stays')
  assert.equal(readFileSync(config, 'utf8'), hooks, 'the hooks written for it stay')
  assert.ok(readFileSync(detailsFile(f), 'utf8').includes('you edited it and the agent runs it'), 'the details file names the kept runner')
  const script = readFileSync(f.script, 'utf8')
  assert.ok(!script.includes('// an earlier build'), 'the shared board script still updates')
  for (const agent of ['codex', 'opencode']) {
    const [, hash] = Object.entries(readRecord(f, agent).files).find(([file]) => resolve(file) === resolve(f.script))
    assert.equal(hash, sha256(script), `${agent}: the record names the new board script`)
  }
})

test('an update leaves a plugin-written script alone and names the plugin update', async () => {
  const f = fixture(['.claude'])
  const progress = join(f.home, '.claude', 'progress.md')
  writeFileSync(join(f.home, '.claude', 'agent-board.mjs'), `globalThis.AGENT_BOARD = ${JSON.stringify({ path: progress, lang: 'en' })}\n// the plugin's board\n`)
  const before = snapshot(f.home)
  const output = checked(await update(f, [], { env: { CLAUDE_PROGRESS_FILE: progress } }), 'setup --update')
  assert.equal(output.trim().split('\n').length, 1, output)
  assert.match(output, /claude plugin update agent-board@agent-board/, output)
  assert.deepEqual(snapshot(f.home), before, 'nothing written')
})
