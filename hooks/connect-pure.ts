import { boardPromptHelper, boardRequestWords, boardRun, deliveryRequestWords, geminiBoardCommand, inboxTurnKeySource, normalizeCommandPath, opencodeBoardCommand } from './board-commands'
import { CODEX_STOP_STATUS, CODEX_STOP_TIMEOUT, HOOK_VERSION, hookGuardSource, hostHookTimeout } from './hook-safety'
import { INBOX_DROPPED_COPY, INBOX_DROPPED_FILE, INBOX_DROPPED_FOLD_BYTES, INBOX_DROPPED_KEEP_DAYS, INBOX_DROPPED_STALE_MINUTES, INBOX_MAX_BYTES, INBOX_MAX_FILES } from './hook-reporters'
import { antigravityCommand, antigravityHooks, directHookArgs, encodedCommandText, hookCommandArgs, localAgents, planEvents, windowsHookCommand } from './local-agents'
import { legacyOpenClawPlugin, legacyOpenCodePlugin } from './legacy-hook-plugins'
import { LANGS, ZH_TW } from './i18n'
import type { Strings } from './i18n'
import { RELEASED } from './released'
import type { ReleasedKind } from './released'
import { sha256 } from './sha256'
import { STRINGS } from './strings'

const BOARD_WORDS = boardRequestWords(Object.values(STRINGS))
const BOARD_PROMPT_HELPER = boardPromptHelper(BOARD_WORDS)
// The plugins that save a prompt also tell a board delivery from the person's own prompt (#1334).
const DELIVERY_PROMPT_HELPER = boardPromptHelper(BOARD_WORDS, deliveryRequestWords(Object.values(STRINGS)))

// Prompt changes must not make an exact file we installed look like a personal edit.
// Only generated templates get the old helper; ownership still compares every byte.
const boardPromptVariants = (templates: readonly string[]): string[] => templates.flatMap(text =>
  [text, text.replace(BOARD_PROMPT_HELPER, boardPromptHelper(boardRequestWords([])))],
)

// The inbox cap (#373) for the plugins that save turn files themselves, as the reporter scripts
// keep it: once a turn file is saved, the oldest go past INBOX_MAX_FILES files or INBOX_MAX_BYTES
// bytes, and each removal is counted in INBOX_DROPPED_FILE. A failure here never loses the turn
// just saved.
const INBOX_CAP = `const capInbox = saved => {
  try {
    const turns = readdirSync(INBOX).filter(name => /^[a-z][a-z0-9]*-(prompt|turn|end)-[\\w.-]+\\.json$/.test(name)).flatMap(name => {
      try {
        const stat = statSync(join(INBOX, name))
        return stat.isFile() ? [{ name, size: stat.size, at: stat.mtimeMs }] : []
      } catch { return [] }
    }).sort((a, b) => a.at - b.at)
    let files = turns.length, bytes = turns.reduce((sum, one) => sum + one.size, 0), removed = 0
    for (const one of turns) {
      if (files <= ${INBOX_MAX_FILES} && bytes <= ${INBOX_MAX_BYTES}) break
      if (one.name === saved) continue
      try { unlinkSync(join(INBOX, one.name)); removed += 1 } catch {}
      files -= 1; bytes -= one.size
    }
    if (removed === 0) return
    const log = join(INBOX, '${INBOX_DROPPED_FILE}')
    appendFileSync(log, new Date().toISOString().slice(0, 19) + 'Z ' + removed + ' cap\\n')
    // A plugin keeps one process id for hours: each fold's copy is named for its time as well, so a
    // copy an earlier fold of this process kept is never written over and is claimed like any other.
    const aside = log + '.' + process.pid + String(Date.now())
    // Claim only old, unclaimed copies left by a stopped writer. One that cannot be added back goes
    // back under its own name, for the next writer to claim.
    for (const name of readdirSync(INBOX)) {
      try {
        const copy = join(INBOX, name)
        if (copy === aside || !/${INBOX_DROPPED_COPY}/.test(name)) continue
        const stat = statSync(copy)
        if (!stat.isFile() || stat.mtimeMs >= Date.now() - ${INBOX_DROPPED_STALE_MINUTES * 60000}) continue
        const claimed = copy + '.' + process.pid
        renameSync(copy, claimed)
        try {
          appendFileSync(log, readFileSync(claimed, 'utf8'))
        } catch {
          renameSync(claimed, copy)
          continue
        }
        unlinkSync(claimed)
      } catch {}
    }
    // Fold counts by UTC day and reason, keeping ${INBOX_DROPPED_KEEP_DAYS} days back.
    if (statSync(log).size > ${INBOX_DROPPED_FOLD_BYTES}) {
      renameSync(log, aside)
      const cutoff = new Date(Date.now() - ${INBOX_DROPPED_KEEP_DAYS} * 86400000).toISOString().slice(0, 10)
      const counts = new Map()
      for (const line of readFileSync(aside, 'utf8').split('\\n')) {
        const match = /^(\\d{4}-\\d\\d-\\d\\d)T\\d\\d:\\d\\d:\\d\\dZ (\\d+) (age|cap)\\r?$/.exec(line)
        if (match === null || match[1] < cutoff) continue
        const key = match[1] + ' ' + match[3]
        counts.set(key, (counts.get(key) || 0) + Number(match[2]))
      }
      const folded = [...counts.keys()].sort().map(key => key.slice(0, 10) + 'T00:00:00Z ' + counts.get(key) + ' ' + key.slice(11) + '\\n').join('')
      appendFileSync(log, folded)
      unlinkSync(aside)
    }
  } catch {}
}
`

export { reporterSh, reporterPs1 } from './hook-reporters'

export const shellQuote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`

export const psQuote = (text: string): string => `'${text.replace(/'/g, "''")}'`

// The command line a hook runs for one agent and event. When the script is gone (the
// person deleted ~/.claude, or uninstalled without `/progress connect remove`), sh exits 2,
// which Gemini CLI, Codex, Grok Build and Muse Code read as "block" and run the agent
// again, for ever; `|| true` keeps it at 0. PowerShell exits 64 for a missing file, which
// they only warn about.
export const reportCommand = (script: string, agent: string, event: 'prompt' | 'turn' | 'end', isWindows: boolean): string =>
  isWindows
    ? `powershell -NoProfile -ExecutionPolicy Bypass -File "${script}" ${agent} ${event}`
    : `sh ${shellQuote(script)} ${agent} ${event} || true`

// A hook command this plugin wrote: it runs the reporter script by its path, so a person's
// own `my-progress-report.sh` is not taken for ours.
const OURS = /(?:^|[\\/'"\s])progress-report\.(?:sh|ps1)(?:\\?['"])?(?:\s|$)/

// Whether a config already runs our reporter, whatever else taking our hooks out would tidy.
export const hasOurHook = (text: string): boolean => OURS.test(text)
const isOurs = (command: string): boolean => OURS.test(command)

// Whether the computer is Windows: Windows sets OS=Windows_NT in every shell (Git Bash too),
// and a path on a drive letter says so even when written with forward slashes
// (`C:/Users/me/progress.md`). Backslashes alone are no sign either way.
export const isWindowsHost = (os: string | undefined, path: string): boolean => os === 'Windows_NT' || /^[A-Za-z]:[\\/]/.test(path)

type Json = Record<string, unknown>

const isRecord = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value)

const commandOf = (entry: unknown): string => {
  if (!isRecord(entry)) return ''
  if (typeof entry.command === 'string') return entry.command
  if (Array.isArray(entry.command)) return entry.command.join(' ')

  return ''
}

// Hooks grouped the way Claude Code writes them (Codex, Gemini CLI, Grok Build and Muse
// Code take the same shape): `hooks.<Event>` is a list of `{ matcher?, hooks: [{ type,
// command }] }`. Ours, one command or several run in their order, replaces every earlier one of ours, in
// the place of the first; everything else stays. What is ours is the reporter's name unless the caller says
// otherwise (`owns`, Codex's, #1838).
export const withGroupedHook = (config: Json, event: string, command: string | readonly string[], extra: Json | ((command: string) => Json) = {}, owns: (command: string) => boolean = isOurs): Json => {
  const hooks = isRecord(config.hooks) ? config.hooks : {}
  const groups = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : []
  const ours = { hooks: (typeof command === 'string' ? [command] : command).map(one => {
    const fields = typeof extra === 'function' ? extra(one) : extra
    return { ...(typeof fields.name === 'string' ? { name: fields.name } : {}), type: 'command', command: one, ...fields }
  }) }
  let placed = false
  const kept = groups.flatMap(group => {
    if (!isRecord(group) || !Array.isArray(group.hooks)) return [group]
    const previous = group.hooks
    const entries: unknown[] = []
    for (const entry of previous) {
      if (!owns(commandOf(entry))) entries.push(entry)
      else if (!placed) { entries.push(...ours.hooks); placed = true }
    }
    return entries.length === previous.length && entries.every((entry, index) => entry === previous[index]) ? [group] : entries.length === 0 ? [] : [{ ...group, hooks: entries }]
  })

  return { ...config, hooks: { ...hooks, [event]: placed ? kept : [...kept, ours] } }
}

// Cursor's shape: `{ version: 1, hooks: { <event>: [{ command }] } }`.
export const withFlatHook = (config: Json, event: string, command: string, extra: Json = {}): Json => {
  const hooks = isRecord(config.hooks) ? config.hooks : {}
  const list = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : []
  const kept = list.filter(one => !OURS.test(commandOf(one)))

  return { version: 1, ...config, hooks: { ...hooks, [event]: [...kept, { command, ...extra }] } }
}

// Every hook of ours taken out, in either shape; an event left empty goes too.
export const withoutOurHooks = (config: Json, owns: (command: string) => boolean = isOurs): Json => {
  if (!isRecord(config.hooks)) return config
  const hooks: Json = {}
  for (const [event, value] of Object.entries(config.hooks)) {
    if (!Array.isArray(value)) {
      hooks[event] = value
      continue
    }
    const kept = value
      .map(entry => {
        if (isRecord(entry) && Array.isArray(entry.hooks)) {
          const inner = entry.hooks.filter(one => !owns(commandOf(one)))
          return inner.length === 0 ? null : { ...entry, hooks: inner }
        }
        return owns(commandOf(entry)) ? null : entry
      })
      .filter(entry => entry !== null)
    if (kept.length > 0) hooks[event] = kept
  }

  return { ...config, hooks }
}

// A number's significant digits, without sign, point, exponent or the zeros around them.
const digitsOf = (number: string): string => number.replace(/[eE].*$/, '').replace(/[-.]/g, '').replace(/^0+/, '').replace(/0+$/, '')

// A number JSON.parse cannot hold as written: an integer past 2^53 (a Discord or Telegram
// id), one past a double's range (1e400, 1e-400), or more digits than a double keeps.
// Written back, it would come out as a different number: the digits a double prints for
// itself are not the ones written.
const losesNumbers = (text: string): boolean =>
  (text.replace(/"(?:[^"\\]|\\.)*"/g, '""').match(/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g) ?? []).some(literal => {
    const value = Number(literal)
    return !Number.isFinite(value) || digitsOf(value.toExponential()) !== digitsOf(literal)
  })

// A config file read as JSON: `{}` when it is missing or empty, null when it holds
// something that is not a JSON object (comments, a typo) or a number it would change, which
// is then left alone.
export const readConfig = (text: string): Json | null => {
  if (text.trim() === '') return {}
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) && !losesNumbers(text) ? parsed : null
  } catch {
    return null
  }
}

// The config written back, or the text as it was when nothing in it changed, so a file the
// person or the agent formats its own way is not rewritten (and announced) at every start.
const writeChanged = (text: string, before: Json, after: Json): string =>
  JSON.stringify(after) === JSON.stringify(before) ? text : writeConfig(after)

export const writeConfig = (config: Json): string => `${JSON.stringify(config, null, 2)}\n`

// The section setup --agents puts in an agent's instruction file, under the plugin's name or
// the one it had before (claude-progress-pane). A hook replaces it, so the agent's work does
// not show twice.
const SECTION = /\n*<!-- (agent-board|claude-progress-pane):start -->[\s\S]*?<!-- \1:end -->\n*/g

export const withoutSection = (text: string): string => {
  const after = text.replace(SECTION, '\n')

  return after === text ? text : after.replace(/^\n+/, '')
}

// Where each agent keeps what `/progress connect` changes, and how. `dir` says the agent is
// installed (its folder under the home directory); `edit` turns the file's text into the
// new text, or null when the file cannot be read as JSON and is left alone.
// `node` and `progress` build Antigravity's commands; only a connect that writes them passes them.
export type ConnectContext = { home: string; sep: string; isWindows: boolean; script: string; inbox: string; codexHome: string; grokHome: string; hermesHome: string; openclawHome: string; opencodeHome?: string; board?: string; node?: string; antigravityNode?: string; progress?: string; previousProgress?: string; codexCommands?: readonly string[]; s?: Strings }

