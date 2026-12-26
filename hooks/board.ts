import { ZH_TW } from './i18n'
import type { Strings } from './i18n'
import { boardCounts, currentBoardModel } from './board-status'
import type { QueuedMessaging } from './board-status'
import { latestRowMessage, rowMessageLine } from './cli-send'
import { lastQuestionInProse, normalizeReply } from './digest'
import { receiptMessage, receiptStatus } from './receipt-view'
import type { StatusTone } from './message-status'
import { withoutStamp } from './done-stamp'
import { inboxOrder, isBoardTurn, isTranscriptPath, readTurn, transcriptTail, turnOrder } from './inbox'
import { localDay, parseJournal, progressReport } from './journal'
import { DARK, LIGHT, MARK_GLYPH } from './palette'
import { barPieces, barRole, DEFAULT_BAR_STYLE } from './progress-bar'
import { NEEDS_SHOWN } from './question-aging'
import type { BarRole, BarStyle } from './progress-bar'
import type { MarkKind, Tone } from './palette'
import { homeForms, redact } from './redact'
import { sha256 } from './sha256'
import { agentLabel } from './strings'
import { isLiveAsk, isSameName, questionHead, relativeTime, replyHint, rowNeedsNow, rowNeedsYou } from './view'
import type { StepRef, TaskRef, TaskRow, View, ViewStep, WaitingItem } from './view'
import type { ConfirmRef } from './blocks'
import type { TidyPreview } from './tidy'

// The board as plain text, for agents other than Claude Code: the standalone script that
// `/progress connect` writes beside progress.md prints it in a terminal (once, or live with
// --watch), and each agent's board command shows it. It reads; it never writes progress.md.

export const BOARD_WAITING_SHOWN = NEEDS_SHOWN
export const BOARD_ACTIVE_SHOWN = 5
export const PRINT_MAX_LINES = 40
export const WATCH_MAX_LINES = 24
// The columns the footer keeps for the selected line's own keys beside the keys that move and quit.
const OWN_KEYS_ROOM = 28

const cappedLists = <TAsk, TRow>(
  asks: readonly TAsk[],
  rows: readonly TRow[],
  waitingCap = BOARD_WAITING_SHOWN,
  activeCap = BOARD_ACTIVE_SHOWN,
  askFrom = 0,
  rowFrom = 0,
) => {
  const aStart = Math.min(Math.max(0, askFrom), Math.max(0, asks.length - waitingCap))
  const rStart = Math.min(Math.max(0, rowFrom), Math.max(0, rows.length - activeCap))
  const shownAsks = asks.slice(aStart, aStart + waitingCap)
  const shownRows = rows.slice(rStart, rStart + activeCap)
  return {
    asks: shownAsks,
    moreAsks: Math.max(0, asks.length - shownAsks.length),
    rows: shownRows,
    moreRows: Math.max(0, rows.length - shownRows.length),
  }
}

// A turn another agent's hook left that no Claude Code session has summed up yet. The
// board only peeks at it: taking it is a Claude Code session's job, so the two never race.
export type PendingTurn = { id?: string; session?: string; dir?: string; fullText?: string; sources?: string[]; sourceRevisions?: string[]; isClosed?: boolean; agent: string; project: string; text: string; isQuestion: boolean; at: number; sourceAt?: number; hasSummary?: boolean; replied?: number; isAnsweredWaiting?: boolean }

// A reply's last line of prose, its code blocks left out: where a reply usually says what
// came of the turn.
const closing = (answer: string): string | undefined =>
  answer
    .replace(/```[\s\S]*?(?:```|$)/g, '')
    .split(/\r?\n/)
    .filter(line => line.trim() !== '')
    .at(-1)

// `readLog` reads an agent's session log, for the request a hook leaves out (Codex's Stop).
// `scrub` runs on a reply before its question is picked and cut to length: a text that is sent
// on as it is hides what it must first, while all of it is still there (a token cut in half,
// or stripped of its underscores, is no longer a shape anything knows).
export const peekInbox = (
  files: ReadonlyArray<{ name: string; body: string; at: number }>,
  readLog: (path: string) => string = () => '',
  scrub: (text: string) => string = text => text,
  s: Strings = ZH_TW,
): PendingTurn[] => {
  const latest = new Map<string, PendingTurn>()
  const questions = new Map<string, PendingTurn>()
  for (const file of [...files].sort((a, b) => a.at - b.at || inboxOrder(a.name, b.name))) {
    const read = readTurn(file.name, file.body)
    if (read === null) continue
    // A preview has neither the owner mirror nor an accepted prompt receipt.
    // Prompt metadata cannot retire an unprocessed report or answer its question.
    if (read.event === 'prompt') continue
    const turn = read.prompt === '' && isTranscriptPath(read.transcript) ? { ...read, prompt: transcriptTail(readLog(read.transcript)).prompt } : read
    if (isBoardTurn(turn)) continue
    const normalized = normalizeReply(turn.answer)
    const prose = normalized === null ? null : scrub(normalized)
    const question = prose === null ? null : lastQuestionInProse(prose, true)
    const summary = prose === null ? s.turnUnreadable : question ?? closing(prose)
    const text = (summary ?? turn.prompt).trim()
    if (question !== null) {
      // Words deduplicate retries, not independent ledger identities. An end or later
      // statement cannot prove a previous question answered before anyone captured it.
      const key = JSON.stringify([turn.id, turn.session, turn.project, question.replace(/\s+/g, ' ').trim()])
      const previous = questions.get(key)
      questions.set(key, { id: turn.id, session: turn.session, fullText: prose!, sources: [...new Set([...(previous?.sources ?? []), file.name])], sourceRevisions: [...new Set([...(previous?.sourceRevisions ?? []), sha256(JSON.stringify([file.name, file.body]))])], agent: turn.agent, project: turn.project, dir: turn.cwd, text, isQuestion: true, at: previous?.at ?? file.at, sourceAt: turn.at ?? file.at, hasSummary: true, ...(turn.event === 'end' ? { isClosed: true } : {}) })
      latest.delete(turn.id)
    } else if (turn.event !== 'end' && text !== '') {
      latest.set(turn.id, { id: turn.id, ...(prose === null ? {} : { fullText: prose }), agent: turn.agent, project: turn.project, dir: turn.cwd, text, isQuestion: false, at: file.at, sourceAt: turn.at ?? file.at, hasSummary: summary !== undefined && summary !== null })
    }
    if (turn.event === 'end') {
      latest.delete(turn.id)
      for (const [key, pending] of questions) if (pending.id === turn.id && pending.session === turn.session) questions.set(key, { ...pending, isClosed: true })
    }
  }

  return [...questions.values(), ...latest.values()].sort((a, b) => Number(b.isQuestion) - Number(a.isQuestion) || b.at - a.at)
}

// A cache hit returns the same turns without asking the caller to read the inbox again.
export type TurnCache = { key: string; turns: PendingTurn[] } | null
export const turnsFor = async (
  cache: TurnCache,
  listing: unknown,
  s: Strings,
  fresh: () => Promise<{ files: Array<{ name: string; body: string; at: number }>; scrub: (text: string) => string; isComplete: boolean }>,
): Promise<{ turns: PendingTurn[]; cache: TurnCache }> => {
  const key = JSON.stringify([listing, s.lang])
  if (cache?.key === key) return { turns: cache.turns, cache }
  const { files, scrub, isComplete } = await fresh()
  const turns = peekInbox(files, () => '', scrub, s)
  return { turns, cache: isComplete ? { key, turns } : cache }
}

export type ColorDepth = 'truecolor' | '256'
export type Theme = 'dark' | 'light'

// How a reply to a question reaches its session through the running page (`--serve`): the page
// sends it into a connected session, or into a closed one it may resume. The fields are the ones
// the page's own buttons send back, so the page checks the press as it checks its own.
export type AnswerRoute = { mode: 'connected' | 'send'; agent: string; session: string; asked: string; fp: string; delivery?: { id: string; turn: string; agent: string } }

// `depth` and `theme` pick the page's colours for a terminal; `routes` are the questions the
// running page can answer into their session, by line key; `agents` the agents that reported to
// this board, which an empty board names.
export type BoardOptions = { width: number; isColor: boolean; isIdleOpen?: boolean; isQuestionsOpen?: boolean; depth?: ColorDepth; theme?: Theme; barStyle?: BarStyle; routes?: Readonly<Record<string, AnswerRoute>>; agents?: readonly string[]; messaging?: QueuedMessaging }

export const remainingInbox = (view: View, pending: readonly PendingTurn[]): readonly PendingTurn[] => view.hasPendingQuestions ? pending.filter(turn => !turn.isQuestion) : pending

// How the board is painted, from what the terminal says of itself. NO_COLOR and --no-color win;
// FORCE_COLOR paints into a pipe (`| less -R`); otherwise only a terminal is painted. 24-bit only
// where COLORTERM says the terminal has it, else the nearest of 256, which terminals draw as
// given, whatever their theme does to the 16 basic colours. A light terminal is told by --theme,
// or by the background COLORFGBG names (7, or 9 to 15).
export const terminalLook = (env: Readonly<Record<string, string | undefined>>, args: readonly string[], isTty: boolean): { isColor: boolean; depth: ColorDepth; theme: Theme } => {
  const force = env.FORCE_COLOR
  const isForced = force !== undefined && force !== '' && force !== '0' && force !== 'false'
  const isColor = (env.NO_COLOR ?? '') === '' && !args.includes('--no-color') && (isForced || isTty)
  const depth = /^(truecolor|24bit)$/i.test(env.COLORTERM ?? '') || force === '3' ? 'truecolor' : '256'
  const at = args.indexOf('--theme')
  const asked = at >= 0 ? args[at + 1] : undefined
  const ground = Number((env.COLORFGBG ?? '').split(';').at(-1))
  const isLightGround = (env.COLORFGBG ?? '') !== '' && Number.isInteger(ground) && (ground === 7 || (ground >= 9 && ground <= 15))

  return { isColor, depth, theme: asked === 'light' || asked === 'dark' ? asked : isLightGround ? 'light' : 'dark' }
}

const rgbOf = (hex: string): number[] => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16))
const LEVELS = [0, 95, 135, 175, 215, 255]

// The xterm colour nearest a page colour: one of the 6×6×6 cube or of the 24 greys.
export const nearest256 = (hex: string): number => {
  const [r = 0, g = 0, b = 0] = rgbOf(hex)
  const distance = (x: number, y: number, z: number): number => (r - x) ** 2 + (g - y) ** 2 + (b - z) ** 2
  const level = (value: number): number => LEVELS.reduce((best, one, index) => (Math.abs(one - value) < Math.abs((LEVELS[best] ?? 0) - value) ? index : best), 0)
  const [i, j, k] = [level(r), level(g), level(b)]
  const grey = Math.max(0, Math.min(23, Math.round(((r + g + b) / 3 - 8) / 10)))
  const shade = 8 + 10 * grey

  return distance(shade, shade, shade) < distance(LEVELS[i] ?? 0, LEVELS[j] ?? 0, LEVELS[k] ?? 0) ? 232 + grey : 16 + 36 * i + 6 * j + k
}

// Each ink is a role of the page's palette. Secondary text is `muted`, never the terminal's own
// dim, which turns faint grey on a light background.
const ROLE = { waiting: 'waiting', accent: 'accent', done: 'done', alert: 'alert', quiet: 'muted', project: 'project', running: 'running', soon: 'soon', frame: 'frame', needs: 'markNeeds', working: 'markWork', fresh: 'markNew', failed: 'markFail' } as const
type Ink = keyof typeof ROLE | 'bold'

const paint = (o: { isColor: boolean; depth?: ColorDepth; theme?: Theme }) => (ink: Ink, text: string, isBold = false): string => {
  if (!o.isColor || text === '') return text
  const hex = ink === 'bold' ? null : (o.theme === 'light' ? LIGHT : DARK)[ROLE[ink]]
  const [r = 0, g = 0, b = 0] = hex === null ? [] : rgbOf(hex)
  const codes = [...(ink === 'bold' || isBold ? ['1'] : []), ...(hex === null ? [] : [o.depth === 'truecolor' ? `38;2;${r};${g};${b}` : `38;5;${nearest256(hex)}`])]

  return `\u001b[${codes.join(';')}m${text}\u001b[0m`
}

