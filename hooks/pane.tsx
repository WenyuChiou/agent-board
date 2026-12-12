import type {
  BoxProps,
  ButtonProps,
  ElementConstructor,
  InputProps,
  LinkProps,
  RenderElement,
  RenderSurface,
  TextProps,
} from 'claude-code'

import type { PressOutcome, ProgressAnswer, ProgressPressResult, ProgressStepStatus, ResolveResult } from '../types'
import type { Strings } from './i18n'
import { ZH_TW } from './i18n'
import { displayColumns } from './board'
import { NEEDS_SHOWN } from './question-aging'
import { agentLabel } from './strings'
import { askColor, MARK_GLYPH, stepColor, toneColor } from './palette'
import type { Palette } from './palette'
import { isLiveAsk, OLDER_SHOWN, PROJECT_SHOWN, questionHead, replyHint } from './view'
import { receiptMessage, receiptStatus } from './receipt-view'
import type { StatusMessage, StatusTone } from './message-status'
import type { Message } from './messaging'
import { barPieces, barRole, DEFAULT_BAR_STYLE } from './progress-bar'
import type { BarStyle, Cell } from './progress-bar'
import type { Focus, PrView, StepRef, TaskRow, Tone, View, ViewStep, WaitingItem } from './view'

const shortContext = (text: string): string => text.length <= 400 ? text : `${text.slice(0, 399).trimEnd()}…`

// The pane's drawing, from the view and a set of actions; it never touches the engine,
// so every press goes through an action register.tsx wires up.
//
// It answers the person's questions in the order they ask them, and shows more only when
// asked (progressive disclosure):
//   1. Does anything need me?   the counts, then the one most pressing thing, with the
//                               buttons its kind calls for (ask.ts)
//   2. Where is this session?   a short card: title, background, bar, the step now and
//                               the next; every step behind 全部 N 步
//   3. Everything else          what waits, what is due, other work and what got done,
//                               each folded to one line until opened
// Secondary text takes the palette's `muted`, never the terminal's dim, so it stays
// readable on a light background.

export const PANE_WAITING_SHOWN = NEEDS_SHOWN
export const PANE_ACTIVE_SHOWN = 5
export const PANE_MAX_LINES = 5

export type PaneUi = {
  Box: ElementConstructor<BoxProps>
  Text: ElementConstructor<TextProps>
  Button: ElementConstructor<ButtonProps>
  Input: ElementConstructor<InputProps> | null
  Link: ElementConstructor<LinkProps> | null
}

export type PaneActions = {
  press: (key: string, run: () => PressOutcome | Promise<PressOutcome>) => void
  forget: (key: string) => void | Promise<unknown>
  toggle: (key: string) => PressOutcome | Promise<PressOutcome>
  // Opens or folds a section: waiting, due, others, recent, steps, hidden, idle.
  toggleSection: (id: string) => PressOutcome | Promise<PressOutcome>
  continueHere: () => PressOutcome | Promise<PressOutcome>
  archive: () => PressOutcome | Promise<PressOutcome>
  // Clean up: the scheduled sweep (the hourly one, `--tidy`), not the archive of every finished task (#464).
  cleanUp: () => PressOutcome | Promise<PressOutcome>
  takeOver: (row: TaskRow) => PressOutcome | Promise<PressOutcome>
  handOver: (row: TaskRow) => PressOutcome | Promise<PressOutcome>
  tick: (ref: StepRef) => PressOutcome | Promise<PressOutcome>
  // An answer to one of this session's own questions, sent to Claude.
  answer: (item: WaitingItem, text: string) => PressOutcome | Promise<PressOutcome>
  copyCommand: (item: WaitingItem, surface: RenderSurface) => PressOutcome | Promise<PressOutcome>
  copyAskedResume: (item: WaitingItem, surface: RenderSurface) => PressOutcome | Promise<PressOutcome>
  // Hides a question answered in its own session, on this machine only; sends nothing.
  hide: (item: WaitingItem) => PressOutcome | Promise<PressOutcome>
  resolve: (item: WaitingItem) => void
  unhide: (item: WaitingItem) => PressOutcome | Promise<PressOutcome>
  // Opens the reply box under a review, for what should change; sends nothing.
  revise: (item: WaitingItem) => PressOutcome | Promise<PressOutcome>
  // A question for the side model, or a line starting with + to add a task.
  ask: (question: string) => PressOutcome | Promise<PressOutcome>
  clearAnswer: () => PressOutcome | Promise<PressOutcome>
  copyResume: (row: TaskRow, surface: RenderSurface) => PressOutcome | Promise<PressOutcome>
  // Moves one task to the archive file now: an ended session's block or a hand-kept task.
  archiveRow: (row: TaskRow) => PressOutcome | Promise<PressOutcome>
  // Archives the task of a question whose session ended, only while the block still asks it (#155).
  archiveAsk: (item: WaitingItem) => PressOutcome | Promise<PressOutcome>
  confirmRow: (row: TaskRow) => PressOutcome | Promise<PressOutcome>
  report: (surface: RenderSurface) => PressOutcome | Promise<PressOutcome>
  toggleNotify: () => PressOutcome | Promise<PressOutcome>
  openPage?: () => PressOutcome | Promise<PressOutcome>
  toggleLegend: () => PressOutcome | Promise<PressOutcome>
}

export type PaneModel = {
  results?: Record<string, PressResult>
  view: View
  expanded: string
  // The review whose reply box is open, by item key.
  revising: string
  opened: readonly string[]
  answer: ProgressAnswer | null
  resolveResult?: ResolveResult | null
  path: string
  width: number
  // The host's body width (`bodyColumns`); undefined when the host gives none.
  bodyColumns?: number
  hasTaskTools: boolean
  isNotifyOn: boolean
  isLegendOpen: boolean
  hasQuestionsProblem?: boolean
  hasPendingQuestionsProblem?: boolean
  palette: Palette
  // The progress bar's style, from the board's settings file (#1085); absent means Ink.
  barStyle?: BarStyle
  // The messages the board sent, from the page's message store as the last look read it (#232); absent with no store.
  // A message held for a running app turn carries its turn and route, so it reads accepted here as on the page (#2150).
  messages?: readonly (StatusMessage & Pick<Message, 'to'> & Partial<Pick<Message, 'turn' | 'awaitsStart'>> & { isAfterAppQuit?: boolean })[]
  // The clock at this draw, which the store was read at and which times those messages; the view's own time when absent.
  messagesAt?: number
  // This pane's own session, as the board addresses it, for the status line on its card (#232); absent with none.
  ownSession?: { agent: string; session: string; at?: number }
  s: Strings
}

export type PressResult = ProgressPressResult

