// Line and character caps of what the board prints (#2140, #2147): the printed board, --watch, the pane, its JSON,
// the doctor's report and the setup preview. Each runs in an isolated world of its own.
//   node tests/kit/check-caps.mjs --preset heavy|huge --print|--watch|--pane|--json|--doctor|--setup [--max-lines n] [--max-chars n]
// With a cap given, the line begins PASS or FAIL. A cap exceeded, or a command that did not exit 0, is a FAIL and exits 1.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { makeWorld } from '../e2e/lib/world.mjs'
import { run, runProcess } from '../e2e/lib/surfaces.mjs'
import { heavyProgress } from './heavy-progress.mjs'
import { paneLines } from './pane-lines.mjs'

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

const argument = name => {
  const at = process.argv.indexOf(name)
  return at < 0 ? undefined : process.argv[at + 1]
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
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