// A row's progress bar (#1085), one cell per step in the person's style, with its width in
// columns; '' for a row of one step or none, which keeps its "n/m" alone.
const barInk = (role: BarRole): Ink => (role === 'muted' ? 'quiet' : role === 'ink' ? 'bold' : role)
// The box-drawing cells are East Asian ambiguous width: the Chinese boards count them as two
// columns, as they count ● and ✓, and give a long task's single fill 8 cells instead of 12.
const rowBar = (row: TaskRow, o: BoardOptions, isWide: boolean): { text: string; width: number } => {
  const c = paint(o)
  const pieces = barPieces(row.cells ?? [], isWide ? 8 : 12)
  const style = o.barStyle ?? DEFAULT_BAR_STYLE

  return { text: pieces.map(piece => c(barInk(barRole(piece.cell, style)), piece.text)).join(''), width: displayColumns(pieces.map(piece => piece.text).join(''), isWide) }
}

// Secondary text in the board's muted colour, for a line the script adds below the board.
export const mutedLine = (text: string, o: { isColor: boolean; depth?: ColorDepth; theme?: Theme }): string => paint(o)('quiet', text)

// The ink of a row's status: what it waits on, or its current step in the accent colour.
const toneInk = (tone: Tone, hasStep: boolean): Ink =>
  tone === 'warn' ? 'waiting' : tone === 'alert' ? 'alert' : tone === 'running' ? 'running' : tone === 'soon' ? 'soon' : tone === 'done' ? 'done' : hasStep || tone === 'accent' ? 'accent' : 'quiet'

// Chat keeps its existing budget; terminals also draw emoji and supplementary CJK wide.
const chatColumns = (char: string): number => (/[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(char) ? 2 : 1)
const columns = (char: string): number => (chatColumns(char) === 2 || /[\u{20000}-\u{3fffd}\p{Emoji_Presentation}]/u.test(char) ? 2 : 1)
// Symbols of East Asian ambiguous width the board draws (● ◐ ✓ ⚑ ○ … — · ↑↓): one column in most
// terminals, two in many set up for Chinese. The Chinese board counts them as two, so its lines
// never run over; where they are drawn narrow a line only ends a little short.
const AMBIGUOUS = /[§¨°±·×÷–-‖‘’“”†-•‥-‧‰※←-⇿⊗①-⓿─-◿☀-➿]/
const wideColumns = (char: string): number => (columns(char) === 2 || AMBIGUOUS.test(char) ? 2 : 1)
const columnsOf = (isWide: boolean): ((char: string) => number) => (isWide ? wideColumns : columns)
const isWideLang = (s: Strings): boolean => s.lang !== 'en'
export const displayColumns = (text: string, isWide = false): number => [...text].reduce((sum, char) => sum + columnsOf(isWide)(char), 0)

// Control characters out: the text comes from other agents' blocks and turns, and an escape
// sequence in it would move the cursor or clear the screen of the terminal it is printed in.
export const plain = (text: string): string => text.replace(/\t/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f]/g, '')

const fitted = (raw: string, width: number, columnOf: (char: string) => number): string => {
  if (width <= 0) return ''
  const text = plain(raw)
  const chars = [...text]
  if (chars.reduce((sum, char) => sum + columnOf(char), 0) <= width) return text
  let used = 0
  let out = ''
  for (const char of chars) {
    if (used + columnOf(char) > width - columnOf('…')) break
    used += columnOf(char)
    out += char
  }

  return `${out}…`
}

export const fit = (raw: string, width: number, isWide = false): string => fitted(raw, width, columnsOf(isWide))

// Footer guidance stays a sequence of readable words; other labels may still clip by glyph.
const fitWords = (raw: string, width: number, isWide: boolean): string => {
  const shortened = fit(raw, width, isWide)
  if (!shortened.endsWith('…')) return shortened
  const head = shortened.slice(0, -1)
  const word = /[\p{Script=Latin}\p{N}_]/u
  if (!word.test(head.at(-1) ?? '') || !word.test(plain(raw).slice(head.length, head.length + 1))) return shortened
  const space = head.lastIndexOf(' ')

  return `${space < 0 ? '' : head.slice(0, space).trimEnd()}…`
}

const MARK: Record<string, string> = { done: '✓', doing: '▸', todo: '○', waiting: '●', running: '◐', blocked: '!', cancelled: '–' }

// A command to run stays on one line, so it can be copied.
const NOTE_COMMAND = /(?:npx @wenyuchiou\/)?agent-board doctor(?: --\w+)?/g
// Recovery advice must stay readable even when it is longer than one terminal row.
const wrapNote = (raw: string, width: number, isWide = false): string[] => {
  const columns = columnsOf(isWide)
  const lines: string[] = []
  const limit = Math.max(2, width)
  let line = ''
  let used = 0
  for (const char of plain(raw).replace(NOTE_COMMAND, command => command.replaceAll(' ', '\u00a0'))) {
    if (used + columns(char) > limit) {
      const space = line.lastIndexOf(' ')
      lines.push(space > 0 ? line.slice(0, space) : line)
      line = space > 0 ? line.slice(space + 1) : ''
      used = [...line].reduce((sum, one) => sum + columns(one), 0)
    }
    if (char === ' ' && line === '') continue
    line += char
    used += columns(char)
  }
  if (line !== '') lines.push(line)
  return lines.map(one => one.replaceAll('\u00a0', ' '))
}

const stepLine = (step: ViewStep): string => `${MARK[step.status] ?? '○'} ${step.number === null ? '' : `${step.number} `}${step.text}${step.note ? ` — ${step.note}` : ''}`

// The agent a line belongs to, by the name it goes by: a hand-kept task has none, and a block
// with no agent is Claude Code's.
const agentOf = (agent: string, isAgent: boolean, s: Strings): string => (agent !== '' ? agentLabel(agent, s) : isAgent ? agentLabel('claude', s) : '')

const boardNeeds = (view: View, row: TaskRow, isShelved = false): ReturnType<typeof rowNeedsYou> => rowNeedsNow(row, view.waiting, isShelved)

// How a row that needs the person says so. Its question is already on the board's list above, so
// it is not worded a second time; a blocked step has no other line.
const needsWords = (needs: { kind: 'stuck' | 'question'; reason: string }, s: Strings): string => (needs.kind === 'question' ? s.pgNeeds : s.pgNeedsWhy(needs.reason))

// The status of the last message the board sent to a row's session, or of the answer to a question (#1843 B4), in the
// page's words: the message the page's card shows. Null with none.
const TONE_INK: Readonly<Record<StatusTone, Ink>> = { wait: 'quiet', done: 'done', alert: 'alert' }
type Messaged = { agent: string; nativeSession?: string; at?: number; questionId?: string }
const messageLine = (view: View, item: Messaged, s: Strings, o: BoardOptions): string | null => {
  const one = receiptMessage(o.messaging?.messages ?? [], item.agent, item.nativeSession, item.questionId, view.waiting)
  const status = one === undefined ? null : receiptStatus(one, view.now, s, item.at)
  return status === null ? null : `    ${paint(o)(TONE_INK[status.tone], fit(status.line, o.width - 6, isWideLang(s)))}`
}

// A Done task's session, for the status of the last message the board sent it, as the page's Done row shows it (#2431).
const doneMessaged = (view: View, key: string): Messaged | undefined => {
  const one = view.finished?.find(item => item.key === key)
  return one === undefined || one.isOwn === true || one.sessionId === undefined ? undefined : { agent: one.agent, nativeSession: one.sessionId, at: one.at }
}
const doneMessageLine = (view: View, key: string, s: Strings, o: BoardOptions): string | null => {
  const done = doneMessaged(view, key)
  return done === undefined ? null : messageLine(view, done, s, o)
}

const fallbackMessageLine = (view: View, row: TaskRow, s: Strings, o: BoardOptions): string | null => {
  if (o.messaging === undefined) return null
  const shown = receiptMessage(o.messaging.messages, row.agent, row.nativeSession)
  const rowMessage = latestRowMessage(o.messaging.messages, row)
  if (rowMessage === undefined || rowMessage.id === shown?.id) return null
  const status = rowMessageLine(rowMessage, row, view.now, s)
  return status === null ? null : `    ${paint(o)('quiet', fit(status, o.width - 6, isWideLang(s)))}`
}

const rowLines = (view: View, row: TaskRow, s: Strings, o: BoardOptions, isShelved = false): string[] => {
  const c = paint(o)
  const isWide = isWideLang(s)
  const cut = (raw: string, width: number): string => fit(raw, width, isWide)
  const name = agentOf(row.agent, row.auto !== null, s)
  const who = name === '' ? '' : ` · ${name}`
  const count = row.total > 0 ? `${row.done}/${row.total} ` : ''
  const needs = boardNeeds(view, row, isShelved)
  const status = needs === null ? row.status : needsWords(needs, s)
  const bar = rowBar(row, o, isWide)
  const lead = bar.width === 0 ? '' : `${bar.text} `
  const lines = [`  ${c('bold', cut(row.title, o.width - 4))}`, `    ${lead}${c('quiet', cut(`${count}${status}${who}${row.when ? ` · ${row.when}` : ''}`, o.width - 6 - (bar.width === 0 ? 0 : bar.width + 1)))}`]
  const message = messageLine(view, row, s, o)
  if (message !== null) lines.push(message)
  if (row.runs) lines.push(`    ${c('quiet', cut(row.runs, o.width - 6))}`)
  if (row.context) lines.push(`    ${c('quiet', cut(row.context, o.width - 6))}`)
  const fallback = fallbackMessageLine(view, row, s, o)
  if (fallback !== null) lines.push(fallback)
  for (const step of row.steps) {
    const tone = step.status === 'waiting' ? 'waiting' : step.status === 'blocked' ? 'alert' : step.isCurrent ? 'accent' : step.status === 'done' ? 'quiet' : null
    const line = cut(stepLine(step), o.width - 6)
    lines.push(`    ${tone === null ? line : c(tone, line)}`)
  }

  return lines
}

// The line of counts at the top of the board.
// It is bold throughout, as the page's is.
// room: the columns the live screen has. A line that does not fit there would wrap and push the screen up, so its marks and
// numbers then stand without their words.
const countLine = (view: View, pending: readonly PendingTurn[], s: Strings, c: ReturnType<typeof paint>, messaging?: QueuedMessaging, room = Infinity): string => {
  const { due, today } = view.overview
  // A row that needs the person is counted as waiting, as the page does, and not as moving too.
  const counts = boardCounts(view, pending, s, view.now, messaging)
  const drawn = (ink: typeof c, hasWords: boolean): string => {
    const part = (tone: Ink, mark: string, count: number, word: string): string => ink(tone, `${mark} ${count}${hasWords ? ` ${word}` : ''}`, true)
    // An answer queued for the session's next turn is handled for the person: it leaves the waiting count and shows here.
    const queued = counts.queued > 0 ? [ink('quiet', `◌ ${hasWords ? s.boardQueuedCount(counts.queued) : counts.queued}`, true)] : []
    return [ink('bold', s.paneTitle), part('needs', MARK_GLYPH.needs, counts.needs, s.countWaiting), ...queued, part('working', MARK_GLYPH.working, counts.working, s.countActive), part('alert', '⚑', due, s.countDue), part('done', '✓', today, s.countToday)].join('  ')
  }

  return drawn(c, displayColumns(drawn(paint({ isColor: false }), true), isWideLang(s)) <= room)
}

// The rows still live, each once: a row can be both due and in its group, and one on the idle or
// stopped shelf only keeps its last steps for reference.
const liveRows = (view: View): TaskRow[] => {
  const shelved = new Set([...view.idle, ...view.stopped].map(row => row.key))

  return [...view.due, ...view.groups.flatMap(group => group.rows)].filter((row, index, all) => !shelved.has(row.key) && all.findIndex(one => one.key === row.key) === index)
}

// `named` describes the project as each reader sees it, including `~` in chat.
const asksOf = (lines: readonly BoardItem[], s: Strings, named: (project: string) => string = project => project, label: (agent: string) => string = agent => agent): Array<{ where: string; text: string; task: string; when: string; mayBeClosed?: true; source?: WaitingItem }> =>
  lines.map(line => {
    if (line.type === 'turn') return { where: [named(line.turn.project), label(line.turn.agent)].filter(part => part !== '').join(' · '), text: line.turn.text, task: '', when: '' }
    if (line.type === 'row') return { where: [named(line.row.project), label(line.row.agent)].filter(part => part !== '').join(' · '), text: s.pgNeedsWhy(rowNeedsYou(line.row)!.reason), task: line.row.title, when: '' }
    const item = line.ask
    return {
      source: item,
      where: [named(item.project), label(item.agent)].filter(part => part !== '').join(' · '),
      text: `${s.chip(s.ask[item.kind])}${item.text}${item.note ? ` — ${item.note}` : ''}`,
      task: item.task,
      // An age the board does not know is left out, as on the live screen.
      when: item.when === s.questionAgeUnknown ? '' : item.when,
      ...(item.mayBeClosed === true ? { mayBeClosed: true as const } : {}),
    }
  })

