// How long `--serve` takes (#2140): to its first terminal line, to starting a browser, and to the first drawn page,
// cold (no board running) and warm (one running). The browser is the stand-in of open-count.mjs, which uses up the link
// it is given; the draw time is the launch time plus what a headless Chromium takes from opening the board's own
// address to the first drawn page.
// With --terminal, the command's stdout is a terminal, as when a person runs it (G2 in #2190): its first line is then
// the Opening line #2141 prints before the board is started or reached; piped, it is the address the board gives.
// With --companions [files] (#417), the home also holds the question ledger and the small files beside it of a used one, 14,000
// by default (tests/kit/heavy-companions.mjs). The board, progress.md, is the same text in both homes (it holds the blocks
// that ask the ledger's open questions). Only the plain `--json` read compares the files alone: that read writes nothing, so
// "without" is that board with no ledger and none of the files beside it, and the first read is cold and the second warm.
// The `--serve` page case is not that comparison: the board it starts writes, so the "without" home starts empty and the
// board sets it up (its own ledger, its copies) while it opens, and its warm run reuses that home.
//   node tests/kit/open-time.mjs --preset heavy|huge [--runs 5] [--terminal] [--companions [files]]
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { makeWorld } from '../e2e/lib/world.mjs'
import { serve } from '../e2e/lib/surfaces.mjs'
import { heavyProgress } from './heavy-progress.mjs'
import { companionMinimum, HOME, heavyCompanions, writeCompanions } from './heavy-companions.mjs'
import { standIn } from './open-count.mjs'
import { browserPath, readInBrowser } from './page-measure.mjs'

const since = began => Number(process.hrtime.bigint() - began) / 1e6

