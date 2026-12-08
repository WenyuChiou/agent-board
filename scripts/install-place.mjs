import { posix, win32 } from 'node:path'

// Where an install is, and the one command that updates it (#1790). Pure: no environment variable, no file read; the
// folders that exist come in through `ctx` = { home, platform, exists(path) }. The launcher starts the argv `planUpdate`
// returns and its notice prints the same argv, so what is run and what is shown cannot differ, and no state is
// left to a check somebody forgot: the update starts only when `reasons` is empty.

const skill = ['skills', 'agent-board', 'SKILL.md']
// Every agent setup offers. `flag`: the setup option naming its folder. `depth`: folders from its recorded config up to that
// folder (the record's `hostDir` comes first). `tail`: the end of its own file when a record names no config. `homeDepth`: folders
// from its config up to the home (no folder option; its folder is the config's). `thisHome`: updated only from this home.
export const HOSTS = {
  codex: { flag: '--codex-dir', depth: 1 },
  grok: { flag: '--grok-dir', depth: 2 },
  hermes: { flag: '--hermes-dir', depth: 1, tail: skill, thisHome: true },
  opencode: { flag: '--opencode-dir', tail: ['plugins', 'agent-board-local.js'], thisHome: true },
  openclaw: { flag: '--openclaw-dir', tail: skill, thisHome: true },
  deepseek: { flag: '--deepseek-dir', tail: skill, thisHome: true },
  cursor: { homeDepth: 2, configTail: ['.cursor', 'hooks.json'] },
  muse: { homeDepth: 3, configTail: ['.config', 'muse', 'settings.json'] },
  antigravity: { homeDepth: 3, configTail: ['.gemini', 'config', 'hooks.json'] },
}

const kit = ctx => {
  const p = ctx.platform === 'win32' ? win32 : posix
  const same = (one, other) => ctx.platform === 'win32' ? p.resolve(one).toLowerCase() === p.resolve(other).toLowerCase() : p.resolve(one) === p.resolve(other)
  // A folder whose name starts with `..` (`..codex`) is inside; only `..` itself, or `..` and a separator, leaves it.
  const inside = (folder, path) => { const rest = p.relative(folder, path); return rest === '' || rest !== '..' && !rest.startsWith(`..${p.sep}`) && !p.isAbsolute(rest) }
  const up = (path, depth) => depth ? up(p.dirname(path), depth - 1) : path
  const isFull = value => typeof value === 'string' && p.isAbsolute(value)
  // The one folder the recorded files ending in `tail` sit in, a `.new` copy beside such a file included.
  const folderOf = (files, tail, skip) => {
    const found = files.filter(isFull).map(one => p.resolve(one).replace(/(\.(?:toml|md))\.new$/, '$1'))
      .filter(one => !(skip && same(one, skip)) && same(one, p.join(up(one, tail.length), ...tail))).map(one => up(one, tail.length))
    return found.every(one => same(one, found[0])) ? found[0] : undefined
  }
  return { p, same, inside, up, isFull, folderOf }
}

// One agent's home (the one it was set up for) and host folder, both of which must exist, and why it may not be updated from here.
export const resolveInstall = (agent, record, root, ctx) => {
  const { p, same, inside, up, isFull, folderOf } = kit(ctx), host = HOSTS[agent], reasons = []
  const add = (code, path) => reasons.push(path === undefined ? { agent, code } : { agent, code, path })
  const result = (home, hostFolder) => ({ agent, home, hostFolder, flag: host?.flag, mustExist: [home, hostFolder].filter(Boolean), reasons })
  // These two return this home with a reason of their own: nothing was read that could name another home.
  if (host === undefined) { add('not-in-table'); return result(ctx.home) }
  if (record === null || typeof record !== 'object' || Array.isArray(record)) { add('unreadable'); return result(ctx.home) }
  const files = Object.keys(record.files ?? {})
  const config = isFull(record.config) ? p.resolve(record.config) : undefined
  const configFolder = config && (host.homeDepth ? p.dirname(config) : host.depth ? up(config, host.depth) : undefined)
  // The home setup wrote for: the one the config sits under, else the one holding the shared skill each agent records. When
  // neither names it, it is never guessed: this home only if the host folder lies under it, else `no-home`.
  const fromRecord = host.homeDepth ? config && up(config, host.homeDepth) : folderOf(files, ['.agents', ...skill])
  if (fromRecord && host.configTail && !same(config, p.join(fromRecord, ...host.configTail))) add('outside', config)
  const named = isFull(record.hostDir) ? p.resolve(record.hostDir) : undefined
  const hostFolder = named ?? configFolder ?? (host.tail ? folderOf(files, host.tail, p.join(fromRecord ?? ctx.home, '.agents', ...skill)) : undefined)
  const isHere = hostFolder !== undefined && inside(ctx.home, hostFolder)
  if (fromRecord === undefined && !isHere) add('no-home', hostFolder)
  const home = fromRecord ?? ctx.home
  if (hostFolder === undefined) add('no-folder')
  if (named && configFolder && !same(named, configFolder)) add('outside', config)
  if (host.thisHome && !same(home, ctx.home)) add('notice-only-host', home)
  const paths = [...files, ...(record.config === undefined ? [] : [record.config])]
  // A `thisHome` host's own files must lie in this home. The data folder only covers the board's own files recorded there
  // (OpenClaw and DeepSeek adapters), never the host's folder: with a data folder outside this home, a host folder under it
  // keeps the notice (#2227). A data folder inside this home is covered by the home itself.
  const within = host.thisHome ? [ctx.home] : [home, root, hostFolder]
  const isBoards = path => host.thisHome && inside(root, path) && !(hostFolder && inside(hostFolder, path))
  const relativePath = paths.find(path => !isFull(path))
  if (relativePath !== undefined) add('relative-path', String(relativePath))
  const outside = paths.find(path => isFull(path) && !isBoards(path) && !within.some(one => one && inside(one, path)))
  if (outside !== undefined) add('outside', outside)
  return result(home, hostFolder)
}

