// done [x] · doing [~] · todo [ ] · waiting [?] (on you) · running [>] (CI, a long run,
// someone else) · blocked [!] · cancelled [-]
export type ProgressStepStatus = 'done' | 'doing' | 'todo' | 'waiting' | 'running' | 'blocked' | 'cancelled'

// This session as a receiver of board messages (#316). hooks/receiver.ts reads and writes it.
export type ReceiverPending = {
  id: string
  nonce: string
  prompt: string
  // The question this board message answers, when it answers one: its acknowledged turn settles it (#2015).
  answers?: string
  // claimed: ours, not yet handed to the engine. submitted: handed over. running: its turn began.
  phase: 'claimed' | 'submitted' | 'running'
  submittedAt?: number
  turnId?: string
  // The ACK line of a step of its turn; the turn's final text may be another step's.
  ack?: string
}

// The last receipt of a delivery, which the board has not taken yet (#2649). It holds no prompt, so it can start nothing.
export type ReceiverReceipt = {
  id: string
  nonce: string
  status: string
  reply?: string
  error?: string
}

// Kept in $.state, so a reload of the mod finds its connection and presents it as `replaces`
// instead of contesting itself.
export type ReceiverState = {
  session: string
  connection: string
  secret: string
  leaseUntil: number
  pending: ReceiverPending | null
  // A delivery already reported uncertain whose turn may yet start; it stays out of the board too.
  late?: ReceiverPending | null
  // Sent again after each good poll until the board takes them; no message is taken before that.
  owed?: ReceiverReceipt[]
  // The engine refused a prompt because the person stopped the session; nothing is taken until
  // they start a turn themselves.
  isStopped: boolean
}

export type QuestionSource = {
  kind: 'block' | 'own' | 'manual' | 'inbox'
  project: string
  task: string
  context: string
  text: string
  agent: string
  session: string
  // The structured source, retained independently of display clipping: for a block or hand-kept
  // task its marker fields and step marks (a copy before 0.24.0 holds the whole task, #419); for
  // this session's own task or an inbox turn, the whole of it.
  data: string
}

// Choices read from a question's own words, bound to the exact question they were read
// from (#1500): the producer identity of that asking, the raw subject and note shown, and
// the whole validated list. A binding whose words or producer no longer match the shown
// question is inert; nothing is ever carried onto different words.
export type BoundGuess = { producer: string; subject: string; note: string; options: string[] }

export type QuestionRecord = {
  producerRevisions?: string[]
  producerSources?: string[]
  id: string
  scope: string
  words: string
  occurrence: number
  copies: number
  isWaiting: boolean
  isPresent: boolean
  firstObserved: number
  incarnation: string
  producer?: string
  source?: QuestionSource
  // The choices its block or own task gave, as `sourceOptions` read them ([] for a refused list).
  // An inbox turn carries none, so when the source moves to the matching inbox turn this stays and
  // its card keeps that list or refusal (#1630).
  options?: string[]
  // Choices guessed from the words of the question this record last showed, stamped fresh on
  // every observation pass and never carried onto different words (#1500).
  guessed?: BoundGuess
  isUnresolved?: boolean
  resolvedAt?: number
  isArchived?: boolean
  isDone?: boolean
}

export type QuestionLedger = {
  version: 1
  next: number
  records: QuestionRecord[]
  legacy: Record<string, string>
}
export type QuestionProofs = { retired: string[]; consumed: string[] }

// `line` (0-based) and `raw` (the line as written) let a press tick exactly this line.
// A question answered in its own agent's window (`<!-- native=… options=[…] -->` after the step): the board lists the options and where to answer, and offers no reply box.
export type NativeAsk = { agent: string; options: string[] }
// `options`: the choices an agent listed for a waiting step (`<!-- options=[…] -->`, #1277). An empty list is a
// line the board refused: no choice buttons, and none read from the question's words either.
export type ProgressStep = { text: string; status: ProgressStepStatus; depth: number; line: number; raw: string; questionToken?: string; native?: NativeAsk; options?: string[] }

// working: Claude is mid-turn · waiting: idle with open steps · done: every step done ·
// ended: the session closed with open steps
export type ProgressSessionState = 'working' | 'waiting' | 'done' | 'ended'

// A pull request's checks rolled into one word: none ran, some still running, all passed,
// or at least one failed.
export type ProgressCi = 'none' | 'pending' | 'pass' | 'fail'

// The pull request of a session's branch, as `gh pr view` reports it.
export type ProgressPr = {
  number: number
  url: string
  state: 'open' | 'closed' | 'merged'
  isDraft: boolean
  ci: ProgressCi
  failed: number
  review: 'approved' | 'changes' | 'required' | null
}

