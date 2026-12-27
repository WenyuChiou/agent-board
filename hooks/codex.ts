import type { Strings } from './i18n'
import { STRINGS } from './strings'
import type { LocalAgent } from './local-agents'
import { baseName, escapeOptionsJson, NO_OPTIONS, optionsOf, parseAttrs, parseProgress, QUESTION, RESUME, validOptions } from './parse'
import { mayKeepTyped, scanBlocks, sectionOfProject, seenOf, typedFrom } from './blocks'
import { cutLine, splitStepText, withoutTicks } from './step-words'
import { CONTROLS } from './redact'
import type { BlockSpan } from './blocks'
import { sha256 } from './sha256'
import { agentClaimOf, HOST_HASH } from './session-liveness'
import type { AgentClaim } from './session-liveness'
import type { Origin } from './runs'
import type { JournalEntry } from './journal'

// `origin`, `parent` and `isWeak` say who started the session (#399): a run an agent started for
// itself keeps only a session record; weak hints retain the legacy block mark and parent.
export type CodexReport = Origin & {
  session: string
  folder?: string
  folderDigest?: string
  folderCanonicalDigest?: string
  turn: string | null
  state: 'working' | 'waiting' | 'done' | 'ended'
  title: string
  project: string
  context?: string
  startedAt?: number
  titleSource?: 'report' | 'plan' | 'summary' | 'prompt' | 'fallback'
  steps: string[]
  // The index of the step a PermissionRequest added (#1048): while it waits, the block carries a native line after it.
  // The hook closes and reuses the line so the question ledger can see the change.
  approval?: number
  // The index of the step a Stop added for the question the last message closed on (#1045).
  // Like `approval`, it belongs to the hook and stays available to close or reuse.
  asked?: number
  // Separate durable incarnations: a reused approval must not retire a closing question.
  approvalRevision?: string
  askedRevision?: string
  askedOptions?: string[]
  // Whether the hook added the `asked` line itself (#2680). False: the closing question joined a line that the agent's
  // report asked. Unset, an older record or a newer report does not tell, and the line is read as the report's.
  isAskedOwn?: boolean
  // Lines of questions the agent's own report asked and the person has since typed an answer to (#2680): `[?]` until a
  // newer report leaves the question out or that turn ends on a reply that asks nothing, then `[x]`, kept through later
  // reports as the asked line is. Any other end gives an open one back to the person, as if nobody had typed.
  answered?: number[]
  // Which of those lines a newer report left out and the board keeps beside the report's own forty (#2680).
  kept?: number[]
  updated: string
  // The session ended as Codex's daemon unloaded its thread (#2037): the board may resume it in the background. Only on an
  // ended row; the next event of the session drops it.
  isDaemonEnd?: true
  // ISO timestamp when a prompt replied to a waiting question in chat (#401).
  replied?: string
  // The current turn only looked at the board; its Stop is not a work report.
  isBoardTurn?: true
  events?: string[]
  retiredTurns?: string[]
  agent?: LocalAgent
  activity?: { event: string; state: string; updated: string }[]
}

const nextRevision = (revision: string | undefined): string =>
  String(BigInt(/^[1-9]\d*$/.test(revision ?? '') ? revision! : '0') + 1n)

export const codexEvents = ['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'Stop', 'Interrupt', 'SessionEnd'] as const

// The plan a tool call carries, as a report input (#922). Codex's update_plan sends
// `plan: [{step, status}]` and Gemini's write_todos `todos: [{description, status}]`; nothing else of
// the call is read. Grok Build's todo_write may carry only the changed items, so its list is read from
// the result, which holds the whole list after the merge (camelCase payload). Hermes' todo tool puts
// that list in extra.result as JSON. Null when it is another tool, no session id, or no usable step.
const PLAN_MARKS: Record<string, string> = { completed: 'x', in_progress: '~', pending: ' ', cancelled: '-', blocked: '!' }
const asRecord = (value: unknown): Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
export const planReport = (raw: Record<string, unknown>): { session: string; input: { state: 'working'; steps: string[]; planTitle: string } } | null => {
  const isGrok = raw.toolName === 'todo_write'
  const isCodex = raw.tool_name === 'update_plan'
  const isHermes = raw.tool_name === 'todo' && raw.hook_event_name === 'post_tool_call'
  const hermesList = (): unknown => {
    const input = asRecord(raw.tool_input)
    const result = asRecord(raw.extra).result
    if (result === undefined) return input.merge === true ? undefined : input.todos
    if (typeof result !== 'string') return undefined
    try { return asRecord(JSON.parse(result)).todos } catch { return undefined }
  }
  // A truncated result is half a list, and a DuplicateId or InvalidArgument result has none.
  const list = isGrok ? (raw.toolResultTruncated === true ? undefined : asRecord(asRecord(raw.toolResult).TodosUpdated).todos)
    : isCodex ? asRecord(raw.tool_input).plan : raw.tool_name === 'write_todos' ? asRecord(raw.tool_input).todos : isHermes ? hermesList() : undefined
  const session = isGrok ? raw.sessionId : raw.session_id
  if (typeof session !== 'string' || !Array.isArray(list)) return null
  const items: { mark: string; text: string }[] = []
  for (const item of list) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const one = item as Record<string, unknown>
    const words = one[isGrok || isHermes ? 'content' : isCodex ? 'step' : 'description']
    if (typeof words !== 'string') continue
    let text = words.replace(/<!--|-->/g, ' ').replace(/\s+/g, ' ').trim()
    // The report check refuses a step line over 500 characters, its `- [m] ` marker included: a longer
    // step keeps its first 494, which the writer then cuts to 120 and journals.
    if (text.length > 494) text = text.slice(0, text.charCodeAt(493) >= 0xd800 && text.charCodeAt(493) < 0xdc00 ? 493 : 494)
    if (text === '') continue
    const status = typeof one.status === 'string' && Object.hasOwn(PLAN_MARKS, one.status) ? one.status : 'pending'
    items.push({ mark: PLAN_MARKS[status]!, text })
    if (items.length === 40) break
  }
  if (items.length === 0) return null
  return {
    session,
    input: { state: 'working', steps: items.map(one => `- [${one.mark}] ${one.text}`), planTitle: (items.find(one => one.mark === '~') ?? items[0]!).text },
  }
}

const line = (value: unknown): string => {
  if (typeof value !== 'string') throw new Error('INVALID_TEXT')
  const clean = value.replace(/<!--|-->/g, ' ').replace(/\s+/g, ' ').trim()
  if (!clean || clean.length > 500) throw new Error('INVALID_TEXT')
  return clean
}

// The same heading the board reads for a project (hooks/parse.ts).
const PROJECT_HEADING = /^##\s+(.+?)\s*#*\s*$/

const OPENCLAW_WORKSPACE = /[\\/]\.openclaw[\\/]workspace(?:-[^\\/]*)?[\\/]*$/

