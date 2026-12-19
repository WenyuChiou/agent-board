import type { Lang } from './i18n'

export type SettingsLang = Lang | 'auto'

export const isSettingsLang = (value: unknown): value is SettingsLang =>
  value === 'auto' || value === 'en' || value === 'zh-TW' || value === 'zh-CN'

export const settingsLangOf = (text: string | null): SettingsLang | null => {
  try {
    const data: unknown = JSON.parse(text ?? '')
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return null
    const lang = (data as Record<string, unknown>).lang
    return isSettingsLang(lang) ? lang : null
  } catch { return null }
}

// Whether the daily check for a new version is on (#1819): no file or no key means on, `versionCheck: false` means off, and text
// that is not a JSON object means off too, as the check never runs on a file it cannot read.
export const versionCheckOf = (text: string | null): boolean => {
  if (text === null) return true
  try {
    const data: unknown = JSON.parse(text)
    return data !== null && typeof data === 'object' && !Array.isArray(data) && (data as Record<string, unknown>).versionCheck !== false
  } catch { return false }
}

// Automatic is an explicit choice to follow the system, including over a baked language.
export const boardLanguage = (flag: Lang | 'auto' | null, saved: SettingsLang | null, baked: Lang | null, system: Lang | null): Lang => {
  const picked = flag ?? saved ?? baked
  return picked === 'auto' || picked === null ? system ?? 'en' : picked
}

export const isLanguageOverridden = (flag: Lang | 'auto' | null, saved: SettingsLang | null, baked: Lang | null, system: Lang | null): boolean => {
  if (flag === null) return false
  const effectiveWithFlag = boardLanguage(flag, saved, baked, system)
  const effectiveWithoutFlag = boardLanguage(null, saved, baked, system)
  return effectiveWithFlag !== effectiveWithoutFlag
}

// Both page settings preserve unknown keys and refuse to replace a damaged JSON object; `isBlankRefused` refuses a blank file too.
export const withBoardSettings = (text: string | null, patch: Record<string, unknown>, isBlankRefused = false): string | null => {
  if (isBlankRefused && text !== null && text.trim() === '') return null
  try {
    const data: unknown = text === null || text.trim() === '' ? {} : JSON.parse(text)
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return null
    return `${JSON.stringify({ ...(data as Record<string, unknown>), ...patch }, null, 2)}\n`
  } catch { return null }
}
