// The companion files of a heavy board (#417): the question ledger and the small files beside it that a used home
// piles up, so the time to open such a home can be measured before and after the storage change. All text is made up
// from fixed word lists with a fixed seed, so two runs give the same bytes. Nothing here reads a real board, home or
// setting. The ledger, the copies, the proofs and the receipts are written by the repository's own functions
// (hooks/questions.ts, hooks/live-page.ts), never by hand, so their names, hashes and contents are the real ones.
//   node tests/kit/heavy-companions.mjs [--preset heavy|huge] [--files 14000]
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { KIT_NOW, random } from './heavy-text.ts'
import { heavyProgress } from './heavy-progress.mjs'

// hooks/*.ts import each other without an extension; the same resolver as the tests that load them.
const resolver = registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
    return next(`${specifier}.ts`, context)
  }
} })
const [{ parseProgress }, questions, livePage, { sha256 }] = await Promise.all([
  import('../../hooks/parse.ts'), import('../../hooks/questions.ts'), import('../../hooks/live-page.ts'), import('../../hooks/sha256.ts'),
]).finally(() => resolver.deregister())
const { captureHashOf, capturePath, captureJson, emptyQuestions, isQuestionProof, observeQuestions, parseCapture, parseQuestions, questionProofJson, questionProofOf, questionProofPath, questionsJson, questionsPath, resolveQuestion, withCaptures } = questions
const { pageDoneHash, pageDonePath, readPageDone } = livePage

export const COMPANION_SEED = 417
export const DAY = 86_400_000
// The counts of one measured home (counts only, no text): 4,795 ledger records, 247 of them asked now, 850 answered and
// 2,381 unanswered and gone (1,259 of them archived by the person, 1,122 not) older than 30 days, the rest closed and
// younger, in about 14,000 files. Only the records were counted; the split of the files is this kit's own.
export const HOME = { files: 14_000, records: 4795, asked: 247, answeredOld: 850, archivedOld: 1259, goneOld: 1122 }
// The share of the files that are page receipts and consumed proofs; the retired proofs are one per answered record, and
// the copies are the rest.
const RECEIPTS = 0.15
const CONSUMED = 0.005

// What a home of `files` files holds, kind by kind. The counts scale with `files`; the total is met exactly.
export const companionPlan = (files = HOME.files) => {
  if (!Number.isSafeInteger(files) || files < 120) throw new Error(`The kit's companion files are at least 120 (got ${files})`)
  const scale = files / HOME.files
  const count = base => Math.round(base * scale)
  const records = count(HOME.records)
  const asked = count(HOME.asked)
  const answeredOld = count(HOME.answeredOld)
  const archivedOld = count(HOME.archivedOld)
  const goneOld = count(HOME.goneOld)
  const young = records - asked - answeredOld - archivedOld - goneOld
  // Closed and younger than 30 days: a third each answered, archived and gone.
  const youngResolved = Math.floor(young / 3)
  const youngArchived = Math.floor(young / 3)
  const youngGone = young - youngResolved - youngArchived
  const retired = answeredOld + youngResolved
  const consumed = Math.max(1, Math.round(files * CONSUMED))
  const receipts = Math.round(files * RECEIPTS)
  const copies = files - retired - consumed - receipts
  // Every record has a copy of its open state, an answered one a copy of its answer, an archived one a copy of its archive.
  const needed = records + retired + archivedOld + youngArchived
  if (young < 0 || copies < needed) throw new Error(`${files} files cannot hold the ${records} records of their mix`)
  return { files, records, asked, answeredOld, archivedOld, goneOld, young, youngResolved, youngArchived, youngGone, retired, consumed, receipts, copies, extraCopies: copies - needed }
}

const WORDS = ['draft', 'review', 'check', 'plan', 'sample', 'report', 'build', 'notes', 'small', 'tool', 'page', 'list', 'update', 'case', 'data', 'result', 'next', 'release', 'queue', 'window', 'search', 'field', 'merge', 'export', 'import']
const sentence = (next, bytes) => {
  let out = ''
  while (out.length < bytes) out += `${out ? ' ' : ''}${WORDS[Math.floor(next() * WORDS.length)]}`
  return out
}
const hex = (next, length) => Array.from({ length }, () => '0123456789abcdef'[Math.floor(next() * 16)]).join('')
const stamp = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
// A record of a real home is about 2 KB: the block's context is most of it.
const CONTEXT_BYTES = 1050

const askingBlock = (next, at, number) => {
  const session = hex(next, 8)
  return `<!-- auto session=${session} agent=codex state=waiting updated=${stamp(at)} -->
### Companion plan ${number}
> Context: ${sentence(next, CONTEXT_BYTES)}
- [x] ${sentence(next, 40)}
- [?] Publish ${sentence(next, 60)} ${number} to the shared folder, OK?
<!-- /auto session=${session} -->
`
}
const boardOf = (project, blocks) => `## ${project}\n${blocks.join('')}`
const observed = (ledger, board, now, incarnation) => observeQuestions(ledger, parseProgress(board), null, [], now, true, incarnation).ledger
const asking = ledger => ledger.records.filter(record => record.isWaiting && record.isPresent).length

