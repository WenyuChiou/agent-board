import { offersList } from './ask'
import type { CutBlock, ProgressAuto, ProgressMirror, ProgressMirrorTask, ProgressSessionState, ProgressProject, ProgressTask } from '../types'
import { prWords } from './github'
import { ZH_TW } from './i18n'
import type { Strings } from './i18n'
import { stamped, stampOf, withoutStamp } from './done-stamp'
import { localDay } from './journal'
import { splitLines } from './lines'
import { fallbackTitle, isAnswered, questionToken, refusesList, retainedCancelledOf } from './mirror'
import { AUTO_END, AUTO_START, autoOf, doneKey, escapeOptionsJson, isCutMarker, isTaskComplete, NO_OPTIONS, optionsComment, parseAttrs, parseProgress, readable, RESUME, STALE_MS } from './parse'
import type { QuickEntry } from './quick'
import type { StepRef, TaskRef } from './view'
import { sha256 } from './sha256'
import { isOutranked, pickParent, pickTwinWinner } from './runs'
import type { FoldOptions } from './runs'
import { cutLine, oneLine, plain } from './step-words'
import { isSilenceTask, isWorkingTask } from './grouping'
import { isLifecycleStep, isWorkDone } from './lifecycle-steps'
import { isMaybeClosed, isStopped, observedTime } from './parse'
import type { JournalEntry } from './journal'

// Each session's mod owns one block of the file, between its own markers, and rewrites
// only that block: whatever people or other sessions wrote elsewhere stays byte for byte.

const PROJECT = /^##\s+(.+?)\s*#*\s*$/
const TASK = /^###\s+(.+?)\s*#*\s*$/
const STEP = /^([ \t]*[-*+]\s+\[)([ xX~?>!-])(\]\s+)(.*)$/
const DAY = 24 * 60 * 60 * 1000
export const HAND_KEPT_DONE_MS = 3 * DAY
// In the first release (#464), pane start/hourly, --tidy and page hourly sweeps
// only count finished hand-kept tasks and move none.
// A person's Clean up moves the due tasks regardless; explicit tidies and row archives
// keep moving finished work at once. The next release enables unattended moves.
export const isHandKeptMoveOn: boolean = false
const STOPPED_ARCHIVE_MS = 3 * DAY
const SILENT_ASKING_ARCHIVE_MS = 7 * DAY

export const shortId = (sessionId: string): string => sessionId.slice(0, 8)

export const stateWords = (state: ProgressSessionState, agent: string, s: Strings = ZH_TW): string => {
  if (state === 'working') {
    if (agent === '' || agent === 'claude') return s.stateWorking
    const name = Object.hasOwn(s.agentNames, agent) ? s.agentNames[agent] ?? agent : agent
    return s.agentWorking(name)
  }
  if (state === 'waiting') return s.stateWaiting
  if (state === 'done') return s.stateDone

  return s.stateEnded
}

// A project name as a `##` heading: a comment opening or close in it would hide the lines
// after it, so each becomes a space. Another agent's turn (`readTurn` in inbox.ts) and a pasted
// block clean their project the same way, so a folder gets one heading whoever writes first.
const cleanProject = (project: string): string => project.replace(/<!--|-->/g, ' ').replace(/\s+/g, ' ').trim()

// A `##` heading the mod writes, for a folder name (Linux allows `<!--` in one) or a project
// typed into a quick add. A leading `#` stays (`## #work` reads back as `#work`), and a name
// left with nothing goes under the uncategorized heading rather than a `## ` the reader skips.
const headingOf = (project: string, s: Strings): string => cleanProject(project) || s.uncategorized

// The section a project's heading starts: the heading with the whole name wherever it stands, before one that says more
// behind it. By the cleaned name, else by the name as an earlier version wrote it (`## a-->b`), so a second heading is not
// added beside it.
const projectSection = (lines: readonly string[], project: string, heading: string): { heading: number; end: number } | null =>
  sectionOfProject(lines, project) ?? sectionRange(lines, heading) ?? (heading !== project.trim() ? sectionRange(lines, project) : null)

// The section a block the board writes joins (hooks/codex.ts): the same heading, letter case aside.
// Never a heading that says more behind the name, as a hand-kept task may get.
export const sectionOfProject = (lines: readonly string[], project: string): { heading: number; end: number } | null => {
  const heading = cleanProject(project) || project.trim()
  return sectionRange(lines, heading, true) ?? (heading !== project.trim() ? sectionRange(lines, project, true) : null)
}

const markOf = (task: ProgressMirrorTask): string => {
  if (task.handoffTo) return '-'
  if (task.status === 'completed') return 'x'
  if (task.blocked !== null) return '!'
  if (task.waiting === 'you') return '?'
  if (task.waiting === 'run') return '>'

  return task.status === 'in_progress' ? '~' : ' '
}

export const writtenResume = (mirror: { sessionId: string; resume?: string | null }): string | null => {
  if (mirror.resume !== undefined && mirror.resume !== null && RESUME.test(mirror.resume)) return mirror.resume
  if (mirror.sessionId.length > 8 && RESUME.test(mirror.sessionId)) return mirror.sessionId
  return null
}

// The marker carries what another session's pane needs: the full id and folder for a
// resume command, and how the pull request stands.
const markerOf = (mirror: ProgressMirror, parent?: string): string => {
  const pr = mirror.pr ?? null
  const resumeAttr = writtenResume(mirror)
  const attrs = [
    `session=${shortId(mirror.sessionId)}`,
    `agent=${mirror.agent || 'claude'}`,
    `state=${mirror.state}`,
    `updated=${new Date(mirror.updated).toISOString()}`,
    // Another agent's block carries that agent's own session id, for a reply from the board's page.
    resumeAttr === null ? '' : `resume=${resumeAttr}`,
    mirror.cwd ? `dir=${encodeURIComponent(mirror.cwd)}` : '',
    pr === null ? '' : `pr=${pr.number} ci=${pr.ci}`,
    mirror.source === 'turns' ? 'source=turns' : '',
    mirror.replied !== undefined && Number.isFinite(mirror.replied) ? `replied=${new Date(mirror.replied).toISOString()}` : '',
    // The liveness claim (#1092): only Claude Code records one (PM Q4), and only
    // when the mirror carries it. It never appears in visible text.
    (mirror.agent || 'claude') === 'claude' && mirror.agentPid !== undefined && Number.isSafeInteger(mirror.agentPid) && mirror.agentPid > 0 ? `agentpid=${mirror.agentPid}` : '',
    (mirror.agent || 'claude') === 'claude' && mirror.agentStarted !== undefined && Number.isSafeInteger(mirror.agentStarted) && mirror.agentStarted > 0 ? `agentstarted=${mirror.agentStarted}` : '',
    (mirror.agent || 'claude') === 'claude' && mirror.host !== undefined && /^[0-9a-f]{64}$/.test(mirror.host) ? `host=${mirror.host}` : '',
    // A session an agent started for itself (#399); a person's has no such mark.
    mirror.isRun === true ? 'origin=run' : '',
    mirror.isRun === true && parent !== undefined && RESUME.test(parent) ? `parent=${parent}` : '',
  ]

  return `<!-- auto ${attrs.filter(attr => attr !== '').join(' ')} -->`
}

// A task's step line after its mark: what the block holds, and what a reader of the file gets
// back (trimmed). The pane keys a question on it too, so its key is the one every other reader
// of the block works out.
// The whole line is cut, note included (#922): an answered step folds its note into the subject
// (answeredStep), so cutting only the subject would change its key once the combined line is over
// 120 and leave the question listed as waiting. A handoff keeps its suffix whole and cuts the subject.
const fullStepWords = (task: ProgressMirrorTask): string => {
  const note = task.blocked !== null && task.blocked !== '' ? task.blocked : task.status === 'completed' ? '' : (task.why ?? '')
  return `${oneLine(task.subject)}${note === '' ? '' : ` — ${oneLine(note)}`}`
}
export const stepWords = (task: ProgressMirrorTask, s: Strings = ZH_TW): string => {
  if (task.handoffTo) return `${cutLine(oneLine(task.subject)).text} — ${s.transferredTo(oneLine(task.handoffTo))}`
  return cutLine(fullStepWords(task)).text
}

const titleOf = (mirror: ProgressMirror, s: Strings): string => oneLine(mirror.title) || oneLine(fallbackTitle(mirror)) || s.unnamed

// The full words of every title and step the block shortens (#922), for the caller to save in
// the journal. The mirror keeps its full subjects: matching and handoff work on those.
export const cutEntries = (mirror: ProgressMirror, s: Strings = ZH_TW): Omit<JournalEntry, 'at'>[] => {
  const title = titleOf(mirror, s)
  return [
    ...(cutLine(title).isCut ? [{ project: mirror.project, task: title, step: title }] : []),
    ...mirror.tasks.flatMap(task => {
      const full = task.handoffTo ? oneLine(task.subject) : fullStepWords(task)
      return cutLine(full).isCut ? [{ project: mirror.project, task: title, step: full }] : []
    }),
  ]
}

