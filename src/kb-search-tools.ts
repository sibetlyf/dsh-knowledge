import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isAiKnowledgeBaseName } from './default-bases.js'
import type { KnowledgeEntry, SearchHit } from './domain.js'
import type { KnowledgeProvider } from './provider.js'
import type { RuntimeContextLike, ToolDefinitionLike, ToolRunContextLike } from './runtime.js'
import type { WikiPageRecord } from './wiki/store.js'
import {
  RetrievalDocumentCache,
  WikiGraphCache,
  blendGraphNeighbors,
  buildRelationStructure,
  formatReferences,
  hybridConfidence,
  rrfFuse,
  sourceCopyFusionKeys,
  searchSourceKeyword,
  searchWikiKeyword,
  type RetrievalCounts,
  type RetrievalReference,
  type RetrievalRelationStructure,
  type RetrievalSnapshot,
} from './knowledge-retrieval.js'
import {
  RetrievalFilterLexiconStore,
  corpusSignature,
  type LexiconCorpusDocument,
  type LexiconStorageAdapter,
  type QueryFilterAnalysis,
} from './retrieval-filter-lexicon.js'
import { adaptiveCutoff, isExhaustiveQuery, stripExhaustiveIntent } from './retrieval/adaptive-search.js'
import { selectKnowledgePassages } from './retrieval-passages.js'

const textOutput = {
  schema: { type: 'string' },
  render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
} as const

function asRecord(raw: unknown): Record<string, unknown> {
  return raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : {}
}

type KbSearchMode = 'full' | 'compact'
const FULL_MAX_LIMIT = 10
const COMPACT_MAX_LIMIT = 50
const ADAPTIVE_MAX_DEFAULT = 32
const ADAPTIVE_MAX_EXHAUSTIVE = 50
const ADAPTIVE_DETAIL_LIMIT = 6
const CONFIDENCE_AUTO_MAX_FULL = 50
const CONFIDENCE_AUTO_MAX_COMPACT = 100
const MAX_OFFSET = 2000

function clampLimit(raw: unknown, mode: KbSearchMode): number {
  const max = mode === 'compact' ? COMPACT_MAX_LIMIT : FULL_MAX_LIMIT
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(1, Math.min(max, Math.round(raw)))
  return 5
}

function parseOffset(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0
  return Math.max(0, Math.min(MAX_OFFSET, Math.trunc(raw)))
}

function parseMode(raw: unknown): KbSearchMode {
  return raw === 'compact' ? 'compact' : 'full'
}

function parseMinConfidence(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined
  return Math.max(0, Math.min(1, raw))
}

/**
 * 解析返回条数策略：
 * 1. 显式传 limit → 尊重调用方指定的条数；
 * 2. 未传 limit 但传了 minConfidence → 按置信度门槛取全部合格结果（安全上限 50/100）；
 * 3. 都未传且 offset === 0 → 开启 Adaptive-k 动态数量截断（普通查询上限 32、宽泛单词上限 12、汇总盘点类上限 50），不再死卡 5 条。
 */
function resolveSearchLimit(
  raw: unknown,
  mode: KbSearchMode,
  minConfidence: number | undefined,
  offset: number,
  exhaustive: boolean,
): { limit: number; autoByConfidence: boolean; adaptive: boolean; exhaustive: boolean } {
  const explicit = typeof raw === 'number' && Number.isFinite(raw)
  if (!explicit && minConfidence !== undefined) {
    return { limit: mode === 'compact' ? CONFIDENCE_AUTO_MAX_COMPACT : CONFIDENCE_AUTO_MAX_FULL, autoByConfidence: true, adaptive: false, exhaustive }
  }
  if (!explicit && offset === 0) {
    const cap = mode === 'compact'
      ? COMPACT_MAX_LIMIT
      : (exhaustive ? ADAPTIVE_MAX_EXHAUSTIVE : ADAPTIVE_MAX_DEFAULT)
    return { limit: cap, autoByConfidence: false, adaptive: true, exhaustive }
  }
  return { limit: clampLimit(raw, mode), autoByConfidence: false, adaptive: false, exhaustive }
}

/** 关键词原始分 → 0..1 的平滑置信度（仅用于筛选/展示，不参与 RRF 主体）。 */
function confidenceOfReference(ref: RetrievalReference): number {
  if (typeof ref.confidence === 'number' && Number.isFinite(ref.confidence)) return ref.confidence
  const keywordScore = ref.keywordScore ?? 0
  if (!(keywordScore > 0)) return 0
  return Math.round((1 - Math.exp(-keywordScore / 60)) * 1000) / 1000
}