// The companion files of one heavy board, as text: `board` is the preset's progress.md with the asking blocks the ledger's
// open questions come from, `ledger` the question ledger, `files` each companion file by its name beside the ledger
// (the names the real code gives them), `counts` how many of each kind there are. `path` only gives the names their stem.
export const heavyCompanions = (preset, { files = HOME.files, now = KIT_NOW, seed = COMPANION_SEED, path = 'progress.md', board: given } = {}) => {
  const plan = companionPlan(files)
  const next = random(seed)
  const incarnation = hex(next, 16)
  const base = given ?? heavyProgress(preset, { now })
  // The open questions: the preset's own, and blocks that ask one each until `plan.asked` are asked.
  const own = asking(observed(emptyQuestions(), base, now, incarnation))
  if (own > plan.asked) throw new Error(`The board already asks ${own} questions, more than the ${plan.asked} of ${files} files: pass a smaller board`)
  const askBlocks = Array.from({ length: Math.max(0, plan.asked - own) }, (_, n) => askingBlock(next, now - (n + 1) * 60_000, n + 1))
  const board = askBlocks.length === 0 ? base : `${base}${base.endsWith('\n') ? '' : '\n'}${boardOf('companion-asks', askBlocks)}`

  // The closed records, oldest first: each kind with its age in days. Older than 30 days, or younger.
  const kinds = [
    ...Array(plan.answeredOld).fill({ end: 'answered', old: true }),
    ...Array(plan.archivedOld).fill({ end: 'archived', old: true }),
    ...Array(plan.goneOld).fill({ end: 'gone', old: true }),
    ...Array(plan.youngResolved).fill({ end: 'answered', old: false }),
    ...Array(plan.youngArchived).fill({ end: 'archived', old: false }),
    ...Array(plan.youngGone).fill({ end: 'gone', old: false }),
  ]
  const history = kinds.map((kind, number) => ({ ...kind, number, days: kind.old ? 31 + Math.floor(next() * 120) : 1 + Math.floor(next() * 28) }))
  // One look at the board for each three days: a block is asked at its look and gone at the next, as a real block is.
  const slots = new Map()
  for (const one of history) {
    const slot = Math.floor(one.days / 3) * 3 + 2
    slots.set(slot, [...(slots.get(slot) ?? []), one])
  }
  let ledger = emptyQuestions()
  const opened = new Map()
  const answeredAt = new Map()
  for (const slot of [...slots.keys()].sort((a, b) => b - a)) {
    const at = now - slot * DAY
    const group = slots.get(slot)
    const blocks = group.map(one => askingBlock(next, at - 60_000, one.number + 1))
    const before = new Set(ledger.records.map(record => record.id))
    ledger = observed(ledger, boardOf('companion-history', blocks), at, incarnation)
    const fresh = ledger.records.filter(record => !before.has(record.id))
    if (fresh.length !== group.length) throw new Error(`The look at day ${slot} found ${fresh.length} new questions, not ${group.length}`)
    // Each block's record is told apart by its block's title.
    const byTitle = new Map(fresh.map(record => [record.source.task, record]))
    for (const one of group) {
      const record = byTitle.get(`Companion plan ${one.number + 1}`)
      if (record === undefined) throw new Error(`No question was recorded for block ${one.number + 1}`)
      opened.set(record.id, { ...one, record: structuredClone(record), at })
      if (one.end === 'answered') {
        ledger = resolveQuestion(ledger, record.id, at + 3_600_000)
        answeredAt.set(record.id, at + 3_600_000)
      }
    }
  }
  // The look of today: the open questions appear, every closed one is gone.
  ledger = observed(ledger, board, now, incarnation)
  if (asking(ledger) !== plan.asked) throw new Error(`${asking(ledger)} questions are asked, not ${plan.asked}`)

  const out = new Map()
  const put = (name, text) => {
    if (out.has(name) && out.get(name) !== text) throw new Error(`Two different files are named ${name}`)
    out.set(name, text)
  }
  const kept = { captures: 0, retired: 0, consumed: 0, receipts: 0 }
  const copy = (record, disposition) => {
    const text = captureJson(record, disposition)
    const name = capturePath(path, sha256(text))
    if (!out.has(name)) kept.captures++
    put(name, text)
  }
  const captured = new Set()
  const archives = []
  for (const record of ledger.records) {
    const one = opened.get(record.id)
    // Every record once had its open state copied.
    copy(one === undefined ? record : one.record, 'unresolved')
    captured.add(record.id)
    if (one === undefined) continue
    if (one.end === 'answered') {
      copy(ledger.records.find(other => other.id === record.id), 'resolved')
      const text = questionProofJson('retired', sha256(record.id))
      put(questionProofPath(path, 'retired', sha256(record.id)), text)
      kept.retired++
    } else if (one.end === 'archived') {
      archives.push(record)
    }
  }
  // An archived question stays in the ledger as a kept one, with its archive copy beside it.
  const archivedCopies = archives.map(record => ({ version: 1, disposition: 'archived', record }))
  ledger = withCaptures(ledger, archivedCopies)
  for (const { record } of archivedCopies) copy(ledger.records.find(other => other.id === record.id), 'archived')
  // More copies of questions already copied, each with one more revision of its producer, as a question asked again
  // at another line is: the copies the folder holds beyond one for each state.
  const pool = ledger.records.filter(record => opened.has(record.id))
  for (let n = 0; kept.captures < plan.copies; n++) {
    const record = pool[Math.floor(next() * pool.length)]
    copy({ ...opened.get(record.id).record, producerRevisions: [sha256(`revision ${n} of ${record.id}`)] }, 'unresolved')
  }
  if (kept.captures !== plan.copies) throw new Error(`${kept.captures} copies, not ${plan.copies}`)
  for (let n = 0; n < plan.consumed; n++) {
    const hash = sha256(`hidden ${n} ${incarnation}`)
    put(questionProofPath(path, 'consumed', hash), questionProofJson('consumed', hash))
    kept.consumed++
  }
  // Page receipts: one for each inbox file taken, most of them older than the three days they count for.
  for (let n = 0; n < plan.receipts; n++) {
    const agent = ['codex', 'claude', 'antigravity'][n % 3]
    const name = `${agent}-turn-${hex(next, 12)}.json`
    const age = next() < 0.1 ? Math.floor(next() * 3 * DAY) : 3 * DAY + Math.floor(next() * 27 * DAY)
    const text = JSON.stringify({ version: 1, name, stamp: `${hex(next, 8)}:${now - age}` })
    put(pageDonePath(path, sha256(text)).replace(/^.*[\\/]/, ''), text)
    kept.receipts++
  }
  if (out.size !== plan.files) throw new Error(`${out.size} files, not ${plan.files}`)
  return { board, ledger: questionsJson(ledger), ledgerName: questionsPath(path), files: out, counts: { ...kept, records: ledger.records.length, asked: asking(ledger), plan }, plan }
}

