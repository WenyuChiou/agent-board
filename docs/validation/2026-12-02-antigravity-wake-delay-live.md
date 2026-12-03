# Live run: how soon after a Stop hook returns the Antigravity app takes `send-message` (#1890)

One session, 2026-12-02, synthetic prompts only. Runs 1-3 are the record #1890 asked for before the sidecar's 10 s idle
wait could be shortened; [a short run of a build with a 1 s wait](#run-of-the-build) follows them. The wait stays 10 s
([The idle wait](#the-idle-wait)).

Questions: what `agentapi send-message` does when it is sent 0, 0.5, 1, 2 and 5 s after a conversation's `Stop` hook
returned (a new turn, or joined into the ending turn); when the app shows the conversation idle; whether the app can
start a turn while a `Stop` hook that sleeps about 2 s is still running; which fields the `Stop` and turn-start hook
inputs carry; and what `send-message` does before the `Stop` hook has returned.

## Setup

- **Host:** Antigravity 2.36.0.0 for Windows, the window with Conversations and Projects; model Gemini 4 Hydrogen
  (medium), permission mode Default; project `ab-wake-idle`, one new conversation. Windows 11, build 26300.
- **Where:** a separate test home with its own sign-ins, the app started there with its own user data folder. The
  person's own home, board and Antigravity windows were not used.
- **Probes, not the board:** for runs 1-3 the test home's hooks file and its sidecar script were replaced by probes
  (copied aside first and put back afterwards). The probe hooks (`PreInvocation`, `PostInvocation`, `Stop`) log the
  event, its time, the input's field names, a few counters and flags, the termination reason and a short hash of
  `conversationId`, and no input text. The probe sidecar runs inside the app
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

Neither has a field named as a turn id. Apart from a few counters and flags, the termination reason and a short hash of
`conversationId`, no values were logged, so whether `lastUserInput`, which both carry, could tie a `Stop` to its turn's
start was not examined.

## The idle wait

No timing tried in runs 1-3 put a send into the ending turn. After the return, 0 s included, no call joined it (50 runs);
sent 0.5 s into a `Stop` hook that was still sleeping, the line was held by the app, which started a new turn once the
hook had written (10 runs).

A safe wait asks more than a new turn: the woken turn takes the board's message (the answer on #1890, 2026-12-03). In
the run of the build below, with a 1 s wait, all nine presses made as soon as the end mark was seen started a new turn,
and only six of those turns took the message. So this record shows no wait under 10 s safe, and #2166 keeps the 10 s
wait. What it changes is what the wait counts from: every `Stop` line of the turn log settled, on the board's own clock.
A shorter wait needs a run that shows every woken turn taking its message on a busy computer; the take that misses there
is #2175.

## Run of the build

#2166 as built at commit f9563e71, which waited 1 s from the end mark, with the board's own hooks, sidecar and board
server, in the same test home, app version and project, in a new conversation. In that build a mark carried a token of
its own and the wait followed the last `Stop` line; later commits of #2166 give a mark its `Stop` line's token, wait for
every `Stop` line to be settled and keep the 10 s wait, and this run was not of them: they have
[a run of their own](2026-12-03-antigravity-wake-final-live.md). The model and permission mode were not read again.
`setup --update --apply` changes code an agent runs only after a person types the answer, so the build was installed
fresh into a throwaway home, and the test home's Antigravity hooks file, sidecar settings and sidecar script were pointed
at it (copied aside first and put back afterwards). A script pressed Send through the board's `/api/messages/send`, read
the conversation's turn log about every 20 ms and read the app's busy state as above. Every turn asked for a one-word
reply and no tools.

| Send pressed | Presses | New turn started | That turn took the message | Press to turn start | CPU in use |
|---|---|---|---|---|---|
| 4.3-4.7 s after the previous turn's end mark | 11 | 11 | 11 | 0.74-2.27 s | 74-99 % (read for 10) |
| 1-11 ms after the end mark was seen | 9 | 9 | 6 | 3.12-5.47 s | 99-100 % (read for 3) |

- The second row's times hold the sidecar's asking (every 2 s), the 1 s wait and the `agentapi` call. In all nine the app
  showed the conversation idle 0.37-0.99 s after the end mark and busy again later: a new turn, not joined into the
  ending one.
- From the `Stop` line in the turn log to the end mark took 0.16-1.39 s (40 `Stop`s watched).
- A press 2.5 s into a running turn was filed for the next turn (`line: nextTurn`), and no turn started in the 90 s
  watched: the board wakes the app only for a message sent while the conversation was idle.

**Messages a woken turn did not take.** Of the three, one was taken by the next typed turn, one was not taken by the next
typed turn either, and one was still queued after three typed turns. In the last pass, which watched the board's record,
the 12 turn-start takes that claimed a waiting message showed there 0.16-0.58 s after the turn's start line; the five
that claimed nothing showed 0.87-1.15 s after it, two on woken turns and three on typed ones. Inferred from those times,
not traced in the hook: on this busy computer the turn-start hook's take passed its deadline, whatever started the turn.
Such a message stays queued, is not woken a second time and waits for a later turn.

## Not covered

- The board's own hooks and sidecar in runs 1-3: both were replaced by probes, so the two `Stop` commands the board
  installs ran only in the run of the build.
- #2166 as it ends (10 s once every `Stop` line is settled, a mark matched to its line by token): changed after the run
  of the build. No run in this note waited 10 s; [a later run](2026-12-03-antigravity-wake-final-live.md) did.
- Turns that call tools: the 77 `Stop`s the probes logged came from one conversation and all ended `NO_TOOL_CALL`, and
  the turns of the build's run were asked to use none.
- A call made between the `Stop` hook's output and its return: the probe sent either after the return or while the hook
  was still sleeping.
- A `Stop` hook that tells the app to continue the turn, and other plugins' `Stop` hooks.
- A call into a turn that is running outside its `Stop` hooks: see
  [2026-11-17-antigravity-wake-live.md](2026-11-17-antigravity-wake-live.md), "What the board cannot see".
- The editor (IDE) surface, Linux, macOS, other app versions (an update was waiting in the test instance and was not
  applied) and other models.
- Load as a controlled condition: it was not recorded in runs 1-3, and the build's run shared the computer with other
  work. How often the turn-start take misses on an idle computer was not measured.
