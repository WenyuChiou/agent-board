// The companion files of a heavy board (#417): the question ledger and the small files beside it that a used home
// piles up, so the time to open such a home can be measured before and after the storage change. All text is made up
// from fixed word lists with a fixed seed, so two runs give the same bytes. Nothing here reads a real board, home or
// setting.
// The ledger is built by looking at a made-up board again and again, as the board does (observeQuestions, resolveQuestion,
// withCaptures, identitiesToRetire, resolvedQuestionsToRetire); the copies, retired proofs and page receipts are the files
// the real code writes for what those looks found, named and written by capturePath, captureJson, questionProofPath,
// questionProofJson and pageDonePath. The home is settled: a look at the unchanged board needs no new copy and no new
// proof (copiesToKeep, identitiesToRetire, and an unchanged ledger), so opening it writes nothing. Left out, because the
// real code cannot make them cheaply here: consumed proofs (they need a migrated old hide and its legacy key), copies of
// an older state of a question (sweeps remove them), and copies with an extra producer revision (they need the producer's
// whole redacted payload, docs/FORMAT.md). The page receipts are written as register.tsx writes them, but for inbox file
// names the kit makes up.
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
const { captureHashOf, capturePath, captureJson, compactQuestionsJson, copiesToKeep, emptyQuestions, identitiesToRetire, isQuestionProof, observeQuestions, parseCapture, parseQuestions, questionProofJson, questionProofOf, questionProofPath, questionsJson, questionsPath, resolveQuestion, resolvedQuestionsToRetire, withCaptures } = questions
const { pageDoneHash, pageDonePath, readPageDone } = livePage

export const COMPANION_SEED = 417
export const DAY = 86_400_000
// The counts of one measured home (counts only, no text): 4,795 ledger records, 247 of them asked now, 850 answered and
// 2,381 unanswered and gone (1,259 of them archived by the person, 1,122 not) older than 30 days, the rest closed and
// younger, in about 14,000 files. Only the records were counted; the split of the files is this kit's own.
export const HOME = { files: 14_000, records: 4795, asked: 247, answeredOld: 850, archivedOld: 1259, goneOld: 1122 }
// What a home of `files` files holds, kind by kind. The counts scale with `files`; the total is met exactly. The kinds are
// those a settled home holds: for each unresolved question a copy of its state now, for each answered one a copy of its
// answer, for each archived one a copy of its archive, a retired proof for each question that is closed (gone or
// answered), and page receipts for the rest.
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
  const resolved = answeredOld + youngResolved
  const archived = archivedOld + youngArchived
  const retired = records - asked
  const copies = records + archived
  const receipts = files - copies - retired
  if (young < 0 || receipts < 0) throw new Error(`${files} files cannot hold the ${records} records of their mix`)
  return { files, records, asked, answeredOld, archivedOld, goneOld, young, youngResolved, youngArchived, youngGone, resolved, archived, retired, copies, receipts }
}