// Action keys use `${card.key}::verb`, so results follow a card through redraws.
export const pressTarget = (view: View, button: string, s: Strings = ZH_TW): { key: string; revision: string; label: string } => {
  if (button === 'page') return { key: button, revision: '', label: s.boardOpenPage }
  if (button === 'section::hidden') return { key: button, revision: '', label: s.hiddenCount(view.hidden.length) }
  if (button === 'section::idle') return { key: button, revision: '', label: s.idleCount(view.idle.length) }
  if (button === 'section::stopped') return { key: button, revision: '', label: s.stoppedCount(view.stopped.length) }
  if (button === 'section::steps') return { key: button, revision: '', label: view.current?.title ?? '' }
  if (button === 'section::waiting') return { key: button, revision: '', label: s.sectionWaiting }
  if (button === 'section::waitingAll') return { key: button, revision: '', label: s.sectionWaiting }
  if (button === 'section::waitingOthers') return { key: button, revision: '', label: s.groupWaitOthersCount(view.waitingOthers?.length ?? 0) }
  if (button === 'section::due') return { key: button, revision: '', label: s.sectionDue }
  if (button === 'section::recent') return { key: button, revision: '', label: s.sectionRecent }
  if (button.startsWith('section::more:project:')) return { key: button, revision: '', label: button.slice('section::more:project:'.length) }
  if (button === 'section::health') return { key: button, revision: '', label: s.sectionHealth }
  if (button === 'section::reminder') return { key: button, revision: '', label: s.sectionQuestionReminders }
  if (button === 'section::older') return { key: button, revision: '', label: s.sectionOlderQuestions }
  if (button === 'section::stoppedAsking') return { key: button, revision: '', label: s.stoppedAsking(view.stoppedAsking ?? 0) }
  if (button === 'section::olderAll') return { key: button, revision: '', label: s.showAllQuestions(view.older?.length ?? 0) }
  if (button === 'section::others') return { key: button, revision: '', label: view.current === null ? s.sectionActive : s.sectionOther }
  if (button === 'section::othersAll') return { key: button, revision: '', label: view.current === null ? s.sectionActive : s.sectionOther }
  if (button === 'focus::more') return { key: button, revision: '', label: s.moreWaiting(view.waiting.length - (view.focus?.type === 'ask' ? 1 : 0)) }
  if (button === 'continue' && view.current !== null) return { key: button, revision: JSON.stringify([view.current.title, view.current.steps]), label: view.current.title }
  if (button === 'clean') return { key: button, revision: '', label: s.cleanUp }
  if (button === 'archive') return { key: button, revision: '', label: view.recent.map(item => item.title).join(', ') }
  const asks = [...view.waiting, ...view.hidden, ...(view.waitingOthers ?? []), ...(view.reminder ?? []), ...(view.older ?? [])]
  const ask = asks.sort((a, b) => b.key.length - a.key.length).find(item => button === `ask::${item.key}` || button.startsWith(`${item.key}::`))
  if (ask !== undefined) return { key: ask.key, revision: JSON.stringify([ask.questionId, ask.text, ask.note]), label: ask.task }
  const rows = [...view.due, ...view.active, ...view.idle, ...view.stopped, ...view.groups.flatMap(group => group.rows), ...(view.doneRows ?? []).filter(row => row.confirm != null)]
  const row = rows.find(item => button === item.key)
    ?? rows.sort((a, b) => b.key.length - a.key.length).find(item => button.startsWith(`${item.key}::`))
  if (row !== undefined) return { key: row.key, revision: JSON.stringify([row.title, row.steps]), label: row.title }
  return { key: button, revision: '', label: '' }
}

export const GLYPH: Record<ProgressStepStatus, string> = {
  done: '✓',
  doing: '▸',
  todo: '○',
  waiting: '●',
  running: '◐',
  blocked: '!',
  cancelled: '–',
}

// The review whose reply box Needs changes opened: by its words too, so the same task asking
// something new starts with the box closed.
export const reviseKey = (item: WaitingItem): string => `${item.key} ${item.text} — ${item.note}`

// In the order of the strings' legendWords.
const LEGEND: readonly ProgressStepStatus[] = ['done', 'doing', 'todo', 'waiting', 'running', 'blocked', 'cancelled']