// Present on a block a session's mod writes itself, between its auto markers. `resume` is
// the full session id and `dir` the folder it ran in, for a resume command; `pr` and `ci`
// say how its pull request stands.
// `agentPid`, `agentStarted` and `host` (Claude Code only, #1092) let the board tell a
// closed agent window from a live one without waiting 12 h: the agent process id, its
// start time in epoch ms, and a SHA-256 hash of the host it runs on. They are optional;
// a block without them keeps the 12 h backstop. They never appear in visible text,
// `--json`, the page, the LAN page or any transmitted content.
export type ProgressAuto = {
  session: string
  // Which agent writes the block (`agent=`): claude when the marker names none.
  agent: string
  state: ProgressSessionState
  updated: number
  resume: string | null
  dir: string | null
  pr: number | null
  ci: ProgressCi | null
  // The agent process id, its start time in epoch ms, and a SHA-256 hash of the host
  // it runs on (Claude Code only, #1092). Absent on every other agent's block.
  agentPid?: number
  agentStarted?: number
  host?: string
  // `origin=run`: an agent started this session for itself (a delegate's one-shot, a helper
  // thread), not a person (#399). `parent` is the full session id or block id of the session that
  // started it, when the writer knew it. Absent on every block a person's conversation writes.
  isRun?: true
  parent?: string
  // Timestamp when a prompt replied to a waiting question in chat before the next report (#401).
  replied?: number
  // `endedby=daemon`: the session ended as Codex's daemon unloaded its thread (#2037). A task marked done on the board keeps it.
  isDaemonEnd?: true
  // The AI's last report, kept by a Done press, which sets `updated` to its own time (#2685).
  reported?: number
  // Writer source attribute (`source=turns`, `source=codex-local`, etc.) when present on the start marker.
  source?: string
}

export type ProgressTask = {
  title: string
  // The `###` heading's line (0-based), -1 for steps written without one.
  line: number
  notes: string[]
  steps: ProgressStep[]
  auto: ProgressAuto | null
  due: string | null
  // A hand-kept task's trailer `<!-- session=<id> -->`: the block that wrote it (#1866).
  writer?: string
  // The trailer's `agent=<name>`, lower case, when it has one (#2142).
  writerAgent?: string
}

export type ProgressProject = { name: string; tasks: ProgressTask[] }

export type ProgressTail = { offset: number; tasks: number; close: string | null }
// A block with no end marker in progress.md: its first line (counted from 1), its project, session, and
// its start marker's `agent=` (or '') and `updated=` (epoch ms, or null), for the health line.
export type CutBlock = { line: number; project: string; session: string; agent: string; updated: number | null }

export type ProgressSnapshot = {
  path: string
  isMissing: boolean
  error: string | null
  mtimeMs: number
  size: number
  projects: ProgressProject[]
  tornTail?: ProgressTail | null
  // A hard stop of the computer left zero bytes in the place of its text, or of a part of it (#2771).
  isDamaged?: boolean
  cutBlocks?: CutBlock[]
  cutSpans?: CutBlock[]
}

// One task of Claude's own list (TaskCreate / TaskUpdate / TodoWrite), as the mod mirrors it.
export type ProgressMirrorTask = {
  id: string
  subject: string
  status: 'pending' | 'in_progress' | 'completed'
  activeForm: string
  waiting: 'you' | 'run' | null
  // What Claude needs from the person, or what it waits on, in one line (`metadata.why`).
  why: string | null
  // What kind of answer (`metadata.ask`: confirm, choose, input, do, review, wait), the
  // options to choose from, a command to run, a link to look at.
  ask: string | null
  options: string[]
  command: string | null
  link: string | null
  // Choices guessed from this task's own shown words, bound to them by producer and text and
  // re-stamped whenever the task's question changes (#1500). The binding itself is never
  // written to the file: the block's readers re-derive it from the step's words on every
  // pass, so a guessed list is only ever what the shown line yields — a question carried
  // in a reused step's note whose list differs from the line's is stored refused instead.
  guessed?: BoundGuess
  // The list the agent gave was explicitly empty or held no usable entry, so the panes refuse
  // it whole (#1277): distinct from no list given, which leaves the words to bind (#1500).
  // Kept only while the task waits; cleared when the task stops waiting or gains a list.
  optionsRefused?: boolean
  // Set by the board, never by the agent: `markAsked` put a fresh question in this reused step's
  // note while its subject still holds other words (#2105). It lasts while the step waits, on the
  // person or on a run, with a note, survives updates and reloads, and nothing the agent sends clears it.
  carried?: boolean
  // Derived on every stamp, never stored by the agent: a carried question with no offered list
  // of its own whose shown line yields another list than its own words, so every surface
  // refuses the line's list and shows the reply box (#2105).
  lineRefused?: boolean
  blocked: string | null
  blockedBy: string[]
  questionRevision?: string
  // The question is answered in the agent's own window (AskUserQuestion, a tool approval): the block carries it as a native line.
  native?: NativeAsk
  // A confirmed transfer reported by this task's owner, not a suggestion or a transport receipt.
  handoffTo?: string
}

