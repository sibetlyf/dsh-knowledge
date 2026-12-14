/**
 * User-authored rules that steer what the knowledge base may record.
 *
 * Edited on the library settings page, stored next to the database, and
 * appended to the extraction system prompt so the model treats them as
 * hard constraints rather than suggestions.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const FILE = 'rules-settings.json'
const MAX_RULES_CHARS = 4000

export interface RulesSettings {
  /** Free-form rules, one per line, e.g. "不要收录会议闲聊". */
  rules: string
}

export interface RulesSettingsStore {
  read(): RulesSettings
  write(patch: Partial<RulesSettings>): RulesSettings
}

export function createRulesSettingsStore(databasePath: string | undefined, defaults: Partial<RulesSettings> = {}): RulesSettingsStore {
  let current: RulesSettings = { rules: (defaults.rules ?? '').trim() }
  const path = databasePath === undefined || databasePath === ':memory:' ? undefined : join(dirname(databasePath), FILE)
  if (path !== undefined) {
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<RulesSettings>
      if (typeof raw.rules === 'string') current = { rules: raw.rules.slice(0, MAX_RULES_CHARS) }
    } catch {
      /* first run: keep the configured defaults */
    }
  }
  return {
    read: () => ({ ...current }),
    write(patch) {
      if (typeof patch.rules === 'string') current = { rules: patch.rules.slice(0, MAX_RULES_CHARS) }
      if (path !== undefined) {
        try { writeFileSync(path, JSON.stringify(current, null, 2), { mode: 0o600 }) } catch { /* keep the in-memory value */ }
      }
      return { ...current }
    },
  }
}

/** Rules block for the extraction prompt; empty when the user wrote none. */
export function renderRulesSection(rules: string): string {
  const trimmed = rules.trim()
  if (trimmed.length === 0) return ''
  return [
    '',
    'USER RULES (hard constraints from the workspace owner; they override the generic guidance above):',
    trimmed,
    'Apply these rules when deciding skip/create/update/conflict and when choosing a destination. If a rule forbids storing something, return skip for it even when it otherwise looks reusable.',
  ].join('\n')
}
