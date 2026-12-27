import { codexHomes } from './helpers/codex-env.mjs'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { endWaiter } from './helpers/end-waiter.mjs'
import { privateRuntimeFolderAsync, writePrivateRuntimeFile } from '../scripts/runtime-folder.ts'

const installer = fileURLToPath(new URL('../scripts/setup-agent.mjs', import.meta.url))
const launcher = fileURLToPath(new URL('../bin/agent-board.mjs', import.meta.url))

const makeEnv = home => {
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') ?? 'PATH'
  return {
    [pathKey]: process.env[pathKey] ?? '',
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT } : {}),
    HOME: home,
    USERPROFILE: home,
    TMPDIR: home,
    TMP: home,
    TEMP: home,
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    APPDATA: join(home, 'AppData', 'Roaming'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    ...codexHomes(join(home, '.codex')),
    GROK_HOME: join(home, '.grok'),
    HERMES_HOME: join(home, '.hermes'),
    XDG_CONFIG_HOME: join(home, '.config'),
    OPENCODE_CONFIG_DIR: join(home, '.config', 'opencode'),
    OPENCLAW_STATE_DIR: join(home, '.openclaw'),
    DSH_HOME: join(home, '.dsh'),
  }
}

const runNode = async (script, args, { cwd, env, timeout = 30000 }) => {
  let child
  try {
    return await new Promise((resolveRun, rejectRun) => {
      child = execFile(process.execPath, [script, ...args], {
        cwd,
        env,
        encoding: 'utf8',
        windowsHide: true,
        timeout,
      }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          rejectRun(error)
          return
        }
        resolveRun({
          status: error ? error.code : 0,
          stdout: stdout ?? '',
          stderr: stderr ?? '',
        })
      })
    })
  } finally {
    try { child?.kill() } catch {}
  }
}