// A local session's project from its working folder (#246). `readTurn` in inbox.ts and
// blocks.ts clean a folder with the same rule, so every agent in one folder shares one heading;
// only this copy also drops a name too long for a block title.
export const folderProject = (cwd: unknown): string => {
  if (typeof cwd !== 'string' || !cwd) return ''
  const name = OPENCLAW_WORKSPACE.test(cwd) ? 'OpenClaw' : baseName(cwd).replace(/<!--|-->/g, ' ').replace(/\s+/g, ' ').trim()
  // A name too long for a block title falls back to the agent's name instead of failing the hook.
  return name.length > 500 ? '' : name
}

// This is the one place a new local session title comes from (#246). A session the
// hook cannot file by folder still needs a title a person can tell from another
// session's before either reports (#814): the fallback plus a human-readable
// distinction the caller supplies (a start time), when the caller supplies one.
export const sessionTitle = (folder: string, fallback: string, distinct = ''): string =>
  line(folder || (distinct === '' ? fallback : `${fallback} · ${distinct}`))

// The hook's own placeholder step and its words live in lifecycle-steps.ts (view.ts and row-state.ts read them without pulling in this module's writers).
export { isLifecycleStep, LIFECYCLE_STEPS } from './lifecycle-steps'
import { isLifecycleStep } from './lifecycle-steps'

export const codexLifecycleStep = (state: string, s: Strings): string =>
  state === 'working' ? `- [ ] ${s.codexLifecycleWorking}` : state === 'done' ? `- [x] ${s.codexLifecycle}` : `- [ ] ${s.codexLifecycle}`

export const localAgentLifecycleStep = (state: string, s: Strings): string =>
  state === 'working' ? `- [ ] ${s.localAgentLifecycleWorking}` : state === 'done' ? `- [x] ${s.localAgentLifecycle}` : `- [ ] ${s.localAgentLifecycle}`

const closedStep = (step: string): string => step.replace(/^- \[\?\] /, '- [x] ')

// The choices an agent listed with its question (#1277): the whole list, or an empty one when the
// board refuses it (an entry that is not a string or not valid, fewer than 2 or more than 9). Never
// a part of a list; undefined when the agent listed nothing.
export const givenOptions = (value: unknown): string[] | undefined =>
  !Array.isArray(value) ? undefined : value.every((one): one is string => typeof one === 'string') ? validOptions(value) ?? [] : []

// A later report keeps the same line as completion evidence, or reuses its slot
// with a fresh revision when it asks again. `valueOptions` is only a list the agent itself gave:
// nothing here reads choices out of the question's words.
export const questionSteps = (
  held: readonly string[],
  previousAsked: number | undefined,
  state: unknown,
  value: unknown,
  isBoardPrompt = false,
  previousRevision?: string,
  isSettlingReply = false,
  valueOptions?: unknown,
  previousOptions?: unknown,
  previousOwn?: boolean,
  previousKept: readonly number[] = [],
): { steps: string[]; asked: number | undefined; askedRevision: string | undefined; askedOptions: string[] | undefined; isAskedOwn: boolean | undefined } => {
  const steps = [...held]
  let asked = previousAsked !== undefined && Number.isInteger(previousAsked) && previousAsked >= 0 && previousAsked < steps.length ? previousAsked : undefined
  let askedRevision = previousRevision
  let askedOptions: string[] | undefined = asked !== undefined && steps[asked]?.startsWith('- [?] ') ? givenOptions(previousOptions) : undefined
  let isAskedOwn = asked === undefined ? undefined : previousOwn
  if (isBoardPrompt) return { steps, asked, askedRevision, askedOptions, isAskedOwn }
  if ((state === 'working' || isSettlingReply) && asked !== undefined) {
    steps[asked] = closedStep(steps[asked]!)
    askedOptions = undefined
  }
  const question = state === 'waiting' && typeof value === 'string' ? cutLine(value.replace(/<!--|-->/g, ' ').replace(/\s+/g, ' ').trim()).text : ''
  // A model that already reported the question as its own [?] step keeps that one line, and the line an earlier question
  // used gives way to it: two lines of the same words would be two questions, and one answer closes only one (#2680).
  const isListed = steps.includes(`- [?] ${question}`)
  const own = question === '' || asked === undefined || steps[asked] === `- [?] ${question}` ? -1 : steps.indexOf(`- [?] ${question}`)
  if (own >= 0) {
    steps[asked!] = closedStep(steps[asked!]!)
    asked = own
    askedRevision = nextRevision(askedRevision)
    askedOptions = givenOptions(valueOptions)
    isAskedOwn = false
  } else if (question !== '' && (asked !== undefined || steps.length < 40 + previousKept.length)) {
    const nextOptions = givenOptions(valueOptions)
    // Hosts may deliver the same closing question again after Stop or an idle status.
    // A repeated question after a real reply is a new incarnation, even in the same words.
    if (asked === undefined || steps[asked] !== `- [?] ${question}` || JSON.stringify(askedOptions ?? null) !== JSON.stringify(nextOptions ?? null)) askedRevision = nextRevision(askedRevision)
    // A line written over with other words, or a new one, is the hook's own; a line joined is the report's.
    if (asked === undefined) isAskedOwn = !isListed
    else if (steps[asked]?.slice(6) !== question) isAskedOwn = true
    if (asked === undefined) asked = isListed ? steps.indexOf(`- [?] ${question}`) : steps.length
    steps[asked] = `- [?] ${question}`
    askedOptions = nextOptions
  }
  return { steps, asked, askedRevision, askedOptions, isAskedOwn }
}

// The reported questions the person has answered once a typed message is in: one message answers the one question a report
// left open. With two of them it says nothing about either, and a run's prompt is not a person's. A closing question that
// joined a reported line is one of them.
export const typedAnswer = (report: CodexReport): number[] => {
  const open = report.steps.flatMap((step, index) => step.startsWith('- [?] ') && index !== report.approval && index !== report.asked ? [index] : [])
  const held = report.answered ?? []
  const isJoinedOpen = report.asked !== undefined && report.isAskedOwn !== true && report.steps[report.asked]?.startsWith('- [?] ') === true
  return report.origin === 'run' || isJoinedOpen || open.length !== 1 || held.includes(open[0]!) ? held : [...held, open[0]!]
}

// While an answered question is still open, `replied` keeps the row's questions out of Needs you: only when the row asks
// nothing else, so a question nobody has answered yet always shows.
const isAwaitingEnd = (steps: readonly string[], answered: readonly number[]): boolean => {
  const open = steps.flatMap((step, index) => step.startsWith('- [?] ') ? [index] : [])
  return open.length > 0 && open.every(index => answered.includes(index))
}

