// The queue of hook events that could not be applied in time (`pending/` in the data folder), as both writers keep it:
// the hook worker (`hooks/hook-safety.ts`) and the board script (`scripts/codex-local.ts`). One policy, so the two cannot
// disagree about when it is full, nor about which field of an event holds the reply its question is read from (#2622).
//
// A board's queue takes events while the writer counts fewer than PENDING_LIMIT of that board's entries, whatever other boards share
// the data folder. A writer counts once, before it saves, and a saved event is never taken back by a writer. Writers hold no lock,
// so hooks that check at the same moment can each get in: the count can pass the limit by at most the number of hooks saving at
// once, minus one. A refusal happens only when the writer counted the limit or more; it is logged as REPORTER_QUEUE_FULL and leaves a
// mark (fullMarkName). The board and `doctor` show a queue from its count (PENDING_WARN and up is filling).
export const PENDING_LIMIT = 300
export const PENDING_WARN = 240

// The functions below name nothing outside themselves: the hook worker is generated source that embeds
// their text (`${fn}`), so each must stay a plain function with no import, constant or helper of this file.

// The names of the events this board has queued, in name order. A folder with fewer than `limit` names holds fewer than that for any
// board, so only a fuller one is read; each entry is counted only when it is read and names this board's progress file, so one that
// vanished, cannot be read at that moment (ENOENT, EPERM, EBUSY) or names no board takes no place. `isWindows` makes the board's path
// compare without its letter case.
export const queuedNames = (fs: any, path: any, directory: string, progress: string, isWindows: boolean, limit: number): string[] => {
  let names: string[]
  try { names = fs.readdirSync(directory).filter((name: string) => name.endsWith('.json')) } catch { return [] }
  names.sort()
  if (names.length < limit) return names
  const key = (text: string): string => isWindows ? path.resolve(text).toLowerCase() : path.resolve(text)
  const board = key(progress)
  const kept: string[] = []
  for (const name of names) {
    try {
      const entry = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'))
      const at = Array.isArray(entry.argv) ? entry.argv.indexOf('--progress-file') : -1
      const named = entry.kind === 'raw' && at >= 0 ? entry.argv[at + 1] : entry.progress
      if (typeof named === 'string' && key(named) === board) kept.push(name)
    } catch {}
  }
  return kept
}

// The name, in the data folder, of the mark a writer leaves when this board's queue refused an event. The board shows the
// reason (events were dropped) while the mark is there and the queue is still full; replay takes it away once there is room.
export const fullMarkName = (path: any, progress: string, isWindows: boolean): string => {
  const text = isWindows ? path.resolve(progress).toLowerCase() : path.resolve(progress)
  let a = 0x811c9dc5, b = 5381
  for (let index = 0; index < text.length; index++) {
    a = Math.imul(a ^ text.charCodeAt(index), 16777619) >>> 0
    b = (Math.imul(b, 33) + text.charCodeAt(index)) >>> 0
  }
  return `queue-full-${a.toString(16).padStart(8, '0')}${b.toString(16).padStart(8, '0')}.mark`
}

// The reply a queued or direct event is read for its closing question from, by the one rule both writers follow: the field of the
// payload `raw` that holds the agent's last message on the events that carry one, or undefined for any other event and for a
// field that is not a string. `status` is the event's state (`--state`, else the payload's own).
export const replyOf = (mode: string, agent: string, status: unknown, raw: any): string | undefined => {
  const event = raw.hook_event_name
  let reply: unknown
  if (mode === '--codex-event') {
    if ((agent === 'codex' || agent === 'openclaw') && event === 'Stop') reply = raw.last_assistant_message
    else if (agent === 'cursor' && event === 'afterAgentResponse') reply = raw.text
  } else if (mode === '--agent-status' && status === 'waiting' && (agent === 'grok' || agent === 'opencode' || agent === 'hermes')) {
    const extra = raw.extra !== null && typeof raw.extra === 'object' && !Array.isArray(raw.extra) ? raw.extra : {}
    reply = typeof raw.last_assistant_message === 'string' ? raw.last_assistant_message : typeof raw.lastAssistantMessage === 'string' ? raw.lastAssistantMessage
      : agent === 'hermes' && event === 'post_llm_call' ? extra.assistant_response : undefined
  }
  return typeof reply === 'string' ? reply : undefined
}