// Each test uses its own isolated temp home. #1994 expanded this file from 5 to 12 tests whose serial `spawnSync` chains
// ran over the 42 s Windows time gate (42.4 s in CI job 142601335884); async spawns with bounded concurrency keep wall time low (#2104).
describe('setup --remove', { concurrency: 4 }, () => {
  test('setup-agent --remove previews and applies across all touched agents with short paths and names kept data files', async () => {
    const home = mkdtempSync(join(tmpdir(), 'setup-remove-test-'))
    try {
      const env = makeEnv(home)
      const run = (...args) => runNode(installer, ['--home', home, ...args], { cwd: home, env })

      // 1. Install two agents: codex and antigravity
      const install = await run('--agent', 'codex,antigravity', '--lang', 'en', '--apply')
      assert.equal(install.status, 0, install.stderr)
      const dataDir = join(home, '.agent-board')
      assert.ok(existsSync(join(dataDir, 'install-codex.json')))
      assert.ok(existsSync(join(dataDir, 'install-antigravity.json')))

      // Seed data files beside progress.md
      const dataFiles = [
        'progress-answered.json',
        'progress-questions.json',
        'progress-journal-2026-11.md',
        'progress-archive-2026-11.md',
        'progress-sessions.json',
      ]
      for (const name of dataFiles) {
        writeFileSync(join(dataDir, name), `synthetic ${name}\n`)
      }

      // 2. Preview remove: should detect all touched agents (codex and antigravity) in one run
      const preview = await run('--remove', '--lang', 'en')
      if (preview.status !== 0) {
        console.error('PREVIEW STDOUT:', preview.stdout)
        console.error('PREVIEW STDERR:', preview.stderr)
        const jsonRun = await run('--remove', '--lang', 'en', '--json')
        console.error('JSON STDOUT:', jsonRun.stdout)
        console.error('JSON STDERR:', jsonRun.stderr)
      }
      assert.equal(preview.status, 0, preview.stderr)

      // Must use short paths (~/...) rather than absolute home path in file listings
      const fileListing = preview.stdout.slice(0, preview.stdout.indexOf('Next steps:') > 0 ? preview.stdout.indexOf('Next steps:') : undefined)
      assert.ok(!fileListing.includes(home), `file listings should use short paths, found absolute home: ${fileListing}`)
      assert.ok(fileListing.includes('~'), `file listings should contain short path ~, got: ${fileListing}`)

      // Must show Shared files and name both agents in preview without count drift
      assert.ok(preview.stdout.includes('Shared: would remove'), preview.stdout)
      assert.ok(preview.stdout.includes('agent-board.mjs'), preview.stdout)
      assert.ok(preview.stdout.includes('Codex:'), preview.stdout)
      assert.ok(preview.stdout.includes('Antigravity:'), preview.stdout)

      // Must list what it keeps beside progress.md and explain it is user data
      assert.ok(preview.stdout.includes('progress.md'), preview.stdout)
      for (const name of dataFiles) {
        assert.ok(preview.stdout.includes(name), `preview must name kept file ${name}: ${preview.stdout}`)
      }
      assert.match(preview.stdout, /data|history/i, `preview must state that it keeps data/history: ${preview.stdout}`)

      // Must offer the apply command
      assert.match(preview.stdout, /--remove\s+--apply/, `preview must offer --remove --apply: ${preview.stdout}`)

      // 3. Apply remove: should remove files for both agents in one run
      const apply = await run('--remove', '--lang', 'en', '--apply')
      assert.equal(apply.status, 0, apply.stderr)
      assert.ok(apply.stdout.includes('Shared: removed'), apply.stdout)
      assert.ok(apply.stdout.includes('The direct node command stops working; use npx @wenyuchiou/agent-board instead.'), apply.stdout)

      // install records should be gone
      assert.ok(!existsSync(join(dataDir, 'install-codex.json')), 'install-codex.json should be removed')
      assert.ok(!existsSync(join(dataDir, 'install-antigravity.json')), 'install-antigravity.json should be removed')

      // Data files beside progress.md MUST be kept
      assert.ok(existsSync(join(dataDir, 'progress.md')), 'progress.md must be kept')
      for (const name of dataFiles) {
        assert.ok(existsSync(join(dataDir, name)), `${name} must be kept`)
      }

      // 4. Repeated remove when nothing is installed
      const none = await run('--remove', '--lang', 'en')
      assert.equal(none.status, 0, none.stderr)
      assert.match(none.stdout, /no installed.*to remove|already/i, none.stdout)
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
    }
  })

  test('setup-agent --remove supports traditional and simplified Chinese', async () => {
    const home = mkdtempSync(join(tmpdir(), 'setup-remove-lang-'))
    try {
      const env = makeEnv(home)
      const run = (...args) => runNode(installer, ['--home', home, ...args], { cwd: home, env })

      const install = await run('--agent', 'antigravity', '--lang', 'zh-TW', '--apply')
      assert.equal(install.status, 0, install.stderr)

      const dataDir = join(home, '.agent-board')
      writeFileSync(join(dataDir, 'progress-questions.json'), '{"records":[]}\n')

      const [tw, cn] = await Promise.all([
        run('--remove', '--lang', 'zh-TW'),
        run('--remove', '--lang', 'zh-CN'),
      ])

      // Traditional Chinese preview
      assert.equal(tw.status, 0, tw.stderr)
      const twFiles = tw.stdout.slice(0, tw.stdout.indexOf('接下來：') > 0 ? tw.stdout.indexOf('接下來：') : undefined)
      assert.ok(!twFiles.includes(home), twFiles)
      assert.ok(tw.stdout.includes('Antigravity') && tw.stdout.includes('移除'), tw.stdout)
      assert.ok(tw.stdout.includes('progress-questions.json'), tw.stdout)
      assert.ok(tw.stdout.includes('--remove') && tw.stdout.includes('--apply'), tw.stdout)

      // Simplified Chinese preview
      assert.equal(cn.status, 0, cn.stderr)
      const cnFiles = cn.stdout.slice(0, cn.stdout.indexOf('接下来：') > 0 ? cn.stdout.indexOf('接下来：') : undefined)
      assert.ok(!cnFiles.includes(home), cnFiles)
      assert.ok(cn.stdout.includes('Antigravity') && cn.stdout.includes('移除'), cn.stdout)
      assert.ok(cn.stdout.includes('progress-questions.json'), cn.stdout)
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
    }
  })

  test('installed agent-board.mjs supports --remove with --agent', async () => {
    const home = mkdtempSync(join(tmpdir(), 'setup-remove-standalone-'))
    try {
      const env = makeEnv(home)
      const install = await runNode(installer, ['--home', home, '--agent', 'antigravity', '--apply'], { cwd: home, env })
      assert.equal(install.status, 0, install.stderr)

      const boardScript = join(home, '.agent-board', 'agent-board.mjs')
      assert.ok(existsSync(boardScript), 'agent-board.mjs must exist after install')

      const standalone = await runNode(boardScript, ['--remove', '--agent', 'antigravity'], { cwd: home, env })
      assert.equal(standalone.status, 0, standalone.stderr)
      assert.ok(standalone.stdout.includes('antigravity') || standalone.stdout.includes('Antigravity') || standalone.stdout.includes('progress.md'), standalone.stdout)
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
    }
  })

  // #2104: running 3 locales and 3 launcher checks sequentially plus repeating AGENT_BOARD_SETUP_COMMAND re-installs in every
  // locale spawned 21 serial processes (10.0 s in CI job 142601335884). Run the locales and launcher checks concurrently, and
  // verify command-override stripping of `remove` once on `en` (the stripping logic does not vary with language).
  test('after removal, the commands the README and remove output point to print plain words (#1271)', async () => {
    // 1. All three READMEs point to npx @wenyuchiou/agent-board rather than the direct node script
    for (const name of ['README.md', 'README.zh-TW.md', 'README.zh-CN.md']) {
      const text = readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')
      assert.ok(!text.includes('agent-board.mjs'), `${name} must not point to the board script that remove deletes`)
      for (const flags of ['', ' --lan', ' --json']) {
        assert.ok(text.includes(`\`npx @wenyuchiou/agent-board${flags}\``), `${name} must point to the npx launcher: npx @wenyuchiou/agent-board${flags}`)
      }
    }

    // 2. After remove --apply, remove's output names the npx command and explains the direct command stops working
    const messages = {
      en: 'The direct node command stops working; use npx @wenyuchiou/agent-board instead.',
      'zh-TW': '直接執行的 node 指令已無法使用；請改用 npx @wenyuchiou/agent-board。',
      'zh-CN': '直接运行的 node 命令已无法使用；请改用 npx @wenyuchiou/agent-board。',
    }

    await Promise.all(Object.entries(messages).map(async ([lang, expectedMessage]) => {
      const home = mkdtempSync(join(tmpdir(), `setup-remove-words-${lang}-`))
      try {
        const env = makeEnv(home)
        const run = (...args) => runNode(installer, ['--home', home, ...args], { cwd: home, env })

        // Install codex
        const install = await run('--agent', 'codex', '--lang', lang, '--apply')
        assert.equal(install.status, 0, install.stderr)

        // Apply remove with launcher environment simulating `npx @wenyuchiou/agent-board remove --apply`
        const applyWithLauncher = await run('--remove', '--lang', lang, '--apply')
        assert.equal(applyWithLauncher.status, 0, applyWithLauncher.stderr)
        assert.ok(applyWithLauncher.stdout.includes(expectedMessage), `${lang} remove output must include: ${expectedMessage}, got: ${applyWithLauncher.stdout}`)
        assert.ok(!applyWithLauncher.stdout.includes('npx @wenyuchiou/agent-board remove'), `must not append remove to suggested launcher command: ${applyWithLauncher.stdout}`)

        // Verify AGENT_BOARD_SETUP_COMMAND with `remove` does not depend on language.
        if (lang === 'en') {
          const installAgain = await run('--agent', 'codex', '--lang', lang, '--apply')
          assert.equal(installAgain.status, 0, installAgain.stderr)
          const launcherEnv = { ...env, AGENT_BOARD_SETUP_COMMAND: 'npx @wenyuchiou/agent-board remove' }
          const applyEnv = await runNode(installer, ['--home', home, '--remove', '--lang', lang, '--apply'], { cwd: home, env: launcherEnv })
          assert.equal(applyEnv.status, 0, applyEnv.stderr)
          assert.ok(applyEnv.stdout.includes(expectedMessage), `${lang} remove with AGENT_BOARD_SETUP_COMMAND must include: ${expectedMessage}, got: ${applyEnv.stdout}`)
          assert.ok(!applyEnv.stdout.includes('npx @wenyuchiou/agent-board remove'), `must not append remove to launcher command: ${applyEnv.stdout}`)
        }

        // 3. Running the launcher (bin/agent-board.mjs) with commands from the README prints plain words, no stack trace
        await Promise.all([['--lan'], ['--json'], ['--codex-doctor', '--agent', 'codex']].map(async flags => {
          const result = await runNode(launcher, flags, { cwd: home, env: { ...env, LANG: lang }, timeout: 10000 })
          assert.equal(result.status, 1, `launcher with ${flags.join(' ')} should exit 1 when not installed`)
          const combined = `${result.stdout}\n${result.stderr}`
          assert.ok(!combined.includes('MODULE_NOT_FOUND'), `must not contain MODULE_NOT_FOUND: ${combined}`)
          assert.ok(!combined.includes('Cannot find module'), `must not contain Cannot find module: ${combined}`)
          assert.ok(!combined.includes('at Module.'), `must not contain stack trace: ${combined}`)
          assert.ok(result.stderr.includes('npx @wenyuchiou/agent-board setup'), `must contain plain words setup hint: ${result.stderr}`)
        }))
      } finally {
        rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
      }
    }))
  })

  test('a remove that skips an agent for an edited file keeps the board script and does not say the direct command stops working (#1291)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'setup-remove-conflict-'))
    try {
      const env = makeEnv(home)
      const run = (...args) => runNode(installer, ['--home', home, ...args], { cwd: home, env })
      const install = await run('--agent', 'codex,antigravity', '--lang', 'en', '--apply')
      assert.equal(install.status, 0, install.stderr)
      // The person edited Antigravity's skill, so its removal is skipped and the board script stays for it.
      const find = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? find(join(dir, entry.name)) : [join(dir, entry.name)])
      const skill = find(home).find(file => /gemini/.test(file) && file.endsWith('SKILL.md'))
      assert.ok(skill, 'Antigravity skill installed')
      writeFileSync(skill, `${readFileSync(skill, 'utf8')}\nedited by the person\n`)
      const apply = await run('--remove', '--lang', 'en', '--apply')
      assert.equal(apply.status, 0, apply.stderr)
      assert.ok(apply.stdout.includes('Antigravity: skipped'), apply.stdout)
      assert.ok(existsSync(join(home, '.agent-board', 'agent-board.mjs')), 'the board script stays for Antigravity')
      assert.ok(!apply.stdout.includes('The direct node command stops working'), apply.stdout)
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
    }
  })

  // #1244: a remove preview counts and lists files only, names a folder as going only if it is left empty, names every
  // board file that stays, and a command copied from `npx … remove` says remove once.
  const removeHome = async (prefix, body, extraEnv = {}, agents = 'codex,cursor') => {
    const home = mkdtempSync(join(tmpdir(), prefix))
    let isPassed = false
    try {
      const env = { ...makeEnv(home), ...extraEnv }
      const run = (...args) => runNode(installer, ['--home', home, '--lang', 'en', ...args], { cwd: home, env })
      const install = await run('--agent', agents, '--apply')
      assert.equal(install.status, 0, install.stderr)
      const result = await body({ home, run })
      isPassed = true
      return result
    } finally {
      // A stop returns once the board answers its close request, before its process has ended, and on Windows that
      // process still holds the data folder it watches (#2280). The home goes only once each board the test served has
      // ended; one still running is named, and its home kept, rather than ended here (its number may be another
      // process's by then).
      const boards = startedBoards.get(home) ?? []
      const left = await boardsLeft(boards)
      // A waiter still running watches a board that did not end: the waiter goes, and the board is left as it is.
      for (const board of boards) board.drop()
      startedBoards.delete(home)
      const isUnconfirmed = unconfirmedHomes.delete(home)
      if (left.length === 0 && !isUnconfirmed) rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
      const stopNote = stopNotes.get(home) ?? 'no stop ran'
      stopNotes.delete(home)
      if (isPassed) assert.deepEqual(left, [], `every board the test served ended within 10 s of its stop; ${home} is kept; ${stopNote}`)
    }
  }
  // The boards each test home served (serveBoard), by home, each with its process number and its own check that it has
  // ended, and the homes with a board whose process could not be read.
  const startedBoards = new Map()
  const unconfirmedHomes = new Set()
  // Waits up to 10 s for these boards to end and returns the process numbers of those still running.
  const boardsLeft = async boards => {
    for (const until = Date.now() + 10_000; Date.now() < until && !boards.every(board => board.isEnded());) await new Promise(done => setTimeout(done, 100))
    return boards.filter(board => !board.isEnded()).map(board => board.pid)
  }
  const succeededRun = result => {
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  // Each status line's count, by its heading (Shared, Codex, Cursor).
  const countsOf = text => Object.fromEntries([...text.matchAll(/^(Shared|Codex|Cursor): (?:would remove|removed) (\d+) setup files?$/gm)].map(([, name, count]) => [name, Number(count)]))
  // The paths a preview lists under each heading, up to the next heading or the kept list.
  const listedOf = text => {
    const listed = {}
    let heading
    for (const line of text.split('\n')) {
      const head = line.match(/^(Shared|Codex|Cursor):/)
      if (head) { heading = head[1]; listed[heading] = []; continue }
      if (!line.startsWith('  ') || heading === undefined) { heading = undefined; continue }
      listed[heading].push(line.trim())
    }
    return listed
  }
  const assertFilesCounted = preview => {
    const counts = countsOf(preview), listed = listedOf(preview)
    for (const [heading, count] of Object.entries(counts)) {
      const files = listed[heading].filter(line => !line.includes('if it is left empty'))
      assert.equal(count, files.length, `${heading} counts its files only: ${preview}`)
      for (const line of files) assert.ok(!/(?:^|[\\/])(?:\.codex|\.cursor|\.agents|skills|agent-board)$/.test(line), `${heading} lists a folder as a file: ${line}\n${preview}`)
    }
  }

  test('a folder that gains the person\'s file between the remove preview and the apply stays, and both counts name the same files', () => removeHome('setup-remove-1244-gain-', async ({ home, run }) => {
    const preview = succeededRun(await run('--remove', '--agent', 'codex'))
    assert.match(preview, /~[\\/]\.codex \(the folder too, if it is left empty\)/, preview)
    writeFileSync(join(home, '.codex', 'mine.txt'), 'the person\'s own file\n')
    const apply = succeededRun(await run('--remove', '--agent', 'codex', '--apply'))
    assert.equal(countsOf(apply).Codex, countsOf(preview).Codex, `${preview}\n---\n${apply}`)
    assert.ok(existsSync(join(home, '.codex', 'mine.txt')))
  }))

  test('removing one agent while another stays installed lists the session and message files that stay', () => removeHome('setup-remove-1244-stay-', async ({ home, run }) => {
    mkdirSync(join(home, '.agent-board', 'sessions'), { recursive: true })
    writeFileSync(join(home, '.agent-board', 'sessions', 'a.json'), '{}\n')
    mkdirSync(join(home, '.cache', 'agent-board', 'x-messages'), { recursive: true })
    writeFileSync(join(home, '.cache', 'agent-board', 'x-messages', 'messages.json'), '{}\n')
    const preview = succeededRun(await run('--remove', '--agent', 'codex'))
    const apply = succeededRun(await run('--remove', '--agent', 'codex', '--apply'))
    for (const output of [preview, apply]) {
      assert.match(output, /~[\\/]\.agent-board[\\/]sessions[\\/]a\.json/, output)
      assert.match(output, /~[\\/]\.cache[\\/]agent-board[\\/]x-messages[\\/]messages\.json/, output)
    }
    assert.ok(existsSync(join(home, '.agent-board', 'sessions', 'a.json')))
  }))

  test('removing the last agent counts files only and lists the message files that stay', () => removeHome('setup-remove-1244-last-', async ({ home, run }) => {
    succeededRun(await run('--remove', '--agent', 'codex', '--apply'))
    mkdirSync(join(home, '.cache', 'agent-board', 'x-messages'), { recursive: true })
    writeFileSync(join(home, '.cache', 'agent-board', 'x-messages', 'messages.json'), '{}\n')
    const preview = succeededRun(await run('--remove', '--agent', 'cursor'))
    assertFilesCounted(preview)
    const apply = succeededRun(await run('--remove', '--agent', 'cursor', '--apply'))
    assert.deepEqual(countsOf(apply), countsOf(preview), `${preview}\n---\n${apply}`)
    for (const output of [preview, apply]) assert.match(output, /~[\\/]\.cache[\\/]agent-board[\\/]x-messages[\\/]messages\.json/, output)
  }))

  test('a remove of two agents in one run counts each shared and own file once, with folders not counted', () => removeHome('setup-remove-1244-both-', async ({ run }) => {
    const preview = succeededRun(await run('--remove', '--agent', 'codex,cursor'))
    assertFilesCounted(preview)
    assert.equal((preview.match(/agents[\\/]skills[\\/]agent-board \(the folder too, if it is left empty\)/g) ?? []).length, 1, preview)
    const apply = succeededRun(await run('--remove', '--agent', 'codex,cursor', '--apply'))
    assert.deepEqual(countsOf(apply), countsOf(preview), `${preview}\n---\n${apply}`)
  }))

  test('a remove that skips one agent prints apply and retry commands with remove once', () => removeHome('setup-remove-1244-npx-', async ({ home, run }) => {
    // The person edited Antigravity's skill, so its removal is skipped, as in #1291.
    const find = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? find(join(dir, entry.name)) : [join(dir, entry.name)])
    const skill = find(home).find(file => /gemini/.test(file) && file.endsWith('SKILL.md'))
    assert.ok(skill, 'Antigravity skill installed')
    writeFileSync(skill, `${readFileSync(skill, 'utf8')}\nedited by the person\n`)
    const preview = succeededRun(await run('--remove'))
    const apply = await run('--remove', '--apply')
    assert.match(apply.stdout, /Antigravity: skipped/, apply.stdout)
    const commands = [...`${preview}\n${apply.stdout}`.matchAll(/npx @wenyuchiou\/agent-board remove[^\n]*/g)].map(([line]) => line)
    assert.ok(commands.length >= 2, `${preview}\n---\n${apply.stdout}`)
    for (const line of commands) assert.ok(!line.includes('--remove'), line)
  }, { AGENT_BOARD_SETUP_COMMAND: 'npx @wenyuchiou/agent-board remove' }, 'codex,antigravity'))

  test('the kept list after a remove names the run cursor, page state and pane files beside progress.md', () => removeHome('setup-remove-1244-kept-', async ({ home, run }) => {
    const names = ['progress-run-cursor.txt', 'progress-page-state.json', 'progress-pane.json']
    for (const name of names) writeFileSync(join(home, '.agent-board', name), 'synthetic\n')
    writeFileSync(join(home, '.agent-board', 'notes.txt'), 'not the board\'s\n')
    const apply = succeededRun(await run('--remove', '--apply'))
    for (const name of names) assert.ok(apply.includes(name), `${name}: ${apply}`)
    assert.ok(!apply.includes('notes.txt'), apply)
  }))

  test('the kept list after a remove names the lock file doctor moved aside (#2311)', () => removeHome('setup-remove-2311-aside-', async ({ home, run }) => {
    const aside = 'progress.md.agent-board-lock.doctor-20261201T120000000Z.aside'
    writeFileSync(join(home, '.agent-board', aside), 'previous lock contents\n')
    writeFileSync(join(home, '.agent-board', 'other.aside'), 'not the board\'s\n')
    const preview = succeededRun(await run('--remove'))
    const apply = succeededRun(await run('--remove', '--apply'))
    for (const output of [preview, apply]) {
      assert.ok(output.includes(aside), `${aside}: ${output}`)
      assert.ok(!output.includes('other.aside'), output)
    }
    assert.ok(existsSync(join(home, '.agent-board', aside)), 'remove keeps the file it names')
  }))

  // #2311: the terminal path ends with the same sentence as --apply: the direct node command stops working. The Linux terminal
  // run of 0.26.0 lacked it because only the --apply path said it.
  test('a remove in a terminal ends with the line that the direct node command stops working (#2311)', async () => {
    const closings = {
      en: ['Remove now? [y/N]', 'The direct node command stops working; use npx @wenyuchiou/agent-board instead.'],
      'zh-TW': ['現在移除嗎？[y/N]', '直接執行的 node 指令已無法使用；請改用 npx @wenyuchiou/agent-board。'],
      'zh-CN': ['现在移除吗？[y/N]', '直接运行的 node 命令已无法使用；请改用 npx @wenyuchiou/agent-board。'],
    }
    for (const [lang, [question, sentence]] of Object.entries(closings)) {
      await removeHome(`setup-remove-2311-${lang}-`, async ({ home }) => {
        const result = await answered(installer, ['--home', home, '--lang', lang, '--remove'], { cwd: home, env: { ...makeEnv(home), ...TTY }, input: 'y\n' })
        assert.equal(result.status, 0, result.stderr + result.stdout)
        const [, after] = splitAt(result, question)
        assert.ok(after.includes(sentence), `${lang}: ${result.stdout}`)
        assert.ok(after.length <= 2, `${lang}: two lines after the question\n${result.stdout}`)
        assert.ok(!existsSync(join(home, '.agent-board', 'agent-board.mjs')), 'the board script is gone')
      })
    }
  })

  // #2378: when something is removed and doctor moved lock files aside, the closing text is exactly two lines: the removal line
  // names the agents, progress.md, the history and both .aside files (#2359), and the second line is the direct-command sentence.
  // The expected words are literals in each language, not read from setup's string table, so a table that drifts fails here.
  // Each line is compared whole: the board file's path is the start of both aside paths, so no part of the line can stand for it.
  test('a single remove in a terminal ends with two lines in each language: the removal line naming the aside files, then the direct-command sentence (#2378)', async () => {
    const asides = ['progress.md.agent-board-lock.doctor-20261201T120000000Z.aside', 'progress.md.agent-board-lock.doctor-20261201T120000000Z-2.aside']
    const manual = 'progress.md.agent-board-lock.doctor-manual.aside'
    const at = name => join('~', '.agent-board', name)
    // Setup sorts the aside names, and `-` sorts before `.`, so the -2 file comes first.
    const [first, second] = [at(asides[1]), at(asides[0])]
    const closings = {
      en: { question: 'Remove now? [y/N]', removal: `Removed from: Codex, Cursor. ${at('progress.md')}, its history and the lock files doctor moved aside (${first}, ${second}) stay.`, sentence: 'The direct node command stops working; use npx @wenyuchiou/agent-board instead.' },
      'zh-TW': { question: '現在移除嗎？[y/N]', removal: `已從這些 AI 移除：Codex、Cursor。${at('progress.md')}、歷史紀錄與 doctor 移開的鎖檔（${first}, ${second}）都保留。`, sentence: '直接執行的 node 指令已無法使用；請改用 npx @wenyuchiou/agent-board。' },
      'zh-CN': { question: '现在移除吗？[y/N]', removal: `已从这些 AI 移除：Codex、Cursor。${at('progress.md')}、历史记录与 doctor 移开的锁文件（${first}, ${second}）都保留。`, sentence: '直接运行的 node 命令已无法使用；请改用 npx @wenyuchiou/agent-board。' },
    }
    for (const [lang, { question, removal: line, sentence }] of Object.entries(closings)) {
      await removeHome(`setup-remove-2378-${lang}-`, async ({ home }) => {
        for (const name of [...asides, manual]) writeFileSync(join(home, '.agent-board', name), 'previous lock contents\n')
        const result = await answered(installer, ['--home', home, '--lang', lang, '--remove'], { cwd: home, env: { ...makeEnv(home), ...TTY }, input: 'y\n' })
        assert.equal(result.status, 0, result.stderr + result.stdout)
        const [, after] = splitAt(result, question)
        assert.equal(after.length, 2, `${lang}: exactly two non-empty lines after the question\n${result.stdout}`)
        const [removal, direct] = after
        assert.equal(removal, line, `${lang}: the removal line`)
        assert.ok(!result.stdout.includes('doctor-manual'), `${lang}: a hand-named .aside is not named`)
        assert.equal(direct, sentence, `${lang}: the second line is the direct-command sentence`)
        assert.ok(!existsSync(join(home, '.agent-board', 'agent-board.mjs')), `${lang}: the board script is gone`)
        for (const name of [...asides, manual]) assert.ok(existsSync(join(home, '.agent-board', name)), `${lang}: ${name} stays`)
      })
    }
  })

  test('a remove in a terminal names the doctor lock files of the board it removes, not those CLAUDE_PROGRESS_FILE names (#2311)', () => removeHome('setup-remove-2311-aside-other-', async ({ home }) => {
    const own = 'progress.md.agent-board-lock.doctor-20261201T120000000Z.aside'
    const others = 'progress.md.agent-board-lock.doctor-20261202T120000000Z.aside'
    const other = join(home, 'other', 'progress.md')
    mkdirSync(dirname(other), { recursive: true })
    writeFileSync(other, '## Other\n')
    writeFileSync(join(home, '.agent-board', own), 'previous lock contents\n')
    writeFileSync(join(dirname(other), others), 'previous lock contents\n')
    const result = await answered(installer, ['--home', home, '--lang', 'en', '--remove'], { cwd: home, env: { ...makeEnv(home), ...TTY, CLAUDE_PROGRESS_FILE: other }, input: 'y\n' })
    assert.equal(result.status, 0, result.stderr + result.stdout)
    const text = splitAt(result)[1].join(' ')
    assert.ok(text.includes(own), result.stdout)
    assert.ok(!text.includes(others), `the other board's lock file is not named\n${result.stdout}`)
  }))

  // A data folder setup made, named like the script: removing the empty folder is not removing the board script (#2311).
  test('a terminal remove whose board script was already gone says nothing about the direct command when its data folder shares the script\'s name (#2311)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'setup-remove-2311-folder-name-'))
    try {
      const data = join(home, 'boards', 'agent-board.mjs')
      const place = ['--home', home, '--lang', 'en', '--data-dir', data, '--progress-file', join(home, 'notes', 'progress.md')]
      const install = await runNode(installer, [...place, '--agent', 'codex', '--apply'], { cwd: home, env: makeEnv(home) })
      assert.equal(install.status, 0, install.stderr)
      rmSync(join(data, 'agent-board.mjs'))
      const result = await answered(installer, [...place, '--remove'], { cwd: home, env: { ...makeEnv(home), ...TTY }, input: 'y\n' })
      assert.equal(result.status, 0, result.stderr + result.stdout)
      assert.ok(!existsSync(data), `the empty data folder goes\n${result.stdout}`)
      assert.ok(!result.stdout.includes('The direct node command stops working'), result.stdout)
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
    }
  })

  test('with a progress file of another name, the kept list still names progress-inbox, the page state and its own run cursor', async () => {
    const home = mkdtempSync(join(tmpdir(), 'setup-remove-1244-custom-'))
    try {
      const env = makeEnv(home)
      const progress = join(home, 'notes', 'custom.md')
      const run = (...args) => runNode(installer, ['--home', home, '--lang', 'en', '--progress-file', progress, ...args], { cwd: home, env })
      const install = await run('--agent', 'codex', '--apply')
      assert.equal(install.status, 0, install.stderr)
      mkdirSync(join(home, 'notes', 'progress-inbox'), { recursive: true })
      for (const name of ['progress-page-state.json', 'custom-run-cursor.txt', 'custom.md']) writeFileSync(join(home, 'notes', name), 'synthetic\n')
      const apply = succeededRun(await run('--remove', '--apply'))
      for (const name of ['progress-inbox', 'progress-page-state.json', 'custom-run-cursor.txt']) assert.ok(apply.includes(name), `${name}: ${apply}`)
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
    }
  })

  // #2146: remove in a terminal. The preview is 5 lines or less with the question, the answer defaults to no, and a yes
  // stops the board this data folder runs (when the removal takes its script), removes, and says so in 2 lines or less.
  const TTY = { AGENT_BOARD_SETUP_TTY: '1', AGENT_BOARD_TEST_PID: String(process.pid) }
  const answered = (script, args, { env, cwd, input }) => new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [script, ...args], { cwd, env, windowsHide: true })
    let stdout = '', stderr = ''
    const timer = setTimeout(() => child.kill(), 60000)
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', error => { clearTimeout(timer); rejectRun(error) })
    // A run with EXIT_LOG set (editAtQuestion) also brings back every Node process of it that failed, since setup's own stderr
    // only says to run again with --json (#2329).
    child.on('close', status => { clearTimeout(timer); resolveRun({ status, stdout, stderr, exits: env.EXIT_LOG && existsSync(env.EXIT_LOG) ? readFileSync(env.EXIT_LOG, 'utf8') : '' }) })
    if (input === null) child.stdin.end()
    else child.stdin.end(input)
  })
  const nonEmpty = text => text.split(/\r?\n/).filter(line => line.trim() !== '')
  // Takes the whole run, so a remove that ends before its question shows why: its stderr goes in the message (#2329).
  const splitAt = ({ stdout, stderr, exits = '' }, question = 'Remove now? [y/N]') => {
    const at = stdout.indexOf(question)
    assert.ok(at >= 0, `no question in stdout:\n${stdout}\nstderr:\n${stderr}${exits ? `\nfailed processes:\n${exits}` : ''}`)
    return [nonEmpty(stdout.slice(0, at + question.length)), nonEmpty(stdout.slice(at + question.length))]
  }
  const setupFiles = home => ['agent-board.mjs', 'agent-board-hook.mjs', 'install-codex.json', 'install-cursor.json'].map(name => join(home, '.agent-board', name))
  const hookFiles = home => ['.codex', '.cursor'].map(host => join(home, host, 'hooks.json'))
  const keptBytes = home => {
    const progress = join(home, '.agent-board', 'progress.md')
    writeFileSync(progress, '## Home\n### Keep this task\n- [ ] A step\n')
    writeFileSync(join(home, '.agent-board', 'progress-questions.json'), '{"synthetic":true}\n')
    return () => Object.fromEntries(['progress.md', 'progress-questions.json'].map(name => [name, readFileSync(join(home, '.agent-board', name), 'utf8')]))
  }
  // Every file of the setup a refusal must keep, with its bytes: the data folder (progress.md included, as keptBytes writes
  // it) and the host files the preview names (Codex's and Cursor's hooks, the skill).
  const keptTree = home => {
    keptBytes(home)
    const walk = folder => { try { return readdirSync(folder, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? walk(join(folder, entry.name)) : [join(folder, entry.name)]) } catch { return [] } }
    return () => Object.fromEntries(['.agent-board', '.codex', '.cursor', '.agents'].flatMap(name => walk(join(home, name))).sort().map(file => [file, readFileSync(file, 'utf8')]))
  }
  // A board served for a data folder (the home's own unless named), and whether its address still answers. Its process is
  // kept for the home's removal, which waits for it to end (#2280).
  const serveBoard = async (home, env, script = join(home, '.agent-board', 'agent-board.mjs'), progress = join(home, '.agent-board', 'progress.md')) => {
    const waiter = endWaiter()
    let isKept = false
    // The board runs but cannot be waited for. `stop` is tried, though it reads the same record and may not reach the
    // board (the printed address is a one-use link that carries no close token), so the home is kept and the test fails.
    const keepHome = async reason => {
      unconfirmedHomes.add(home)
      await runNode(script, ['--home', home, 'stop'], { cwd: home, env }).catch(() => {})
      assert.fail(`${reason}; it may still run, and ${home} is kept`)
    }
    try {
      const started = await runNode(script, ['--home', home, '--serve', '--no-open'], { cwd: home, env })
      const address = started.stdout.match(/http:\/\/127\.0\.0\.1:\d+\/\S*/)?.[0]
      assert.ok(address, `${started.stdout}${started.stderr}`)
      let pid
      try { pid = JSON.parse(readFileSync(recordOf(home, progress), 'utf8')).pid } catch {}
      if (!Number.isInteger(pid) || pid <= 0) await keepHome(`the board's address record names no process: ${pid}`)
      const isEnded = await waiter.watch(pid)
      if (isEnded === null) await keepHome(`nothing could watch the board's process ${pid} to its end`)
      startedBoards.set(home, [...startedBoards.get(home) ?? [], { pid, isEnded, drop: waiter.drop }])
      isKept = true
      return address
    } finally {
      // A waiter for no board, or for one the home's removal will not wait for, goes now: it would keep this file running.
      if (!isKept) waiter.drop()
    }
  }
  // Any answer from the board's port counts: the printed address is a one-use link, so a second visit is refused but answered.
  const answers = async address => { try { await fetch(new URL('/', address), { signal: AbortSignal.timeout(3000) }); return true } catch { return false } }
  // What each home's last `stop` did, so a board that does not end says whether its stop reached it (#2406).
  const stopNotes = new Map()
  const stopBoard = async (home, env) => {
    const began = Date.now()
    const done = await runNode(launcher, ['--home', home, 'stop'], { cwd: home, env }).catch(error => ({ status: 'error', stdout: '', stderr: String(error?.message ?? error) }))
    stopNotes.set(home, `stop took ${Date.now() - began} ms, exit ${done.status}, said ${JSON.stringify(`${done.stdout}${done.stderr}`.trim().slice(0, 200))}`)
    return done
  }

  test('terminal remove previews in 5 lines or less, asks once, and a no, Enter or closed input removes nothing', () => removeHome('setup-remove-2146-no-', async ({ home }) => {
    const env = { ...makeEnv(home), ...TTY }
    const read = keptBytes(home)
    const kept = read()
    for (const input of ['n\n', '\n', null]) {
      const result = await answered(installer, ['--home', home, '--lang', 'en', '--remove'], { cwd: home, env, input })
      assert.equal(result.status, 0, result.stderr + result.stdout)
      const [preview, after] = splitAt(result)
      assert.ok(preview.length <= 5, `${preview.length} lines\n${result.stdout}`)
      assert.equal(result.stdout.split('[y/N]').length - 1, 1, result.stdout)
      assert.match(preview.join('\n'), /Codex, Cursor/, result.stdout)
      assert.match(preview.join('\n'), /progress\.md/, result.stdout)
      assert.ok(preview.every(line => !line.startsWith('  ')) && !result.stdout.includes('Apply this removal'), result.stdout)
      assert.ok(after.length <= 1, result.stdout)
      for (const file of setupFiles(home)) assert.ok(existsSync(file), `${file} is kept\n${result.stdout}`)
    }
    // Read as they are now, without writing them again.
    assert.deepEqual(read(), kept)
  }))

  test('remove prints 2 lines or less after one question and keeps progress.md', () => removeHome('setup-remove-2146-yes-', async ({ home }) => {
    const env = { ...makeEnv(home), ...TTY }
    const read = keptBytes(home)
    const before = read()
    const result = await answered(installer, ['--home', home, '--lang', 'en', '--remove'], { cwd: home, env, input: 'y\n' })
    assert.equal(result.status, 0, result.stderr + result.stdout)
    const [, after] = splitAt(result)
    assert.ok(after.length <= 2, `${after.length} lines\n${result.stdout}`)
    assert.equal(result.stdout.split('[y/N]').length - 1, 1, result.stdout)
    assert.match(after.join('\n'), /Removed from: Codex, Cursor\./, result.stdout)
    for (const file of setupFiles(home)) assert.ok(!existsSync(file), `${file} is removed\n${result.stdout}`)
    assert.deepEqual(read(), before, 'progress.md and the file beside it keep their bytes')
  }))

  test('--verbose brings the file list back in terminal remove, with one question', () => removeHome('setup-remove-2146-verbose-', async ({ home }) => {
    const env = { ...makeEnv(home), ...TTY }
    const result = await answered(installer, ['--home', home, '--lang', 'en', '--remove', '--verbose'], { cwd: home, env, input: 'n\n' })
    assert.equal(result.status, 0, result.stderr + result.stdout)
    const [preview] = splitAt(result)
    assert.ok(preview.some(line => line.trim() === join('~', '.codex', 'hooks.json')), result.stdout)
    assert.equal(result.stdout.split('[y/N]').length - 1, 1, result.stdout)
  }))

  test('terminal remove stops the board running for that data folder before it removes the files', () => removeHome('setup-remove-2146-stop-', async ({ home }) => {
    // A board script that ran would leave this marker: setup stops the board with its own request instead.
    const marker = join(home, 'board-script-ran')
    // When setup's stop ends (setup waits for it before it removes anything), how many close requests it sent and how many
    // setup files were still there: the board is stopped first, with one request.
    const stopped = join(home, 'stop-ended.json')
    const preload = join(home, 'mark-board-script.cjs')
    writeFileSync(preload, [
      `const a = process.argv, fs = require('node:fs')`,
      `if (a[1] === ${JSON.stringify(join(home, '.agent-board', 'agent-board.mjs'))}) fs.appendFileSync(${JSON.stringify(marker)}, a.slice(1).join(' ') + '\\n')`,
      `if ((a[1] || '').endsWith('setup-stop.mjs')) {`,
      `  let posts = 0; const send = globalThis.fetch; globalThis.fetch = (...args) => { if (String(args[0]).endsWith('/api/close')) posts += 1; return send(...args) }`,
      `  const hooks = ${JSON.stringify(hookFiles(home))}, read = file => { try { return fs.readFileSync(file, 'utf8') } catch { return null } }`,
      `  process.on('exit', () => fs.writeFileSync(${JSON.stringify(stopped)}, JSON.stringify({ posts, files: ${JSON.stringify(setupFiles(home))}.filter(file => fs.existsSync(file)).length, hooks: hooks.map(read) })))`,
      `}`,
    ].join('\n'))
    const env = { ...makeEnv(home), ...TTY, NODE_OPTIONS: `--require ${JSON.stringify(preload)}` }
    const hooksBefore = hookFiles(home).map(file => readFileSync(file, 'utf8'))
    const address = await serveBoard(home, makeEnv(home))
    try {
      assert.equal(await answers(address), true, 'the board answers before the remove')
      const result = await answered(installer, ['--home', home, '--lang', 'en', '--remove'], { cwd: home, env, input: 'y\n' })
      assert.equal(result.status, 0, result.stderr + result.stdout)
      const [, after] = splitAt(result)
      assert.ok(after.length <= 2, result.stdout)
      assert.equal(await answers(address), false, `no page is left on the board's address\n${result.stdout}`)
      assert.equal(existsSync(marker), false, `no board script ran: ${existsSync(marker) ? readFileSync(marker, 'utf8') : ''}`)
      assert.deepEqual(JSON.parse(readFileSync(stopped, 'utf8')), { posts: 1, files: setupFiles(home).length, hooks: hooksBefore }, 'one close request, sent while every setup file and both hosts\' hooks were there as before')
      for (const file of setupFiles(home)) assert.ok(!existsSync(file), file)
      // The board took its address record with it, and nothing started it again.
      await new Promise(done => setTimeout(done, 1500))
      assert.equal(existsSync(recordOf(home)), false, 'the address record is gone')
      assert.equal(await answers(address), false, 'no board came back on the address')
    } finally { await stopBoard(home, makeEnv(home)) }
  }))

  // Where the board leaves the address of the home's board (no XDG_RUNTIME_DIR in these tests), named as board-cli.ts names it.
  const recordOf = (home, progress = join(home, '.agent-board', 'progress.md')) => {
    const folder = join(home, '.cache', 'agent-board')
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    return join(folder, `agent-board-${createHash('sha256').update(resolve(progress), 'utf8').digest('hex').slice(0, 16)}.json`)
  }
  let startedStandIns = 0
  // A stand-in board in its own process: it writes the record for `path` at `file`, answers a POST to /api/close that carries
  // its token and JSON with `status`, and ends after a 200. Each request it takes is a line in `log`, but not the question
  // which board it is (a GET of /api/ping with its token): it answers that with `path` and, unless empty, the data folder
  // `data`. `isOther`: another program, which answers 200 to everything and knows no board.
  // `name`: the process name the board runs under (Linux), set in /proc/self/comm before it is ready (Node 24 names its main
  // thread MainThread whatever the program's name). `exits`: whether a 200 ends it.
  // `watch`: the board ends 700 ms after its 200 and logs how many of these files are there then. A `status` of 0 never answers.
  // `slowMs`: how long a request without this board's token waits for its 403.
  const standIn = async (home, { file = recordOf(home), path = join(home, '.agent-board', 'progress.md'), status = 200, isUnreaped = false, name = '', exits = true, watch = [], slowMs = 0, data = '', isOther = false } = {}) => {
    const script = join(home, `stand-in-board-${startedStandIns += 1}.cjs`), log = script.replace(/\.cjs$/, '.log')
    writeFileSync(script, [
      "const http = require('node:http'), fs = require('node:fs')",
      "const [file, path, status, log, exits, name, watched, slowMs, data, isOther] = process.argv.slice(2), watch = JSON.parse(watched)",
      "const end = () => { if (watch.length) fs.appendFileSync(log, 'ended with ' + watch.filter(one => fs.existsSync(one)).length + ' files\\n'); process.exit(0) }",
      "if (name) fs.writeFileSync('/proc/self/comm', name)",
      "const server = http.createServer((req, res) => { let body = ''; req.on('data', chunk => { body += chunk }); req.on('end', () => {",
      "  const isKnown = req.headers['x-board-token'] === 'stand-in' && isOther !== 'yes'",
      "  if (isKnown && req.method === 'GET' && req.url === '/api/ping') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ path, ...(data ? { dataDirectory: data } : {}) })); return }",
      "  fs.appendFileSync(log, req.method + ' ' + req.url + '\\n')",
      "  if (isOther === 'yes') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); return }",
      "  if (req.method !== 'POST' || req.url !== '/api/close' || req.headers['x-board-token'] !== 'stand-in') { setTimeout(() => { res.writeHead(403); res.end('{}') }, Number(slowMs)); return }",
      "  try { JSON.parse(body) } catch { res.writeHead(400); res.end('{}'); return }",
      "  if (status === '0') return",
      "  res.writeHead(Number(status), { 'content-type': 'application/json' }); res.end('{}', () => { if (status === '200' && exits === 'yes') setTimeout(end, watch.length ? 700 : 0) })",
      "}) })",
      "server.listen(0, '127.0.0.1', () => { const port = server.address().port; fs.writeFileSync(file, JSON.stringify({ pid: process.pid, port, url: 'http://127.0.0.1:' + port + '/?t=stand-in', path, built: '' })); process.stdout.write('ready\\n') })",
    ].join('\n'))
    // Unreaped: a parent that never waits (a shell that became `sleep`) keeps the ended board a zombie, as a container whose
    // first process reaps nothing does.
    const quote = word => `'${word.replaceAll("'", "'\\''")}'`
    const node = process.execPath
    const args = [script, file, path, String(status), log, exits ? 'yes' : 'no', name, JSON.stringify(watch), String(slowMs), data, isOther ? 'yes' : 'no']
    const child = isUnreaped
      ? spawn('/bin/sh', ['-c', `${[node, ...args].map(quote).join(' ')} & exec sleep 60`], { stdio: ['ignore', 'pipe', 'ignore'] })
      : spawn(node, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    await new Promise((done, fail) => { child.stdout.once('data', done); child.once('exit', () => fail(new Error('the stand-in board ended before it was ready'))) })
    const requests = () => existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []
    // Stopped by its handle, never by its number: most stand-ins have ended by then, and Windows may have given the number
    // to another test's installer, which then ends with exit 1 and no words (#2329). Only under a shell, where it is not the
    // child, is the stand-in itself ended by number: ended or not, it keeps that number while the shell lives.
    const pid = JSON.parse(readFileSync(file, 'utf8')).pid
    const stop = () => {
      if (isUnreaped && child.exitCode === null && child.signalCode === null) { try { process.kill(pid) } catch {} }
      child.kill()
    }
    return { child, requests, stop }
  }
  const removeYes = (home, env = {}) => answered(installer, ['--home', home, '--lang', 'en', '--remove'], { cwd: home, env: { ...makeEnv(home), ...TTY, ...env }, input: 'y\n' })
  const stoppedNothing = (home, result, read, before) => {
    for (const host of ['.codex', '.cursor']) assert.ok(Object.keys(before).includes(join(home, host, 'hooks.json')), `${host} hooks are among the files checked`)
    assert.equal(result.status, 1, result.stderr + result.stdout)
    const [, after] = splitAt(result)
    assert.equal(after.length, 1, result.stdout)
    assert.match(after[0], /^The board could not be stopped, so nothing was removed\. Stop it with npx @wenyuchiou\/agent-board stop, then run remove again\.$/, result.stdout)
    for (const file of setupFiles(home)) assert.ok(existsSync(file), file)
    assert.deepEqual(read(), before)
  }

  test('terminal remove removes nothing when the board answers that it cannot close yet, and says to stop it and run remove again', () => removeHome('setup-remove-2146-busy-', async ({ home }) => {
    const board = await standIn(home, { status: 409 })
    try {
      const read = keptTree(home)
      const before = read()
      stoppedNothing(home, await removeYes(home), read, before)
      assert.deepEqual(board.requests(), ['POST /api/close'])
    } finally { board.stop() }
  }))

  test('terminal remove removes nothing while a running process holds a record that names another board', () => removeHome('setup-remove-2146-path-', async ({ home }) => {
    const board = await standIn(home, { path: join(home, 'other', 'progress.md') })
    try {
      const read = keptTree(home)
      const before = read()
      stoppedNothing(home, await removeYes(home), read, before)
      assert.deepEqual(board.requests(), [], 'no request goes to a board the record does not name')
    } finally { board.stop() }
  }))

  test('terminal remove counts a record whose process has ended as no board and removes the files', () => removeHome('setup-remove-2146-dead-', async ({ home }) => {
    // A number no process has, as board.test.mjs's stand-in records use. The number of a process that has just ended can
    // already be another's on a busy Windows runner, and then the record names a running process (#1827).
    const pid = 9999999
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    writeFileSync(recordOf(home), JSON.stringify({ pid, port: 9, url: 'http://127.0.0.1:9/?t=gone', path: join(home, '.agent-board', 'progress.md'), built: '' }))
    const result = await removeYes(home)
    assert.equal(result.status, 0, result.stderr + result.stdout)
    assert.match(splitAt(result)[1].join('\n'), /^Removed from: Codex, Cursor\./m, result.stdout)
    for (const file of setupFiles(home)) assert.ok(!existsSync(file), file)
  }))

  test('terminal remove stops a board that checks only its token and JSON, as 0.25.0 does, and removes the files', () => removeHome('setup-remove-2146-old-', async ({ home }) => {
    const board = await standIn(home)
    try {
      const result = await removeYes(home)
      assert.equal(result.status, 0, result.stderr + result.stdout)
      assert.deepEqual(board.requests(), ['POST /api/close'])
      assert.match(splitAt(result)[1].join('\n'), /^Removed from: Codex, Cursor\./m, result.stdout)
      for (const file of setupFiles(home)) assert.ok(!existsSync(file), file)
    } finally { board.stop() }
  }))

  test('terminal remove counts a board that ended but is not yet reaped as stopped, and removes the files', { skip: process.platform !== 'linux' && 'reads Linux process states' }, () => removeHome('setup-remove-2146-zombie-', async ({ home }) => {
    const board = await standIn(home, { isUnreaped: true })
    try {
      const result = await removeYes(home)
      assert.equal(result.status, 0, result.stderr + result.stdout)
      assert.deepEqual(board.requests(), ['POST /api/close'])
      assert.match(splitAt(result)[1].join('\n'), /^Removed from: Codex, Cursor\./m, result.stdout)
      for (const file of setupFiles(home)) assert.ok(!existsSync(file), file)
    } finally { board.stop() }
  }))

  test('terminal remove does not count a running board as ended when its process name holds ") Z", and removes nothing', { skip: process.platform !== 'linux' && 'reads Linux process states' }, () => removeHome('setup-remove-2146-name-', async ({ home }) => {
    // /proc/<pid>/stat reads `<pid> (a) Z b) S …`: only the state after the last ")" says the board has ended.
    const board = await standIn(home, { name: 'a) Z b', exits: false })
    try {
      const pid = JSON.parse(readFileSync(recordOf(home), 'utf8')).pid
      assert.match(readFileSync(`/proc/${pid}/stat`, 'utf8'), /^\d+ \(a\) Z b\) [RS] /, 'the stand-in runs under the odd name')
      const read = keptTree(home)
      const before = read()
      stoppedNothing(home, await removeYes(home), read, before)
      assert.deepEqual(board.requests(), ['POST /api/close'], 'the running board is asked to close')
    } finally { board.stop() }
  }))

  test('terminal remove does not follow a board record that is a link, and removes nothing', { skip: process.platform === 'win32' && 'making a link needs rights a Windows runner may not have' }, () => removeHome('setup-remove-2146-link-', async ({ home }) => {
    const real = join(home, 'elsewhere.json')
    const board = await standIn(home, { file: real })
    try {
      symlinkSync(real, recordOf(home))
      const read = keptTree(home)
      const before = read()
      stoppedNothing(home, await removeYes(home), read, before)
      assert.deepEqual(board.requests(), [])
    } finally { board.stop() }
  }))

  test('terminal remove stops the board in a data folder its group can write, and runs no file from that folder', { skip: process.platform === 'win32' && 'POSIX modes' }, () => removeHome('setup-remove-2146-group-', async ({ home }) => {
    chmodSync(join(home, '.agent-board'), 0o770)
    const address = await serveBoard(home, makeEnv(home))
    try {
      const marker = join(home, 'board-script-ran')
      const preload = join(home, 'mark-board-script.cjs')
      writeFileSync(preload, `const a = process.argv; if (a[1] === ${JSON.stringify(join(home, '.agent-board', 'agent-board.mjs'))}) require('node:fs').appendFileSync(${JSON.stringify(marker)}, a.slice(1).join(' ') + '\\n')\n`)
      const result = await removeYes(home, { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` })
      assert.equal(result.status, 0, result.stderr + result.stdout)
      assert.equal(await answers(address), false, `the board is stopped\n${result.stdout}`)
      assert.equal(existsSync(marker), false, `no board script ran: ${existsSync(marker) ? readFileSync(marker, 'utf8') : ''}`)
      for (const file of setupFiles(home)) assert.ok(!existsSync(file), file)
    } finally { await stopBoard(home, makeEnv(home)) }
  }))

  test('terminal remove leaves the board running when another agent stays', () => removeHome('setup-remove-2146-one-', async ({ home }) => {
    const env = { ...makeEnv(home), ...TTY }
    const address = await serveBoard(home, makeEnv(home))
    try {
      const result = await answered(installer, ['--home', home, '--lang', 'en', '--remove', '--agent', 'codex'], { cwd: home, env, input: 'y\n' })
      assert.equal(result.status, 0, result.stderr + result.stdout)
      const [, after] = splitAt(result)
      assert.ok(after.length <= 2, result.stdout)
      assert.equal(await answers(address), true, `the board Cursor still uses keeps running\n${result.stdout}`)
      assert.ok(!existsSync(join(home, '.agent-board', 'install-codex.json')))
      assert.ok(existsSync(join(home, '.agent-board', 'agent-board.mjs')) && existsSync(join(home, '.agent-board', 'install-cursor.json')))
    } finally { await stopBoard(home, makeEnv(home)) }
  }))

  // A hook the person edits while remove waits at its question: a preload changes its timeout at the first read of the typed answer.
  // It also logs every Node process of the run that fails, for a run that ends before its question (#2329).
  const editAtQuestion = (home, file) => {
    const preload = join(home, 'edit-at-question.cjs')
    writeFileSync(preload, [
      "const fs = require('node:fs'); const { syncBuiltinESMExports } = require('node:module')",
      "const log = process.env.EXIT_LOG; const name = process.argv.slice(1).map(arg => require('node:path').basename(arg)).join(' ').slice(0, 200)",
      "const say = line => { try { fs.appendFileSync(log, String(line).split(require('node:os').tmpdir()).join('<tmp>') + '\\n') } catch {} }",
      "process.on('uncaughtExceptionMonitor', error => say(`${name} threw ${error?.stack ?? error}`)); process.on('exit', code => { if (code) say(`${name} exit ${code}`) })",
      "const a = process.argv; if ((a[1] || '').endsWith('setup-agent.mjs') && !a.includes('--apply')) {",
      "  const read = fs.readSync; let isDone = false",
      "  fs.readSync = (fd, ...rest) => { if (fd === 0 && !isDone) { isDone = true; const file = process.env.EDIT_AT_QUESTION; fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('\"timeout\": 3', '\"timeout\": 4')) } return read(fd, ...rest) }",
      "  syncBuiltinESMExports()",
      "}",
    ].join('\n'))
    return { ...makeEnv(home), ...TTY, EDIT_AT_QUESTION: file, EXIT_LOG: join(home, 'failed-processes.log'), NODE_OPTIONS: `--require ${JSON.stringify(preload)}` }
  }

  test('terminal remove leaves the board running when an agent gains an edited file during the question and its board script stays', () => removeHome('setup-remove-2146-gain-', async ({ home }) => {
    const hooks = join(home, '.codex', 'hooks.json')
    const address = await serveBoard(home, makeEnv(home))
    try {
      const result = await answered(installer, ['--home', home, '--lang', 'en', '--remove'], { cwd: home, env: editAtQuestion(home, hooks), input: 'y\n' })
      const [, after] = splitAt(result)
      assert.match(after.join('\n'), /Removed from: Cursor\./, result.stdout)
      assert.match(after.join('\n'), /^Codex: skipped/m, result.stdout)
      assert.ok(existsSync(join(home, '.agent-board', 'agent-board.mjs')), `the board script stays for Codex\n${result.stdout}`)
      assert.equal(await answers(address), true, `the board Codex still uses keeps running\n${result.stdout}`)
    } finally { await stopBoard(home, makeEnv(home)) }
  }))

  test('terminal remove of one agent that gains an edited file during the question names the file and the retry command', () => removeHome('setup-remove-2146-only-', async ({ home }) => {
    const hooks = join(home, '.cursor', 'hooks.json')
    const result = await answered(installer, ['--home', home, '--lang', 'en', '--remove', '--agent', 'cursor'], { cwd: home, env: editAtQuestion(home, hooks), input: 'y\n' })
    assert.equal(result.status, 1, result.stderr + result.stdout)
    const [, after] = splitAt(result)
    assert.match(after.join('\n'), /^Cursor: skipped/m, result.stdout)
    assert.match(after.join('\n'), /hooks\.json/, result.stdout)
    assert.match(after.join('\n'), /^Retry .*--agent cursor .*--apply$/m, result.stdout)
    assert.ok(readFileSync(hooks, 'utf8').includes('"timeout": 4') && existsSync(join(home, '.agent-board', 'install-cursor.json')), result.stdout)
  }))

  test('terminal remove takes only the agents its question named when another setup adds one while it waits', () => removeHome('setup-remove-2146-scope-', async ({ home }) => {
    const preload = join(home, 'install-at-question.cjs')
    writeFileSync(preload, [
      "const fs = require('node:fs'); const { execFileSync } = require('node:child_process'); const { syncBuiltinESMExports } = require('node:module')",
      "const a = process.argv; if ((a[1] || '').endsWith('setup-agent.mjs') && !a.includes('--apply')) {",
      "  const read = fs.readSync; let isDone = false",
      "  fs.readSync = (fd, ...rest) => { if (fd === 0 && !isDone) { isDone = true; execFileSync(process.execPath, [a[1], '--home', process.env.INSTALL_HOME, '--lang', 'en', '--agent', 'cursor', '--apply'], { env: { ...process.env, NODE_OPTIONS: '' }, stdio: 'ignore' }) } return read(fd, ...rest) }",
      "  syncBuiltinESMExports()",
      "}",
    ].join('\n'))
    const env = { ...makeEnv(home), ...TTY, INSTALL_HOME: home, NODE_OPTIONS: `--require ${JSON.stringify(preload)}` }
    const result = await answered(installer, ['--home', home, '--lang', 'en', '--remove'], { cwd: home, env, input: 'y\n' })
    assert.equal(result.status, 0, result.stderr + result.stdout)
    const [preview, after] = splitAt(result)
    assert.match(preview.join('\n'), /from: Codex\.$/m, result.stdout)
    assert.match(after.join('\n'), /^Removed from: Codex\./m, result.stdout)
    assert.ok(existsSync(join(home, '.agent-board', 'install-cursor.json')) && existsSync(join(home, '.agent-board', 'agent-board.mjs')), `Cursor's new setup stays\n${result.stdout}`)
  }, {}, 'codex'))

  test('terminal remove with a named agent that had nothing to remove leaves the setup another run gives it while the question waits', () => removeHome('setup-remove-2146-named-', async ({ home }) => {
    const preload = join(home, 'install-at-question.cjs')
    writeFileSync(preload, [
      "const fs = require('node:fs'); const { execFileSync } = require('node:child_process'); const { syncBuiltinESMExports } = require('node:module')",
      "const a = process.argv; if ((a[1] || '').endsWith('setup-agent.mjs') && !a.includes('--apply')) {",
      "  const read = fs.readSync; let isDone = false",
      "  fs.readSync = (fd, ...rest) => { if (fd === 0 && !isDone) { isDone = true; execFileSync(process.execPath, [a[1], '--home', process.env.INSTALL_HOME, '--lang', 'en', '--agent', 'cursor', '--apply'], { env: { ...process.env, NODE_OPTIONS: '' }, stdio: 'ignore' }) } return read(fd, ...rest) }",
      "  syncBuiltinESMExports()",
      "}",
    ].join('\n'))
    const env = { ...makeEnv(home), ...TTY, INSTALL_HOME: home, NODE_OPTIONS: `--require ${JSON.stringify(preload)}` }
    // Cursor is named but has nothing to remove when the question is asked.
    assert.ok(!existsSync(join(home, '.agent-board', 'install-cursor.json')))
    const result = await answered(installer, ['--home', home, '--lang', 'en', '--remove', '--agent', 'codex,cursor'], { cwd: home, env, input: 'y\n' })
    assert.equal(result.status, 0, result.stderr + result.stdout)
    const [preview, after] = splitAt(result)
    assert.match(preview.join('\n'), /from: Codex\.$/m, result.stdout)
    assert.match(after.join('\n'), /^Removed from: Codex\./m, result.stdout)
    assert.ok(existsSync(join(home, '.agent-board', 'install-cursor.json')) && existsSync(join(home, '.agent-board', 'agent-board.mjs')), `Cursor's new setup stays\n${result.stdout}`)
    assert.ok(!existsSync(join(home, '.agent-board', 'install-codex.json')), result.stdout)
  }, {}, 'codex'))

  test('terminal remove stops its own data folder\'s board, not the board CLAUDE_PROGRESS_FILE names', () => removeHome('setup-remove-2146-other-', async ({ home }) => {
    const other = join(home, 'other', 'progress.md')
    mkdirSync(dirname(other), { recursive: true })
    writeFileSync(other, '## Other\n')
    // The other board runs from its own copy of the script, which this remove leaves.
    copyFileSync(join(home, '.agent-board', 'agent-board.mjs'), join(dirname(other), 'agent-board.mjs'))
    const own = await serveBoard(home, makeEnv(home))
    const elsewhere = await serveBoard(home, { ...makeEnv(home), CLAUDE_PROGRESS_FILE: other }, join(dirname(other), 'agent-board.mjs'), other)
    try {
      assert.notEqual(own, elsewhere)
      assert.equal(await answers(own), true)
      assert.equal(await answers(elsewhere), true)
      const env = { ...makeEnv(home), ...TTY, CLAUDE_PROGRESS_FILE: other }
      const result = await answered(installer, ['--home', home, '--lang', 'en', '--remove'], { cwd: home, env, input: 'y\n' })
      assert.equal(result.status, 0, result.stderr + result.stdout)
      assert.equal(await answers(elsewhere), true, `the other board keeps running\n${result.stdout}`)
      assert.equal(await answers(own), false, `the data folder's own board is stopped\n${result.stdout}`)
      for (const file of setupFiles(home)) assert.ok(!existsSync(file), file)
    } finally {
      await stopBoard(home, makeEnv(home))
      await runNode(join(dirname(other), 'agent-board.mjs'), ['--home', home, 'stop'], { cwd: home, env: { ...makeEnv(home), CLAUDE_PROGRESS_FILE: other } }).catch(() => {})
    }
  }))

  test('terminal remove removes nothing while the board\'s address record cannot be read', () => removeHome('setup-remove-2146-unread-', async ({ home }) => {
    // With no page open the board reads the board on disk once its settling wait has passed (#2529), and that read
    // records first sightings in progress-seen.json. Its record is here already, for the one task and the sweep's
    // start, so the read finds nothing new and writes nothing, and the whole tree is compared.
    const sha = text => createHash('sha256').update(text).digest('hex')
    const since = Date.now() - 60_000
    writeFileSync(join(home, '.agent-board', 'progress-seen.json'), `${JSON.stringify({ seen: { [sha('hand-kept-sweep-armed')]: since, [sha(JSON.stringify(['Home', 'Keep this task', [['todo', 'A step']]]))]: since } }, null, 2)}\n`)
    const address = await serveBoard(home, makeEnv(home))
    let token = ''
    try {
      const folder = join(home, '.cache', 'agent-board')
      const records = readdirSync(folder).map(name => join(folder, name)).filter(file => { try { return readFileSync(file, 'utf8').includes(`127.0.0.1:${new URL(address).port}/`) } catch { return false } })
      assert.equal(records.length, 1, `one address record holds ${address}`)
      token = new URL(JSON.parse(readFileSync(records[0], 'utf8')).url).searchParams.get('t')
      writeFileSync(records[0], '{ not a record')
      const read = keptTree(home)
      const before = read()
      stoppedNothing(home, await removeYes(home), read, before)
      assert.equal(await answers(address), true, 'the board still runs')
    } finally {
      await fetch(new URL('/api/close', address), { method: 'POST', headers: { 'x-board-token': token, 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(3000) }).catch(() => {})
    }
  }))

  // #2387: the board runs in its data folder. Windows reads a process as ended once its exit code is set, a few
  // milliseconds before it closes the process's handles, its current folder among them, and a home removed in that gap
  // fails with EBUSY. Asked as often as the event loop turns, the cleanup's end check must not count the board as ended
  // while it still holds the folder.
  test('a served board counts as ended for the cleanup only once it has let go of its data folder (#2387)', { skip: process.platform !== 'win32' && 'only Windows keeps a folder a process runs in from being removed' }, () => removeHome('setup-remove-2387-ended-', async ({ home }) => {
    const address = await serveBoard(home, makeEnv(home))
    // A step that fails before the close leaves the board running, and it does not end by itself (#2474).
    try {
      const board = startedBoards.get(home).at(-1)
      const token = new URL(JSON.parse(readFileSync(recordOf(home), 'utf8')).url).searchParams.get('t')
      const closed = await fetch(new URL('/api/close', address), { method: 'POST', headers: { 'x-board-token': token, 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(3000) })
      assert.equal(closed.status, 200, 'the board agrees to close')
      for (const until = Date.now() + 10_000; Date.now() < until && !board.isEnded();) await new Promise(done => setImmediate(done))
      assert.ok(board.isEnded(), 'the board ended within 10 s of its close')
      // Moving the folder needs what removing it needs: no process may hold it open as its current folder.
      const folder = join(home, '.agent-board')
      let held = null
      try { renameSync(folder, `${folder}-moved`) } catch (error) { held = error.code }
      if (held === null) renameSync(`${folder}-moved`, folder)
      assert.equal(held, null, 'the data folder is free when the board counts as ended')
    } finally { await stopBoard(home, makeEnv(home)) }
  }))

  // `remove --apply` and the installed helper's `--remove --agent <name> --apply` ask no question, and a page the removal
  // leaves open keeps running with no script left to stop it: both close the page of the board they take away first.
  // The record as the page writes it: on Windows the board script reads only one that no other account can open.
  const writeRecord = async (file, text) => {
    if (process.platform !== 'win32') { writeFileSync(file, text, { mode: 0o600 }); return }
    rmSync(file, { force: true })
    await privateRuntimeFolderAsync(dirname(file))
    writePrivateRuntimeFile(file, text)
  }
  const pageStandIn = async (home, options = {}) => {
    const board = await standIn(home, { data: join(home, '.agent-board'), ...options })
    const file = options.file ?? recordOf(home)
    await writeRecord(file, readFileSync(file, 'utf8'))
    return board
  }
  const applyRemove = (home, args = [], env = {}) => runNode(installer, ['--home', home, '--lang', 'en', '--remove', '--apply', ...args], { cwd: home, env: { ...makeEnv(home), ...env } })
  const helperRemove = (home, agent, args = [], env = {}) => runNode(join(home, '.agent-board', 'agent-board.mjs'), ['--home', home, '--lang', 'en', '--remove', '--agent', agent, ...args], { cwd: home, env: { ...makeEnv(home), ...env } })
  const PAGE_STAYS = /^agent-board: the board page is still open, so nothing was removed for (?:Codex|Cursor)\. It may be sending your answer to an AI: wait a moment, stop it with `npx @wenyuchiou\/agent-board stop`, then run remove again\.$/m
  const isGone = home => { for (const file of setupFiles(home)) assert.ok(!existsSync(file), `${file} is removed`) }

  test('remove --apply closes the idle board page before it removes the board script', () => removeHome('setup-remove-page-apply-', async ({ home }) => {
    const board = await pageStandIn(home, { watch: setupFiles(home) })
    try {
      const result = await applyRemove(home, ['--json'])
      assert.equal(result.status, 0, result.stderr + result.stdout)
      assert.deepEqual(board.requests(), ['POST /api/close', `ended with ${setupFiles(home).length} files`], 'one close request, and every setup file is there until the page has ended')
      assert.equal(JSON.parse(result.stdout).applied, true)
      isGone(home)
    } finally { board.stop() }
  }))

  test('the installed helper remove of the last agent closes the board page first', () => removeHome('setup-remove-page-helper-', async ({ home }) => {
    const address = await serveBoard(home, makeEnv(home))
    try {
      const first = await helperRemove(home, 'codex', ['--apply'])
      assert.equal(first.status, 0, first.stderr + first.stdout)
      assert.equal(await answers(address), true, 'the page stays while Cursor uses the board')
      const last = await helperRemove(home, 'cursor', ['--apply'])
      assert.equal(last.status, 0, last.stderr + last.stdout)
      assert.equal(await answers(address), false, `no page is left on the address\n${last.stdout}`)
      assert.equal(existsSync(recordOf(home)), false, 'the page took its address record with it')
      isGone(home)
    } finally { await stopBoard(home, makeEnv(home)) }
  }))

  test('remove --apply removes nothing while the board page sends a reply and names stop and remove again', () => removeHome('setup-remove-page-busy-', async ({ home }) => {
    const board = await pageStandIn(home, { status: 409 })
    try {
      const read = keptTree(home)
      const before = read()
      const result = await applyRemove(home)
      assert.equal(result.status, 1, result.stderr + result.stdout)
      assert.match(result.stderr + result.stdout, PAGE_STAYS)
      assert.deepEqual(board.requests(), ['POST /api/close'])
      assert.deepEqual(read(), before, 'every file stays')
      assert.equal((await helperRemove(home, 'codex', ['--removing', 'codex,cursor', '--apply'])).status, 1, 'the installed helper refuses too')
      assert.deepEqual(read(), before, 'every file still stays')
    } finally { board.stop() }
  }))

  test('remove --apply removes nothing while the board page takes the request and says nothing', () => removeHome('setup-remove-page-silent-', async ({ home }) => {
    const board = await pageStandIn(home, { status: 0 })
    try {
      const read = keptTree(home)
      const before = read()
      const result = await applyRemove(home)
      assert.equal(result.status, 1, result.stderr + result.stdout)
      assert.match(result.stderr + result.stdout, PAGE_STAYS)
      assert.deepEqual(read(), before)
    } finally { board.stop() }
  }))

  test('remove --apply counts a record whose process has ended as no page', () => removeHome('setup-remove-page-dead-', async ({ home }) => {
    const pid = 9999999
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    await writeRecord(recordOf(home), JSON.stringify({ pid, port: 9, url: 'http://127.0.0.1:9/?t=gone', path: join(home, '.agent-board', 'progress.md'), built: '' }))
    const result = await applyRemove(home)
    assert.equal(result.status, 0, result.stderr + result.stdout)
    isGone(home)
  }))

  test('remove --apply never signals a program that took a dead page number and removes the files', () => removeHome('setup-remove-page-reused-', async ({ home }) => {
    const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { windowsHide: true, stdio: 'ignore' })
    try {
      // A port that was free a moment ago: nothing of the board answers there.
      const probe = await standIn(home, { file: join(home, 'probe.json') })
      const { port } = JSON.parse(readFileSync(join(home, 'probe.json'), 'utf8'))
      const ended = new Promise(done => probe.child.once('exit', done))
      probe.stop()
      await ended
      await writeRecord(recordOf(home), JSON.stringify({ pid: other.pid, port, url: `http://127.0.0.1:${port}/?t=gone`, path: join(home, '.agent-board', 'progress.md'), built: '' }))
      const result = await applyRemove(home)
      assert.equal(result.status, 0, result.stderr + result.stdout)
      assert.ok(other.exitCode === null && other.signalCode === null, 'the other program still runs')
      isGone(home)
    } finally { other.kill() }
  }))

  // As a Windows computer that takes two seconds to refuse a closed port: a slow no is still a no, not a page that stays.
  test('remove --apply removes the files when another program at the recorded port takes over two seconds to say no', () => removeHome('setup-remove-page-slow-', async ({ home }) => {
    const other = await standIn(home, { slowMs: 2300 })
    try {
      await writeRecord(recordOf(home), readFileSync(recordOf(home), 'utf8').replace('?t=stand-in', '?t=old-board'))
      const result = await applyRemove(home)
      assert.equal(result.status, 0, result.stderr + result.stdout)
      assert.deepEqual(other.requests(), ['GET /api/ping'], 'it was asked once which board it is, and not to close')
      assert.equal(other.child.exitCode, null, 'and still runs')
      isGone(home)
    } finally { other.stop() }
  }))

  test('remove --apply sends no request for a record that is zeros or a link', () => removeHome('setup-remove-page-zeros-', async ({ home, run }) => {
    await writeRecord(recordOf(home), '\0'.repeat(180))
    const result = await applyRemove(home)
    assert.equal(result.status, 0, result.stderr + result.stdout)
    isGone(home)
    // Making a link needs rights a Windows account may not have.
    if (process.platform === 'win32') return
    assert.equal((await run('--agent', 'codex,cursor', '--apply')).status, 0)
    rmSync(recordOf(home))
    const real = join(home, 'elsewhere.json')
    const board = await standIn(home, { file: real })
    try {
      symlinkSync(real, recordOf(home))
      const linked = await applyRemove(home)
      assert.equal(linked.status, 0, linked.stderr + linked.stdout)
      assert.deepEqual(board.requests(), [])
      isGone(home)
    } finally { board.stop() }
  }))

  test('remove --apply closes the page of the recorded progress file and leaves the other page alone', () => removeHome('setup-remove-page-other-', async ({ home }) => {
    const other = join(home, 'other', 'progress.md')
    mkdirSync(dirname(other), { recursive: true })
    writeFileSync(other, '## Other\n')
    const own = await pageStandIn(home)
    const elsewhere = await pageStandIn(home, { file: recordOf(home, other), path: other })
    try {
      const result = await applyRemove(home, [], { CLAUDE_PROGRESS_FILE: other })
      assert.equal(result.status, 0, result.stderr + result.stdout)
      assert.deepEqual(own.requests(), ['POST /api/close'])
      assert.deepEqual(elsewhere.requests(), [], 'the board CLAUDE_PROGRESS_FILE names gets no request')
      isGone(home)
    } finally { own.stop(); elsewhere.stop() }
  }))

  test('a refused remove names the recorded progress file in its stop command when CLAUDE_PROGRESS_FILE names another', () => removeHome('setup-remove-page-named-', async ({ home }) => {
    const board = await pageStandIn(home, { status: 409 })
    try {
      const result = await applyRemove(home, [], { CLAUDE_PROGRESS_FILE: join(home, 'other', 'progress.md') })
      assert.equal(result.status, 1, result.stderr + result.stdout)
      const said = (result.stderr + result.stdout).match(/`npx @wenyuchiou\/agent-board stop --progress-file (.+)`/)
      assert.ok(said, result.stderr + result.stdout)
      assert.equal(resolve(said[1].replace(/^["']|["']$/g, '')), join(home, '.agent-board', 'progress.md'))
    } finally { board.stop() }
  }))

  test('remove --apply removes nothing when the board page agrees to close and does not end', () => removeHome('setup-remove-page-lingers-', async ({ home }) => {
    const board = await pageStandIn(home, { exits: false })
    try {
      const read = keptTree(home)
      const before = read()
      const result = await applyRemove(home)
      assert.equal(result.status, 1, result.stderr + result.stdout)
      assert.match(result.stderr + result.stdout, PAGE_STAYS)
      assert.deepEqual(board.requests(), ['POST /api/close'])
      assert.deepEqual(read(), before, 'every file stays')
      assert.ok(existsSync(recordOf(home)), 'the address record stays, so stop still finds the page')
    } finally { board.stop() }
  }))

  test('remove --apply counts a page that ended but is not yet reaped as closed', { skip: process.platform !== 'linux' && 'reads Linux process states' }, () => removeHome('setup-remove-page-zombie-', async ({ home }) => {
    const board = await pageStandIn(home, { isUnreaped: true })
    try {
      const result = await applyRemove(home)
      assert.equal(result.status, 0, result.stderr + result.stdout)
      assert.deepEqual(board.requests(), ['POST /api/close'])
      isGone(home)
    } finally { board.stop() }
  }))

  test('the stop command of a refused remove finds the page of a board in a data folder of its own', async () => {
    const home = mkdtempSync(join(tmpdir(), 'setup-remove-page-folder-'))
    const data = join(home, 'my boards', 'data')
    const progress = join(data, 'progress.md')
    const env = makeEnv(home)
    let board = null
    try {
      const place = ['--home', home, '--lang', 'en', '--data-dir', data]
      const install = await runNode(installer, [...place, '--agent', 'codex', '--apply'], { cwd: home, env })
      assert.equal(install.status, 0, install.stderr + install.stdout)
      const record = recordOf(home, progress)
      board = await pageStandIn(home, { file: record, path: progress, status: 409, data })
      const address = readFileSync(record, 'utf8')
      const reaches = async (refused, command) => {
        assert.equal(refused.status, 1, refused.stderr + refused.stdout)
        const said = (refused.stderr + refused.stdout).match(command)
        assert.ok(said, refused.stderr + refused.stdout)
        // The words as a shell reads them, run through the package's own launcher.
        const words = [...said[1].matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(one => one[1] ?? one[2] ?? one[3])
        const asked = board.requests().length
        await runNode(launcher, words, { cwd: home, env })
        assert.ok(board.requests().length > asked, `the named command reaches this page: ${said[1]}`)
        // A stop that takes the record for an old one removes it.
        await writeRecord(record, address)
      }
      await reaches(await runNode(installer, [...place, '--remove', '--apply'], { cwd: home, env }), /`npx @wenyuchiou\/agent-board (stop --data-dir .+?)`/)
      await reaches(await answered(installer, [...place, '--remove'], { cwd: home, env: { ...env, ...TTY }, input: 'y\n' }), /Stop it with npx @wenyuchiou\/agent-board (stop --data-dir .+?), then run remove again\./)
    } finally {
      board?.stop()
      rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
    }
  })

  test('remove --apply of one agent leaves the page running while another agent keeps the script', () => removeHome('setup-remove-page-one-', async ({ home }) => {
    const board = await pageStandIn(home)
    try {
      const result = await applyRemove(home, ['--agent', 'codex'])
      assert.equal(result.status, 0, result.stderr + result.stdout)
      assert.deepEqual(board.requests(), [])
      assert.ok(existsSync(join(home, '.agent-board', 'agent-board.mjs')))
    } finally { board.stop() }
  }))

  test('remove --apply that an edited file blocks asks no page to close', () => removeHome('setup-remove-page-edited-', async ({ home }) => {
    const board = await pageStandIn(home)
    try {
      for (const file of hookFiles(home)) writeFileSync(file, readFileSync(file, 'utf8').replace('"timeout": 3', '"timeout": 4'))
      const read = keptTree(home)
      const before = read()
      const result = await applyRemove(home)
      assert.equal(result.status, 1, result.stderr + result.stdout)
      assert.deepEqual(board.requests(), [])
      assert.deepEqual(read(), before)
    } finally { board.stop() }
  }))

  test('a remove preview says the apply also closes the board page and closes nothing', () => removeHome('setup-remove-page-preview-', async ({ home, run }) => {
    const board = await pageStandIn(home)
    const CLOSES = /^If the board page is open, this removal closes it first\.$/gm
    try {
      const whole = await run('--remove')
      assert.equal(whole.status, 0, whole.stderr)
      assert.equal(whole.stdout.match(CLOSES)?.length, 1, whole.stdout)
      const one = await run('--remove', '--agent', 'codex')
      assert.equal(one.stdout.match(CLOSES), null, 'Cursor keeps the board, so this removal closes nothing')
      assert.equal((await helperRemove(home, 'codex')).stdout.match(CLOSES), null)
      assert.equal((await helperRemove(home, 'codex', ['--removing', 'codex,cursor'])).stdout.match(CLOSES)?.length, 1)
      assert.deepEqual(board.requests(), [])
    } finally { board.stop() }
  }))

  test('a refused remove of several agents finishes on the next remove after stop', () => removeHome('setup-remove-page-again-', async ({ home }) => {
    const board = await pageStandIn(home, { status: 409 })
    const ended = new Promise(done => board.child.once('exit', done))
    const refused = await applyRemove(home)
    board.stop()
    await ended
    assert.equal(refused.status, 1, refused.stderr + refused.stdout)
    assert.match(refused.stderr + refused.stdout, PAGE_STAYS)
    const second = await applyRemove(home)
    assert.equal(second.status, 0, second.stderr + second.stdout)
    assert.deepEqual(board.requests(), ['POST /api/close'], 'the second run finds no page to ask')
    isGone(home)
  }))

  // After a restart the recorded number and port can both belong to another program, and one that says yes to everything
  // must not hold the removal back until that program ends.
  test('remove --apply removes the files when another program at the recorded port says yes to every request', () => removeHome('setup-remove-page-yes-', async ({ home }) => {
    const other = await pageStandIn(home, { isOther: true })
    try {
      const result = await applyRemove(home)
      assert.equal(result.status, 0, result.stderr + result.stdout)
      assert.deepEqual(other.requests(), ['GET /api/ping'], 'it is not asked to close')
      assert.equal(other.child.exitCode, null, 'and still runs')
      isGone(home)
    } finally { other.stop() }
  }))

  // Two installations, each in a data folder of its own, can keep one progress file, and the page belongs to the one that serves it.
  test('remove --apply leaves the page of another installation of the same progress file running', () => removeHome('setup-remove-page-two-', async ({ home }) => {
    const theirs = join(home, 'second board')
    mkdirSync(theirs)
    const board = await pageStandIn(home, { data: theirs })
    try {
      const result = await applyRemove(home)
      assert.equal(result.status, 0, result.stderr + result.stdout)
      assert.deepEqual(board.requests(), [], 'their page is not asked to close')
      assert.equal(board.child.exitCode, null, 'and still runs')
      isGone(home)
    } finally { board.stop() }
  }))

  // A page of 0.25.1 or older does not say which data folder it runs from, so it can belong to either installation.
  test('remove --apply leaves a page that does not name its data folder running', () => removeHome('setup-remove-page-old-', async ({ home }) => {
    const board = await pageStandIn(home, { data: '' })
    try {
      const result = await applyRemove(home)
      assert.equal(result.status, 0, result.stderr + result.stdout)
      assert.deepEqual(board.requests(), [], 'it is not asked to close')
      assert.equal(board.child.exitCode, null, 'and still runs')
      isGone(home)
    } finally { board.stop() }
  }))

  test('remove --apply closes the page that names the data folder in another spelling', () => removeHome('setup-remove-page-spelling-', async ({ home }) => {
    const folder = join(home, '.agent-board')
    const board = await pageStandIn(home, { data: process.platform === 'win32' ? folder.toUpperCase() : `${home}/./.agent-board/` })
    try {
      const result = await applyRemove(home)
      assert.equal(result.status, 0, result.stderr + result.stdout)
      assert.deepEqual(board.requests(), ['POST /api/close'])
      isGone(home)
    } finally { board.stop() }
  }))

  // The plugin's connector can leave only the sidecar's files to setup, and their removal closes no page.
  const putSidecar = home => {
    const folder = join(home, '.gemini', 'config', 'sidecars', 'agent-board')
    mkdirSync(folder, { recursive: true })
    const files = ['sidecar.json', 'sidecar.mjs'].map(name => join(folder, name))
    for (const file of files) writeFileSync(file, `// ${file}\n`)
    const record = join(home, '.agent-board', 'install-antigravity-sidecar.json')
    writeFileSync(record, `${JSON.stringify({ files: Object.fromEntries(files.map(file => [file, createHash('sha256').update(readFileSync(file)).digest('hex')])), progress: join(home, '.agent-board', 'progress.md') }, null, 2)}\n`)
    return [...files, record]
  }

  test('a remove that the page refuses keeps the files of every agent it names', () => removeHome('setup-remove-page-order-', async ({ home }) => {
    const sidecar = putSidecar(home)
    const board = await pageStandIn(home, { status: 409 })
    const ended = new Promise(done => board.child.once('exit', done))
    try {
      const refused = await applyRemove(home, ['--agent', 'antigravity,codex,cursor'])
      assert.equal(refused.status, 1, refused.stderr + refused.stdout)
      assert.match(refused.stderr + refused.stdout, PAGE_STAYS)
      for (const file of [...sidecar, ...setupFiles(home)]) assert.ok(existsSync(file), `${file} stays`)
    } finally { board.stop() }
    await ended
    const result = await applyRemove(home, ['--agent', 'antigravity,codex,cursor', '--json'])
    assert.equal(result.status, 0, result.stderr + result.stdout)
    assert.deepEqual(JSON.parse(result.stdout).plans.map(plan => [plan.agent, plan.applied]), [['antigravity', true], ['codex', true], ['cursor', true]], 'the result keeps the order that was asked for')
    for (const file of sidecar) assert.ok(!existsSync(file), `${file} is removed`)
    isGone(home)
  }))

  // Cursor keeps the board script while Codex is previewed, and another remove takes Cursor before the first apply: the
  // stand-in helper runs that remove at the first apply, then every call as the real one.
  test('a remove of several agents still asks the page first when another remove took the last other agent meanwhile', () => removeHome('setup-remove-page-meanwhile-', async ({ home }) => {
    const sidecar = putSidecar(home)
    const real = fileURLToPath(new URL('../scripts/setup-codex.mjs', import.meta.url)), helper = join(home, 'helper.mjs'), done = join(home, 'cursor-removed')
    writeFileSync(helper, [
      "import { spawnSync } from 'node:child_process'",
      "import { existsSync, writeFileSync } from 'node:fs'",
      `const real = ${JSON.stringify(real)}, done = ${JSON.stringify(done)}, args = process.argv.slice(2)`,
      "const run = (list, stdio) => spawnSync(process.execPath, [real, ...list], { stdio, encoding: 'utf8', windowsHide: true })",
      "if (args.includes('--apply') && !existsSync(done)) {",
      "  const other = run(['--codex-remove', '--home', args[args.indexOf('--home') + 1], '--lang', 'en', '--json', '--agent', 'cursor', '--apply'], 'pipe')",
      "  writeFileSync(done, `${other.status}`)",
      "}",
      "process.exit(run(args, 'inherit').status ?? 1)",
    ].join('\n'))
    const board = await pageStandIn(home, { status: 409 })
    try {
      const refused = await applyRemove(home, ['--agent', 'antigravity,codex'], { AGENT_BOARD_TEST_PID: String(process.pid), AGENT_BOARD_SETUP_HELPER: helper })
      assert.equal(readFileSync(done, 'utf8'), '0', 'the other remove went through')
      assert.equal(refused.status, 1, refused.stderr + refused.stdout)
      assert.match(refused.stderr + refused.stdout, PAGE_STAYS)
      for (const file of [...sidecar, join(home, '.agent-board', 'agent-board.mjs'), join(home, '.codex', 'hooks.json')]) assert.ok(existsSync(file), `${file} stays`)
    } finally { board.stop() }
  }))

  test('zh-TW and zh-CN terminal remove keep the English line counts', () => removeHome('setup-remove-2146-lang-', async ({ home }) => {
    const env = { ...makeEnv(home), ...TTY }
    const counts = {}
    for (const [lang, question] of [['en', 'Remove now? [y/N]'], ['zh-TW', '現在移除嗎？[y/N]'], ['zh-CN', '现在移除吗？[y/N]']]) {
      const result = await answered(installer, ['--home', home, '--lang', lang, '--remove'], { cwd: home, env, input: 'n\n' })
      assert.equal(result.status, 0, result.stderr + result.stdout)
      counts[lang] = splitAt(result, question)[0].length
    }
    assert.deepEqual([counts['zh-TW'], counts['zh-CN']], [counts.en, counts.en], JSON.stringify(counts))
  }))

  test('the kept list after a remove names the copy of the board and the rest of a damaged one (#2771)', () => removeHome('setup-remove-2771-copy-', async ({ home, run }) => {
    const names = ['progress.md.last-good', 'progress.md.torn-0123456789abcdef', 'progress.md.torn-0123456789abcdef-2']
    for (const name of [...names, 'progress.md.torn-note']) writeFileSync(join(home, '.agent-board', name), 'synthetic\n')
    const apply = succeededRun(await run('--remove', '--apply'))
    for (const name of names) assert.ok(apply.includes(name), `${name}: ${apply}`)
    assert.ok(!apply.includes('progress.md.torn-note'), apply)
    assert.ok(names.every(name => existsSync(join(home, '.agent-board', name))), 'remove keeps the files it names')
  }))
})
