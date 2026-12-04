import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

// Gemini CLI is retired (#1327): setup neither finds nor offers it. An install from an earlier release is still removable.
export const retiredAgents = ['gemini']

export const setupAgents = ['codex', 'cursor', 'opencode', 'grok', 'muse', 'hermes', 'openclaw', 'antigravity', 'deepseek']

// What a release starts doing that reaches the network or reads files it did not read before, with the version that added
// it, its off switch (#1314), and its Settings panel switch id (#1812). Only shipped uses with a real Settings switch
// belong here; an update from an install record older than an entry asks about it once.
export const newUses = []
const versionParts = value => String(value).split(/[.+-]/).slice(0, 3).map(part => Number.parseInt(part, 10) || 0)
export const isNewer = (one, other) => {
  const [a, b] = [versionParts(one), versionParts(other)]
  const at = a.findIndex((part, i) => part !== b[i])
  return at >= 0 && a[at] > b[at]
}
// The version an install record keeps: the newest use's. Setup, the Settings page and the board script's own setup all
// read it from this list, so each way to set up writes the same record.
export const newestUse = newUses.reduce((newest, one) => isNewer(one.version, newest) ? one.version : newest, '0.0.0')

const isInside = (folder, root) => {
  const rest = relative(root, folder)
  return rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest)
}
const realOf = file => { try { return realpathSync.native(file) } catch { return resolve(file) } }
// A Codex that setup finds by itself, which the person has not named, is refused when its real path lies in the folder
// setup was started in or one above it, up to the home folder or a drive's root (neither is one): npx and a project's own
// tools put a Codex there (#2195). A shim also names the package folder beside it.
export const isUnderWorkingFolder = (file, cwd = process.cwd()) => {
  const home = realOf(homedir()), folders = []
  for (let at = realOf(cwd); at !== dirname(at) && !isInside(home, at); at = dirname(at)) folders.push(at)
  const shipped = join(dirname(file), 'node_modules', '@openai', 'codex')
  return [realOf(file), ...(existsSync(shipped) ? [realOf(shipped)] : [])].some(real => folders.some(folder => isInside(real, folder)))
}
// Every Codex that setup or the board starts runs in the data folder, never the project (#2195, #2209). Until a caller names
// it, the home's .agent-board is used, or the home folder itself where that does not exist yet.
let codexFolder
export const useCodexFolder = folder => { codexFolder = folder }
// Where that Codex runs, and what it runs with: a PATH built here, never inherited and never empty (the system folders, the
// folder of the running Node for a Codex that starts `env node`, and the folder of that Codex), and on Windows a lookup by
// cmd.exe that skips the working folder.
export const codexChildOptions = (executable, env = process.env) => {
  const data = codexFolder ?? join(homedir(), '.agent-board')
  const root = env.SystemRoot || 'C:\\Windows'
  const system = process.platform === 'win32' ? [join(root, 'System32'), root] : ['/usr/bin', '/bin']
  const kept = Object.fromEntries(Object.entries(env).filter(([key]) => key.toLowerCase() !== 'path'))
  return {
    cwd: existsSync(data) ? data : homedir(),
    env: { ...kept, PATH: [...new Set([dirname(executable), dirname(process.execPath), ...system])].join(delimiter), ...(process.platform === 'win32' ? { NoDefaultCurrentDirectoryInExePath: '1' } : {}) },
  }
}

// Finding a program by name is a file check, never a start; `refused` skips a file that must not be used.
export const findOnPath = (commands, extensions = ['.exe', '.cmd', '.bat', '.com', '.ps1'], refused = () => false) => {
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path')
  const path = (pathKey ? process.env[pathKey] : '') || ''
  const filenames = process.platform === 'win32' ? commands.flatMap(command => extensions.map(extension => `${command}${extension}`)) : commands
  for (const entry of path.split(delimiter)) {
    const directory = process.platform === 'win32' ? entry.replace(/^"(.*)"$/, '$1') : entry
    if (!isAbsolute(directory)) continue
    for (const name of filenames) {
      const file = resolve(directory, name)
      try {
        const stat = statSync(file)
        if (stat.isFile() && (process.platform === 'win32' || (stat.mode & 0o111) !== 0) && !refused(file)) return file
      } catch {}
    }
  }
}

export const discoverSetupAgents = (home, data, hostDirs, isOwnHome) => {
  const signs = {
    codex: ['.codex'], cursor: ['.cursor'], opencode: ['.config/opencode'],
    grok: ['.grok/config.toml', '.grok/sessions'], muse: ['.config/muse'],
    hermes: ['.hermes'], openclaw: ['.openclaw'], antigravity: ['.gemini/antigravity-cli', '.gemini/antigravity', '.gemini/antigravity-ide'], deepseek: ['.dsh'],
  }
  const commands = {
    codex: ['codex'], cursor: ['cursor-agent', 'cursor'], opencode: ['opencode'],
    grok: ['grok'], muse: ['muse'], hermes: ['hermes'], openclaw: ['openclaw'], antigravity: ['agy', 'antigravity'], deepseek: ['dsh'],
  }
  const ownPrograms = { grok: join(home, '.grok', 'bin', process.platform === 'win32' ? 'grok.exe' : 'grok') }
  const apps = process.platform === 'win32'
    ? process.env.LOCALAPPDATA ? Object.fromEntries(Object.entries({ cursor: 'cursor', antigravity: 'Antigravity' }).map(([agent, folder]) => [agent, [join(process.env.LOCALAPPDATA, 'Programs', folder)]])) : {}
    : process.platform === 'darwin'
      ? Object.fromEntries(Object.entries({ codex: 'Codex', cursor: 'Cursor', antigravity: 'Antigravity' }).map(([agent, name]) => [agent, [join('/Applications', `${name}.app`), join(home, 'Applications', `${name}.app`)]]))
      : {}
  return setupAgents.filter(agent =>
    (hostDirs[agent] ? existsSync(hostDirs[agent]) : signs[agent].some(sign => existsSync(join(home, sign))))
    || existsSync(join(data, `install-${agent}.json`))
    || (ownPrograms[agent] !== undefined && existsSync(ownPrograms[agent]))
    || (isOwnHome && (findOnPath(commands[agent]) || apps[agent]?.some(app => existsSync(app)))),
  )
}

export const hasBoardPlugin = directory => {
  const plugin = 'agent-board@agent-board'
  const read = file => {
    try { return JSON.parse(readFileSync(join(directory, file), 'utf8').replace(/^\uFEFF/, '')) } catch { return null }
  }
  const installed = read('plugins/installed_plugins.json')?.plugins?.[plugin]
  // Enabling a plugin in copied settings does not install it on this machine (#1203).
  return Array.isArray(installed) ? installed.length > 0 : installed !== null && typeof installed === 'object'
}

// The person turned the installed plugin off in Claude Code's user settings.
export const isBoardPluginDisabled = directory => {
  try { return JSON.parse(readFileSync(join(directory, 'settings.json'), 'utf8').replace(/^﻿/, ''))?.enabledPlugins?.['agent-board@agent-board'] === false } catch { return false }
}

export const setupRecordChanges = (plan, selected) => [...setupAgents, ...retiredAgents].filter(other => !selected.includes(other)).map(other => join(plan.data, `install-${other}.json`)).filter(file => {
  try {
    const held = JSON.parse(readFileSync(file, 'utf8')).files ?? {}
    return plan.changes.some(change => Object.hasOwn(held, change.file))
  } catch { return false }
})