// Those questions after an event, in place. `settled`: the turn ended on a reply that asks nothing, which closes them.
// `unknown`: nothing shows what became of the answer (a reply that asks something or that the board cannot read, a turn that
// was stopped, a session that opened or closed, a next turn nobody typed), so an open one is the person's again. A line the
// closing question has left stays among them, so it is still the board's own and does not count as one of the report's steps.
export const settleAnswered = (steps: string[], answered: readonly number[], before: number | undefined, asked: number | undefined, end: 'settled' | 'unknown' | undefined): { answered: number[]; isWaiting: boolean } => {
  const all = [...new Set([...answered, ...(before === undefined ? [] : [before])])].filter(index => index !== asked && steps[index] !== undefined)
  if (end === 'settled') for (const index of all) steps[index] = closedStep(steps[index]!)
  const kept = end === 'unknown' ? all.filter(index => !steps[index]!.startsWith('- [?] ')) : all
  return { answered: kept, isWaiting: isAwaitingEnd(steps, kept) }
}

// Whether the record agrees that the question a closing line tells as done is settled (#2498): its words, which the reader
// cut out of `[?] …?)`, are a step of the task, and every step is finished.
export const isToldDone = (input: Record<string, unknown>, steps: readonly string[] | undefined): boolean => {
  const told = input.question_told === true && typeof input.question === 'string' ? /^\]\s+(.+[?？])\)?$/.exec(input.question)?.[1] : undefined
  return told !== undefined && steps !== undefined && steps.every(step => /^- \[[x\-]\] /.test(step))
    && steps.some(step => [step.slice(6), splitStepText(step.slice(6)).text].some(words => withoutTicks(words) === told))
}

export const withoutAnswered = ({ answered: _answered, replied: _replied, ...kept }: CodexReport): CodexReport => kept

// One line of an approval's command or description: no comment markers, one space between words, cut to `max` characters.
const cleanWords = (value: unknown, max: number): string => {
  if (typeof value !== 'string') return ''
  const chars = [...value.replace(CONTROLS, ' ').replace(/<!--|-->/g, ' ').replace(/\s+/g, ' ').trim()]
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('')
}

// Hooks describe lifecycle, not task completion. Only an explicit report can say done.
export const codexEvent = (previous: CodexReport | null, input: Record<string, unknown>, now: string, s: Strings, eventAt: string | number = now, timing: { lastAppliedAt?: number; observedAt?: number } = {}): CodexReport => {
  const session = line(input.session_id)
  const event = input.hook_event_name
  if (!codexEvents.some(one => one === event)) throw new Error('INVALID_EVENT')
  if (previous !== null && previous.session !== session) throw new Error('SESSION_CONFLICT')
  if (previous === null && event !== 'SessionStart' && event !== 'UserPromptSubmit') throw new Error('UNBOUND_SESSION')
  const turn = typeof input.turn_id === 'string' ? line(input.turn_id) : null
  if (event !== 'SessionStart' && event !== 'SessionEnd' && turn === null) throw new Error('MISSING_TURN')
  if (turn && previous?.retiredTurns?.includes(turn)) throw new Error('STALE_TURN')
  const working = event === 'UserPromptSubmit'
  const isBoardTurn = working ? input.board_request === true : previous?.isBoardTurn === true
  const isClosingQuestion = event === 'Stop' && !isBoardTurn && typeof input.question === 'string' && input.question.trim() !== ''
  const isWorkStop = event === 'Stop' && !isBoardTurn && (input.has_response === true || isClosingQuestion)
  // Cursor can send its textless Stop before or after the response for the same turn.
  // Seeing one must not consume the other event's proof of a report.
  const key = `${isWorkStop && previous?.agent === 'cursor' ? 'StopReport' : String(event)}:${turn ?? ''}`
  // Cursor can send its reply after Stop with the same generation id.
  if (turn && previous?.events?.includes(key) && event !== 'PermissionRequest' && !isClosingQuestion) return previous
  if (previous?.turn && turn && previous.turn !== turn && event !== 'UserPromptSubmit') throw new Error('STALE_TURN')
  const isHumanPrompt = working && !isBoardTurn && input.delivery_request !== true && input.prompt_submitted !== false
  const hasOpenQuestion = previous?.asked !== undefined && previous.steps[previous.asked]?.startsWith('- [?] ') === true
  const sourceAt = typeof eventAt === 'number' ? eventAt : Date.parse(eventAt)
  const displayAt = Date.parse(now)
  const observedAt = timing.observedAt ?? displayAt
  const isAfter = (earlier: number): boolean =>
    Number.isFinite(earlier) && Number.isFinite(sourceAt) && sourceAt > earlier && sourceAt <= observedAt
  if (isHumanPrompt && hasOpenQuestion) {
    const questionAt = Date.parse(previous!.updated)
    // Equal or unknown clocks cannot prove this prompt came after the question.
    if (!isAfter(Math.max(questionAt, timing.lastAppliedAt ?? questionAt))) return previous!
  }
  const isTyped = previous !== null && isHumanPrompt && isAfter(Math.max(Date.parse(previous.updated), timing.lastAppliedAt ?? Date.parse(previous.updated)))
  const isReport = isWorkStop || event === 'PermissionRequest'
  if (isReport && previous?.replied !== undefined && !isAfter(Date.parse(previous.replied))) return previous
  const isSettlingReply = hasOpenQuestion && previous?.replied !== undefined && isReport
  // A reply that ends on a question waits for the person, even after the model reported its own steps done.
  // The SessionEnd of the board's own background turn (#557) ends that `codex exec` run, not the conversation: it waits for
  // the person again, so the board can send the next message the same way.
  const isRunEnd = event === 'SessionEnd' && input.background_turn === true
  const state = event === 'SessionStart' ? previous?.state === 'ended' ? 'waiting' : previous?.state ?? 'waiting' : event === 'SessionEnd' ? previous?.state === 'done' ? 'done' : isRunEnd ? 'waiting' : 'ended' : working ? 'working' : previous?.state === 'done' && !isClosingQuestion ? 'done' : 'waiting'
  // Keep the hook's own steps in place: the ledger needs to see their original words closed.
  // A session ending does not answer its last question, but it does end an approval.
  const placeholder = codexLifecycleStep(state, s)
  const held = !Array.isArray(previous?.steps)
    ? [placeholder]
    : previous.steps.map((step, index) =>
        index === 0 && isLifecycleStep(step)
          ? state === 'done' && /^- \[[x\-]\]/.test(step)
            ? step
            : placeholder
          : step
      )
  const earlier = previous?.approval !== undefined && previous.approval < held.length ? previous.approval : undefined
  const approvalSteps = held.map((step, index) => event !== 'SessionStart' && index === earlier ? step.replace(/^- \[\?\] /, '- [x] ') : step)
  const { steps, asked, askedRevision, askedOptions, isAskedOwn } = questionSteps(approvalSteps, previous?.asked, isWorkStop ? state : 'ended', isWorkStop ? input.question : undefined, false, previous?.askedRevision, isSettlingReply, isWorkStop ? input.options : undefined, previous?.askedOptions, previous?.isAskedOwn, previous?.kept)
  // Cursor sends a Stop without text beside the reply of the same turn. Before that reply it only shows the question again.
  const isReplyDue = event === 'Stop' && !isWorkStop && previous?.agent === 'cursor'
  const end = isWorkStop && input.asks_nothing === true ? 'settled'
    : event === 'PermissionRequest' || isReplyDue || isHumanPrompt ? undefined : 'unknown'
  const settled = settleAnswered(steps, isTyped ? typedAnswer(previous!) : previous?.answered ?? [], previous?.asked, asked, end)
  const { answered } = settled
  const isWaiting = settled.isWaiting && !isReplyDue && (isTyped || previous?.replied !== undefined)
  const acceptedAt = isHumanPrompt ? sourceAt : Date.parse(previous?.replied ?? '')
  const replied = isWaiting || hasOpenQuestion && !isSettlingReply && (isHumanPrompt || previous?.replied !== undefined)
    ? acceptedAt > displayAt ? new Date(acceptedAt).toISOString() : now : undefined
  let approval = earlier
  let approvalRevision = previous?.approvalRevision
  if (event === 'PermissionRequest') {
    approvalRevision = nextRevision(approvalRevision)
    if (approval === undefined) approval = steps.length
    // The command and its description the hook carried (#1798), already redacted by the reporter; none when it carried none.
    // A step line is shown at 120 characters (limitReport), so the description keeps its place and the command takes the room left.
    const description = cleanWords(input.approval_description, 40)
    const command = cleanWords(input.approval_command, Math.max(20, 119 - [...s.codexApprovalCommand('', description)].length))
    steps[approval] = `- [?] ${command === '' ? s.codexApprovalStep : s.codexApprovalCommand(command, description)}`
  }

  return {
    session, turn: turn ?? previous?.turn ?? null, state,
    title: previous?.title ?? s.codexTask,
    project: previous?.project ?? s.codexProject,
    ...(previous?.context === undefined ? {} : { context: previous.context }),
    ...(previous?.startedAt === undefined ? {} : { startedAt: previous.startedAt }),
    ...(previous?.titleSource === undefined ? {} : { titleSource: previous.titleSource }),
    ...(previous?.activity === undefined ? {} : { activity: previous.activity }),
    // The hook never reads the prompt, so reported steps remain unchanged here (#243).
    steps,
    ...(approval === undefined ? {} : { approval }),
    ...(asked === undefined ? {} : { asked }),
    ...(approvalRevision === undefined ? {} : { approvalRevision }),
    ...(askedRevision === undefined ? {} : { askedRevision }),
    ...(askedOptions === undefined ? {} : { askedOptions }),
    ...(isAskedOwn === undefined ? {} : { isAskedOwn }),
    ...(answered.length === 0 ? {} : { answered }),
    ...(previous?.kept === undefined ? {} : { kept: previous.kept }),
    updated: now,
    ...(event === 'SessionEnd' && state === 'ended' && input.daemon_end === true ? { isDaemonEnd: true as const } : {}),
    ...(replied === undefined ? {} : { replied }),
    ...(isBoardTurn ? { isBoardTurn: true } : {}),
    // A replayed event keeps the list as it was, so the replay changes no bytes.
    events: previous?.events?.includes(key) ? previous.events : [...(previous?.events ?? []), key].slice(-256),
    retiredTurns: [...(previous?.retiredTurns ?? []), ...(working && previous?.turn && previous.turn !== turn ? [previous.turn] : [])].slice(-128),
  }
}