// The line that says a question is answered in its agent's own window. A comment must not hold `--` or `>`,
// so both are written as JSON escapes; only a waiting step carries it.
export const nativeLine = (task: ProgressMirrorTask): string => {
  if (task.native === undefined || task.waiting !== 'you') return ''
  const options = task.native.options.slice(0, 8).map(one => one.replace(/\s+/g, ' ').trim().slice(0, 120)).filter(one => one !== '')

  return `<!-- native=${task.native.agent}${options.length === 0 ? '' : ` options=${escapeOptionsJson(options)}`} -->`
}

export const renderAutoBlock = (mirror: ProgressMirror, s: Strings = ZH_TW, parent?: string): string[] => {
  const id = shortId(mirror.sessionId)
  const pr = mirror.pr ?? null
  const meta = [stateWords(mirror.state, mirror.agent, s), mirror.branch, pr === null ? '' : prWords(pr, s)].filter(part => part !== '').join(' · ')

  return [
    markerOf(mirror, parent),
    `### ${cutLine(titleOf(mirror, s)).text}`,
    `> ${oneLine(meta)}`,
    ...(mirror.context ? [s.contextNote(oneLine(mirror.context))] : []),
    ...(mirror.handoff ? [s.handoffNote(oneLine(mirror.handoff))] : []),
    ...mirror.tasks.flatMap(asked => {
      // A step the person answered is written as Claude's to do again, not as waiting on them.
      const task = isAnswered(mirror, asked) ? { ...asked, waiting: null, why: s.answeredNote } : asked

      const token = questionToken(task)
      const native = nativeLine(task)
      // Only the task's own list (#1277), and only when its kind is `choose` or not set: the line
      // carries no kind, so a confirm with a list would read as a choice on another board. A list
      // the board refuses is written as an empty one whatever the kind, which every reader shows
      // with the reply box only. An explicitly empty list is refused too: without the line, a
      // reader without the mirror would guess the choices from the words.
      // A carried question whose line the board refuses is written empty too, over any list the
      // task keeps but does not offer, so no reader guesses the line's list (#2105).
      const listed = native !== '' || task.waiting !== 'you' ? '' : refusesList(task) ? NO_OPTIONS : (task.options ?? []).length > 0 ? optionsComment(task.options) || NO_OPTIONS : ''
      const options = listed === NO_OPTIONS || offersList(task.ask) ? listed : ''
      return [`- [${markOf(task)}] ${stepWords(task, s)}`, ...(token === '' ? [] : [`<!-- question=${token} -->`]), ...(native === '' ? [] : [native]), ...(options === '' ? [] : [options])]
    }),
    ...retainedCancelledOf(mirror).map(text => `- [-] ${text}`),
    `<!-- /auto session=${id} -->`,
  ]
}

export type BlockSpan = {
  session: string
  agent?: string
  resume?: string | null
  state: ProgressSessionState
  updated: number
  source?: string
  replied?: number
  reported?: number
  agentPid?: number
  agentStarted?: number
  host?: string
  project: string
  start: number
  end: number
  // Ended by its own end marker. A block whose marker went missing (a hand edit) ends at
  // its first blank line, a second `###`, the next block or the next `##`, and is never
  // archived: what follows it may be someone's hand-kept text.
  isClosed: boolean
}

export const eolOf = (text: string): string => (text.includes('\r\n') ? '\r\n' : '\n')

export const linesOf = (text: string): string[] => (text === '' ? [] : splitLines(text.replace(/\r?\n$/, '')))

// The lines as the parser reads them: what sits in a code fence or a comment is never taken
// for a marker or a heading, so a block pasted there as an example is left alone.
export const HIDDEN = '\u0000'

export const seenOf = (lines: readonly string[]): string[] => readable(lines).map(line => line ?? HIDDEN)

const endsBlock = (line: string, session: string): boolean => {
  if (!AUTO_END.test(line)) return false
  const named = parseAttrs(line).session

  return named === undefined || named === session
}

export const scanBlocks = (raws: readonly string[]): BlockSpan[] => {
  const spans: BlockSpan[] = []
  const lines = seenOf(raws)
  let project = ''

  lines.forEach((line, index) => {
    const heading = PROJECT.exec(line)
    if (heading?.[1] !== undefined) {
      project = heading[1]
      return
    }
    const start = AUTO_START.exec(line)
    const auto = start?.[1] === undefined ? null : autoOf(start[1])
    if (auto === null) return

    let end = -1
    for (let at = index + 1; at < lines.length; at += 1) {
      const next = lines[at] ?? ''
      if (AUTO_START.test(next) || PROJECT.test(next)) break
      if (endsBlock(next, auto.session)) {
        end = at
        break
      }
    }
    if (end >= 0) {
      spans.push({ ...auto, project, start: index, end, isClosed: true })
      return
    }

    let last = index
    let headings = 0
    for (let at = index + 1; at < lines.length; at += 1) {
      const next = lines[at] ?? ''
      if ((raws[at] ?? '').trim() === '' || next === HIDDEN || AUTO_START.test(next) || PROJECT.test(next) || AUTO_END.test(next)) break
      if (TASK.test(next)) {
        headings += 1
        if (headings > 1) break
      }
      last = at
    }
    spans.push({ ...auto, project, start: index, end: last, isClosed: false })
  })

  return spans
}

export const CUT_SETTLE_MS = 10 * 1000

// A block with no end marker that a `##` heading, a block start or a block end follows was cut off
// by a write that never finished, not one still being written: a writer adds to the end of the file
// or rewrites it whole, never into the middle, and those lines come only after it is done with the
// block. Other text after it (a step after a blank line, a fence, a comment) may be the rest of a
// block a reader caught halfway. Once the file has stayed still for CUT_SETTLE_MS, a block with no
// end marker at the end of the file is cut off too. A cut-off block ends where scanBlocks ends it,
// so the question pass need not wait for it, and the board notes it in its health section.
export const cutOffTest = (lines: readonly string[], isSettled = false): ((span: BlockSpan) => boolean) => {
  if (isSettled) return span => !span.isClosed
  let last = -1
  seenOf(lines).forEach((line, index) => {
    if (PROJECT.test(line) || AUTO_START.test(line) || AUTO_END.test(line)) last = index
  })

  return span => !span.isClosed && span.end < last
}

const cutBlockOf = (span: BlockSpan, raw: string): CutBlock => {
  const attrs = parseAttrs(AUTO_START.exec(raw)?.[1] ?? '')
  const parsed = attrs.updated === undefined ? Number.NaN : Date.parse(attrs.updated)
  return {
    line: span.start + 1,
    project: span.project,
    session: span.session,
    agent: attrs.agent ?? '',
    updated: Number.isNaN(parsed) ? null : parsed,
  }
}

// Every block that ended without its marker, including one whose marker line was itself cut off,
// so the question ledger keeps the questions of both.
export const cutOffSpans = (text: string, isSettled = false): CutBlock[] => {
  const lines = linesOf(text)
  const isCutOff = cutOffTest(lines, isSettled)

  return scanBlocks(lines).filter(isCutOff).map(span => cutBlockOf(span, lines[span.start] ?? ''))
}

// A block whose end marker was itself cut has the cut-off line already (`progressTail`), so it is
// not named a second time.
export const cutOffBlocks = (text: string, isSettled = false): CutBlock[] => {
  const lines = linesOf(text)
  const isCutOff = cutOffTest(lines, isSettled)

  return scanBlocks(lines).filter(span => isCutOff(span) && !lines.slice(span.start + 1, span.end + 2).some(isCutMarker)).map(span => cutBlockOf(span, lines[span.start] ?? ''))
}

// The board names the first few; more than that is a file to look over as a whole anyway. The
// agent name comes from the file, so control characters are taken out before any surface shows it.
export const cutBlockLines = (cut: readonly CutBlock[], s: Strings = ZH_TW): string[] =>
  cut.slice(0, 3).map(one => {
    const name = one.agent.replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    const key = name.toLowerCase()
    const agent = name === '' ? '' : Object.hasOwn(s.agentNames, key) ? (s.agentNames[key] ?? name) : name
    return s.blockCutOff(agent, one.updated === null ? null : localDay(one.updated).slice(5))
  })

const trimBlankEdges = (lines: string[], at: number): void => {
  // Collapse the blank lines around `at` to one.
  let from = at
  while (from > 0 && lines[from - 1]?.trim() === '') from -= 1
  let to = at
  while (to < lines.length && lines[to]?.trim() === '') to += 1
  if (to - from > 1) lines.splice(from, to - from, '')
}

