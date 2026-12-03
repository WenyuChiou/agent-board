// Synthetic heavy progress.md files for the 0.26.0 life-cycle work (#2140). All text is made up from fixed word
// lists with a fixed seed, so two runs give the same bytes. Nothing here reads a real board, home or setting.
//   node tests/kit/heavy-progress.mjs --preset heavy|huge [--out <file>]
//   node tests/kit/heavy-progress.mjs --preset huge --check
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { heavyProgress } from './heavy-text.ts'

// The generator lives in heavy-text.ts, pure, so the plugin tests read the same text (#2142).
export { heavyProgress, KIT_NOW, PRESETS, random, SEED, SHAPES } from './heavy-text.ts'

const argument = name => {
  const at = process.argv.indexOf(name)
  return at < 0 ? undefined : process.argv[at + 1]
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const preset = argument('--preset') ?? 'heavy'
  if (process.argv.includes('--check')) {
    // Not awaited here: check.mjs imports this module, which has to finish loading first.
    import('./check.mjs').then(async ({ checkKit }) => process.stdout.write(`${await checkKit(preset)}\n`))
      .catch(error => {
        process.stderr.write(`FAIL kit ${preset}: ${error.message}\n`)
        process.exitCode = 1
      })
  } else {
    const text = heavyProgress(preset)
    const out = argument('--out')
    if (out) writeFileSync(out, text)
    else process.stdout.write(text)
  }
}