// Explicit input remains limited to forty user steps. Internal lifecycle updates may
// additionally retain their separately owned lines, without dropping cache validation.
const reportSteps = (state: unknown, given: unknown, maximum: number): string[] => {
  if (!['working', 'waiting', 'done', 'ended'].includes(String(state))) throw new Error('INVALID_STATE')
  if (!Array.isArray(given) || given.length === 0) throw new Error('INVALID_STEPS')
  const invalid = (step: unknown): never => {
    let text: string
    try { text = typeof step === 'string' ? step : JSON.stringify(step) ?? String(step) } catch { text = '<unreadable>' }
    throw Object.assign(new Error('INVALID_STEP'), { code: 'INVALID_STEP', step: Array.from(text.replace(CONTROLS, ' ')).slice(0, 60).join('') })
  }
  const steps = given.map(step => {
    let text: string
    try { text = line(step) } catch { return invalid(step) }
    const item = /^(?:[-*+]|\d+[.)])\s+(.+)$/.exec(text)?.[1]
    if (item === undefined) return invalid(step)
    if (!item.startsWith('[')) return `- [ ] ${item}`
    const marked = /^\[([ xX~?>!\-])\]\s+(.+)$/.exec(item)
    if (marked === null) return invalid(step)
    return `- [${marked[1]!.toLowerCase()}] ${marked[2]}`
  })
  if (state === 'done' && steps.some(step => !/^- \[[x\-]\]/.test(step))) throw new Error('UNFINISHED_STEPS')
  if (steps.length <= maximum) return steps
  // Over the limit, a question for the user is never the step left out.
  let room = maximum - Math.min(maximum, steps.filter(step => step.startsWith('- [?]')).length)
  return steps.filter(step => step.startsWith('- [?]') || room-- > 0).slice(0, maximum)
}

export const validateCodexReport = (report: CodexReport, session: string): CodexReport => {
  if (report.session !== session) throw new Error('SESSION_CONFLICT')
  const owned = new Set([report.approval, report.asked, ...(report.answered ?? [])].filter((index): index is number =>
    index !== undefined && Number.isInteger(index) && index >= 0 && Array.isArray(report.steps) && index < report.steps.length))
  if (Array.isArray(report.steps) && report.steps.length > 40 + owned.size) throw new Error('INVALID_STEPS')
  const steps = reportSteps(report.state, report.steps, 40 + owned.size)
  const askedOptions = report.asked !== undefined && steps[report.asked]?.startsWith('- [?] ') ? givenOptions(report.askedOptions) : undefined
  const context = typeof report.context === 'string' && report.context.trim() !== '' ? line(report.context) : undefined
  const startedAt = typeof report.startedAt === 'number' && Number.isFinite(report.startedAt) ? report.startedAt : undefined
  const { askedOptions: _drop, context: _context, startedAt: _startedAt, titleSource: _titleSource, ...rest } = report
  return { ...rest, session: line(session), title: line(report.title), project: line(report.project),
    ...(context === undefined ? {} : { context }),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(report.titleSource === undefined ? {} : { titleSource: report.titleSource }),
    steps,
    ...(askedOptions === undefined ? {} : { askedOptions }) }
}

