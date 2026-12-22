import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isAiKnowledgeBaseName } from './default-bases.js'
import type { KnowledgeEntry } from './domain.js'
import type { KnowledgeProvider } from './provider.js'
import type { RuntimeContextLike, ToolDefinitionLike, ToolRunContextLike } from './runtime.js'
import type { WikiPageRecord } from './wiki/store.js'
import {
  RetrievalDocumentCache,
  blendGraphNeighbors,
  buildRelationStructure,
  formatReferences,
  rrfFuse,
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

const textOutput = {
  schema: { type: 'string' },
  render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
} as const

function asRecord(raw: unknown): Record<string, unknown> {
  return raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : {}
}

function clampLimit(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? Math.max(1, Math.min(10, Math.round(raw))) : 5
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

async function sourceEntriesFor(ctx: SearchContext, analysis: QueryFilterAnalysis): Promise<KnowledgeEntry[]> {
  const projectId = projectIdOf(ctx.exec)
  const knowledgeBaseIds = ctx.bases.filter(base => base.status === undefined || base.status === 'active').map(base => base.id)
  // 类型过滤词（PPT/PDF/表格…）不参与原文检索：用剩下的实质词找候选；
  // 只有类型词时用空查询枚举活跃文档，再按元数据过滤。
  const substantive = analysis.substantiveTerms.join(' ')
  const text = substantive.length > 0 ? substantive : (analysis.hasFilters ? '' : ctx.query)
  const run = (queryText: string): Promise<Array<{ entry: KnowledgeEntry }>> => ctx.provider.search({
    text: queryText,
    limit: 100,
    knowledgeBaseIds,
    ...(projectId === undefined ? {} : { projectId }),
  }, ctx.exec.signal)
  const attempt = async (queryText: string): Promise<Array<{ entry: KnowledgeEntry }>> => {
    try { return await run(queryText) } catch { return [] }
  }
  let result = await attempt(text)
  // 有些远程/测试 provider 不实现空查询：退回原始查询再试一次。
  if (result.length === 0 && text !== ctx.query) result = await attempt(ctx.query)
  return result.map(hit => hit.entry)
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
    description: '检索用户资料库的唯一入口：内部自动执行 Wiki 关键词 + 原始资料关键词（标题/文件名/正文整句加权）打分，按 RRF（k=60）融合成统一排序，再按原项目机制做关系图一跳扩展；返回带编号的引用（id、来源、摘要、关系）。原始资料与关系图是内部通道，不需要也不应分开调用。query 只放用户原话里的关键名词/动作词：用户说「PPT 模板」就传「PPT 模板」，不要只传「PPT」，也不要自行添加用户没提到的公司、人名、项目名等命名实体；工具会要求所有实质关键词同时命中。传 query="目录" 看总览。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '用户原话中的关键名词/动作词组合（如「PPT 模板」，不要只写「PPT」，不要附加用户没提到的命名实体）；所有实质关键词会同时命中。传「目录」查看全部资料库与最近文件。' },
        limit: { type: 'integer', description: '返回条数，默认 5，最大 10。' },
      },
      required: ['query'],
    },
    output: textOutput,
    isConcurrencySafe: () => true,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      const args = asRecord(raw)
      const query = typeof args.query === 'string' ? args.query.trim() : ''
      if (query.length === 0) throw new Error('query 不能为空')
      const limit = clampLimit(args.limit)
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
      const wikiKeyword = searchWikiKeyword(pages, query, Math.max(limit * 4, 30), searchOptions)
      const sourceKeyword = searchSourceKeyword(await sourceEntriesFor(searchCtx, analysis), query, Math.max(limit * 4, 30), searchOptions)
      // RRF（k=60）：Wiki 关键词排名 + 原始资料关键词排名各贡献 1/(60+rank)。
      const fused = rrfFuse([
        { channel: 'wiki', refs: wikiKeyword },
        { channel: 'source', refs: sourceKeyword },
      ])
      // 原项目的图谱融合：融合排名后取前 20 个种子，一跳邻居按 1/(seed rank+1) 打分；
      // 无向量命中时占 30% 名额，不足自动还给关键词/原始资料结果。
      const blended = blendGraphNeighbors(pages, fused, limit)
      const references = blended.references
      const mode: RetrievalSnapshot['mode'] = blended.graphHits > 0 ? 'hybrid' : 'keyword'
      const counts: RetrievalCounts = {
        tokenHits: wikiKeyword.length,
        sourceHits: sourceKeyword.length,
        graphHits: blended.graphHits,
        returned: references.length,
      }
      const relations = references.length > 0 ? buildRelationStructure(pages, references) : undefined
      const snapshot = newSnapshot('kb_search', exec, query, mode, counts, references, relations)
      recordSnapshot(provider, exec, snapshot)
      return formatReferences(references, { mode, counts })
    },
  }

  return [kbSearch]
}