export const drawPane = (ui: PaneUi, model: PaneModel, actions: PaneActions): RenderElement => {
  const { Box, Text, Button, Input, Link } = ui
  const { view, palette, s } = model
  const shown = new Set<string>()
  const resultLine = (key: string, result: PressResult) => (
    <Box flexDirection="column">
      <Text key={`${key}::result`} wrap="wrap" color={result.tone === 'alert' ? palette.alert : palette.accent}>{result.text}</Text>
      {result.copyText !== undefined && (Input === null
        ? <Text wrap="wrap">{result.copyText}</Text>
        : <Input
            key={`${key}::copy-text`}
            value={result.copyText}
            autoFocus
            onSubmit={() => actions.press(key === 'report' ? key : `${key}::copy-text`, () => ({ text: result.text, tone: result.tone, copyText: result.copyText }))}
          />)}
    </Box>
  )
  const buttonPress = (
    key: string,
    run: (event: Parameters<NonNullable<ButtonProps['onPress']>>[0]) => PressOutcome | Promise<PressOutcome>,
    isDisplay = false,
  ): NonNullable<ButtonProps['onPress']> => event => {
    if (isDisplay) return Promise.resolve().then(() => run(event)).then(() => actions.forget(key), () => actions.press(key, () => ({ text: s.settingSaveFailed, tone: 'alert' })))
    return actions.press(key, () => run(event))
  }
  const cardResult = (key: string) => {
    const result = model.results?.[key]
    const current = result === undefined ? undefined : pressTarget(view, result.button, s)
    if (result === undefined || shown.has(key) || result.tone !== 'alert' && current?.revision !== result.revision) return null
    shown.add(key)
    return resultLine(key, result)
  }
  const color = (tone: Tone): string => toneColor(palette, tone)
  const isOpen = (id: string): boolean => model.opened.includes(id)
  // #922: under each project the most recent blocks show, in their own order; the rest fold under one
  // "+N more" that opens them in place, as the page does.
  const projectRows = (rows: readonly TaskRow[], project: string): TaskRow[] => {
    if (rows.length <= PROJECT_SHOWN || isOpen(`more:project:${project}`)) return [...rows]
    const newest = new Set([...rows].sort((a, b) => (b.at ?? 0) - (a.at ?? 0)).slice(0, PROJECT_SHOWN))
    return rows.filter(row => newest.has(row))
  }
  const foldedCount = (rows: readonly TaskRow[], project: string): number => rows.length - projectRows(rows, project).length
  // A question kept only for review (#155) shows its Resolve result in its own card, and once it is
  // closed and gone, on a line of its own where the question lists were.
  const isReviewResult = model.resolveResult?.key.startsWith('retained::') === true
  const isReviewDrawn = isReviewResult && [...view.waiting, ...(view.reminder ?? []), ...(view.older ?? [])].some(item => item.key === model.resolveResult?.key)
  const resultTask = isReviewResult ? '' : model.resolveResult?.key.replace(/::[^:]*$/, '') ?? ''
  const hasInlineReplyResult = resultTask !== '' && (view.provisional ?? []).some(item => item.key === model.resolveResult?.key && item.questionId === model.resolveResult?.questionId)
    && (resultTask === 'mine' ? view.current !== null : model.expanded === resultTask && (
      isOpen('due') && view.due.some(row => row.key === resultTask)
      || isOpen('idle') && view.idle.some(row => row.key === resultTask)
      || isOpen('others') && view.groups.some(group => group.rows.some(row => row.key === resultTask))
    ))
  const hasDetachedResult = resultTask !== '' && !hasInlineReplyResult && !view.stopped.some(row => row.key === resultTask) && !view.recent.some(item => item.key === resultTask)
  const hasResult = (item: WaitingItem): boolean => {
    const result = model.resolveResult
    return result !== null && result !== undefined && (result.kind === 'changed' ? item.key === result.key : item.questionId !== undefined && result.questionId === item.questionId)
  }

  const shelfQuestions = (items: readonly WaitingItem[], key: string, showResult = true) => (
    <Box flexDirection="column">
      {items.map(item => (
        <Box key={`${item.key}::question`} flexDirection="column">
          <Text color={palette.muted}>{[item.text, item.note].filter(Boolean).join(' — ')}</Text>
          {item.questionId !== undefined && <Button key={`${item.key}::resolve`} plain onPress={() => actions.resolve(item)}>{s.resolveQuestion}</Button>}
          {showResult && hasResult(item) && <Text color={palette.muted}>{model.resolveResult?.text}</Text>}
        </Box>
      ))}
      {showResult && model.resolveResult?.key.startsWith(`${key}::`) && !items.some(item => item.key === model.resolveResult?.key || item.questionId === model.resolveResult?.questionId) && (
        <Box key={`${model.resolveResult.key}::question`} flexDirection="column">
          <Text color={palette.muted}>{model.resolveResult.text}</Text>
        </Box>
      )}
    </Box>
  )

  const repliedQuestions = (key: string) => {
    const items = (view.provisional ?? []).filter(item => item.key.replace(/::[^:]*$/, '') === key)
    return items.length === 0 ? null : shelfQuestions(items, key, hasInlineReplyResult && resultTask === key)
  }

  const spacer = () => <Box flexGrow={1} />

  // The status of the last message the board sent to a session, or of the answer to a question, in the words the
  // terminal board and the page use (#232, plan-0.26.0.md B4): read from the stored receipt alone, timed by the clock at
  // this draw (the view's own time moves only on its tick, so a message past its 20 s would still read Queued).
  // A kept question shows only the answer sent to it, as the terminal board's does: its session has moved on.
  // A Read line on the terminal board carries the session's reply, which may name a file or an id: the pane says Read
  // alone, with no reply text, so it shows no id or path by construction.
  const statusTone: Readonly<Record<StatusTone, string>> = { wait: palette.muted, done: palette.done, alert: palette.alert }
  const messageLine = (item: { agent: string; nativeSession?: string; at?: number; questionId?: string; ageStage?: WaitingItem['ageStage'] }, indent = 0) => {
    if (model.messages === undefined || model.messages.length === 0) return null
    const isKept = item.ageStage === 'reminder' || item.ageStage === 'older'
    const one = receiptMessage(model.messages, item.agent, isKept ? undefined : item.nativeSession, item.questionId, view.waiting)
    const status = one === undefined ? null : receiptStatus(one, model.messagesAt ?? view.now, s, item.at)
    if (status === null) return null
    const line = status.state === 'read' ? s.statusRead('') : status.line
    return (
      <Box paddingLeft={indent}>
        <Text color={statusTone[status.tone]} wrap="wrap">{line}</Text>
      </Box>
    )
  }
  const muted = (text: string, wrap: 'wrap' | 'truncate-end' = 'wrap') => (
    <Text color={palette.muted} wrap={wrap}>
      {text}
    </Text>
  )

  // A section folded to one line: its name, its count, a word on what is inside, and ▸ / ▾.
  const fold = (id: string, title: string, count: number, tone: Tone, hint: string) => (
    <Box flexDirection="column">
      <Box flexDirection="row" marginTop={1}>
        <Button key={`section::${id}`} plain onPress={buttonPress(`section::${id}`, () => actions.toggleSection(id), true)}>
          {`${isOpen(id) ? '▾' : '▸'} ${title}`}
        </Button>
        <Text color={color(tone)}>{` ${count}`}</Text>
        {hint !== '' && <Text color={palette.muted} wrap="truncate-end">{`  ${hint}`}</Text>}
      </Box>
      {cardResult(`section::${id}`)}
    </Box>
  )

  // One cell per step (#1085): `━` done, `╸` current, `─` todo, amber or red `━` for a step that
  // waits on the person or is blocked, in the person's style; "n/m" stays beside it. One step: the text alone.
  const style = model.barStyle ?? DEFAULT_BAR_STYLE
  const barText = (cells: readonly Cell[], done: number, total: number, room: number, lead = '') => [
    ...barPieces(cells, room).map((piece, index) => {
      const role = barRole(piece.cell, style)
      return (
        <Text key={`bar${index}`} color={role === 'ink' ? undefined : palette[role]} bold={role === 'ink'}>
          {index === 0 ? `${lead}${piece.text}` : piece.text}
        </Text>
      )
    }),
    ...(total > 0 ? [<Text key="count" color={palette.muted}>{`${cells.length > 1 ? ' ' : lead}${done}/${total}`}</Text>] : []),
  ]
  const bar = (cells: readonly Cell[], done: number, total: number, room: number) => <Box flexDirection="row">{barText(cells, done, total, room)}</Box>

  const stepRow = (step: ViewStep, room: number) => (
    <Box flexDirection="column">
      <Box flexDirection="row">
        <Text color={palette.muted}>{step.number === null ? ' '.repeat(room + 1) : `${String(step.number).padStart(room)} `}</Text>
        <Text color={stepColor(palette, step.status)}>{`${GLYPH[step.status]} `}</Text>
        <Text
          bold={step.isCurrent}
          color={step.status === 'done' || step.status === 'cancelled' ? palette.muted : undefined}
          wrap="wrap"
        >
          {step.text}
        </Text>
        {step.isCurrent && <Text color={palette.accent}>{s.now}</Text>}
      </Box>
      {step.note !== '' && (
        <Box paddingLeft={room + 3}>
          <Text color={stepColor(palette, step.status)} wrap="wrap">
            {step.note}
          </Text>
        </Box>
      )}
    </Box>
  )

  const steps = (list: readonly ViewStep[]) => {
    const room = String(Math.max(0, ...list.map(step => step.number ?? 0))).length

    return list.map(step => stepRow(step, room))
  }

  const prLine = (pr: PrView) => (
    <Box flexDirection="row">
      {Link !== null ? (
        <Link href={pr.url} label={pr.text} />
      ) : (
        <Text color={color(pr.tone)} wrap="truncate-end">
          {pr.text}
        </Text>
      )}
      {Link !== null && pr.tone !== 'quiet' && <Text color={color(pr.tone)}> ●</Text>}
    </Box>
  )

  // What the person can do about one waiting step, by what it asks and whose it is.
  const askActions = (item: WaitingItem) => {
    // A native ask waits in the agent's own dialog (#1048, #1049): an answer sent from here would reach
    // the model while that dialog is still open, so the pane only lists the options and says where.
    const native = item.native
    if (native !== undefined) {
      return (
        <Box flexDirection="column">
          {native.options.map(option => (
            <Text key={`${item.key}::native::${option}`} color={palette.muted} wrap="wrap">{`· ${option}`}</Text>
          ))}
          <Text color={palette.muted} wrap="wrap">{s.nativeAnswerIn(agentLabel(native.agent, s))}</Text>
        </Box>
      )
    }
    // Another session's (or agent's) question is answered there, but a command to run or a
    // link to open is the person's to use from here, whoever asked.
    if (item.where === 'other') {
      const run = item.kind === 'do' ? item.command : null
      const open = item.kind === 'review' ? item.link : null
      const hint = replyHint(item, s, true, true)
      return (
        <Box flexDirection="column">
          {run !== null && <Text color={palette.accent} wrap="wrap">{`$ ${run}`}</Text>}
          {run !== null && (
            <Box marginTop={1}>
              <Button key={`${item.key}::copy`} onPress={buttonPress(`${item.key}::copy`, press => actions.copyCommand(item, press.surface))}>
                {s.copyCommand}
              </Button>
            </Box>
          )}
          {open !== null && Link !== null && <Link href={open} label={s.openLink} />}
          {muted(hint.where)}
          {hint.reopen !== null && (
            <Box marginTop={1}>
              <Button key={`${item.key}::resume`} onPress={buttonPress(`${item.key}::resume`, press => actions.copyAskedResume(item, press.surface))}>
                {s.copyResume}
              </Button>
            </Box>
          )}
        </Box>
      )
    }
    const step = item.step
    if (item.where === 'manual') {
      return step === null ? null : (
        <Box flexDirection="row" marginTop={1}>
          <Button key={`${item.key}::done`} variant="primary" onPress={buttonPress(`${item.key}::done`, () => actions.tick(step))}>
            {item.kind === 'wait' ? s.arrivedDone : s.done}
          </Button>
        </Box>
      )
    }
    const reply = (placeholder: string) =>
      Input === null ? null : (
        <Box marginTop={1}>
          <Input
            key={`${item.key}::reply`}
            placeholder={placeholder}
            submitLabel={s.reply}
            onSubmit={text => {
              actions.press(`${item.key}::reply`, () => text.trim() === '' ? { text: s.pressEmpty, tone: 'alert' } : actions.answer(item, text.trim()))
            }}
          />
        </Box>
      )
    const buttons = (pairs: ReadonlyArray<[string, string, boolean]>) => (
      <Box flexDirection="row" flexWrap="wrap" gap={1} marginTop={1}>
        {pairs.map(([label, answer, isPrimary]) =>
          isPrimary ? (
            <Button key={`${item.key}::${label}`} variant="primary" onPress={buttonPress(`${item.key}::${label}`, () => actions.answer(item, answer))}>
              {label}
            </Button>
          ) : (
            <Button key={`${item.key}::${label}`} onPress={buttonPress(`${item.key}::${label}`, () => actions.answer(item, answer))}>
              {label}
            </Button>
          ),
        )}
      </Box>
    )
    const command = item.command

    if (item.kind === 'confirm') {
      return buttons([
        [s.yes, s.yesAnswer, true],
        [s.no, s.noAnswer, false],
      ])
    }
    if (item.kind === 'choose' && item.options.length > 0) {
      return (
        <Box flexDirection="column">
          {buttons(item.options.map((option, index) => [option, option, index === 0] as [string, string, boolean]))}
          {reply(s.noneOfThese)}
        </Box>
      )
    }
    if (item.kind === 'do') {
      return (
        <Box flexDirection="column">
          {command !== null && <Text color={palette.accent} wrap="wrap">{`$ ${command}`}</Text>}
          <Box flexDirection="row" gap={1} marginTop={1}>
            {command !== null && (
              <Button key={`${item.key}::copy`} onPress={buttonPress(`${item.key}::copy`, press => actions.copyCommand(item, press.surface))}>
                {s.copyCommand}
              </Button>
            )}
            <Button key={`${item.key}::did`} variant="primary" onPress={buttonPress(`${item.key}::did`, () => actions.answer(item, s.didIt))}>
              {s.didIt}
            </Button>
          </Box>
        </Box>
      )
    }
    // Looks good and Needs changes side by side: with Looks good alone, a person who had already
    // asked for changes in the chat had only an approval to press.
    if (item.kind === 'review') {
      const link = item.link
      return (
        <Box flexDirection="column">
          {link !== null && Link !== null && <Link href={link} label={s.openLink} />}
          <Box flexDirection="row" flexWrap="wrap" gap={1} marginTop={1}>
            <Button key={`${item.key}::${s.looksGood}`} variant="primary" onPress={buttonPress(`${item.key}::${s.looksGood}`, () => actions.answer(item, s.looksGoodAnswer))}>
              {s.looksGood}
            </Button>
            <Button key={`${item.key}::revise`} onPress={buttonPress(`${item.key}::revise`, () => actions.revise(item), true)}>
              {s.needsChanges}
            </Button>
          </Box>
          {model.revising === reviseKey(item) && reply(s.whatToChange)}
        </Box>
      )
    }
    if (item.kind === 'wait') return buttons([[s.ready, s.readyAnswer, true]])

    return reply(s.replyPlaceholder)
  }

  const chip = (item: WaitingItem) => <Text color={askColor(palette, item.kind)}>{s.chip(s.ask[item.kind])}</Text>

  // A waiting step in full: the task it belongs to, why, and what can be done about it.
  const askDetail = (item: WaitingItem) => (
    <Box flexDirection="column">
      <Text color={palette.project} wrap="truncate-end">
        {`${questionHead(item.project, item.task)}${item.agent !== '' || item.where !== 'manual' ? ` · ${agentLabel(item.agent || 'claude', s)}` : ''}`}
      </Text>
      {item.note !== '' && <Text wrap="wrap">{item.note}</Text>}
      {item.note === '' && item.context !== '' && muted(s.contextLine(shortContext(item.context)))}
      {item.when !== '' && muted(item.when)}
      {item.canHide === false ? muted(s.questionReviewOnly) : isLiveAsk(item) && muted(s.archiveLive)}
      {item.ageStage !== 'older' && askActions(item)}
      {item.canHide === false && item.questionId !== undefined && item.key.startsWith('retained::') && (
        <Box marginTop={1} flexDirection="column">
          <Button key={`${item.key}::resolve`} onPress={() => actions.resolve(item)}>{s.resolveQuestion}</Button>
          {model.resolveResult?.key === item.key && muted(model.resolveResult.text)}
        </Box>
      )}
      {item.archive !== undefined && (
        <Box marginTop={1}>
          <Button key={`${item.key}::archive`} onPress={buttonPress(`${item.key}::archive`, () => actions.archiveAsk(item))}>
            {s.archiveThis}
          </Button>
        </Box>
      )}
      {item.hideKey !== '' && item.canHide !== false && (
        <Box marginTop={1}>
          <Button key={`${item.key}::hide`} onPress={buttonPress(`${item.key}::hide`, () => actions.hide(item))}>
            {s.answeredHide}
          </Button>
        </Box>
      )}
      {cardResult(item.key)}
    </Box>
  )

  // What a row offers once opened: take it over here, reopen the session that left it, tick
  // its step, hand it to Claude, or put it in the archive now instead of waiting for cleanup.
  const rowActions = (row: TaskRow) => {
    const confirm = row.confirm == null ? null : <Button key={`${row.key}::done`} onPress={buttonPress(`${row.key}::done`, () => actions.confirmRow(row))}>{s.confirmDone}</Button>
    const archive = row.archive === null ? null : (
      <Button key={`${row.key}::archive`} onPress={buttonPress(`${row.key}::archive`, () => actions.archiveRow(row))}>
        {s.archiveThis}
      </Button>
    )
    if (row.auto === 'ended') {
      const resume = row.resume
      if (!row.isHere && resume === null) {
        return (
          <Box flexDirection="column">
            {muted(s.continueElsewhere(row.project))}
            {archive !== null && <Box marginTop={1}>{archive}</Box>}
            {confirm}
          </Box>
        )
      }

      return (
        <Box flexDirection="row" marginTop={1} gap={1}>
          {row.isHere && (
            <Button key={`${row.key}::take`} variant="primary" onPress={buttonPress(`${row.key}::take`, () => actions.takeOver(row))}>
              {s.takeOver}
            </Button>
          )}
          {resume !== null && (
            <Button key={`${row.key}::resume`} onPress={buttonPress(`${row.key}::resume`, press => actions.copyResume(row, press.surface))}>
              {s.copyResume}
            </Button>
          )}
          {archive}
          {confirm}
        </Box>
      )
    }
    if (row.auto !== null) {
      return <Box flexDirection="column">{muted(row.isHere ? s.heldElsewhere : s.continueElsewhere(row.project))}{muted(s.archiveLive)}</Box>
    }
    const next = row.next
    if (next === null) return archive === null ? null : <Box marginTop={1}>{archive}</Box>

    return (
      <Box flexDirection="row" marginTop={1} gap={1}>
        <Button key={`${row.key}::tick`} variant="primary" onPress={buttonPress(`${row.key}::tick`, () => actions.tick(next))}>
          {s.tickStep}
        </Button>
        <Button key={`${row.key}::hand`} onPress={buttonPress(`${row.key}::hand`, () => actions.handOver(row))}>
          {s.handOver}
        </Button>
        {archive}
        {confirm}
      </Box>
    )
  }

  const rowFocus = (row: TaskRow, lead: string, tone: Tone) => (
    <Box flexDirection="column">
      <Box flexDirection="row">
        <Text color={color(tone)}>{`${lead} `}</Text>
        <Text bold wrap="wrap">
          {row.title}
        </Text>
      </Box>
      <Text color={palette.project} wrap="truncate-end">
        {row.project}
      </Text>
      <Text wrap="wrap">{row.status}</Text>
      {row.context !== '' && muted(s.contextLine(shortContext(row.context)))}
      {row.handoff !== '' && muted(s.handoffLine(row.handoff))}
      {rowActions(row)}
      {cardResult(row.key)}
    </Box>
  )

  // 1. The one thing that needs the person most, or a word that nothing does.
  const focus = (it: Focus | null) => {
    if (it === null) {
      const doing = view.current
      return (
        <Box flexDirection="column" marginTop={1}>
          <Text color={palette.done}>{s.nothingForYou}</Text>
          {doing !== null && doing.state === 'working' && muted(doing.status)}
        </Box>
      )
    }
    const more = view.overview.waiting - (it.type === 'ask' ? 1 : 0)

    return (
      <Box flexDirection="column" marginTop={1}>
        <Text color={palette.muted}>{s.mostNeeded}</Text>
        {it.type === 'ask' && (
          <Box flexDirection="column">
            <Box flexDirection="row">
              {chip(it.item)}
              {it.item.native !== undefined ? <Text bold wrap="wrap">{it.item.text}</Text> : (
                <Button key={`ask::${it.item.key}`} plain onPress={buttonPress(`ask::${it.item.key}`, () => actions.toggle(it.item.key), true)}>
                  <Text bold wrap="wrap">{it.item.text}</Text>
                </Button>
              )}
            </Box>
            {messageLine(it.item)}
            {askDetail(it.item)}
          </Box>
        )}
        {it.type === 'due' && rowFocus(it.row, `⚑ ${it.row.due?.left ?? ''}`, 'alert')}
        {it.type === 'blocked' && rowFocus(it.row, s.stuckLead, 'alert')}
        {more > 0 && !isOpen('waiting') && (
          <Box flexDirection="column" marginTop={1}>
            <Button key="focus::more" plain onPress={buttonPress('focus::more', () => actions.toggleSection('waiting'), true)}>
              {s.moreWaiting(more)}
            </Button>
            {cardResult('focus::more')}
          </Box>
        )}
      </Box>
    )
  }

  // One task folded to a line (title, count, where it stands); opened, its bar, background,
  // every step and what can be done with it.
  const taskRow = (row: TaskRow, showProject: boolean) => {
    const isRowOpen = model.expanded === row.key
    const tail = row.due?.left ?? ''
    const meta = [row.due === null ? '' : row.due.date, showProject ? row.project : '', row.agent !== '' || row.auto !== null ? agentLabel(row.agent || 'claude', s) : '', row.status, row.pr, row.when].filter(
      part => part !== '',
    )

    return (
      <Box flexDirection="column">
        <Box flexDirection="row">
          <Button key={row.key} plain onPress={buttonPress(row.key, () => actions.toggle(row.key), true)}>
            {`${isRowOpen ? '▾' : '▸'} ${row.title}`}
          </Button>
          {spacer()}
          {row.due === null ? (
            barText(row.cells ?? [], row.done, row.total, 12, ' ')
          ) : (
            <Text color={color(row.due.tone)}>{` ${tail}`}</Text>
          )}
        </Box>
        <Box paddingLeft={2}>
          <Text color={row.tone === 'quiet' ? palette.muted : color(row.tone)} wrap="truncate-end">
            {meta.join(' · ')}
          </Text>
        </Box>
        {messageLine(row, 2)}
        {row.runs !== undefined && (
          <Box paddingLeft={2}>
            <Text color={palette.muted} wrap="truncate-end">{row.runs}</Text>
          </Box>
        )}
        {!isRowOpen && cardResult(row.key)}
        {isRowOpen && (
          <Box paddingLeft={2} flexDirection="column" marginTop={1}>
            {row.due !== null && bar(row.cells ?? [], row.done, row.total, 12)}
            {row.context !== '' && muted(s.contextLine(shortContext(row.context)))}
            {row.handoff !== '' && muted(s.handoffLine(row.handoff))}
            {steps(row.steps)}
            {repliedQuestions(row.key)}
            {rowActions(row)}
            {cardResult(row.key)}
          </Box>
        )}
      </Box>
    )
  }

  // A waiting step folded to a line; opened, the same detail the focus shows. Folded, a failed
  // fold says why beside its line, since there is no open card to hold it.
  const isMainWait = (item: WaitingItem): boolean =>
    item.where === 'manual' && item.step !== null || view.focus === null && view.waitingOthers?.[0]?.key === item.key
  const waitingRow = (item: WaitingItem) => {
    const isMain = view.waitingOthers?.includes(item) === true && isMainWait(item)
    const isCardOpen = isMain || model.expanded === item.key
    return (
      <Box flexDirection="column" marginTop={1}>
        <Box flexDirection="row">
          {chip(item)}
          <Button key={`ask::${item.key}`} plain onPress={buttonPress(`ask::${item.key}`, () => actions.toggle(item.key), true)}>
            {isMain ? <Text>{item.text}</Text> : item.text}
          </Button>
          {spacer()}
          <Text color={palette.muted} wrap="truncate-end">{` ${item.project}`}</Text>
        </Box>
        {messageLine(item, 2)}
        {!isCardOpen && cardResult(item.key)}
        {isCardOpen && <Box paddingLeft={2}>{askDetail(item)}</Box>}
      </Box>
    )
  }

  // A question marked answered, muted, with the way to list it again.
  const hiddenRow = (item: WaitingItem) => (
    <Box flexDirection="column" marginTop={1} paddingLeft={1}>
      {muted(item.text)}
      {muted(questionHead(item.project, item.task))}
      <Box marginTop={1}>
        <Button key={`${item.key}::unhide`} onPress={buttonPress(`${item.key}::unhide`, () => actions.unhide(item))}>
          {s.showAgain}
        </Button>
      </Box>
      {cardResult(item.key)}
    </Box>
  )

  // The counts at the top; each opens what it counts. A zero stays, in the muted colour.
  const overview = () => {
    const { waiting, active, due, today, queued = 0 } = view.overview
    const counts = [
      // Waiting and in progress lead with the board's status marks (#2270).
      { id: 'waiting', glyph: MARK_GLYPH.needs, n: waiting, word: s.countWaiting, hue: palette.markNeeds },
      { id: 'others', glyph: MARK_GLYPH.working, n: active, word: s.countActive, hue: palette.markWork },
      { id: 'due', glyph: '⚑', n: due, word: s.countDue, hue: palette.soon },
      { id: 'recent', glyph: '✓', n: today, word: s.countToday, hue: palette.done },
    ]
    // A host may lay the row out at a near-zero width on a first frame, which left only the last
    // letter of each word (#857). The row wraps between counts, so it needs the widest count whole;
    // until the body is that wide it draws nothing. A host that gives no width draws it as before.
    const needed = Math.max(...counts.map(({ glyph, n, word }) => displayColumns(`${glyph} ${n} ${word}`, s.lang !== 'en')))
    const fits = model.bodyColumns === undefined || model.bodyColumns >= needed
    const count = (id: string, glyph: string, n: number, word: string, hue: string) => (
      <Box flexDirection="row">
        <Text color={n > 0 ? hue : palette.muted}>{`${glyph} ${n}`}</Text>
        <Button key={`count::${id}`} plain onPress={buttonPress(`count::${id}`, () => actions.toggleSection(id), true)}>
          {` ${word}`}
        </Button>
      </Box>
    )

    return (
      <Box flexDirection="column">
        {fits && (
          <Box flexDirection="row" flexWrap="wrap" columnGap={2} marginTop={1}>
            {counts.map(({ id, glyph, n, word, hue }) => count(id, glyph, n, word, hue))}
            {/* An answer queued for the session's next turn is handled for the person (#1296): out of waiting, shown here. */}
            {queued > 0 && <Text color={palette.muted}>{`◌ ${s.boardQueuedCount(queued)}`}</Text>}
          </Box>
        )}
        {['waiting', 'others', 'due', 'recent'].map(id => cardResult(`count::${id}`))}
      </Box>
    )
  }

  // 2. This session: short by default, every step behind 全部 N 步.
  const card = () => {
    const current = view.current
    if (current === null) return null
    const showAll = isOpen('steps')
    const now = current.steps.find(step => step.isCurrent)
    const next = current.steps.find(
      step => step.number !== null && !step.isCurrent && step.status !== 'done' && step.status !== 'cancelled',
    )

    return (
      <Box flexDirection="column" marginTop={1} borderStyle="round" borderColor={palette.frame} paddingX={1}>
        <Box flexDirection="row">
          <Text color={palette.project} wrap="truncate-end">
            {current.branch === '' ? current.project : `${current.project} · ${current.branch}`}
          </Text>
        </Box>
        <Text bold wrap="wrap">
          {current.title}
        </Text>
        {current.context !== '' && (
          <Text color={palette.muted} wrap={showAll ? 'wrap' : 'truncate-end'}>
            {s.contextLine(shortContext(current.context))}
          </Text>
        )}
        {bar(current.cells ?? [], current.done, current.total, model.width)}
        <Text color={current.tone === 'quiet' ? palette.muted : color(current.tone)} wrap="wrap">
          {current.status}
        </Text>
        {model.ownSession !== undefined && messageLine({ agent: model.ownSession.agent, nativeSession: model.ownSession.session, at: model.ownSession.at })}
        {repliedQuestions('mine')}
        {current.runs !== undefined && muted(current.runs, 'truncate-end')}
        {showAll ? (
          <Box flexDirection="column" marginTop={1}>
            {steps(current.steps)}
          </Box>
        ) : (
          <Box flexDirection="column">
            {now !== undefined && !current.status.includes(now.text) && now.text.trim() !== current.title.trim() && <Text wrap="truncate-end">{s.nowStep(now.text)}</Text>}
            {next !== undefined && muted(s.nextStepLine(next.text), 'truncate-end')}
          </Box>
        )}
        {view.pr !== null && prLine(view.pr)}
        <Box flexDirection="row" gap={2} marginTop={1}>
          <Button key="section::steps" plain onPress={buttonPress('section::steps', () => actions.toggleSection('steps'), true)}>
            {showAll ? s.foldSteps : s.allSteps(current.total)}
          </Button>
          {current.state === 'waiting' && (
            <Button key="continue" variant="primary" onPress={buttonPress('continue', actions.continueHere)}>
              {s.continueText}
            </Button>
          )}
        </Box>
        {cardResult('section::steps')}
        {cardResult('continue')}
      </Box>
    )
  }

  const nearest = view.due[0]
  const unconfirmedDoneByKey = new Map((view.doneRows ?? []).filter(row => row.confirm != null).map(row => [row.key, row]))
  const extraDone = [...unconfirmedDoneByKey.values()].filter(row => !view.recent.some(one => one.key === row.key))
  const recentCount = view.recent.length + extraDone.length
  const hasBulkArchivableRecent = view.recent.some(item => !unconfirmedDoneByKey.has(item.key))
  const focusedAsk = view.focus?.type === 'ask' ? view.focus.item.key : undefined
  const handled = new Set(view.handledQuestions ?? [])
  const additionalWaiting = view.waiting.filter(item => item.key !== focusedAsk && !handled.has(item.key))
  const waitingLimit = PANE_WAITING_SHOWN - Number(focusedAsk !== undefined)
  const earlierCount = view.older?.length ?? 0

  const isEmpty =
    view.current === null &&
    view.waiting.length === 0 &&
    view.due.length === 0 &&
    view.active.length === 0 &&
    view.idle.length === 0 &&
    view.stopped.length === 0 &&
    recentCount === 0

  const isLargePane =
    view.groups.length > PANE_ACTIVE_SHOWN ||
    view.waiting.length > PANE_WAITING_SHOWN ||
    view.stopped.length > 50 ||
    view.active.length > 50
  const isCompactLarge =
    isLargePane &&
    !isEmpty &&
    model.opened.length === 0 &&
    model.expanded === '' &&
    model.answer === null &&
    !model.isLegendOpen &&
    view.current === null &&
    Object.keys(model.results ?? {}).length === 0

  if (isCompactLarge) {
    const { waiting, active, due, today, queued = 0 } = view.overview
    const top = view.focus
    const more = Math.max(0, view.overview.waiting - (top?.type === 'ask' ? 1 : 0))
    const othersLabel = view.current === null ? s.sectionActive : s.sectionOther
    const alerts = [
      view.isSharedLockBlocked ? s.sharedLockTerminal : undefined,
      view.warning,
      model.hasPendingQuestionsProblem ? s.inboxQuestionNotKept : undefined,
      model.hasQuestionsProblem ? s.questionsUnreadable() : undefined,
    ]
      .filter((one): one is string => Boolean(one))
      .map(one => one.replace(/\s+/g, ' ').trim())
    const hasAlertRow = alerts.length > 0 || Boolean(view.isCleanable)
    const othersButton = (
      <Button key="section::others" plain onPress={buttonPress('section::others', () => actions.toggleSection('others'), true)}>
        {`▸ ${othersLabel} (${view.active.length})`}
      </Button>
    )
    const hasShelves = view.due.length > 0 || view.stopped.length > 0 || view.idle.length > 0 || recentCount > 0 || view.hidden.length > 0 || (view.older?.length ?? 0) > 0
    const shelfButtons = [
      view.stopped.length > 0 ? (
        <Button key="section::stopped" plain onPress={buttonPress('section::stopped', () => actions.toggleSection('stopped'), true)}>
          {`▸ ${s.stoppedCount(view.stopped.length)}`}
        </Button>
      ) : null,
      view.idle.length > 0 ? (
        <Button key="section::idle" plain onPress={buttonPress('section::idle', () => actions.toggleSection('idle'), true)}>
          {`▸ ${s.idleCount(view.idle.length)}`}
        </Button>
      ) : null,
      view.due.length > 0 ? (
        <Button key="section::due" plain onPress={buttonPress('section::due', () => actions.toggleSection('due'), true)}>
          {`▸ ${s.sectionDue} (${view.due.length})`}
        </Button>
      ) : null,
      recentCount > 0 ? (
        <Button key="section::recent" plain onPress={buttonPress('section::recent', () => actions.toggleSection('recent'), true)}>
          {`▸ ${s.sectionRecent} (${recentCount})`}
        </Button>
      ) : null,
      earlierCount > 0 ? (
        <Button key="section::older" plain onPress={buttonPress('section::older', () => actions.toggleSection('older'), true)}>
          {`▸ ${s.groupOlderCount(earlierCount)}`}
        </Button>
      ) : null,
      view.hidden.length > 0 ? (
        <Button key="section::hidden" plain onPress={buttonPress('section::hidden', () => actions.toggleSection('hidden'), true)}>
          {`▸ ${s.hiddenCount(view.hidden.length)}`}
        </Button>
      ) : null,
    ]
    return (
      <Box flexDirection="column">
        <Box flexDirection="row" columnGap={2}>
          <Text bold>{s.paneTitle}</Text>
          {([
            ['waiting', MARK_GLYPH.needs, waiting],
            ['others', MARK_GLYPH.working, active],
            ['due', '⚑', due],
            ['recent', '✓', today],
          ] as const).map(([id, glyph, n]) => (
            <Button key={`count::${id}`} plain onPress={buttonPress(`count::${id}`, () => actions.toggleSection(id), true)}>
              {`${glyph} ${n}`}
            </Button>
          ))}
          {queued > 0 && <Text color={palette.muted}>{`◌ ${queued}`}</Text>}
        </Box>
        {hasAlertRow && (
          <Box flexDirection="row" columnGap={2}>
            {alerts.length > 0 && <Text color={palette.alert}>{alerts.join(' · ')}</Text>}
            {view.isCleanable && (
              <Button key="clean" plain onPress={buttonPress('clean', actions.cleanUp)}>
                {s.cleanUp}
              </Button>
            )}
          </Box>
        )}
        <Box flexDirection="row" columnGap={1}>
          {top === null ? (
            <Text color={palette.done}>{s.nothingForYou}</Text>
          ) : top.type === 'ask' ? [
            chip(top.item),
            <Button key="section::waiting" plain onPress={buttonPress('section::waiting', () => actions.toggleSection('waiting'), true)}>
              {top.item.text}
            </Button>,
            ...(more > 0 ? [
              <Button key="focus::more" plain onPress={buttonPress('focus::more', () => actions.toggleSection('waiting'), true)}>
                {s.moreWaiting(more)}
              </Button>,
            ] : []),
          ] : (
            <Button key="section::waiting" plain onPress={buttonPress('section::waiting', () => actions.toggleSection('waiting'), true)}>
              {`${top.type === 'due' ? '⚑' : '!'} ${top.row.title}`}
            </Button>
          )}
        </Box>
        {!hasAlertRow && <Box flexDirection="row">{othersButton}</Box>}
        {(hasAlertRow || hasShelves) && (
          <Box flexDirection="row" columnGap={2}>
            {hasAlertRow && othersButton}
            {shelfButtons}
          </Box>
        )}
        <Box flexDirection="row" gap={2}>
          {actions.openPage !== undefined && <Button key="page" plain onPress={buttonPress('page', actions.openPage)}>{s.boardOpenPage}</Button>}
          <Button key="report" plain onPress={buttonPress('report', press => actions.report(press.surface))}>{s.report}</Button>
          <Button key="notify" plain onPress={buttonPress('notify', actions.toggleNotify, true)}>{model.isNotifyOn ? s.notifyOnButton : s.notifyOffButton}</Button>
          <Button key="legend" plain onPress={buttonPress('legend', actions.toggleLegend, true)}>{s.legend}</Button>
        </Box>
      </Box>
    )
  }

  return (
    <Box flexDirection="column">
      <Text bold>{s.paneTitle}</Text>
      {view.isSharedLockBlocked && <Text color={palette.alert}>{s.sharedLockTerminal}</Text>}
      {view.warning && <Text color={palette.alert}>{view.warning}</Text>}
      {view.isCleanable && (
        <Box flexDirection="column">
          <Button key="clean" plain onPress={buttonPress('clean', actions.cleanUp)}>
            {s.cleanUp}
          </Button>
        </Box>
      )}
      {cardResult('clean')}
      {view.details && <Text color={palette.muted}>{view.details}</Text>}
      {view.pruned && <Text color={palette.muted}>{view.pruned}</Text>}
      {model.hasPendingQuestionsProblem && <Text color={palette.alert}>{s.inboxQuestionNotKept}</Text>}
      {model.hasQuestionsProblem && <Text color={palette.alert}>{s.questionsUnreadable()}</Text>}
      {overview()}

      {!model.hasTaskTools && view.current === null && (
        <Box flexDirection="column" marginTop={1}>
          <Text color={palette.waiting}>{s.noTaskTools}</Text>
          {muted(s.noTaskToolsHow)}
          {muted(s.noTaskToolsManual)}
        </Box>
      )}

      {isEmpty ? (
        <Box flexDirection="column" marginTop={1}>
          <Text>{s.empty}</Text>
          {muted(s.emptyHow)}
          {muted(s.pgConnect)}
        </Box>
      ) : (
        focus(view.focus)
      )}

      {Object.entries(model.results ?? {}).filter(([key, result]) => {
        const current = pressTarget(view, result.button, s)
        return result.label !== '' && (current.key !== key || view.hidden.some(item => item.key === key) && result.button.endsWith('::hide'))
      }).map(([key, result]) => {
        shown.add(key)
        return <Box flexDirection="column" marginTop={1}>
          {muted(result.label)}
          {resultLine(key, result)}
        </Box>
      })}

      {card()}
      {view.current === null && view.pr !== null && <Box marginTop={1}>{prLine(view.pr)}</Box>}

      {view.overview.waiting > 0 && fold('waiting', s.sectionWaiting, view.overview.waiting, 'warn', '')}
      {isOpen('waiting') && (isOpen('waitingAll') ? additionalWaiting : additionalWaiting.slice(0, waitingLimit)).map(waitingRow)}
      {isOpen('waiting') && !isOpen('waitingAll') && additionalWaiting.length > waitingLimit && (
        <Box flexDirection="column" paddingLeft={1}>
          <Button key="section::waitingAll" plain onPress={buttonPress('section::waitingAll', () => actions.toggleSection('waitingAll'), true)}>
            {s.groupMore(additionalWaiting.length - waitingLimit)}
          </Button>
          {cardResult('section::waitingAll')}
        </Box>
      )}
      {handled.size > 0 && <Box flexDirection="column">
        {muted(s.boardQueuedCount(handled.size))}
        {view.waiting.filter(item => handled.has(item.key)).map(waitingRow)}
      </Box>}
      {(view.waitingOthers?.length ?? 0) > 0 && <Box flexDirection="column">
        <Button key="section::waitingOthers" plain onPress={buttonPress('section::waitingOthers', () => actions.toggleSection('waitingOthers'), true)}>
          {s.groupWaitOthersCount(view.waitingOthers!.length)}
        </Button>
        {view.waitingOthers?.filter(item => isOpen('waitingOthers') || isMainWait(item)).map(waitingRow)}
      </Box>}
      {(view.stoppedAsking ?? 0) > 0 && <Box flexDirection="column">
        <Button key="section::stoppedAsking" plain onPress={buttonPress('section::stoppedAsking', () => actions.toggleSection('older'), true)}>
          {`${isOpen('older') ? '▾' : '▸'} ${s.stoppedAsking(view.stoppedAsking!)}`}
        </Button>
        {cardResult('section::stoppedAsking')}
      </Box>}
      {(['reminder', 'older'] as const).map(id => {
        const items = view[id] ?? []
        const count = id === 'older' ? earlierCount : items.length
        const shownItems = id === 'older' && !isOpen('olderAll') ? items.slice(0, OLDER_SHOWN) : items
        return count === 0 ? null : <Box flexDirection="column">
          {fold(id, id === 'reminder' ? s.sectionQuestionReminders : s.sectionOlderQuestions, count, 'quiet', items.length === 0 ? '' : s.questionAgingHint)}
          {isOpen(id) && shownItems.map(item => <Box flexDirection="column">{waitingRow(item)}{muted(item.when)}</Box>)}
          {isOpen(id) && shownItems.length < items.length && <Button key="section::olderAll" plain onPress={buttonPress('section::olderAll', () => actions.toggleSection('olderAll'), true)}>{s.showAllQuestions(items.length)}</Button>}
          {cardResult('section::olderAll')}
        </Box>
      })}
      {isReviewResult && !isReviewDrawn && (
        <Box key={`${model.resolveResult?.key}::question`} flexDirection="column" marginTop={1}>
          {muted([model.resolveResult?.project, model.resolveResult?.title].filter(Boolean).join(' · '))}
          {muted(model.resolveResult?.text ?? '')}
        </Box>
      )}
      {view.hidden.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          <Button key="section::hidden" plain onPress={buttonPress('section::hidden', () => actions.toggleSection('hidden'), true)}>
            {`${isOpen('hidden') ? '▾' : '▸'} ${s.hiddenCount(view.hidden.length)}`}
          </Button>
          {cardResult('section::hidden')}
        </Box>
      )}
      {isOpen('hidden') && view.hidden.map(hiddenRow)}
      {view.idle.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          <Button key="section::idle" plain onPress={buttonPress('section::idle', () => actions.toggleSection('idle'), true)}>
            {`${isOpen('idle') ? '▾' : '▸'} ${s.idleCount(view.idle.length)}`}
          </Button>
          {cardResult('section::idle')}
        </Box>
      )}
      {isOpen('idle') && view.idle.map(row => (
        <Box key={`idle::${row.key}`} flexDirection="column" marginTop={1} paddingLeft={1}>
          {taskRow(row, true)}
          {row.question !== null && muted(row.question)}
        </Box>
      ))}
      {view.stopped.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          <Button key="section::stopped" plain onPress={buttonPress('section::stopped', () => actions.toggleSection('stopped'), true)}>
            {`${isOpen('stopped') ? '▾' : '▸'} ${s.stoppedCount(view.stopped.length)}`}
          </Button>
          {cardResult('section::stopped')}
        </Box>
      )}
      {isOpen('stopped') && view.stopped.map(row => (
        <Box key={`stopped::${row.key}`} flexDirection="column" marginTop={1} paddingLeft={1}>
          {taskRow(row, true)}
          {shelfQuestions(row.questions ?? [], row.key)}
        </Box>
      ))}
      {view.background !== undefined && (
        <Box marginTop={1}>
          <Text color={palette.muted} wrap="truncate-end">{view.background}</Text>
        </Box>
      )}
      {hasDetachedResult && (
        <Box key={`stopped::${resultTask}`} flexDirection="column" marginTop={1} paddingLeft={1}>
          {muted([model.resolveResult?.project, model.resolveResult?.title].filter(Boolean).join(' · '))}
          {shelfQuestions([], resultTask)}
        </Box>
      )}

      {view.due.length > 0 &&
        fold('due', s.sectionDue, view.due.length, 'soon', nearest === undefined ? '' : s.nearestDue(nearest.title, nearest.due?.left ?? ''))}
      {isOpen('due') && (
        <Box flexDirection="column" paddingLeft={1}>
          {view.due.map(row => (
            <Box marginTop={1}>{taskRow(row, true)}</Box>
          ))}
        </Box>
      )}

      {view.groups.length > 0 &&
        fold(
          'others',
          view.current === null ? s.sectionActive : s.sectionOther,
          view.active.length,
          'accent',
          view.groups.length > PANE_ACTIVE_SHOWN ? '' : view.groups.map(group => group.project).join(s.listSep),
        )}
      {isOpen('others') && (() => {
        const capAll = view.groups.length > 1 && view.active.length > PANE_ACTIVE_SHOWN && !isOpen('othersAll')
        let budget = capAll ? PANE_ACTIVE_SHOWN : Infinity
        const groupsShown = view.groups.flatMap(group => {
          if (budget <= 0) return []
          const rows = capAll ? group.rows.slice(0, budget) : projectRows(group.rows, group.project)
          budget -= rows.length
          return [{ group, rows, folded: capAll ? 0 : foldedCount(group.rows, group.project) }]
        })
        return [
          ...groupsShown.map(({ group, rows, folded }) => (
            <Box flexDirection="column" marginTop={1} paddingLeft={1}>
              <Box flexDirection="row">
                <Text color={palette.project} bold wrap="truncate-end">
                  {group.isHere ? s.thisProject(group.project) : group.project}
                </Text>
                {spacer()}
                <Text color={palette.muted}>{` ${group.summary}`}</Text>
              </Box>
              <Box flexDirection="column" paddingLeft={1}>
                {rows.map(row => taskRow(row, false))}
              </Box>
              {folded > 0 && (
                <Box flexDirection="column" paddingLeft={1}>
                  <Button key={`section::more:project:${group.project}`} plain onPress={buttonPress(`section::more:project:${group.project}`, () => actions.toggleSection(`more:project:${group.project}`), true)}>
                    {s.groupMore(folded)}
                  </Button>
                  {cardResult(`section::more:project:${group.project}`)}
                </Box>
              )}
            </Box>
          )),
          ...(capAll ? [
            <Box flexDirection="column" paddingLeft={1} marginTop={1}>
              <Button key="section::othersAll" plain onPress={buttonPress('section::othersAll', () => actions.toggleSection('othersAll'), true)}>
                {s.groupMore(view.active.length - PANE_ACTIVE_SHOWN)}
              </Button>
              {cardResult('section::othersAll')}
            </Box>,
          ] : []),
        ]
      })()}

      {recentCount > 0 && fold('recent', s.sectionRecent, recentCount, 'done', '')}
      {isOpen('recent') && (
        <Box flexDirection="column" paddingLeft={1}>
          {view.recent.map(item => {
            const doneRow = unconfirmedDoneByKey.get(item.key)
            if (doneRow !== undefined) {
              return (
                <Box key={item.key} flexDirection="column" marginTop={1}>
                  {taskRow(doneRow, true)}
                  {shelfQuestions(item.questions ?? [], item.key)}
                </Box>
              )
            }
            return (
              <Box key={item.key} flexDirection="column">
                <Box flexDirection="row">
                  <Text color={palette.done}>✓ </Text>
                  <Text color={palette.muted} wrap="truncate-end">
                    {[item.project, item.title, item.when].filter(part => part !== '').join(' · ')}
                  </Text>
                </Box>
                {shelfQuestions(item.questions ?? [], item.key)}
              </Box>
            )
          })}
          {extraDone.map(doneRow => (
            <Box key={doneRow.key} flexDirection="column" marginTop={1}>
              {taskRow(doneRow, true)}
              {shelfQuestions(doneRow.questions ?? [], doneRow.key)}
            </Box>
          ))}
          {hasBulkArchivableRecent && (
            <Box>
              <Button key="archive" plain onPress={buttonPress('archive', actions.archive)}>
                {s.archiveNow}
              </Button>
            </Box>
          )}
          {hasBulkArchivableRecent && cardResult('archive')}
        </Box>
      )}

      {Input !== null && (
        <Box flexDirection="column" marginTop={1}>
          <Input key="ask" placeholder={s.askPlaceholder} submitLabel={s.send} onSubmit={text => actions.press('ask', () => actions.ask(text))} />
          {cardResult('ask')}
        </Box>
      )}
      {model.answer !== null && (
        <Box flexDirection="column" marginTop={1}>
          {muted(s.question(model.answer.question))}
          <Text wrap="wrap">{model.answer.isAsking ? s.thinking : model.answer.text}</Text>
          {!model.answer.isAsking && (
            <Box flexDirection="row" gap={1}>
              {model.answer.copied === true && <Text color={palette.accent}>{s.copied}</Text>}
              <Button key="clear-answer" plain onPress={buttonPress('clear-answer', actions.clearAnswer)}>
                {s.clear}
              </Button>
            </Box>
          )}
        </Box>
      )}
      {cardResult('clear-answer')}

      <Box flexDirection="row" marginTop={1} gap={2}>
        {actions.openPage !== undefined && <Button key="page" plain onPress={buttonPress('page', actions.openPage)}>{s.boardOpenPage}</Button>}
        <Button key="report" plain onPress={buttonPress('report', press => actions.report(press.surface))}>
          {s.report}
        </Button>
        <Button key="notify" plain onPress={buttonPress('notify', actions.toggleNotify, true)}>
          {model.isNotifyOn ? s.notifyOnButton : s.notifyOffButton}
        </Button>
        <Button key="legend" plain onPress={buttonPress('legend', actions.toggleLegend, true)}>
          {model.isLegendOpen ? s.legendClose : s.legend}
        </Button>
      </Box>
      {cardResult('page')}
      {cardResult('report')}
      {cardResult('notify')}
      {cardResult('legend')}
      {model.isLegendOpen && (
        <Box flexDirection="column">
          <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
            {LEGEND.map((status, index) => (
              <Box flexDirection="row">
                <Text color={stepColor(palette, status)}>{GLYPH[status]}</Text>
                <Text color={palette.muted}>{` ${s.legendWords[index] ?? status}`}</Text>
              </Box>
            ))}
            <Text color={palette.muted}>{s.legendDue}</Text>
          </Box>
          {muted(s.legendAsk)}
          {muted(s.legendCleanup)}
        </Box>
      )}
      {Object.entries(model.results ?? {}).filter(([key, result]) => {
        const current = pressTarget(view, result.button, s)
        return !shown.has(key) && (result.tone === 'alert' || current.key !== key || current.revision === result.revision)
      }).map(([key, result]) => <Box flexDirection="column" marginTop={1}>
        {result.label !== '' && muted(result.label)}
        {resultLine(key, result)}
      </Box>)}
      <Text color={palette.muted}>
        {s.progressFileShown}
      </Text>
      {(view.health?.length ?? 0) > 0 && fold('health', s.sectionHealth, view.health!.length, 'quiet', '')}
      {isOpen('health') && (view.health ?? []).map(line => muted(line))}
    </Box>
  )
}