export const boardText = (view: View, pending: readonly PendingTurn[], s: Strings = ZH_TW, o: BoardOptions = { width: 80, isColor: false }, done: readonly string[] = []): string => {
  const c = paint(o)
  const isWide = isWideLang(s)
  const cut = (raw: string, width: number): string => fit(raw, width, isWide)
  // Where a question comes from and how long it has waited; a long title is cut before the age is (#2071).
  const askHead = (ask: { where: string; task: string; when: string }): string => {
    const age = ask.when === '' ? '' : ` · ${ask.when}`
    return `${c('project', cut(questionHead(ask.where, ask.task), o.width - 4 - displayColumns(age, isWide)))}${age === '' ? '' : c('quiet', age)}`
  }
  const headerLines = (): string[] => {
    const head: string[] = [countLine(view, pending, s, c, o.messaging), '']
    if (view.isSharedLockBlocked) head.push(c('alert', s.sharedLockTerminal), '')
    if (view.warning) head.push(c('alert', view.warning), '')
    if (view.details) head.push(c('quiet', view.details), '')
    if (toldOf(view)) head.push(...wrapNote(toldOf(view), o.width, isWideLang(s)).map(part => c('alert', part)), '')
    return head
  }

  const shelves = boardShelves(view, pending, s, o.messaging)
  const asks = asksOf(shelves.current, s, project => project, agent => agentLabel(agent, s))
  const otherShelves = [
    { title: s.boardQueuedCount(shelves.handled.length), items: shelves.handled, isHandled: true },
    { title: s.groupOlderCount(shelves.earlier.length), items: shelves.earlier },
    { title: s.groupWaitOthersCount(shelves.waitingOthers.length), items: shelves.waitingOthers },
  ]
  const recentExtra = (view.doneRows ?? []).filter(row => row.confirm != null && !view.recent.some(one => one.key === row.key))
  const recentList = [...view.recent, ...recentExtra]
  const groupRows = view.groups.flatMap(group => group.rows)
  const hidden = view.hidden.length === 0 ? [] : [c('quiet', s.hiddenCount(view.hidden.length))]
  const news = pending.filter(turn => !turn.isQuestion)

  const renderCapped = (): string => {
    const lines = headerLines()
    const capped = cappedLists(asks, groupRows)
    for (const { title, items } of otherShelves) {
      if (items.length > 0) lines.push(c('quiet', `${title} · --all`))
    }
    if (asks.length === 0) {
      lines.push(c('done', s.nothingForYou), ...hidden, '')
    } else {
      lines.push(c('needs', `${MARK_GLYPH.needs} ${s.sectionWaiting}`, true))
      for (const ask of capped.asks) {
        lines.push(`  ${askHead(ask)}`, `    ${cut(ask.text, o.width - 6)}`)
        const message = ask.source === undefined ? null : messageLine(view, ask.source, s, o)
        if (message !== null) lines.push(message)
        if (ask.mayBeClosed === true) lines.push(`    ${c('quiet', cut(s.windowMayBeClosed, o.width - 6))}`)
      }
      if (capped.moreAsks > 0) lines.push(`  ${c('quiet', s.groupMore(capped.moreAsks))}`)
      lines.push(...hidden.map(line => `  ${line}`), '')
    }
    if ((view.stoppedAsking ?? 0) > 0) lines.push(c('quiet', s.stoppedAsking(view.stoppedAsking!)), '')
    if (view.due.length > 0) {
      lines.push(c('alert', `⚑ ${s.sectionDue}`))
      for (const row of view.due.slice(0, BOARD_ACTIVE_SHOWN)) lines.push(`  ${cut(`${row.project} › ${row.title}${row.due ? ` · ${row.due.left}` : ''}`, o.width - 4)}`)
      if (view.due.length > BOARD_ACTIVE_SHOWN) lines.push(`  ${c('quiet', s.groupMore(view.due.length - BOARD_ACTIVE_SHOWN))}`)
      lines.push('')
    }
    if (capped.rows.length > 0) {
      let currentProject: string | null = null
      for (const row of capped.rows) {
        if (row.project !== currentProject) {
          if (currentProject !== null) lines.push('')
          lines.push(c('project', cut(`▸ ${row.project}`, o.width), true))
          currentProject = row.project
        }
        const name = agentOf(row.agent, row.auto !== null, s)
        const who = name === '' ? '' : ` · ${name}`
        const count = row.total > 0 ? `${row.done}/${row.total} ` : ''
        const needs = boardNeeds(view, row)
        const status = needs === null ? row.status : needsWords(needs, s)
        lines.push(
          `  ${c('bold', cut(row.title, o.width - 4))}`,
          `    ${c('quiet', cut(`${count}${status}${who}${row.when ? ` · ${row.when}` : ''}`, o.width - 6))}`,
        )
        const message = messageLine(view, row, s, o)
        if (message !== null) lines.push(message)
        const fallback = fallbackMessageLine(view, row, s, o)
        if (fallback !== null) lines.push(fallback)
      }
      if (capped.moreRows > 0) lines.push(`  ${c('quiet', s.groupMore(capped.moreRows))}`)
      lines.push('')
    }
    for (const [rows, count] of [[view.idle, s.idleCount], [view.stopped, s.stoppedCount]] as const) {
      if (rows.length > 0) lines.push(c('quiet', `${count(rows.length)} · --all`))
    }
    if (recentList.length > 0) lines.push(c('done', `${s.sectionRecent} (${recentList.length}) · --all`))
    if (news.length > 0) {
      lines.push(c('fresh', `${MARK_GLYPH.fresh} ${s.boardInbox}`))
      for (const turn of news.slice(0, 2)) lines.push(`  ${cut(`${[turn.project, agentLabel(turn.agent, s)].filter(part => part !== '').join(' · ')}: ${turn.text}`, o.width - 4)}`)
      if (news.length > 2) lines.push(`  ${c('quiet', s.groupMore(news.length - 2))}`)
    }
    if (view.groups.every(group => group.rows.length === 0) && asks.length === 0 && news.length === 0 && view.idle.length === 0 && view.stopped.length === 0 && view.due.length === 0 && recentList.length === 0) lines.push(c('quiet', s.empty), c('quiet', s.boardNoAgents))
    if (view.background) lines.push(c('quiet', cut(view.background, o.width)))
    for (const line of (view.health ?? []).slice(0, 2)) lines.push(...wrapNote(line, o.width - 2, isWide).map(part => c('quiet', part)))
    if (done.length > 0) lines.push(...done.map(words => c('done', `✓ ${cut(words, o.width - 2)}`)))
    while (lines.at(-1) === '') lines.pop()
    while (lines.length > PRINT_MAX_LINES) {
      const blank = lines.indexOf('')
      if (blank >= 0) lines.splice(blank, 1)
      else lines.pop()
    }
    return `${lines.join('\n')}\n`
  }

  if (!o.isIdleOpen && (asks.length > BOARD_WAITING_SHOWN || groupRows.length > BOARD_ACTIVE_SHOWN || view.due.length > BOARD_ACTIVE_SHOWN || recentList.length > BOARD_ACTIVE_SHOWN)) {
    return renderCapped()
  }
  const lines = headerLines()

  for (const { title, items, isHandled } of otherShelves) {
    if (items.length === 0) continue
    const isOpen = o.isIdleOpen || o.isQuestionsOpen
    lines.push(`${title}${isOpen ? '' : ' · --all'}`)
    if (isOpen) for (const item of asksOf(items, s)) {
      const head = questionHead(item.where, item.task)
      const when = item.source?.when
      lines.push(`  ${cut(when ? `${head} · ${when}` : head, o.width - 4)}`, `    ${cut(item.text, o.width - 6)}`)
      const message = item.source === undefined ? null : messageLine(view, isHandled ? item.source : { ...item.source, nativeSession: undefined }, s, o)
      if (message !== null) lines.push(message)
      if (item.mayBeClosed === true) lines.push(`    ${c('quiet', cut(s.windowMayBeClosed, o.width - 6))}`)
    }
  }
  // Questions marked answered in a pane are left out, and counted so they are not lost.
  if (asks.length === 0) {
    lines.push(c('done', s.nothingForYou), ...hidden, '')
  } else {
    lines.push(c('needs', `${MARK_GLYPH.needs} ${s.sectionWaiting}`, true))
    for (const ask of asks) {
      lines.push(`  ${askHead(ask)}`, `    ${cut(ask.text, o.width - 6)}`)
      const message = ask.source === undefined ? null : messageLine(view, ask.source, s, o)
      if (message !== null) lines.push(message)
      // A Codex card with no process to check, quiet past two minutes (#1092): it may be closed, never closed.
      if (ask.mayBeClosed === true) lines.push(`    ${c('quiet', cut(s.windowMayBeClosed, o.width - 6))}`)
    }
    lines.push(...hidden.map(line => `  ${line}`), '')
  }

  if ((view.stoppedAsking ?? 0) > 0) lines.push(c('quiet', s.stoppedAsking(view.stoppedAsking!)), '')

  if (view.due.length > 0) {
    lines.push(c('alert', `⚑ ${s.sectionDue}`))
    for (const row of view.due) lines.push(`  ${cut(`${row.project} › ${row.title}${row.due ? ` · ${row.due.left}` : ''}`, o.width - 4)}`)
    lines.push('')
  }

  for (const group of view.groups) {
    if (group.rows.length === 0) continue
    const summary = cut(`  ${group.summary}`, Math.max(0, o.width - 3))
    lines.push(c('project', cut(`▸ ${group.project}`, o.width - displayColumns(summary, isWide)), true) + c('quiet', summary))
    for (const row of group.rows) lines.push(...rowLines(view, row, s, o))
    lines.push('')
  }

  for (const [rows, count] of [[view.idle, s.idleCount], [view.stopped, s.stoppedCount]] as const) {
    if (rows.length === 0) continue
    const shown = o.isIdleOpen ? rows : o.isQuestionsOpen ? rows.filter(row => (row.questions?.length ?? 0) > 0) : []
    lines.push(c('quiet', shown.length === rows.length ? count(rows.length) : `${count(rows.length)} · --all`))
    for (const row of shown) {
      lines.push(`  ${c('project', cut(row.project, o.width - 4), true)}`, ...rowLines(view, row, s, o, true))
    }
    lines.push('')
  }

  if (recentList.length > 0) {
    lines.push(c('done', s.sectionRecent))
    for (const item of recentList) {
      lines.push(`  ${cut(`${item.project} › ${item.title}${item.when ? ` · ${item.when}` : ''}`, o.width - 4)}`)
      const message = doneMessageLine(view, item.key, s, o)
      if (message !== null) lines.push(message)
      for (const question of item.questions ?? []) lines.push(`    ${cut(`${question.text}${question.note ? ` — ${question.note}` : ''}`, o.width - 6)}`)
    }
    lines.push('')
  }
  if (news.length > 0) {
    lines.push(c('fresh', `${MARK_GLYPH.fresh} ${s.boardInbox}`))
    for (const turn of news) lines.push(`  ${cut(`${[turn.project, agentLabel(turn.agent, s)].filter(part => part !== '').join(' · ')}: ${turn.text}`, o.width - 4)}`)
    lines.push('')
  }

  // An empty board names the command that connects the first agent (#256). A finished
  // task counts even with no questions: `recent` holds it, not only `recentQuestions`.
  if (view.groups.every(group => group.rows.length === 0) && asks.length === 0 && news.length === 0 && view.idle.length === 0 && view.stopped.length === 0 && view.due.length === 0 && recentList.length === 0) lines.push(c('quiet', s.empty), c('quiet', s.boardNoAgents), '')
  // Runs agents started for themselves, with no session known: one folded line, never in the counts (#399).
  if (view.background) lines.push(c('quiet', cut(view.background, o.width)), '')
  for (const line of view.health ?? []) lines.push(...wrapNote(line, o.width - 2, isWide).map(part => c('quiet', part)))
  if (done.length > 0) lines.push('', ...done.map(words => c('done', `✓ ${cut(words, o.width - 2)}`)))

  const full = `${lines.join('\n').replace(/\n+$/, '')}\n`
  if (!o.isIdleOpen && full.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length > PRINT_MAX_LINES) return renderCapped()
  return full
}

