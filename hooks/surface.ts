// Pure decision function: decides whether `agent-board` with no flags should print
// plain text, start the terminal board (--watch), or open the desktop web page.
//
// CI keeps a text read for scripts. Agents and non-interactive calls open the page.
// An interactive terminal uses the terminal board over SSH or without a display,
// and opens the page on a desktop.

export type Surface = 'text' | 'terminal' | 'page'

// Variables set inside an active agent session (not user-profile config/home folders
// like OPENCODE_CONFIG_DIR or HERMES_HOME, which a person may set over SSH; #1283).
export const AGENT_ENV_VARS = [
  'CLAUDECODE',
  'CLAUDE_CODE',
  'CODEX_THREAD_ID',
  'CURSOR_AGENT',
  'CURSOR_SESSION_ID',
  'OPENCODE',
  'GEMINI_CLI',
  'GROK_SESSION_ID',
  'MUSE_SESSION_ID',
  'HERMES_SESSION_ID',
  'AGENT_BOARD_AGENT',
  'AGENT_BOARD_SESSION_ID',
  'AGENT_BOARD_HOST_PID',
  'AGENT_BOARD_HOST_STARTED',
] as const

export type SurfaceInput = {
  env?: Record<string, string | undefined>
  isTty?: boolean
  platform?: NodeJS.Platform
}

export const pickSurface = ({
  env = process.env,
  isTty = Boolean(process.stdout?.isTTY),
  platform = process.platform,
}: SurfaceInput = {}): Surface => {
  if (env.CI && env.CI !== '0' && env.CI !== 'false') return 'text'
  if (AGENT_ENV_VARS.some(name => {
    const val = env[name]
    return typeof val === 'string' && val.length > 0 && val !== '0' && val !== 'false'
  })) {
    return 'page'
  }
  if (!isTty) return 'page'

  const isSsh = Boolean((env.SSH_CONNECTION && env.SSH_CONNECTION.length > 0) || (env.SSH_TTY && env.SSH_TTY.length > 0))
  if (isSsh) return 'terminal'

  if (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    return 'terminal'
  }

  return 'page'
}

// An address that only its own network can reach: private, shared (RFC 6598), link-local, loopback.
const INNER_ADDRESS = /^(?:10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|::1$|f[cd][\da-f]{2}:|fe[89ab][\da-f]:)/i
const isInnerAddress = (address: string): boolean => INNER_ADDRESS.test(address.replace(/^::ffff:/i, ''))
const isAddress = (text: string): boolean => /^[\d.]+$|:/.test(text)

// What `ssh` connects to in the forwarding hint: SSH_CONNECTION's server address (its third
// field), else the host name, with `-p <port>` when its fourth field is a valid port other
// than 22 (#1283). A cloud server knows only its own inner address, which a person who came in from
// outside cannot reach: then the hint says `yours`, words that stand for the name they log in with (#1298).
export const sshTargetOf = (env: Record<string, string | undefined>, yours: string): string => {
  const parts = (env.SSH_CONNECTION ?? '').trim().split(/\s+/)
  const [client = '', , server = ''] = parts
  const isReachable = isAddress(server) && (!isInnerAddress(server) || isInnerAddress(client))
  const host = isReachable ? server : server === '' ? env.HOSTNAME || yours : yours
  const port = isAddress(server) && /^\d{1,5}$/.test(parts[3] ?? '') ? Number(parts[3]) : 0
  return port >= 1 && port <= 65535 && port !== 22 ? `-p ${port} ${host}` : host
}

// The page's port, from its address: a URL leaves out its scheme's default port.
export const pagePortOf = (url: string): number => {
  const parsed = new URL(url)
  return Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80))
}
