import { baseName } from './parse'
import type { Strings } from './i18n'
import { STRINGS } from './strings'
import type { ProgressMirror } from '../types'
import { boardRequestWords, deliveryRequestWords, HOST_TURN_KEYS, inboxTurnKey, isBoardRequest, RECEIPT_FOLDER_KEYS, RECEIPT_SESSION_KEYS } from './board-commands'

const BOARD_WORDS = boardRequestWords(Object.values(STRINGS))
// A delivered board message is not the person's reply, but the agent's answer to it is still work, so these words
// only keep the prompt from answering a question; they never make the whole turn a board lookup (isBoardTurn).
const DELIVERY_WORDS = deliveryRequestWords(Object.values(STRINGS))

// What another agent's hook handed over at the end of a turn or a session, saved by the
// reporter script as one file in the inbox (`<agent>-<prompt|turn|end>-<time>-<pid>.json`). Every
// agent names its fields its own way; this reads the ones they use.

export type AgentTurn = {
  agent: string
  event: 'prompt' | 'turn' | 'end'
  // The agent's own session id, and the 8-hex id its block goes by.
  session: string
  id: string
  cwd: string
  project: string
  prompt: string
  answer: string
  transcript: string
  isBoardRequest?: boolean
  // Optional host-provided turn identity, hashed before a receipt keeps it.
  turnKey?: string
  // When the turn ended, normalized to milliseconds from the reporter's file name.
  at?: number
}

// Inbox file names: agent, event, then anything. Lower-case letters, digits and dashes only.
const NAME = /^([a-z][a-z0-9]*)-(prompt|turn|end)-[\w.-]+\.json$/

export const isInboxFile = (name: string): boolean => NAME.test(name)

// Oldest first by source time; ties put a prompt before the turn and its end.
// The separate persisted binary turn/end order remains unchanged.
export const inboxOrder = (a: string, b: string): number => {
  const parts = (name: string): [number, number] => {
    const found = /^[a-z0-9]+-(prompt|turn|end)-(\d+)/.exec(name)
    return [inboxTime(name) ?? 0, found?.[1] === 'end' ? 2 : found?.[1] === 'turn' ? 1 : 0]
  }
  const [timeA, endA] = parts(a)
  const [timeB, endB] = parts(b)

  return timeA - timeB || endA - endB || a.localeCompare(b)
}

// Words sit a few levels down in every agent's payload. Another program writes the file, and
// one nested a hundred thousand deep would overflow the stack and leave the files taken with
// it unread, so the search stops well short of that.
const DEPTH_MAX = 32

const text = (value: unknown, depth = 0): string => {
  if (typeof value === 'string') return value
  if (depth >= DEPTH_MAX) return ''
  if (Array.isArray(value)) {
    for (let index = value.length - 1; index >= 0; index -= 1) {
      const found = text(value[index], depth + 1)
      if (found.trim() !== '') return found
    }
    return ''
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    for (const key of ['text', 'content', 'message']) {
      const found = text(record[key], depth + 1)
      if (found.trim() !== '') return found
    }
  }

  return ''
}

const first = (record: Record<string, unknown>, keys: readonly string[]): string => {
  for (const key of keys) {
    const found = text(record[key])
    if (found.trim() !== '') return found.trim()
  }

  return ''
}

// FNV-1a, so one agent session always maps to the same block id.
export const blockId = (agent: string, session: string): string => {
  let hash = 0x811c9dc5
  for (const char of `${agent}:${session}`) {
    hash ^= char.codePointAt(0) ?? 0
    hash = Math.imul(hash, 0x01000193) >>> 0
  }

  return hash.toString(16).padStart(8, '0')
}

// Hermes Agent's on_session_end comes after every turn; its on_session_finalize is the end.
const END_EVENTS = /^(?:session[-_]?end|sessionend|session\.deleted|on_session_finalize)$/i
export const PROMPT_EVENTS = /^(?:UserPromptSubmit|user_prompt_submit|beforeSubmitPrompt|BeforeAgent|pre_llm_call)$/i

const OPENCLAW_WORKSPACE = /[\\/]\.openclaw[\\/]workspace(?:-[^\\/]*)?[\\/]*$/

