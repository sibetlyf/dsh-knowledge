/**
 * Dream (每日整理) settings edited from the library settings page.
 *
 * Defaults come from the plugin configuration (cordis.patch.yml); anything saved
 * from the UI is stored next to the database and wins on the next read.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { normalizeDreamTime } from './config.js'
import type { DreamSettings } from './dream.js'

const FILE = 'dream-settings.json'

export interface DreamSettingsStore {
  read(): DreamSettings
  write(patch: Partial<DreamSettings>): DreamSettings
}

export function createDreamSettingsStore(databasePath: string | undefined, defaults: DreamSettings): DreamSettingsStore {
  let current: DreamSettings = { ...defaults }
  const path = databasePath === undefined || databasePath === ':memory:' ? undefined : join(dirname(databasePath), FILE)
  if (path !== undefined) {
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<DreamSettings>
      current = {
        enabled: typeof raw.enabled === 'boolean' ? raw.enabled : current.enabled,
        time: typeof raw.time === 'string' ? normalizeDreamTime(raw.time) : current.time,
        timeZone: typeof raw.timeZone === 'string' && raw.timeZone.trim().length > 0 ? raw.timeZone.trim() : current.timeZone,
        baseName: typeof raw.baseName === 'string' && raw.baseName.trim().length > 0 ? raw.baseName.trim() : current.baseName,
        maxInputChars: typeof raw.maxInputChars === 'number' && raw.maxInputChars > 0 ? raw.maxInputChars : current.maxInputChars,
        retentionDays: typeof raw.retentionDays === 'number' && raw.retentionDays > 0 ? raw.retentionDays : current.retentionDays,
      }
    } catch {
      /* first run or unreadable file: keep the configured defaults */
    }
  }
  return {
    read: () => ({ ...current }),
    write(patch) {
      current = {
        enabled: patch.enabled ?? current.enabled,
        time: patch.time === undefined ? current.time : normalizeDreamTime(patch.time),
        timeZone: patch.timeZone === undefined || patch.timeZone.trim().length === 0 ? current.timeZone : patch.timeZone.trim(),
        baseName: patch.baseName === undefined || patch.baseName.trim().length === 0 ? current.baseName : patch.baseName.trim(),
        maxInputChars: patch.maxInputChars === undefined || patch.maxInputChars <= 0 ? current.maxInputChars : patch.maxInputChars,
        retentionDays: patch.retentionDays === undefined || patch.retentionDays <= 0 ? current.retentionDays : patch.retentionDays,
      }
      if (path !== undefined) {
        try { writeFileSync(path, JSON.stringify(current, null, 2), { mode: 0o600 }) } catch { /* keep the in-memory value */ }
      }
      return { ...current }
    },
  }
}