// The board for a phone, in a chat app (`--chat`): its reply is sent as it is, so nothing in
// it may be a link that only opens on this computer, a path that names the person's account,
// or a credential. Every line goes through `redact` (hooks/redact.ts). It names the credential forms
// there, not every secret there could be.
export { redact }

// A message in a chat app is cut off a little past this (Telegram's is 4,096).
export const CHAT_MAX = 3500
const CHAT_LINE = 200

// Control characters out first (they could split a secret into a shape the patterns miss),
// then the secrets and the home folder, then cut to length: the last cut is after the patterns,
// so a secret is never half cut into something they no longer know. The text is clipped before
// them too, since another agent writes it and it can be any length; that clip drops the word it
// falls in, so a secret is never half cut there either (a half of one is not a shape the
// patterns know). A text that fits is left whole.
const CHAT_CLIP = 600

// The start of a folder left at the end of a clipped line is no whole folder for `redact` to
// know, and shows part of a name ("C:\Users\Jane" of "C:\Users\Jane Doe"): it goes too, for
// this home folder in each way it is written, and for another account's.
const OTHER_HOME_START = /(?<![\w.-])(?:[A-Za-z]:[\\/]Users|\/mnt\/[A-Za-z]\/Users|\/Users|\/home)(?:[\\/][^\\/]*)?$/i
const withoutHomeStart = (text: string, home: string, isWindows: boolean): string => {
  const fold = (value: string): string => (isWindows ? value.toLowerCase() : value)
  const tail = fold(text)
  let cut = text.length
  for (const form of homeForms(home)) {
    for (let length = form.length - 1; length >= 1; length -= 1) {
      const start = text.length - length
      if (start < cut && tail.endsWith(fold(form.slice(0, length))) && !/[\w.-]/.test(text[start - 1] ?? '')) cut = start
    }
  }

  return text.slice(0, cut).replace(OTHER_HOME_START, '').trimEnd()
}

export const clipped = (text: string, home: string, isWindows: boolean): string =>
  text.length <= CHAT_CLIP ? text : withoutHomeStart(text.slice(0, CHAT_CLIP).replace(/\s*\S*$/, ''), home, isWindows)

const chatLine = (text: string, indent: number, home: string, isWindows: boolean): string =>
  `${' '.repeat(indent)}${fitted(redact(clipped(plain(text), home, isWindows), home, isWindows), CHAT_LINE - indent, chatColumns)}`

// What finished today, by the local calendar day, from the journal and in the weekly report's
// own words (`project · task: step, step`).
export const doneToday = (journal: string, now: number, s: Strings = ZH_TW): string[] => {
  const day = localDay(now)
  const entries = parseJournal(journal).filter(entry => entry.at === day)

  return entries.length === 0 ? [] : progressReport(entries, [], null, now, 1, s).split('\n').slice(3).map(line => line.replace(/^- /, ''))
}

// Plain text with no link and no colour: the counts, what waits on the person (each with its
// project and agent), one line for each task with its next step, then what was done today.
// Cut at `max` characters, with how many items were left out. The questions come first, so
// they are the last to go.
export const chatText = (
  view: View,
  pending: readonly PendingTurn[],
  done: readonly string[],
  s: Strings,
  home: string,
  isWindows = false,
  max = CHAT_MAX,
  now?: number,
  messaging?: QueuedMessaging,
): string => {
  const line = (text: string, indent = 0): string => chatLine(text, indent, home, isWindows)
  // A session started in the home folder is named after it, and the folder's name is the person's.
  const folder = home.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) ?? ''
  const isHome = (name: string): boolean => folder !== '' && (isWindows ? name.toLowerCase() === folder.toLowerCase() : name === folder)
  const named = (project: string): string => (isHome(project) ? '~' : project)
  const asks = asksOf(boardShelves(view, pending, s, messaging).current, s, named)
  const rows = [...view.due.map(row => ({ row, mark: '⚑' })), ...view.groups.flatMap(group => group.rows.map(row => ({ row, mark: '▸' })))]
  // Each item is cut whole, never in the middle. A heading belongs to its first item.
  const items: string[] = [chatLine(countLine(view, pending, s, paint({ isColor: false }), messaging), 0, home, isWindows)]
  if (view.isSharedLockBlocked) items[0] += `\n${s.sharedLockTerminal}`
  if (view.warning) items[0] += `\n${view.warning}`
  if (view.told) items[0] += `\n${view.told}`
  if (view.details) items[0] += `\n${view.details}`
  // Questions marked answered are left out and counted, as on the terminal board.
  const hidden = view.hidden.length === 0 ? null : s.hiddenCount(view.hidden.length)
  if (asks.length === 0) items.push(`\n${s.nothingForYou}${hidden === null ? '' : `\n${hidden}`}`)
  asks.forEach((ask, index) => {
    items.push([...(index === 0 ? ['', `${MARK_GLYPH.needs} ${s.sectionWaiting}`] : []), line(ask.where + (ask.task ? ` › ${ask.task}` : ''), 2), line(ask.text, 4), ...(ask.mayBeClosed === true ? [line(s.windowMayBeClosed, 4)] : [])].join('\n'))
  })
  if (asks.length > 0 && hidden !== null) items.push(`  ${hidden}`)
  if ((view.stoppedAsking ?? 0) > 0) items.push(line(s.stoppedAsking(view.stoppedAsking!)))
  const news = pending.filter(turn => !turn.isQuestion)
  news.forEach((turn, index) => {
    const at = turn.sourceAt ?? turn.at
    const when = now !== undefined && Number.isFinite(at) && at > 0 && at <= now ? relativeTime(at, now, s) : ''
    items.push([...(index === 0 ? ['', `${MARK_GLYPH.fresh} ${s.chatPendingReports}`] : []), line(`${[named(turn.project), turn.agent].filter(part => part !== '').join(' · ')} · ${s.chatReportTime(when)}`, 2), line(turn.hasSummary === false ? s.chatNoSummary : turn.text, 4)].join('\n'))
  })
  // The copies of a stopped row's questions (`older::`) are told once below, under their row.
  for (const [title, shelf] of [[s.sectionQuestionReminders, view.reminder ?? []], [s.sectionOlderQuestions, (view.older ?? []).filter(item => !item.key.startsWith('older::'))]] as const) {
    if (shelf.length === 0) continue
    items.push(`\n${title} (${shelf.length})`)
    for (const item of shelf) items.push(line(`${questionHead(named(item.project), item.task)} · ${item.when}`, 2), line(`${item.text}${item.note ? ` — ${item.note}` : ''}`, 4))
  }
  if (view.idle.length > 0) items.push(line(s.idleCount(view.idle.length)))
  if (view.stopped.length > 0) items.push(line(s.stoppedCount(view.stopped.length)))
  if (view.background) items.push(line(view.background))
  for (const row of view.stopped.filter(row => (row.questions?.length ?? 0) > 0)) {
    items.push(line(`${named(row.project)} › ${row.title} · ${row.when}`, 2))
    for (const question of row.questions ?? []) items.push(line(`${question.text}${question.note ? ` — ${question.note}` : ''}`, 4))
  }
  const recentQuestions = view.recent.filter(item => (item.questions?.length ?? 0) > 0)
  if (recentQuestions.length > 0) {
    items.push(`\n${s.sectionRecent}`)
    for (const item of recentQuestions) {
      items.push(line(`${named(item.project)} › ${item.title} · ${item.when}`, 2))
      for (const question of item.questions ?? []) items.push(line(`${question.text}${question.note ? ` — ${question.note}` : ''}`, 4))
    }
  }
  // A question is told above, answered or not: it is never the "next step" of its task.
  const isNext = (step: ViewStep): boolean => step.number !== null && step.isReplyPending !== true && !['done', 'cancelled', 'waiting'].includes(step.status)
  rows.forEach(({ row, mark }, index) => {
    const next = (row.steps.find(step => step.isCurrent && isNext(step)) ?? row.steps.find(isNext))?.text
    const status = row.isChatReplied === true && (row.status === s.answeredWorking || row.status === s.answeredWaiting) ? ` · ${row.status}` : ''
    const words = `${mark} ${isSameName(row.project, row.title) ? named(row.project) : `${named(row.project)} › ${row.title}`}${row.hasFutureTime ? ` · ${row.when}` : ''}${row.due === null ? '' : ` · ${row.due.left}`}${status}${next === undefined ? '' : ` — ${s.reportNext(next)}`}${row.runs ? ` · ${row.runs}` : ''}`
    const rowMessage = messaging === undefined ? undefined : latestRowMessage(messaging.messages, row)
    const formattedMessage = rowMessage === undefined ? null : rowMessageLine(rowMessage, row, now ?? view.now, s)
    const messageLine = formattedMessage === null ? '' : `\n${line(formattedMessage, 4)}`
    items.push(`${index === 0 ? '\n' : ''}${line(words)}${messageLine}`)
  })
  if (asks.length === 0 && rows.length === 0 && news.length === 0 && view.idle.length === 0 && view.stopped.length === 0 && recentQuestions.length === 0) items.push(s.empty)
  // Each starts with its project (`project · task: step`).
  const doneWords = (words: string): string => {
    const [project = '', ...rest] = words.split(' · ')

    return rest.length > 0 && isHome(project) ? ['~', ...rest].join(' · ') : words
  }
  done.forEach((words, index) => items.push(`${index === 0 ? '\n' : ''}${line(`✓ ${doneWords(words)}`, 2)}`))

  const length = (list: readonly string[]): number => list.reduce((sum, item) => sum + item.length + 1, 0)
  let shown = items.length
  if (length(items) > max) {
    // The "+N more" line is part of the message, so room is kept for it.
    const room = max - s.chatMore(items.length).length - 2
    shown = 1
    while (shown < items.length && length(items.slice(0, shown + 1)) <= room) shown += 1
  }
  const text = items.slice(0, shown).join('\n')

  return `${shown < items.length ? `${text}\n\n${s.chatMore(items.length - shown)}` : text}\n`
}

// The board you can work in, for a terminal beside another agent (`--watch` on a terminal):
// pick a line with the arrows, open it, tick its next step, archive it, or copy what to say
// to the agent that asked. What it can do is what the pane does; the writes themselves are
// the script's, through the same pure functions the pane uses (setManualStep, takeTask).

export type BoardItem = (
  | { type: 'ask'; key: string; ask: WaitingItem }
  | { type: 'row'; key: string; row: TaskRow }
  | { type: 'turn'; key: string; turn: PendingTurn }
) & { shelf?: 'earlier' | 'waitingOthers' | 'handled'; isReviewOnly?: true }

// `key` is the chosen line's, so the choice stays on it when lines above it come or go. `seen`
// holds each line's fingerprint as the last draw showed it (null before the first draw).
// `seenTicks` also binds question ticks to the source steps that draw showed.
export type BoardState = { selected: number; key: string | null; open: string | null; note: string; tone?: 'done' | 'alert' | 'quiet'; copyText?: string; result?: { key: string; revision: string | null; label: string }; seen: Record<string, string> | null; seenTicks?: Record<string, string> | null; isIdleOpen?: boolean; isOlderOpen?: boolean; bulkTidy?: { token: string; preview: TidyPreview } }

export type BoardAction =
  | { type: 'tick'; ref: StepRef }
  | { type: 'archive'; ref: TaskRef; title: string }
  | { type: 'done'; ref: ConfirmRef; title: string }
  | { type: 'copy'; text: string }
  // Kept off Waiting on you until the question changes (`hideKey`); null shows every hidden one
  // again. Only the hidden list beside progress.md is written: nothing goes to the agent.
  | { type: 'hide'; key: string; text: string }
  | { type: 'unhide'; key: string | null }
  | { type: 'html' }
  | { type: 'quit' }
  // An answer the running page sends into the question's session, as its own button would.
  | { type: 'send'; key: string; text: string; route: AnswerRoute }
  // Archive now: every finished task, as the page's button under Done recently.
  | { type: 'tidy' }
  // The next progress-bar style, written to the board's settings file for every surface (#1085).
  | { type: 'style' }

export const emptyBoardState: BoardState = { selected: 0, key: null, open: null, note: '', seen: null, seenTicks: null }

