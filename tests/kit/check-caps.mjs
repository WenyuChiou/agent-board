// Line and character caps of what the board prints (#2140): the printed board, its JSON, the doctor's report and the
// question a setup preview asks. Each runs in an isolated world of its own.
//   node tests/kit/check-caps.mjs --preset heavy|huge --print|--json|--doctor|--setup [--max-lines n] [--max-chars n]
// With a cap given, the line begins PASS or FAIL. A cap exceeded, or a command that did not exit 0, is a FAIL and exits 1.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeWorld } from '../e2e/lib/world.mjs'
import { run, runProcess } from '../e2e/lib/surfaces.mjs'
import { heavyProgress } from './heavy-progress.mjs'

const installer = fileURLToPath(new URL('../../scripts/setup-agent.mjs', import.meta.url))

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
