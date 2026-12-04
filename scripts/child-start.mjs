import { spawn, spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { findOnPath } from './setup-discovery.mjs'

// The one place setup, the launcher and the board start a program or look for one (#2195, #2209). Every start goes through
// here, so what a start may do is decided once: the folder it runs in, the PATH it gets, which file it may be, and that it
// waits for the person's yes. scripts/code-rules.mjs fails a start or a finder written outside it in those files.

// The folder the person started in: handed down by our own parent, else this process's own folder. Read once, so a child
// whose folder changed (the board's server runs in the board's folder) still knows which folder is the person's.
export const startedIn = process.env.AGENT_BOARD_STARTED_IN || process.cwd()

let data
let isPermitted = false
// Where every program runs: the data folder, or the home folder while that does not exist yet.
export const useDataFolder = folder => { data = folder }
export const dataFolder = () => { const folder = data ?? join(homedir(), '.agent-board'); return existsSync(folder) ? folder : homedir() }
// Called at the person's yes, at --apply, by the trust, version and doctor reads and by the board's server; a start before it throws.
export const permitStarts = () => { isPermitted = true }

const isInside = (folder, root) => {
  const rest = relative(root, folder)
  return rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest)
}
const realOf = file => { try { return realpathSync.native(file) } catch { return resolve(file) } }
const linked = file => { try { return realpathSync.native(file) } catch { return file } }
// A file setup finds by itself is refused when its real path lies in the folder it was started in, or one above it, up to the
// home folder or a drive's root (neither is one): npx and a project's own tools put a program there. A shim also names the
// package folder beside it, which counts as where the program starts.
export const isRefused = file => {
  const home = realOf(homedir()), folders = []
  for (let at = realOf(startedIn); at !== dirname(at) && !isInside(home, at); at = dirname(at)) folders.push(at)
  // Beside the file as named and beside the real file it resolves to: a link outside the folder to a shim inside it ships a package of its own.
  const shipped = [...new Set([dirname(file), dirname(realOf(file))])].flatMap(beside => [['@openai', 'codex'], ['@anthropic-ai', 'claude-code']].map(name => join(beside, 'node_modules', ...name))).filter(one => existsSync(one))
  return [realOf(file), ...shipped.map(realOf)].some(real => folders.some(folder => isInside(real, folder)))
}

// The only finder. A file the person named (--codex-bin) is used as named, link-resolved. Next, the one an earlier yes used
// (`recorded`, #2212), while it is still a file and not refused. Otherwise each search runs with `isRefused` as its last
// argument: `[function, ...arguments]`, or 'path' for a plain PATH scan, which looks only for a file and never starts one.
// The result is link-resolved too.
// Outside Windows the recorded file must still be one this user may run, as a PATH scan would require; a .js or .mjs entry
// needs only to be readable, since prepare() runs it through Node.
const isFile = file => {
  try {
    if (process.platform !== 'win32') accessSync(file, /\.m?js$/i.test(file) ? constants.R_OK : constants.X_OK)
    return statSync(file).isFile()
  } catch { return false }
}
export const findProgram = (name, { named, recorded, extensions = ['.exe', '.cmd', '.ps1'], searches = ['path'] } = {}) => {
  if (named) return linked(named)
  if (typeof recorded === 'string' && isAbsolute(recorded) && isFile(recorded) && !isRefused(recorded)) return linked(recorded)
  for (const search of searches) {
    const found = search === 'path' ? findOnPath([name], extensions, isRefused) : search[0](...search.slice(1), isRefused)
    if (found) return linked(found)
  }
  return undefined
}


// The Codex setup uses now (#2212): the one named with --codex-bin, else the one an earlier yes asked while it is still a file
// this user may run, else PATH's. setup-agent.mjs starts this one, and the trust record speaks only for it
// (recordedTrust in scripts/codex-local.ts), so the two can never pick different programs.
export const selectCodex = ({ named, recorded } = {}) => findProgram('codex', { named, recorded })
const systemRoot = env => env.SystemRoot || process.env.SystemRoot || 'C:\\Windows'
// The program, arguments and options a start hands to spawn; exported for its test (row 25).
export const prepare = (file, args, { beforeYes, tools = [], ...options } = {}) => {
  if (!isPermitted && beforeYes !== 'recorded-node') throw Object.assign(new Error('START_BEFORE_YES'), { code: 'START_BEFORE_YES' })
  const env = options.env ?? process.env, root = systemRoot(env), isWindows = process.platform === 'win32'
  const kept = Object.fromEntries(Object.entries(env).filter(([key]) => key.toLowerCase() !== 'path'))
  // A PATH built here, never inherited and never empty: Node's folder for a program that starts `env node`, the program's own
  // folder, the folder of each tool it asked for by name (`tools`: found and checked like any program, so a project's is never
  // there; one not found is left out), then the system's. On Windows cmd.exe also skips the working folder.
  const asked = tools.map(name => findProgram(name)).filter(Boolean).map(found => dirname(found))
  const path = [...new Set([dirname(process.execPath), dirname(file), ...asked, ...(isWindows ? [join(root, 'System32'), root] : ['/usr/bin', '/bin'])])].join(delimiter)
  const built = { windowsHide: true, ...options, cwd: options.cwd ?? dataFolder(), env: { ...kept, PATH: path, ...(isWindows ? { NoDefaultCurrentDirectoryInExePath: '1' } : {}) } }
  if (/\.m?js$/i.test(file)) return [process.execPath, [file, ...args], built]
  // npm's .cmd shims on Windows: each argument quoted for cmd, never a shell for every program.
  if (isWindows && /\.cmd$/i.test(file)) {
    // cmd expands %NAME% even inside double quotes, so a word holding one could close the quoting and run a second command.
    if ([file, ...args].some(word => /[%\r\n]/.test(word))) throw Object.assign(new Error('START_UNSAFE_WORD: a program run through cmd.exe takes no word holding %, a carriage return or a line feed'), { code: 'START_UNSAFE_WORD' })
    return [join(root, 'System32', 'cmd.exe'), ['/d', '/v:off', '/s', '/c', `"${[file, ...args].map(word => `"${word.replaceAll('"', '""')}"`).join(' ')}"`], { ...built, windowsVerbatimArguments: true }]
  }
  return [file, args, built]
}
// A program that is not ours, after the yes. `beforeYes: 'recorded-node'` is the one named exception (the probe of a Node the
// install record names, #2215).
export const startProgram = (file, args, options = {}) => spawn(...prepare(file, args, options))
export const startProgramSync = (file, args, options = {}) => spawnSync(...prepare(file, args, options))

// Our own Node script, by the running Node and the script's full path, at any time and in the folder it asks for. It is handed
// the folder the person started in.
const own = (script, args, { nodeArgs = [], ...options } = {}) => {
  return [process.execPath, [...nodeArgs, resolve(script), ...args], { ...options, env: { ...(options.env ?? process.env), AGENT_BOARD_STARTED_IN: startedIn } }]
}
export const startOwn = (script, args, options) => spawnSync(...own(script, args, options))
export const startOwnAsync = (script, args, options) => spawn(...own(script, args, options))
