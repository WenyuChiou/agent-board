# Live run: the Antigravity app wake as #2166 ends, with the 10 s wait (#1890)

Two sessions, 2026-12-03, synthetic prompts only. The first, on the build of commit 1db78971, is what follows. A short
second one, on the build with `main` and #2139 merged in, is under
[The merged build](#the-merged-build-with-2139-in).

| What has to hold | Result of the first session |
|---|---|
| A board answer sent while agy is idle starts one turn, over 10 runs or more | 24 of 26 presses started one new turn. The other 2, both on app 2.37.0, started none: [the wake reported `failed`](#wakes-that-reported-failed) |
| That turn takes the message | 20 of the 24 did. [4 did not](#the-four-woken-turns-that-did-not-take-the-message); each of those messages stayed queued and a later turn took it. So this did not hold in every run |
| A wake never starts during a running turn | Held in every run watched |

## Setup

- **Host:** Antigravity for Windows, model Gemini 4 Hydrogen (medium), permission mode Default, project `ab-wake-idle`;
  Windows 11, build 26300; Node 24.14.0. The runs began on app 2.36.0. During the session the app updated itself and
  closed the test instance; it was started again on 2.37.0, in a new conversation.
- **Where:** a separate test home with its own sign-ins, the app started there with its own user data folder. The
  person's own home and board were not used.
- **Build:** installed fresh into a throwaway home with `setup-agent.mjs --agent antigravity --antigravity-sidecar
  --apply`; the test home's Antigravity hooks file, sidecar settings and sidecar script were pointed at it (copied aside
  first and put back afterwards). The board's own hooks, sidecar and server ran.
- **Driver:** a script pressed Send through the board's `/api/messages/send`, typed prompts through the test instance's
  browser debugging port, read the conversation's turn log about every 20 ms, and read the app's busy state (its Cancel
  button) and the board's message record. CPU in use is all cores, averaged over each run.
- **Observer, 2.37.0 only:** the test board was started again with a preloaded module that notes, for each mailbox call
  of a hook, when the board read it, how much of the time the hook allowed was left, and whether the reply carried a
  message. It leaves requests and replies as they were. The 2.36.0 runs had no observer.
- **Run by:** Claude Code (Claude Sonnet 5.5). All times come from one computer's clock.

## Send pressed while the conversation was idle

Pressed 4 s or 20 s after the previous turn's end mark.

| App | Pressed after the end mark | Presses | Wake `failed` | One new turn started | That turn took the message | Press to turn start | `Stop` line to wake | CPU in use |
|---|---|---|---|---|---|---|---|---|
| 2.36.0 | 4 s | 7 | 0 | 7 | 6 | 6.9-9.7 s | 10.9-12.2 s | 73-100 % |
| 2.36.0 | 20 s | 5 | 0 | 5 | 4 | 0.4-1.9 s | 20.3-22.4 s | 77-100 % |
| 2.37.0 | 4 s | 7 | 1 | 6 | 5 | 6.3-8.2 s | 10.3-12.2 s | 44-100 % |
| 2.37.0 | 20 s | 7 | 1 | 6 | 5 | 0.6-2.1 s | 20.6-21.9 s | 47-92 % (read for 5) |

The last three columns cover the presses that started a turn. All 26 wakes, the two failed ones included,
were recorded while the app showed idle and the turn log ended with an end mark, 10.1-21.8 s after that mark was first
seen. No message was woken twice.

## A turn already running

- **A turn typed while a wake was waiting** (2.36.0, 6 runs, CPU 75-86 %): Send was pressed as soon as a turn's end mark
  was seen, and a prompt was typed 1-8 s later, before the wait was over. In all six the typed turn took the message at
  its start, one turn ran, and no wake was recorded before or during it (4.4-7.6 s; in four of them the 10 s from the
  earlier end mark would have run out inside the typed turn).
- **Send pressed during a running turn** (2.36.0, 4 runs, CPU 72-78 %): pressed 2-12 s into a typed turn of 47-81 s. The
  board filed each message for the next turn (`line: nextTurn`), no wake was recorded during the turn or in the 30 s
  after it, and the next typed turn took the message.

## The four woken turns that did not take the message

In each, the wake reported `sent` and the woken turn's start hook wrote its line to the turn log. The times in the last
column count from that line.

| App | CPU in use | Wake to turn start line | The turn-start take | Taken later by |
|---|---|---|---|---|
| 2.36.0 | 100 % | 0.8 s | claimed nothing; not traced | the third turn typed after it, 77 s later (the two before it claimed nothing either) |
| 2.36.0 | 99 % | 2.1 s | claimed nothing; not traced | the second turn typed after it, 47 s later |
| 2.37.0 | 100 % (also in each one-second reading around the start) | 1.6 s | the board read it 0.95 s after the start line, 311 ms past the time the hook allowed | the next typed turn, 34 s later |
| 2.37.0 | not read (the script's time limit ended in this run; the three runs before it read 44-52 %) | 0.3 s | the board read it 0.5 s after the start line, 153 ms past the time the hook allowed | the next typed turn, 64 s later |

- **Nothing lost or sent twice:** each message stayed queued, was not woken a second time, and was claimed and
  acknowledged by one later turn. On 2.37.0 the observer saw 14 takes carry a message, for the 14 messages of those
  runs.
- **The step that missed is the woken turn's turn-start take** ([#2175](https://github.com/WenyuChiou/agent-board/issues/2175)).
  The hook allows the board 150 ms from the start of its call; a take the board reads later claims nothing, so that no
  message is claimed for a hook that has stopped waiting. The observer saw 25 turn-start takes: 23 were read with
  107-144 ms of that time left; 2 were read past it, both on woken turns, and those are the two 2.37.0 misses. In both
  the board answered with no message and the hook then asked it to release the claim it had named. For the two 2.36.0
  misses the take's arrival was not recorded: they show the same outward signs, so the same cause is inferred.
- **Not traced:** whether the hook sent the request late or the board read it late.
- #2166 does not change the take (`scripts/hook-delivery.ts`, the board's `mailbox-turn` handling, the hook's 150 ms).
  It does change how the start line, written just before it, is formed.

## What the driver saw of each message, and what it did not

All 37 probe messages of the session (36 from the runs here and one from a trial press before them) ended
`acknowledged`, with 37 different reply codes, by the test board's message store read after the session. The driver's
own files saw 33 of them reach `acknowledged`. The other four were acknowledged after it had stopped watching them:

| App | Last state the driver saw | What happened then (the board's store, the turn log's `Stop` stamps; on 2.37.0 the observer too) |
|---|---|---|
| 2.36.0 | `accepted`: its wait for the woken turn to end ran out after 2 minutes (a `woken end` timeout, which also ended that batch after its third press) | the woken turn ended 3 min 11 s after it took the message, and the message was acknowledged then |
| 2.36.0 | `accepted`: the woken turn had ended | acknowledged as the next turn ended, 2 min 11 s after the woken turn's end |
| 2.37.0 | `queued`: the first wake that reported `failed` | the next typed turn took it and acknowledged it |
| 2.37.0 | `queued`: the last of the four misses, in the run cut by the script's time limit | the next typed turn took it and acknowledged it |

## Wakes that reported `failed`

On 2.37.0, 2 of 14 wakes reported `failed`; the board's stored record of both reads `EXIT_1` (`wakeError`), that is,
`agentapi send-message` exited 1 (CPU 96 % and 75 %). In the 60 s watched after the press no turn started. The message
stayed queued, was not woken again (a send that ran may have reached the app, #1609), and a later typed turn took it.
The cause was not found: the sidecar keeps none of that command's output
([#2182](https://github.com/WenyuChiou/agent-board/issues/2182)). It was not seen in the 12 idle presses on 2.36.0.
#2166 does not change this call (`hooks/antigravity-sidecar.ts` is as on `main`).

## The merged build, with #2139 in

A second session, on the build of commit 6c67ab7e: this change with `main` at e06bf61e merged in, which brings #2139
and with it a second `Stop` hook for Antigravity, `StopHold` (timeout 14,400 s), that holds a turn's end only in `agy`'s
terminal UI. App 2.37.0, one new conversation in the same test home and project, the same model and permission mode, a
fresh install into a new throwaway home, the same driver, the observer on throughout. CPU in use averaged 50-97 % per
run.

| What was watched | Result |
|---|---|
| Send pressed while idle, 6 presses, 4 s or 20 s after the previous turn's end mark, 3 each | 6 of 6 started one new turn; no wake reported `failed`. Press to turn start 6.3-8.6 s (4 s) and 1.3-2.0 s (20 s); `Stop` line to wake 10.3-11.7 s and 20.9-22.0 s. All 6 wakes were recorded with the app idle, 10.1-21.8 s after the end mark was first seen |
| That turn takes the message | 5 of 6. The miss (CPU 85 % averaged over the run, 97-100 % in the one-second readings around the woken turn's start) is #2175: the board read the woken turn's start take 0.84 s after the start line, 200 ms past the time the hook allowed. The message stayed queued, was not woken again, and the next typed turn took it and acknowledged it |
| Send pressed during a running turn, 3 presses, 2, 6 and 12 s into typed turns of 41.5, 157.1 and 43.3 s (during the second the app showed "Model unavailable, retrying") | The board filed each for the next turn (`line: nextTurn`), recorded no wake for any of them, and the next typed turn took and acknowledged each |
| The app's turn end with the second `Stop` hook installed | The app showed idle 0.35-1.74 s after each of the 18 `Stop` lines. After the idle runs and again after the others, no hook process of the build was running (the search found a stand-in process of the same form). Whether and how long the app ran the second hook was not traced |

All 9 probe messages ended `acknowledged`, each seen so by the driver and in the test board's message store. The
observer saw 19 turn-start takes; 3 were read past the time allowed: the miss above, and two (148 and 128 ms past) on
turns with no message queued.

## Not covered

- Why `agentapi send-message` exited 1, and how often it does so on 2.37.0: it did in 2 of the 20 wakes recorded on that
  version here (#2182).
- A prompt typed while a wake was waiting, on 2.37.0.
- Load as a controlled condition: the computer was shared with other work, and the app showed "Model unavailable,
  retrying" at times. How often the turn-start take misses on an idle computer was not measured.
- Turns that call tools: every prompt asked for none.
- The editor (IDE) surface, Linux, macOS and other models.
- Two boards of different builds sharing one turn log (#2179, #2180).