// The fewest files a preset's board can have: its own open questions are among the asked ones, so the plan must ask at least
// as many. Worked out once for each preset.
const minimums = new Map()
export const companionMinimum = preset => {
  if (!minimums.has(preset)) {
    const own = asking(observed(emptyQuestions(), heavyProgress(preset, { now: KIT_NOW }), KIT_NOW, 'minimum'))
    let files = 120
    while (companionPlan(files).asked < own) files++
    minimums.set(preset, files)
  }
  return minimums.get(preset)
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
const CONTEXT_BYTES = 930

// One block that asks one question. Each block's text depends on its number alone, so the block of a later look is the same
// text: `ticked` shows its question answered in the block, and `token` is the producer token an answered question carries.
const askingBlock = (number, at, { ticked = false, token = '' } = {}) => {
  const next = random(COMPANION_SEED * 1_000_003 + number)
  const session = hex(next, 8)
  return `<!-- auto session=${session} agent=codex state=waiting updated=${stamp(at)} -->
### Companion plan ${number}
> Context: ${sentence(next, CONTEXT_BYTES)}
- [x] ${sentence(next, 40)}
- [${ticked ? 'x' : '?'}] Publish ${sentence(next, 60)} ${number} to the shared folder, OK?
${token === '' ? '' : `<!-- question=${token} -->\n`}<!-- /auto session=${session} -->
`
}
const boardOf = (project, blocks) => `## ${project}\n${blocks.join('')}`
const NO_PROOFS = { retired: [], consumed: [] }
const observed = (ledger, board, now, incarnation, proofs = NO_PROOFS) => observeQuestions(ledger, parseProgress(board), null, [], now, true, incarnation, proofs).ledger
const asking = ledger => ledger.records.filter(record => record.isWaiting && record.isPresent).length

// A look at the board as the board script's writer makes it (scripts/board-cli.ts around 1066): the ledger after the look,
// the proofs it keeps, and the copies it would still have to queue. `retired` holds the hashes of the retired proofs and
// grows by what the look retires.
const lookAt = (ledger, board, now, incarnation, retired) => {
  const projects = parseProgress(board)
  const read = () => observeQuestions(ledger, projects, null, [], now, true, incarnation, { retired: [...retired], consumed: [] }).ledger
  let next = read()
  const ids = identitiesToRetire(ledger, next, resolvedQuestionsToRetire(ledger, projects, null, [], new Set()), [...retired])
  for (const id of ids) retired.add(sha256(id))
  if (ids.length > 0) next = read()
  return next
}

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
  if (own > plan.asked) throw new Error(`The board already asks ${own} questions, more than the ${plan.asked} of ${files} files: at least ${companionMinimum(preset)} files for the ${preset} preset, or pass a smaller board`)
  const askBlocks = Array.from({ length: Math.max(0, plan.asked - own) }, (_, n) => askingBlock(1_000_000 + n, now - (n + 1) * 60_000))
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
  // Every other answered question carries a producer token, which the record keeps.
  const history = kinds.map((kind, number) => ({ ...kind, number: number + 1, days: kind.old ? 31 + Math.floor(next() * 120) : 1 + Math.floor(next() * 28), token: kind.end === 'answered' && number % 2 === 0 ? `${sha256(`kit token ${number}`)}:1` : '' }))
  // One look at the board for each three days: a block is asked at its look and gone at the next, as a real block is.
  const slots = new Map()
  for (const one of history) {
    const slot = Math.floor(one.days / 3) * 3 + 2
    slots.set(slot, [...(slots.get(slot) ?? []), one])
  }
  let ledger = emptyQuestions()
  const retired = new Set()
  const ended = new Map()
  // The record as it stood while its block still asked: the explicit archive copies it before it takes the block away
  // (scripts/board-cli.ts keepAskedQuestions), so the archive copy holds this one, not the later record that is gone.
  const whileAsked = new Map()
  for (const slot of [...slots.keys()].sort((a, b) => b - a)) {
    const at = now - slot * DAY
    const group = slots.get(slot)
    const before = new Set(ledger.records.map(record => record.id))
    ledger = lookAt(ledger, boardOf('companion-history', group.map(one => askingBlock(one.number, at - 60_000, { token: one.token }))), at, incarnation, retired)
    // Each block's record is told apart by its block's title.
    const byTitle = new Map(ledger.records.filter(record => !before.has(record.id)).map(record => [record.source.task, record]))
    for (const one of group) {
      const record = byTitle.get(`Companion plan ${one.number}`)
      if (record === undefined) throw new Error(`No question was recorded for block ${one.number}`)
      ended.set(record.id, one.end)
      whileAsked.set(record.id, structuredClone(record))
      if (one.end === 'answered') ledger = resolveQuestion(ledger, record.id, at + 3_600_000)
    }
    // An hour on, the answered questions are ticked in their blocks, which is what retires their answers.
    const answered = group.filter(one => one.end === 'answered')
    if (answered.length > 0) ledger = lookAt(ledger, boardOf('companion-history', group.map(one => askingBlock(one.number, at - 60_000, { ticked: one.end === 'answered', token: one.token }))), at + 3_600_000, incarnation, retired)
  }
  // The look of today: the open questions appear, every closed one is gone.
  ledger = lookAt(ledger, board, now, incarnation, retired)
  if (asking(ledger) !== plan.asked) throw new Error(`${asking(ledger)} questions are asked, not ${plan.asked}`)
  // An archived question stays in the ledger as a kept one, with its archive copy of the record while it was asked beside it.
  const archivedCopies = ledger.records.filter(record => ended.get(record.id) === 'archived').map(record => ({ version: 1, disposition: 'archived', record: whileAsked.get(record.id) }))
  ledger = withCaptures(ledger, archivedCopies)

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
  for (const record of ledger.records) {
    // What the writer keeps: the state of an unresolved question now, the answer of a resolved one, the archive of an archived one.
    if (record.isUnresolved) copy(record, 'unresolved')
    else copy(record, 'resolved')
    if (record.isArchived) copy(whileAsked.get(record.id), 'archived')
  }
  for (const hash of retired) {
    put(questionProofPath(path, 'retired', hash), questionProofJson('retired', hash))
    kept.retired++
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
  if (kept.captures !== plan.copies || kept.retired !== plan.retired) throw new Error(`${kept.captures} copies and ${kept.retired} retired proofs, not ${plan.copies} and ${plan.retired}`)
  if (out.size !== plan.files) throw new Error(`${out.size} files, not ${plan.files}`)
  const made = { board, ledger: questionsJson(ledger), ledgerName: questionsPath(path), files: out, counts: { ...kept, records: ledger.records.length, asked: asking(ledger), plan }, plan, now }
  const unchanged = unchangedLook(made, { path })
  if (!unchanged.isSettled) throw new Error(`A look at the unchanged board is not settled: ${JSON.stringify({ ...unchanged, ledger: undefined })}`)
  return made
}

// A board with no question of its own, for a small home whose open questions are all the ones the kit asks.
export const PLAIN_BOARD = '## demo\n### Plain task\n- [ ] one step\n'

// The names a companion home may hold: the ledger, and files named by the hash of what they hold.
export const isCompanionName = name => name === 'progress-questions.json' || /^progress-(questions-(source|retired)|page-state-done)-[0-9a-f]{64}\.json$/.test(name)

// Reads every file back with the repository's own readers, the ones the board and the pane use, and counts what each
// accepts. A file a reader refuses is named in `refused`, which stays empty for a home the kit made.
export const readCompanions = ({ ledger, files }, { path = 'progress.md' } = {}) => {
  const refused = []
  const parsed = parseQuestions(ledger)
  if (parsed === null) refused.push(questionsPath(path))
  const tally = { records: parsed?.records.length ?? 0, captures: 0, retired: 0, consumed: 0, receipts: 0 }
  const captures = []
  const retired = []
  for (const [name, text] of files) {
    const hash = captureHashOf(path, name)
    const proof = questionProofOf(path, name)
    const receipt = pageDoneHash(name)
    if (hash !== null) {
      const capture = parseCapture(text, hash)
      if (capture === null) refused.push(name)
      else { tally.captures++; captures.push(capture) }
    } else if (proof !== null) {
      if (!isQuestionProof(text, proof.kind, proof.hash)) refused.push(name)
      else { tally[proof.kind]++; if (proof.kind === 'retired') retired.push(proof.hash) }
    } else if (receipt !== null) {
      if (readPageDone(text, receipt) === null) refused.push(name)
      else tally.receipts++
    } else refused.push(name)
  }
  return { ...tally, refused, ledger: parsed, captures, retired }
}

// What opening the home asks the board's writer to do, read from the files alone: the ledger and the copies merged as the
// reader merges them, the look at the unchanged board a minute on, the copies it would queue (copiesToKeep) and the proofs
// it would write (identitiesToRetire). A settled home needs none, and its ledger comes out as it went in.
export const unchangedLook = (home, { path = 'progress.md' } = {}) => {
  const read = readCompanions(home, { path })
  if (read.ledger === null) return { isSettled: false, queued: -1, retiring: -1, isChanged: true, refused: read.refused, ledger: null }
  const current = withCaptures(read.ledger, read.captures)
  const at = (home.now ?? KIT_NOW) + 60_000
  const projects = parseProgress(home.board)
  const next = observeQuestions(current, projects, null, [], at, true, 'a-later-writer', { retired: read.retired, consumed: [] }).ledger
  const queued = copiesToKeep(current, next, read.captures).length
  const retiring = identitiesToRetire(current, next, resolvedQuestionsToRetire(current, projects, null, [], new Set()), read.retired).length
  const isChanged = compactQuestionsJson(next) !== compactQuestionsJson(read.ledger)
  return { isSettled: queued === 0 && retiring === 0 && !isChanged && read.refused.length === 0, queued, retiring, isChanged, refused: read.refused, ledger: next }
}

// Writes the companion files into a kit world (the board's own folder) and returns the home's counts. The board file
// is replaced by `board`, which holds the blocks the open questions are asked by. With `boardOnly` it is all that is
// written: the same progress.md without the ledger and the files, to tell what the files alone cost.
export const writeCompanions = async (world, preset, options = {}) => {
  const { writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { made: given, boardOnly = false, ...rest } = options
  const made = given ?? heavyCompanions(preset, { now: world.now, ...rest })
  // Every name is a plain file name: nothing leaves the world's folder.
  const unexpected = [made.ledgerName, ...made.files.keys()].filter(name => !isCompanionName(name))
  if (unexpected.length > 0) throw new Error(`A companion file has an unexpected name: ${unexpected[0]}`)
  writeFileSync(world.path, made.board)
  if (!boardOnly) {
    writeFileSync(join(world.claudeDir, made.ledgerName), made.ledger)
    for (const [name, text] of made.files) writeFileSync(join(world.claudeDir, name), text)
  }
  return made.counts
}

const argument = name => {
  const at = process.argv.indexOf(name)
  return at < 0 ? undefined : process.argv[at + 1]
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const preset = argument('--preset') ?? 'heavy'
  const given = argument('--files') ?? String(HOME.files)
  if (!/^[1-9]\d*$/.test(given) || Number(given) < companionMinimum(preset)) throw new Error(`--files is a number of at least ${companionMinimum(preset)} for the ${preset} preset (got ${given})`)
  const made = heavyCompanions(preset, { files: Number(given) })
  const { plan, ...counts } = made.counts
  process.stdout.write(`kit companions ${JSON.stringify(counts)} files=${made.files.size} ledger=${(made.ledger.length / 1e6).toFixed(1)}MB\n`)
}