// `records`: [{ agent, record }] as read from the data folder `root` (record undefined when it cannot be read). The update runs
// only when `reasons` is empty; `commands` holds one argv per home, the same whether it is started or printed.
export const planUpdate = (records, root, ctx) => {
  const { p, same } = kit(ctx)
  const installs = records.map(one => resolveInstall(one.agent, one.record, root, ctx))
  const homes = installs.map(one => one.home).filter((one, at, all) => all.findIndex(other => same(other, one)) === at)
  const missing = [...new Set(installs.flatMap(one => one.mustExist).filter(path => !ctx.exists(path)))]
  const reasons = [...(records.length ? [] : [{ code: 'no-records' }]), ...installs.flatMap(one => one.reasons), ...(homes.length > 1 ? [{ code: 'two-homes' }] : []), ...missing.map(path => ({ code: 'gone', path }))]
  // A value is written in the record's spelling, and a folder flag always: no comparison with what setup would pick.
  const commands = (homes.length ? homes : [ctx.home]).map(home => {
    const own = installs.filter(one => same(one.home, home))
    return { home, argv: ['setup', ...(own.length ? ['--update', '--agent', own.map(one => one.agent).join(',')] : []),
      ...(home !== p.resolve(ctx.home) ? ['--home', home] : []),
      ...(p.resolve(root) !== p.join(home, '.agent-board') ? ['--data-dir', root] : []),
      ...own.filter(one => one.flag && one.hostFolder).flatMap(one => [one.flag, one.hostFolder])] }
  })
  return { verdict: reasons.length ? 'notice' : 'update', reasons, commands, missing }
}

// Bare where no shell reads anything into it; in double quotes where those keep it as it is; else in the single quotes of the
// shell the notice is written for. In PowerShell a list's commas need quotes too (npx.ps1 splits them).
const quoted = (value, isWin) => !(isWin ? /[^\w.:\\/~@+=-]/ : /[^\w.:/~@+,=-]/).test(value) ? value
  : !(isWin ? /[$`"\u201C-\u201E]/ : /[$`"\\!]/).test(value) ? `"${value}"`
    : isWin ? `'${value.replace(/['\u2018-\u201B]/g, '$&$&')}'` : `'${value.replaceAll("'", "'\\''")}'`

// A path as --chat may show it: under the home by its exact bytes as `~…`, anywhere else not at all (null).
export const showPath = (path, { platform, isChat, home }) => !isChat ? path : path === home || path.startsWith(home + (platform === 'win32' ? win32 : posix).sep) ? `~${path.slice(home.length)}` : null

// The argv as one line for the shell the notice is for. With `isChat` a path under the home keeps the home out in a form the shell
// still expands (`~/` before the quoted rest; in PowerShell the profile variable, only when `profile` is the home); any other
// absolute path makes the result null: no command is shown (#1790).
export const renderCommand = (argv, { platform, isChat = false, home, profile }) => {
  const isWin = platform === 'win32', p = isWin ? win32 : posix, words = []
  for (const word of argv) {
    if (!isChat || !p.isAbsolute(word)) { words.push(quoted(word, isWin)); continue }
    if (showPath(word, { platform, isChat, home }) === null || isWin && profile !== home) return null
    const rest = word.slice(home.length + 1)
    words.push(isWin ? `"$env:USERPROFILE${rest && `\\${rest.replace(/[`$"\u201C-\u201E]/g, '`$&')}`}"` : rest ? `~/${quoted(rest, false)}` : '~')
  }
  return words.join(' ')
}

// The environment the update starts with: a board the shell names (CLAUDE_PROGRESS_FILE, in any letter case) may be another one;
// setup keeps the progress file the install's own record names.
export const updateEnv = (env, command) => ({ ...Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== 'CLAUDE_PROGRESS_FILE')), AGENT_BOARD_SETUP_COMMAND: command })
