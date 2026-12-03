import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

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
const realOf = folder => { try { return realpathSync.native(folder) } catch { return resolve(folder) } }
const isPackageBin = folder => basename(folder).toLowerCase() === '.bin' && basename(dirname(folder)).toLowerCase() === 'node_modules'
// The project a folder is in: the outermost folder at or above it holding .git, else the nearest holding package.json.
// The home folder, a folder above it and a drive's root are never one, so a marker there takes nothing off PATH.
const projectOf = folder => {
  const home = realOf(homedir()), above = []
  for (let at = realOf(folder); at !== dirname(at) && !isInside(home, at); at = dirname(at)) above.push(at)
  return above.findLast(at => existsSync(join(at, '.git'))) ?? above.find(at => existsSync(join(at, 'package.json')))
}
// Setup starts codex before the person's yes, as that codex may start node, so setup, the npm launcher and the programs
// they start search no folder of a project (#2195): no node_modules/.bin (npx and npm put those first), no empty or
// relative entry (it is read from the folder a program is started in), and nothing in the project setup is started in.
export const dropProjectFromPath = () => {
  let project
  try { project = projectOf(process.cwd()) } catch {}
  const isKept = entry => {
    const folder = process.platform === 'win32' ? entry.replace(/^"(.*)"$/, '$1') : entry
    return isAbsolute(folder) && [resolve(folder), realOf(folder)].every(full => !isPackageBin(full) && !(project && isInside(full, project)))
  }
  for (const key of Object.keys(process.env)) if (key.toLowerCase() === 'path') process.env[key] = (process.env[key] ?? '').split(delimiter).filter(isKept).join(delimiter)
}

export const findOnPath = (commands, extensions = ['.exe', '.cmd', '.bat', '.com', '.ps1']) => {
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
        if (stat.isFile() && (process.platform === 'win32' || (stat.mode & 0o111) !== 0)) return file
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