// The line on screen that the keys act on. A line whose key is gone was replaced under the
// cursor since the screen was drawn; isGone stops a key from acting on a line not yet seen.
const chosen = (state: BoardState, items: readonly BoardItem[]): number => {
  // A press can change the order or remove its card. Keep its result on screen after the redraw.
  const result = state.result?.revision === null ? state.result : undefined
  const key = state.key ?? result?.key
  const byKey = key === undefined ? -1 : items.findIndex(item => item.key === key)
  if (byKey >= 0) return byKey
  if (state.key === null && result !== undefined) {
    const hosts = items.filter(item => item.type === 'row' && item.row.title === result.label)
    if (hosts.length === 1) return items.indexOf(hosts[0]!)
  }
  return Math.min(state.selected, Math.max(0, items.length - 1))
}

// In the order the screen shows them: what waits on you, each project's work, then turns
// no Claude Code session has taken in.
// The key of a question on the reminder or Older shelf: the page names the line it drew by it. It
// holds the key a Hide would write (`hideKey`), which changes when another copy of the question
// arrives, so a press made before that is refused rather than taken for the new copy.
export const olderKey = (ask: WaitingItem): string => `older:${ask.key}@${ask.questionId}@${ask.hideKey}`

// The full action catalog includes idle rows for the page server. Terminal callers pass
// their shelf state so only rows the person can see are selectable.
export const boardItems = (view: View, pending: readonly PendingTurn[], isIdleOpen = true, isOlderOpen = false, isDoneOpen = false): BoardItem[] => {
  // The page's order: what is stuck, what is working now, then the rest by project, work due soon
  // first; a row is listed once, and each heading the screen draws comes once.
  const shelved = new Set([...view.idle, ...view.stopped].map(row => row.key))
  const listed = [...view.due, ...view.groups.flatMap(group => group.rows), ...(isIdleOpen ? [...view.idle, ...view.stopped] : [])].filter((row, index, all) => all.findIndex(one => one.key === row.key) === index)
  const needsOf = (row: TaskRow): ReturnType<typeof rowNeedsYou> => boardNeeds(view, row, shelved.has(row.key))
  const isStuck = (row: TaskRow): boolean => needsOf(row)?.kind === 'stuck'
  const isWorking = (row: TaskRow): boolean => row.auto === 'working' && !shelved.has(row.key) && needsOf(row) === null
  const rest = listed.filter(row => !isStuck(row) && !isWorking(row))
  const rows = [...listed.filter(isStuck), ...listed.filter(isWorking), ...[...new Set(rest.map(row => row.project))].flatMap(project => rest.filter(row => row.project === project))]
  // A visible question can belong to a collapsed idle row. Keep the whole source
  // catalog for its write proof without adding hidden rows to the drawn list.
  const unconfirmedDone = (view.doneRows ?? []).filter(row => row.confirm != null)
  const doneRows = isDoneOpen ? (view.doneRows ?? []) : unconfirmedDone
  const sourceRows = [...view.due, ...view.groups.flatMap(group => group.rows), ...view.idle, ...view.stopped, ...(view.recentAsking ?? []), ...(view.doneRows ?? [])]
  const sourceItems: BoardItem[] = sourceRows.map(row => ({ type: 'row', key: `row:${row.key}`, row }))
  const guardedAsk = (ask: WaitingItem): WaitingItem => ask.step == null ? ask : { ...ask, step: guardStep(ask.step, sourceItems) }
  const guardedRow = (row: TaskRow): TaskRow => row.next == null ? row : { ...row, next: guardStep(row.next, sourceItems) }
  const recentByKey = new Map([...(view.recentAsking ?? []), ...doneRows].map(row => [row.key, row]))
  const recentRows = view.recent.flatMap(item => {
    const row = recentByKey.get(item.key)
    return row !== undefined && !listed.some(one => one.key === row.key) ? [row] : []
  })
  const recentSet = new Set(recentRows.map(row => row.key))
  const extraDoneRows = [
    ...(view.recentAsking ?? []).filter(row => !listed.some(one => one.key === row.key) && !recentSet.has(row.key)),
    ...doneRows.filter(row => !listed.some(one => one.key === row.key) && !recentSet.has(row.key) && !(view.recentAsking ?? []).some(one => one.key === row.key)),
  ]

  return [
    // A question's key holds its words, so a press made while it showed one question is refused
    // once the same step asks another, rather than taken as the answer to the new one.
    ...view.waiting.map(ask => ({ type: 'ask' as const, key: ask.hideKey === '' ? `ask:${ask.key}` : `ask:${ask.key}@${ask.hideKey}`, ask: guardedAsk(ask) })),
    ...(isOlderOpen ? [...(view.reminder ?? []), ...(view.older ?? [])].map(ask => ({ type: 'ask' as const, key: olderKey(ask), ask: guardedAsk(ask) })) : []),
    ...rows.map(row => ({ type: 'row' as const, key: `row:${row.key}`, row: guardedRow(row) })),
    ...remainingInbox(view, pending).map((turn, index) => ({ type: 'turn' as const, key: `turn:${turn.agent}:${turn.project}:${index}`, turn })),
    ...[...recentRows, ...extraDoneRows].map(row => ({ type: 'row' as const, key: `row:${row.key}`, row: guardedRow(row) })),
  ]
}

// The terminal draws the same cards as the page. The original item and key still guard each press.
const boardShelves = (view: View, pending: readonly PendingTurn[], s: Strings, messaging?: QueuedMessaging, isIdleOpen = false, routes?: BoardOptions['routes']) => {
  const model = currentBoardModel(view, pending, s, view.now, messaging, routes === undefined ? undefined : new Set(Object.keys(routes)))
  const needs = model.view!.needs
  const raw = boardItems(view, pending, isIdleOpen, true)
  const byKey = new Map(raw.map(item => [item.key, item]))
  const cards = (refs: typeof needs.cards, shelf?: BoardItem['shelf']): BoardItem[] => refs.flatMap(ref => {
    const item = byKey.get(ref.sourceKey ?? ref.key.replace(/^stuck:/, ''))
    return item === undefined ? [] : [{ ...item, shelf, ...(shelf === 'earlier' && ref.isAnswerableEarlier !== true ? { isReviewOnly: true as const } : {}) }]
  })
  const handledKeys = new Set(needs.handled)
  const current = cards(needs.cards.filter(ref => !handledKeys.has(ref.key)))
  const handled = cards(needs.cards.filter(ref => handledKeys.has(ref.key)), 'handled')
  const earlier = cards(needs.older, 'earlier')
  const waitingOthers = cards(needs.waitingOthers, 'waitingOthers')
  const currentKeys = new Set(current.map(item => item.key))
  const listedKeys = new Set([...current, ...handled].map(item => item.key))
  const rest = raw.filter(item => !listedKeys.has(item.key) && (item.type === 'row' || item.type === 'turn' && !item.turn.isQuestion))
  return { current, handled, earlier, waitingOthers, rest, currentKeys }
}

const watchItems = ({ current, handled, earlier, waitingOthers, rest }: ReturnType<typeof boardShelves>, state: BoardState): BoardItem[] => {
  const receipts = state.isOlderOpen || state.isIdleOpen ? handled : handled.slice(0, BOARD_WAITING_SHOWN)
  return [...current, ...receipts, ...(state.isOlderOpen ? [...earlier, ...waitingOthers] : []), ...rest]
}

export const boardWatchItems = (view: View, pending: readonly PendingTurn[], state: BoardState, s: Strings, messaging?: QueuedMessaging, routes?: BoardOptions['routes']): BoardItem[] =>
  watchItems(boardShelves(view, pending, s, messaging, state.isIdleOpen, routes), state)

// How many hand-kept tasks and questions of `items` share this one's project and title. Two
// such tasks have no block id to tell them apart and the second one is keyed `#2`; once the
// first is gone the second takes the first's key with the same words. The count is what
// changes when a twin comes or goes.
const twinsOf = (item: BoardItem, items: readonly BoardItem[]): number => {
  const [project, title] = item.type === 'ask' ? [item.ask.project, item.ask.task] : item.type === 'row' ? [item.row.project, item.row.title] : ['', '']
  const tasks = new Set<string>()
  for (const one of items) {
    if (one.type === 'row' && one.row.project === project && one.row.title === title) tasks.add(one.row.key)
    // A question's key is its task's key and the step's number.
    if (one.type === 'ask' && one.ask.project === project && one.ask.task === title) tasks.add(one.ask.key.replace(/::\d+$/, ''))
  }

  return tasks.size
}

// Which block a line is and the words it shows, as a short hash. A key names an AI's session or a hand-kept
// task's title (and a question's step number): the session can begin another task, and another task can take
// the title, or the same step be reworded, between a draw and a press. Whoever draws a line keeps its
// fingerprint, and a tick, an archive, a reply or a copy acts only while the line still has it.
// `items` are the lines drawn together with it: a hand-kept task has no block id, so its
// fingerprint also holds how many tasks share its project and title.
export const fingerprint = (item: BoardItem, items: readonly BoardItem[], isLineTick = false): string => {
  const session = item.type === 'ask' ? (item.ask.target?.session ?? item.ask.session) : item.type === 'row' ? (item.row.archive?.session ?? item.row.target?.session ?? '') : ''
  const parts =
    item.type === 'ask'
      ? [session, item.ask.target?.resume ?? '', item.ask.project, item.ask.task, item.ask.text, item.ask.note, item.ask.kind, JSON.stringify(item.ask.options)]
      : item.type === 'row'
        ? [session, item.row.target?.resume ?? '', item.row.project, item.row.title, item.row.next?.step ?? '', item.row.question ?? '', item.row.resume ?? '']
        : [item.turn.agent, item.turn.project, item.turn.text]
  // Card actions survive unrelated line moves; a tick's absolute line must still name the drawn step,
// and the positions of every task it could be mistaken for must be the ones drawn.
  // The hidden done date the board writes after a draw is not a change the person made, unless
  // another task shares this one's title: then a date may be all that tells the two apart.
  if (item.type === 'row') {
    const dated = twinsOf(item, items) > 1
    parts.push(item.row.stepTask?.expected ?? item.row.confirm?.expected ?? '', JSON.stringify(item.row.steps.map(({ line, ...step }) => dated ? step : { ...step, raw: withoutStamp(step.raw) })))
  }
  if (item.type === 'row' && isLineTick) parts.push(JSON.stringify([item.row.next?.line ?? null, item.row.steps.map(step => step.line), item.row.next?.guard?.lines ?? null]))
  if (item.type === 'ask' && isLineTick) parts.push(JSON.stringify([item.ask.step?.line ?? null, item.ask.step?.guard?.steps ?? null, item.ask.step?.guard?.task ?? null, item.ask.step?.guard?.lines ?? null]))
  if (item.type !== 'turn' && session === '') parts.push(String(twinsOf(item, items)))

  return sha256(parts.join('\u0000')).slice(0, 12)
}

// Preserve source positions, not folded display ordinals, through the writer's lock and retries.
export const guardStep = (ref: StepRef, items: readonly BoardItem[]): StepRef => {
  if (ref.guard !== undefined) return ref
  const item = items.find(one => one.type === 'row' && one.row.project === ref.project && one.row.title === ref.title && one.row.stepLines?.includes(ref.line))
  if (item?.type !== 'row' || item.row.stepTask == null) return ref
  const expected = item.row.stepTask.expected
  // An untitled task has no heading; its first source step anchors that candidate instead.
  const lines = [...new Set(items.flatMap(one => one.type === 'row' && one.row.project === ref.project && one.row.stepTask?.expected === expected ? [one.row.stepTask.line >= 0 ? one.row.stepTask.line : one.row.stepLines?.[0] ?? -1] : []))].sort((a, b) => a - b)
  return { ...ref, guard: { task: item.row.stepTask, steps: item.row.stepLines ?? [], lines } }
}

// The native pane draws from the view itself, not from board items: its press takes the same
// draw-time proof from the rows it drew, so a queued write refuses a moved step instead of
// ticking an identical twin now on the drawn line (#1228).
export const guardViewStep = (ref: StepRef, view: View): StepRef =>
  guardStep(ref, [...view.due, ...view.active, ...view.groups.flatMap(group => group.rows), ...view.idle, ...view.stopped, ...(view.recentAsking ?? []), ...(view.doneRows ?? [])].map(row => ({ type: 'row' as const, key: `row:${row.key}`, row })))

// What each key does on the selected line, so the footer lists only keys that do something.
export const answersOf = (ask: WaitingItem, s: Strings): string[] =>
  ask.native !== undefined ? [] : ask.kind === 'confirm' ? [s.yesAnswer, s.noAnswer] : ask.kind === 'choose' ? ask.options.slice(0, 9) : []