export type AgentHook = {
  agent: string
  // '' for a file that only shows the board (a board command, the shared skill): it is
  // written, but connecting an agent means its turns reach the board, so it is never named.
  label: string
  dir: string
  // Any of these says the agent is installed, when there is more than one place to look.
  dirs?: string[]
  file: string
  // Where setup keeps its hook, when that isn't `file`.
  setupFile?: string
  // The file an earlier name of the plugin wrote instead, taken away when connecting or removing.
  old?: string
  generated?: boolean
  edit: (text: string, remove: boolean, previous?: string) => string | null | typeof DELETE | typeof COLLISION
  // Whether the config text holds a hook of ours, read as data, where the file name alone does not say (Codex's, #1838).
  has?: (text: string) => boolean
}

// What `edit` answers for a file of ours that removing takes away whole.
export const DELETE = Symbol('delete')
export const COLLISION = Symbol('collision')

// Whole generated files are replaced only when their exact bytes are known. The stored
// previous output permits upgrades; legacy templates (a list, or a check such as
// `isReleased`) permit adoption before that record existed. A familiar path or a copied
// header is not ownership of the rest of a file.
export const generatedFile = (content: string, legacy: readonly string[] | ((text: string) => boolean) = []): AgentHook['edit'] => (text, remove, previous) => {
  const isKnown = (): boolean => (typeof legacy === 'function' ? legacy(text) : legacy.includes(text))
  if (text !== '' && text !== content && text !== previous && !isKnown()) return COLLISION

  return remove ? (text === '' ? null : DELETE) : content
}

const join = (ctx: ConnectContext, ...parts: string[]): string => [ctx.home, ...parts].join(ctx.sep)

// Other tools (Orca among them) put hooks in ~/.grok/hooks for a Grok Build that may never
// be installed, so the folder alone is no sign of it: Grok's own config or sessions are.
const grokSigns = (ctx: ConnectContext): string[] => ['config.toml', 'sessions', '.metadata_version', 'agent_id'].map(name => [ctx.grokHome, name].join(ctx.sep))

// The Antigravity app and `agy` each leave a folder of their own; both read ~/.gemini/config.
const antigravitySigns = (ctx: ConnectContext): string[] => ['antigravity', 'antigravity-cli', 'antigravity-ide'].map(name => join(ctx, '.gemini', name))

// Antigravity's definition of ours in ~/.gemini/config/hooks.json, and the hook worker its
// commands run, next to the reporter. The installer's are agent-board-local and
// agent-board-hook.mjs, so the two never take each other's (#285).
export const ANTIGRAVITY_HOOK = 'agent-board'
const INSTALLER_ANTIGRAVITY_HOOK = 'agent-board-local'
export const HOOK_WORKER = 'progress-hook.mjs'
export const SETUP_HOOK_WORKER = 'agent-board-hook.mjs'
// How many Codex hooks files the connect record holds, and how many worker commands per file. The connect never drops a
// command still installed to make room: past the limit it leaves Codex out and says so.
export const CODEX_RECORD_LIMIT = 64

export const hasAntigravityHook = (text: string): boolean => {
  const config = readConfig(text)
  return config !== null && Object.hasOwn(config, ANTIGRAVITY_HOOK)
}

// setup-agent's own Antigravity hooks, which the connect leaves to report alone.
export const hasInstallerAntigravityHook = (text: string): boolean => {
  const config = readConfig(text)
  return config !== null && Object.hasOwn(config, INSTALLER_ANTIGRAVITY_HOOK)
}

const jsonEdit =
  (add: (config: Json) => Json, preservePositions = false) =>
  (text: string, remove: boolean): string | null => {
    const config = readConfig(text)
    if (config === null) return null
    return writeChanged(text, config, remove ? withoutOurHooks(config) : add(preservePositions ? config : withoutOurHooks(config)))
  }