// A board with no question of its own, for a small home whose open questions are all the ones the kit asks.
export const PLAIN_BOARD = '## demo\n### Plain task\n- [ ] one step\n'

// Reads every file back with the repository's own readers, the ones the board and the pane use, and counts what each
// accepts. A file a reader refuses is named in `refused`, which stays empty for a home the kit made.
export const readCompanions = ({ ledger, files }, { path = 'progress.md' } = {}) => {
  const refused = []
  const parsed = parseQuestions(ledger)
  if (parsed === null) refused.push(questionsPath(path))
  const tally = { records: parsed?.records.length ?? 0, captures: 0, retired: 0, consumed: 0, receipts: 0 }
  for (const [name, text] of files) {
    const hash = captureHashOf(path, name)
    const proof = questionProofOf(path, name)
    const receipt = pageDoneHash(name)
    if (hash !== null) {
      if (parseCapture(text, hash) === null) refused.push(name)
      else tally.captures++
    } else if (proof !== null) {
      if (!isQuestionProof(text, proof.kind, proof.hash)) refused.push(name)
      else tally[proof.kind]++
    } else if (receipt !== null) {
      if (readPageDone(text, receipt) === null) refused.push(name)
      else tally.receipts++
    } else refused.push(name)
  }
  return { ...tally, refused, ledger: parsed }
}

// Writes the companion files into a kit world (the board's own folder) and returns the home's counts. The board file
// is replaced by `board`, which holds the blocks the open questions are asked by.
export const writeCompanions = async (world, preset, options = {}) => {
  const { writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const made = options.made ?? heavyCompanions(preset, { now: world.now, ...options })
  const names = [...made.files.keys()]
  // Every name is a plain file name: nothing leaves the world's folder.
  if (names.some(name => /[\\/]/.test(name) || !name.startsWith('progress-'))) throw new Error('A companion file has an unexpected name')
  writeFileSync(world.path, made.board)
  writeFileSync(join(world.claudeDir, made.ledgerName), made.ledger)
  for (const [name, text] of made.files) writeFileSync(join(world.claudeDir, name), text)
  return made.counts
}

const argument = name => {
  const at = process.argv.indexOf(name)
  return at < 0 ? undefined : process.argv[at + 1]
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const made = heavyCompanions(argument('--preset') ?? 'heavy', { files: Number(argument('--files') ?? HOME.files) })
  const { plan, ...counts } = made.counts
  process.stdout.write(`kit companions ${JSON.stringify(counts)} files=${made.files.size} ledger=${(made.ledger.length / 1e6).toFixed(1)}MB\n`)
}
