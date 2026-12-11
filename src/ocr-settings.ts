/**
 * OCR settings edited from the library sidebar.
 *
 * Defaults come from the plugin configuration (cordis.patch.yml); anything the
 * user saves from the sidebar is stored next to the database and wins.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export interface OcrDefaults {
  enabled: boolean
  baseUrl: string
  model: string
  apiKey?: string
  timeoutMs: number
  maxPages: number
}

export type OcrSettings = OcrDefaults

export interface OcrSettingsStore {
  read(): OcrSettings
  write(patch: Partial<OcrDefaults>): OcrSettings
}

const FILE = 'ocr-settings.json'

function trimUrl(value: string): string {
  return value.trim().replace(/\/+$/u, '')
}

export function createOcrSettingsStore(databasePath: string | undefined, defaults: OcrDefaults): OcrSettingsStore {
  let current: OcrSettings = { ...defaults }
  const path = databasePath === undefined || databasePath === ':memory:' ? undefined : join(dirname(databasePath), FILE)
  if (path !== undefined) {
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<OcrDefaults>
      current = {
        enabled: typeof raw.enabled === 'boolean' ? raw.enabled : current.enabled,
        baseUrl: typeof raw.baseUrl === 'string' && raw.baseUrl.trim().length > 0 ? trimUrl(raw.baseUrl) : current.baseUrl,
        model: typeof raw.model === 'string' && raw.model.trim().length > 0 ? raw.model.trim() : current.model,
        ...(typeof raw.apiKey === 'string' && raw.apiKey.trim().length > 0 ? { apiKey: raw.apiKey.trim() } : {}),
        timeoutMs: typeof raw.timeoutMs === 'number' && raw.timeoutMs > 0 ? raw.timeoutMs : current.timeoutMs,
        maxPages: typeof raw.maxPages === 'number' && raw.maxPages > 0 ? raw.maxPages : current.maxPages,
      }
    } catch {
      /* first run or unreadable file: keep the configured defaults */
    }
  }
  return {
    read: () => ({ ...current }),
    write(patch) {
      const nextApiKey = patch.apiKey === undefined
        ? current.apiKey
        : patch.apiKey.trim().length === 0 ? undefined : patch.apiKey.trim()
      current = {
        enabled: patch.enabled ?? current.enabled,
        baseUrl: patch.baseUrl === undefined ? current.baseUrl : trimUrl(patch.baseUrl),
        model: patch.model === undefined ? current.model : patch.model,
        ...(nextApiKey === undefined ? {} : { apiKey: nextApiKey }),
        timeoutMs: patch.timeoutMs === undefined ? current.timeoutMs : patch.timeoutMs,
        maxPages: patch.maxPages === undefined ? current.maxPages : patch.maxPages,
      }
      if (path !== undefined) {
        try { writeFileSync(path, JSON.stringify(current, null, 2), { mode: 0o600 }) } catch { /* keep the in-memory value */ }
      }
      return { ...current }
    },
  }
}