export type ProgressMirror = {
  sessionId: string
  // Which agent's session this is: claude for the session the mod runs in; another agent's
  // when the mod writes that agent's block from what its hook reported.
  agent: string
  project: string
  // The folder the session runs in; empty in a mirror stored before 0.5.0.
  cwd: string
  branch: string
  pr: ProgressPr | null
  title: string
  // One line of background: why this work exists and what it should end up as.
  context: string
  isTitleFinal: boolean
  firstPrompt: string
  state: ProgressSessionState
  // Distinguishes an active turn from work continuing between turns.
  isTurnRunning?: boolean
  // Only ids and counts survive a turn; notification and command words do not.
  backgroundJobs?: number
  backgroundJobIds?: string[]
  backgroundReleases?: string[]
  backgroundReleaseCount?: number
  tasks: ProgressMirrorTask[]
  // Exact canceled text from an uncached completed block, outside completed-work counts.
  // A fresh producer mirror can supersede this snapshot without guessing a recipient.
  retainedCancelled?: string[]
  // Retained even after a task is deleted, so reusing its id cannot reuse an ask revision.
  questionSequence?: string
  updated: number
  // Where the steps come from: Claude's Task list, or each turn summed up when the session
  // has none (`turns`). A Task call replaces the summed-up steps.
  source: 'tasks' | 'turns'
  // A task the mod marked waiting because the turn ended on a question; cleared when the
  // person answers (the next turn starts).
  autoAsk: string | null
  // One line for whoever takes over, written at the last compaction.
  handoff: string
  // How many steps the list had when the title and background were last written.
  namedSteps: number
  // For another agent's session: the last reply summed up, so the same turn reported twice
  // (two hooks of one turn, or Grok running Cursor's hooks too) counts once.
  lastAnswer: string
  // For another agent's session: that agent's own session id, written as `resume=` so the
  // board's page can send a reply into the session once it has closed.
  resume?: string
  // For another agent's session: where the newest inbox file folded in falls (turnOrder), so
  // a file taken again after a later one changes nothing.
  turnOrder?: number
  // Newest prompt receipt, on the same binary timestamp scale as turnOrder. Kept
  // separately so adding prompt events never reinterprets saved turn/end ranks.
  promptOrder?: number
  // Existing question steps provisionally answered by the latest prompt, never prompt text.
  promptQuestion?: { order: number; turnKey?: string; state: ProgressSessionState; autoAsk: string | null; tasks: ProgressMirrorTask[] } | null
  // Timestamp when a prompt replied to a waiting question in chat before the next report (#401).
  replied?: number
  // The agent process id, its start time in epoch ms, and a SHA-256 hash of the host it
  // runs on (Claude Code only, #1092): stamped at session start so the block's marker
  // carries them. Absent on every other agent's mirror.
  agentPid?: number
  agentStarted?: number
  host?: string
  // A person's completion rejects older (or undated) inbox turns without stopping new work.
  confirmedAt?: number
  // Claude's steps the person has answered since they were asked: task id to the stepKey of
  // the words they answered. A step stops waiting on them while its words match, until Claude
  // asks again (a TaskUpdate that sets waiting to the person, or a turn that ends on a
  // question) or its words change.
  answered?: Record<string, string>
  // A short tag of the path of the board this record was saved for (boardTag, retention.ts), so a
  // second board sharing the store does not remove it. A record from before 0.24 has none.
  board?: string
  // The session was started by an agent for itself, not by a person (`origin=run` in its marker)
  // (#399).
  isRun?: true
}

// What the pane shows under its input box: a side question's answer, what a quick add
// wrote, or a report. `copied` says the text is also on the clipboard.
export type ProgressAnswer = { question: string; text: string; isAsking: boolean; copied?: boolean }
export type ResolveResult = { key: string; questionId: string; project: string; title: string; kind: 'resolved' | 'failed' | 'changed'; text: string }

export type PressOutcome = string | { text: string; copyText?: string; tone?: 'alert' }

export type ProgressPressResult = { button: string; revision: string; label: string; text: string; copyText?: string; sequence?: number; tone?: 'alert'; isPending?: boolean }

declare module 'claude-code' {
  interface PluginState {
    'agent-board': {
      snapshot: ProgressSnapshot
      here: string[]
      mine: ProgressMirror | null
      // The same for a conversation that a /clear began, under the id of the one it left (#2911).
      mineAfter: StateFamily<ProgressMirror | null>
      now: number
      hasTaskTools: boolean
      expanded: string
      pressResults: Record<string, ProgressPressResult>
      answer: ProgressAnswer | null
      resolveResult: ResolveResult | null
      isNotifyOn: boolean
      receiver: ReceiverState
      theme: string
      today: number
      isLegendOpen: boolean
      // The progress bar's style (#1085), as the board's settings file last said.
      barStyle: 'ink' | 'blue' | 'green'
      // The page's message store as text, as the last poll read it (#1296); null when there is none.
      queuedStore: string | null
      opened: string[]
      doneSeen: Record<string, number>
      hiddenAsks: string[]
      goneSessions: string[]
      questionLedger: QuestionLedger
      hasQuestionsProblem: boolean
      hasPendingQuestionsProblem: boolean
      isSharedLockBlocked: boolean
      firstSeen: Record<string, number>
      revising: string
      lang: string
    }
  }
}