// The state with the chosen line's key set, so a key pressed later acts on the line that was
// on screen, or on nothing if that line has gone, and with every line's fingerprint as drawn.
// The script calls it each time it draws, and only then.
export const pinned = (state: BoardState, items: readonly BoardItem[]): BoardState => {
  const at = chosen(state, items)
  if (state.result !== undefined) {
    const item = items.find(item => item.key === state.result?.key)
    const revision = item === undefined ? '' : fingerprint(item, items)
    if (state.result.revision === null) state = { ...state, result: { ...state.result, revision } }
    else if (state.result.revision !== revision) state = { ...state, result: undefined, note: '', copyText: undefined }
  }
  if (state.key !== null && items[at]?.key !== state.key) return state

  return {
    ...state,
    selected: at,
    key: items[at]?.key ?? null,
    seen: Object.fromEntries(items.map(item => [item.key, fingerprint(item, items)])),
    seenTicks: Object.fromEntries(items.map(item => [item.key, fingerprint(item, items, true)])),
  }
}

export const boardKey = (state: BoardState, key: string, items: readonly BoardItem[], s: Strings = ZH_TW, routes: Readonly<Record<string, AnswerRoute>> = {}): { state: BoardState; action: BoardAction | null } => {
  if (key === 'q' || key === '\u0003') return { state, action: { type: 'quit' } }
  state = { ...state, note: '', tone: 'alert', copyText: undefined, result: undefined }
  const last = Math.max(0, items.length - 1)
  const at = chosen(state, items)
  const item = items[at]
  const isGone = state.key !== null && item?.key !== state.key
  const moved = (selected: number): { state: BoardState; action: null } => ({ state: { ...state, selected, key: items[selected]?.key ?? null, note: '' }, action: null })
  if (key === 'up' || key === 'k') return moved(Math.max(0, at - 1))
  if (key === 'down' || key === 'j') return moved(Math.min(last, at + 1))
  // The legacy action name now opens the same live page as the desktop command.
  if (key === 'o') return { state, action: { type: 'html' } }
  if (key === 'i') return { state: { ...state, isIdleOpen: !state.isIdleOpen, selected: 0, key: null, open: null, note: state.isIdleOpen ? s.pressClosed : s.pressOpened, tone: 'done', seen: {}, seenTicks: {} }, action: null }
  if (key === 'l') return { state: { ...state, isOlderOpen: !state.isOlderOpen, selected: 0, key: null, open: null, note: state.isOlderOpen ? s.pressClosed : s.pressOpened, tone: 'done', seen: {}, seenTicks: {} }, action: null }
  if (key === 'u') return { state, action: { type: 'unhide', key: null } }
  // Archive now, as the page's button under Done recently does: every finished task goes at once.
  if (key === 't') return { state, action: { type: 'tidy' } }
  if (key === 's') return { state, action: { type: 'style' } }
  if (item === undefined) return { state: { ...state, note: s.pressNothing }, action: null }
  state = { ...state, result: { key: item.key, revision: fingerprint(item, items), label: item.type === 'ask' ? item.ask.task : item.type === 'row' ? item.row.title : item.turn.project } }
  // The line under the cursor changed since the screen was drawn: choose what is there now and
  // let the person look before a key acts on it.
  const changed = { state: { ...state, selected: at, key: item.key, note: s.boardLineChanged }, action: null }
  if (isGone) return changed
  // A tick, an archive or a copy of what to say acts on the line as the last draw showed it: the
  // same key can now be another session's block, or the same step reworded.
  const isSeen = state.seen === null || state.seen[item.key] === fingerprint(item, items)
  if ((key === 'x' || key === 'a' || key === 'd' || key === 'c' || key === 'h') && !isSeen) return changed
  if (key === 'enter' || key === ' ') return { state: { ...state, selected: at, key: item.key, open: state.open === item.key ? null : item.key, note: state.open === item.key ? s.pressClosed : s.pressOpened, tone: 'done' }, action: null }
  if (item.type === 'ask') {
    const { ask } = item
    if (key === 'x' && item.isReviewOnly !== true && ask.step !== null) {
      if (state.seen !== null && state.seenTicks?.[item.key] !== fingerprint(item, items, true)) return changed
      return { state, action: { type: 'tick', ref: guardStep(ask.step, items) } }
    }
    if (key === 'h' && ask.hideKey !== '' && ask.canHide !== false) return { state, action: { type: 'hide', key: ask.hideKey, text: ask.text } }
    if (key === 'c' && item.isReviewOnly !== true && (ask.command ?? ask.link) !== null) return { state, action: { type: 'copy', text: plain((ask.command ?? ask.link) as string) } }
    // Copy an actionable command on demand; a raw session id is not a clipboard action.
    const back = replyHint(ask, s).reopen
    if (key === 'c' && item.isReviewOnly !== true && back !== null) return { state, action: { type: 'copy', text: plain(back) } }
    const answers = item.isReviewOnly === true ? [] : answersOf(ask, s)
    const pick = ask.kind === 'confirm' ? ['y', 'n'].indexOf(key) : /^[1-9]$/.test(key) ? Number(key) - 1 : -1
    const answer = pick >= 0 ? answers[pick] : undefined
    // Where the running page can answer into the session, the key sends the answer, as the
    // page's button does; elsewhere it copies it to paste into the agent.
    const route = routes[item.key]
    if (answer !== undefined) {
      if (!isSeen) return changed
      return route !== undefined ? { state, action: { type: 'send', key: item.key, text: plain(answer), route } } : { state, action: { type: 'copy', text: plain(answer) } }
    }
    // Said only when asked: a live session's question is that session's to take off the board.
    if (key === 'a' && ask.archive !== undefined) return { state, action: { type: 'archive', ref: ask.archive, title: ask.task } }
    if (key === 'a' && isLiveAsk(ask)) return { state: { ...state, note: s.archiveLive, tone: 'quiet' }, action: null }
  }
  if (item.type === 'row') {
    const { row } = item
    if (key === 'x' && row.next !== null) {
      if (state.seen !== null && state.seenTicks?.[item.key] !== fingerprint(item, items, true)) return changed
      return { state, action: { type: 'tick', ref: guardStep(row.next, items) } }
    }
    if (key === 'a' && row.archive !== null) return { state, action: { type: 'archive', ref: row.archive, title: row.title } }
    if (key === 'a' && (row.auto === 'working' || row.auto === 'waiting')) return { state: { ...state, note: s.archiveLive, tone: 'quiet' }, action: null }
    if (key === 'd' && row.confirm != null) return { state, action: { type: 'done', ref: row.confirm, title: row.title } }
    if (key === 'c' && row.resume !== null) return { state, action: { type: 'copy', text: plain(row.resume) } }
  }

  return { state: { ...state, note: s.pressNothing }, action: null }
}

const keysFor = (item: BoardItem | undefined, s: Strings, routes: Readonly<Record<string, AnswerRoute>>): string[] => {
  if (item === undefined) return []
  if (item.type === 'ask') {
    const { ask } = item
    const answers = item.isReviewOnly === true ? [] : answersOf(ask, s)
    const isSent = routes[item.key] !== undefined
    return [
      ...(item.isReviewOnly !== true && ask.step !== null ? [s.boardKeyTick] : []),
      ...(answers.length === 0 ? [] : ask.kind === 'confirm' ? [isSent ? s.boardKeyConfirmSend : s.boardKeyConfirm] : [isSent ? s.boardKeyOptionsSend(answers.length) : s.boardKeyOptions(answers.length)]),
      ...(item.isReviewOnly === true ? [] : (ask.command ?? ask.link) !== null
        ? [s.boardKeyCopyCommand]
        : replyHint(ask, s).reopen !== null
          ? [s.boardKeyCopyResume]
          : []),
      ...(ask.hideKey !== '' && ask.canHide !== false ? [s.boardKeyHide] : []),
      // A card that says the window may be closed archives with a (#1092), so its footer says so.
      ...(ask.archive !== undefined ? [s.boardKeyArchive] : []),
    ]
  }
  if (item.type === 'row') {
    const { row } = item
    return [...(row.next !== null ? [s.boardKeyTick] : []), ...(row.confirm != null ? [s.boardKeyDone] : []), ...(row.archive !== null ? [s.boardKeyArchive] : []), ...(row.resume !== null ? [s.boardKeyCopyResume] : [])]
  }

  return []
}

// Nothing on the board at all, not even something finished: the screen says how work comes.
export const isEmptyBoard = (view: View, pending: readonly PendingTurn[]): boolean =>
  boardItems(view, pending, true, true).length === 0 && view.recent.length === 0

// The agents that reported to this board: from the names of their turns in progress-inbox
// (`codex-turn-…`), and from the blocks it shows. A block with no agent is Claude Code's.
const INBOX_AGENT = /^([a-z0-9]+)-(?:prompt|turn|end)-/
export const boardAgents = (inbox: readonly string[], view: View, pending: readonly PendingTurn[]): string[] => [
  ...new Set([
    ...inbox.map(name => INBOX_AGENT.exec(name)?.[1] ?? ''),
    ...[...view.groups.flatMap(group => group.rows), ...view.idle, ...view.stopped].map(row => row.agent || (row.auto === null ? '' : 'claude')),
    ...(view.finished ?? []).map(item => item.agent || 'claude'),
    ...pending.map(turn => turn.agent),
  ].filter(agent => agent !== '')),
]

// The questions the running page answers into their session, from the board it serves
// (`/api/board`): the same fields its buttons send back.
export const routesOf = (model: unknown): Record<string, AnswerRoute> => {
  const asks = (model as { asks?: unknown } | null)?.asks
  const routes: Record<string, AnswerRoute> = {}
  if (!Array.isArray(asks)) return routes
  const text = (value: unknown): string => (typeof value === 'string' ? value : '')
  for (const one of asks as unknown[]) {
    if (one === null || typeof one !== 'object') continue
    const ask = one as Record<string, unknown>
    const key = text(ask.key)
    if (key === '') continue
    const fields = { agent: text(ask.agent), session: text(ask.session), asked: text(ask.text), fp: text(ask.fp) }
    const delivery = ask.delivery as Record<string, unknown> | null | undefined
    // A mailbox card (a hook or plugin that takes the message at a turn) is answered by the same message route as a live one.
    if ((ask.send === 'connected' || ask.send === 'mailbox') && delivery != null && typeof delivery === 'object' && text(delivery.id) !== '' && text(delivery.turn) !== '') routes[key] = { mode: 'connected', ...fields, delivery: { id: text(delivery.id), turn: text(delivery.turn), agent: text(delivery.agent) } }
    else if (ask.send === 'send') routes[key] = { mode: 'send', ...fields }
  }

  return routes
}

// The terminal board is drawn on the terminal's second screen, which leaving gives back as it was.
export const SCREEN_ENTER = '\u001b[?1049h\u001b[?25l'
export const SCREEN_LEAVE = '\u001b[?25h\u001b[?1049l'