// One inbox file read; null when it is not JSON or names no session.
export const readTurn = (fileName: string, body: string): AgentTurn | null => {
  const name = NAME.exec(fileName)
  if (name === null) return null
  let parsed: unknown
  try {
    // Cursor on Windows starts its JSON with a byte-order mark.
    parsed = JSON.parse(body.replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  // Hermes Agent puts each event's own fields under `extra`.
  const extra = (parsed as Record<string, unknown>).extra
  const record = { ...(extra !== null && typeof extra === 'object' && !Array.isArray(extra) ? (extra as Record<string, unknown>) : {}), ...(parsed as Record<string, unknown>) }
  // Grok Build also runs Cursor's hooks; its camelCase fields say whose turn it really is.
  const agent = typeof record.hookEventName === 'string' && 'workspaceRoot' in record ? 'grok' : (name[1] ?? 'agent')
  const session = first(record, RECEIPT_SESSION_KEYS)
  if (session === '') return null
  const roots = record.workspace_roots
  const cwd = first(record, RECEIPT_FOLDER_KEYS) || (Array.isArray(roots) ? text(roots[0]) : '')
  const hookEvent = first(record, ['hook_event_name', 'hookEventName', 'event', 'type'])
  // Grok Build sends one more Stop as a session closes; it ends the session, it is no turn.
  const closing = typeof record.reason === 'string' && /^(?:channel_closed|shutdown)$/.test(record.reason)
  const event = name[2] === 'end' || END_EVENTS.test(hookEvent) || closing ? 'end' : name[2] === 'prompt' || PROMPT_EVENTS.test(hookEvent) ? 'prompt' : 'turn'
  const answer = event === 'prompt' ? '' : first(record, ['last_assistant_message', 'lastAssistantMessage', 'last-assistant-message', 'prompt_response', 'assistant_response', 'response', 'text'])
  const turnKey = typeof record.turn_key === 'string' && /^[0-9a-f]{64}$/.test(record.turn_key)
    ? record.turn_key : HOST_TURN_KEYS.map(key => inboxTurnKey(record[key])).find(key => key !== undefined)

  return {
    agent,
    event,
    session,
    id: blockId(agent, session),
    cwd,
    // OpenClaw's turns run in its own workspace folder, whose name says nothing. The name
    // becomes a `##` heading, so a folder name with a line break or a comment opening in it
    // cannot start a line or hide the lines after it. blocks.ts cleans a Claude session's
    // folder the same way, so both join one heading.
    project: OPENCLAW_WORKSPACE.test(cwd) ? 'OpenClaw' : baseName(cwd).replace(/<!--|-->/g, ' ').replace(/\s+/g, ' ').trim(),
    prompt: event === 'prompt' ? '' : first(record, ['prompt', 'user_prompt', 'user_message', 'input-messages', 'input_messages', 'last_user_message']),
    // Gemini CLI says this when the turn had no text.
    answer: event === 'prompt' || answer === '[no response text]' ? '' : answer,
    transcript: event === 'prompt' ? '' : first(record, ['transcript_path', 'transcriptPath']),
    at: inboxTime(fileName),
    ...(turnKey === undefined ? {} : { turnKey }),
    ...(event === 'prompt' && (record.board_request === true || record.delivery_request === true || isBoardRequest(record, [...BOARD_WORDS, ...DELIVERY_WORDS])) ? { isBoardRequest: true } : {}),
  }
}

// Shell reporters use Unix seconds; PowerShell uses milliseconds. Their current
// epochs differ by three digits. Normalize before comparing or persisting order.
const milliseconds = (time: number): number => time < 1e12 ? time * 1000 : time

// The time in an inbox file's name, in milliseconds, or undefined when it holds none.
export const inboxTime = (fileName: string): number | undefined => {
  const found = /^[a-z0-9]+-(?:prompt|turn|end)-(\d+)/.exec(fileName)

  const at = found === null ? NaN : Number(found[1])
  return Number.isSafeInteger(at) ? milliseconds(at) : undefined
}

export const QUESTION_KEEP_MS = 3 * 24 * 60 * 60 * 1000

export const isQuestionStale = (name: string, now: number): boolean => {
  const at = inboxTime(name)

  return at !== undefined && now - at > QUESTION_KEEP_MS
}

// v0.19.1 stored raw seconds or milliseconds, doubled with an end-event bit.
// Keep that bit while migrating old mirrors; otherwise an upgrade could replay
// an older seconds event over a newer, already stored seconds event.
export const normalizeTurnOrder = (order: unknown): number | undefined =>
  typeof order !== 'number' || !Number.isSafeInteger(order) || order < 0 ? undefined : milliseconds(Math.floor(order / 2)) * 2 + order % 2

// Where a turn falls in its session, as inboxOrder sorts files: by time, and in the same
// second a turn before its session's end (Codex writes both within one second).
export const turnOrder = (turn: Pick<AgentTurn, 'at' | 'event'>): number | undefined =>
  turn.at === undefined ? undefined : milliseconds(turn.at) * 2 + (turn.event === 'end' ? 1 : 0)

// Prompt receipts carry no prose. Equal or unknown clocks cannot prove that a
// question was answered after it was asked, and a foreign binding is never adopted.
export const answerAgentPrompt = (mirror: (ProgressMirror & { confirmedAt?: number }) | undefined, prompt: AgentTurn, now: number): ProgressMirror | null => {
  const order = turnOrder(prompt)
  if (prompt.event !== 'prompt' || prompt.isBoardRequest === true || mirror === undefined || order === undefined || !Number.isSafeInteger(order) || order <= 0 || !Number.isSafeInteger(now) || order > now * 2 || mirror.sessionId !== prompt.id || mirror.agent !== prompt.agent || mirror.resume !== prompt.session || !Array.isArray(mirror.tasks) || mirror.tasks.length === 0) return null
  // Completion overlays are resolved from the raw owner before prompt receipts.
  // A delayed pre-confirmation prompt must not resume work the person just ended.
  const confirmedAt = mirror.confirmedAt
  if (confirmedAt !== undefined && (!Number.isSafeInteger(confirmedAt) || confirmedAt <= 0 || confirmedAt > now)) return null
  const confirmation = confirmedAt === undefined ? -1 : confirmedAt * 2
  const known = (value: unknown): number => {
    const source = normalizeTurnOrder(value)
    return source !== undefined && Number.isSafeInteger(source) && source > 0 ? source : -1
  }
  const barrier = Math.max(known(mirror.turnOrder), known(mirror.promptOrder), confirmation)
  // A known session without a source clock is still unknown causality. Its
  // heartbeat/arrival time cannot prove that this prompt answered its question.
  if (barrier < 0 || order <= barrier) return null
  const at = prompt.at ?? now
  const updated = Math.min(at, now)
  const questions = mirror.tasks.filter(one => one.waiting === 'you' && one.status !== 'completed')
  return {
    ...mirror, state: 'working', updated, promptOrder: order,
    replied: questions.length > 0 ? updated : undefined,
    promptQuestion: mirror.replied !== undefined ? mirror.promptQuestion
      : questions.length > 0 && prompt.turnKey !== undefined ? { order, turnKey: prompt.turnKey, state: mirror.state, autoAsk: mirror.autoAsk, tasks: questions } : null,
  }
}

// Reclassify a provisional reply only with proof that this is the very same
// turn. An unrelated board lookup cannot undo a real chat reply.
export const restoreAgentBoardQuestion = (mirror: ProgressMirror, turn: AgentTurn, now: number): ProgressMirror | null => {
  const question = mirror.promptQuestion
  const order = turnOrder(turn)
  if (!isBoardTurn(turn) || question?.turnKey === undefined || turn.turnKey !== question.turnKey || mirror.sessionId !== turn.id || mirror.agent !== turn.agent || mirror.resume !== turn.session || question.order !== normalizeTurnOrder(mirror.promptOrder) || order === undefined || !Number.isSafeInteger(order) || order > now * 2 || order <= question.order || order <= (normalizeTurnOrder(mirror.turnOrder) ?? -1) || order <= (mirror.confirmedAt ?? 0) * 2) return null
  if (!question.tasks.every(old => mirror.tasks.some(one => JSON.stringify(one) === JSON.stringify(old)))) return null
  return { ...mirror, state: question.state, autoAsk: question.autoAsk, updated: now, turnOrder: order, promptQuestion: null, replied: undefined }
}

// Separate immutable receipts survive an older summarizer replacing its raw mirror.
// They retain binding and source time only, never the user's new prompt.
export type AgentPromptReceipt = { id: string; agent: string; session: string; at: number; updated: number; turnKey?: string }

export const withAgentPrompts = (mirror: ProgressMirror | undefined, values: readonly unknown[], now: number): ProgressMirror | undefined => {
  const receipts = values.filter((value): value is AgentPromptReceipt => {
    if (value === null || typeof value !== 'object') return false
    const one = value as Partial<AgentPromptReceipt>
    return typeof one.id === 'string' && typeof one.agent === 'string' && typeof one.session === 'string' && typeof one.at === 'number' && Number.isSafeInteger(one.at) && typeof one.updated === 'number' && Number.isSafeInteger(one.updated) && one.updated <= now
      && (one.turnKey === undefined || typeof one.turnKey === 'string' && /^[0-9a-f]{64}$/.test(one.turnKey))
  }).sort((a, b) => a.at - b.at || a.updated - b.updated)
  let result = mirror
  for (const one of receipts) {
    result = answerAgentPrompt(result, { ...one, event: 'prompt', cwd: '', project: '', prompt: '', answer: '', transcript: '' }, one.updated) ?? result
  }
  return result
}

// One line of a session log as a speaker and their words. Grok Build's log is ACP updates,
// which stream a message in chunks.
type LogEntry = { role: string; words: string; isChunk: boolean }

const logEntry = (line: string): LogEntry | null => {
  let entry: unknown
  try {
    entry = JSON.parse(line)
  } catch {
    return null
  }
  if (entry === null || typeof entry !== 'object') return null
  const record = entry as Record<string, unknown>
  const params = record.params as Record<string, unknown> | undefined
  const update = params?.update as Record<string, unknown> | undefined
  if (update !== undefined && typeof update.sessionUpdate === 'string') {
    const kind = /^(user|agent)_message_chunk$/.exec(update.sessionUpdate)
    const content = update.content as Record<string, unknown> | undefined
    return kind === null ? null : { role: kind[1] === 'user' ? 'user' : 'assistant', words: text(content?.text), isChunk: true }
  }
  const inner = (record.message ?? record.payload ?? record) as Record<string, unknown>
  const role = String(inner.role ?? record.role ?? record.type ?? '')

  return { role, words: text(inner.content ?? inner.text ?? record.content ?? record.text), isChunk: false }
}

// The end of a session log, as text the model can read: the last assistant and user words
// it can find in JSON lines, else, for a log written as plain text, the raw tail. A JSON
// file with no words in it is no log (a key file, a config), so none of it goes to the model.
// Only the end of a log is read: a long Codex rollout runs to tens of megabytes, and the last
// exchange is all that is wanted.
export const LOG_TAIL = 256 * 1024

export const transcriptTail = (log: string, limit = 3000, isText = false): { prompt: string; answer: string } => {
  const tail = log.length > LOG_TAIL ? log.slice(log.indexOf('\n', log.length - LOG_TAIL) + 1) : log
  const lines = tail.split(/\r?\n/).filter(line => line.trim() !== '')
  // Chunks of one message, one after another, read as the whole message.
  const entries: LogEntry[] = []
  for (const line of lines) {
    const entry = logEntry(line)
    if (entry === null) continue
    const last = entries.at(-1)
    if (entry.isChunk && last !== undefined && last.isChunk && last.role === entry.role) entries[entries.length - 1] = { ...last, words: last.words + entry.words }
    else entries.push(entry)
  }
  let prompt = ''
  let answer = ''
  for (let index = entries.length - 1; index >= 0 && (prompt === '' || answer === ''); index -= 1) {
    const { role, words: raw } = entries[index] ?? { role: '', words: '' }
    const words = raw.trim()
    if (words === '') continue
    if (answer === '' && /assistant|model|agent/i.test(role)) answer = words
    else if (prompt === '' && /user|human/i.test(role) && answer !== '') prompt = words
  }
  if (answer === '' && isText) answer = lines.slice(-20).join('\n')

  return { prompt: prompt.slice(-1200), answer: answer.slice(-limit) }
}

// Cursor writes its session logs as plain text, in its agent-transcripts folder; every other
// agent's are JSON. Any other text file an inbox file names (a list of recovery codes) is
// not read out raw.
export const isTextLog = (path: string): boolean => /[\\/]agent-transcripts[\\/][^\\/]+\.txt$/i.test(path)

// A session log the pane may open: the path comes from a file anyone on the machine can drop
// into the inbox, so only the kinds agents write their logs in (JSON lines; Cursor's are
// text; older Gemini CLI writes chats/session-*.json), never a key, an env file or another
// JSON file such as ~/.claude/.credentials.json or ~/.gemini/oauth_creds.json, and no
// climbing out of a folder. A JSON file that holds no conversation gives the model nothing,
// and only Cursor's own transcripts are read out as raw text (transcriptTail, isTextLog).
export const isTranscriptPath = (path: string): boolean =>
  (/\.(?:jsonl|txt)$/i.test(path) || /[\\/]chats[\\/][^\\/]+\.json$/i.test(path)) && !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(path)

// How much of a turn a stored mirror keeps: the end of the last reply (what the next turn is
// compared with) and the start of the first request (what the model names the work from).
export const ANSWER_KEEP = 3000
export const PROMPT_KEEP = 1200

export const answerKey = (answer: string): string => answer.trim().slice(-ANSWER_KEEP)

export const promptKey = (prompt: string): string => prompt.trim().slice(0, PROMPT_KEEP)

// Of one agent session's files in a drain, the turns worth a model call: the last `keep`
// turns. A burst of older ones (a pane closed for a day) only moves the bookkeeping on, so
// one drain never makes dozens of calls.
export const turnsToDigest = (turns: readonly AgentTurn[], keep = 2): Set<number> => {
  const indexes = turns.flatMap((turn, index) => (turn.event === 'turn' ? [index] : []))

  return new Set(indexes.slice(-keep))
}

// The inbox files already taken, by name, each stamped `<session>:<time>`: three days of
// them, at most the newest `max`, so the record stays small however busy the agents are.
export const keepInboxDone = (done: Readonly<Record<string, string>>, now: number, max = 2000): Record<string, string> => {
  const at = (stamp: string): number => Number(stamp.split(':')[1] ?? 0)
  const recent = Object.entries(done).filter(([, stamp]) => now - at(stamp) < 3 * 24 * 60 * 60 * 1000)

  return Object.fromEntries(recent.sort((a, b) => at(b[1]) - at(a[1])).slice(0, max))
}

// A file one session took for itself by renaming it:
// `<inbox name>.<session>-<when, base 36>-<attempt>.taking`. Another session's rename of the
// same file fails, so one session at a time reads it. It stays taken until what it reports is
// on the board: a file whose session closed half-way, or whose turn the board or the model
// could not take, is taken again once CLAIM_MS have passed, and set aside as
// `<inbox name>.failed` after MAX_TRIES attempts, kept rather than deleted.
// A file set aside by 0.23.x's question hold is taken once more after upgrading.
export const CLAIM_MS = 15 * 60 * 1000
export const MAX_TRIES = 8
export const RETAKE_TRY = MAX_TRIES + 1
// At most five held turns wait at once, so summaries do not queue past CLAIM_MS.
export const RETAKE_PER_LOOK = 5

export const takenName = (name: string, session: string, at: number, attempt = 1): string =>
  `${name}.${session.replace(/\W/g, '') || 'x'}-${Math.max(0, Math.floor(at)).toString(36)}-${attempt}.taking`

export type Claim = { name: string; at: number | null; attempt: number }

// What a taken file's name says. A name from before claims carried their time
// (`<inbox name>.<session>.taking`) has none.
export const readClaim = (file: string): Claim | null => {
  const found = /^(.+\.json)\.([\w-]+?)(?:-([0-9a-z]+)-(\d+))?\.taking$/.exec(file)
  if (found === null || !isInboxFile(found[1] ?? '')) return null
  const at = found[3] === undefined ? null : parseInt(found[3], 36)

  return { name: found[1] ?? '', at, attempt: found[4] === undefined ? 1 : Math.max(1, Number(found[4])) }
}

export const isTakenFile = (name: string): boolean => readClaim(name) !== null

export const failedName = (name: string): string => `${name}.failed`

// A turn taken once more and failing again is set aside under a name no look takes again.
export const retakenFailedName = (name: string): string => `${name}.retaken.failed`

export const QUESTION_HOLD = 'QUESTION_RETENTION_FAILED'

export const setAsideOf = (file: string): string | null => {
  const name = file.endsWith('.failed') ? file.slice(0, -'.failed'.length) : ''

  return isInboxFile(name) ? name : null
}

export const isQuestionHold = (note: string | undefined): boolean => {
  const fields = note?.split(':') ?? []

  return /^-?\d+$/.test(fields[0] ?? '') && Number(fields[0]) <= MAX_TRIES && /^-?\d+$/.test(fields[1] ?? '') && fields.slice(2).join(':') === QUESTION_HOLD
}

// What a session does with a file another look left taken: leave it to the session that may
// still be on it, take it again, or set it aside. A claim without a time goes by the file's
// own time and a day, the wait the older sweep gave it.
export const claimAction = (claim: Claim, mtimeMs: number, now: number): 'leave' | 'retake' | 'setAside' => {
  const isLeft = claim.at === null ? now - mtimeMs > 24 * 60 * 60 * 1000 : now - claim.at > CLAIM_MS
  if (!isLeft) return 'leave'

  return claim.attempt >= MAX_TRIES ? 'setAside' : 'retake'
}

// Why the files the board could not take are still in the inbox, by inbox name: `<attempt>:<time>:<why>`.
// The newest `max` are kept.
export const keepInboxFailed = (failed: Readonly<Record<string, string>>, max = 200): Record<string, string> => {
  const at = (note: string): number => Number(note.split(':')[1] ?? 0)

  return Object.fromEntries(Object.entries(failed).sort((a, b) => at(b[1]) - at(a[1])).slice(0, max))
}

// An agent can pick the board skill from plain words ("where do things stand?"), and then only
// the reply tells. The skill asks for the board first and one sentence on what needs the
// person after it; work done in the same turn is told before the board, or as more than a
// sentence after it.
// Each count takes all its digits and each gap stops at the next mark, and only a short line is
// tried: another agent writes the reply, and a long line of marks or digits with no ✓ at the
// end must not keep the inbox busy.
// The marks before the counts are ⚠ and ◐ since #2270; a board shown before then has ● and ▸.
// ⚠ and ◐ also lead an agent's own report (`⚠ 2 waiting for approval  ◐ 1 in progress on staging …`),
// so a count line with them must be the whole line the board prints, in one language: its title,
// each mark with its count and word, the queued count after the waiting one, and nothing else.
const OLD_COUNTS = /●\s*\d+(?!\d)[^\n▸]*▸\s*\d+(?!\d)[^\n⚑]*⚑\s*\d+(?!\d)[^\n✓]*✓\s*\d+/
// The board's own text holds no control character but tab and line feed (a carriage return only
// before a line feed). Any other, such as the ESC of a color code, an 8-bit CSI or a lone carriage
// return, is the agent's own (#2270): rounds 4 to 9 each found a way one could hide work beside
// the board.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/
// Text a terminal does not show: default-ignorable and other format characters, and the blank
// braille cell.
const UNSEEN = /[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800]/u
const escapeWords = (words: string): string => words.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const COUNT_SLOT = 987654321
const MARK_COUNTS = Object.values(STRINGS).map(s => {
  const [title, waiting, active, due, today] = [s.paneTitle, s.countWaiting, s.countActive, s.countDue, s.countToday].map(escapeWords)
  const queued = escapeWords(s.boardQueuedCount(COUNT_SLOT)).replace(String(COUNT_SLOT), '\\d+')

  return new RegExp(`^\\s*(?:${title}\\s+)?⚠\\s*\\d+\\s+${waiting}(?:\\s+◌\\s*${queued})?\\s+◐\\s*\\d+\\s+${active}\\s+⚑\\s*\\d+\\s+${due}\\s+✓\\s*\\d+\\s+${today}\\s*$`)
})
// Agents put the board's title in bold, and write ⚠ with the sign that asks for its color picture (U+FE0F): the line
// is still the one the board prints (#2377).
const unstyled = (line: string): string => line.replace(/\*\*|[\ufe0e\ufe0f]/g, '')
// The line is read into text once, however many forms are tried on it.
const isCountLine = (line: string): boolean => {
  const text = unstyled(`${line}`)

  return OLD_COUNTS.test(text) || MARK_COUNTS.some(counts => counts.test(text))
}
const COUNTS_MAX = 400

// What boardText and chatText print below the count line, by its form (#2376): a line is the board's only where the
// board prints such a line, not whenever it has an indent. The board's own words are compared whole, in any of its
// languages, with every number in them read as one sign.
const anyNumber = (line: string): string => line.replace(/\d+/g, '#')
const wordsOf = (words: (s: Strings) => string[]): ReadonlySet<string> => new Set(Object.values(STRINGS).flatMap(words).map(anyNumber))
// At the left edge, with nothing of their own below them.
const BOARD_LINES = wordsOf(s => {
  const cut = [s.progressIncomplete(1), s.progressIncomplete(2)]

  return [
    s.nothingForYou, s.empty, s.boardNoAgents, s.sharedLockTerminal, s.hiddenCount(2), s.stoppedAsking(2), s.canArchive(1), s.canArchive(2),
    ...cut, s.journalFailed, ...cut.map(words => `${words} · ${s.journalFailed}`),
  ]
})
// At the left edge too, with entries below them: the headings (with ● and ◐ where a board from before #2270 has them)
// and the counts of a folded or open shelf.
const BOARD_HEADS = wordsOf(s => [
  ...[s.boardQueuedCount(2), s.groupOlderCount(2), s.groupWaitOthersCount(2), s.idleCount(2), s.stoppedCount(2), `${s.sectionRecent} (2)`].flatMap(shelf => [shelf, `${shelf} · --all`]),
  s.sectionRecent, `${s.sectionQuestionReminders} (2)`, `${s.sectionOlderQuestions} (2)`, `⚑ ${s.sectionDue}`, `⊗ ${s.pgNeeds}`,
  ...[s.sectionWaiting, s.sectionOlderQuestions, s.sectionQuestionReminders].flatMap(words => [`⚠ ${words}`, `● ${words}`]),
  `● ${s.mostNeeded}`, ...[s.boardInbox, s.chatPendingReports].flatMap(words => [`● ${words}`, `◐ ${words}`]),
  ...['', s.justNow, s.yesterday, s.minutesAgo(2), s.hoursAgo(2), s.daysAgo(1), s.daysAgo(2)].map(when => s.backgroundRuns(2, when)),
])
// What is below an entry: nothing, one line of a report, a question after the kind of answer it wants, a task's status
// and then its steps, or questions as they were asked.
type BoardBelow = 'nothing' | 'report' | 'ask' | 'task' | 'questions'
// What is below the entries of each heading. An open shelf has a task's status on the board and its questions in a chat.
const HEADS_BELOW: ReadonlyArray<readonly [ReadonlySet<string>, BoardBelow | 'shelf']> = [
  [wordsOf(s => [`⚑ ${s.sectionDue}`]), 'nothing'],
  [wordsOf(s => [s.boardInbox, s.chatPendingReports].flatMap(words => [`● ${words}`, `◐ ${words}`])), 'report'],
  [wordsOf(s => [s.idleCount(2), s.stoppedCount(2)]), 'shelf'],
  [wordsOf(s => [s.sectionRecent, `${s.sectionQuestionReminders} (2)`, `${s.sectionOlderQuestions} (2)`]), 'questions'],
]
// How many entries a section left out, the last of its lines; and how many the whole chat board did, the last line it prints.
const SECTION_COUNTS = wordsOf(s => [s.groupMore(2), s.hiddenCount(2)])
const CHAT_MORE = wordsOf(s => [s.chatMore(2)])
// A task done today, in the weekly report's words: `✓ <project> · <task>: <steps>`, or cut before the colon. An agent
// tells its own work with ✓ too, so these are the board's only as its last lines, in one piece.
const DONE_LINE = /^✓ \S.* · .*(?:: \S|：\S|…$)/
const isDoneLine = (line: string): boolean => DONE_LINE.test(line) || line.startsWith('✓ ') && isCut(line)
const anyOf = (words: (s: Strings) => string[]): string => Object.values(STRINGS).flatMap(words).map(one => escapeWords(anyNumber(one))).join('|')
// A task of the chat board, its numbers read as one sign: `▸ <project> › <task> …`, or one name when the task is called
// as its project is, then when it is due, that it was answered, its next step and its runs.
const TASK_WORDS = anyOf(s => [s.overdue(1), s.overdue(2), s.dueToday, s.daysLeft(1), s.daysLeft(2), s.answeredWaiting])
const TASK_STARTS = anyOf(s => [s.futureTime(''), s.runsLine(1, '\n', ''), s.runsLine(2, '\n', '')].map(words => words.split('\n')[0] ?? ''))
const CHAT_TASK = new RegExp(`^[▸⚑] (?:\\S.* › \\S|(\\S.*?)(?:$| · (?:(?:${TASK_WORDS})(?=$| · | — )|${TASK_STARTS})| — (?:${anyOf(s => [s.reportNext('')])})))`)
const ONE_NAME = /^[\w.~-]+$/
// Another agent's turn on the chat board. Its one detail is the last line of that agent's report, a list item or not.
const CHAT_REPORT = new RegExp(`^ {2}\\S.* · (?:${anyOf(s => [s.chatReportTime(''), s.chatReportTime('0').replace('0', '')])})`)
const ENTRY = /^ {2}\S/
const DETAIL = /^ {4}\S/
const STEP = /^ {4}[✓▸○●◐!–] /
const BULLET = /^[ \t]*[-*+•◦‣]\s/
// Every mark agents write a list with, the check marks and the Chinese `1、` among them (#2471).
const LIST_ITEM = /^[ \t]*(?:(?:[-*+•◦‣·–—✓✔☑]|\d+[.)])\s|✅|\d+、)/m
const isListed = (line: string): boolean => LIST_ITEM.test(line) || BULLET.test(line)
// A line cut to the board's width, which is 80 columns for an agent's tool, where a name can end before what follows it.
const isCut = (line: string): boolean => line.endsWith('…') && weight(line) >= 70
// The longest line either prints: a chat line, where no character takes less than one column.
const BOARD_COLUMNS = 200
// The most lines a task has before its steps: its status, its messages, its runs and what it is about. A task's open
// questions have no such limit on the board, but past this many lines a report told under it is the likelier reading.
const DETAILS_MAX = 5

// What a line of the board is, by itself and by the one above it, or null for a line that is not the board's. `edge`
// is a blank line or one at the left edge, with nothing of its own below it; `over` is a blank one after the last part.
type BoardPart = 'edge' | 'head' | 'task' | 'entry' | 'detail' | 'count' | 'done' | 'over'
const belowHead = (head: string): BoardBelow | 'shelf' => (head.startsWith('▸ ') ? 'task' : HEADS_BELOW.find(([heads]) => heads.has(anyNumber(head)))?.[1] ?? 'ask')
// What is below one entry. A question that another agent asked in its turn has no task, and is in its own words; and on
// an open shelf the board has the project and the task on two lines, a chat on one.
const belowEntry = (entry: string, section: BoardBelow | 'shelf', above: BoardPart): BoardBelow => {
  const hasTask = entry.includes(' › ')
  if (section === 'shelf') return hasTask && above !== 'entry' ? 'questions' : 'task'
  if (section === 'report') return CHAT_REPORT.test(entry) ? 'report' : 'nothing'

  return section === 'ask' && !hasTask ? 'questions' : section
}

const boardPart = (lines: readonly string[], at: number, above: BoardPart, section: BoardBelow | 'shelf', names: ReadonlySet<string>): BoardPart | null => {
  const line = unstyled(lines[at] ?? '').trimEnd()
  if (line === '') return above === 'done' || above === 'over' ? 'over' : 'edge'
  if ([...line].length > BOARD_COLUMNS || /^\s*(?:```|~~~)/.test(line) || above === 'over') return null
  if (above === 'done') return isDoneLine(line.trim()) ? 'done' : null
  if (DETAIL.test(line)) {
    return above === 'entry' || above === 'detail' || above === 'task' ? 'detail' : null
  }
  const below = lines[at + 1] ?? ''
  const isTitleBelow = ENTRY.test(below) && DETAIL.test(lines[at + 2] ?? '')
  if (ENTRY.test(line)) {
    const words = line.trim()
    // The chat board's list of what was done today has no heading, only a blank line above it.
    if (above === 'edge') return isDoneLine(words) && (lines[at - 1] ?? '').trim() === '' ? 'done' : null
    if (above === 'task') return null
    if (SECTION_COUNTS.has(anyNumber(words))) return 'count'
    if (above === 'count') return null
    // An entry names its project, or is a project over its first task on an open shelf, or has its details below it: a
    // task's status comes before its steps, and another agent's report can read like one.
    const isNamed = / › | · [^:]*: /.test(words) || isCut(line)

    const isTask = section === 'task' || section === 'shelf'

    return isNamed || isTask && isTitleBelow || DETAIL.test(below) && !(isTask && STEP.test(below)) ? 'entry' : null
  }
  if (/^\s/.test(line)) return null
  if (isDoneLine(line)) return 'done'
  if (BOARD_LINES.has(anyNumber(line))) return 'edge'
  if (BOARD_HEADS.has(anyNumber(line)) || line.startsWith('▸ ') && isTitleBelow) return 'head'
  if (/^[▸⚑] /.test(line) && isCut(line)) return 'task'
  const words = anyNumber(line)
  const task = CHAT_TASK.exec(words)
  if (task === null) return null
  const name = task[1]

  // A name with nothing after it could be what the agent did: it is the board's when it is one word, or an entry has it.
  return name === undefined || names.has(name) || !DONE_WORDS.test(name) && (ONE_NAME.test(name) || name.length + 2 < words.length) ? 'task' : null
}

// The first line after the board that starts below its count line.
const boardEnd = (lines: readonly string[], from: number): number => {
  // The count line counts steps and the list of what was done today has one line for a task, so it has no more lines.
  const today = Number(/✓\s*(\d+)/.exec(unstyled(lines[from - 1] ?? ''))?.[1] ?? 0)
  const names = new Set<string>()
  let above: BoardPart = 'edge'
  let section: BoardBelow | 'shelf' = 'ask'
  let under: BoardBelow = 'ask'
  let details = 0
  let done = 0
  // A name, a question as it was asked and what a task is about are the words of a person or an agent, so the board can
  // print a line there that reads like a list item. An agent's own list can stand there too: it is the board's only
  // alone, with more of the board below it. `unsure` is the first such line with nothing sure since, `listed` the last.
  let unsure = -1
  let listed = -1
  let at = from
  for (; at < lines.length; at += 1) {
    const line = unstyled(lines[at] ?? '').trimEnd()
    const part = boardPart(lines, at, above, section, names)
    if (part === null) {
      if (CHAT_MORE.has(anyNumber(line))) unsure = -1
      break
    }
    if (part === 'head') section = belowHead(line)
    if (part === 'task') section = under = 'ask'
    if (part === 'entry') {
      under = belowEntry(line, section, above)
      names.add(anyNumber(line).trim().split(/ [·›] /)[0] ?? '')
    }
    const isStep = part === 'detail' && under === 'task' && STEP.test(line)
    // A report is one line, and nothing but steps follows a step.
    const isAfterStep = under === 'task' && STEP.test(unstyled(lines[at - 1] ?? ''))
    if (part === 'detail' && (under === 'nothing' || under === 'report' && above !== 'entry' || isAfterStep && !isStep)) break
    // A report's last line is a list item as often as not, and a task's title can start with a number.
    const isOwn = part === 'detail' ? isStep || under === 'report' : part !== 'entry' || !BULLET.test(line) && DETAIL.test(lines[at + 1] ?? '')
    if (!isOwn && isListed(line)) {
      const canBeListed = part === 'entry' || under === 'questions' || under === 'task' && above === 'detail'
      if (!canBeListed || listed === at - 1) break
      listed = at
      if (unsure < 0) unsure = at
    } else if (isStep || part !== 'detail' && part !== 'entry' && line !== '') unsure = -1
    // More lines under one entry than the board prints there are a report told under it, from the first of them on.
    details = part === 'detail' ? details + (isStep ? 0 : 1) : 0
    if (details > DETAILS_MAX) {
      at -= DETAILS_MAX
      break
    }
    if (part === 'done') done += 1
    if (done > today) {
      at -= done - 1
      break
    }
    above = part
  }

  return unsure < 0 ? at : Math.min(unsure, at)
}
const BOARD_LEAD = 40
const BOARD_ASIDE = 160
const BOARD_LINK = /https?:\/\/(?:127\.0\.0\.1|localhost):\d{1,5}\/\?t=[\w-]{1,64}/g
const BOARD_ADDRESS = new Set(Object.values(STRINGS).map(s => s.serveAt('').trim()))
// A CJK character says about as much as two Latin ones.
const weight = (text: string): number => [...text.trim()].reduce((sum, char) => sum + (/[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(char) ? 2 : 1), 0)

// Before the board, only a short line that leads into it: words that point at the board, then
// a colon ("Here is where things stand:", 「目前所有專案的進度：」). Anything else told there,
// however short, is work: a look taken for work leaves a block the person sees and archives,
// while work taken for a look is dropped without a word. 目前 and 現在 also open a report
// told with no comma (「目前已修好 429 看板如下：」), so a lead holding a word for work done is
// work. 了 stays whole there: after any verb it says something was done (改了, 跑了), and
// narrowing it to 好了 and 完成了 would drop that turn's work to spare a block. An English lead
// can say so too (`Status: fixed 429:`); `updated` is left out, since it names a board
// (`Here's the updated board:`) as often as it reports work.
const LEAD_WORDS = /^(?:here\b|below\b|this is\b|where\b|current\b|progress\b|status\b|summary\b|(?:the )?(?:agent )?board\b|以下|下面|目前|這是|这是|現在|现在|進度|进度|看板)/i
const DONE_WORDS = /[已了]|完成|修好|加好|改好|做好|\b(?:fixed|added|changed|merged|removed|wrote|ran)\b/i

const isLeadIn = (text: string): boolean => {
  const lead = text.replace(/[*_]/g, '').trim()

  return lead === '' || (weight(lead) <= BOARD_LEAD && LEAD_WORDS.test(lead) && /^[^\n,，、;；.。!！?？—–]*[:：]$/.test(lead) && !/\s-\s/.test(lead) && !DONE_WORDS.test(lead))
}

const readsAsBoard = (answer: string): boolean => {
  // The line that gives the board page's address (`--serve`) goes with the board, after it or inside the code block
  // the board is shown in. From any other line only the address goes, so what the line tells is still read (#2377).
  const lines = answer.split('\n').flatMap(line => {
    const rest = line.replace(BOARD_LINK, '')

    return rest !== line && (BOARD_ADDRESS.has(rest.trim()) || isLeadIn(rest)) ? [] : [rest]
  })
  const at = lines.findIndex(line => line.length <= COUNTS_MAX && isCountLine(line))
  if (at < 0) return false
  let end = boardEnd(lines, at + 1)
  let from = at
  let open = at - 1
  while (open >= 0 && (lines[open] ?? '').trim() === '') open -= 1
  // A fence goes with the board only when it holds the board and nothing else; blank lines
  // inside it are the board's.
  if (/^\s*```/.test(lines[open] ?? '')) {
    // A chat board cut to its length ends with how much it left out, and no line after that one is the board's (#2377).
    if (CHAT_MORE.has(anyNumber(unstyled(lines[end] ?? '').trimEnd()))) {
      end += 1
      while (end < lines.length && (lines[end] ?? '').trim() === '') end += 1
    }
    if (!/^\s*```\s*$/.test(lines[end] ?? '')) return false
    from = open
    end += 1
  }
  const before = lines.slice(0, from).join('\n')
  const after = lines.slice(end).join('\n')
  // A code block or a list beside the board (a test log, a diff, what was done) is work.
  // The indent stays on its line, so a run of blank lines is not crossed again from each one.
  const isAside = (text: string): boolean => !/```|~~~/.test(text) && !LIST_ITEM.test(text)

  return isLeadIn(before) && weight(after) <= BOARD_ASIDE && isAside(before) && isAside(after)
}

// A board answer reads as the board as written and again with the text a terminal does not show
// gone, so nothing the person cannot see can hide a list, a fence or an indent beside it. An answer
// with a code or a control character is work, a board printed for a color terminal included: an
// agent's tool output is a pipe, printed with no colors.
// Read as work when in doubt, since work taken for a look is lost without a word. The other mistake has a price too: a
// look taken for work leaves a block the person archives, and in a session with a question open it counts as the
// agent's next turn, which settles that question (`takeAgentTurns` in register.tsx). So every line the board prints
// has to be known here: a new one needs its words in the sets above.
export const isBoardAnswer = (answer: string): boolean => {
  const text = answer.replace(/\r\n/g, '\n')
  if (CONTROL.test(text)) return false

  // It is read a second time only when it holds such text, so a plain answer is read once.
  return readsAsBoard(text) && (!UNSEEN.test(text) || readsAsBoard(text.replace(new RegExp(UNSEEN, 'gu'), '')))
}

export const isBoardTurn = (turn: AgentTurn): boolean =>
  turn.event === 'turn' &&
  (isBoardRequest(turn.prompt, BOARD_WORDS) || isBoardAnswer(turn.answer))