// `isReply`: a report of the agent's own, newer than all the board holds of the session. A plan list, or a report that
// started before the person's message, does not tell that a question it leaves out was answered (#2680).
export const codexReport = (previous: CodexReport | null, session: string, input: Record<string, unknown>, now: string, s: Strings, isReply = false): CodexReport => {
  if (previous !== null && previous.session !== session) throw new Error('SESSION_CONFLICT')
  const steps = reportSteps(input.state, input.steps, 40)
  let approval: number | undefined
  let asked: number | undefined
  for (const kind of ['approval', 'asked'] as const) {
    const index = previous?.[kind]
    const held = index === undefined ? undefined : previous?.steps[index]
    if (held === undefined || !/^- \[[?x]\] /.test(held)) continue
    const carried = steps.push(`- [x] ${held.slice(6)}`) - 1
    if (kind === 'approval') approval = carried
    else asked = carried
  }
  const title = line(input.title)
  const answered: number[] = []
  for (const index of (previous?.answered ?? []).slice(-5)) {
    const held = previous!.steps[index]
    if (held === undefined || steps.some(step => cutLine(step.slice(6)).text === held.slice(6))) continue
    const isOpen = held.startsWith('- [?] ')
    if (!isOpen && title !== previous!.title) continue
    // A list that is no reply proves no answer: its line stays open while there is room for it among the forty steps. A done
    // report holds no open line.
    if (isOpen && !isReply && (input.state === 'done' || steps.length >= 40)) continue
    answered.push(steps.push(isOpen && !isReply ? held : closedStep(held)) - 1)
  }
  const isWaiting = previous?.replied !== undefined && isAwaitingEnd(steps, answered)
  const context = typeof input.context === 'string' && input.context.trim() !== '' ? line(input.context) : previous?.context
  return {
    session: line(session), turn: previous?.turn ?? null,
    state: input.state as CodexReport['state'],
    title, project: input.project === undefined ? previous?.project ?? s.codexProject : line(input.project),
    ...(context === undefined ? {} : { context }),
    ...(previous?.startedAt === undefined ? {} : { startedAt: previous.startedAt }),
    steps, updated: now,
    ...(approval === undefined ? {} : { approval }),
    ...(asked === undefined ? {} : { asked }),
    ...(previous?.approvalRevision === undefined ? {} : { approvalRevision: previous.approvalRevision }),
    ...(previous?.askedRevision === undefined ? {} : { askedRevision: previous.askedRevision }),
    ...(asked !== undefined && previous?.isAskedOwn === true ? { isAskedOwn: true } : {}),
    ...(answered.length === 0 ? {} : { answered, kept: answered }),
    ...(isWaiting ? { replied: now } : {}),
    ...(previous?.isBoardTurn === true ? { isBoardTurn: true } : {}),
    events: previous?.events ?? [], retiredTurns: previous?.retiredTurns ?? [],
    ...(previous?.activity === undefined ? {} : { activity: previous.activity }),
  }
}

// Keep the full words available until the caller has saved them in the journal.
export const limitReport = <T extends CodexReport>(report: T): { report: T; entries: Omit<JournalEntry, 'at'>[]; cut: number } => {
  const short = (text: string): string => cutLine(text).text
  const title = short(report.title)
  const context = report.context === undefined ? undefined : short(report.context)
  const steps = report.steps.map(step => `${step.slice(0, 6)}${short(step.slice(6))}`)
  // Only a field that was shortened is journaled: the title once, and each cut step with
  // its task. Journaling every step of a cut title would flood the journal on each resend.
  const entries: Omit<JournalEntry, 'at'>[] = [
    ...(title !== report.title ? [{ project: report.project, task: report.title, step: report.title }] : []),
    ...report.steps.flatMap((step, index) => steps[index] !== step ? [{ project: report.project, task: report.title, step: step.slice(6) }] : []),
  ]
  return {
    report: { ...report, title, ...(context === undefined ? {} : { context }), steps }, entries,
    cut: Number(title !== report.title) + steps.filter((step, index) => step !== report.steps[index]).length,
  }
}

// A short alias is not ownership. Leave a peer alone only when its full native
// binding and digest agree; an unowned or contradictory alias still blocks writes.
const localBlockSpans = (lines: readonly string[], owner: string, agent: string, session?: string): BlockSpan[] | null => {
  const id = owner.slice(0, 8)
  const owned: BlockSpan[] = []
  for (const span of scanBlocks(lines).filter(span => span.session === id)) {
    const attrs = parseAttrs(lines[span.start] ?? '')
    // A withdrawal has no session to compare, so the owner digest itself must prove the marker's resume.
    if (attrs.owner === owner && attrs.agent === agent && (attrs.resume === undefined || (session === undefined ? sha256(`${agent}:${attrs.resume}`) === owner : attrs.resume === session))) {
      owned.push(span)
      continue
    }
    const isPeer = attrs.agent !== undefined && attrs.resume !== undefined && RESUME.test(attrs.resume)
      && attrs.owner !== owner && attrs.owner?.startsWith(id) === true
      && attrs.owner === sha256(`${attrs.agent}:${attrs.resume}`)
      && (session === undefined || attrs.agent !== agent || attrs.resume !== session)
    if (!isPeer) return null
  }
  return owned
}

// Validate character length and comment markers on UTF-8 strings before optional latin1 byte encoding (`codex-local`).
// A refused list is written as an empty one, so no reader reads choices from the question's words in its place.
const stepOptionsLine = (options: readonly string[] | undefined, encode: (value: string) => string = value => value): string => {
  if (options === undefined) return ''
  const valid = validOptions(options)
  if (valid === null) return NO_OPTIONS
  return `<!-- options=${escapeOptionsJson(valid.map(encode))} -->`
}

// A report's step lines. The step a PermissionRequest added, while it still waits, is followed by the native line.
const NATIVE_CODEX = '<!-- native=codex -->'
const stepLines = (report: CodexReport, owner: string, isAsking: boolean, nativeApproval = report.approval, encode: (value: string) => string = value => value): string[] =>
  report.steps.flatMap((step, index) => {
    const kind = index === report.approval ? 'approval' : index === report.asked ? 'asked' : undefined
    const revision = kind === 'approval' ? report.approvalRevision : kind === 'asked' ? report.askedRevision : undefined
    // Old caches remain tokenless until a genuinely new ask. Never invent closure evidence.
    const token = kind !== undefined && /^[1-9]\d*$/.test(revision ?? '')
      ? [`<!-- question=${sha256(`${owner}:${kind}`)}:${revision} -->`] : []
    const isNative = index === nativeApproval && (!isAsking || step.startsWith('- [?]'))
    const options = !isNative && index === report.asked && step.startsWith('- [?]')
      ? stepOptionsLine(report.askedOptions, encode)
      : ''
    return [step, ...(isNative ? [NATIVE_CODEX] : []), ...token, ...(options === '' ? [] : [options])]
  })