// One write per change, with no clearing of the whole screen, so nothing flickers: the cursor
// home, each line cleared to its end, and everything below the last cleared. Null when the screen
// is what was drawn last, so nothing is written. With the terminal's height known, a board longer
// than the screen keeps its last line and drops what does not fit, so the terminal never scrolls.
// `focus` is the selected line's first and last screen line: the window moves to show it, since
// the keys act on that line and the second screen has no scrollback to find it in.
// `under` stays below the board and takes `underRows` of the rows: a long line in it is left for the terminal to wrap, so a
// command there is still copied as one line, and the board keeps its keys line above it.
export const frame = (previous: string | null, screen: string, height = 0, focus: readonly [number, number] | null = null, under: readonly string[] = [], underRows = under.length): string | null => {
  if (screen === previous) return null
  const all = screen.replace(/\n+$/, '').split('\n')
  const rows = height > 0 ? Math.max(2, height - underRows) : 0
  const room = rows - 1
  const body = all.slice(0, -1)
  const from = focus === null ? 0 : Math.max(0, Math.min(focus[0], focus[1] - room + 1, body.length - room))
  const shown = rows > 1 && all.length > rows ? [...body.slice(from, from + room), all.at(-1) ?? ''] : all

  return `\u001b[H${[...shown, ...under].map(line => `${line}\u001b[K`).join('\n')}\u001b[J`
}

// A terminal has few rows and what follows its header is cut first, so what happened to a damaged file (#2771) is told
// there only while no line above the list names something to act on.
const toldOf = (view: View): string => view.warning || view.details || view.isSharedLockBlocked ? '' : view.told ?? ''

export const boardScreen = (view: View, pending: readonly PendingTurn[], state: BoardState, s: Strings = ZH_TW, o: BoardOptions = { width: 80, isColor: false }): string =>
  boardLayout(view, pending, state, s, o).screen

// The screen and where on it the selected line is (its heading, row and open lines), for `frame`.
export const boardLayout = (view: View, pending: readonly PendingTurn[], state: BoardState, s: Strings = ZH_TW, o: BoardOptions = { width: 80, isColor: false }): { screen: string, focus: readonly [number, number] | null } => {
  const c = paint(o)
  const isWide = isWideLang(s)
  const cut = (raw: string, width: number): string => fit(raw, width, isWide)
  const cols = (text: string): number => displayColumns(text, isWide)
  const wrap = (text: string, width: number): string[] => wrapNote(text, width, isWide)
  // What stopped the board from saving, or what to run, is read whole: over more lines, not cut and not left to the terminal to wrap.
  const notice = (ink: Ink, text: string): string[] => wrap(text, o.width).map(line => c(ink, line))
  const routes = o.routes ?? {}
  const shelves = boardShelves(view, pending, s, o.messaging, state.isIdleOpen, routes)
  const items = watchItems(shelves, state)
  const counts = countLine(view, pending, s, c, o.messaging, o.width)
  const earlier = shelves.earlier.length + view.hidden.length
  const shelfLabels = [earlier > 0 ? s.groupOlderCount(earlier) : '', shelves.waitingOthers.length > 0 ? s.groupWaitOthersCount(shelves.waitingOthers.length) : ''].filter(Boolean)
  const shelved = new Set([...view.idle, ...view.stopped].map(row => row.key))
  const titleCounts = new Map<string, number>()
  const seenTaskTitles = new Set<string>()
  for (const item of items) {
    if (item.type === 'row') {
      const session = item.row.target?.session || item.row.confirm?.session || item.row.archive?.session || ''
      const taskKey = session !== '' ? `s:${session}` : item.row.key
      if (seenTaskTitles.has(taskKey)) continue
      seenTaskTitles.add(taskKey)
      titleCounts.set(item.row.title, (titleCounts.get(item.row.title) ?? 0) + 1)
    } else if (item.type === 'ask' && !item.key.startsWith('older:') && item.ask.task !== '') {
      const session = item.ask.target?.session || item.ask.sessionId || item.ask.session
      const taskKey = session !== '' ? `s:${session}` : item.ask.key.replace(/::\d+$/, '')
      if (seenTaskTitles.has(taskKey)) continue
      seenTaskTitles.add(taskKey)
      titleCounts.set(item.ask.task, (titleCounts.get(item.ask.task) ?? 0) + 1)
    }
  }
  const at = chosen(state, items)
  // A title on the left and its agent and age on the right, so the ages end in one column.
  const titledFor = (widthOf: (text: string) => number, cutWith: (raw: string, width: number) => string) =>
    (indent: number, title: string, meta: string, isHere: boolean, ink?: Ink): string => {
      const room = o.width - indent - 2
      const right = meta === '' ? '' : cutWith(meta, Math.max(0, Math.min(30, room - 14)))
      const left = cutWith(title, room - (right === '' ? 0 : widthOf(right) + 2))
      const gap = right === '' ? '' : ' '.repeat(Math.max(2, room - widthOf(left) - widthOf(right)))
      return `${isHere ? c(ink ?? 'bold', left, true) : ink === undefined ? left : c(ink, left)}${gap}${c('quiet', right)}`
    }
  const titled = titledFor(cols, cut)
  const muted = (text: string, indent: string): string[] => wrap(text, o.width - indent.length - 2).map(part => `${indent}${c('quiet', part)}`)
  const result = state.result
  const resultItem = result === undefined ? undefined : items.find(item => item.key === result.key)
  const hasResult = result === undefined || result.revision === null || result.revision === (resultItem === undefined ? '' : fingerprint(resultItem, items))
  const unconfirmedDone = (view.doneRows ?? []).filter(row => row.confirm != null)
  const extraDone = unconfirmedDone.filter(row => !view.recent.some(one => one.key === row.key))
  const recentList = [...view.recent, ...extraDone.map(row => ({ key: row.key, project: row.project, title: row.title, when: row.when, questions: row.questions }))]
  const recentRowKeys = new Set([...(view.recentAsking ?? []), ...unconfirmedDone].map(row => row.key))
  const askItems = shelves.current
  const rowItems = shelves.rest.filter(one => one.type === 'row' && !recentRowKeys.has(one.row.key))
  const selectedItem = items[at]

  const renderWatch = (waitingCap: number, activeCap: number, compactMode: 'none' | 'rows' | 'all', compactHeader: boolean, maxRecent: number): { lines: string[]; focus: readonly [number, number] | null } => {
    const lines: string[] = compactHeader
      ? [
          counts,
          ...(view.isSharedLockBlocked ? notice('alert', s.sharedLockTerminal) : []),
          ...(view.warning ? notice('alert', view.warning) : []),
          ...(view.details ? notice('quiet', view.details) : []),
          ...(toldOf(view) ? notice('alert', toldOf(view)) : []),
          ...(() => {
            const stoppedAsking = view.stoppedAsking ?? 0
            // The counts stay visible longest, and the older questions share one key.
            const folded = [
              stoppedAsking > 0 ? s.stoppedAsking(stoppedAsking) : '',
              ...shelfLabels,
              view.hidden.length > 0 ? s.hiddenCount(view.hidden.length) : '',
              view.idle.length > 0 ? s.idleCount(view.idle.length) : '',
              view.stopped.length > 0 ? s.stoppedCount(view.stopped.length) : '',
              stoppedAsking > 0 || shelfLabels.length > 0 ? s.boardKeyOlder : '',
              view.hidden.length > 0 ? s.boardKeyShowHidden : '',
              view.idle.length + view.stopped.length > 0 ? s.boardKeyIdle : '',
              view.background ?? '',
            ].map(plain).filter(part => part !== '')
            const summary = folded.join(' · ')
            if (cols(summary) <= o.width) return summary === '' ? [] : [c('quiet', summary)]
            while (folded.length > 0) {
              folded.pop()
              const shortened = [...folded, '…'].join(' · ')
              if (cols(shortened) <= o.width) return [c('quiet', shortened)]
            }
            return []
          })(),
          '',
        ]
      : [
          counts,
          ...(view.isSharedLockBlocked ? notice('alert', s.sharedLockTerminal) : []),
          ...(view.warning ? notice('alert', view.warning) : []),
          ...(view.details ? notice('quiet', view.details) : []),
          ...(toldOf(view) ? notice('alert', toldOf(view)) : []),
          ...((view.stoppedAsking ?? 0) > 0 ? [c('quiet', cut(`${s.stoppedAsking(view.stoppedAsking!)} · ${s.boardKeyOlder}`, o.width))] : []),
          ...(view.hidden.length === 0 ? [] : [c('quiet', cut(`${s.hiddenCount(view.hidden.length)} · ${s.boardKeyShowHidden}`, o.width))]),
          ...shelfLabels.map(label => c('quiet', cut(`${label} · ${s.boardKeyOlder}`, o.width))),
          ...(view.idle.length + view.stopped.length === 0 ? [] : [c('quiet', cut([
            view.idle.length === 0 ? '' : s.idleCount(view.idle.length),
            view.stopped.length === 0 ? '' : s.stoppedCount(view.stopped.length),
            s.boardKeyIdle,
          ].filter(part => part !== '').join(' · '), o.width))]),
          ...(view.background ? [c('quiet', cut(view.background, o.width))] : []),
          '',
        ]
    const resultLines = (indent: string): void => {
      if (!hasResult) return
      if (state.copyText !== undefined) lines.push(`${indent}${c('alert', cut(s.boardCopyFailed(''), o.width - indent.length))}`, plain(state.copyText))
      else if (state.note !== '' && !(view.isSharedLockBlocked && state.note === s.sharedLockTerminal)) {
        const notes = wrap(state.note, o.width - indent.length)
        lines.push(...notes.map(line => `${indent}${c(state.tone ?? 'done', line)}`))
      }
    }
    // A line that went with the press (a question hidden with h) leaves its note under its task's
    // row when that still shows, so the task's title is not told twice.
    const isOrphan = result !== undefined && resultItem === undefined && hasResult && state.note !== ''
    const host = isOrphan ? items.find(item => item.type === 'row' && item.row.title === result.label)?.key ?? null : null
    let section = ''
    let focus: readonly [number, number] | null = null
    const rowDetails = (row: TaskRow): void => {
      if (row.question) lines.push(`    ${cut(row.question, o.width - 6)}`)
      if (row.context) lines.push(`    ${c('quiet', cut(row.context, o.width - 6))}`)
      for (const step of row.steps) {
        const tone = step.status === 'waiting' ? 'waiting' : step.status === 'blocked' ? 'alert' : step.isCurrent ? 'accent' : step.status === 'done' ? 'quiet' : null
        const line = cut(stepLine(step), o.width - 6)
        lines.push(`    ${tone === null ? line : c(tone, line)}`)
      }
      if (row.handoff) lines.push(`    ${c('quiet', cut(row.handoff, o.width - 6))}`)
    }
    const askIdx = selectedItem === undefined ? -1 : askItems.findIndex(one => one.key === selectedItem.key)
    const rowIdx = selectedItem === undefined ? -1 : rowItems.findIndex(one => one.key === selectedItem.key)
    const isSelectedAsk = askIdx >= 0
    const isSelectedActiveRow = rowIdx >= 0
    const effWaiting = isSelectedAsk ? Math.max(1, waitingCap) : waitingCap
    const effActive = isSelectedActiveRow ? Math.max(1, activeCap) : activeCap
    const capped = cappedLists(askItems, rowItems, effWaiting, effActive, Math.max(0, askIdx - effWaiting + 1), Math.max(0, rowIdx - effActive + 1))
    const shownKeys = new Set([...capped.asks.map(one => one.key), ...capped.rows.map(one => one.key)])
    const lastAskKey = capped.asks.at(-1)?.key
    const lastRowKey = capped.rows.at(-1)?.key
    const drawItem = (item: BoardItem, index: number): void => {
      const isHere = index === at
      const isOpen = state.open === item.key
      const mark = isHere ? c('accent', '›', true) : ' '
      const needs = item.type === 'row' ? boardNeeds(view, item.row, shelved.has(item.row.key)) : null
      const isWorking = item.type === 'row' && item.row.auto === 'working' && !shelved.has(item.row.key) && needs === null
      // A question has its own line under Waiting on you, so its row stays with its project.
      const isStuck = needs?.kind === 'stuck'
      // Each heading leads with the status mark the page and the pane use (#2270): ⚠ needs you, ⊗ stuck,
      // ◐ in progress, ● turns not taken in yet; a project heading has none.
      // Waiting on others is work under way elsewhere, so it takes the in-progress ring; answers already queued take none.
      const markKind: MarkKind | null = item.shelf === 'handled' ? null : item.shelf === 'earlier' ? 'needs' : item.shelf === 'waitingOthers' ? 'working' : shelves.currentKeys.has(item.key) ? (isStuck ? 'failed' : 'needs') : item.type === 'row' ? (isWorking || compactMode !== 'none' ? 'working' : null) : 'fresh'
      const words =
        item.shelf === 'handled' ? s.boardQueuedCount(shelves.handled.length) : item.shelf === 'earlier' ? s.sectionOlderQuestions : item.shelf === 'waitingOthers' ? s.groupWaitOthersCount(shelves.waitingOthers.length) : shelves.currentKeys.has(item.key) ? (isStuck ? s.pgNeeds : s.sectionWaiting) : item.type === 'row' ? (isWorking || compactMode !== 'none' ? s.sectionActive : item.row.project) : s.boardInbox
      const head = markKind === null ? words : `${MARK_GLYPH[markKind]} ${words}`
      const headKey = item.type === 'row' && !isWorking && !isStuck && compactMode === 'none' ? `project:${head}` : head
      if (headKey !== section) {
        if (section !== '' && compactMode === 'none') lines.push('')
        lines.push(c(markKind ?? (item.shelf === 'handled' ? 'quiet' : 'project'), cut(head, o.width), true))
        section = headKey
      }
      if (item.type === 'ask') {
        const { ask } = item
        const name = agentOf(ask.agent, ask.where !== 'manual', s)
        // An age the board does not know is left out of the column rather than said there.
        lines.push(`${mark} ${titled(2, `${s.chip(s.ask[ask.kind])}${ask.text}`, [name, ask.when === s.questionAgeUnknown ? '' : ask.when].filter(part => part !== '').join(' · '), isHere)}`)
        if (result?.key === item.key) resultLines('    ')
        if (compactMode !== 'all' || isHere || isOpen) lines.push(`    ${c('project', cut(ask.project + (ask.task ? ` › ${ask.task}` : ''), o.width - 6))}`)
        if (compactMode !== 'all' || isHere || isOpen) {
          const message = messageLine(view, item.key.startsWith('older:') ? { ...ask, nativeSession: undefined } : ask, s, o)
          if (message !== null) lines.push(message)
          if (ask.task && ask.context && (titleCounts.get(ask.task) ?? 0) > 1) lines.push(`    ${c('quiet', cut(ask.context, o.width - 6))}`)
          // A Codex card with no process to check, quiet past two minutes (#1092): `a` archives it.
          if (ask.mayBeClosed === true) lines.push(`    ${c('quiet', cut(s.windowMayBeClosed, o.width - 6))}`)
        }
        if (isOpen || isHere) {
          if (ask.canHide === false || item.isReviewOnly === true && ask.isKept !== true) lines.push(`    ${c('quiet', cut(s.questionReviewOnly, o.width - 6))}`)
          if (ask.note) lines.push(`    ${cut(ask.note, o.width - 6)}`)
          // Answered in the agent's own window: its options are listed as plain text, with no key that sends or copies one.
          if (ask.native !== undefined) {
            ask.native.options.forEach(option => lines.push(`    · ${cut(option, o.width - 8)}`))
            lines.push(...muted(s.nativeAnswerIn(agentLabel(ask.native.agent, s)), '    '))
          }
          const answers = item.isReviewOnly === true ? [] : answersOf(ask, s)
          answers.forEach((answer, n) => lines.push(`    ${c('accent', ask.kind === 'confirm' ? (n === 0 ? 'y' : 'n') : String(n + 1), true)} ${cut(answer, o.width - 8)}`))
          // Whether the key answers or only copies, said on the line: without a session that takes
          // it, the question stays until the person answers in the agent and hides it here.
          if (answers.length > 0) {
            const keys = ask.kind === 'confirm' ? 'y/n' : `1–${answers.length}`
            const route = routes[item.key]
            lines.push(...muted(route !== undefined ? s.boardAnswerSends(keys, agentOf(route.agent, true, s)) : name === '' ? s.boardAnswerCopies(keys) : s.boardAnswerCopiesTo(keys, name), '    '))
          }
          if (item.isReviewOnly !== true && ask.command !== null) lines.push(`    ${c('accent', cut(`$ ${ask.command}`, o.width - 6))}`)
          // The way back to the session, never cut, with which command c copies.
          if (item.isReviewOnly !== true && ask.where === 'other' && ask.native === undefined) {
            // Its folder and session id stay off the screen, as everywhere on the board; c copies
            // the whole command.
            const back = (ask.command ?? ask.link) === null ? replyHint(ask, s).reopen : null
            lines.push(...muted(back === null || ask.resumeVia === null ? s.boardAnswerIn(name) : s.boardAnswerInCopy(name, `${plain(ask.resumeVia)} …`), '    '))
          }
        }
        return
      }
      if (item.type === 'row') {
        const { row } = item
        const name = agentOf(row.agent, row.auto !== null, s)
        if (compactMode !== 'none' && !isHere && !isOpen) {
          const title = isSameName(row.project, row.title) ? row.title : `${row.project} › ${row.title}`
          lines.push(`${mark} ${titled(2, title, [name, row.when].filter(part => part !== '').join(' · '), isHere)}`)
          if (result?.key === item.key || host === item.key) resultLines('    ')
          return
        }
        lines.push(`${mark} ${titled(2, row.title, [name, row.when].filter(part => part !== '').join(' · '), isHere)}`)
        if (result?.key === item.key || host === item.key) resultLines('    ')
        const badge = row.due ? `⚑ ${row.due.left}` : ''
        const reserve = badge === '' ? 0 : cols(badge) + 2
        // Under In progress a row also names its project, which has no heading there.
        const lead = [(isWorking || isStuck || compactMode !== 'none') && !isSameName(row.project, row.title) ? row.project : '', row.total > 0 ? `${row.done}/${row.total}` : ''].filter(part => part !== '').map(part => `${part} · `).join('')
        // The step it is on, in the accent colour, where its status only says that it works.
        // An unsure row keeps its derived status: the step it is on is the lifecycle
        // placeholder, which would hide the unsure wording with its age (#1317).
        const isUnsureRow = row.rowState === 'unsure' && row.auto !== 'ended'
        const step = needs === null && !isUnsureRow && row.isChatReplied !== true && (row.tone === 'quiet' || row.tone === 'accent')
          ? row.steps.find(one => one.isCurrent && one.isReplyPending !== true && (one.status === 'doing' || one.status === 'todo')) : undefined
        const bar = rowBar(row, o, isWide)
        const barRoom = bar.width === 0 ? 0 : bar.width + 1
        const status = cut(`${lead}${needs !== null ? needsWords(needs, s) : step === undefined ? row.status : `${MARK[step.status] ?? '○'} ${step.text}`}`, o.width - 6 - reserve - barRoom)
        const quiet = status.startsWith(lead) ? lead : ''
        lines.push(`    ${bar.width === 0 ? '' : `${bar.text} `}${c('quiet', quiet)}${c(needs === null ? toneInk(row.tone, step !== undefined) : 'waiting', status.slice(quiet.length))}${badge === '' ? '' : `  ${c('alert', badge)}`}`)
        const message = messageLine(view, row, s, o)
        if (message !== null) lines.push(message)
        if (row.runs) lines.push(`    ${c('quiet', cut(row.runs, o.width - 6))}`)
        const fallback = fallbackMessageLine(view, row, s, o)
        if (fallback !== null) lines.push(fallback)
        if (!isOpen && row.context && (titleCounts.get(row.title) ?? 0) > 1) lines.push(`    ${c('quiet', cut(row.context, o.width - 6))}`)
        if (isOpen) rowDetails(row)
        return
      }
      const { turn } = item
      lines.push(`${mark} ${titled(2, `${[turn.project, agentLabel(turn.agent, s)].filter(part => part !== '').join(' · ')}: ${turn.text}`, '', isHere)}`)
      if (result?.key === item.key) resultLines('    ')
    }
    items.forEach((item, index) => {
      if (item.type === 'row' && recentRowKeys.has(item.row.key)) return
      if (item.shelf !== 'handled' && (shelves.currentKeys.has(item.key) || item.type === 'row') && !shownKeys.has(item.key)) return
      const from = lines.length
      drawItem(item, index)
      if (index === at) focus = [from, lines.length - 1]
      if (item.key === lastAskKey && capped.moreAsks > 0) lines.push(`  ${c('quiet', s.groupMore(capped.moreAsks))}`)
      if (item.key === lastRowKey && capped.moreRows > 0) lines.push(`  ${c('quiet', s.groupMore(capped.moreRows))}`)
    })
    if (isOrphan && host === null) {
      lines.push('', `  ${cut(result.label, o.width - 4)}`)
      resultLines('    ')
    }
    // What finished, as on the page, with its Archive now: t moves all of it at once.
    const drawRecentItem = (item: (typeof recentList)[number]): void => {
      const index = items.findIndex(one => one.type === 'row' && one.row.key === item.key)
      const selectable = items[index]
      const isHere = index >= 0 && index === at
      const from = lines.length
      lines.push(`${isHere ? c('accent', '›', true) : ' '} ${c('done', '✓')} ${titled(4, `${item.project} › ${item.title}`, item.when, isHere, 'quiet')}`)
      if (selectable !== undefined && (result?.key === selectable.key || host === selectable.key)) resultLines('    ')
      const message = doneMessageLine(view, item.key, s, o)
      if (message !== null) lines.push(message)
      // Open, its steps say the question themselves.
      if (selectable?.type === 'row' && state.open === selectable.key) rowDetails({ ...selectable.row, question: null })
      else for (const question of item.questions ?? []) lines.push(`    ${cut(`${question.text}${question.note ? ` — ${question.note}` : ''}`, o.width - 6)}`)
      if (isHere) focus = [from, lines.length - 1]
    }
    if (recentList.length > 0) {
      if (recentList.length > maxRecent) {
        if (lines.at(-1) !== '') lines.push('')
        lines.push(`${c('done', cut(`✓ ${s.sectionRecent} (${recentList.length})`, o.width), true)}${c('quiet', cut(`  ${s.boardKeyArchiveDone}`, o.width - cols(`✓ ${s.sectionRecent} (${recentList.length})`)))}`)
        if (selectedItem?.type === 'row' && recentRowKeys.has(selectedItem.row.key)) {
          const selectedRecent = recentList.find(one => one.key === selectedItem.row.key)
          if (selectedRecent !== undefined) drawRecentItem(selectedRecent)
        }
      } else {
        const heading = `✓ ${s.sectionRecent}`
        if (lines.at(-1) !== '') lines.push('')
        lines.push(`${c('done', cut(heading, o.width), true)}${c('quiet', cut(`  ${s.boardKeyArchiveDone}`, o.width - cols(heading)))}`)
        for (const item of recentList) drawRecentItem(item)
      }
    }
    if (isEmptyBoard(view, pending)) {
      // As the page's first screen: which agents report here, and how their work comes.
      const agents = [...new Set((o.agents ?? []).map(agent => agentLabel(agent, s)))]
      lines.push(c('quiet', s.empty), ...muted(agents.length === 0 ? s.boardNoAgents : s.boardAgentsHere(agents.join(', ')), ''), ...muted(s.boardEmptyHow, ''))
    }
    // The line's own keys give way first, so the keys that move and quit always show.
    // The bulk-archive key is not on that line: it would push the line's own keys off
    // (the answer hints must stay complete), so it gets its own line, and only when the
    // board has stopped rows to clean.
    const own = keysFor(items[at], s, routes).join(' · ')
    if (compactMode === 'none') lines.push('')
    // In a narrow window the moving keys give up their words first: whole, they would leave the line's own keys no room.
    const moves = o.width - cols(s.boardKeysMove) < (own === '' ? 0 : OWN_KEYS_ROOM) ? s.boardKeysMoveShort : s.boardKeysMove
    lines.push(c('quiet', own === '' ? cut(moves, o.width) : `${fitWords(own, o.width - cols(moves) - cols(' · ') - 1, isWide)} · ${moves}`))
    if (view.stopped.length > 0 && compactMode === 'none') lines.push(c('quiet', s.boardKeyBulkArchive))
    if (result === undefined) resultLines('')
    for (const line of (compactHeader ? (view.health ?? []).slice(0, 1) : view.health ?? [])) lines.push(...wrap(line, o.width - 2).map(part => c('quiet', part)))
    return { lines, focus }
  }

  if (state.isIdleOpen || state.isOlderOpen) {
    const out = renderWatch(BOARD_WAITING_SHOWN, rowItems.length, 'none', false, recentList.length)
    return { screen: `${out.lines.join('\n')}\n`, focus: out.focus }
  }
  const shouldCap = askItems.length > BOARD_WAITING_SHOWN || rowItems.length > BOARD_ACTIVE_SHOWN || recentList.length > BOARD_ACTIVE_SHOWN
  if (!shouldCap) {
    const full = renderWatch(askItems.length, rowItems.length, 'none', false, recentList.length)
    if (full.lines.length <= WATCH_MAX_LINES || view.health?.length) return { screen: `${full.lines.join('\n')}\n`, focus: full.focus }
  }
  const attempts: Array<readonly [number, number, 'none' | 'rows' | 'all', boolean, number]> = [
    [BOARD_WAITING_SHOWN, BOARD_ACTIVE_SHOWN, 'none', true, 3],
    [BOARD_WAITING_SHOWN, BOARD_ACTIVE_SHOWN, 'rows', true, 1],
    [BOARD_WAITING_SHOWN, BOARD_ACTIVE_SHOWN, 'all', true, 0],
  ]
  for (let r = BOARD_ACTIVE_SHOWN - 1; r >= 0; r--) attempts.push([BOARD_WAITING_SHOWN, r, 'all', true, 0])
  for (let w = BOARD_WAITING_SHOWN - 1; w >= 1; w--) attempts.push([w, 0, 'all', true, 0])
  let chosenLayout = renderWatch(1, 0, 'all', true, 0)
  for (const [wCap, rCap, compactMode, compactHeader, maxRecent] of attempts) {
    const next = renderWatch(wCap, rCap, compactMode, compactHeader, maxRecent)
    chosenLayout = next
    if (next.lines.length <= WATCH_MAX_LINES) break
  }
  return { screen: `${chosenLayout.lines.join('\n')}\n`, focus: chosenLayout.focus }
}