// Hermes Agent keeps its hooks in YAML: `hooks.<event>` is a list of `{ command, timeout }`.
// With no YAML parser here, ours go in as one flow-style line each, found again by the
// reporter script's name, and a `hooks:` written in a shape this cannot follow (flow style)
// is left alone. The empty map `hooks: {}` is the one flow-style value it can follow: Hermes
// writes that into a new config.yaml, and it holds nothing to keep.
// A comment runs to the line end, a Windows `\r` included.
const HERMES_KEY = /^\s+(?:pre_llm_call|post_llm_call|post_tool_call|on_session_start|on_session_end|on_session_finalize)\s*:\s*(?:#[^\n]*)?$/
const TOP_HOOKS = /^hooks\s*:\s*(?:#[^\n]*)?$/
const EMPTY_HOOKS = /^hooks\s*:\s*\{\s*\}\s*(?:#[^\n]*)?$/

const indentOf = (line: string): number => line.length - line.trimStart().length

const isContent = (line: string): boolean => line.trim() !== '' && !line.trimStart().startsWith('#')
const isHermesItem = (line: string): boolean => /^-(?:\s|$)/.test(line.trimStart())

// A block scalar that keeps its final line breaks (`|+`, `>+`) owns the blank lines after its
// text: they are part of the person's setting, not a separator ours may add or take away.
const BLOCK_SCALAR = /(?:^[ \t]*-|:)(?:[ \t]+[!&]\S*)*[ \t]+[|>]([1-9+-]{0,2})[ \t]*(?:#.*)?\r?$/
// Inside a block, a line that looks like a header (`example: |-`) is only text, so the outermost
// header above decides.
const isKeptBlankAt = (lines: readonly string[], at: number): boolean => {
  let inner = Infinity
  let chomping: string | undefined
  for (let index = at - 1; index >= 0 && inner > 0; index -= 1) {
    const line = lines[index] ?? ''
    if (!isContent(line) || indentOf(line) >= inner) continue
    chomping = BLOCK_SCALAR.exec(line)?.[1] ?? chomping
    inner = indentOf(line)
  }
  return chomping?.includes('+') === true
}

// Whether the key on line `at` has anything under it (YAML lets a list sit at the key's own
// indent).
const hasChildren = (lines: string[], at: number): boolean => {
  const indent = indentOf(lines[at] ?? '')
  const next = lines.slice(at + 1).find(isContent)
  if (next === undefined) return false

  return indentOf(next) > indent || (indentOf(next) === indent && isHermesItem(next))
}

// Adding ours again keeps a `hooks:` that only held ours, so they go back where they were
// rather than to the end of the file.
// Our list items, each with the lines that continue it: a YAML dumper (Hermes' own setup,
// or a person tidying the file) writes our flow-style item in block style, its timeout on a
// line of its own. A comment or another line that names the script is no item of ours.
// The legacy connector recognizes its reporter; independent setup has an exact install record.
const hermesItems = (lines: readonly string[], owns: RegExp = OURS): Array<[number, number]> => {
  const items: Array<[number, number]> = []
  lines.forEach((line, at) => {
    if (!line.trimStart().startsWith('- ')) return
    const indent = indentOf(line)
    let end = at + 1
    while (end < lines.length && isContent(lines[end] ?? '') && indentOf(lines[end] ?? '') > indent) end += 1
    if (owns.test(lines.slice(at, end).filter(isContent).join('\n'))) items.push([at, end])
  })

  return items
}

const stripHermesHooks = (text: string, isKeepingTop: boolean, owns: RegExp = OURS): string => {
  const lines = text.split('\n')
  const drop = new Set<number>()
  for (const [start, end] of hermesItems(lines, owns)) for (let index = start; index < end; index += 1) drop.add(index)
  const kept = lines.filter((_, at) => !drop.has(at))
  if (kept.length === lines.length) return text
  const keys = kept.filter((line, at) => !(HERMES_KEY.test(line) && !hasChildren(kept, at)))
  const rest = isKeepingTop ? keys : keys.filter((line, at) => !(TOP_HOOKS.test(line) && !hasChildren(keys, at)))

  return `${rest.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n+$/, '')}\n`.replace(/^\n$/, '')
}

export const withoutHermesHooks = (text: string, owns: RegExp = OURS): string => stripHermesHooks(text, false, owns)

type HermesEvents = Array<[string, string, string?]>
// An option name may be quoted, as HERMES_OPTION reads it, so the same values written that way still count (#1314).
const hermesHasTimeout = (item: string): boolean => [...item.matchAll(/(?:^|[,{\n])\s*(?:timeout|"timeout"|'timeout')\s*:\s*(\d+)/g)].some(match => Number(match[1]) >= hostHookTimeout('hermes'))
const hermesHasMatcher = (item: string, expected: string | undefined): boolean => {
  if (expected === undefined) return true
  const match = /(?:^|[,{\n])\s*(?:matcher|"matcher"|'matcher')\s*:\s*(?:"([^"]*)"|'([^']*)'|([^,\s}#]+))/.exec(item)
  return (match?.[1] ?? match?.[2] ?? match?.[3]) === expected
}

export const withHermesHooks = (text: string, events: HermesEvents, owns: RegExp = OURS): string | null => {
  // Ours all there already, in whatever style Hermes last wrote them: nothing to change, so
  // a session start neither rewrites the file nor says it connected Hermes again.
  const lines0 = text.split('\n')
  const items = hermesItems(lines0, owns).map(([start, end]) => lines0.slice(start, end).join('\n'))
  // A dumper folds a long command onto the next line at a space (PyYAML at 80 columns, the
  // way Hermes saves config.yaml, splits the Windows command), so a run of spaces and line
  // breaks counts as one space.
  const flat = (one: string): string => one.replace(/\s+/g, ' ')
  const isItemOf = (item: string, command: string): boolean =>
    [command, JSON.stringify(command), `'${command.replace(/'/g, "''")}'`].some(form => flat(item).includes(flat(form)))
  if (items.length === events.length && events.every(([, command, matcher]) => items.some(item => isItemOf(item, command) && hermesHasTimeout(item) && hermesHasMatcher(item, matcher)))) return text
  return addHermesHooks(stripHermesHooks(text, true, owns), events, text.includes('\r\n'))
}

const addHermesHooks = (base: string, events: HermesEvents, isCrLf: boolean): string | null => {
  const item = (command: string, matcher?: string): string => `- {command: ${JSON.stringify(command)}, timeout: ${hostHookTimeout('hermes')}${matcher === undefined ? '' : `, matcher: ${matcher === 'todo' ? matcher : JSON.stringify(matcher)}`}}`
  // Lines of ours end the way the file's own lines do.
  const eol = isCrLf ? '\r' : ''
  // An empty `hooks: {}` becomes a bare `hooks:` that ours go under.
  const lines = base
    .replace(/\n+$/, '')
    .split('\n')
    .map(line => (EMPTY_HOOKS.test(line) ? `${line.replace(/\{\s*\}\s*/, '').replace(/\s+(#|\r|$)/, ' $1').trimEnd()}${line.endsWith('\r') ? '\r' : ''}` : line))
  const at = lines.findIndex(line => /^hooks\s*:/.test(line))
  if (at === -1) {
    const added = ['hooks:', ...events.flatMap(([event, command, matcher]) => [`  ${event}:`, `    ${item(command, matcher)}`])].join(`${eol}\n`)
    if (base.trim() === '') return `${added}${eol}\n`
    // After a `|+` block at the end, its blank lines stay as they are and no separator is added.
    if (isKeptBlankAt(base.split('\n'), base.split('\n').length)) return `${base.endsWith('\n') ? base : `${base}${eol}\n`}${added}${eol}\n`
    return `${base.replace(/(?:\r?\n)+$/, '')}${eol}\n${eol}\n${added}${eol}\n`
  }
  if (!TOP_HOOKS.test(lines[at] ?? '')) return null
  let end = lines.findIndex((line, index) => index > at && isContent(line) && indentOf(line) === 0)
  if (end === -1) end = lines.length
  let insert = end
  while (insert - 1 > at && !isContent(lines[insert - 1] ?? '')) insert -= 1
  const firstChild = lines.slice(at + 1, end).find(isContent)
  const indent = firstChild === undefined ? 2 : indentOf(firstChild)
  for (const [event, command, matcher] of events) {
    const key = lines.findIndex((line, index) => index > at && index < end && indentOf(line) === indent && new RegExp(`^\\s*${event}\\s*:`).test(line))
    if (key === -1) {
      lines.splice(insert, 0, `${' '.repeat(indent)}${event}:${eol}`, `${' '.repeat(indent + 2)}${item(command, matcher)}${eol}`)
      insert += 2
      end += 2
      continue
    }
    const after = (lines[key] ?? '').replace(/^[^:]*:/, '').trim()
    if (after !== '' && !after.startsWith('#')) return null
    const next = lines.slice(key + 1, end).find(isContent)
    const nested = next !== undefined && (indentOf(next) > indent || (indentOf(next) === indent && isHermesItem(next)))
    lines.splice(key + 1, 0, `${' '.repeat(nested && next !== undefined ? indentOf(next) : indent + 2)}${item(command, matcher)}${eol}`)
    if (key < insert) insert += 1
    end += 1
  }

  return `${lines.join('\n')}\n`
}

const foldHermesQuoted = (word: string): string => word.replace(/\r?\n[ \t]+/g, ' ')
const HERMES_COMMAND = /^(?:command|"command"|'command')[ \t]*:[ \t]*/
const HERMES_OPTION = /^(?:"(timeout|matcher)"|'(timeout|matcher)'|(timeout|matcher))[ \t]*:[ \t]*("(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[\w.-]+)[ \t]*(?:#[^\r\n]*)?$/

// An edited hook may share an anchor with another entry. Remove only the simple item shape we
// write, so a successful removal cannot strand an alias elsewhere in the config. Its options by
// name, values unquoted; undefined when the item is not that shape.
const hermesOptionsOf = (options: readonly string[]): ReadonlyMap<string, string> | undefined => {
  const seen = new Map<string, string>()
  for (const option of options.filter(isContent)) {
    const match = HERMES_OPTION.exec(option.trim())
    const key = match?.[1] ?? match?.[2] ?? match?.[3]
    const value = match?.[4] ?? ''
    if (key === undefined || seen.has(key) || (key === 'timeout' && !/^\d+$/.test(value))) return undefined
    let text = value
    if (value.startsWith("'")) text = value.slice(1, -1).replace(/''/g, "'")
    else if (value.startsWith('"')) { try { text = JSON.parse(value) as string } catch {} }
    seen.set(key, text)
  }
  return seen
}

// Exactly the options this release writes for an event: its timeout, and its matcher when it has one. The
// timeout is compared as text: Hermes reads `010` as 8 (a leading zero is octal to PyYAML), not 10.
const isReleaseHermesOptions = (options: ReadonlyMap<string, string> | undefined, matcher: string | undefined): boolean =>
  options !== undefined && options.size === (matcher === undefined ? 1 : 2) &&
  options.get('timeout') === String(hostHookTimeout('hermes')) && (matcher === undefined || options.get('matcher') === matcher)

type HermesSetupItem = { command: string; isSimple: boolean; options?: ReadonlyMap<string, string> }

// Decode identity separately from whether the item can be removed. A command written with YAML
// escapes still belongs to its install record even when an anchor or alias prevents editing it.
const hermesSetupItemOf = (lines: readonly string[]): HermesSetupItem | undefined => {
  const first = lines[0]
  if (first === undefined) return undefined
  const lead = first.trimStart().slice(1).trimStart()
  if (/^[&*]/.test(lead)) return undefined
  const isFlow = lead.startsWith('{')
  const propertyIndent = !isContent(lead) ? indentOf(lines.slice(1).find(isContent) ?? '') : first.indexOf(lead)
  const keys = lines.flatMap((line, i) => i > 0 && indentOf(line) === propertyIndent &&
    HERMES_COMMAND.test(line.trimStart()) ? [i] : [])
  const at = isFlow || HERMES_COMMAND.test(lead) ? 0 : keys[0]
  if (at === undefined || (!isFlow && keys.length > (at === 0 ? 0 : 1))) return undefined
  const field = at === 0 ? lead.replace(/^\{\s*/, '') : (lines[at] ?? '').trimStart()
  const prefix = HERMES_COMMAND.exec(field)
  if (prefix === null) return undefined
  const words = [field.slice(prefix[0].length), ...lines.slice(at + 1)]
  const rest = words.join('\n')
  const quoted = /^(?:"(?:\\[\s\S]|[^"\\])*"|'(?:''|[^'])*')/.exec(rest)?.[0]
  // A person's command may be an ordinary unquoted YAML scalar. Do not mistake an anchor, tag,
  // block scalar, or other structural syntax for one.
  const plain = isFlow ? /^[\w./~$][^,{}\r\n]*/ : /^[\w./~$][^\r\n]*/
  let scalar = quoted ?? plain.exec(rest)?.[0]
  if (scalar === undefined) return undefined
  if (quoted === undefined && !isFlow && !/[ \t]+#/.test(scalar)) {
    // Hermes can fold a long plain command onto more-indented lines. The next option is back
    // at the command's property indentation; only fold words that belong to the scalar.
    let end = 1
    for (const line of words.slice(1)) {
      if (!isContent(line) || indentOf(line) <= propertyIndent) break
      if (/:[ \t]/.test(line)) return undefined
      end += 1
      if (/[ \t]+#/.test(line)) break
    }
    if (end > 1) scalar = words.slice(0, end).join('\n').trimEnd()
  }
  if (/\r?\n[ \t]*\r?\n/.test(scalar)) return undefined
  const word = foldHermesQuoted(scalar)
  if (/[\r\n]/.test(word)) return undefined
  let command: string
  if (quoted === undefined) command = word.replace(/[ \t]+#.*$/, '').trimEnd()
  else if (word.startsWith("'")) command = word.slice(1, -1).replace(/''/g, "'")
  else {
    try { command = JSON.parse(word) as string } catch {
      const decoded = yamlDoubleQuoted(scalar, true)
      if (decoded === undefined) return undefined
      command = decoded
    }
  }
  const after = rest.slice(scalar.length)
  if (isFlow) {
    const closing = /^[ \t]*((?:,[^}\r\n]*)?)\}[ \t]*(?:#[^\r\n]*)?\r?(?:\n|$)/.exec(after)
    const options = closing === null ? undefined : hermesOptionsOf((closing[1] ?? '').split(',').slice(1))
    const isSimple = options !== undefined && !after.slice((closing?.[0] ?? '').length).split('\n').some(isContent)
    return { command, isSimple, ...(options === undefined ? {} : { options }) }
  }
  const ending = /^[ \t]*(?:#[^\r\n]*)?\r?(?:\n|$)/.exec(after)
  const preceding = at === 0 ? [] : [lead, ...lines.slice(1, at)]
  const options = ending === null ? undefined : hermesOptionsOf([...preceding, ...after.slice(ending[0].length).split('\n')])
  return { command, isSimple: options !== undefined, ...(options === undefined ? {} : { options }) }
}

// isComplete: every hook the install record names is still in the config. missing: the recorded events with no entry
// left, neither the board's nor one the person changed. refused: the recorded events whose entry the person changed.
type HermesSetupEdit = { text: string; hasOwned: boolean; isComplete: boolean; missing: readonly string[]; refused: readonly string[] }

// Only the top-level hooks map and the recorded event/command pair can identify a setup entry.
// Ambiguous copies are left alone rather than claiming both. keepsEdits (an update): when the file must
// be written, each of the board's own entries whose options are not exactly what this release writes
// (a timeout or matcher the person changed, added or removed) is refused by its event, as an edited JSON
// hook group is, so the rewrite never sets one back without a word (#1314). keyOf compares a recorded
// command with the config's, so one written under another Node still counts (#1202).
export const editHermesSetup = (text: string, events: HermesEvents, recorded: ReadonlyMap<string, string | readonly string[]>, isRemoving: boolean, keepsEdits = false, keyOf: (command: string) => string = command => command): HermesSetupEdit | null => {
  const lines = text.split('\n')
  const tops = lines.flatMap((line, at) => /^(?:hooks|"hooks"|'hooks')\s*:/.test(line) ? [at] : [])
  const top = tops[0]
  if (tops.length > 1 || (top !== undefined && !TOP_HOOKS.test(lines[top] ?? '') && !EMPTY_HOOKS.test(lines[top] ?? ''))) return null
  const desired = new Map(events.map(([event, command, matcher]) => [event, { command, matcher }]))
  const seen = new Set<string>()
  const owned = new Map<string, { command: string; item: string }>()
  const edited = new Set<string>()
  const unrecognized = new Set<string>()
  const refused = new Set<string>()
  const drop = new Set<number>()
  if (top !== undefined) {
    const stop = lines.findIndex((line, at) => at > top && isContent(line) && indentOf(line) === 0)
    const end = stop === -1 ? lines.length : stop
    const content = lines.slice(top + 1, end).find(isContent)
    const indent = content === undefined ? 2 : indentOf(content)
    const keys = lines.flatMap((line, at) => at > top && at < end && isContent(line) &&
      indentOf(line) === indent && !isHermesItem(line) ? [at] : [])
    for (const [index, key] of keys.entries()) {
      const header = lines[key] ?? ''
      const name = /^\s*(?:"([a-z_]+)"|'([a-z_]+)'|([a-z_]+))\s*:/.exec(header)
      const event = name?.[1] ?? name?.[2] ?? name?.[3]
      if (event === undefined || (!recorded.has(event) && (isRemoving || !desired.has(event)))) continue
      if (seen.has(event) || !HERMES_KEY.test(header)) return null
      seen.add(event)
      const last = keys[index + 1] ?? end
      const members = lines.slice(key + 1, last)
      const children = members.find(isContent)
      if (children === undefined) continue
      const itemIndent = indentOf(children)
      if (members.some(line => isContent(line) && (indentOf(line) < itemIndent || indentOf(line) === itemIndent && !isHermesItem(line)))) return null
      const items = members.flatMap((line, at) => indentOf(line) === itemIndent && isHermesItem(line) ? [key + 1 + at] : [])
      const previous = recorded.get(event)
      const wanted = isRemoving ? undefined : desired.get(event)?.command
      for (const [itemIndex, start] of items.entries()) {
        const after = items[itemIndex + 1] ?? last
        const parts = lines.slice(start, after)
        const parsed = hermesSetupItemOf(parts)
        // Even when one item matches, another unreadable item can hide a duplicate. Leave the
        // whole config and install record alone until every item in this event is understood.
        if (parsed?.isSimple !== true) return null
        const { command } = parsed
        const item = parts.join('\n')
        const isPrevious = (typeof previous === 'string' ? [previous] : previous ?? []).some(one => keyOf(one) === keyOf(command))
        if (keepsEdits && (isPrevious || command === wanted) && !isReleaseHermesOptions(parsed.options, desired.get(event)?.matcher)) edited.add(event)
        if (!isPrevious) {
          // An entry that already runs this release's command is the board's own (an earlier
          // release wrote the same bytes), even when no install record names it: adopt it
          // instead of refusing the whole file.
          if (command === wanted) {
            if (owned.has(event)) return null
            owned.set(event, { command, item })
            for (let at = start; at < after; at += 1) if (isContent(lines[at] ?? '')) drop.add(at)
            continue
          }
          // Otherwise the entry matches neither the record nor this release's command: it is
          // not the board's. Remember it; the event is refused below only when the board's own
          // entry is gone, not when it sits beside the person's own hook.
          unrecognized.add(event)
          continue
        }
        if (owned.has(event)) return null
        owned.set(event, { command, item })
        for (let at = start; at < after; at += 1) if (isContent(lines[at] ?? '')) drop.add(at)
      }
      if (owned.has(event) && !lines.slice(key + 1, last).some((line, at) => isContent(line) && !drop.has(key + 1 + at))) drop.add(key)
      // The board recorded an entry here, but none of the file's entries is the board's: the
      // person changed the board's entry. Refuse only this event, named by the caller. When the
      // board's entry sits beside the person's own hook, there is nothing to refuse.
      if (!isRemoving && recorded.has(event) && !owned.has(event) && unrecognized.has(event)) refused.add(event)
    }
    if (isRemoving && owned.size > 0 && /^hooks\s*:\s*$/.test(lines[top] ?? '') &&
        !lines.slice(top + 1, end).some((line, at) => isContent(line) && !drop.has(top + 1 + at))) {
      drop.add(top)
      // Adding a new top-level map separates it with one blank line; remove that separator too,
      // unless a `|+` block above owns it.
      if (top > 0 && (lines[top - 1] ?? '').trim() === '' && !isKeptBlankAt(lines, top - 1)) drop.add(top - 1)
    }
  }
  const hasOwned = owned.size > 0
  const isComplete = [...recorded.keys()].every(event => owned.has(event))
  const missing = [...recorded.keys()].filter(event => !owned.has(event) && !refused.has(event))
  if (!isRemoving && events.every(([event, command, matcher]) => {
    const entry = owned.get(event)
    return entry?.command === command && hermesHasTimeout(entry.item) && hermesHasMatcher(entry.item, matcher)
  })) return { text, hasOwned, isComplete, missing, refused: [...refused] }
  for (const event of edited) refused.add(event)
  const kept = lines.filter((_, at) => !drop.has(at)).join('\n')
  const next = isRemoving ? kept : addHermesHooks(kept, events, text.includes('\r\n'))
  return next === null ? null : { text: next, hasOwned, isComplete, missing, refused: [...refused] }
}

export const hermesEvents = (ctx: ConnectContext): HermesEvents => {
  const folder = ctx.script.replace(/[\\/][^\\/]*$/, '')
  const progress = ctx.progress ?? [folder, 'progress.md'].join(ctx.sep)
  const plan = planEvents.hermes!
  const command = hookCommandArgs(ctx.node ?? 'node', ctx.home, 'hermes', [folder, HOOK_WORKER].join(ctx.sep), progress, plan.event)
    .map(word => JSON.stringify(ctx.isWindows ? word.replace(/\\/g, '/') : word)).join(' ')
  return [
    ['post_llm_call', reportCommand(ctx.script, 'hermes', 'turn', ctx.isWindows)],
    ['on_session_finalize', reportCommand(ctx.script, 'hermes', 'end', ctx.isWindows)],
    ['pre_llm_call', reportCommand(ctx.script, 'hermes', 'prompt', ctx.isWindows)],
    ...(ctx.board === undefined ? [] : [[plan.event, command, plan.matcher] as [string, string, string]]),
  ]
}

// The events the connector's Codex worker runs on (#1838): the two a turn starts on, the Stop that reads a
// message's ACK and may hand the next one over, and the session's end. The worker only delivers there (see
// `--deliver-only`): the reporter after it is what writes the block, as before the upgrade, so a session
// has one block, not two.
const CODEX_DELIVERY_EVENTS = ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd'] as const
const CODEX_REPORTERS: Record<string, 'turn' | 'end' | 'prompt'> = { Stop: 'turn', SessionEnd: 'end', UserPromptSubmit: 'prompt' }

// Codex's hooks as the connector writes them beside the board script: per event, the worker command, then the
// reporter where it had one. Codex runs a hook through PowerShell on Windows, here always PowerShell's encoded
// launch, so the command depends on nothing but the paths and the Node, and the trust check before a connect
// (`codexObservation`) writes the same one.
const codexWired = (ctx: ConnectContext): Array<{ event: string; worker: string; commands: string[] }> => {
  const folder = ctx.script.replace(/[\\/][^\\/]*$/, '')
  const progress = ctx.progress ?? [folder, 'progress.md'].join(ctx.sep)
  const worker = [folder, HOOK_WORKER].join(ctx.sep)
  const quote = (value: string): string => {
    if (/["`$%\r\n]/.test(value)) throw new Error('UNSAFE_COMMAND_PATH')
    return `"${value}"`
  }
  const command = (event: string): string => {
    const argv = hookCommandArgs(ctx.node ?? 'node', ctx.home, 'codex', worker, progress, event, undefined, true)
    return ctx.isWindows ? windowsHookCommand(argv, quote) : argv.map(shellQuote).join(' ')
  }
  return CODEX_DELIVERY_EVENTS.map(event => {
    const reporter = CODEX_REPORTERS[event]
    const own = command(event)
    return { event, worker: own, commands: [own, ...(reporter === undefined ? [] : [reportCommand(ctx.script, 'codex', reporter, ctx.isWindows)])] }
  })
}

// The worker commands this connect would write now, none with no board script beside the hooks.
export const codexWorkerCommands = (ctx: ConnectContext): string[] => ctx.board === undefined ? [] : codexWired(ctx).map(one => one.worker)

// What a connect of ours may take for its own in Codex's hooks (#1838): the reporter by its file name, as for every
// agent, and a worker command only if this connector wrote it: it is in the record a connect keeps of them
// (`codexCommands`) or byte-equal to one this connect would write now. A worker is never told by its text, so a
// person's own hook that runs a progress-hook.mjs of theirs, with every one of our flags, stays theirs.
const codexOwns = (ctx: ConnectContext): ((command: string) => boolean) => {
  let now: string[] = []
  try { now = codexWorkerCommands(ctx) } catch {}
  const written = new Set([...(ctx.codexCommands ?? []), ...now])
  return command => OURS.test(command) || written.has(command)
}

const codexHooks = (ctx: ConnectContext): Pick<AgentHook, 'edit' | 'has'> => {
  const turn = reportCommand(ctx.script, 'codex', 'turn', ctx.isWindows)
  const end = reportCommand(ctx.script, 'codex', 'end', ctx.isWindows)
  const prompt = reportCommand(ctx.script, 'codex', 'prompt', ctx.isWindows)
  const timeout = (event: string): Json => ({ timeout: event === 'Stop' ? CODEX_STOP_TIMEOUT / 1000 : hostHookTimeout('codex', event) })
  return {
    // With the board script beside it, the worker runs first on each event so a turn start hands a queued board
    // message over (#1838), and the reporter still runs after it on its three events; without one, the reporter alone.
    edit: (text, remove) => {
      const config = readConfig(text)
      if (config === null) return null
      const owns = codexOwns(ctx)
      const add = (): Json => ctx.board === undefined
        ? withGroupedHook(withGroupedHook(withGroupedHook(config, 'Stop', turn, timeout('Stop')), 'SessionEnd', end, timeout('SessionEnd')), 'UserPromptSubmit', prompt, timeout('UserPromptSubmit'))
        : codexWired(ctx).reduce((next, one) => withGroupedHook(next, one.event, one.commands, command =>
          one.event === 'Stop' && command === one.worker ? { timeout: hostHookTimeout('codex', 'Stop'), statusMessage: CODEX_STOP_STATUS } : timeout(one.event), owns), config)
      return writeChanged(text, config, remove ? withoutOurHooks(config, owns) : add())
    },
    // Read as data: a config that is not JSON falls back to the reporter's name in its text, or, with workers recorded
    // for this file, to true, so a removal still tries it, finds it unreadable and says so instead of skipping it.
    has: text => {
      const config = readConfig(text)
      if (config === null) return (ctx.codexCommands?.length ?? 0) > 0 || hasOurHook(text)
      const owns = codexOwns(ctx)
      return isRecord(config.hooks) && Object.values(config.hooks).some(list => Array.isArray(list) && list.some(entry => isRecord(entry) && Array.isArray(entry.hooks) ? entry.hooks.some(one => owns(commandOf(one))) : owns(commandOf(entry))))
    },
  }
}

export const agentHooks = (ctx: ConnectContext): AgentHook[] => {
  const opencodeHome = ctx.opencodeHome ?? join(ctx, '.config', 'opencode')
  const turn = (agent: string): string => reportCommand(ctx.script, agent, 'turn', ctx.isWindows)
  const end = (agent: string): string => reportCommand(ctx.script, agent, 'end', ctx.isWindows)
  const prompt = (agent: string): string => reportCommand(ctx.script, agent, 'prompt', ctx.isWindows)

  return [
    {
      // Stop carries last_assistant_message; Codex asks the person to approve a new hook in
      // its /hooks before it runs.
      agent: 'codex',
      label: 'Codex',
      dir: ctx.codexHome,
      file: [ctx.codexHome, 'hooks.json'].join(ctx.sep),
      ...codexHooks(ctx),
    },
    {
      // AfterAgent carries prompt and prompt_response. Hooks are on by default; timeout is in ms.
      agent: 'gemini',
      label: 'Gemini CLI',
      dir: join(ctx, '.gemini'),
      file: join(ctx, '.gemini', 'settings.json'),
      edit: jsonEdit(config =>
        withGroupedHook(withGroupedHook(
          withGroupedHook(config, 'AfterAgent', turn('gemini'), { name: 'agent-board', timeout: hostHookTimeout('gemini', 'AfterAgent') }),
          'SessionEnd',
          end('gemini'),
          { name: 'agent-board-end', timeout: hostHookTimeout('gemini', 'SessionEnd') },
        ), 'BeforeAgent', prompt('gemini'), { name: 'agent-board-prompt', timeout: hostHookTimeout('gemini', 'BeforeAgent') }),
      ),
    },
    {
      // afterAgentResponse carries the reply's text; stop carries none, but fires where the
      // CLI skips the other; sessionEnd ends the block.
      agent: 'cursor',
      label: 'Cursor',
      dir: join(ctx, '.cursor'),
      file: join(ctx, '.cursor', 'hooks.json'),
      edit: jsonEdit(config =>
        withFlatHook(withFlatHook(withFlatHook(withFlatHook(config, 'afterAgentResponse', turn('cursor'), { timeout: hostHookTimeout('cursor') }), 'stop', turn('cursor'), { timeout: hostHookTimeout('cursor') }), 'sessionEnd', end('cursor'), { timeout: hostHookTimeout('cursor') }), 'beforeSubmitPrompt', prompt('cursor'), { timeout: hostHookTimeout('cursor') }),
      ),
    },
    {
      // A file of its own in ~/.grok/hooks; Stop carries lastAssistantMessage. Timeout in s: on
      // Windows PowerShell alone takes most of a second to start, so the end hook gets 5.
      agent: 'grok',
      label: 'Grok Build',
      dir: ctx.grokHome,
      dirs: grokSigns(ctx),
      file: [ctx.grokHome, 'hooks', 'agent-board.json'].join(ctx.sep),
      setupFile: [ctx.grokHome, 'hooks', 'agent-board-local.json'].join(ctx.sep),
      old: [ctx.grokHome, 'hooks', 'progress-pane.json'].join(ctx.sep),
      generated: true,
      edit: generatedFile(
        writeConfig(withGroupedHook(withGroupedHook(withGroupedHook({}, 'Stop', turn('grok'), { timeout: hostHookTimeout('grok', 'Stop') }), 'SessionEnd', end('grok'), { timeout: hostHookTimeout('grok', 'SessionEnd') }), 'UserPromptSubmit', prompt('grok'), { timeout: hostHookTimeout('grok', 'UserPromptSubmit') })),
        [1, 5].map(timeout => writeConfig(withGroupedHook(withGroupedHook({}, 'Stop', turn('grok'), { timeout: 10 }), 'SessionEnd', end('grok'), { timeout }))),
      ),
    },
    {
      // Muse wants schema_version 1 and no handler keys beyond type, command, timeout. The end
      // hook gets 5 s for the same reason as Grok's.
      agent: 'muse',
      label: 'Muse Code',
      dir: join(ctx, '.config', 'muse'),
      file: join(ctx, '.config', 'muse', 'settings.json'),
      edit: jsonEdit(config =>
        withGroupedHook(withGroupedHook(withGroupedHook({ schema_version: 1, ...config }, 'Stop', turn('muse'), { timeout: hostHookTimeout('muse', 'Stop') }), 'SessionEnd', end('muse'), { timeout: hostHookTimeout('muse', 'SessionEnd') }), 'UserPromptSubmit', prompt('muse'), { timeout: hostHookTimeout('muse', 'UserPromptSubmit') }),
      ),
    },
    {
      // post_llm_call carries the turn's words under `extra`. Its on_session_end fires after
      // every turn, so the end is on_session_finalize. Hermes asks once before it runs a new
      // hook (or takes --accept-hooks). Timeout in s.
      agent: 'hermes',
      label: 'Hermes Agent',
      dir: ctx.hermesHome,
      file: [ctx.hermesHome, 'config.yaml'].join(ctx.sep),
      edit: (text, remove) => {
        const origins = [ctx]
        // Only the connection's recorded old path qualifies for a data-folder migration.
        if (ctx.previousProgress !== undefined) {
          const folder = ctx.previousProgress.replace(/[\\/][^\\/]*$/, '')
          origins.push({ ...ctx, script: [folder, `progress-report.${ctx.isWindows ? 'ps1' : 'sh'}`].join(ctx.sep), progress: ctx.previousProgress })
        }
        const recorded = new Map<string, string[]>()
        for (const origin of origins) for (const [event, command] of hermesEvents(origin)) {
          // Older POSIX reporters omitted the shell failure guard; their exact path still matches.
          recorded.set(event, [...(recorded.get(event) ?? []), command, command.replace(/ \|\| true$/, '')])
        }
        // The plan hook names the Node that ran the connect, and its bootstrap and hook version
        // change with releases. Our worker, event, agent and progress file still mark it as ours,
        // so a connect or removal under another Node finds the hook an earlier one wrote.
        // Only a command whose words have the plan hook's shape is read this way; a reporter
        // command is compared whole.
        const keyOf = (command: string): string => {
          const quoted = command.match(/"(?:\\.|[^"\\])*"/g) ?? []
          if (quoted.join(' ') !== command) return command
          let words: string[]
          try { words = quoted.map(word => JSON.parse(word) as string) } catch { return command }
          const isPlan = words[1] === '--input-type=commonjs' && words[2] === '-e' &&
            /^eval\(Buffer\.from\('[A-Za-z0-9+/]*={0,2}','base64'\)\.toString\('utf8'\)\)$/.test(words[3] ?? '') &&
            words[5] === '--hook-version' && /^\d+$/.test(words[6] ?? '')
          return isPlan ? JSON.stringify(words.map((word, at) => at === 0 || at === 3 || at === 6 ? '' : word)) : command
        }
        return editHermesSetup(text, hermesEvents(ctx), recorded, remove, false, keyOf)?.text ?? null
      },
    },
    {
      // OpenClaw takes plugins, not commands. A standalone file goes in plugins.load.paths and
      // takes its file name as its id; it must come before the config entry that loads it.
      agent: 'openclaw',
      label: 'OpenClaw',
      dir: ctx.openclawHome,
      file: [ctx.openclawHome, OPENCLAW_FILE].join(ctx.sep),
      generated: true,
      edit: generatedFile(openclawPlugin(ctx), boardPromptVariants([openclawPlugin(ctx), openclawPlugin(ctx, false), openclawPlugin(ctx, true, true, false), openclawPlugin(ctx, true, true, true, false), openclawPlugin(ctx, true, true, false, false), legacyOpenClawPlugin(ctx), legacyOpenClawPlugin(ctx, false), legacyOpenClawPlugin(ctx, true, false)])),
    },
    {
      agent: 'openclaw',
      label: 'OpenClaw',
      dir: ctx.openclawHome,
      file: [ctx.openclawHome, 'openclaw.json'].join(ctx.sep),
      edit: (text, remove) => {
        const config = readConfig(text)
        if (config === null) return null
        const file = [ctx.openclawHome, OPENCLAW_FILE].join(ctx.sep)
        // Nothing of ours to take out: the person's file stays byte for byte.
        if (remove && !hasOpenclawPlugin(config, file)) return text
        return writeChanged(text, config, remove ? withoutOpenclawPlugin(config, file) : withOpenclawPlugin(config, file))
      },
    },
    {
      agent: 'opencode',
      label: 'OpenCode',
      dir: opencodeHome,
      file: [opencodeHome, 'plugin', 'agent-board.js'].join(ctx.sep),
      setupFile: [opencodeHome, 'plugins', 'agent-board-local.js'].join(ctx.sep),
      old: [opencodeHome, 'plugin', 'progress-pane.js'].join(ctx.sep),
      generated: true,
      edit: generatedFile(opencodePlugin(ctx), boardPromptVariants([opencodePlugin(ctx), opencodePlugin(ctx, false), opencodePlugin(ctx, true, true, false), opencodePlugin(ctx, true, true, true, false), opencodePlugin(ctx, true, true, false, false), legacyOpenCodePlugin(ctx), legacyOpenCodePlugin(ctx, false), legacyOpenCodePlugin(ctx, true, false)])),
    },
    {
      // Antigravity groups its events under one named definition. Its commands are the
      // installer's: the hook worker runs the board within Antigravity's limit (#241, #285).
      agent: 'antigravity',
      label: 'Antigravity',
      dir: join(ctx, '.gemini', 'antigravity'),
      dirs: antigravitySigns(ctx),
      file: join(ctx, '.gemini', 'config', 'hooks.json'),
      edit: (text, remove) => {
        const config = readConfig(text)
        if (config === null) return null
        const { [ANTIGRAVITY_HOOK]: _, ...others } = config
        // Where the installer (setup-agent) hooked Antigravity, its hooks report: a second set
        // would report every event twice.
        if (remove || Object.hasOwn(config, INSTALLER_ANTIGRAVITY_HOOK)) return writeChanged(text, config, others)
        const folder = ctx.script.replace(/[\\/][^\\/]*$/, '')
        const progress = ctx.progress ?? [folder, 'progress.md'].join(ctx.sep)
        const command = (event: string, state: string): string =>
          antigravityCommand(hookCommandArgs(ctx.node ?? 'node', ctx.home, 'antigravity', [folder, HOOK_WORKER].join(ctx.sep), progress, event, state), ctx.isWindows, shellQuote, ctx.antigravityNode)
        return writeChanged(text, config, { ...config, [ANTIGRAVITY_HOOK]: antigravityHooks(command) })
      },
    },
    ...boardCommands(ctx),
  ]
}

// OpenCode takes plugins, not commands: this one writes the session's last exchange into the
// inbox when the session goes idle (a subagent's session aside), and an end when it is
// deleted. Every export of a plugin file must be a function.
export const opencodePlugin = (ctx: ConnectContext, withPrompt = true, flagsBoardRequests = true, withTurnKey = withPrompt, flagsDeliveries = flagsBoardRequests): string => `// Written by the Agent Board plugin (/progress connect): reports each finished turn to the Agent Board
// pane.
import { appendFileSync, closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
${hookGuardSource(ctx.home, 'opencode')}

${withPrompt && flagsBoardRequests ? (flagsDeliveries ? DELIVERY_PROMPT_HELPER : BOARD_PROMPT_HELPER) + '\n' : ''}${withTurnKey ? inboxTurnKeySource + '\n' : ''}const INBOX = ${JSON.stringify(ctx.inbox)}

${INBOX_CAP}
const save = (event, payload, current) => {
  let temporary, owned = false
  try {
    current()
    mkdirSync(INBOX, { recursive: true })
    const name = \`opencode-\${event}-\${Date.now()}-\${process.pid}\`
    temporary = join(INBOX, name + '.tmp')
    const output = openSync(temporary, 'wx', 0o600)
    owned = true
    try { writeFileSync(output, JSON.stringify(payload)) }
    finally { closeSync(output) }
    current()
    renameSync(temporary, join(INBOX, name + '.json'))
    owned = false
    capInbox(name + '.json')
  } catch (error) { hookError(error?.message === 'HOOK_TIMEOUT' ? 'REPORTER_TIMEOUT' : 'REPORTER_FAILED') }
  finally { if (owned) { try { unlinkSync(temporary) } catch {} } }
}

const textOf = message =>
  (message?.parts ?? [])
    .filter(part => part.type === 'text' && !part.synthetic && !part.ignored)
    .map(part => part.text)
    .join('\\n')

export const AgentBoard = async ({ client, directory }) => ({
${withPrompt ? `  'chat.message': async ({ sessionID }${flagsBoardRequests || withTurnKey ? ', output' : ''}) => withHook(async current => {
      const session = current(await client.session.get({ path: { id: sessionID } }))
      if (session.error) throw Error('HOST_METADATA_FAILED')
      if (!session.data || session.data.id !== sessionID || session.data.parentID) return
      save('prompt', { session_id: sessionID, cwd: directory${flagsBoardRequests ? ', ...(isBoardRequest(output) ? { board_request: true } : {})' + (flagsDeliveries ? ', ...(!isBoardRequest(output) && isDeliveryRequest(output) ? { delivery_request: true } : {})' : '') : ''}${withTurnKey ? ', turn_key: inboxTurnKey(output?.message?.id)' : ''} }, current)
  }),
` : ''}\
  event: async ({ event }) => withHook(async current => {
      if (event.type === 'session.idle') {
        const id = event.properties.sessionID
        const session = current(await client.session.get({ path: { id } }))
        if (session.error) throw Error('HOST_METADATA_FAILED')
        if (session.data?.parentID) return
        const listed = current(await client.session.messages({ path: { id } }))
        if (listed.error) throw Error('HOST_METADATA_FAILED')
        const messages = listed.data ?? []
        const last = role => [...messages].reverse().find(message => message.info?.role === role)
${withTurnKey ? `        const user = last('user')
        const assistant = last('assistant')
        // A newer user message can arrive before this idle callback reads the exchange.
        const parent = assistant?.info?.parentID
        const key = user?.info?.id === parent ? inboxTurnKey(parent) : undefined
        save('turn', { session_id: id, cwd: directory, prompt: textOf(user), last_assistant_message: textOf(assistant), turn_key: key }, current)
` : `        save('turn', { session_id: id, cwd: directory, prompt: textOf(last('user')), last_assistant_message: textOf(last('assistant')) }, current)
`}\
      } else if (event.type === 'session.deleted') {
        const id = event.properties.info?.id
        if (id) save('end', { session_id: id, cwd: directory }, current)
      }
  }),
})
`

const OPENCLAW_ID = 'agent-board'
const OPENCLAW_FILE = `${OPENCLAW_ID}.mjs`

// The first OpenClaw whose config check takes plugins.entries.<id>.hooks.allowConversationAccess
// (its changelog, #71221). An older one will not start with our entry in its config. Seen live
// on 2026.3.8, which also wants a manifest beside a plugin file; by that changelog, 2026.4.23
// asks for the grant before agent_end but still refuses the key.
export const OPENCLAW_MIN = '2026.4.24'

// A version the way OpenClaw reads one (2026.4.24, v2026.4.24, 2026.4.24-beta.1) as one number
// to compare; null when it is not one.
const calver = (version: string): number | null => {
  const parts = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim())

  return parts === null ? null : Number(parts[1]) * 10000 + Number(parts[2]) * 100 + Number(parts[3])
}

// The version, when it is older than OPENCLAW_MIN; null when it is that or newer, or is not a
// version at all.
export const openclawTooOld = (version: string): string | null => {
  const at = calver(version)
  const min = calver(OPENCLAW_MIN)

  return at !== null && min !== null && at < min ? version.trim() : null
}

// The version that last saved an OpenClaw config (meta.lastTouchedVersion). Updating OpenClaw
// leaves it as it was until OpenClaw saves the file again.
export const openclawSavedBy = (text: string): string | null => {
  const config = readConfig(text)
  const version = config !== null && isRecord(config.meta) ? config.meta.lastTouchedVersion : undefined

  return typeof version === 'string' ? version : null
}

// The version `openclaw --version` prints: `OpenClaw 2026.3.8 (3caab92)`.
export const openclawPrinted = (stdout: string): string | null => /\bv?(\d+\.\d+\.\d+\S*)/.exec(stdout)?.[1] ?? null

const hasOpenclawPlugin = (config: Json, file: string): boolean => {
  const plugins = isRecord(config.plugins) ? config.plugins : {}
  const load = isRecord(plugins.load) ? plugins.load : {}
  const entries = isRecord(plugins.entries) ? plugins.entries : {}

  return (Array.isArray(load.paths) && load.paths.includes(file)) || OPENCLAW_ID in entries || (Array.isArray(plugins.allow) && plugins.allow.includes(OPENCLAW_ID))
}

// OpenClaw loads a plugin that is not bundled only when enabled, and passes it a turn's
// words (agent_end) only with allowConversationAccess. A restrictive plugins.allow list
// still wins, so ours joins it when there is one. OpenClaw writes this file as plain JSON;
// one hand-written as JSON5 is left alone.
export const withOpenclawPlugin = (config: Json, file: string): Json => {
  const plugins = isRecord(config.plugins) ? config.plugins : {}
  const load = isRecord(plugins.load) ? plugins.load : {}
  const paths = Array.isArray(load.paths) ? (load.paths as unknown[]) : []
  const entries = isRecord(plugins.entries) ? plugins.entries : {}
  const entry = isRecord(entries[OPENCLAW_ID]) ? (entries[OPENCLAW_ID] as Json) : {}
  const hooks = isRecord(entry.hooks) ? entry.hooks : {}
  const allow = Array.isArray(plugins.allow) && plugins.allow.length > 0 && !plugins.allow.includes(OPENCLAW_ID) ? { allow: [...plugins.allow, OPENCLAW_ID] } : {}

  return {
    ...config,
    plugins: {
      ...plugins,
      ...allow,
      load: { ...load, paths: paths.includes(file) ? paths : [...paths, file] },
      entries: { ...entries, [OPENCLAW_ID]: { ...entry, enabled: true, hooks: { ...hooks, allowConversationAccess: true } } },
    },
  }
}

export const withoutOpenclawPlugin = (config: Json, file: string): Json => {
  if (!isRecord(config.plugins)) return config
  const { load, entries, allow, ...rest } = config.plugins
  const plugins: Json = { ...rest }
  if (isRecord(load)) {
    const paths = Array.isArray(load.paths) ? (load.paths as unknown[]).filter(path => path !== file) : undefined
    const { paths: _, ...other } = load
    const kept = paths === undefined || paths.length === 0 ? other : { ...other, paths }
    if (Object.keys(kept).length > 0) plugins.load = kept
  } else if (load !== undefined) {
    plugins.load = load
  }
  if (isRecord(entries)) {
    const { [OPENCLAW_ID]: _, ...other } = entries
    if (Object.keys(other).length > 0) plugins.entries = other
  } else if (entries !== undefined) {
    plugins.entries = entries
  }
  if (Array.isArray(allow)) {
    const kept = allow.filter(id => id !== OPENCLAW_ID)
    if (kept.length > 0) plugins.allow = kept
  } else if (allow !== undefined) {
    plugins.allow = allow
  }

  return { ...config, plugins }
}

// Writes each finished turn into the inbox itself, as the OpenCode plugin does, so it needs
// no shell. Heartbeat and memory runs are OpenClaw talking to itself, not the person's work;
// a compaction or a restart does not end the session.
export const openclawPlugin = (ctx: ConnectContext, withPrompt = true, flagsBoardRequests = true, withTurnKey = withPrompt, flagsDeliveries = flagsBoardRequests): string => `// Written by the Agent Board plugin (/progress connect): reports each finished turn to the Agent Board
// pane.
import { appendFileSync, closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
${hookGuardSource(ctx.home, 'openclaw')}

${withPrompt && flagsBoardRequests ? (flagsDeliveries ? DELIVERY_PROMPT_HELPER : BOARD_PROMPT_HELPER) + '\n' : ''}${withTurnKey ? inboxTurnKeySource + '\n' : ''}const INBOX = ${JSON.stringify(ctx.inbox)}

${INBOX_CAP}
const save = (event, payload, current) => {
  let temporary, owned = false
  try {
    current()
    mkdirSync(INBOX, { recursive: true })
    const name = \`openclaw-\${event}-\${Date.now()}-\${process.pid}\`
    temporary = join(INBOX, name + '.tmp')
    const output = openSync(temporary, 'wx', 0o600)
    owned = true
    try { writeFileSync(output, JSON.stringify(payload)) }
    finally { closeSync(output) }
    current()
    renameSync(temporary, join(INBOX, name + '.json'))
    owned = false
    capInbox(name + '.json')
  } catch (error) { hookError(error?.message === 'HOOK_TIMEOUT' ? 'REPORTER_TIMEOUT' : 'REPORTER_FAILED') }
  finally { if (owned) { try { unlinkSync(temporary) } catch {} } }
}

const textOf = message =>
  typeof message?.content === 'string'
    ? message.content
    : Array.isArray(message?.content)
      ? message.content.filter(part => part?.type === 'text').map(part => part.text).join('\\n')
      : ''

export default {
  id: '${OPENCLAW_ID}',
  name: 'Agent Board',
  register(api) {
${withPrompt ? `    api.on('before_prompt_build', (_event, ctx) => withHook(current => {
      try {
        if (!ctx?.sessionId || ctx.inputProvenance?.kind !== 'external_user') return
        save('prompt', { session_id: ctx.sessionId, cwd: ctx.workspaceDir ?? ''${flagsBoardRequests ? ', ...(isBoardRequest(_event) ? { board_request: true } : {})' + (flagsDeliveries ? ', ...(!isBoardRequest(_event) && isDeliveryRequest(_event) ? { delivery_request: true } : {})' : '') : ''}${withTurnKey ? ', turn_key: inboxTurnKey(ctx.runId)' : ''} }, current)
      } catch { hookError('REPORTER_FAILED') }
    }))
` : ''}\
    api.on('agent_end', (event, ctx) => withHook(current => {
      try {
        if (!ctx?.sessionId || ctx.trigger === 'heartbeat' || ctx.trigger === 'memory') return
        const messages = Array.isArray(event?.messages) ? event.messages : []
        const last = role => [...messages].reverse().find(message => message?.role === role)
        const answer = textOf(last('assistant'))
        if (answer.trim() === '') return
        save('turn', { session_id: ctx.sessionId, cwd: ctx.workspaceDir ?? '', prompt: textOf(last('user')), last_assistant_message: answer${withTurnKey ? ', turn_key: inboxTurnKey(ctx.runId)' : ''} }, current)
      } catch { hookError('REPORTER_FAILED') }
    }))
    api.on('session_end', (event, ctx) => withHook(current => {
      try {
        if (event?.reason === 'compaction' || event?.reason === 'restart') return
        const id = ctx?.sessionId ?? event?.sessionId
        if (id) save('end', { session_id: id, cwd: ctx?.workspaceDir ?? '' }, current)
      } catch { hookError('REPORTER_FAILED') }
    }))
  },
}
`

// The standalone board, with the progress file and language of the session that wrote it
// set on its first line (an ES module's imports run first either way).
// It declares its hook version first, which the hook worker reads before running it (#285).
export const boardScriptFor = (path: string, lang: string, code: string): string => `globalThis.AGENT_BOARD = ${JSON.stringify({ hookVersion: HOOK_VERSION, path, lang })}\n${code}`

// The language a board script already written prints in, from its first line; '' when it
// names none.
export const boardLangOf = (code: string): string => {
  const head = /^globalThis\.AGENT_BOARD = ([^\n]*)/.exec(code)
  try {
    const lang = (JSON.parse(head?.[1] ?? '') as { lang?: unknown } | null)?.lang
    return typeof lang === 'string' ? lang : ''
  } catch {
    return ''
  }
}

// What stands for this machine's paths in the hashes of hooks/released.ts. No file of ours
// holds a NUL, so a file only matches once its own paths are put back.
export const RELEASE_PATHS = { board: '\u0000board\u0000', inbox: '\u0000inbox\u0000' } as const

// A file an earlier release wrote, before the plugin kept a record of its output: with this
// machine's paths swapped for the placeholders, its bytes hash to one that release generated.
// An installation from any tagged release (0.17.1 on) upgrades silently this way, while a file the person
// edited by so much as a byte is still theirs.
export const isReleased = (kind: ReleasedKind, text: string, paths: { board?: string; inbox?: string } = {}): boolean => {
  let normal = text
  if (paths.board) normal = normalizeCommandPath(normal, paths.board, RELEASE_PATHS.board)
  if (paths.inbox) normal = normal.split(paths.inbox).join(RELEASE_PATHS.inbox)
  const hash = sha256(normal)

  return RELEASED.some(release => release[kind].includes(hash))
}

// The board script beside progress.md: its first line names this progress.md in one of the
// languages, and the rest is a released bundle.
export const isReleasedBoard = (text: string, path: string): boolean => {
  const cut = text.indexOf('\n')
  if (cut < 0) return false
  const head = text.slice(0, cut)
  // Since #285 the line names the hook version first; a board of any hook version is ours.
  const heads = LANGS.flatMap(lang => [{ path, lang }, ...Array.from({ length: HOOK_VERSION }, (_, at) => ({ hookVersion: at + 1, path, lang }))])
  if (!heads.some(one => head === `globalThis.AGENT_BOARD = ${JSON.stringify(one)}`)) return false

  return isReleased('board', text.slice(cut + 1))
}

// Setup's board script in its data folder `root` (#2432). Setup's skill and hooks run this copy, not the plugin's, so after
// the plugin updates they would start an older board on a page of its own. A copy a release wrote as it is takes the
// current build `code`: its first line is setup's own settings line and the rest a released bundle. The new line keeps its
// progress.md, data folder and language, with the current hook version, as setup writes it. The text as it is when it
// already runs `code`; null for a copy that is not a release's as written (edited, or newer than this build): it stays.
export const setupBoardUpdate = (text: string, root: string, code: string, isWindows: boolean): string | null => {
  const prefix = 'globalThis.AGENT_BOARD = '
  const cut = text.indexOf('\n')
  if (cut < 0 || !text.startsWith(prefix)) return null
  const body = text.slice(cut + 1)
  if (body === code) return text
  const line = text.slice(prefix.length, cut)
  let settings: unknown
  try { settings = JSON.parse(line) } catch { return null }
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings) || JSON.stringify(settings) !== line) return null
  const { hookVersion, path, codexRoot, lang, ...rest } = settings as Record<string, unknown>
  if (Object.keys(rest).length > 0 || typeof path !== 'string' || typeof lang !== 'string' || !(LANGS as readonly string[]).includes(lang)) return null
  if (hookVersion !== undefined && !(typeof hookVersion === 'number' && Number.isInteger(hookVersion) && hookVersion >= 1 && hookVersion <= HOOK_VERSION)) return null
  if (codexRoot !== undefined && (typeof codexRoot !== 'string' || connectPath(codexRoot, isWindows) !== connectPath(root, isWindows))) return null
  if (!isReleased('board', body)) return null

  return `${prefix}${JSON.stringify({ hookVersion: HOOK_VERSION, path, codexRoot, lang })}\n${code}`
}

// Setup's install record `text` with the board script's hash moved from `before` (the SHA-256 of the bytes a connect read)
// to `after` (of the bytes it writes), so setup's removal, which takes only the bytes recorded under the exact path, still
// takes the script (#2432). Only that hash text changes: every other byte stays, as setup or the person wrote it.
// undefined when the record does not name the script, or names other bytes: it stays, and so does setup's removal of the
// script. On Windows a path that differs only in letter case is the same file, and the hash moves under the record's own
// spelling, the one setup's removal looks up (a setup run with `--home` spelled in other case). null when it names the
// script under another spelling, or its entry is not `"<path>": "<hash>"` written once: then neither the record nor the
// script changes. `before` null moves any other hash the record names (#2488: setup's hook worker already holds the bytes
// `after` hashes to, and a connect stopped before it moved the record left another hash there).
export const setupRecordUpdate = (text: string, script: string, before: string | null, after: string, isWindows: boolean): string | null | undefined => {
  let record: unknown
  try { record = JSON.parse(text) } catch { return undefined }
  const files = record !== null && typeof record === 'object' && !Array.isArray(record) ? (record as { files?: unknown }).files : undefined
  if (files === null || typeof files !== 'object' || Array.isArray(files)) return undefined
  const names = Object.keys(files).filter(file => connectPath(file, isWindows) === connectPath(script, isWindows))
  if (names.length === 0) return undefined
  const key = names[0]!
  if (names.length > 1 || (key !== script && !(isWindows && key.toLowerCase() === script.toLowerCase()))) return null
  const recorded = (files as Record<string, unknown>)[key]
  if (typeof recorded !== 'string' || recorded === after || before !== null && recorded !== before) return undefined
  const entry = `${JSON.stringify(key)}: ${JSON.stringify(recorded)}`
  const parts = text.split(entry)
  if (parts.length !== 2) return null
  const updated = parts.join(`${JSON.stringify(key)}: ${JSON.stringify(after)}`)
  try { return (JSON.parse(updated) as { files: Record<string, unknown> }).files[key] === after ? updated : null } catch { return null }
}

// The board script needs this Node.js or newer (the README says so): its commands run it, and
// so does the terminal board. The reporting hooks do not.
export const NODE_MIN = 18
// What `node --version` printed, when it is a version.
export const nodeVersionOf = (printed: string): string | null => {
  const version = printed.trim()
  return /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(version) ? version : null
}
export const isNodeSupported = (version: string): boolean => Number(/^v(\d+)\./.exec(version)?.[1] ?? 0) >= NODE_MIN

export const connectPath = (path: string, isWindows: boolean): string => {
  const parts: string[] = []
  for (const part of path.replace(/\\/g, '/').split('/')) {
    if (part === '.' || part === '') continue
    if (part === '..' && parts.length > 0 && parts.at(-1) !== '..') parts.pop()
    else parts.push(part)
  }
  const normalized = (path.startsWith('/') || path.startsWith('\\') ? '/' : '') + parts.join('/')
  return isWindows ? normalized.toLowerCase() : normalized
}

// The home folder and board script a hook worker of setup's runs, as the worker spells them (`hookWorker` in
// hooks/hook-safety.ts writes them so, as setup 0.25.1's did), or null for a worker that names neither (#2488). Setup run
// with --home in other letter case writes that spelling, which Windows takes as the same folder.
export const setupWorkerPaths = (text: string): { home: string; script: string } | null => {
  const string = String.raw`"(?:[^"\\\r\n]|\\.)*"`
  const home = new RegExp(String.raw`'--home', (${string})\]`).exec(text)?.[1]
  const script = new RegExp(String.raw`spawnSync\(process\.execPath, \[(${string}), \.\.\.childArgs\]`).exec(text)?.[1]
  if (home === undefined || script === undefined) return null
  try { return { home: JSON.parse(home) as string, script: JSON.parse(script) as string } } catch { return null }
}

// The command that updates setup's files in `folder` for `setupHome`, the home setup's worker names (#2488). Setup run for
// another spelling of that home, such as a link to it, finds its records' paths outside that home and refuses to update, so
// a home that is not the connect's is named. Setup --update looks for its records only in the data folder it is given, so a
// folder that is not that home's default is named too. Each is quoted as setup quotes the commands it prints (`quote` in
// scripts/setup-agent.mjs): PowerShell ends a single-quoted string at the curly single quotes too, so on Windows each is
// doubled like ' (#1303).
export const setupUpdateCommand = (folder: string, home: string, sep: string, setupHome: string = home): string => {
  const isWindows = sep === '\\'
  const quote = (value: string): string => /^[\w./:@=,-]+$/.test(value) ? value : isWindows
    ? `'${value.replace(/['‘’‚‛]/g, '$&$&')}'` : `'${value.replaceAll("'", "'\\''")}'`
  const isHome = connectPath(setupHome, isWindows) === connectPath(home, isWindows)
  const isDefault = connectPath(folder, isWindows) === connectPath([setupHome, '.agent-board'].join(sep), isWindows)
  return `npx @wenyuchiou/agent-board setup --update${isHome ? '' : ` --home ${quote(setupHome)}`}${isDefault ? '' : ` --data-dir ${quote(folder)}`}`
}

// Another folder's unfinished connection whose file stays unreadable names that file error.
export const recoveryUnreadableCode = (problem: string): string | undefined => /^RECOVERY_UNREADABLE_(E[A-Z]{2,15})$/.exec(problem)?.[1]
export const connectRecordPath = (home: string): string => [home.replace(/[\\/]+$/, ''), '.agent-board', 'legacy-connect.json'].join(home.includes('\\') ? '\\' : '/')

export const hasOwnConnectData = (home: string, config: string, progress: string, isWindows: boolean, connectedProgress?: string): boolean => {
  const folder = connectPath(`${home}/.claude`, isWindows)
  const path = connectPath(progress, isWindows)
  return (config !== '' && connectPath(config, isWindows) !== folder)
    || path !== `${folder}/progress.md` && (connectedProgress === undefined || path !== connectPath(connectedProgress, isWindows))
}

const YAML_ESCAPES: Readonly<Record<string, string>> = {
  n: '\n', t: '\t', r: '\r', '0': '\0', a: '\x07', b: '\b', e: '\x1b', f: '\f', v: '\v',
  N: '\x85', _: '\xa0', L: '\u2028', P: '\u2029', ' ': ' ', '\t': '\t', '"': '"', '/': '/', '\\': '\\',
}

// Path discovery tolerates old config text. Ownership must reject an invalid escape rather than
// discard it and risk making a different command match the install record.
const yamlDoubleQuoted = (quoted: string, isStrict = false): string | undefined => {
  let hasInvalid = isStrict && /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u0084\u0086-\u009f\ud800-\udfff\ufffe\uffff]/u.test(quoted)
  const decoded = quoted.slice(1, -1).replace(/\\(\r?\n[ \t]*|x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|[\s\S])|[ \t]*\r?\n[ \t]*/g, (_, escaped: string | undefined) => {
    if (escaped === undefined) return ' '
    if (/^\r?\n/.test(escaped)) return ''
    if (escaped.length > 1) {
      const point = parseInt(escaped.slice(1), 16)
      if (point <= 0x10ffff && (!isStrict || point < 0xd800 || point > 0xdfff)) return String.fromCodePoint(point)
      hasInvalid = true
      return ''
    }
    const value = YAML_ESCAPES[escaped]
    if (value !== undefined) return value
    hasInvalid = true
    return escaped
  })
  return isStrict && hasInvalid ? undefined : decoded
}

// Read path data in the formats we write, including JSON-escaped command strings and
// the numeric literal paths used for board commands with shell-sensitive names.
export const connectDataRoots = (text: string, isNearestOnly = false): string[] => {
  const strings = [text, text.replace(/\r?\n[ \t]*/g, ' ')]
  for (const source of [...strings]) for (const match of source.matchAll(/(?<=^|[\s:\-\[,{=(])"(?:\\[\s\S]|[^"\\])*"/g)) {
    try { const value: unknown = JSON.parse(match[0]); if (typeof value === 'string') strings.push(value) }
    catch {
      const decoded = yamlDoubleQuoted(match[0])
      if (decoded !== undefined) strings.push(decoded)
    }
  }
  const roots = new Set<string>()
  for (const source of [...strings]) {
    const args = directHookArgs(source)
    if (!args) continue
    strings.push(...args)
    for (const arg of args) if (/^(?:[A-Za-z]:[\\/]|\/)[^\r\n]*[\\/]progress-hook\.mjs$/.test(arg)) roots.add(arg.replace(/[\\/][^\\/]+$/, ''))
  }
  // Antigravity's command names its folder by the hook worker, quoted whole; on Windows that
  // command is PowerShell's encoded text, which doubles an apostrophe, where a POSIX shell
  // closes and reopens the quote instead (#285).
  const decoded: string[] = []
  for (const source of strings) for (const match of source.matchAll(/-EncodedCommand\s+([A-Za-z0-9+/]+={0,2})/g)) {
    try { decoded.push(encodedCommandText(match[1]!)) } catch {}
  }
  for (const source of decoded) for (const match of source.matchAll(/'((?:[A-Za-z]:[\\/]|\/)(?:[^'\r\n]|'')*?)[\\/]progress-hook\.mjs'/g)) {
    roots.add(match[1]!.replace(/''/g, "'"))
  }
  for (const source of strings) for (const match of source.matchAll(/'((?:[A-Za-z]:[\\/]|\/)(?:[^'\r\n]|'\\'')*?)[\\/]progress-hook\.mjs'/g)) {
    roots.add(match[1]!.replace(/'\\''/g, "'"))
  }
  strings.push(...decoded)
  for (const value of [...strings]) {
    for (const match of value.matchAll(/String\.fromCodePoint\((\d+(?:,\d+)*)\)/g)) {
      const points = match[1]!.split(',').map(Number)
      if (points.length < 32768 && points.every(point => point <= 0x10ffff)) strings.push(String.fromCodePoint(...points))
    }
  }
  for (const source of strings) {
    // POSIX commands escape an apostrophe by closing and reopening the quote;
    // YAML single-quoted scalars double it instead.
    for (const value of new Set([
      source, source.replace(/'\\''/g, "'"), source.replace(/''/g, "'"),
      source.replace(/''/g, "'").replace(/'\\''/g, "'"),
    ])) {
      for (const match of value.matchAll(/(?:[A-Za-z]:[\\/]|\/)[^"`\r\n]*?[\\/](?:progress-report\.(?:ps1|sh)|agent-board\.mjs|progress-inbox)(?=["'`\s,;)]|$)/g)) {
        const found = match[0]
        const starts = [...found.matchAll(/(?<=^|[\s'"=(])(?:[A-Za-z]:[\\/]|\/)/g)]
        for (const start of isNearestOnly ? starts.slice(-1) : starts) {
          roots.add(found.slice(start.index).replace(/[\\/][^\\/]+$/, ''))
        }
      }
    }
  }
  return [...roots]
}

// What a session start found for each agent here, so a written hook is never taken for a
// working board, and `/progress connect status` can say it again later.
export type HookState = 'configured' | 'setup' | 'failed' | 'unreadable' | 'tooOld'
export type BoardState = 'ready' | 'runtime' | 'failed' | 'none'
export type AgentSetup = { agent: string; label: string; hook: HookState | null; board: BoardState }
type ProblemArgs<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => string
    ? { readonly [I in keyof A]: A[I] extends string ? 'string' : A[I] extends number ? 'number' : never }
    : never
}
export const PROBLEM_ARGS = {
  connectOtherData: ['string'],
  connectOtherRecovery: [],
  connectCheckUnreadable: ['string'],
  connectPreserved: ['string'],
  connectRemoveFailed: ['string'],
  connectBoardRetained: ['string'],
  connectSetupBoardKept: ['string'],
  connectSetupWorkerKept: ['string', 'string'],
  connectBoardReadFailed: ['string'],
  connectBoardFailed: ['string'],
  connectReporterFailed: ['string'],
  connectReadFailed: ['string', 'string'],
  connectSkipped: ['string', 'string'],
  connectFailed: ['string', 'string'],
  connectTooOld: ['string', 'string', 'string'],
  setupCodexApproval: [],
  setupNodeMissing: ['number'],
  setupNodeOld: ['string', 'number'],
} as const satisfies Partial<ProblemArgs<Strings>>
export type SetupNotice = {
  [K in keyof typeof PROBLEM_ARGS]: { message: K; args: Parameters<Strings[K]> }
}[keyof typeof PROBLEM_ARGS]
export type SetupProblem = { key: string } & (SetupNotice | { text: string })
export type SetupState = { agents: AgentSetup[]; problems: SetupProblem[]; node: string | null; codexTrusted?: boolean }
type StoredSetupState = Omit<SetupState, 'problems'> & { problems: unknown[] }

const isSetupProblem = (value: unknown): value is SetupProblem => {
  if (typeof value !== 'object' || value === null) return false
  const one = value as Record<string, unknown>
  if (typeof one.key !== 'string') return false
  if (typeof one.text === 'string') return true
  if (typeof one.message !== 'string' || !Object.prototype.hasOwnProperty.call(PROBLEM_ARGS, one.message) || !Array.isArray(one.args)) return false
  const types: readonly string[] = PROBLEM_ARGS[one.message as keyof typeof PROBLEM_ARGS]
  return one.args.length === types.length && types.every((type, index) => typeof (one.args as unknown[])[index] === type)
}

// Earlier releases stored the words themselves; new records follow the session's language.
export const setupProblemText = (problem: SetupProblem, s: Strings = ZH_TW): string => {
  if ('text' in problem) return problem.text
  // The repeated branches exist only so the type checker sees each call's argument types.
  switch (problem.message) {
    case 'connectOtherRecovery':
    case 'setupCodexApproval': return s[problem.message]()
    case 'setupNodeMissing': return s[problem.message](...problem.args)
    case 'setupNodeOld': return s[problem.message](...problem.args)
    case 'connectTooOld': return s[problem.message](...problem.args)
    case 'connectReadFailed':
    case 'connectSkipped':
    case 'connectSetupWorkerKept':
    case 'connectFailed': return s[problem.message](problem.args[0], problem.args[1])
    default: return s[problem.message](problem.args[0])
  }
}

// Of an agent's files, the worst one says how its hook came out: OpenClaw takes two.
const HOOK_RANK: Record<HookState, number> = { configured: 0, setup: 0, tooOld: 1, unreadable: 2, failed: 3 }
export const worseHook = (one: HookState, other: HookState): HookState => (HOOK_RANK[other] > HOOK_RANK[one] ? other : one)

// The paths a setup record owns: the files it wrote and the config holding its hook. A record saved
// before it held `config` names only the files. A record that can't be read is null.
const setupRecordPaths = (text: string | null): string[] | null => {
  if (text === null) return null
  try {
    const record: unknown = JSON.parse(text)
    if (record === null || typeof record !== 'object' || Array.isArray(record)) return null
    const { files, config } = record as { files?: unknown; config?: unknown }
    return [...(files !== null && typeof files === 'object' ? Object.keys(files) : []), ...(typeof config === 'string' ? [config] : [])]
  } catch { return null }
}

// The home setup ran for, of `homes` in order, as setup's records in `folder` show it: the first under which a record names a
// file outside that folder, an agent's config or skill, which setup writes under its home (#2488). A hook worker names a home
// too, but the person can edit that text; setup's records name what setup itself wrote. Null when no record shows one.
export const setupRecordHome = (records: readonly (string | null)[], folder: string, homes: readonly string[], isWindows: boolean): string | null => {
  const isUnder = (file: string, dir: string): boolean => connectPath(file, isWindows).startsWith(`${connectPath(dir, isWindows).replace(/\/$/, '')}/`)
  const files = records.flatMap(text => setupRecordPaths(text) ?? []).filter(file => !isUnder(file, folder))
  return homes.find(home => files.some(file => isUnder(file, home))) ?? null
}

// The data folders a config's setup hooks run from.
const setupHookRoots = (text: string): string[] => {
  const start = String.raw`(?:[A-Za-z]:[\\/]|/)`, worker = String.raw`[\\/](?:agent-board-hook\.mjs|adapters[\\/]openclaw[\\/]agent-board-local\.mjs)`
  // A spaced Node path with no 8.3 name puts the whole launch in PowerShell's encoded text.
  const decoded = [...text.matchAll(/-EncodedCommand\s+([A-Za-z0-9+/]+={0,2})/g)].flatMap(match => {
    try { return [encodedCommandText(match[1]!)] } catch { return [] }
  })
  // A quote-free direct line (Antigravity's, and Muse Code's on Windows) keeps its paths in base64.
  for (const match of text.matchAll(/--input-type=commonjs\s+-e\s+eval\(Buffer\.from\('[A-Za-z0-9+/]+={0,2}','base64'\)\.toString\('utf8'\)\)/g)) {
    decoded.push(...(directHookArgs(match[0]) ?? []))
  }
  return [...new Set([text.replace(/\\(["\\])/g, '$1'), ...decoded].flatMap(source => [
    // A quoted path can hold an apostrophe: doubled for PowerShell, closed and reopened for a POSIX shell.
    ...[...source.matchAll(new RegExp(`'(${start}(?:[^'\\r\\n]|''|'\\\\'')*?)${worker}'`, 'g'))].map(match => match[1]!.replace(/'\\''|''/g, "'")),
    ...[...source.matchAll(new RegExp(`"(${start}[^"\\r\\n]*?)${worker}"`, 'g'))].map(match => match[1]!),
    ...[...source.matchAll(new RegExp(`(${start}[^"'\`\\r\\n]*?)${worker}`, 'g'))].map(match => match[1]!),
  ]))]
}

// Setup owns an agent in the host folder its record names, or whose hook file names the record's
// data folder: its remove deletes the record, and its apply puts back a hook taken out by hand, so
// a hook of setup's that is gone there is not a reason to add ours. A record for another folder says
// nothing about this one. One that can't be read leaves the agent held: nothing is added or retired.
// `boards`: the board script in each data folder whose record lists it, setup's own, for any host folder (#2432).
// `unreadable`: a record in setup's default data folder, read only to find that script, that cannot be read: it may be the
// only one naming the script, so it is named; it holds no agent (#2432).
export const setupOwnership = (hooks: readonly AgentHook[], home: string, sep: string, exists: (file: string) => boolean, read: (file: string) => string | null): { managed: Set<string>; skillOnly: Set<string>; held: Map<string, string>; boards: Set<string>; unreadable: Set<string> } => {
  const isWindows = sep === '\\'
  const managed = new Set<string>()
  const skillOnly = new Set<string>()
  const held = new Map<string, string>()
  const boards = new Set<string>()
  for (const hook of hooks) {
    if (hook.label === '' || !(hook.dirs ?? [hook.dir]).some(exists)) continue
    const roots = [hook.file, ...(hook.setupFile === undefined ? [] : [hook.setupFile])].flatMap(one => setupHookRoots(exists(one) ? read(one) ?? '' : ''))
    const named = roots.map(root => connectPath(root, isWindows))
    const folders = [hook.dir, ...(hook.dirs ?? []), hook.file.slice(0, hook.file.lastIndexOf(sep))]
    const dirs = folders.map(dir => connectPath(dir, isWindows))
    // A data folder can be the host folder itself, and then a deleted hook file doesn't hide its record.
    for (const root of [[home, '.agent-board'].join(sep), ...roots, ...folders]) {
      const file = [root, `install-${hook.agent}.json`].join(sep)
      if (!exists(file)) continue
      const paths = setupRecordPaths(read(file))
      if (paths === null) { held.set(hook.agent, file); continue }
      const board = [root, 'agent-board.mjs'].join(sep)
      const isListed = (one: string): boolean => connectPath(one, isWindows) === connectPath(board, isWindows)
      if (paths.some(isListed) && ![...boards].some(isListed)) boards.add(board)
      const isHere = paths.some(path => dirs.some(dir => connectPath(path, isWindows).startsWith(`${dir}/`)))
      if (!isHere && !named.includes(connectPath(root, isWindows))) continue
      managed.add(hook.agent)
    }
  }
  // An agent with no hook row (DeepSeek) can hold the only record that lists the script: it names a board here, never holds or manages one.
  const board = [home, '.agent-board', 'agent-board.mjs'].join(sep)
  const isBoard = (one: string): boolean => connectPath(one, isWindows) === connectPath(board, isWindows)
  const unreadable = new Set<string>()
  for (const agent of localAgents) {
    const file = [home, '.agent-board', `install-${agent}.json`].join(sep)
    if (!exists(file)) continue
    const paths = setupRecordPaths(read(file))
    // Windows paths ignore letter case; elsewhere a backslash is part of a name, so only the same spelling is the same file.
    const isHeld = [...held.values()].some(one => isWindows ? connectPath(one, true) === connectPath(file, true) : one === file)
    if (paths === null) { if (!isHeld) unreadable.add(file); continue }
    if (paths.some(isBoard) && ![...boards].some(isBoard)) boards.add(board)
  }
  return { managed, skillOnly, held, boards, unreadable }
}

// The agents each board file (`boardCommands`, by its agent) shows the board in.
export const BOARD_FOR: Record<string, readonly string[]> = {
  skills: ['codex', 'cursor', 'grok', 'openclaw', 'gemini', 'opencode', 'muse'],
  gemini: ['gemini'],
  opencode: ['opencode'],
  hermes: ['hermes'],
  antigravity: ['antigravity'],
}

// An agent's board command is ready when a board file it reads is in place and Node.js runs;
// one that could not be written, with none in place, failed. Antigravity with a board file and
// no hook state (a status saved before #285) is shown with no hook.
export const setupAgents = (
  hooks: readonly Omit<AgentSetup, 'board'>[],
  boards: Partial<Record<string, 'ok' | 'failed'>>,
  isNodeReady: boolean,
): AgentSetup[] => {
  const all = boards.antigravity === undefined || hooks.some(one => one.agent === 'antigravity') ? [...hooks] : [...hooks, { agent: 'antigravity', label: 'Antigravity', hook: null }]

  return all.map((one): AgentSetup => {
    if (one.hook === 'setup') return { ...one, board: 'none' }
    const read = Object.keys(BOARD_FOR).filter(file => BOARD_FOR[file]?.includes(one.agent)).map(file => boards[file])
    const board: BoardState = read.includes('ok') ? (isNodeReady ? 'ready' : 'runtime') : read.includes('failed') ? 'failed' : 'none'
    return { ...one, board }
  })
}

// The status, agent by agent: its hook, what the agent still asks of the person (Codex's
// approval, Hermes Agent's question, OpenClaw's restart), its board command, then the problems.
// `brief` is the reply to a hand-run connect (#2359): its first line already says which agents are connected, so each
// agent keeps only what the person must act on or would not otherwise know, all in one line (no agent with nothing to
// say, no line naming the plugin's agents); Codex's approval is said once, by its problem, when that problem is listed.
export const setupLines = (state: StoredSetupState, s: Strings = ZH_TW, withProblems = true, brief = false): string[] => {
  const problems = state.problems.filter(isSetupProblem)
  const isApprovalListed = withProblems && problems.some(one => 'message' in one && one.message === 'setupCodexApproval')
  const hookWords = (one: AgentSetup): string[] => {
    if (one.hook === 'setup') return [s.setupManaged]
    // Its skill opens the board, but none of its turns reach it (#285).
    if (one.hook === null) return one.board === 'ready' || one.board === 'runtime' ? [s.setupSkillOnly] : []
    if (one.hook !== 'configured') return [one.hook === 'unreadable' ? s.setupHookUnreadable : one.hook === 'tooOld' ? s.setupHookTooOld : s.setupHookFailed]
    const needs = one.agent === 'codex' ? (state.codexTrusted === true || (brief && isApprovalListed) ? [] : [s.setupCodexTrust]) : one.agent === 'hermes' ? [s.setupHermesTrust] : one.agent === 'openclaw' ? [s.setupOpenclawRestart] : []
    return brief ? needs : [s.setupHookConfigured, ...needs]
  }
  const plugin = state.agents.filter(one => one.hook === 'configured').map(one => one.label)
  const boardWords = (one: AgentSetup): string[] =>
    one.board === 'ready' ? (brief ? [] : [s.setupBoardReady]) : one.board === 'runtime' ? [s.setupBoardNeedsNode(NODE_MIN)] : one.board === 'failed' ? [s.setupBoardFailed] : []
  const briefAgents = state.agents.map(one => ({ one, parts: [...hookWords(one), ...boardWords(one)] })).filter(({ parts }) => parts.length > 0).map(({ one, parts }) => s.setupAgent(one.label, parts))

  return [
    ...(brief && state.agents.length > 0 ? [] : [s.setupStatusTitle]),
    ...(state.agents.length === 0 ? (withProblems && problems.length > 0 ? [] : [s.connectNone]) : brief ? (briefAgents.length > 0 ? [s.setupAgentsBrief(briefAgents)] : []) : state.agents.map(one => s.setupAgent(one.label, [...hookWords(one), ...boardWords(one)]))),
    // Only where the two installers share a computer does it matter which one has an agent.
    ...(!brief && state.agents.some(one => one.hook === 'setup') && plugin.length > 0 ? [s.setupPluginManaged(plugin)] : []),
    ...(withProblems ? problems.map(one => setupProblemText(one, s)) : []),
  ]
}

// The store holds what an earlier version, or a damaged write, may have left.
export const isSetupState = (value: unknown): value is StoredSetupState => {
  if (typeof value !== 'object' || value === null) return false
  const { agents, problems } = value as { agents?: unknown; problems?: unknown }
  const isObject = (one: unknown): one is Record<string, unknown> => typeof one === 'object' && one !== null
  const hooks: unknown[] = [null, 'configured', 'setup', 'failed', 'unreadable', 'tooOld']
  const boards: unknown[] = ['ready', 'runtime', 'failed', 'none']
  return (
    Array.isArray(agents) &&
    agents.every(one => isObject(one) && typeof one.agent === 'string' && typeof one.label === 'string' && hooks.includes(one.hook) && boards.includes(one.board)) &&
    Array.isArray(problems)
  )
}

// Only recognized display metadata crosses the migration boundary. In particular,
// unknown fields and old free-form prose are not copied into worker argv plans.
export const setupSeed = (value: unknown): SetupState | undefined => {
  if (!isSetupState(value)) return undefined
  return {
    agents: value.agents.map(({ agent, label, hook, board }) => ({ agent, label, hook, board })),
    problems: value.problems.filter(isSetupProblem).filter((one): one is { key: string } & SetupNotice => !('text' in one)).map(({ key, message, args }) => ({ key, message, args: [...args] }) as SetupProblem),
    node: typeof value.node === 'string' ? value.node : null,
  }
}

// Each agent's way to show the board, so the person sees every agent's work from whichever
// one they are in. Gemini CLI and OpenCode paste a command's output into the prompt before
// the model reads it; the others read skills, whose model runs the command. Most of them
// read ~/.agents/skills, so one skill there reaches Codex, Cursor, Grok Build, OpenClaw,
// Gemini CLI, OpenCode and Muse Code; Hermes Agent and Antigravity keep their own folder.
const SKILL = 'agent-board'

// The skill setup-agent writes, in any language.
export const isInstallerSkill = (text: string): boolean =>
  Object.values(STRINGS).some(s => text.startsWith(`---\nname: ${SKILL}\ndescription: ${JSON.stringify(s.localAgentSkillDescription)}\n---\n\n`))

export const boardCommands = (ctx: ConnectContext): AgentHook[] => {
  if (ctx.board === undefined) return []
  const opencodeHome = ctx.opencodeHome ?? join(ctx, '.config', 'opencode')
  const run = boardRun(ctx.board)
  // JSON is YAML too, so a description with a colon in it stays one value.
  const contents = (s: Strings) => {
    const description = JSON.stringify(s.boardCommandDescription)
    const skill = (prompt: string): string => `---\nname: ${SKILL}\ndescription: ${description}\n---\n\n${prompt}\n`
    return {
      skill: skill(s.boardSkillPrompt(run)),
      // Hermes Agent answers in a chat app (Telegram), where a link to this computer does not open.
      hermes: skill(s.boardChatSkillPrompt(run)),
      gemini: geminiBoardCommand(s.boardCommandDescription, s.boardCommandPrompt, run),
      opencode: opencodeBoardCommand(s.boardCommandDescription, s.boardCommandPrompt, run),
    }
  }
  const current = contents(ctx.s ?? ZH_TW)
  // Before ownership records existed, a different session could have generated these
  // exact files in another supported language, or an earlier release could have. No other
  // bytes may differ.
  const known = Object.values(STRINGS).map(contents)
  const file = (kind: keyof typeof current) =>
    generatedFile(current[kind], text => known.some(one => one[kind] === text) || isReleased(kind === 'hermes' ? 'skill' : kind, text, { board: ctx.board ?? '' }))

  const retired = (kind: 'gemini' | 'opencode'): AgentHook['edit'] => text =>
    text === '' ? null : known.some(one => one[kind] === text) || isReleased(kind, text, { board: ctx.board ?? '' }) ? DELETE : text

  return [
    {
      agent: 'skills',
      label: '',
      dir: ctx.codexHome,
      dirs: [ctx.codexHome, join(ctx, '.cursor'), ...grokSigns(ctx), ctx.openclawHome, join(ctx, '.gemini'), opencodeHome, join(ctx, '.config', 'muse')],
      file: join(ctx, '.agents', 'skills', SKILL, 'SKILL.md'),
      generated: true,
      edit: (text, remove, previous) => isInstallerSkill(text) ? text : file('skill')(text, remove, previous),
    },
    { agent: 'gemini', label: '', dir: join(ctx, '.gemini'), file: join(ctx, '.gemini', 'commands', 'agent-board.toml'), generated: true, edit: file('gemini') },
    // 0.24.2 and earlier wrote /board here. It goes when it is still exactly what a release wrote; one the person edited stays (#868).
    { agent: 'gemini', label: '', dir: join(ctx, '.gemini'), file: join(ctx, '.gemini', 'commands', 'board.toml'), generated: true, edit: retired('gemini') },
    { agent: 'opencode', label: '', dir: opencodeHome, file: [opencodeHome, 'commands', 'agent-board.md'].join(ctx.sep), generated: true, edit: file('opencode') },
    { agent: 'opencode', label: '', dir: opencodeHome, file: [opencodeHome, 'commands', 'board.md'].join(ctx.sep), generated: true, edit: retired('opencode') },
    { agent: 'hermes', label: '', dir: ctx.hermesHome, file: [ctx.hermesHome, 'skills', SKILL, 'SKILL.md'].join(ctx.sep), generated: true, edit: file('hermes') },
    {
      // Antigravity reads its skills here; its hook is in agentHooks. The installer
      // (setup-agent) takes this file over, and its skill is left as it is (#285).
      agent: 'antigravity',
      label: '',
      dir: join(ctx, '.gemini', 'antigravity'),
      dirs: antigravitySigns(ctx),
      file: join(ctx, '.gemini', 'config', 'skills', SKILL, 'SKILL.md'),
      generated: true,
      edit: (text, remove, previous) => isInstallerSkill(text) ? text : file('skill')(text, remove, previous),
    },
  ]
}
