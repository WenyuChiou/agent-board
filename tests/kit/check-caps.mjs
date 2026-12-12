// Line and character caps of what the board prints (#2140, #2147): the printed board, --watch, the pane, its JSON,
// the doctor's report and the setup preview. Each runs in an isolated world of its own.
//   node tests/kit/check-caps.mjs --preset heavy|huge --print|--watch|--pane|--json|--doctor|--setup [--max-lines n] [--max-chars n]
// The update of a 0.25.1 home (#2146), through this tree's npm launcher in a stand-in terminal, answering y if it asks:
//   node tests/kit/check-caps.mjs --mode update-0251
// prints `PASS update lines<=6 chars<=400 first_ms<=300 open_ms<=4000` with the measured values, or FAIL.
// With a cap given, the line begins PASS or FAIL. A cap exceeded, or a command that did not exit 0, is a FAIL and exits 1.
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { makeWorld } from '../e2e/lib/world.mjs'
import { run, runProcess } from '../e2e/lib/surfaces.mjs'
import { heavyProgress } from './heavy-progress.mjs'
import { paneLines } from './pane-lines.ts'

const installer = fileURLToPath(new URL('../../scripts/setup-agent.mjs', import.meta.url))
const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
export { paneLines }

const bunCommand = () => {
  const candidates = [
    join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js'),
    join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js'),
  ]
  const npxCli = candidates.find(candidate => existsSync(candidate))
  if (npxCli) return { file: process.execPath, prefix: [npxCli, '--yes', 'bun@1.4.2'] }
  return { file: 'bun', prefix: [] }
}