// A board completion is authoritative only for this exact owned task. Lifecycle
// metadata reads it under the existing board lock before reusing its session cache.
// Explicit task reports carry fresh intent and deliberately supersede this projection.
export const boardConfirmedReport = (text: string, previous: CodexReport, owner: string): CodexReport => {
  const lines = text.split(/\r?\n/)
  const spans = localBlockSpans(lines, owner, previous.agent ?? 'codex', previous.session)
  const span = spans?.[0]
  if (spans?.length !== 1 || span === undefined || !span.isClosed || span.state !== 'done') return previous
  const attrs = parseAttrs(lines[span.start] ?? '')
  if (attrs.owner !== owner || attrs.agent !== (previous.agent ?? 'codex')) return previous
  const at = Date.parse(attrs.updated ?? '')
  if (!Number.isFinite(at) || at < Date.parse(previous.updated)) return previous
  const steps = previous.steps.map(step => step.replace(/^(- \[)[ ~?>!](\] .*)$/, '$1x$2'))
  const actual = lines.slice(span.start + 1, typedFrom(lines, span) ?? span.end)
  const bodyStart = previous.context !== undefined ? 2 : 1
  const hasMatchingContext = previous.context === undefined || actual.length >= 2 && Object.values(STRINGS).some(one => one.contextNote(previous.context!) === actual[1])
  if (!hasMatchingContext || actual[0] !== `### ${previous.title}`) return previous
  const expectedSteps = stepLines({ ...previous, steps }, owner, false, previous.approval !== undefined && previous.steps[previous.approval]?.startsWith('- [?]') ? previous.approval : -1)
  if (actual.slice(bodyStart).join('\n') !== expectedSteps.join('\n')) return previous
  if (previous.state === 'done' && at === Date.parse(previous.updated) && JSON.stringify(steps) === JSON.stringify(previous.steps)) return previous
  return { ...previous, state: 'done', steps, updated: new Date(at).toISOString() }
}

// The OpenCode process an event ran under (#1595): the hook worker names its own parent, which is OpenCode, in
// AGENT_BOARD_HOOK_PARENT, and the board script adds this machine's host hash. Anything else is no claim.
export const hookParentClaim = (parent: string | undefined, host: string | null): AgentClaim | null => {
  const pid = Number(parent)
  return host === null || !Number.isSafeInteger(pid) || pid <= 1 ? null : agentClaimOf({ agentPid: pid, host })
}
// The process a block names (#1595). An OpenCode event that names none (the board's replay of a queued event, a command a
// person typed) keeps it, so a session whose OpenCode has quit is not reopened by a late or hand-made status.
// It is read from the block putCodexBlock writes: the one visible block this session owns, never a copy in a code example.
const localBlockAttrs = (text: string, owner: string, agent: string, session: string): Record<string, string> | null => {
  const lines = text.split('\n')
  const found = localBlockSpans(lines, owner, agent, session)
  const span = found?.length === 1 ? found[0] : undefined
  return span === undefined ? null : parseAttrs(lines[span.start] ?? '')
}
export const blockClaimOf = (text: string, owner: string, agent: string, session: string): AgentClaim | null => {
  const attrs = localBlockAttrs(text, owner, agent, session)
  return attrs === null ? null : agentClaimOf({ agentPid: Number(attrs.agentpid), ...(attrs.agentstarted === undefined ? {} : { agentStarted: Number(attrs.agentstarted) }), host: attrs.host })
}
export const blockHostOf = (text: string, owner: string, agent: string, session: string): string | null => {
  const host = localBlockAttrs(text, owner, agent, session)?.host
  return host !== undefined && HOST_HASH.test(host) ? host : null
}
// A record as this conversation's block tells it, for one the disk no longer holds: a computer that stops hard can leave a
// file it had just replaced full of zeros, cut off or empty. Without it every later report and event of the conversation
// failed for good. A fresh record in its place would put the hook's own line over the task's steps at the next event.
// null when the conversation has no block of its own that can be read whole. 'unclear' when it has one that cannot be taken
// over line for line: with a line in a code fence or a comment, or with more steps than a report may hold.
export const reportFromBlock = (text: string, owner: string, agent: LocalAgent, session: string): CodexReport | 'unclear' | null => {
  const lines = text.split(/\r?\n/)
  const found = localBlockSpans(lines, owner, agent, session)
  const span = found?.length === 1 ? found[0] : undefined
  if (span === undefined || !span.isClosed || !Number.isFinite(span.updated)) return null
  const seen = seenOf(lines)
  if (lines.slice(span.start, span.end).some((one, index) => one !== seen[span.start + index])) return 'unclear'
  const attrs = parseAttrs(lines[span.start] ?? '')
  const [heading = '', ...body] = lines.slice(span.start + 1, span.end)
  const report: CodexReport = {
    session, ...(agent === 'codex' ? {} : { agent }), turn: null, state: span.state, title: /^### (.+)$/.exec(heading)?.[1] ?? '', project: span.project, steps: [],
    updated: new Date(span.updated).toISOString(), events: [], retiredTurns: [],
    // The marker does not say whether a host stated the run or a hint guessed it, and a stated run with a parent has no block:
    // read as a guess, so the row keeps following its events and the host's next word still counts.
    ...(attrs.origin === 'run' ? { origin: 'run' as const, isWeak: true as const, ...(attrs.parent !== undefined && RESUME.test(attrs.parent) ? { parent: attrs.parent } : {}) } : {}),
    ...(attrs.endedby === 'daemon' ? { isDaemonEnd: true as const } : {}), ...(Number.isFinite(Date.parse(attrs.replied ?? '')) ? { replied: attrs.replied } : {}),
  }
  for (const one of body) {
    const last = report.steps.length - 1
    // Also a step somebody wrote by hand, in any form the board reads; the check below gives it the reporter's own form.
    if (/^[ \t]*[-*+]\s+\[[ xX~?>!-]\]\s/.test(one)) report.steps.push(one.replace(/^[ \t]+/, ''))
    else if (last < 0) {
      const context = Object.values(STRINGS).map(s => s.contextNote('')).find(start => one.startsWith(start))
      if (context !== undefined) report.context = one.slice(context.length)
    } else {
      const [kind, revision] = (QUESTION.exec(one)?.[1] ?? '').split(':')
      if (kind === sha256(`${owner}:asked`)) Object.assign(report, { asked: last, askedRevision: revision, isAskedOwn: false })
      else if (kind === sha256(`${owner}:approval`)) Object.assign(report, { approval: last, approvalRevision: revision })
      const options = one === NO_OPTIONS ? [] : optionsOf(one)
      if (last === report.asked && options !== null) report.askedOptions = options
    }
  }
  // The block does not say which lines the board holds itself (#2680). A closing question may be a reported line, so it counts
  // as one. A report has at most forty steps and comes first: a done line after them is an answered question, and the fortieth
  // line may be one, which leaves its place to the next question.
  const held = report.steps.flatMap((step, index) => index >= 39 && index !== report.asked && index !== report.approval && /^- \[[x?]\] /.test(step) ? [index] : [])
  const answered = held.filter(index => index >= 40 && report.steps[index]!.startsWith('- [x] '))
  Object.assign(report, held.length === 0 ? {} : { kept: held }, answered.length === 0 ? {} : { answered })
  // The check takes no finished task with an open line from an AI. An approval asked after it said `done` leaves the board's own
  // block just so, and that one is whole.
  const { state } = report
  try { return { ...validateCodexReport({ ...report, state: state === 'done' ? 'working' : state }, session), state } } catch { return 'unclear' }
}
export type AntigravityIdentity =
  | { kind: 'claim'; claim: AgentClaim }
  | { kind: 'host'; host: string }
  | { kind: 'clear' }

