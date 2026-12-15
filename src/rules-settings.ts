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
const MAX_SCHEMA_CHARS = 6000

/** Default wiki schema: conventions the LLM follows when compiling and maintaining Wiki pages. */
export const DEFAULT_WIKI_SCHEMA = [
  '你是知识库的 Wiki 维护者。每篇 Wiki 页面都写给「人」看，而不是给 agent 当记忆。',
  '页面结构：frontmatter（title / summary / links）→ 当前状态 → 已定决策 → 未决问题 → 主题小节。',
  '当前状态：一段话，读者失忆后只凭这一页就能重建现状并知道下一步做什么。',
  '已定决策：谁、何时、定了什么、放弃了什么。',
  '未决问题：负责人 + 下一步。',
  '每个小节必须带 [c:chunk-id] 引用；没有依据不写。',
  '维护流程：新来源入库时更新相关页面、index.md 与 log.md；回答完可把值得留下的结论用 wiki_save_answer 回填。',
  '命名：slug 用英文小写或拼音，跨页链接写 [[slug]]。',
].join('\n')

export interface RulesSettings {
  /** Free-form rules, one per line, e.g. "不要收录会议闲聊". */
  rules: string
  /** Whether every finished turn is considered for automatic ingestion. */
  autoIngest: boolean
  /** Editable Wiki schema (conventions / workflow). */
  wikiSchema: string
}

export interface RulesSettingsStore {
  read(): RulesSettings
  write(patch: Partial<RulesSettings>): RulesSettings
}

export function createRulesSettingsStore(databasePath: string | undefined, defaults: Partial<RulesSettings> = {}): RulesSettingsStore {
  let current: RulesSettings = { rules: (defaults.rules ?? '').trim(), autoIngest: defaults.autoIngest ?? true, wikiSchema: DEFAULT_WIKI_SCHEMA }
  const path = databasePath === undefined || databasePath === ':memory:' ? undefined : join(dirname(databasePath), FILE)
  if (path !== undefined) {
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<RulesSettings>
      current = {
        rules: typeof raw.rules === 'string' ? raw.rules.slice(0, MAX_RULES_CHARS) : current.rules,
        autoIngest: typeof raw.autoIngest === 'boolean' ? raw.autoIngest : current.autoIngest,
        wikiSchema: typeof raw.wikiSchema === 'string' ? raw.wikiSchema.slice(0, MAX_SCHEMA_CHARS) : current.wikiSchema,
      }
    } catch {
      /* first run: keep the configured defaults */
    }
  }
  return {
    read: () => ({ ...current }),
    write(patch) {
      current = {
        rules: typeof patch.rules === 'string' ? patch.rules.slice(0, MAX_RULES_CHARS) : current.rules,
        autoIngest: typeof patch.autoIngest === 'boolean' ? patch.autoIngest : current.autoIngest,
        wikiSchema: typeof patch.wikiSchema === 'string' ? patch.wikiSchema.slice(0, MAX_SCHEMA_CHARS) : current.wikiSchema,
      }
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
