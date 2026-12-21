/**
 * User-authored rules that steer what the knowledge base may record.
 *
 * Edited on the library settings page, stored next to the database, and
 * appended to the extraction system prompt so the model treats them as
 * hard constraints rather than suggestions.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { MODEL_FEATURES, type ModelFeature, type ModelRoute } from './models/route.js'
import { DEFAULT_FORGETTING_POLICY, sanitizeForgettingPolicy, type ForgettingPolicy } from './memory/forgetting.js'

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
  /** Optional dedicated Wiki compiler provider; empty = inherit DSH main session model. */
  wikiProvider: string
  /** Optional dedicated Wiki compiler model; empty = inherit DSH main session model. */
  wikiModel: string
  /** Concurrent Wiki build workers (1..6, default 3). */
  wikiConcurrency: number
  /** Whether newly ingested/updated/OCR documents automatically enqueue background Wiki compilation. */
  autoBuildWiki: boolean
  /** Per-feature model route overrides (extract / wiki / skill-propose / skill-judge / embed / rerank / image). */
  featureRoutes: Partial<Record<ModelFeature, ModelRoute>>
  /** 自动遗忘与时间置信度衰减策略 */
  forgetting: ForgettingPolicy
  /** 是否向主会话模型开放 kb_save 写入工具（默认 false，知识库对模型只读） */
  allowAgentSave: boolean
  /** 是否在用户可见的知识库列表与资料库目录中显示「AI 知识库」（默认 false，隐藏） */
  showAiKnowledgeBase: boolean
  /** 是否只自动归档本轮最终交付的成品（present / 网页剪藏等）；默认 true，不保存中间文件 */
  archiveFinalOnly: boolean
  /** 是否已完成首次使用配置引导 */
  onboardingCompleted: boolean
  /** 是否启用外部文档连接器（腾讯文档/飞书/Notion/金山文档，默认 false） */
  enableExternalConnectors: boolean
}

export interface RulesSettingsStore {
  read(): RulesSettings
  write(patch: Partial<RulesSettings>): RulesSettings
}

function clampConcurrency(value: unknown, fallback: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(1, Math.min(6, Math.round(n)))
}

function sanitizeFeatureRoutes(raw: unknown): Partial<Record<ModelFeature, ModelRoute>> {
  const out: Partial<Record<ModelFeature, ModelRoute>> = {}
  if (!raw || typeof raw !== 'object') return out
  const record = raw as Record<string, unknown>
  for (const feature of MODEL_FEATURES) {
    const val = record[feature]
    if (!val || typeof val !== 'object') continue
    const r = val as Record<string, unknown>
    const provider = typeof r.provider === 'string' ? r.provider.trim().slice(0, 120) : ''
    const model = typeof r.model === 'string' ? r.model.trim().slice(0, 160) : ''
    if (provider && model) out[feature] = { provider, model }
  }
  return out
}