const runPane = async world => {
  const dir = join(world.root, 'pane-probe')
  mkdirSync(dir, { recursive: true })
  const jsxPath = join(dir, 'jsx-runtime.mjs')
  const entryPath = join(dir, 'entry.mjs')
  const bundlePath = join(dir, 'bundle.mjs')
  const runnerPath = join(dir, 'run.mjs')
  const buildPath = join(dir, 'build.mjs')
  writeFileSync(jsxPath, [
    "export const Fragment = 'Fragment'",
    'export const jsx = (type, props, key) => {',
    '  const { children, ...rest } = props ?? {}',
    "  const list = children === undefined ? [] : (Array.isArray(children) ? children.flat(Infinity) : [children]).filter(v => v !== null && v !== undefined && typeof v !== 'boolean')",
    '  return { type, props: key === undefined ? rest : { ...rest, key }, children: list }',
    '}',
    'export const jsxs = jsx',
    'export const jsxDEV = jsx',
    '',
  ].join('\n'))
  const panePath = join(repoRoot, 'hooks', 'pane.tsx')
  const viewPath = join(repoRoot, 'hooks', 'view.ts')
  const parsePath = join(repoRoot, 'hooks', 'parse.ts')
  const palettePath = join(repoRoot, 'hooks', 'palette.ts')
  const i18nPath = join(repoRoot, 'hooks', 'i18n.ts')
  writeFileSync(entryPath, [
    `export { drawPane } from ${JSON.stringify(panePath)}`,
    `export { buildView } from ${JSON.stringify(viewPath)}`,
    `export { parseProgress } from ${JSON.stringify(parsePath)}`,
    `export { paletteFor } from ${JSON.stringify(palettePath)}`,
    `export { ZH_TW } from ${JSON.stringify(i18nPath)}`,
    '',
  ].join('\n'))
  writeFileSync(buildPath, [
    'const out = await Bun.build({',
    `  entrypoints: [${JSON.stringify(entryPath)}],`,
    "  target: 'node',",
    "  format: 'esm',",
    '  plugins: [{',
    "    name: 'jsx-stub',",
    '    setup(build) {',
    "      build.onResolve({ filter: /^react\\/jsx-(dev-)?runtime$/ }, () => ({ path: " + JSON.stringify(jsxPath) + ' }))',
    '    },',
    '  }],',
    '})',
    "if (!out.success) { console.error(out.logs.map(l => l.message).join('\\n')); process.exit(1) }",
    `await Bun.write(${JSON.stringify(bundlePath)}, await out.outputs[0].text())`,
    '',
  ].join('\n'))
  const { file, prefix } = bunCommand()
  const built = await runProcess(file, [...prefix, buildPath], { env: world.env, cwd: dir })
  if (built.status !== 0) return built
  writeFileSync(runnerPath, [
    "import { readFileSync } from 'node:fs'",
    `import { pathToFileURL } from 'node:url'`,
    `const mod = await import(${JSON.stringify(pathToFileURL(bundlePath).href)})`,
    `const text = readFileSync(${JSON.stringify(world.path)}, 'utf8')`,
    `const view = mod.buildView(mod.parseProgress(text), [], null, ${world.now}, 0, {}, mod.ZH_TW)`,
    "const ui = { Box: 'Box', Text: 'Text', Button: 'Button', Input: 'Input', Link: 'Link' }",
    "const nop = () => ({ ok: true, text: '' })",
    'const actions = { press: (_k, fn) => fn(), forget: nop, toggle: nop, toggleSection: nop, continueHere: nop, archive: nop, cleanUp: nop, takeOver: nop, handOver: nop, tick: nop, answer: nop, copyCommand: nop, copyAskedResume: nop, hide: nop, resolve: nop, unhide: nop, revise: nop, ask: nop, clearAnswer: nop, copyResume: nop, archiveRow: nop, archiveAsk: nop, confirmRow: nop, report: nop, toggleNotify: nop, openPage: nop, toggleLegend: nop }',
    "const model = { view, expanded: '', revising: '', opened: [], answer: null, path: '', width: 80, hasTaskTools: true, isNotifyOn: false, isLegendOpen: false, palette: mod.paletteFor('dark'), s: mod.ZH_TW }",
    'const tree = mod.drawPane(ui, model, actions)',
    'process.stdout.write(JSON.stringify(tree))',
    '',
  ].join('\n'))
  const rendered = await runProcess(process.execPath, [runnerPath], { env: world.env, cwd: dir })
  if (rendered.status !== 0) return rendered
  const lines = paneLines(JSON.parse(rendered.stdout))
  return { status: 0, stdout: lines.length ? `${lines.join('\n')}\n` : '', stderr: '' }
}

// Lines as a terminal shows them (a last newline starts no line) and characters as code points.
export const capsOf = text => {
  const lines = text.replace(/\r\n/g, '\n').replace(/\n$/, '')
  const each = lines ? lines.split('\n').map(line => [...line].length) : []
  return { lines: each.length, chars: [...lines].length, longestLine: Math.max(0, ...each) }
}

// The caps that are over, by name; empty when all hold.
export const overCaps = (text, caps) => {
  const measured = capsOf(text)
  return Object.entries(caps).filter(([name, cap]) => cap !== undefined && measured[name] > cap).map(([name, cap]) => `${name}=${measured[name]}>${cap}`)
}

// The line for one measured command and whether it passes. A command that did not exit 0 (one the system killed has no
// status) is a FAIL whatever it printed, with or without caps.
export const verdictOf = (preset, kind, { status, text }, caps) => {
  const { lines, chars, longestLine } = capsOf(text)
  const isPassing = status === 0 && overCaps(text, caps).length === 0
  const isCapped = Object.values(caps).some(cap => cap !== undefined)
  const word = isPassing ? (isCapped ? 'PASS ' : '') : 'FAIL '
  return { isPassing, line: `${word}kit ${preset} ${kind} status=${status} lines=${lines} chars=${chars} longest_line=${longestLine}` }
}

export const OUTPUTS = {
  print: world => run(world, ['--print']),
  watch: world => run(world, ['--keys', '']),
  pane: runPane,
  json: world => run(world, ['--json']),
  doctor: world => run(world, ['--codex-doctor']),
  setup: world => runProcess(process.execPath, [installer, '--home', world.home, '--data-dir', join(world.root, 'data'), '--progress-file', world.path], { env: world.env, cwd: world.root }),
}