export const cleanAntigravityIdentity = (value: unknown): AntigravityIdentity | null | undefined => {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (raw.kind === 'clear') return { kind: 'clear' }
  if (raw.kind === 'host') return typeof raw.host === 'string' && HOST_HASH.test(raw.host) ? { kind: 'host', host: raw.host } : null
  if (raw.kind === 'claim' && typeof raw.claim === 'object' && raw.claim !== null && !Array.isArray(raw.claim)) {
    const claim = raw.claim as Record<string, unknown>
    const valid = agentClaimOf({
      agentPid: typeof claim.pid === 'number' ? claim.pid : undefined,
      agentStarted: typeof claim.started === 'number' ? claim.started : undefined,
      host: typeof claim.host === 'string' ? claim.host : undefined,
    })
    return valid === null ? null : { kind: 'claim', claim: valid }
  }
  return null
}

export const resolveAntigravityIdentity = (
  decision: AntigravityIdentity | undefined,
  named: AgentClaim | null,
  namedHost: string | null,
): { claim: AgentClaim | null; hostOnly: string | null } => {
  if (decision === undefined) return { claim: named, hostOnly: named === null ? namedHost : null }
  if (decision.kind === 'claim') return { claim: decision.claim, hostOnly: null }
  if (decision.kind === 'host') return { claim: null, hostOnly: decision.host }
  return { claim: null, hostOnly: null }
}
// The process a Codex block names after this event (#1092, M7). A SessionStart or UserPromptSubmit replaces the
// block's record with the one its own hook saw (`seen`): the Codex terminal its walk found, or null where the walk
// named none (Windows, macOS, the shared server), so a session that moved to the shared server is never judged by a
// process it no longer runs in. `seen` travels with the event when it waits in the pending queue, so a resume
// replayed by a later hook keeps the new window's process, not the old one (review of #1731, P1 1). An opening event
// with no `seen` (a raw event the board script never ran for) clears the record: the card then keeps the two-minute
// line, never a dead process's verdict. Every other event and a report keep what the block names.
export const codexClaimOf = ({ event, seen, named }: { event: string | undefined; seen: AgentClaim | null | undefined; named: AgentClaim | null }): AgentClaim | null =>
  event === 'SessionStart' || event === 'UserPromptSubmit' ? seen ?? null : named
// The record an event carried through the pending queue, validated again as any read of a file is: anything else is
// none. Only a Codex opening event the board script ran for carries the field.
export const seenClaimOf = (value: unknown): AgentClaim | null | undefined => {
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object') return null
  const one = value as { pid?: unknown; started?: unknown; host?: unknown }
  return agentClaimOf({ agentPid: Number(one.pid), ...(one.started === undefined ? {} : { agentStarted: Number(one.started) }), host: typeof one.host === 'string' ? one.host : undefined })
}
export const claimText = (claim: AgentClaim | null): string => claim === null ? '' : `${claim.pid}:${claim.started ?? ''}:${claim.host}`

// The full digest prevents an eight-character collision or a pasted block from acquiring ownership.
// `claim` is the OpenCode (#1595), Codex (#1092) or Linux Antigravity CLI (#1589) process the block names: only those blocks
// carry it, and only in progress.md. `hostOnly` marks a Windows `agy` CLI block. A caller that gives the file's bytes, one
// character each, gives `decode` too: the words they stand for. `isRebuilt`: the report's steps were read from this block
// (`reportFromBlock`), those of a typed task among them, so it is replaced whole.
export const putCodexBlock = (text: string, report: CodexReport, owner: string, isProjectChanged = false, contextLine?: string, encode: (value: string) => string = value => value, claim: AgentClaim | null = null, hostOnly: string | null = null, decode: (value: string) => string = value => value, isRebuilt = false): string => {
  if (!/^[a-f0-9]{64}$/.test(owner)) throw new Error('INVALID_OWNER')
  const id = owner.slice(0, 8)
  const agent = report.agent ?? 'codex'
  // The block id is a hash prefix; only the host's full id can match a live receiver.
  const resume = RESUME.test(report.session) ? ` resume=${report.session}` : ''
  // Only a run is marked: a person's session is the default, so its block stays as it was.
  const run = report.origin === 'run' ? ` origin=run${report.parent !== undefined && RESUME.test(report.parent) ? ` parent=${report.parent}` : ''}` : ''
  const replied = report.replied ? ` replied=${report.replied}` : ''
  const ended = agent === 'codex' && report.state === 'ended' && report.isDaemonEnd === true ? ' endedby=daemon' : ''
  const valid = agent === 'opencode' || agent === 'codex' || agent === 'antigravity' ? agentClaimOf(claim === null ? null : { agentPid: claim.pid, agentStarted: claim.started, host: claim.host }) : null
  const liveness = valid !== null
    ? ` agentpid=${valid.pid}${valid.started === undefined ? '' : ` agentstarted=${valid.started}`} host=${valid.host}`
    : agent === 'antigravity' && hostOnly !== null && HOST_HASH.test(hostOnly) ? ` host=${hostOnly}` : ''
  const marker = `<!-- auto session=${id} agent=${agent} source=${agent}-local owner=${owner} state=${report.state} updated=${report.updated}${replied}${resume}${run}${ended}${liveness} -->`
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const note = contextLine ?? (report.context === undefined ? undefined : STRINGS['zh-TW'].contextNote(report.context))
  const own = [marker, `### ${report.title}`, ...(note === undefined ? [] : [note]), ...stepLines(report, owner, true, report.approval, encode)], closing = `<!-- /auto session=${id} -->`
  const block = [...own, closing].join(eol)
  // Use the board's scanner: Markdown examples are not task ownership, and a
  // missing close must never reach past the next project or another agent's block.
  // Keep raw CR bytes in these lines so offsets preserve even mixed line endings.
  const lines = text.split('\n')
  const found = localBlockSpans(lines, owner, agent, report.session)
  if (found === null || found.length > 1) throw new Error('BLOCK_CONFLICT')
  const existing = found[0]
  // Append a section rather than reformat another writer's bytes.
  // A project already headed in the file gets the block at the end of that section, found the way
  // placeUnder finds it; only a project with no section gets a new heading at the end.
  const append = (text: string): string => {
    const all = text.split('\n')
    const section = sectionOfProject(all, report.project)
    // A section holding a block cut off before its closing marker would swallow a block put after it,
    // so such a project gets a section of its own at the end, as before.
    const inside = section === null ? [] : all.slice(section.heading + 1, section.end)
    const isCut = inside.filter(one => /^\s*<!-- auto\b/.test(one)).length !== inside.filter(one => /^\s*<!-- \/auto\b/.test(one)).length
    if (section === null || isCut) return `${text}${text && !text.endsWith('\n') ? eol : ''}${eol}## ${report.project}${eol}${block}${eol}`
    let at = section.end
    while (at > section.heading + 1 && all[at - 1]?.trim() === '') at -= 1
    const pos = Math.min(all.slice(0, at).reduce((total, one) => total + one.length + 1, 0), text.length)
    const before = text.slice(0, pos)
    // What follows is a blank line, the next heading or the end, so the one blank line put before the
    // block is all it adds besides itself, and dropCodexBlock takes that line back with it.
    return `${before}${before.endsWith('\n') ? '' : eol}${eol}${block}${eol}${text.slice(pos)}`
  }
  let next: string
  if (existing) {
    const attrs = parseAttrs(lines[existing.start] ?? '')
    if (attrs.owner !== owner || attrs.agent !== agent) throw new Error('BLOCK_CONFLICT')
    const last = existing.isClosed ? existing.end : existing.start
    const offset = (index: number): number => lines.slice(0, index).reduce((total, line) => total + line.length + 1, 0)
    const end = offset(last) + (lines[last] ?? '').replace(/\r$/, '').length
    // Only a report that changes the project moves the block (#246). Any other write keeps
    // its place, so a block someone moved, or a heading the parser reads differently, stays.
    const project = isProjectChanged ? parseProgress(`## ${existing.project}`)[0] : undefined
    // What a person typed below the agent's own lines stays where it is (#2865). It is looked for in the text as the board reads
    // it: in the file's bytes a wide space after `###` is no space. Both readings must find this same block, before and after.
    const words = !isRebuilt && existing.isClosed && lines.slice(existing.start, existing.end).filter(line => line.includes('###')).length > 1 ? decode(text) : null
    const read = words?.split('\n'), same = read === undefined ? undefined : localBlockSpans(read, owner, agent, report.session)?.[0]
    const from = read === undefined || same?.start !== existing.start || same.end !== existing.end ? null : typedFrom(read, same)
    // Compare names as the parser reads them: it drops a heading's trailing `#`.
    const isMoved = isProjectChanged && project?.name !== (parseProgress(`## ${report.project}`)[0]?.name ?? report.project)
    const written = (typed: string): string => isMoved ? append(text.slice(0, offset(existing.start)) + typed + text.slice(offset(last + 1)))
      : text.slice(0, offset(existing.start)) + own.join(eol) + eol + typed + closing + text.slice(end)
    next = written('')
    if (from !== null) {
      const kept = written(text.slice(offset(from), offset(existing.end))), isTyped = (line: number): boolean => line >= from && line < existing.end
      if (mayKeepTyped(text, isTyped, next, kept, true) && mayKeepTyped(decode(text), isTyped, decode(next), decode(kept))) next = kept
    }
  } else {
    next = append(text)
  }
  const visible = parseProgress(next).flatMap(project => project.tasks).filter(task => task.auto?.session === id && task.auto.agent === agent && (task.auto.resume ?? null) === (resume === '' ? null : report.session))
  if (visible.length !== 1) throw new Error('BLOCK_NOT_VISIBLE')
  return next
}