function sessionIdOf(exec: ToolRunContextLike): string | undefined {
  const id = exec.agent?.session?.id
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

function projectIdOf(exec: ToolRunContextLike): string | undefined {
  const cwd = exec.agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.trim().length > 0 ? cwd : undefined
}

/** 工具执行时没有直接给出 turn；从当前会话已有事件里取最大的 turn 号。 */
function currentTurnOf(exec: ToolRunContextLike): number | undefined {
  try {
    const events = exec.agent?.session?.snapshotEvents?.() ?? []
    let max = 0
    for (const event of events) {
      const turn = Number((event as { data?: { turn?: unknown } } | undefined)?.data?.turn)
      if (Number.isFinite(turn) && turn > max) max = turn
    }
    return max > 0 ? max : undefined
  } catch {
    return undefined
  }
}

function recordSnapshot(provider: KnowledgeProvider, exec: ToolRunContextLike, snapshot: RetrievalSnapshot): void {
  if (snapshot.references.length === 0) return
  const sessionId = sessionIdOf(exec)
  const trinity = provider.trinity
  if (sessionId === undefined || trinity === undefined) return
  try {
    trinity.recordRetrievalSnapshot(sessionId, snapshot)
  } catch { /* 侧边栏展示失败不影响检索本身 */ }
}

/**
 * provider 在运行时通常被 KnowledgeProviderRouter 包了一层 Proxy：即便本地实现的
 * listWikiPages 是同步的，经过路由后也会变成 Promise。这里同时兼容同步与异步返回。
 */
async function wikiPagesForBase(provider: KnowledgeProvider, baseId: string): Promise<WikiPageRecord[]> {
  const value: unknown = provider.listWikiPages?.(baseId)
  const resolved = value !== null && typeof value === 'object' && typeof (value as PromiseLike<unknown>).then === 'function'
    ? await (value as PromiseLike<unknown>)
    : value
  return Array.isArray(resolved) ? resolved as WikiPageRecord[] : []
}

async function activeWikiPages(provider: KnowledgeProvider, bases: Array<{ id: string }>): Promise<WikiPageRecord[]> {
  const pages: WikiPageRecord[] = []
  for (const base of bases) {
    for (const page of await wikiPagesForBase(provider, base.id)) pages.push(page)
  }
  return pages
}

interface SearchContext {
  provider: KnowledgeProvider
  exec: ToolRunContextLike
  query: string
  limit: number
  bases: Array<{ id: string; name: string; status?: string }>
  pages: WikiPageRecord[]
}

async function sourceEntriesFor(ctx: SearchContext, analysis: QueryFilterAnalysis, depth = 100): Promise<Array<KnowledgeEntry & { bm25Score?: number; providerScore?: number }>> {
  const projectId = projectIdOf(ctx.exec)
  const knowledgeBaseIds = ctx.bases.filter(base => base.status === undefined || base.status === 'active').map(base => base.id)
  // 类型过滤词（PPT/PDF/表格…）不参与原文检索：用剩下的实质词找候选；
  // 只有类型词时用空查询枚举活跃文档，再按元数据过滤。
  const substantive = analysis.substantiveTerms.join(' ')
  const text = substantive.length > 0 ? substantive : (analysis.hasFilters ? '' : ctx.query)
  const target = Math.max(100, Math.min(300, Math.trunc(depth)))
  const run = (queryText: string, offset: number): Promise<SearchHit[]> => ctx.provider.search({
    text: queryText,
    limit: 100,
    offset,
    knowledgeBaseIds,
    ...(projectId === undefined ? {} : { projectId }),
  }, ctx.exec.signal)
  const attempt = async (queryText: string, offset: number): Promise<SearchHit[]> => {
    try { return await run(queryText, offset) } catch { return [] }
  }
  const collect = async (queryText: string): Promise<Array<KnowledgeEntry & { bm25Score?: number; providerScore?: number }>> => {
    const entries: Array<KnowledgeEntry & { bm25Score?: number; providerScore?: number }> = []
    const seen = new Set<string>()
    let offset = 0
    while (entries.length < target && offset <= MAX_OFFSET) {
      const batch = await attempt(queryText, offset)
      if (batch.length === 0) break
      let added = 0
      for (const hit of batch) {
        if (seen.has(hit.entry.id)) continue
        seen.add(hit.entry.id)
        entries.push({ ...hit.entry, ...(typeof hit.bm25Score === 'number' ? { bm25Score: hit.bm25Score } : {}), ...(typeof hit.score === 'number' ? { providerScore: hit.score } : {}) })
        added += 1
        if (entries.length >= target) break
      }
      // 旧版远程 provider 不识别 offset 时会回传相同的首页：没有新增就停止。
      if (batch.length < 100 || added === 0) break
      offset += batch.length
    }
    return entries
  }
  let result = await collect(text)
  // 有些远程/测试 provider 不实现空查询：退回原始查询再试一次。
  if (result.length === 0 && text !== ctx.query) result = await collect(ctx.query)
  return result
}

/** 本地 provider 的词典默认落在数据库同级的 retrieval-filter-lexicon.json；远程/内存 provider 不落盘。 */
function providerLexiconPath(provider: KnowledgeProvider): string | undefined {
  try {
    const dbPath: unknown = (provider as unknown as { dbPath?: unknown }).dbPath
    if (typeof dbPath !== 'string' || dbPath.length === 0 || dbPath === ':memory:') return undefined
    return join(dirname(dbPath), 'retrieval-filter-lexicon.json')
  } catch {
    return undefined
  }
}

function createFileLexiconStorage(path: string): LexiconStorageAdapter {
  return {
    read: () => {
      try {
        return existsSync(path) ? readFileSync(path, 'utf8') : undefined
      } catch {
        return undefined
      }
    },
    write: (json: string) => {
      try {
        mkdirSync(dirname(path), { recursive: true })
        const temp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
        writeFileSync(temp, json, 'utf8')
        renameSync(temp, path)
      } catch { /* 词典落盘是 best-effort，不影响检索 */ }
    },
  }
}

function pageToLexiconDocument(page: WikiPageRecord): LexiconCorpusDocument {
  const extra = page as WikiPageRecord & { tags?: readonly string[]; relPath?: string; extension?: string }
  return {
    title: page.title,
    slug: page.slug,
    citationsJson: page.citationsJson,
    ...(Array.isArray(extra.tags) ? { tags: extra.tags } : {}),
    ...(typeof extra.relPath === 'string' ? { relPath: extra.relPath } : {}),
    ...(typeof extra.extension === 'string' ? { extension: extra.extension } : {}),
  }
}

function entryToLexiconDocument(entry: KnowledgeEntry): LexiconCorpusDocument {
  const extra = entry as KnowledgeEntry & { relPath?: unknown; extension?: unknown; contentKind?: unknown; mime?: unknown }
  return {
    title: entry.title,
    tags: entry.tags,
    group: entry.group,
    ...(typeof extra.relPath === 'string' ? { relPath: extra.relPath } : {}),
    ...(typeof extra.extension === 'string' ? { extension: extra.extension } : {}),
    ...(typeof extra.contentKind === 'string' ? { contentKind: extra.contentKind } : {}),
    ...(typeof extra.mime === 'string' ? { mime: extra.mime } : {}),
  }
}

export interface KbSearchToolsOptions {
  /** Optional local diagnostics, including searches with no returned references. */
  onSearchTrace?: (trace: {
    snapshot: RetrievalSnapshot
    analysis: QueryFilterAnalysis
    candidateDepth: number
    sourceEntries: readonly KnowledgeEntry[]
    wiki: readonly RetrievalReference[]
    source: readonly RetrievalReference[]
    ranked: readonly RetrievalReference[]
    direct: readonly RetrievalReference[]
    limit: number
    adaptiveOptions?: Parameters<typeof adaptiveCutoff>[2]
    cutoff?: { cutoffReason: string; topScore: number; totalQualified: number }
  }) => void
  showAiKnowledgeBase?: () => boolean
  /** 过滤词典 JSON 路径；缺省从本地 provider 数据库位置推导，未指定且无法推导时仅用内存词典。 */
  lexiconPath?: string
  /** 过滤词典刷新 TTL（默认 6 小时；语料变化会提前触发懒刷新）。 */
  lexiconTtlMs?: number
  /** 测试注入时钟。 */
  now?: () => number
}

function newSnapshot(
  tool: RetrievalSnapshot['tool'], exec: ToolRunContextLike, query: string, mode: RetrievalSnapshot['mode'],
  counts: RetrievalCounts, references: RetrievalReference[], relations?: RetrievalRelationStructure,
): RetrievalSnapshot {
  const turn = currentTurnOf(exec)
  return {
    callId: typeof exec.callId === 'string' && exec.callId.length > 0 ? exec.callId : randomUUID(),
    tool,
    query,
    createdAt: new Date().toISOString(),
    ...(turn === undefined ? {} : { turn }),
    mode,
    counts,
    references,
    ...(relations === undefined ? {} : { relations }),
  }
}

/**
 * 三个检索工具共同复用一套内核（对齐 llm_wiki 的 wiki.search / source.search / graph.search）：
 *  - kb_search：唯一对 agent 暴露的检索入口，内部自动跑 Wiki 关键词 + 原始资料
 *    关键词排名做 RRF，再按 30% 名额做一跳图谱扩展；
 *  - 原始资料搜索与关系图扩展都是内部通道，由 kb_search 统一打分，agent 不分别选择、
 *    也不能手工拆分排序。
 * 每次成功的检索都会写一条会话快照，供对话侧边栏显示引用与关系图。
 */
export function createKbSearchTools(ctx: RuntimeContextLike, provider: KnowledgeProvider, options: KbSearchToolsOptions = {}): ToolDefinitionLike[] {
  const now = options.now ?? (() => Date.now())
  const documentCache = new RetrievalDocumentCache({ now })
  const graphCache = new WikiGraphCache()
  const sourceCopyCache: NonNullable<Parameters<typeof sourceCopyFusionKeys>[2]> = new Map()
  const lexiconFile = options.lexiconPath !== undefined && options.lexiconPath.trim().length > 0
    ? options.lexiconPath
    : providerLexiconPath(provider)
  const lexiconStore = new RetrievalFilterLexiconStore({
    ...(lexiconFile === undefined ? {} : { storage: createFileLexiconStorage(lexiconFile) }),
    now,
    ...(options.lexiconTtlMs === undefined ? {} : { ttlMs: options.lexiconTtlMs }),
  })
  let lexiconPagesSignature: string | undefined
  let lexiconDocuments: LexiconCorpusDocument[] = []

  /**
   * 懒刷新过滤词典：看板/文档元数据签名变化立即刷新，否则 TTL（默认 6h）到期后的第一次检索刷新。
   * 没有后台定时器，不阻止 Node 测试进程退出。
   */
  const refreshLexicon = async (pages: WikiPageRecord[]): Promise<void> => {
    try {
      const pageDocuments = pages.map(pageToLexiconDocument)
      const pagesSignature = corpusSignature({ pages: pageDocuments })
      if (lexiconPagesSignature === pagesSignature && !lexiconStore.isStale(undefined, now())) return
      let documents = lexiconDocuments
      try {
        if (typeof provider.list === 'function') {
          const listed = await provider.list({ status: 'active', limit: 100 })
          documents = listed.items.map(entryToLexiconDocument)
        }
      } catch { /* 保留上一次的文档元数据快照 */ }
      lexiconStore.refreshIfStale({ pages: pageDocuments, documents }, { force: true, now: now() })
      lexiconDocuments = documents
      lexiconPagesSignature = pagesSignature
    } catch { /* 词典刷新失败时继续用已有/内置词典检索 */ }
  }

  const kbSearch: ToolDefinitionLike = {
    name: 'kb_search',
    description: '检索用户资料库的唯一入口：内部自动执行 Wiki 关键词 + 原始资料关键词（标题/文件名/正文整句加权）打分，按 RRF（k=60）融合成统一排序，再按原项目机制做关系图扩展；返回带编号的引用（id、来源、摘要、段落证据位置、关系、置信度）。原始资料与关系图是内部通道，不需要也不应分开调用。query 只放用户原话里的关键名词/动作词，不要加用户没提到的命名实体，也不要塞整段背景；中文及文件类型限定保留严格主体匹配，英文信息查询支持词形与部分关键词召回，模板（模板文件）按元数据过滤，不会命中只在正文提到“模板”的普通文档。示例问法：查财报用 {"query":"中国移动 2026 财报 股息"}；找论文用 {"query":"论文 Agent 缓存"}；盘点用 {"query":"列出所有 PPT 模板","mode":"compact","limit":10}；阈值筛选用 {"query":"论文","mode":"compact","minConfidence":0.5}。传 query="目录" 看总览；需要分页时用 mode="compact" + offset；minConfidence 可过滤低置信度。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '用户原话中的关键名词/动作词组合（主题 + 限定词，例如 "中国移动 2026 财报 股息"；不要写整句问题，不要附加用户没提到的人名/项目名）；中文及文件类型限定使用严格主体匹配，英文信息查询支持合理的词形与部分关键词匹配。模板按元数据过滤；传 "目录" 查看全部资料库与最近文件。' },
        limit: { type: 'integer', description: '返回条数：显式 limit 时 full 最大 10、compact 最大 50；省略 limit 时按置信度自适应返回。若同时传了 minConfidence 但省略 limit，则按置信度阈值返回全部合格结果（full 安全上限 50、compact 100），不再按默认 5 条硬截断。' },
        offset: { type: 'integer', description: '分页偏移，默认 0；同一 query 下用 0、10、20… 取后续结果；分页/批量时建议用 compact。' },
        mode: { type: 'string', enum: ['full', 'compact'], description: 'full（默认，带摘要）或 compact（紧凑批量清单，不带摘要）。' },
        minConfidence: { type: 'number', description: '可选 0..1 混合置信度门槛；低于门槛的结果会被过滤（阈值模式不混入图谱邻居）。只传它不传 limit 时按阈值取全部合格结果（有安全上限）。置信度 = 0.6×关键词/Wiki 置信度 + 0.4×最终 RRF/图谱得分归一化值；关键词基础分为 1-exp(-keywordScore/60)。' },
      },
      required: ['query'],
    },
    output: textOutput,
    isConcurrencySafe: () => true,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      const args = asRecord(raw)
      const rawQuery = typeof args.query === 'string' ? args.query.trim() : ''
      if (rawQuery.length === 0) throw new Error('query 不能为空')
      const exhaustive = isExhaustiveQuery(rawQuery)
      const cleanedQuery = exhaustive ? stripExhaustiveIntent(rawQuery) : rawQuery
      const query = cleanedQuery.length > 0 ? cleanedQuery : rawQuery
      const searchMode = parseMode(args.mode)
      const offset = parseOffset(args.offset)
      const minConfidence = parseMinConfidence(args.minConfidence)
      const { limit, autoByConfidence, adaptive } = resolveSearchLimit(args.limit, searchMode, minConfidence, offset, exhaustive)
      const bases = (await provider.listKnowledgeBases(exec.signal)).filter(base => base.status === 'active')
      const baseNameById = new Map(bases.map(base => [base.id, base.name]))

      // 总览模式：目录 + 最近文件清单（不写检索快照）
      if (/^(?:index|目录|总览|list|文件列表|全部文件)$/iu.test(query)) {
        const lines = ['## 知识库目录']
        const shownBases = bases.filter(base => options.showAiKnowledgeBase?.() === true || !isAiKnowledgeBaseName(base.name))
        for (const base of shownBases) {
          const wikiCount = (await wikiPagesForBase(provider, base.id)).length
          lines.push(`- **${base.name}**（${wikiCount} 页 Wiki）${base.description ? `：${base.description.slice(0, 60)}` : ''}`)
        }
        const recent = await provider.list({ status: 'active', limit: 25 }, exec.signal).catch(() => ({ items: [] }))
        const visibleDocs = recent.items.filter(item => options.showAiKnowledgeBase?.() === true || !isAiKnowledgeBaseName(baseNameById.get(item.knowledgeBaseId) ?? ''))
        if (visibleDocs.length > 0) {
          lines.push('', `## 最近文档列表（展示 ${visibleDocs.length} 篇，可直接用 kb_read 读取）`)
          for (const entry of visibleDocs.slice(0, 25)) {
            const kbName = baseNameById.get(entry.knowledgeBaseId) ?? entry.knowledgeBaseId
            const folder = entry.group ? ` / ${entry.group}` : ''
            lines.push(`- **${entry.title}** | id: \`${entry.id}\` | 位置: ${kbName}${folder}`)
          }
        }
        const wikiIndex = provider.wikiIndexMarkdown?.()
        if (wikiIndex) lines.push('', '## Wiki 索引节选', wikiIndex.slice(0, 1800))
        return lines.join('\n')
      }

      const pages = await activeWikiPages(provider, bases)
      await refreshLexicon(pages)
      const analysis = lexiconStore.analyze(query)
      const searchCtx: SearchContext = { provider, exec, query, limit, bases, pages }
      const searchOptions = { lexicon: lexiconStore.data, analysis, cache: documentCache }
      // Broad single-term questions are intrinsically underspecified. Keep their
      // output compact while giving multi-term/exhaustive queries more candidates.
      const broadAdaptive = adaptive && !exhaustive && !analysis.hasFilters && analysis.substantiveTerms.length <= 1
      const englishInformationQuery = !analysis.hasFilters && analysis.substantiveTerms.length > 0
        && analysis.substantiveTerms.every(term => /^[a-z0-9][a-z0-9_-]*$/u.test(term))
      const adaptiveLimit = broadAdaptive ? Math.min(limit, englishInformationQuery ? 6 : 12) : limit
      const requestedDepth = autoByConfidence ? 300 : offset + (broadAdaptive ? 25 : limit)
      const candidateDepth = Math.min(300, Math.max(requestedDepth * 4, 30))
      const wikiKeyword = searchWikiKeyword(pages, query, candidateDepth, searchOptions)
      const sourceEntries = await sourceEntriesFor(searchCtx, analysis, Math.min(300, Math.max(100, requestedDepth * 4)))
      const sourceKeyword = searchSourceKeyword(sourceEntries, query, candidateDepth, searchOptions)
      const wikiHitIds = new Set(wikiKeyword.map(ref => ref.wikiSlug))
      const fusionKeys = sourceCopyFusionKeys(pages.filter(page => wikiHitIds.has(page.slug)), sourceEntries, sourceCopyCache)
      // RRF（k=60）：Wiki 关键词排名 + 原始资料关键词排名各贡献 1/(60+rank)。
      const fused = rrfFuse([
        { channel: 'wiki', refs: wikiKeyword },
        { channel: 'source', refs: sourceKeyword },
      ], undefined, fusionKeys)
      const withHybridConfidence = (ref: RetrievalReference): RetrievalReference => {
        const keywordConfidence = confidenceOfReference(ref)
        const withKeyword = { ...ref, confidence: keywordConfidence }
        const score = hybridConfidence(withKeyword)
        const terms = analysis.substantiveTerms
        const relaxedEnglish = adaptive && !exhaustive && !analysis.hasFilters && terms.length > 1 && terms.every(term => /^[a-z0-9][a-z0-9_-]*$/u.test(term))
        const coverage = relaxedEnglish ? Math.min(1, (ref.matchedTerms?.length ?? 0) / terms.length) : 1
        // Preserve partial matches as candidates but avoid letting one generic
        // match receive the same ranking confidence as a complete query match.
        return { ...withKeyword, hybridConfidence: Math.round(score * (0.65 + 0.35 * coverage) * 1_000) / 1_000 }
      }
      // minConfidence 使用混合置信度（关键词/Wiki 置信度 0.6 + 最终 RRF/图谱得分归一化 0.4）。
      const scoredFused = fused.map(withHybridConfidence)
      const eligible = scoredFused
        .filter(ref => minConfidence === undefined || (ref.hybridConfidence ?? 0) >= minConfidence)

      // Adaptive-k 动态数量截断：有几篇真相关就返几篇（普通查询上限 32，宽泛单词上限 12，汇总盘点上限 50），不再死卡 5 条。
      // 必须先按 hybridConfidence 降序排列，否则 RRF 名次顺序与置信度顺序不一致会误判“断崖”。
      const adaptiveOptions = adaptive
        ? {
          minAbsoluteScore: exhaustive ? 0.18 : 0.24,
          minRelativeRatio: exhaustive ? 0.30 : (englishInformationQuery ? 0.75 : 0.58),
          minKeep: exhaustive ? 1 : 6,
          maxKeep: adaptiveLimit,
          buffer: exhaustive ? 2 : 1,
          minDropRatio: exhaustive ? 0.25 : 0.30,
        }
        : undefined
      const adaptiveEligible = adaptive
        ? [...eligible].sort((left, right) => (right.hybridConfidence ?? 0) - (left.hybridConfidence ?? 0))
        : eligible
      const adaptiveCut = adaptiveOptions !== undefined
        ? adaptiveCutoff(adaptiveEligible, ref => ref.hybridConfidence ?? 0, adaptiveOptions)
        : undefined
      const effectiveLimit = adaptiveCut !== undefined ? Math.max(1, adaptiveCut.items.length) : limit
      const directPage = adaptiveCut !== undefined ? adaptiveCut.items : eligible.slice(offset, offset + limit)
      // 图谱扩展只用于默认首屏 full 检索；分页/批量/置信度过滤只使用直接关键词命中，
      // 避免关联邻居混进批量清单或导致翻页顺序漂移。
      const useGraph = searchMode === 'full' && offset === 0 && minConfidence === undefined
      const graphBase = adaptiveCut !== undefined ? adaptiveCut.items : fused
      const graph = graphBase.length > 0 ? graphCache.get(pages) : undefined
      const graphResult = useGraph && graphBase.length > 0 ? blendGraphNeighbors(pages, graphBase, effectiveLimit, graph) : undefined
      let references = graphResult === undefined
        ? directPage
        : graphResult.references.map(withHybridConfidence)
      let graphHits = graphResult?.graphHits ?? 0
      if (graphResult !== undefined && adaptiveCut !== undefined && adaptiveOptions !== undefined) {
        // 自适应模式不允许低置信度图谱邻居顶掉已经过断崖筛选的直接命中。
        const floor = Math.max(adaptiveOptions.minAbsoluteScore, adaptiveCut.topScore * adaptiveOptions.minRelativeRatio)
        const directIds = new Set(directPage.map(ref => ref.id))
        const keptGraph = references.filter(ref => !directIds.has(ref.id) && (ref.hybridConfidence ?? 0) >= floor)
        references = [...directPage, ...keptGraph].slice(0, adaptiveLimit)
        graphHits = references.filter(ref => ref.channels.includes('graph')).length
      }
      if (searchMode === 'full') {
        const detailLimit = adaptive ? ADAPTIVE_DETAIL_LIMIT : references.length
        const sourcesById = new Map(sourceEntries.map(entry => [entry.id, entry]))
        const pagesBySlug = new Map(pages.map(page => [page.slug, page]))
        references = references.map((ref, index) => {
          if (index >= detailLimit) return ref
          const source = sourcesById.get(ref.sourceReadId ?? ref.readId)
          const page = ref.wikiSlug === undefined ? undefined : pagesBySlug.get(ref.wikiSlug)
          const body = source?.body ?? page?.contentMd
          if (!body) return ref
          const readId = source?.id ?? ref.readId
          const passages = selectKnowledgePassages(body, query).map(passage => ({ ...passage, readId }))
          if (passages.length === 0) return ref
          return { ...ref, snippet: passages[0]!.text, evidencePassages: passages }
        })
      }
      const mode: RetrievalSnapshot['mode'] = graphHits > 0 ? 'hybrid' : 'keyword'
      const hasMore = adaptiveCut !== undefined
        ? adaptiveCut.totalQualified > references.length || eligible.length > references.length
        : graphResult === undefined
          ? eligible.length > offset + references.length
          : fused.length > references.length
      const counts: RetrievalCounts = {
        tokenHits: wikiKeyword.length,
        sourceHits: sourceKeyword.length,
        graphHits,
        returned: references.length,
      }
      // compact / 分页 / 阈值模式也保留关系结构卡片（只用于展示，不增加引用）。
      const relations = references.length > 0 ? buildRelationStructure(pages, references, undefined, graph) : undefined
      const snapshot = {
        ...newSnapshot('kb_search', exec, query, mode, counts, references, relations),
        offset, hasMore, searchMode,
      }
      if (options.onSearchTrace) {
        const { cutoffReason, topScore, totalQualified } = adaptiveCut ?? {}
        options.onSearchTrace({
          snapshot, analysis, candidateDepth, sourceEntries, wiki: wikiKeyword, source: sourceKeyword,
          ranked: adaptiveEligible, direct: directPage, limit,
          ...(adaptiveOptions && { adaptiveOptions }),
          ...(cutoffReason !== undefined && topScore !== undefined && totalQualified !== undefined
            && { cutoff: { cutoffReason, topScore, totalQualified } }),
        })
      }
      recordSnapshot(provider, exec, snapshot)
      return formatReferences(references, {
        mode, counts, startIndex: offset, hasMore, compact: searchMode === 'compact',
        ...(minConfidence === undefined ? {} : { minConfidence }),
        ...(autoByConfidence ? { autoByConfidence: true, autoLimit: limit } : {}),
        ...(adaptive ? { adaptive: true, detailLimit: ADAPTIVE_DETAIL_LIMIT, totalQualified: adaptiveCut?.totalQualified ?? eligible.length } : {}),
      })
    },
  }

  return [kbSearch]
}
