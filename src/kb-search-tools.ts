import { randomUUID } from 'node:crypto'
import { isAiKnowledgeBaseName } from './default-bases.js'
import type { KnowledgeProvider } from './provider.js'
import type { RuntimeContextLike, ToolDefinitionLike, ToolRunContextLike } from './runtime.js'
import {
  blendGraphNeighbors,
  formatReferences,
  rrfFuse,
  searchSourceKeyword,
  searchWikiGraph,
  searchWikiKeyword,
  type RetrievalCounts,
  type RetrievalReference,
  type RetrievalSnapshot,
} from './knowledge-retrieval.js'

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
async function wikiPagesForBase(provider: KnowledgeProvider, baseId: string): Promise<import('./wiki/store.js').WikiPageRecord[]> {
  const value: unknown = provider.listWikiPages?.(baseId)
  const resolved = value !== null && typeof value === 'object' && typeof (value as PromiseLike<unknown>).then === 'function'
    ? await (value as PromiseLike<unknown>)
    : value
  return Array.isArray(resolved) ? resolved as import('./wiki/store.js').WikiPageRecord[] : []
}

async function activeWikiPages(provider: KnowledgeProvider, bases: Array<{ id: string }>): Promise<import('./wiki/store.js').WikiPageRecord[]> {
  const pages: import('./wiki/store.js').WikiPageRecord[] = []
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
  pages: import('./wiki/store.js').WikiPageRecord[]
}

async function sourceEntriesFor(ctx: SearchContext): Promise<Array<{ id: string; title: string; body: string; knowledgeBaseId: string }>> {
  const projectId = projectIdOf(ctx.exec)
  try {
    const result = await ctx.provider.search({
      text: ctx.query,
      limit: 100,
      knowledgeBaseIds: ctx.bases.filter(base => base.status === undefined || base.status === 'active').map(base => base.id),
      ...(projectId === undefined ? {} : { projectId }),
    }, ctx.exec.signal)
    return result.map(hit => hit.entry)
  } catch {
    return []
  }
}

function newSnapshot(tool: RetrievalSnapshot['tool'], exec: ToolRunContextLike, query: string, mode: RetrievalSnapshot['mode'], counts: RetrievalCounts, references: RetrievalReference[]): RetrievalSnapshot {
  return {
    callId: typeof exec.callId === 'string' && exec.callId.length > 0 ? exec.callId : randomUUID(),
    tool,
    query,
    createdAt: new Date().toISOString(),
    mode,
    counts,
    references,
  }
}

/**
 * 三个检索工具共同复用一套内核（对齐 llm_wiki 的 wiki.search / source.search / graph.search）：
 *  - kb_search：Wiki 关键词 + 原始资料关键词排名做 RRF，再按 30% 名额做一跳图谱扩展；
 *  - kb_source_search：只搜原始资料（知识文档正文与标题）；
 *  - kb_graph_search：只走关系图（匹配实体 + 一跳邻居）。
 * 每次成功的检索都会写一条会话快照，供对话侧边栏显示引用与关系图。
 */
export function createKbSearchTools(ctx: RuntimeContextLike, provider: KnowledgeProvider, options: { showAiKnowledgeBase?: () => boolean } = {}): ToolDefinitionLike[] {
  const kbSearch: ToolDefinitionLike = {
    name: 'kb_search',
    description: '检索用户资料库：Wiki 关键词 + 原始资料关键词（标题/文件名/正文整句加权）+ 关系图一跳扩展，按 RRF 融合成统一排序，返回带编号的引用（id、来源、摘要、关系）。优先用它查资料、历史结论、事实与来源；需要只搜原始资料或只查关系时再用 kb_source_search / kb_graph_search。传 query="目录" 看总览。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '检索关键词、文件名或问题；传「目录」查看全部资料库与最近文件。' },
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
      const searchCtx: SearchContext = { provider, exec, query, limit, bases, pages }
      const wikiKeyword = searchWikiKeyword(pages, query, Math.max(limit * 4, 30))
      const sourceKeyword = searchSourceKeyword(await sourceEntriesFor(searchCtx), query, Math.max(limit * 4, 30))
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
      const snapshot = newSnapshot('kb_search', exec, query, mode, counts, references)
      recordSnapshot(provider, exec, snapshot)
      return formatReferences(references, { mode, counts })
    },
  }

  const kbSourceSearch: ToolDefinitionLike = {
    name: 'kb_source_search',
    description: '只检索原始资料（用户上传的文件、PDF/Office/OCR、网页剪藏、会话产出等知识文档；不含 Wiki 摘要）。采用与 kb_search 相同的关键词打分：文件名/标题整句/正文整句与词项权重；结果带编号、原文片段与可读 id。需要严格依据原始资料回答时使用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '在原始资料中查找的关键词或原句。' },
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
      const searchCtx: SearchContext = { provider, exec, query, limit, bases, pages: [] }
      const all = searchSourceKeyword(await sourceEntriesFor(searchCtx), query, Math.max(limit * 4, 30))
      const references = all.slice(0, limit)
      const counts: RetrievalCounts = { tokenHits: 0, sourceHits: all.length, graphHits: 0, returned: references.length }
      recordSnapshot(provider, exec, newSnapshot('kb_source_search', exec, query, 'keyword', counts, references))
      return formatReferences(references, { mode: 'source', counts })
    },
  }

  const kbGraphSearch: ToolDefinitionLike = {
    name: 'kb_graph_search',
    description: '关系图检索：按实体/概念名称在 Wiki 关系图中找匹配页，并返回一跳邻居（[[wikilink]] 与 frontmatter related 形成的连接）。匹配页在前、邻居在后，带 related_to 关系来源。适用于“谁和谁有关、反链、上下游、相关概念”等问题。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '实体、概念或主题名称（尽量简短）。' },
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
      const pages = await activeWikiPages(provider, bases)
      const references = searchWikiGraph(pages, query, limit)
      const counts: RetrievalCounts = { tokenHits: 0, sourceHits: 0, graphHits: references.length, returned: references.length }
      recordSnapshot(provider, exec, newSnapshot('kb_graph_search', exec, query, 'hybrid', counts, references))
      return formatReferences(references, { mode: 'graph', counts })
    },
  }

  return [kbSearch, kbSourceSearch, kbGraphSearch]
}