export const outputOf = async (kind, preset) => {
  if (!OUTPUTS[kind]) throw new Error(`Unknown output: ${kind} (${Object.keys(OUTPUTS).join(', ')})`)
  const world = makeWorld()
  try {
    writeFileSync(world.path, heavyProgress(preset, { now: world.now }))
    const result = await OUTPUTS[kind](world)
    return { status: result.status, text: result.stdout, errors: result.stderr }
  } finally { await world.close() }
}

// Stops the board an update served (--serve --no-open leaves one running in the world's home) and then closes the world:
// on Windows an open handle in the home blocks its removal (#2246). A failed stop does not skip the close, and a failed
// close is returned, not thrown, so the caller can print its verdict first.
export const finishWorld = async ({ world, stop }) => {
  let stopError
  try { await stop() } catch (error) { stopError = error }
  try { await world.close() } catch (error) { return stopError ? new Error(`stop failed: ${stopError.message}; close failed: ${error.message}`) : error }
  return stopError
}

// Stops the board of the update's data folder, then closes the world. A stop that exits non-zero is a cleanup failure, not a
// pass (#2246). `run` is the process runner, a stand-in in the tests.
export const cleanupUpdate = ({ world, launcher, dataDir, run = runProcess }) => finishWorld({
  world,
  stop: async () => {
    if (!launcher) return
    const stopped = await run(process.execPath, [launcher, '--stop', '--data-dir', dataDir], { env: world.env, cwd: world.root })
    if (stopped.status !== 0) throw new Error(`--stop exited ${stopped.status}: ${`${stopped.stderr ?? ''}${stopped.stdout ?? ''}`.trim()}`)
  },
})

// The verdict line first, then any cleanup error after it. Returns the exit code.
export const reportUpdate = (result, { out, err }) => {
  const { isPassing, line } = updateVerdict(result)
  out(`${line}\n`)
  if (!isPassing) err(`${result.all}\n${result.errors}`)
  if (result.cleanupError) err(`Cleanup failed after the verdict: ${result.cleanupError.stack ?? result.cleanupError}\n`)
  return isPassing && !result.cleanupError ? 0 : 1
}

// The `--mode update-0251` run: one update, then its report. Returns the exit code.
export const runUpdateMode = async ({ update = updateOf, out, err }) => reportUpdate(await update(), { out, err })

// One update of a 0.25.1 home: what it shows before the answer (the question, or the lines up to the result when it asks
// nothing), ms from the start to its first line, and ms from the yes (or the result line) to the board's address. `home`,
// `launch` and `cleanup` are stand-ins in the tests; `launch` sets `at.launcher` once the launcher it starts exists, so the
// cleanup stops that launcher's board even when the run fails after that (#2246).
export const updateOf = async ({ home = homeOf0251, launch = launchUpdate, cleanup = cleanupUpdate } = {}) => {
  const { world, board } = await home()
  const at = {}
  let result
  try {
    result = await launch({ world, board, at })
    return result
  } finally {
    const cleanupError = await cleanup({ world, launcher: at.launcher, dataDir: dirname(board) })
    if (cleanupError && result) result.cleanupError = cleanupError
    // On a failed update there is no verdict to carry it: say it here.
    else if (cleanupError) process.stderr.write(`Cleanup failed: ${cleanupError.stack ?? cleanupError}\n`)
  }
}

const homeOf0251 = async () => (await import('./home-0251.mjs')).home0251()

