# OpenClaw: a turn in a session by `openclaw agent --session-id`, live spike (#2039)

Date: 2026-11-29. Run by the owner's maintainer session (issue #2039, comment 7261649933), in the kept test home of
`docs/validation/PARITY-CHECKLIST.md`, with synthetic text. No board code ran: this is the spike the receiver was built on,
not the board's own live run, which is still to come (below).

## Versions

- OpenClaw 2026.6.35, local runtime (`--local`), model gpt-5.4-nano.

## What ran

- **Chat closed: works.** `openclaw agent --local --session-id <id> --message "<answer>" --json` ran a turn in that session
  (exit 0, about 19 s in all, the run itself about 6 s) and returned the ACK in `payloads[0].text`. Reopening
  `openclaw chat --local` showed the turn.
- **Chat open and idle: the answer reaches the session, not the window.** The same command with the chat open also ran
  (about 21 s, no lock wait seen). The open window did not show it, but its next turn knew the answer, since both read the
  one transcript. Reopening showed both turns.
- The issue body records a further run the same day: without `--local`, OpenClaw tried the Gateway and, with none
  answering, ran its embedded runtime by itself ("EMBEDDED FALLBACK" on the error output); and a run sent while a chat turn
  ran waited for the transcript and ran after that turn, in order.

## What the receiver takes from it

- The route is `openclaw agent --session-id <id> --message-file <file>`, with no `--local` (OpenClaw picks the Gateway or
  its embedded runtime) and no `--json` (about 20 KB, more than a background run keeps of its output); the plain output is
  the reply, ACK line first.
- The card says the turn runs in the background and shows in the chat once the chat is opened again.

## Still to run (Done when of #2039)

- The board's own live run: an OpenClaw session asks, the person answers on the board's Send box, the answer arrives as a
  turn in that session with its ACK settling the card and nothing typed, through a running Gateway.
- An open chat mid-turn holding the transcript lock: the answer arrives once the lock is free, never twice.
