# Live run: how soon after a Stop hook returns the Antigravity app takes `send-message` (#1890)

One session, 2026-12-02, synthetic prompts only. It is the record #1890 asks for before the sidecar's idle wait (10 s
today) changes.

Questions: what `agentapi send-message` does when it is sent 0, 0.5, 1, 2 and 5 s after a conversation's `Stop` hook
returned (a new turn, or joined into the ending turn); when the app shows the conversation idle; whether the app can
start a turn while a `Stop` hook that sleeps about 2 s is still running; which fields the `Stop` and turn-start hook
inputs carry; and what `send-message` does before the `Stop` hook has returned.

## Setup

- **Host:** Antigravity 2.36.0.0 for Windows, the window with Conversations and Projects; model Gemini 4 Hydrogen
  (medium), permission mode Default; project `ab-wake-idle`, one new conversation. Windows 11, build 26300.
- **Where:** a separate test home with its own sign-ins, the app started there with its own user data folder. The
  person's own home, board and Antigravity windows were not used.
- **Probes, not the board:** for this run the test home's hooks file and its sidecar script were replaced by probes
  (copied aside first and put back afterwards). The probe hooks (`PreInvocation`, `PostInvocation`, `Stop`) log the
  event, its time, the input's field names and a few counters, and no input text. The probe sidecar runs inside the app
  as the board's sidecar does. It waits until the `Stop` hook's process and the shell that ran it have exited
  ("returned" below; 0.02-0.13 s after the hook wrote its output, run 1), waits the delay, and calls `agentapi
  send-message` with one fixed synthetic line asking for a one-word reply.
- **Driver:** a script typed the first prompt and read the app's busy state (its Cancel button) through the browser
  debugging port of the test instance only.
- **Run by:** Claude Code (Claude Sonnet 5.5). All times come from one computer's clock, read by the probes.

## Run 1: `send-message` after the `Stop` hook returned

Ten runs for each delay, mixed in the order 0, 0.5, 1, 2, 5 s. "New turn" means the next turn-start hook had
`invocationNum` 0; "joined" would be a higher number, with no new turn.

| Sent after the return | Runs | New turn | Joined | No turn | `send-message` exit 0 | The call took | Turn-start hook after the call began | Turn-start hook after the `Stop` hook wrote its output |
|---|---|---|---|---|---|---|---|---|
| 0 s | 10 | 10 | 0 | 0 | 10 | 0.45-1.16 s | 0.79-1.61 s | 0.85-1.65 s |
| 0.5 s | 10 | 10 | 0 | 0 | 10 | 0.40-0.91 s | 0.66-1.48 s | 1.20-2.05 s |
| 1 s | 10 | 10 | 0 | 0 | 10 | 0.37-1.20 s | 0.65-1.84 s | 1.69-2.90 s |
| 2 s | 10 | 10 | 0 | 0 | 10 | 0.54-1.42 s | 0.71-2.44 s | 2.76-4.49 s |
| 5 s | 10 | 10 | 0 | 0 | 10 | 0.42-1.74 s | 0.78-2.40 s | 5.84-7.47 s |

**When the app shows the conversation idle:** the Cancel button disappeared 0.04-0.31 s after the `Stop` hook wrote its
output (50 runs; 49 of them within 0.15 s). At 0 s delay the call began before the app showed idle in all ten runs, and
each still started a new turn.

## Run 2: `send-message` while the `Stop` hook is still running

Ten runs. The `Stop` hook slept 2 s before it wrote its output (it ran 2.01-2.06 s), and the call was made 0.5 s after
the hook began.

- `send-message` exited 0 while the hook was still running, in all ten (the call took 0.41-1.09 s). Its exit therefore
  says the line was handed to the app, not that a turn has started.
- No turn-start hook ran before the `Stop` hook wrote its output. The next one came 0.23-0.75 s after that (1.74-2.26 s
  after the call began) with `invocationNum` 0 in all ten: a new turn, not joined.
- The app never showed idle before the hook wrote its output. Between the two turns it showed idle in five runs, for
  0.01-0.03 s, and not at all in the other five.

## Run 3: a prompt typed while the `Stop` hook is still running

Ten runs. The `Stop` hook slept 2 s again, and the driver typed a prompt into the message box and pressed Enter
0.13-0.17 s after the hook began.

- No turn-start hook ran before the `Stop` hook wrote its output. The typed prompt's turn started 0.11-0.51 s after
  that (1.97-2.40 s after Enter), with `invocationNum` 0 in all ten.
- While the typed text sat in the box the app swapped its Cancel button out, for about 0.1 s, so this run says nothing
  about when the conversation looks idle.

With run 2, the app started no turn while a `Stop` hook that slept about 2 s was still running, in 20 runs. So the case
#1890 sends back to the owner (a turn that starts before the last `Stop` hook has written) was not seen.

## Hook input fields (names only)

- `Stop`: `artifactDirectoryPath`, `continuationActive`, `conversationId`, `cwd`, `error`, `executionNum`, `fullyIdle`,
  `hookEventName`, `lastUserInput`, `modelName`, `terminationReason`, `transcriptPath`, `workspacePaths`.
- Turn start (`PreInvocation`): `artifactDirectoryPath`, `conversationId`, `cwd`, `hookEventName`, `initialNumSteps`,
  `invocationNum`, `lastUserInput`, `modelName`, `transcriptPath`, `workspacePaths`. `PostInvocation` carries the same
  names.

Neither has a field named as a turn id. Apart from a few counters and flags no values were logged, so whether
`lastUserInput`, which both carry, could tie a `Stop` to its turn's start was not examined.

## The idle wait

No timing tried here was unsafe. After the return, 0 s included, no call joined the ending turn (50 runs); sent 0.5 s
into a `Stop` hook that was still sleeping, the line was held by the app, which started a new turn once the hook had
written (10 runs).

The board cannot see the return. The code change of #1890 counts from a mark the hook worker writes as its last act;
after that mark the process still has to exit, and the app then runs the board's second `Stop` command, which these
probes did not have. As a margin for that, the change takes a wait of 1 s from the mark rather than 0: no run measured
the second `Stop` command or a wait counted from a mark. A run of that build, with the board's real hooks and the
seconds from the press to the turn's start, is still to be added to this note.

## Not covered

- The board's own hooks and sidecar: both were replaced by probes, so the two `Stop` commands the board installs ran in
  none of these runs.
- A call made between the `Stop` hook's output and its return: the probe sent either after the return or while the hook
  was still sleeping.
- A `Stop` hook that tells the app to continue the turn, and other plugins' `Stop` hooks.
- A call into a turn that is running outside its `Stop` hooks: see
  [2026-11-17-antigravity-wake-live.md](2026-11-17-antigravity-wake-live.md), "What the board cannot see".
- The editor (IDE) surface, Linux, macOS, other app versions (an update was waiting in the test instance and was not
  applied), other models, and a busy computer.