// Starts this tree's launcher on the 0.25.1 home's board and answers its update question.
const launchUpdate = async ({ world, board, at }) => {
  // The launcher reads a terminal only through isTTY; setup through its own test seam, which the world's test pid opens.
  const terminal = join(world.root, 'terminal.cjs')
  writeFileSync(terminal, `if (/[\\\\/]bin[\\\\/]agent-board\\.mjs$/.test(process.argv[1] || '')) { process.stdin.isTTY = true; process.stdout.isTTY = true }\n`)
  const env = { ...world.env, NODE_OPTIONS: `--require ${JSON.stringify(terminal)}`, AGENT_BOARD_SETUP_TTY: '1' }
  // This tree as the next release: a package still numbered 0.25.1 would take the 0.25.1 board for its own build.
  const pkg = join(world.root, 'next-package')
  for (const part of ['bin', 'scripts', 'hooks']) cpSync(join(repoRoot, part), join(pkg, part), { recursive: true })
  const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
  if (manifest.version === '0.25.1') manifest.version = '0.25.2'
  writeFileSync(join(pkg, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  const launcher = at.launcher = join(pkg, 'bin', 'agent-board.mjs')
  return await new Promise((done, failed) => {
    const began = performance.now()
    const child = spawn(process.execPath, [launcher, '--data-dir', dirname(board), '--serve', '--no-open'], { env, cwd: world.root, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let out = '', errors = '', firstMs, answeredAt, openMs, shown
    const timer = setTimeout(() => child.kill(), 120_000)
    child.stdout.setEncoding('utf8').on('data', chunk => {
      firstMs ??= performance.now() - began
      out += chunk
      if (shown === undefined && out.includes('[y/N]')) {
        shown = out.slice(0, out.indexOf('[y/N]') + 5)
        answeredAt = performance.now()
        child.stdin.end('y\n')
      }
      if (shown === undefined && /\n(Agent Board .*\n)/.test(out)) {
        shown = out.slice(0, out.search(/\nAgent Board /) + 1) + /\n(Agent Board .*)\n/.exec(out)[1]
        answeredAt = performance.now()
        child.stdin.end()
      }
      if (answeredAt !== undefined && openMs === undefined && /http:\/\/127\.0\.0\.1:\d+/.test(out.slice(out.indexOf(shown) + shown.length))) openMs = performance.now() - answeredAt
    })
    child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk })
    child.once('error', failed)
    child.once('close', status => {
      clearTimeout(timer)
      done({ status, text: shown ?? out, firstMs, openMs, errors, all: out })
    })
  })
}

export const updateVerdict = ({ status, text, firstMs, openMs }) => {
  const { lines, chars } = capsOf(text)
  const isClean = !text.includes('eval(') && !/[A-Za-z0-9+/=_-]{40,}/.test(text)
  const isPassing = status === 0 && isClean && lines <= 6 && chars <= 400 && firstMs !== undefined && firstMs <= 300 && openMs !== undefined && openMs <= 4000
  const ms = value => value === undefined ? 'none' : Math.round(value)
  return { isPassing, line: `${isPassing ? 'PASS' : 'FAIL'} update lines<=6 chars<=400 first_ms<=300 open_ms<=4000 status=${status} lines=${lines} chars=${chars} clean=${isClean} first_ms=${ms(firstMs)} open_ms=${ms(openMs)}` }
}

const argument = name => {
  const at = process.argv.indexOf(name)
  return at < 0 ? undefined : process.argv[at + 1]
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && argument('--mode') === 'update-0251') {
  process.exitCode = await runUpdateMode({ out: text => process.stdout.write(text), err: text => process.stderr.write(text) })
} else if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const preset = argument('--preset') ?? 'huge'
  const kind = Object.keys(OUTPUTS).find(name => process.argv.includes(`--${name}`)) ?? 'print'
  const number = name => argument(name) === undefined ? undefined : Number(argument(name))
  const caps = { lines: number('--max-lines'), chars: number('--max-chars') }
  const output = await outputOf(kind, preset)
  const { isPassing, line } = verdictOf(preset, kind, output, caps)
  process.stdout.write(`${line}\n`)
  if (output.errors) process.stderr.write(output.errors)
  if (!isPassing) process.exitCode = 1
}