export function createRulesSettingsStore(databasePath: string | undefined, defaults: Partial<RulesSettings> = {}): RulesSettingsStore {
  const defaultRoutes = sanitizeFeatureRoutes(defaults.featureRoutes)
  const initWikiProvider = (defaults.wikiProvider ?? defaultRoutes.wiki?.provider ?? '').trim()
  const initWikiModel = (defaults.wikiModel ?? defaultRoutes.wiki?.model ?? '').trim()
  if (initWikiProvider && initWikiModel && !defaultRoutes.wiki) {
    defaultRoutes.wiki = { provider: initWikiProvider, model: initWikiModel }
  }
  let current: RulesSettings = {
    rules: (defaults.rules ?? '').trim(),
    autoIngest: defaults.autoIngest ?? false,
    wikiSchema: DEFAULT_WIKI_SCHEMA,
    wikiProvider: initWikiProvider,
    wikiModel: initWikiModel,
    wikiConcurrency: clampConcurrency(defaults.wikiConcurrency, 3),
    autoBuildWiki: defaults.autoBuildWiki ?? true,
    featureRoutes: defaultRoutes,
    forgetting: sanitizeForgettingPolicy(defaults.forgetting ?? DEFAULT_FORGETTING_POLICY),
    allowAgentSave: defaults.allowAgentSave ?? false,
    showAiKnowledgeBase: defaults.showAiKnowledgeBase ?? false,
    archiveFinalOnly: defaults.archiveFinalOnly ?? true,
    onboardingCompleted: defaults.onboardingCompleted ?? false,
    enableExternalConnectors: defaults.enableExternalConnectors ?? false,
  }
  const path = databasePath === undefined || databasePath === ':memory:' ? undefined : join(dirname(databasePath), FILE)
  if (path !== undefined) {
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<RulesSettings>
      const loadedRoutes = sanitizeFeatureRoutes(raw.featureRoutes)
      const wikiProvider = typeof raw.wikiProvider === 'string' ? raw.wikiProvider.trim().slice(0, 120) : (loadedRoutes.wiki?.provider ?? current.wikiProvider)
      const wikiModel = typeof raw.wikiModel === 'string' ? raw.wikiModel.trim().slice(0, 160) : (loadedRoutes.wiki?.model ?? current.wikiModel)
      if (wikiProvider && wikiModel && !loadedRoutes.wiki) {
        loadedRoutes.wiki = { provider: wikiProvider, model: wikiModel }
      }
      current = {
        rules: typeof raw.rules === 'string' ? raw.rules.slice(0, MAX_RULES_CHARS) : current.rules,
        autoIngest: typeof raw.autoIngest === 'boolean' ? raw.autoIngest : current.autoIngest,
        wikiSchema: typeof raw.wikiSchema === 'string' ? raw.wikiSchema.slice(0, MAX_SCHEMA_CHARS) : current.wikiSchema,
        wikiProvider,
        wikiModel,
        wikiConcurrency: clampConcurrency(raw.wikiConcurrency, current.wikiConcurrency),
        autoBuildWiki: typeof raw.autoBuildWiki === 'boolean' ? raw.autoBuildWiki : current.autoBuildWiki,
        featureRoutes: loadedRoutes,
        forgetting: sanitizeForgettingPolicy(raw.forgetting ?? current.forgetting),
        allowAgentSave: typeof raw.allowAgentSave === 'boolean' ? raw.allowAgentSave : current.allowAgentSave,
        showAiKnowledgeBase: typeof raw.showAiKnowledgeBase === 'boolean' ? raw.showAiKnowledgeBase : current.showAiKnowledgeBase,
        archiveFinalOnly: typeof raw.archiveFinalOnly === 'boolean' ? raw.archiveFinalOnly : current.archiveFinalOnly,
        onboardingCompleted: typeof raw.onboardingCompleted === 'boolean' ? raw.onboardingCompleted : current.onboardingCompleted,
        enableExternalConnectors: typeof raw.enableExternalConnectors === 'boolean' ? raw.enableExternalConnectors : current.enableExternalConnectors,
      }
    } catch {
      /* first run: keep the configured defaults */
    }
  }
  return {
    read: () => ({ ...current, featureRoutes: { ...current.featureRoutes }, forgetting: { ...current.forgetting } }),
    write(patch) {
      let nextRoutes = patch.featureRoutes !== undefined
        ? sanitizeFeatureRoutes(patch.featureRoutes)
        : { ...current.featureRoutes }
      let nextWikiProvider = typeof patch.wikiProvider === 'string' ? patch.wikiProvider.trim().slice(0, 120) : current.wikiProvider
      let nextWikiModel = typeof patch.wikiModel === 'string' ? patch.wikiModel.trim().slice(0, 160) : current.wikiModel

      if (patch.featureRoutes !== undefined && patch.wikiProvider === undefined && patch.wikiModel === undefined) {
        nextWikiProvider = nextRoutes.wiki?.provider ?? ''
        nextWikiModel = nextRoutes.wiki?.model ?? ''
      } else if (patch.wikiProvider !== undefined || patch.wikiModel !== undefined) {
        if (nextWikiProvider && nextWikiModel) {
          nextRoutes = { ...nextRoutes, wiki: { provider: nextWikiProvider, model: nextWikiModel } }
        } else {
          delete nextRoutes.wiki
        }
      }

      current = {
        rules: typeof patch.rules === 'string' ? patch.rules.slice(0, MAX_RULES_CHARS) : current.rules,
        autoIngest: typeof patch.autoIngest === 'boolean' ? patch.autoIngest : current.autoIngest,
        wikiSchema: typeof patch.wikiSchema === 'string' ? patch.wikiSchema.slice(0, MAX_SCHEMA_CHARS) : current.wikiSchema,
        wikiProvider: nextWikiProvider,
        wikiModel: nextWikiModel,
        wikiConcurrency: patch.wikiConcurrency === undefined ? current.wikiConcurrency : clampConcurrency(patch.wikiConcurrency, current.wikiConcurrency),
        autoBuildWiki: typeof patch.autoBuildWiki === 'boolean' ? patch.autoBuildWiki : current.autoBuildWiki,
        featureRoutes: nextRoutes,
        forgetting: patch.forgetting !== undefined
          ? sanitizeForgettingPolicy({ ...current.forgetting, ...patch.forgetting })
          : current.forgetting,
        allowAgentSave: typeof patch.allowAgentSave === 'boolean' ? patch.allowAgentSave : current.allowAgentSave,
        showAiKnowledgeBase: typeof patch.showAiKnowledgeBase === 'boolean' ? patch.showAiKnowledgeBase : current.showAiKnowledgeBase,
        archiveFinalOnly: typeof patch.archiveFinalOnly === 'boolean' ? patch.archiveFinalOnly : current.archiveFinalOnly,
        onboardingCompleted: typeof patch.onboardingCompleted === 'boolean' ? patch.onboardingCompleted : current.onboardingCompleted,
        enableExternalConnectors: typeof patch.enableExternalConnectors === 'boolean' ? patch.enableExternalConnectors : current.enableExternalConnectors,
      }
      if (path !== undefined) {
        try { writeFileSync(path, JSON.stringify(current, null, 2), { mode: 0o600 }) } catch { /* keep the in-memory value */ }
      }
      return { ...current, featureRoutes: { ...current.featureRoutes }, forgetting: { ...current.forgetting } }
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