// One `--serve` run: ms to the first line it prints and to the browser start it asks for.
const timedRun = (world, opened, isTerminal = false) => new Promise((done, failed) => {
  const before = opened.read().lines.length
  // The same stand-in as tests/serve-opener-front.test.mjs: stdout reads as a terminal in the command, not in the
  // board process it starts (--serve-child).
  const preload = join(world.root, 'kit-tty.mjs')
  if (isTerminal) writeFileSync(preload, `if (!process.argv.includes('--serve-child')) Object.defineProperty(process.stdout, 'isTTY', { value: true })\n`)
  const began = process.hrtime.bigint()
  const child = spawn(process.execPath, [...(isTerminal ? ['--import', pathToFileURL(preload).href] : []), world.script, '--serve'], { env: world.env, cwd: world.root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let firstLineMs, errors = ''
  child.stdout.on('data', () => { firstLineMs ??= since(began) })
  child.stderr.on('data', chunk => { errors += chunk })
  const timer = setTimeout(() => child.kill(), 60_000)
  child.once('error', failed)
  child.once('close', code => {
    clearTimeout(timer)
    const launch = opened.read().lines.slice(before).find(one => one.kind === 'launch')
    if (code !== 0 || firstLineMs === undefined) return failed(new Error(`--serve exited ${code}: ${errors}`))
    // A run that finds its page open starts no browser: it has no launch or draw time.
    done({ firstLineMs: Math.round(firstLineMs), launches: launch ? 1 : 0, ...(launch ? { launchMs: Math.round(Number(BigInt(launch.at) - began) / 1e6) } : {}) })
  })
})

// A world holding the preset's board; with `made` (heavy-companions.mjs), that home's board, and its ledger and companion
// files unless `hasFiles` is false.
const homeOf = async (preset, { made, hasFiles = true } = {}) => {
  const world = makeWorld()
  try {
    if (made) await writeCompanions(world, preset, { made, boardOnly: !hasFiles })
    else writeFileSync(world.path, heavyProgress(preset, { now: world.now }))
    return world
  } catch (error) {
    await world.close()
    throw error
  }
}

// ms for one `--json` read of the board, in a world of its own: the first read, then a second. The limit is far over the
// 20 s of the e2e driver, since a read of a used home has taken 29 s.
const jsonRead = world => new Promise((done, failed) => {
  const began = process.hrtime.bigint()
  const child = spawn(process.execPath, [world.script, '--json'], { env: world.env, cwd: world.root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let out = '', errors = ''
  child.stdout.on('data', chunk => { out += chunk })
  child.stderr.on('data', chunk => { errors += chunk })
  const timer = setTimeout(() => child.kill(), 300_000)
  child.once('error', failed)
  child.once('close', code => {
    clearTimeout(timer)
    if (code !== 0) return failed(new Error(`--json exited ${code}: ${errors}`))
    done({ ms: Math.round(since(began)), questions: JSON.parse(out).counts.questions })
  })
})
export const jsonTimes = async (preset, options = {}) => {
  const world = await homeOf(preset, options)
  try {
    const cold = await jsonRead(world)
    const warm = await jsonRead(world)
    return { cold: cold.ms, warm: warm.ms, questions: warm.questions }
  } finally { await world.close() }
}

export const openTimes = async (preset, { isDrawn = Boolean(browserPath()), isTerminal = false, made, hasFiles = true } = {}) => {
  const world = await homeOf(preset, { made, hasFiles })
  try {
    const opened = standIn(world)
    const draw = async (times, url) => {
      if (!isDrawn || !times.launches) return times
      const page = await readInBrowser(url, { pollMs: 50 })
      return { ...times, drawMs: times.launchMs + page.firstDrawnMs }
    }
    const first = await timedRun(world, opened, isTerminal)
    // Joins the board the first run started, so that it is stopped with the world and its address is known.
    const server = await serve.start(world)
    try {
      const cold = await draw(first, server.url)
      return { cold, warm: await draw(await timedRun(world, opened, isTerminal), server.url) }
    } finally { await server.stop() }
  } finally { await world.close() }
}

const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
// firstLineMs reads as first_line_ms in the printed line.
const snake = key => key.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`)
const argument = name => {
  const at = process.argv.indexOf(name)
  return at < 0 ? undefined : process.argv[at + 1]
}

// The number of companion files from the arguments: 0 without --companions, 14,000 for the flag alone, else the number given,
// which must be a whole number of at least what the preset's board needs. Anything else is refused, never taken for 14,000.
export const companionsOf = (args, preset) => {
  const at = args.indexOf('--companions')
  if (at < 0) return 0
  const given = args[at + 1]
  if (given === undefined || given.startsWith('--')) return HOME.files
  if (!/^[1-9]\d*$/.test(given) || Number(given) < companionMinimum(preset)) throw new Error(`--companions is a whole number of at least ${companionMinimum(preset)} files for the ${preset} preset, or no number for ${HOME.files} (got "${given}")`)
  return Number(given)
}

const printed = (title, rows) => `${title}: ${['cold', 'warm'].flatMap(kind => Object.keys(rows[0][kind]).map(key => `${kind}_${snake(key)}=${median(rows.map(one => one[kind][key]))}`)).join(' ')}\n`

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const preset = argument('--preset') ?? 'huge'
  const runs = Number(argument('--runs') ?? 5)
  const isTerminal = process.argv.includes('--terminal')
  const companions = companionsOf(process.argv, preset)
  const label = `kit ${preset}${isTerminal ? ' terminal' : ''}`
  if (!companions) {
    const all = []
    for (let n = 0; n < runs; n++) all.push(await openTimes(preset, { isTerminal }))
    process.stdout.write(printed(`${label} median of ${runs}`, all))
  } else {
    // One made-up home for the whole run: the same progress.md text in every world.
    const made = heavyCompanions(preset, { files: companions, now: Date.now() })
    const withFiles = [], withoutFiles = [], reads = { without: [], with: [] }
    for (let n = 0; n < runs; n++) {
      withFiles.push(await openTimes(preset, { isTerminal, made }))
      withoutFiles.push(await openTimes(preset, { isTerminal, made, hasFiles: false }))
    }
    process.stdout.write(printed(`${label} with ${companions} companion files, median of ${runs}`, withFiles))
    process.stdout.write(printed(`${label} same progress.md, an initially empty home that the board sets up while it opens (not a comparison of the files alone), median of ${runs}`, withoutFiles))
    for (let n = 0; n < runs; n++) {
      reads.without.push(await jsonTimes(preset, { made, hasFiles: false }))
      reads.with.push(await jsonTimes(preset, { made }))
    }
    const shown = ['without', 'with'].flatMap(kind => ['cold', 'warm'].map(time => `${kind}_${time}_ms=${median(reads[kind].map(one => one[time]))}`))
    process.stdout.write(`${label} --json, same progress.md, with and without the ${companions} companion files, median of ${runs}: ${shown.join(' ')}\n`)
  }
}
