// Synthetic heavy progress.md files for the 0.26.0 life-cycle work (#2140). All text is made up from fixed word
// lists with a fixed seed, so two runs give the same bytes. Nothing here reads a real board, home or setting.
//   node tests/kit/heavy-progress.mjs --preset heavy|huge [--out <file>]
//   node tests/kit/heavy-progress.mjs --preset huge --check
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// The time the blocks' `updated=` values count back from, unless a caller passes its own.
export const KIT_NOW = Date.parse('2026-12-02T12:00:00Z')
export const SEED = 2140

export const PRESETS = {
  heavy: { bytes: 104 * 1024, projects: 120, tasks: 400, blocks: { claude: 44, codex: 42, antigravity: 20 }, notesBytes: 0 },
  huge: { bytes: 1_500_000, projects: 120, tasks: 371, blocks: { codex: 296 }, notesBytes: 191 * 1024 },
}

const EN = ['draft', 'review', 'check', 'the', 'plan', 'sample', 'report', 'build', 'notes', 'for', 'small', 'tool', 'page', 'list', 'update', 'case', 'data', 'result', 'next', 'before', 'release', 'queue', 'window', 'search', 'field']
const ZH = ['整理', '檢查', '測試', '報告', '頁面', '資料', '結果', '清單', '更新', '草稿', '審查', '步驟', '工具', '視窗', '搜尋', '欄位', '發布', '計畫', '範例', '筆記']

// mulberry32: a small fixed generator, so no run depends on Math.random.
export const random = seed => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const size = text => Buffer.byteLength(text, 'utf8')

// A sentence of about `bytes` bytes. Every third item is Traditional Chinese.
const sentence = (next, bytes, isChinese) => {
  const words = isChinese ? ZH : EN
  let out = ''
  while (size(out) < bytes) out += `${out && !isChinese ? ' ' : ''}${words[Math.floor(next() * words.length)]}`
  return out
}

const hex = (next, length) => Array.from({ length }, () => '0123456789abcdef'[Math.floor(next() * 16)]).join('')
const stamp = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')

const steps = (next, count, bytes, isChinese, { done, asks = 0 }) => Array.from({ length: count }, (_, n) => {
  const mark = n >= count - asks ? '?' : n < done ? 'x' : ' '
  return `- [${mark}] ${sentence(next, bytes, isChinese)}${mark === '?' ? (isChinese ? '，可以嗎？' : ', OK?') : ''}`
}).join('\n')

// `shape` holds what the preset does not fix: how many steps a block or a hand-kept task has and how long its
// lines are. The size of the whole file is then met by the note under each hand-kept task.
export const SHAPES = {
  heavy: { blockSteps: 3, blockLine: 24, handSteps: 1, handLine: 17 },
  huge: { blockSteps: 4, blockLine: 30, handSteps: 2, handLine: 40 },
}

export const heavyProgress = (preset, { now = KIT_NOW, seed = SEED, shape = SHAPES[preset] } = {}) => {
  const spec = PRESETS[preset]
  if (!spec) throw new Error(`Unknown preset: ${preset} (heavy or huge)`)
  const next = random(seed)
  const agents = Object.entries(spec.blocks).flatMap(([agent, count]) => Array(count).fill(agent))
  const handCount = spec.tasks - agents.length - (spec.notesBytes ? 1 : 0)
  const tasks = []
  agents.forEach((agent, n) => {
    const isChinese = n % 3 === 2
    const session = hex(next, 8)
    // huge: every Codex row has stopped. heavy: a mix, with some questions.
    const state = preset === 'huge' ? 'ended' : ['working', 'waiting', 'done', 'ended'][n % 4]
    const asks = state === 'waiting' ? 1 : 0
    const done = state === 'done' ? shape.blockSteps : Math.floor(shape.blockSteps / 2)
    tasks.push(`<!-- auto session=${session} agent=${agent} state=${state} updated=${stamp(now - (n + 1) * 60_000)} -->
### ${sentence(next, 30, isChinese)} ${n + 1}
> Context: ${sentence(next, shape.blockLine, isChinese)}
${steps(next, shape.blockSteps, shape.blockLine, isChinese, { done, asks })}
<!-- /auto session=${session} -->
`)
  })
  if (spec.notesBytes) {
    const lines = []
    let bytes = 0
    for (let n = 0; bytes < spec.notesBytes; n++) {
      const line = `> ${sentence(next, 110, n % 3 === 2)}`
      lines.push(line)
      bytes += size(line) + 1
    }
    tasks.push(`### Long notes
${lines.join('\n')}
${steps(next, 3, 60, false, { done: 0, asks: 3 })}
`)
  }
  // Hand-kept tasks: each trailer names a session that no block in the file has.
  const known = new Set(tasks.join('').match(/session=[0-9a-f]{8}/g) ?? [])
  const hand = Array.from({ length: handCount }, (_, n) => {
    const isChinese = n % 3 === 1
    let session = hex(next, 8)
    while (known.has(`session=${session}`)) session = hex(next, 8)
    return {
      head: `### ${sentence(next, 30, isChinese)} ${agents.length + n + 1} <!-- session=${session} -->`,
      body: steps(next, shape.handSteps, shape.handLine, isChinese, { done: Math.floor(shape.handSteps / 2) }),
      isChinese,
    }
  })
  const projects = Array.from({ length: spec.projects }, (_, n) => `## ${n % 3 === 2 ? `範例專案 ${n + 1}` : `demo-project-${n + 1}`}\n`)
  const handText = (one, note) => `${one.head}\n${note ? `> ${note}\n` : ''}${one.body}\n`
  // Tasks go round the projects in turn; a hand-kept task never sits between a block's markers.
  const assemble = notes => {
    const all = [...tasks, ...hand.map((one, n) => handText(one, notes[n]))]
    return projects.map((head, p) => head + all.filter((_, n) => n % projects.length === p).join('')).join('')
  }
  const spare = spec.bytes - size(assemble([]))
  const each = Math.floor(spare / Math.max(1, handCount))
  const notes = each > 8 ? hand.map(one => sentence(next, each - 4, one.isChinese)) : []
  return assemble(notes)
}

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