// A late proof that the session is a run with no parent (#2272): its block stays where it is and
// only its marker changes, to ` origin=run` with no parent, so the board counts it with the
// background runs. Every other byte, the block's own lines included, stays as it was.
export const markCodexRunBlock = (text: string, owner: string): string => {
  if (!/^[a-f0-9]{64}$/.test(owner)) return text
  const lines = text.split('\n')
  const spans = localBlockSpans(lines, owner, 'codex')
  const span = spans?.[0]
  if (spans?.length !== 1 || span === undefined) return text
  const line = lines[span.start] ?? ''
  const attrs = parseAttrs(line)
  if (attrs.owner !== owner || attrs.agent !== 'codex') return text
  const marked = runMarked(line)
  if (marked === line) return text
  lines[span.start] = marked
  return lines.join('\n')
}

// A block's marker line with ` origin=run` and no parent: the mark goes where putCodexBlock writes
// it, before the process attributes, else before the close. A line already marked so stays as it is.
export const runMarked = (line: string): string => {
  const attrs = parseAttrs(line)
  if (attrs.origin === 'run' && attrs.parent === undefined) return line
  // A marker may close right after its last value (`parent=aaaa1111-->`): a value ends before `-->`,
  // so the close is never taken with it.
  const bare = line.replace(/ (?:origin|parent)=(?:(?!-->)\S)+/g, '')
  return bare.replace(/( agentpid=| host=|\s*-->)/, ' origin=run$1')
}

export const dropCodexBlock = (text: string, owner: string): string => {
  if (!/^[a-f0-9]{64}$/.test(owner)) return text
  const lines = text.split('\n')
  const spans = localBlockSpans(lines, owner, 'codex')
  const span = spans?.[0]
  if (spans?.length !== 1 || span === undefined) return text
  const attrs = parseAttrs(lines[span.start] ?? '')
  if (attrs.owner !== owner || attrs.agent !== 'codex') return text
  // Like removeAutoBlock, an unfinished block loses only its marker. Slice the
  // raw span so mixed line endings and every other writer's bytes stay intact.
  const last = span.isClosed ? span.end : span.start
  const offset = (index: number): number => lines.slice(0, index).reduce((total, line) => total + line.length + 1, 0)
  // A block's own title sits right under its marker. A second `###` that a person wrote inside the block
  // reads as a hand-kept task (docs/FORMAT.md, Body), so it and every line after it up to the close stay;
  // only the run's marker, title, notes and steps and the close go.
  const kept = span.isClosed
    ? parseProgress(text).flatMap(project => project.tasks).map(task => task.line).filter(line => line > span.start + 1 && line < span.end).sort((a, b) => a - b)[0]
    : undefined
  if (kept !== undefined) return text.slice(0, offset(span.start)) + text.slice(offset(kept), offset(span.end)) + text.slice(offset(span.end + 1))
  // putCodexBlock opens a section of its own for a new block: when this block is all that section
  // holds, its heading and the blank line before it go too, so nothing of the withdrawn run is left.
  let first = span.start
  const next = lines.slice(last + 1).find(line => line.trim() !== '')
  if (first > 0 && PROJECT_HEADING.test(lines[first - 1] ?? '') && (next === undefined || PROJECT_HEADING.test(next))) {
    first -= 1
    if (first > 0 && (lines[first - 1] ?? '').trim() === '') first -= 1
  } else if (span.isClosed && first > 0 && (lines[first - 1] ?? '').trim() === '') {
    // A block put into a section that was already there came with one blank line before it. When a
    // blank line, a heading or the end follows the block, that line goes too, and the section is left
    // as it was.
    const following = lines[last + 1]
    if (following === undefined || following.trim() === '' || PROJECT_HEADING.test(following)) first -= 1
  }
  return text.slice(0, offset(first)) + text.slice(offset(last + 1))
}