const sectionRange = (raws: readonly string[], project: string, exact = false): { heading: number; end: number } | null => {
  const lines = seenOf(raws)
  const read = (name: string): string => exact ? name.trim().toLowerCase() : name.trim().replace(/\s+/g, ' ').toLowerCase()
  const names = lines.map(line => read(PROJECT.exec(line)?.[1] ?? ''))
  const given = read(exact ? project : project.replace(/\s#+\s*$/, ''))
  const first = (isIt: (one: string, index: number) => boolean): number => names.findIndex((one, index) => one !== '' && isIt(one, index))
  const whole = first(one => one === given)
  // A heading reads back without the `#` at its end: `## C#` is the project `C`, and `## C# ##` is `C#`.
  const target = read(PROJECT.exec(`## ${project.trim()}`)?.[1] ?? given)
  // The name without a note behind it. One that starts with a bracket (`（未分類）`, `(PFC) notes`) has none, so it is
  // matched whole, or every such heading would be taken for one project.
  const name = (given.split(/[(（·—]/)[0] ?? '').trim()
  // `demo` is also `## demo (shop)` and `## demo notes`, and `demo (shop)` is also `## demo`. `demo site` is neither
  // `## demo` nor `## demo shop`. `C#` is `## C#`, then `## C# notes`, then `## C`: a new `## C#` would read as `C` too.
  const heading = exact ? whole : [whole,
    first((one, index) => one === target && read((lines[index] ?? '').slice(2)) === given),
    first(one => name !== '' && (one === name || one.startsWith(given) && /^[\s(（·—]/.test(one.slice(given.length)))),
    first(one => one === target)].find(index => index >= 0) ?? -1
  if (heading < 0) return null
  const next = lines.findIndex((line, index) => index > heading && PROJECT.test(line))

  return { heading, end: next < 0 ? lines.length : next }
}

// New lines (a block, a hand-kept task) at the end of their project's section, below whatever
// is there; the section is made at the end of the file when missing.
const placeUnder = (lines: string[], project: string, added: readonly string[], eol: string, s: Strings): string => {
  const heading = headingOf(project, s)
  if (lines.every(line => line.trim() === '')) {
    return [s.fileTitle, '', `## ${heading}`, '', ...added].join(eol) + eol
  }

  const section = projectSection(lines, project, heading)
  if (section === null) {
    while (lines.length > 0 && lines[lines.length - 1]?.trim() === '') lines.pop()

    return [...lines, '', `## ${heading}`, '', ...added].join(eol) + eol
  }

  let at = section.end
  while (at > section.heading + 1 && lines[at - 1]?.trim() === '') at -= 1
  const isLast = section.end >= lines.length
  lines.splice(at, section.end - at, '', ...added, ...(isLast ? [] : ['']))

  return lines.join(eol) + eol
}

export type BlockIdentity = string | {
  sessionId: string
  agent?: string
  resume?: string | null
}

const toIdentity = (target: BlockIdentity, agent?: string, resume?: string | null): { sessionId: string; agent?: string; resume?: string | null } => {
  if (typeof target === 'string') {
    return { sessionId: target, agent, resume }
  }
  return {
    sessionId: target.sessionId,
    agent: target.agent ?? agent,
    resume: target.resume ?? resume,
  }
}

export const matchesSpan = (span: Pick<BlockSpan, 'session' | 'agent' | 'resume'>, target: BlockIdentity, agent?: string, resume?: string | null): boolean => {
  const id = toIdentity(target, agent, resume)
  if (id.agent !== undefined && id.agent !== '') {
    const targetAgent = id.agent.toLowerCase()
    const spanAgent = (span.agent || 'claude').toLowerCase()
    if (spanAgent !== targetAgent) return false
  }
  const targetShort = shortId(id.sessionId)
  if (span.session !== targetShort && span.session !== id.sessionId) return false

  const spanFull = span.resume ?? (span.session.length > 8 ? span.session : null)
  const targetFull = writtenResume(id) ?? (id.sessionId.length > 8 ? id.sessionId : null)

  if (spanFull !== null && targetFull !== null) {
    if (spanFull === targetFull) return true
    if (span.resume !== null && span.resume === id.sessionId) return true
    if (span.session.length > 8 && span.session === id.sessionId) return true
    return false
  }
  return true
}

// Where the lines a person typed into an agent's block start: at its second `###`, which is a hand-kept task (#1832), with the
// blank lines above it. Whoever writes the block again leaves them, and all below them, where they are (#2865). null when there
// are none, and when the block does not start with its own heading: which of two headings is the agent's is then not known.
export const typedFrom = (lines: readonly string[], span: Pick<BlockSpan, 'start' | 'end' | 'isClosed'>): number | null => {
  const inside = lines.slice(span.start + 1, span.end)
  if (!span.isClosed || inside.filter(line => line.includes('###')).length < 2) return null
  const seen = seenOf(lines).slice(span.start + 1, span.end)
  const own = inside.findIndex(line => line.trim() !== '')
  if (!TASK.test(seen[own] ?? '')) return null
  let from = seen.findIndex((line, at) => at > own && TASK.test(line))
  if (from < 0) return null
  while (inside[from - 1]?.trim() === '') from -= 1
  return span.start + 1 + from
}

// Typed lines with a comment or a code mark go with the block, as before: such a mark can change how the lines below it read, also
// in a later write. The hidden day that the board itself puts at the end of a step that was checked off is no such mark.
const hasMark = (typed: readonly string[]): boolean => typed.some(line => /<!--|-->|```|~~~/.test(withoutStamp(line)))

// Whether a file may be written with the lines a person typed into a block still in it (#2865). `text` is the file before the
// write, `kept` and `left` are the file after it with and without those lines. `kept` must say what `left` says (its projects,
// every block with its lines, every task) and the typed tasks as they read in `text`, and nothing else.
// `isBytes`: the files are in bytes, where a heading with a wide space is none, so only their projects and blocks are compared.
export const mayKeepTyped = (text: string, isTyped: (line: number) => boolean, left: string, kept: string, isBytes = false): boolean => {
  const typed = new Set(linesOf(text).filter((_, line) => isTyped(line)))
  if (hasMark([...typed])) return false
  const blocks = (file: string): string => {
    const lines = linesOf(file)
    // Without the unnamed project of a file with no heading: it is there only while it has a task, and those are compared below.
    return JSON.stringify([parseProgress(file).map(project => project.name).filter(name => name !== ''),
      scanBlocks(lines).map(span => [span.project, span.isClosed, lines.slice(span.start, span.end + 1).filter(line => !typed.has(line))])])
  }
  const tasks = (file: string, isShown: (line: number) => boolean = () => true): string[] =>
    parseProgress(file).flatMap(project => project.tasks.filter(task => isShown(task.line))
      .map(task => JSON.stringify([project.name, { ...task, line: 0, steps: task.steps.map(step => ({ ...step, line: 0 })) }])))

  return blocks(kept) === blocks(left) && (isBytes || tasks(kept).sort().join('\n') === [...tasks(left), ...tasks(text, isTyped)].sort().join('\n'))
}

export const upsertAutoBlock = (text: string, mirror: ProgressMirror, s: Strings = ZH_TW): string => {
  const eol = eolOf(text)
  const lines = linesOf(text)
  const id = shortId(mirror.sessionId)
  const fullId = writtenResume(mirror) ?? (mirror.sessionId.length > 8 ? mirror.sessionId : null)
  const existing = scanBlocks(lines).find(span => matchesSpan(span, mirror))
  // A run keeps the parent its block already names; until one is named, it takes the person's
  // session working in the same project right now when exactly one is (#399), else none, and
  // counts as a background run.
  const parent = mirror.isRun !== true ? undefined : (existing === undefined ? undefined : parseAttrs(lines[existing.start] ?? '').parent) ?? pickParent(parseProgress(text), mirror.project, mirror.updated, [id, mirror.sessionId, ...(fullId ? [fullId] : [])]) ?? undefined
  const block = renderAutoBlock(mirror, s, parent)

  if (existing !== undefined) {
    const end = existing.isClosed ? existing.end : existing.start
    const written = (typed: readonly string[]): string =>
      [...lines.slice(0, existing.start), ...block.slice(0, -1), ...typed, ...block.slice(-1), ...lines.slice(end + 1)].join(eol) + eol
    const from = typedFrom(lines, existing), left = written([])
    if (from === null) return left
    const kept = written(lines.slice(from, end))

    return mayKeepTyped(text, line => line >= from && line < end, left, kept) ? kept : left
  }

  return placeUnder(lines, mirror.project, block, eol, s)
}

// Lines that `readable` reads four ways at the end of a file: plain, inside a comment, inside a code fence, or both (the
// closing mark ends a comment, the fence line flips a fence). The `##` line comes first: `readable` reads a cut-off marker
// that a board boundary follows before any closing mark as it reads one never closed, so these lines change no line above.
const FILE_END = ['## end', '-->', '```', '-->']

// Whether every line left reads as it did once the lines `isGone` names leave (#2499). `readable` itself is the judge, so
// no layout has to be foreseen: a comment or a code fence that no longer opens or closes, or a cut-off marker that now
// finds another closing mark, shows as a line left that reads differently. The lines of FILE_END count as lines left, so
// the file also ends as it did.
const readsAsBefore = (lines: readonly string[], isGone: (index: number) => boolean): boolean => {
  const kept = lines.flatMap((_, index) => (isGone(index) ? [] : [index]))
  const all = seenOf([...lines, ...FILE_END])
  const left = seenOf([...kept.map(index => lines[index] ?? ''), ...FILE_END])

  return left.every((line, at) => line === all[kept[at] ?? lines.length + at - kept.length])
}

// Whether the lines `from` to `to` read on their own as they read in place, and end outside any comment or code fence
// (#2499). An archive entry is those lines under a heading of its own, with other entries after it: only then does the
// entry read there as the task read here, and leave the entries after it alone.
const readsAlone = (lines: readonly string[], seen: readonly string[], from: number, to: number): boolean => {
  const here = [...seen.slice(from, to + 1), ...seenOf(FILE_END)]

  return seenOf([...lines.slice(from, to + 1), ...FILE_END]).every((line, index) => line === here[index])
}

// Drops `##` sections left with nothing in them, only among `touched` (the projects whose
// blocks or tasks were just removed): an empty section someone keeps on purpose stays.
const dropEmptySections = (lines: string[], touched: ReadonlySet<string>): void => {
  // The lines as read change only when a section goes, so they are read again only then: read
  // again for every line, archiving on a board of a few thousand lines took seconds (#371).
  let seen = seenOf(lines)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const heading = PROJECT.exec(seen[index] ?? '')
    // A heading's line that holds more than the project's name, as a note a person wrote there, stays (#2728).
    if (heading?.[1] === undefined || !touched.has(heading[1]) || lines[index] !== seen[index]) continue
    let end = index + 1
    while (end < lines.length && !PROJECT.test(seen[end] ?? '')) end += 1
    const body = lines.slice(index + 1, end)
    // A heading that closes or opens a comment stays, as an empty section: without it the lines after it would read differently.
    if (body.every(line => line.trim() === '') && readsAsBefore(lines, at => at >= index && at < end)) {
      lines.splice(index, end - index)
      seen = seenOf(lines)
    }
  }
}

export const removeSpans = (text: string, spans: readonly BlockSpan[], isTidied = true): string => {
  const eol = eolOf(text)
  const lines = linesOf(text)
  // Every span leaves before any blank lines are collapsed (review of #2512): a hand-kept span can end with the blank lines
  // after it, and collapsing them around a later span first would move an earlier span's lines out from under its indices.
  const sorted = [...spans].sort((a, b) => b.start - a.start)
  const sizes = sorted.map(span => (span.isClosed ? span.end : span.start) - span.start + 1)
  sorted.forEach((span, at) => { lines.splice(span.start, sizes[at]) })
  // Where each span was, once the earlier spans are gone too: the latest first, so a collapse never moves a place still to come.
  sorted.forEach((span, at) => trimBlankEdges(lines, Math.min(span.start - sizes.slice(at + 1).reduce((sum, size) => sum + size, 0), lines.length)))
  if (isTidied) dropEmptySections(lines, new Set(spans.map(span => span.project)))
  while (lines.length > 0 && lines[lines.length - 1]?.trim() === '') lines.pop()

  return lines.length === 0 ? '' : lines.join(eol) + eol
}

// Takes `blocks` out of `text`, but leaves the lines a person typed into one (`from` on) at their place, without the markers
// (#2865). null when there are none, or when `text` would then not read as `left`, the file without them, plus the typed tasks.
const removeAround = (text: string, blocks: ReadonlyArray<{ span: BlockSpan; from: number | null }>, left: string): string | null => {
  const spans = blocks.map(({ span }) => span)
  const around = blocks.flatMap(({ span, from }) => from === null ? [span] : [{ ...span, end: from - 1 }, { ...span, start: span.end }])
  const isTyped = (line: number): boolean => blocks.some(({ span, from }) => from !== null && line >= from && line < span.end)
  // Compared before an emptied section goes: the typed task may be all that is left in its own.
  const untidied = removeSpans(text, around, false)
  if (around.length === spans.length || !mayKeepTyped(text, isTyped, removeSpans(text, spans, false), untidied)) return null
  const kept = removeSpans(text, around), rest = linesOf(left).filter(line => line.trim() !== '')
  // A section that stays can make another empty one removable. No line may go that stays without the typed task: then the
  // emptied sections stay as well.
  let found = 0
  for (const line of linesOf(kept)) if (line === rest[found]) found += 1

  return found === rest.length ? kept : untidied
}

// `typedFrom` of a block that leaves: null too when its typed lines hold a mark that must go with it.
const typedLeft = (lines: readonly string[], span: BlockSpan): number | null => {
  const from = typedFrom(lines, span)

  return from !== null && hasMark(lines.slice(from, span.end)) ? null : from
}

export const removeAutoBlock = (text: string, target: BlockIdentity, agent?: string, resume?: string | null): string => {
  const lines = linesOf(text)
  const spans = scanBlocks(lines).filter(span => matchesSpan(span, target, agent, resume))
  if (spans.length === 0) return text
  const left = removeSpans(text, spans)

  // A task that a person typed into the block stays. Each block is asked on its own.
  return removeAround(text, spans.map(span => ({ span, from: typedLeft(lines, span) })), left) ?? left
}

export const extractAutoBlock = (text: string, target: BlockIdentity, agent?: string, resume?: string | null): string | null => {
  const lines = linesOf(text)
  const span = scanBlocks(lines).find(span => matchesSpan(span, target, agent, resume))

  return span === undefined ? null : lines.slice(span.start, span.end + 1).join('\n')
}

// Done blocks leave after half a day; anything else (ended, or a session that stopped
// writing) after three days without a word, so the file never fills up with old work. A
// block that gives no time (another tool's, written by hand) is never aged out.
// `isNow` is the person asking (`/progress tidy`, the pane's archive button): finished work
// goes at once instead of after half a day; a stopped session still gets its three days.
export const isArchivable = (span: BlockSpan, now: number, isNow = false): boolean => {
  if (span.updated <= 0) return false
  const age = now - span.updated
  if (span.state === 'done') return isNow || age > DAY / 2

  return age > STOPPED_ARCHIVE_MS
}

export type Archived = { text: string; entries: string[]; span?: BlockSpan; spans?: readonly BlockSpan[] }

export type ConfirmRef = TaskRef & { expected: string }

// All words and marks are part of this action, including steps below the next one. The
// twin count prevents a same-word manual task from taking another task's selected row.
// The hidden done date the board writes after a draw (done-stamp.ts) is not part of a task's
// identity, unless another task shares its title: then a date may be all that tells the two apart.
export const confirmKey = (project: string, task: ProgressTask, twins: number): string =>
  sha256(JSON.stringify([project, task.title, task.auto, task.notes, task.steps.map(step => twins > 1 ? step.raw : withoutStamp(step.raw)), task.auto === null ? twins : 0]))

const confirmedTasks = (text: string, ref: ConfirmRef, s: Strings): ProgressTask[] => {
  const tasks = parseProgress(text).filter(project => (project.name || s.uncategorized) === ref.project).flatMap(project => project.tasks)
  const twins = tasks.filter(task => task.title === ref.title).length
  return tasks.filter(task => task.title === ref.title && (task.auto?.session ?? null) === ref.session && confirmKey(ref.project, task, twins) === ref.expected)
}

export const confirmedTarget = (text: string, ref: ConfirmRef, s: Strings): ProgressTask | null => {
  const matches = confirmedTasks(text, ref, s)
  return matches.find(task => task.line === ref.line) ?? (matches.length === 1 ? matches[0] ?? null : null)
}

export const confirmMatches = (text: string, ref: ConfirmRef, s: Strings = ZH_TW): boolean => confirmedTarget(text, ref, s) !== null

export type ConfirmedTask = { text: string; ref: ConfirmRef; entries: Array<Omit<JournalEntry, 'at'>>; auto: ProgressTask['auto']; span: { start: number; end: number } }

// The lines that close a block: only a closing line that matches an open block ends a hand-kept task above it, as
// the parser reads it; a stray one (no opening line, or another session's) is part of the task around it (#2500).
export const closingLinesOf = (lines: readonly string[]): ReadonlySet<number> => new Set(scanBlocks(lines).filter(span => span.isClosed).map(span => span.end))

export const manualTaskLast = (lines: readonly string[], seen: readonly string[], at: number, closers: ReadonlySet<number> = closingLinesOf(lines)): number => {
  let end = at
  for (let index = at + 1; index < lines.length; index += 1) {
    const line = seen[index] ?? ''
    if (PROJECT.test(line) || TASK.test(line) || AUTO_START.test(line) || closers.has(index)) break
    if ((lines[index] ?? '').trim() !== '') end = index
  }
  return end
}

// A person's completion changes only the exact task drawn, and only after its agent
// stopped or its work finished. Recheck here, inside each caller's read/change/write retry.
export const confirmTask = (text: string, ref: ConfirmRef, now: number, s: Strings = ZH_TW, seen: Readonly<Record<string, number>> = {}, staleMs: number = STALE_MS, gone: ReadonlySet<string> = new Set()): ConfirmedTask | null => {
  const task = confirmedTarget(text, ref, s)
  if (task === null || task.line < 0) return null
  if (task.auto !== null) {
    if (task.auto.state === 'done') return null
    const updated = observedTime(task.auto, now, seen).updated
    const stoppedOrFinished = task.auto.state === 'ended' || isStopped(task.auto, now, updated, staleMs, gone) || (task.auto.state === 'waiting' && (isTaskComplete(task) || isWorkDone(task.steps)))
    if (!stoppedOrFinished) return null
  }
  const lines = linesOf(text)
  const spans = scanBlocks(lines)
  const span = ref.session === null ? undefined : spans.find(one => one.session === ref.session)
  if (ref.session !== null && (span === undefined || !span.isClosed || spans.filter(one => one.session === ref.session).length !== 1)) return null
  if (ref.session === null && spans.some(one => task.line >= one.start && task.line <= one.end)) return null
  const open = task.steps.filter(step => step.status !== 'done' && step.status !== 'cancelled')
  if (open.length === 0 && (task.auto === null || task.steps.length === 0)) return null
  for (const step of open) {
    const raw = lines[step.line] ?? ''
    // A legal visible step can follow an inline comment or the end of a multiline
    // comment. Probe only checkbox characters; never tick a hidden example in that line.
    const match = [...raw.matchAll(/\[[ ~?>!]\]/g)].find(one => {
      const index = one.index + 1
      const probe = [...lines]
      probe[step.line] = raw.slice(0, index) + 'x' + raw.slice(index + 1)
      return STEP.exec(readable(probe)[step.line] ?? '')?.[2] === 'x'
    })
    if (match === undefined) return null
    const index = match.index + 1
    lines[step.line] = raw.slice(0, index) + 'x' + raw.slice(index + 1)
  }
  if (span !== undefined) {
    // Only the attributes are edited: FORMAT.md accepts a marker with no space before `-->`
    // and spaces after it, so a bare `[^\s]+` value would take the `-->` with it (#142).
    // A name counts only at the start or after whitespace: `-` is not a word character, so
    // `\b` would also find `state=` inside `backup-state=`.
    const marker = lines[span.start] ?? ''
    const end = marker.lastIndexOf('-->')
    let attrs = end < 0 ? marker : marker.slice(0, end).trimEnd()
    // The press is no report: the AI's own time stays beside it, until the block's next update (#2685).
    const reported = span.reported ?? span.updated, pressed = new Date(now).toISOString()
    for (const [name, value] of [['state', 'done'], ['updated', pressed], ...(reported > 0 ? [['reported', `${new Date(reported).toISOString()}/${pressed}`]] : [])]) {
      const attr = new RegExp(`(^|\\s)${name}=(?:"[^"]*"|'[^']*'|[^\\s]+)`)
      attrs = attr.test(attrs) ? attrs.replace(attr, `$1${name}=${value}`) : `${attrs} ${name}=${value}`
    }
    lines[span.start] = end < 0 ? attrs : `${attrs} ${marker.slice(end)}`
  }
  const after = lines.join(eolOf(text)) + (text.endsWith('\n') ? eolOf(text) : '')
  const changed = parseProgress(after).flatMap(project => project.tasks).find(one => one.line === task.line)
  if (changed === undefined || changed.steps.some(step => step.status !== 'done' && step.status !== 'cancelled')) return null
  const twins = parseProgress(after).filter(project => (project.name || s.uncategorized) === ref.project).flatMap(project => project.tasks).filter(one => one.title === ref.title).length
  const end = span !== undefined ? span.end : manualTaskLast(lines, seenOf(lines), task.line)
  const entries = open.filter(step => !isLifecycleStep(step.text)).map(step => ({ project: ref.project, task: ref.title, step: step.text }))
  return { text: after, ref: { ...ref, expected: confirmKey(ref.project, changed, twins) }, auto: task.auto, entries, span: { start: span?.start ?? task.line, end } }
}

// The block still asks something of the person: a visible `[?]` step.
const isAsking = (visible: readonly (string | null)[], span: BlockSpan): boolean =>
  visible.slice(span.start, span.end + 1).some(line => STEP.exec(line ?? '')?.[2] === '?')

// A working or waiting block's question stays live for seven days without a report. After that
// it is treated as left behind, so its question can go to Older unanswered. Ended and done
// blocks still get three days before the sweep may take them (#400).
const isAskingArchiveDue = (span: BlockSpan, now: number): boolean =>
  (span.state === 'working' || span.state === 'waiting')
    ? now - span.updated > SILENT_ASKING_ARCHIVE_MS
    : (span.state === 'ended' || span.state === 'done') && now - span.updated > STOPPED_ARCHIVE_MS

// The blocks that ask which a sweep may take once the caller has checked that their questions are
// kept outside the block (#174): working or waiting after seven quiet days, ended or done after
// three. Each comes with its lines as they read now (`text`), so a later try can tell the block it
// checked from one changed since.
export type AskingBlock = { span: BlockSpan; ref: TaskRef; text: string }
export const archivableAsking = (text: string, now: number, keep?: string): AskingBlock[] => {
  if (!text.includes('[?]')) return []
  const lines = linesOf(text)
  const visible = readable(lines)
  const spans = scanBlocks(lines).filter(span => span.isClosed && span.session !== keep && span.updated > 0 && isAskingArchiveDue(span, now) && isAsking(visible, span))
  if (spans.length === 0) return []
  const projects = parseProgress(text)

  return spans.flatMap(span => {
    // The task the explicit archive would name; a session id shared by two blocks names neither.
    const tasks = projects.filter(project => project.name === span.project).flatMap(project => project.tasks).filter(task => task.auto?.session === span.session)
    const task = tasks[0]

    return tasks.length === 1 && task !== undefined ? [{ span, ref: { project: span.project, title: task.title, line: task.line, session: span.session }, text: lines.slice(span.start, span.end + 1).join('\n') }] : []
  })
}

// A block owns only its first heading (or first step when untitled); any later `###`
// inside the markers is parsed by `parseProgress` as a separate hand-kept task (#1832).
const ownEnd = (visible: readonly (string | null)[], span: BlockSpan): number => {
  let seenOwn = false
  for (let at = span.start + 1; at < span.end; at += 1) {
    const line = visible[at] ?? ''
    if (TASK.test(line)) {
      if (seenOwn) return at
      seenOwn = true
    } else if (STEP.test(line)) {
      seenOwn = true
    }
  }
  return span.end
}
const hasExtraTask = (visible: readonly (string | null)[], span: BlockSpan): boolean => ownEnd(visible, span) < span.end

// Judged by the agent's own task alone, as the board picks the copy it shows (hooks/runs.ts).
const twinPeers = (spans: readonly BlockSpan[], target: BlockSpan, visible: readonly (string | null)[]) => {
  if (target.resume == null) return []
  const agent = (target.agent || 'claude').toLowerCase()
  return spans.filter(other => other.resume === target.resume && (other.agent || 'claude').toLowerCase() === agent).map(span => {
    let count = 0, complete = true
    const end = ownEnd(visible, span)
    for (let at = span.start + 1; at < end; at += 1) {
      const m = STEP.exec(visible[at] ?? '')?.[2]
      if (m === undefined) continue
      count += 1
      if (m !== 'x' && m !== 'X' && m !== '-') complete = false
    }
    return { span, auto: { ...span, agent: (span.agent || 'claude').toLowerCase(), resume: span.resume ?? null }, isComplete: count > 0 && complete, hasWaitingStep: isAsking(visible, end < span.end ? { ...span, end: end - 1 } : span), order: span.start }
  })
}

const outrankedBy = (spans: readonly BlockSpan[], target: BlockSpan, visible: readonly (string | null)[], options?: FoldOptions): BlockSpan[] => {
  const peers = twinPeers(spans, target, visible)
  if (peers.length <= 1 || pickTwinWinner(peers, options).span.start !== target.start) return []
  return peers.filter(other => other.span.start !== target.start && other.span.isClosed && !hasExtraTask(visible, other.span)).map(other => other.span)
}

// Moves old blocks out; each entry is the block without its markers, under a dated heading,
// ready to append to progress-archive.md. A block with a visible `[?]` step stays unless it has
// been quiet long enough (`isAskingArchiveDue`) and `mayTake` says its questions are kept outside
// it, so the question goes on under Older unanswered (`archivableAsking` lists the ones to ask about).
// A verified agent run needs neither an age wait nor a retained question.
export const takeArchivable = (text: string, now: number, keep?: string, s: Strings = ZH_TW, isNow = false, mayTake?: (span: BlockSpan) => boolean, isAgentRun?: (span: BlockSpan) => boolean, foldOptions?: FoldOptions): Archived => {
  const lines = linesOf(text)
  const visible = readable(lines)
  const allSpans = scanBlocks(lines)
  const fold: FoldOptions = { ...foldOptions, now }
  const isMidTurnDone = (span: BlockSpan): boolean => {
    if (span.state !== 'done') return false
    const peers = twinPeers(allSpans, span, visible)
    const best = peers.length > 1 ? pickTwinWinner(peers, fold).span : undefined
    return best !== undefined && best.start !== span.start && best.state === 'working'
  }
  const primary = allSpans.filter(span => span.isClosed && span.session !== keep && !isMidTurnDone(span) && (isAgentRun?.(span) === true || isArchivable(span, now, isNow) && (!isAsking(visible, span) || (isAskingArchiveDue(span, now) && mayTake?.(span) === true))))
  const selected = new Set(primary)
  for (const winner of primary) {
    for (const older of outrankedBy(allSpans, winner, visible, fold)) {
      if (older.session === keep || selected.has(older)) continue
      if (!isAsking(visible, older) || (isAskingArchiveDue(older, now) && mayTake?.(older) === true)) {
        selected.add(older)
      }
    }
  }
  const spans = allSpans.filter(span => selected.has(span))
  if (spans.length === 0) return { text, entries: [] }
  // While a task that a person typed into a block is open, the typed lines stay on the board and only the agent's own go (#2876).
  const typed = spans.map(span => ({ span, from: typedLeft(lines, span) }))
  const open = typed.some(({ from }) => from !== null) ? parseProgress(text).flatMap(project => project.tasks).filter(task => !isTaskComplete(task)) : []
  const blocks = typed.map(({ span, from }) => {
    const isOpen = from !== null && open.some(task => task.line >= from && task.line < span.end)

    return { span, from: isOpen && removeAround(text, [{ span, from }], removeSpans(text, [span])) !== null ? from : null }
  })
  const left = removeSpans(text, spans)
  const kept = removeAround(text, blocks, left)
  const entries = blocks.map(({ span, from }) => {
    const body = lines.slice(span.start + 1, kept === null || from === null ? span.end : from)
    const day = localDay(span.updated || now)

    return [`## ${span.project || s.uncategorized} · ${day}`, ...body].join('\n')
  })

  return { text: kept ?? left, entries }
}

const manualDoneTasks = (
  projects: readonly ProgressProject[],
  now: number,
  seenAt: (key: string, project: string, task: ProgressTask) => number | undefined,
  isNow = false,
): Array<{ project: string; task: ProgressTask; key: string; at: number }> => {
  const selected: Array<{ project: string; task: ProgressTask; key: string; at: number }> = []
  for (const project of projects) {
    for (const task of project.tasks) {
      if (task.auto !== null || task.line < 0 || !isTaskComplete(task)) continue
      const key = doneKey(project.name, task.title)
      const at = seenAt(key, project.name, task) ?? (isNow ? now : undefined)
      if (at === undefined || (!isNow && !(at <= now && now - at >= HAND_KEPT_DONE_MS))) continue
      selected.push({ project: project.name, task, key, at })
    }
  }
  return selected
}

export const countManualDone = (
  projects: readonly ProgressProject[],
  now: number,
  seenAt: (key: string, project: string, task: ProgressTask) => number | undefined,
): number => manualDoneTasks(projects, now, seenAt).length

// Hand-kept tasks whose every step is done, three days after first observed done
// (`seen`, by doneKey): moved out whole, heading to last step, like a session's block.
// `isNow`: the person asked, so every finished one goes at once, under the day it was seen
// done, or today when it never was.
// Scheduled sweeps use fingerprint observations; an explicit pane tidy keeps its
// existing title-key observations.
export const takeManualDone = (
  text: string,
  now: number,
  seenAt: (key: string, project: string, task: ProgressTask) => number | undefined,
  s: Strings = ZH_TW,
  isNow = false,
): Archived & { keys: string[] } => {
  const lines = linesOf(text)
  const seen = seenOf(lines)
  const spans: BlockSpan[] = []
  const entries: string[] = []
  const keys: string[] = []
  const blocks = scanBlocks(lines)
  const closers = closingLinesOf(lines)
  for (const { project, task, key, at } of manualDoneTasks(parseProgress(text), now, seenAt, isNow)) {
    // A task written between a block's markers goes only with its block: archived whole or not at all (#2500).
    if (blocks.some(block => task.line >= block.start && task.line <= block.end)) continue
    // A block's closing line ends the task: it belongs to its opening line, never to a hand-kept task above it.
    let end = manualTaskLast(lines, seen, task.line, closers)
    const last = end
    // The blank lines after it go too, so the next task moves up into its place.
    while (end + 1 < lines.length && lines[end + 1]?.trim() === '') end += 1
    spans.push({ session: '', state: 'done', updated: at, project, start: task.line, end, isClosed: true })
    const day = localDay(at)
    entries.push([`## ${project || s.uncategorized} · ${day}`, ...lines.slice(task.line, last + 1)].join('\n'))
    keys.push(key)
  }
  if (spans.length === 0) return { text, entries: [], keys: [] }

  return { text: removeSpans(text, spans), entries, keys }
}

// The line of a block's own heading: the first ### inside it, or -1 when a step comes before any.
export const blockHeading = (seen: readonly (string | undefined)[], one: BlockSpan): number => {
  for (let at = one.start + 1; at <= one.end; at += 1) {
    if (TASK.test(seen[at] ?? '')) return at
    if (STEP.test(seen[at] ?? '')) return -1
  }
  return -1
}

// Whether a session's block may be archived now (#2539): an ended block always; a working or waiting one only when its session has stopped.
// takeTask and the Archive now notice both ask this, so the notice never says to wait for a block an archive would take.
export const isBlockArchivable = (text: string, span: BlockSpan, heading: number, isDuplicate: boolean, now: number, observations: Readonly<Record<string, number>>, staleMs: number, gone: ReadonlySet<string>): boolean => {
  if (span.state !== 'working' && span.state !== 'waiting') return true
  // Recheck ownership at the write boundary: a stopped row may have resumed since it
  // was drawn. Unknown clocks cannot prove that a working/waiting session stopped.
  // A working row quiet past the Working now limit is no longer at work (#1000), so
  // its archive goes through, as the row offers; a waiting row keeps today's refusal.
  const tasks = parseProgress(text).flatMap(project => project.tasks)
  const task = tasks.find(one => one.line === heading)
  const auto = task?.auto ?? null
  // The older block of a twin pair is offered for archive while it still looks live (#399):
  // a newer block with the same agent and full id is the one that runs.
  const isTwin = isDuplicate && task !== undefined && isOutranked(tasks, task, { now, staleMs, gone })
  const updated = auto === null ? 0 : observedTime(auto, now, observations).updated
  // A silence-classified row is kept for review: the write guard refuses its archive
  // as the row does (#1051, #1000).
  const isSilence = span.state === 'working' && task !== undefined && isSilenceTask(task.steps, updated, now)
  // The quiet-time path needs a readable time: unknown age never archives (#1000).
  // A session whose agent process is gone has certainly stopped, so its archive
  // goes through even when the silence check would keep the row for review (#1092).
  // A Codex card that says the window may be closed offers Archive (#1092): the person's press
  // is the decision, and the question is kept as for any archive.
  const isMaybe = task !== undefined && isMaybeClosed(auto, task.steps, now, updated, auto === null ? false : observedTime(auto, now, observations).isFuture)
  // A session whose real work is finished (`state=waiting` with all non-lifecycle steps `[x]` or `[-]`)
  // leaves `waiting` for Done (#1839) and accepts a manual Archive press without waiting 12 h;
  // unattended sweeps (`isArchivable`/`takeArchivable`) still leave it untouched.
  const isFinishedWaiting = span.state === 'waiting' && task !== undefined && (isTaskComplete(task) || isWorkDone(task.steps))
  const stopped = isTwin || isStopped(auto, now, updated, staleMs, gone) || isMaybe || isFinishedWaiting || span.state === 'working' && task !== undefined && !isSilence && updated > 0 && !isWorkingTask(task.steps, updated, now)
  return auto !== null && stopped
}

// One task out now, at the person's word (a row's 封存): an ended session's block, or a
// hand-kept task from its heading to its last line, in the entry form takeArchivable uses.
// null when it cannot be found for sure: a block without its end marker, a heading that is
// gone or has a twin, a heading inside some session's block, or a session id two blocks
// share when the row's project and each block's first heading cannot tell them apart.
export const takeTask = (text: string, ref: TaskRef, now: number, s: Strings = ZH_TW, observations: Readonly<Record<string, number>> = {}, staleMs: number = STALE_MS, gone: ReadonlySet<string> = new Set(), sweepTwins = true): Archived | null => {
  const lines = linesOf(text)
  const seen = seenOf(lines)
  const spans = scanBlocks(lines)
  const heading = `## ${ref.project || s.uncategorized} · ${localDay(now)}`
  if (ref.session !== null) {
    const ownHeading = (one: BlockSpan): number => blockHeading(seen, one)
    // Two blocks can carry one id (a resumed session, two machines). Only a block's first heading is its own row;
    // a later ### is a hand-kept task (docs/FORMAT.md), so match that heading alone.
    const same = spans.filter(one => one.session === ref.session).map(one => {
      const first = ownHeading(one)
      return { ...one, heading: first, title: TASK.exec(seen[first] ?? '')?.[1] }
    })
    const matches = same.length === 1 ? same : same.filter(one =>
      (one.project || s.uncategorized) === ref.project &&
      one.title === ref.title,
    )
    const span = matches.find(one => one.heading === ref.line)
      ?? (matches.length === 1 ? matches[0] : undefined)
    if (span === undefined || !span.isClosed) return null
    if (!isBlockArchivable(text, span, span.heading, ref.isDuplicate === true, now, observations, staleMs, gone)) return null

    const day = localDay(now)
    const visible = sweepTwins && span.resume != null ? readable(lines) : null
    const removed = visible === null
      ? [span]
      : [span, ...outrankedBy(spans, span, visible, { now, staleMs, gone }).filter(other => !isAsking(visible, other))]
    return {
      text: removeSpans(text, removed),
      entries: removed.map(one => [`## ${one.project || s.uncategorized} · ${day}`, ...lines.slice(one.start + 1, one.end)].join('\n')),
      span,
      spans: removed,
    }
  }
  const isHeading = (line: string | undefined): boolean => TASK.exec(line ?? '')?.[1] === ref.title
  let at = isHeading(seen[ref.line]) ? ref.line : -1
  if (at < 0) {
    const same = seen.flatMap((line, index) => (isHeading(line) ? [index] : []))
    if (same.length === 1) at = same[0] ?? -1
  }
  if (at < 0 || spans.some(span => at >= span.start && at <= span.end)) return null
  const last = manualTaskLast(lines, seen, at)
  let end = last
  while (end + 1 < lines.length && lines[end + 1]?.trim() === '') end += 1
  // A task leaves only as a whole piece of the file (#2499): the lines left read as before, and its own lines read alone
  // as they read here. One that shares a comment or a code fence with the lines around it stays, whichever edge it crosses.
  if (!readsAsBefore(lines, index => index >= at && index <= end) || !readsAlone(lines, seen, at, last)) return null
  const span: BlockSpan = { session: '', state: 'done', updated: now, project: ref.project, start: at, end, isClosed: true }

  return { text: removeSpans(text, [span]), entries: [[heading, ...lines.slice(at, last + 1)].join('\n')], span: { ...span, end: last } }
}

// The exact lines a row stands for in `text` (#2499): its block, or a hand-kept task from its heading (with a comment the
// heading closes) to its last line, as takeTask finds it. null when takeTask cannot take it for sure.
export const rowText = (text: string, ref: TaskRef, now: number, s: Strings = ZH_TW, observations: Readonly<Record<string, number>> = {}, staleMs: number = STALE_MS, gone: ReadonlySet<string> = new Set()): string | null => {
  const one = takeTask(text, ref, now, s, observations, staleMs, gone)
  return one?.span === undefined ? null : linesOf(text).slice(one.span.start, one.span.end + 1).join('\n')
}

// A press takes a row only as the page drew it (#2499): `drawn` is the row's exact text from the read its fingerprint was
// checked against. A block is found by its session, as takeTask finds it. A hand-kept task of the row's project and title is
// taken at the row's line while it still reads so, else the one such task that does. A row edited, removed or replaced by a
// namesake since stays (null).
export const takeRow = (text: string, ref: TaskRef, drawn: string, now: number, s: Strings = ZH_TW, observations: Readonly<Record<string, number>> = {}, staleMs: number = STALE_MS, gone: ReadonlySet<string> = new Set()): Archived | null => {
  const lines = linesOf(text)
  const isDrawn = (one: Archived | null): one is Archived => one?.span !== undefined && lines.slice(one.span.start, one.span.end + 1).join('\n') === drawn
  if (ref.session !== null) {
    const one = takeTask(text, ref, now, s, observations, staleMs, gone)
    return isDrawn(one) ? one : null
  }
  const same = parseProgress(text).filter(project => (project.name || s.uncategorized) === ref.project).flatMap(project => project.tasks)
    .filter(task => task.auto === null && task.title === ref.title)
    .flatMap(task => {
      const one = takeTask(text, { ...ref, line: task.line }, now, s, observations, staleMs, gone)
      return isDrawn(one) ? [{ line: task.line, one }] : []
    })
  return (same.find(found => found.line === ref.line) ?? (same.length === 1 ? same[0] : undefined))?.one ?? null
}

// Several rows out in one press (#2499): every ref is looked up in the same unmodified text, as one press of its own,
// and the spans they name leave together, so the file is written once and a row's key never depends on the rows
// before it. `refused` are the refs `skip` turned down (a row whose questions cannot be kept); `missed` the refs
// takeTask could not find for sure, or that no longer read as `drawn` holds them. A span two refs share (a twin pair
// swept by both rows) leaves once. A hand-kept task's `last` is its last line without the blank lines that go with it,
// which the undo record keeps.
export type TakenMany = {
  text: string
  entries: string[]
  spans: BlockSpan[]
  owners: Array<{ title: string; session: string | null; last?: number }>
  taken: TaskRef[]
  refused: TaskRef[]
  missed: TaskRef[]
  // The heading line of each taken row's own span (#2539): a session's block heading, a hand-kept task's first line. A twin
  // swept along with a row is not here, unless another row of the press names it.
  pressed: number[]
}

export const takeTasks = (
  text: string,
  refs: readonly TaskRef[],
  now: number,
  s: Strings = ZH_TW,
  observations: Readonly<Record<string, number>> = {},
  staleMs: number = STALE_MS,
  gone: ReadonlySet<string> = new Set(),
  skip: (ref: TaskRef) => boolean = () => false,
  drawn?: ReadonlyMap<TaskRef, string>,
): TakenMany => {
  const lines = linesOf(text)
  const tasks = parseProgress(text).flatMap(project => project.tasks)
  const spans: BlockSpan[] = []
  const entries: string[] = []
  const owners: TakenMany['owners'] = []
  const taken: TaskRef[] = []
  const refused: TaskRef[] = []
  const missed: TaskRef[] = []
  const pressed: number[] = []
  const seen = seenOf(lines)
  const known = new Set<string>()
  for (const ref of refs) {
    if (skip(ref)) { refused.push(ref); continue }
    // With the rows as the page drew them, a row is taken only while it reads exactly so (#2499).
    const shown = drawn?.get(ref)
    const one = drawn === undefined ? takeTask(text, ref, now, s, observations, staleMs, gone) : shown === undefined ? null : takeRow(text, ref, shown, now, s, observations, staleMs, gone)
    if (one === null) { missed.push(ref); continue }
    // A hand-kept row is taken only while it is finished, as the whole file reads it (a comment opened above its heading
    // can close on the heading's line), so an open namesake that moved onto the line since the page drew it stays.
    const span = one.span
    const found = ref.session === null && span !== undefined ? tasks.find(task => task.auto === null && task.line >= span.start && task.line <= span.end) : null
    if (found === undefined || found !== null && !isTaskComplete(found)) { missed.push(ref); continue }
    const named = one.spans ?? (one.span === undefined ? [] : [one.span])
    // Two rows never share a line (#2499): removing overlapping spans together would take lines no row holds.
    const isShared = named.some(span => !known.has(`${span.start}:${span.end}`) && spans.some(other => span.start <= other.end && other.start <= span.end))
    if (isShared) { missed.push(ref); continue }
    // The rows of one press leave together, so the lines left are read against all of them at once: two tasks that may
    // each leave alone can share a comment (one heading closes it, and the next closes it again).
    const leaving = [...spans, ...named]
    if (!readsAsBefore(lines, index => leaving.some(span => index >= span.start && index <= span.end))) { missed.push(ref); continue }
    taken.push(ref)
    // The row's own span is the one takeTask resolved for it, whether or not a twin pressed before it swept it already.
    if (span !== undefined) {
      const own = ref.session === null ? span.start : blockHeading(seen, span)
      if (own >= 0) pressed.push(own)
    }
    named.forEach((span, at) => {
      const id = `${span.start}:${span.end}`
      if (known.has(id)) return
      known.add(id)
      // A hand-kept task takes the blank lines after it, so the next task moves up into its place.
      const isHandKept = ref.session === null
      let end = span.end
      if (isHandKept) while (end + 1 < lines.length && lines[end + 1]?.trim() === '') end += 1
      spans.push(isHandKept ? { ...span, end } : span)
      entries.push(one.entries[at] ?? '')
      owners.push({ title: ref.title, session: isHandKept || span.session === '' ? null : span.session, ...(isHandKept ? { last: span.end } : {}) })
    })
  }

  return { text: spans.length === 0 ? text : removeSpans(text, spans), entries, spans, owners, taken, refused, missed, pressed }
}

// A quick add from the pane: a hand-kept task at the end of its project's section (made
// if missing), below whatever is there.
export const addManualTask = (text: string, entry: QuickEntry, s: Strings = ZH_TW): string => {
  const eol = eolOf(text)
  const lines = linesOf(text)
  const task = [
    `### ${oneLine(entry.title)}`,
    ...(entry.due === null ? [] : [s.dueNote(entry.due)]),
    ...entry.steps.map(step => `- [ ] ${oneLine(step)}`),
  ]

  return placeUnder(lines, entry.project, task, eol, s)
}

// How many tasks in the file carry the heading a quick add of `entry` writes: one more than
// before means the add is already in.
export const manualTaskCount = (text: string, entry: QuickEntry): number => {
  const heading = `### ${oneLine(entry.title)}`

  return seenOf(linesOf(text)).filter(line => line.trimEnd() === heading).length
}

// Ticks one step of a hand-kept task (a press in the pane): the line the pane showed, if it
// still reads as it did; else the one line in the file that does, if there is exactly one.
// Anything else (the step changed, or has a twin) leaves the file alone. A line is compared
// without its hidden done date (done-stamp.ts), so a press on a line drawn before the board
// stamped it still finds it. With `now`, a step the press makes done or cancelled is stamped
// that day (one that was already done keeps its date); any other mark carries no stamp.
// A guarded page/terminal press must retain its task, candidate set and source positions
// inside every write snapshot. Ambiguous movement refuses; content alone cannot identify twins.
export const manualStepRef = (text: string, ref: StepRef, s: Strings = ZH_TW): StepRef | null => {
  const guard = ref.guard
  if (guard === undefined) return ref
  const matches = confirmedTasks(text, guard.task, s)
  const lines = matches.map(task => task.line >= 0 ? task.line : task.steps[0]?.line ?? -1).sort((a, b) => a - b)
  if (lines.length !== guard.lines.length || lines.some((line, index) => line !== guard.lines[index])) return null
  const task = matches.find(task => task.line === guard.task.line && task.steps.length === guard.steps.length && task.steps.every((step, index) => step.line === guard.steps[index]))
  if (task === undefined) return null
  const step = task.steps.find(step => step.line === ref.line)
  return step !== undefined && withoutStamp(step.raw) === withoutStamp(ref.raw)
    ? { ...ref, line: step.line, raw: step.raw, guard: undefined }
    : null
}

export const setManualStep = (text: string, ref: StepRef, mark: string, now?: number, s: Strings = ZH_TW): string => {
  const selected = manualStepRef(text, ref, s)
  if (selected === null) return text
  const eol = eolOf(text)
  const lines = linesOf(text)
  const seen = seenOf(lines)
  const wanted = withoutStamp(selected.raw)
  const isStep = (index: number): boolean => withoutStamp(lines[index] ?? '') === wanted && seen[index] !== HIDDEN
  let at = isStep(selected.line) ? selected.line : -1
  if (at < 0) {
    const same = lines.flatMap((_line, index) => (isStep(index) ? [index] : []))
    if (same.length === 1) at = same[0] ?? -1
  }
  const line = lines[at]
  if (at < 0 || line === undefined || !STEP.test(line)) return text
  const remark = (from: string): string => from.replace(STEP, (_all, lead: string, _mark: string, close: string, rest: string) => `${lead}${mark}${close}${rest}`)
  if (now === undefined) {
    lines[at] = remark(line)
  } else {
    const isFinished = mark === 'x' || mark === 'X' || mark === '-'
    const wasFinished = /^[xX-]$/.test(STEP.exec(line)?.[2] ?? '')
    const day = wasFinished ? stampOf(line) ?? localDay(now) : localDay(now)
    lines[at] = isFinished ? stamped(remark(withoutStamp(line)), day) : remark(withoutStamp(line))
  }

  return lines.join(eol) + eol
}

// A block pasted into the board's page from a web chat (Muse, dot): the chat-relay prompt's
// block, checked the way scripts/remote-reporter/validate.py checks a fragment, then put in
// place of the earlier block with its id, or under its `## project` when new. It never takes
// the place of a Claude block, another agent's block or one whose end marker is missing.
// Arrival time cannot make a delayed report fresh or give it precedence over newer work.
export type PasteProblem = 'noBlock' | 'mixed' | 'badBlock' | 'reservedAgent' | 'noProject' | 'notYours' | 'badTime' | 'futureTime' | 'oldTime' | 'older' | 'conflict' | 'unknownOrder'
export type PasteReview = { token: string; current: string; incoming: string }
export type PasteResult = { text: string; title: string; isUnchanged: boolean }
  | { problem: Exclude<PasteProblem, 'oldTime'>; review?: PasteReview }
  | { problem: 'oldTime'; daysBehind: number; review?: PasteReview }

const HEX8 = /^[0-9a-f]{8}$/
const AGENT_NAME = /^[a-z0-9][a-z0-9_.-]{0,31}$/
const FENCE = /^\s*(?:```|~~~)/

// Each of these would end the block early, or hide its end marker from the parser.
const isHiding = (line: string): boolean => FENCE.test(line) || line.includes('<!--') || line.includes('-->') || /^#{1,2}\s/.test(line)

const startAttrs = (line: string | undefined): string => AUTO_START.exec(line ?? '')?.[1] ?? ''

// The relay prompt requires a UTC event time. Date.parse alone accepts local clocks and
// silently rolls impossible dates forward; neither can establish source ordering.
const sourceTime = (value: string | undefined): number | null => {
  if (value === undefined || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return null
  const time = Date.parse(value)
  const canonical = value.replace(/(?:\.(\d{1,3}))?Z$/, (_all, fraction: string | undefined) => `.${(fraction ?? '').padEnd(3, '0')}Z`)
  return Number.isFinite(time) && new Date(time).toISOString() === canonical ? time : null
}

export const mergeBlock = (text: string, pasted: string, now: number, s: Strings = ZH_TW, reviewToken = ''): PasteResult => {
  const raw = pasted.split(/\r?\n/).map(line => line.trimEnd())
  const start = raw.findIndex(line => AUTO_START.test(line))
  const auto = start < 0 ? null : autoOf(startAttrs(raw[start]))
  const end = raw.findIndex((line, index) => start >= 0 && index > start && AUTO_END.test(line))
  if (auto === null || end < 0) return { problem: 'noBlock' }
  if (parseAttrs(raw[end] ?? '').session !== auto.session) return { problem: 'mixed' }
  const incomingAttrs = parseAttrs(startAttrs(raw[start]))
  const named = incomingAttrs.agent
  const body = raw.slice(start + 1, end)
  const title = TASK.exec(body[0] ?? '')?.[1]
  // The chat names itself in lower case; a block without an agent would read as Claude's.
  if (title === undefined || !HEX8.test(auto.session) || named === undefined || named !== auto.agent || !AGENT_NAME.test(named) || body.some(isHiding)) {
    return { problem: 'badBlock' }
  }
  if (auto.agent === 'claude') return { problem: 'reservedAgent' }
  const eol = eolOf(text)
  const lines = linesOf(text)
  const matching = scanBlocks(lines).filter(span => span.session === auto.session)
  if (matching.length > 1) return { problem: 'notYours' }
  const existing = matching[0]
  const time = sourceTime(incomingAttrs.updated)
  // A live report must not arrive already old enough for the stopped-block sweep.
  if (time !== null && (auto.state === 'working' || auto.state === 'waiting') && now - time > STOPPED_ARCHIVE_MS) {
    return { problem: 'oldTime', daysBehind: Math.floor((now - time) / DAY) }
  }
  if (existing !== undefined) {
    const owner = autoOf(startAttrs(seenOf(lines)[existing.start]))
    const attrs = parseAttrs(startAttrs(seenOf(lines)[existing.start]))
    // A local reporter's binding must survive a pasted block with the same agent and id.
    if (!existing.isClosed || owner?.agent !== auto.agent || attrs.owner !== undefined || owner.resume !== null || owner.dir !== null) return { problem: 'notYours' }
    const currentBody = lines.slice(existing.start + 1, existing.end).map(line => line.trimEnd())
    if (owner.state === auto.state && attrs.updated === incomingAttrs.updated && currentBody.join('\n') === body.join('\n')) return { text, title, isUnchanged: true }
  }
  if (time === null) return { problem: 'badTime' }
  if (time > now) return { problem: 'futureTime' }
  // Rebuild only checked fields; a remote fragment cannot select a local receiving session,
  // working folder or pull request. Keep the source time exactly, including its precision.
  const marker = `<!-- auto session=${auto.session} agent=${auto.agent} state=${auto.state} updated=${incomingAttrs.updated} -->`
  const block = [marker, ...body, `<!-- /auto session=${auto.session} -->`]
  if (existing !== undefined) {
    const oldTime = sourceTime(parseAttrs(startAttrs(lines[existing.start])).updated)
    if (oldTime === null || oldTime > now) {
      const current = lines.slice(existing.start, existing.end + 1).join('\n')
      // A review applies only to this exact pair, not a changed report or newer board state.
      const token = sha256(JSON.stringify(['relay-clock-review', existing.project, current, block]))
      if (reviewToken !== token) return { problem: 'unknownOrder', review: {
        token,
        current: [parseAttrs(startAttrs(lines[existing.start])).updated ?? '?', ...lines.slice(existing.start + 1, existing.end)].join('\n'),
        incoming: [incomingAttrs.updated, ...body].join('\n'),
      } }
    } else {
      if (time < oldTime) return { problem: 'older' }
      if (time === oldTime) return { problem: 'conflict' }
    }
    lines.splice(existing.start, existing.end - existing.start + 1, ...block)

    return { text: lines.join(eol) + eol, title, isUnchanged: false }
  }
  // The `##` line nearest above the block names its project; it becomes a heading, so no
  // comment opening goes with it.
  const project = raw
    .slice(0, start)
    .flatMap(line => {
      const name = PROJECT.exec(line)?.[1]
      return name === undefined ? [] : [cleanProject(name)]
    })
    .at(-1)
  if (project === undefined || project === '') return { problem: 'noProject' }

  return { text: placeUnder(lines, project, block, eol, s), title, isUnchanged: false }
}
