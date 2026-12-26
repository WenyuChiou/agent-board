import { existsSync, readFileSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join, resolve } from 'node:path'

// Gemini CLI is retired (#1327): setup neither finds nor offers it. An install from an earlier release is still removable.
export const retiredAgents = ['gemini']

export const setupAgents = ['codex', 'cursor', 'opencode', 'grok', 'muse', 'hermes', 'openclaw', 'antigravity', 'deepseek']

// What a release starts doing that reaches the network or reads files it did not read before, with the version that added
// it, its off switch (#1314), and its Settings panel switch id (#1812). Only shipped uses with a real Settings switch
// belong here; an update from an install record older than an entry asks about it once.
export const newUses = [
  { id: 'version-check', version: '0.27.0', use: 'useVersionCheck', off: 'useVersionCheckOff', switchId: 'settings-version-check-toggle' },
]
const versionParts = value => String(value).split(/[.+-]/).slice(0, 3).map(part => Number.parseInt(part, 10) || 0)
export const isNewer = (one, other) => {
  const [a, b] = [versionParts(one), versionParts(other)]
  const at = a.findIndex((part, i) => part !== b[i])
  return at >= 0 && a[at] > b[at]
}
// The version an install record keeps: the newest use's. Setup, the Settings page and the board script's own setup all
// read it from this list, so each way to set up writes the same record.
export const newestUse = newUses.reduce((newest, one) => isNewer(one.version, newest) ? one.version : newest, '0.0.0')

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

// The install records in a data folder: whose, where, and the files each names. One that cannot be read names none.
export const setupRecords = data => [...setupAgents, ...retiredAgents].map(agent => {
  const file = join(data, `install-${agent}.json`)
  try { return { agent, file, files: Object.keys(JSON.parse(readFileSync(file, 'utf8')).files ?? {}) } } catch { return { agent, file, files: [] } }
})
export const setupRecordChanges = (plan, selected) => setupRecords(plan.data).filter(one => !selected.includes(one.agent) && plan.changes.some(change => one.files.includes(change.file))).map(one => one.file)
