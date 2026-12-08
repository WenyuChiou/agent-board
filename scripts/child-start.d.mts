import type { ChildProcess, ChildProcessWithoutNullStreams, SpawnOptions, SpawnSyncOptions, SpawnSyncReturns } from 'node:child_process'

export const startedIn: string
export const useDataFolder: (folder: string | undefined) => void
export const dataFolder: () => string
export const permitStarts: () => void
export const isRefused: (file: string) => boolean
export const findProgram: (name: string, options?: {
  named?: string | undefined
  recorded?: string | undefined
  extensions?: string[]
  // `[function, ...arguments]`, called with `isRefused` after the arguments, or 'path' for a PATH scan.
  searches?: ('path' | [(...given: any[]) => string | null | undefined, ...unknown[]])[]
}) => string | undefined
// The Codex setup uses now: --codex-bin, else the recorded one while it can still run, else PATH's (#2212).
export const selectCodex: (options?: { named?: string | undefined, recorded?: string | undefined, onRefused?: (file: string) => void }) => string | undefined
type Own = { nodeArgs?: string[] }
export const prepare: (file: string, args: string[], options?: SpawnOptions & { beforeYes?: 'recorded-node', tools?: string[] }) => [string, string[], SpawnOptions]
export const startProgram: (file: string, args: string[], options?: SpawnOptions & { beforeYes?: 'recorded-node', tools?: string[] }) => ChildProcessWithoutNullStreams
export const startProgramSync: (file: string, args: string[], options?: SpawnSyncOptions & { beforeYes?: 'recorded-node', tools?: string[] }) => SpawnSyncReturns<string>
export const startOwn: (script: string, args: string[], options?: SpawnSyncOptions & Own) => SpawnSyncReturns<string>
export const startOwnAsync: (script: string, args: string[], options?: SpawnOptions & Own) => ChildProcess
export const systemProgram: (name: string) => string | undefined
export const startHelper: (file: string, args: string[], options?: SpawnOptions) => ChildProcess
export const startHelperSync: (file: string, args: string[], options?: SpawnSyncOptions) => SpawnSyncReturns<string | Buffer>
