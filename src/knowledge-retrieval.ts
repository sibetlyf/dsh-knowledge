/**
 * 资料库检索核心：与 llm_wiki v0.6.13 的关键词检索 / 原始资料搜索 / 关系图扩展
 * 保持同一套机制（暂时不启用 embedding 通道）：
 *  - 查询分词：英文/数字按词，CJK 同时产出二元组、单字和整词，过滤停用词；
 *  - 关键词打分：文件名精确 +200、标题整句 +50、正文整句每次 +20（最多 10 次）、
 *    标题 token ×5、正文 token ×1；
 *  - 原始资料搜索：同一套 score_file 逻辑作用在知识文档上，返回原文片段；
 *  - 关系图搜索：[[wikilink]] / frontmatter related 形成一跳邻接，匹配页 10000+度、
 *    邻居 5000+度；
 *  - 融合：Wiki 关键词排名 + 原始资料关键词排名做 RRF（k=60），随后按原项目的
 *    自适应名额混入图谱邻居（无向量命中时占 30%）。
 */
import type { KnowledgeEntry } from './domain.js'
import type { WikiPageRecord } from './wiki/store.js'
import { passesTermCooccurrence, queryTerms, wikiTokens } from './wiki/search.js'

export const RRF_K = 60
export const FILENAME_EXACT_BONUS = 200
export const PHRASE_IN_TITLE_BONUS = 50
export const PHRASE_IN_CONTENT_PER_OCC = 20
export const MAX_PHRASE_OCC_COUNTED = 10
export const TITLE_TOKEN_WEIGHT = 5
export const CONTENT_TOKEN_WEIGHT = 1
export const SNIPPET_CONTEXT = 80
export const MAX_GRAPH_SEEDS = 20
export const MIN_GRAPH_RESULT_RATIO = 0.15
export const MAX_GRAPH_RESULT_RATIO = 0.30

export type ReferenceKind = 'wiki' | 'document'
export type ReferenceChannel = 'wiki' | 'source' | 'graph'
export type ReferenceSourceLabel = 'Wiki' | 'Source' | 'Graph'

export interface RetrievalReference {
  /** 稳定唯一 id：wiki:<kbId>:<slug> 或 document 的 entry id（前缀 doc:） */
  id: string
  /** 直接传给 kb_read 的 id（wiki:<slug> 或文档 entryId） */
  readId: string
  kind: ReferenceKind
  title: string
  /** 展示用的主要来源标签；同时命中多路时以首个为主，其余见 channels */
  source: ReferenceSourceLabel
  channels: ReferenceChannel[]
  snippet: string
  /** 最终 RRF / 图混合分 */
  score: number
  /** 关键词原始分（用于同分排序与排查） */
  keywordScore?: number
  knowledgeBaseId?: string
  wikiSlug?: string
  /** 关系图中连接的种子标题（来自图谱扩展/图谱搜索） */
  graphRelations?: string[]
  relation?: 'matched' | 'neighbor'
}

export interface RetrievalCounts {
  /** Wiki 关键词命中数量（候选池） */
  tokenHits: number
  /** 原始资料关键词命中数量（候选池） */
  sourceHits: number
  /** 最终进入结果的图谱邻居数量 */
  graphHits: number
  /** 最终返回的引用条数 */
  returned: number
}

export interface RetrievalRelationNode {
  id: string
  title: string
  kind: 'reference' | 'context'
  /** 对应 references[].id；context 邻接页没有引用条目 */
  referenceId?: string
}

export interface RetrievalRelationEdge {
  source: string
  target: string
  relation: 'wikilink' | 'related'
}

export interface RetrievalRelationStructure {
  nodes: RetrievalRelationNode[]
  edges: RetrievalRelationEdge[]
}

export interface RetrievalSnapshot {
  callId: string
  tool: 'kb_search' | 'kb_source_search' | 'kb_graph_search'
  query: string
  createdAt: string
  /** 本次检索所在的 DSH 回合号（1 起）；供主会话在对应回答后展示卡片 */
  turn?: number
  mode: 'keyword' | 'hybrid'
  counts: RetrievalCounts
  references: RetrievalReference[]
  /** 成功检索得到的知识关系结构（引用页 + 一跳上下文 + 链接方向） */
  relations?: RetrievalRelationStructure
}

export interface KeywordFields {
  title: string
  fileName: string
  content: string
}

export interface KeywordScore {
  score: number
  titleMatch: boolean
  snippet: string
}

const STOP_WORDS = new Set([
  '的', '是', '了', '什么', '在', '有', '和', '与', '对', '从',
  'the', 'is', 'a', 'an', 'what', 'how', 'are', 'was', 'were',
  'do', 'does', 'did', 'be', 'been', 'being', 'have', 'has', 'had',
  'it', 'its', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by',
  'this', 'that', 'these', 'those',
])
const CJK_RE = /[\u3400-\u9fff]/
const SEPARATOR_PUNCT = new Set('，。！？、；：“”‘’（）·～…'.split(''))

export function isQuerySeparator(ch: string): boolean {
  if (/\s/u.test(ch)) return true
  const code = ch.codePointAt(0) ?? 0
  if (code >= 0x21 && code <= 0x7e && !/[A-Za-z0-9_]/.test(ch)) return true
  return SEPARATOR_PUNCT.has(ch)
}

export function isStopWord(token: string): boolean {
  return STOP_WORDS.has(token)
}

/** llm_wiki tokenize_query 的等价实现：CJK 二元组 + 单字 + 整词，去重并排序。 */
export function tokenizeQuery(query: string): string[] {
  const raw: string[] = []
  let current = ''
  for (const ch of String(query ?? '').toLowerCase()) {
    if (isQuerySeparator(ch)) {
      if (current) raw.push(current)
      current = ''
    } else current += ch
  }
  if (current) raw.push(current)
  const out: string[] = []
  for (const token of raw) {
    const chars = [...token]
    if (chars.length <= 1 || isStopWord(token)) continue
    if (chars.some(ch => CJK_RE.test(ch)) && chars.length > 2) {
      for (let i = 0; i + 1 < chars.length; i += 1) out.push(chars[i]! + chars[i + 1]!)
      for (const ch of chars) if (!isStopWord(ch)) out.push(ch)
      out.push(token)
    } else {
      out.push(token)
    }
  }
  return [...new Set(out)].sort()
}

/**
 * 多词组查询才启用我们原有的词共现精度门控；单个连续短语/单词交给 llm_wiki
 * 的分层打分（否则「架构设计」这类包含性查询会被 67% 覆盖率门槛误杀）。
 */
const QUERY_FILLER_TERMS = new Set(['怎么', '如何', '什么', '哪些', '哪个', '为什么', '是否', '请', '帮我', '我要', '查找', '搜索', '一下', '介绍', '相关', '关于', '查', '找', '搜', '看'])

function termMatchedForGate(raw: string, textLower: string): boolean {
  if (textLower.includes(raw)) return true
  const tokens = wikiTokens(raw)
  if (tokens.length === 0) return false
  if (tokens.length === 1) return textLower.includes(tokens[0]!)
  let hit = 0
  for (const token of tokens) if (textLower.includes(token)) hit += 1
  return hit / tokens.length >= 0.67
}

function passesPrecisionGate(query: string, text: string): boolean {
  // 把空格分隔的词进一步按中英文/数字边界拆开：「PPT模板」「Transformer架构」
  // 都要拆成两个实质关键词，而不是当成一个短语走宽松路径。
  const parts = String(query ?? '').trim()
    .split(/[\s,，、;；|｜/]+/u)
    .flatMap(part => part.match(/[A-Za-z0-9][A-Za-z0-9_.+-]*|[\u3400-\u9fff]+/gu) ?? [])
  const substantive = parts.filter(part => {
    const lower = part.toLowerCase()
    if (QUERY_FILLER_TERMS.has(lower)) return false
    const terms = queryTerms(lower)
    return terms.length > 0 && !terms.every(term => term.isGenericTime)
  })
  if (substantive.length === 0) return true
  // 所有实质关键词必须同时命中；不能因为命中「ppt」这一文件类型词就召回所有 PPT。
  if (!passesTermCooccurrence(query, text)) return false
  const lower = text.toLowerCase()
  for (const term of substantive) {
    if (!termMatchedForGate(term.toLowerCase(), lower)) return false
  }
  return true
}

export function trimQueryPunctuation(value: string): string {
  const chars = [...String(value ?? '').trim()]
  let start = 0
  let end = chars.length
  while (start < end && isQuerySeparator(chars[start]!)) start += 1
  while (end > start && isQuerySeparator(chars[end - 1]!)) end -= 1
  return chars.slice(start, end).join('')
}

export function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let from = 0
  for (;;) {
    const idx = haystack.indexOf(needle, from)
    if (idx < 0) break
    count += 1
    from = idx + needle.length
  }
  return count
}

export function tokenMatchScore(text: string, tokens: readonly string[]): number {
  const lower = text.toLowerCase()
  let hits = 0
  for (const token of tokens) if (lower.includes(token)) hits += 1
  return hits
}

/** llm_wiki build_snippet：围绕首个锚点取前后 80 个字符。 */
export function buildSnippet(content: string, anchor: string): string {
  const chars = [...content]
  if (chars.length === 0) return ''
  const lower = content.toLowerCase()
  const needle = anchor.toLowerCase()
  const byteIdx = needle ? lower.indexOf(needle) : -1
  let matchChar = 0
  if (byteIdx > 0) {
    // 把 UTF-16 索引安全地映射到字符位置
    matchChar = [...content.slice(0, byteIdx)].length
  }
  const queryChars = Math.max(1, [...anchor].length)
  const startChar = Math.max(0, matchChar - SNIPPET_CONTEXT)
  const endChar = Math.min(chars.length, matchChar + queryChars + SNIPPET_CONTEXT)
  let snippet = chars.slice(startChar, endChar).join('').replace(/\n/g, ' ')
  if (startChar > 0) snippet = `...${snippet}`
  if (endChar < chars.length) snippet = `${snippet}...`
  return snippet
}

/** llm_wiki score_file：字段精确度与整句命中优先于零散 token 命中。 */
export function scoreKeywordFields(input: KeywordFields, query: string): KeywordScore | undefined {
  const tokens = tokenizeQuery(query)
  const phrase = trimQueryPunctuation(query.toLowerCase())
  if (tokens.length === 0 && phrase.length === 0) return undefined
  const titleText = `${input.title} ${input.fileName}`
  const titleLower = titleText.toLowerCase()
  const contentLower = input.content.toLowerCase()
  const stem = input.fileName.trimEnd().replace(/\.[^.]+$/u, '').toLowerCase()
  const filenameExact = phrase.length > 0 && stem === phrase
  const titleHasPhrase = phrase.length > 0 && titleLower.includes(phrase)
  const contentPhraseOcc = Math.min(countOccurrences(contentLower, phrase), MAX_PHRASE_OCC_COUNTED)
  const titleTokenScore = tokenMatchScore(titleText, tokens)
  const contentTokenScore = tokenMatchScore(input.content, tokens)
  if (!filenameExact && !titleHasPhrase && contentPhraseOcc === 0 && titleTokenScore === 0 && contentTokenScore === 0) return undefined
  const score = (filenameExact ? FILENAME_EXACT_BONUS : 0)
    + (titleHasPhrase ? PHRASE_IN_TITLE_BONUS : 0)
    + contentPhraseOcc * PHRASE_IN_CONTENT_PER_OCC
    + titleTokenScore * TITLE_TOKEN_WEIGHT
    + contentTokenScore * CONTENT_TOKEN_WEIGHT
  const anchor = contentPhraseOcc > 0
    ? phrase
    : tokens.find(token => contentLower.includes(token)) ?? query
  return {
    score,
    titleMatch: titleTokenScore > 0 || titleHasPhrase,
    snippet: buildSnippet(input.content, anchor),
  }
}

export function wikiReferenceId(page: Pick<WikiPageRecord, 'kbId' | 'slug'>): string {
  return `wiki:${page.kbId}:${page.slug}`
}

export function wikiReference(page: WikiPageRecord, patch: Partial<RetrievalReference> & { keywordScore?: number } = {}): RetrievalReference {
  return {
    id: wikiReferenceId(page),
    readId: `wiki:${page.slug}`,
    kind: 'wiki',
    title: page.title,
    source: 'Wiki',
    channels: ['wiki'],
    snippet: page.summary?.trim() || buildSnippet(page.contentMd, ''),
    score: 0,
    knowledgeBaseId: page.kbId,
    wikiSlug: page.slug,
    ...patch,
  }
}

/** Wiki 页关键词检索：按 llm_wiki 的 score_file 打分。 */
export function searchWikiKeyword(pages: readonly WikiPageRecord[], query: string, limit = 30): RetrievalReference[] {
  const out: RetrievalReference[] = []
  for (const page of pages) {
    // 保留原有精度门控：多词组查询不能只靠一个年份/单字混进结果。
    if (!passesPrecisionGate(query, `${page.title}\n${page.summary ?? ''}\n${page.contentMd ?? ''}`)) continue
    const hit = scoreKeywordFields({
      title: page.title,
      fileName: sanitizeWikiFileName(page.slug),
      content: `${page.summary ?? ''}\n${page.contentMd ?? ''}`,
    }, query)
    if (hit === undefined) continue
    out.push(wikiReference(page, {
      keywordScore: hit.score,
      score: hit.score,
      snippet: hit.snippet || page.summary,
    }))
  }
  out.sort((a, b) => (b.keywordScore ?? 0) - (a.keywordScore ?? 0) || a.id.localeCompare(b.id))
  return out.slice(0, Math.max(0, limit))
}

function sanitizeWikiFileName(slug: string): string {
  const last = String(slug ?? '').split('/').pop() ?? String(slug ?? '')
  return last.endsWith('.md') ? last : `${last}.md`
}

/** 原始资料（知识文档）关键词检索：与 Wiki 用同一套 score_file。 */
export function searchSourceKeyword(
  entries: readonly Pick<KnowledgeEntry, 'id' | 'title' | 'body' | 'knowledgeBaseId'>[],
  query: string,
  limit = 60,
): RetrievalReference[] {
  const out: RetrievalReference[] = []
  for (const entry of entries) {
    if (!passesPrecisionGate(query, `${entry.title}\n${entry.body}`)) continue
    const hit = scoreKeywordFields({ title: entry.title, fileName: entry.title, content: entry.body }, query)
    if (hit === undefined) continue
    out.push({
      id: `doc:${entry.id}`,
      readId: entry.id,
      kind: 'document',
      title: entry.title,
      source: 'Source',
      channels: ['source'],
      snippet: hit.snippet,
      score: hit.score,
      keywordScore: hit.score,
      knowledgeBaseId: entry.knowledgeBaseId,
    })
  }
  out.sort((a, b) => (b.keywordScore ?? 0) - (a.keywordScore ?? 0) || a.id.localeCompare(b.id))
  return out.slice(0, Math.max(0, limit))
}

function normalizeGraphAlias(value: string): string {
  return value.split('#')[0]!.trim().replace(/\.md$/iu, '').replace(/\\/gu, '/').replace(/ /gu, '-').toLowerCase()
}

function extractWikiLinks(content: string): string[] {
  const links: string[] = []
  let rest = content
  for (;;) {
    const start = rest.indexOf('[[')
    if (start < 0) break
    rest = rest.slice(start + 2)
    const end = rest.indexOf(']]')
    if (end < 0) break
    const target = rest.slice(0, end).split('|')[0]!.trim()
    if (target) links.push(target)
    rest = rest.slice(end + 2)
  }
  for (const related of extractRelatedFrontmatter(content)) if (!links.includes(related)) links.push(related)
  return links
}

function extractRelatedFrontmatter(content: string): string[] {
  const normalized = content.replace(/\r\n/gu, '\n')
  if (!normalized.startsWith('---\n')) return []
  const end = normalized.indexOf('\n---', 4)
  if (end < 0) return []
  const lines = normalized.slice(4, end).split('\n')
  const out: string[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!.trim()
    if (!raw.startsWith('related:')) continue
    const inline = raw.slice('related:'.length).trim()
    if (inline.startsWith('[') && inline.endsWith(']')) {
      for (const piece of inline.slice(1, -1).split(',')) {
        const value = piece.trim().replace(/^['"]|['"]$/gu, '')
        if (value) out.push(value)
      }
    } else {
      for (let j = i + 1; j < lines.length; j += 1) {
        const item = lines[j]!.trim()
        if (!item.startsWith('- ')) break
        const value = item.slice(2).trim().replace(/^['"]|['"]$/gu, '')
        if (value) out.push(value)
      }
    }
  }
  return out
}

interface WikiGraph {
  pages: Map<string, WikiPageRecord>
  adjacency: Map<string, Set<string>>
}

function buildWikiGraph(pages: readonly WikiPageRecord[]): WikiGraph {
  const map = new Map<string, WikiPageRecord>()
  const aliases = new Map<string, string>()
  for (const page of pages) {
    const id = wikiReferenceId(page)
    map.set(id, page)
    const slug = String(page.slug ?? '')
    const stem = sanitizeWikiFileName(slug).replace(/\.md$/iu, '')
    for (const alias of [slug, slug.replace(/\\/gu, '/'), `wiki/${slug}`, stem, page.title]) {
      if (alias) aliases.set(normalizeGraphAlias(alias), id)
    }
  }
  const adjacency = new Map<string, Set<string>>()
  const connect = (a: string, b: string): void => {
    if (a === b) return
    const setA = adjacency.get(a) ?? new Set<string>()
    setA.add(b)
    adjacency.set(a, setA)
    const setB = adjacency.get(b) ?? new Set<string>()
    setB.add(a)
    adjacency.set(b, setB)
  }
  for (const [id, page] of map) {
    for (const link of extractWikiLinks(page.contentMd ?? '')) {
      const target = aliases.get(normalizeGraphAlias(link))
      if (target !== undefined) connect(id, target)
    }
  }
  return { pages: map, adjacency }
}

function graphQueryTerms(query: string): string[] {
  return query.toLowerCase().split(/[\s,，;；:：/|]+/u).map(term => term.trim()).filter(Boolean)
}

/** llm_wiki 图谱检索：匹配实体（10000+度）+ 一跳邻居（5000+度）。 */
export function searchWikiGraph(pages: readonly WikiPageRecord[], query: string, limit = 10): RetrievalReference[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  const graph = buildWikiGraph(pages)
  const terms = graphQueryTerms(q)
  const matched: string[] = []
  for (const [id, page] of graph.pages) {
    const haystack = `${page.title} ${page.slug} ${page.summary ?? ''} ${page.contentMd ?? ''}`.toLowerCase()
    if (haystack.includes(q) || terms.some(term => haystack.includes(term))) matched.push(id)
  }
  if (matched.length === 0) return []
  const matchedSet = new Set(matched)
  const refs = new Map<string, RetrievalReference>()
  const neighborSeeds = new Map<string, Set<string>>()
  for (const seedId of matched) {
    const seed = graph.pages.get(seedId)!
    const neighbors = [...(graph.adjacency.get(seedId) ?? [])]
    if (neighbors.length > 0) {
      refs.set(seedId, wikiReference(seed, {
        source: 'Graph',
        channels: ['graph'],
        relation: 'matched',
        score: 10_000 + neighbors.length,
        keywordScore: 10_000 + neighbors.length,
        snippet: seed.summary?.trim() || buildSnippet(seed.contentMd, q),
        graphRelations: [...new Set(neighbors.map(id => graph.pages.get(id)?.title ?? '').filter(Boolean))],
      }))
    } else {
      refs.set(seedId, wikiReference(seed, {
        source: 'Graph',
        channels: ['graph'],
        relation: 'matched',
        score: 10_000,
        keywordScore: 10_000,
        snippet: seed.summary?.trim() || buildSnippet(seed.contentMd, q),
      }))
    }
    for (const neighborId of neighbors) {
      if (matchedSet.has(neighborId)) continue
      const set = neighborSeeds.get(neighborId) ?? new Set<string>()
      set.add(seed.title)
      neighborSeeds.set(neighborId, set)
    }
  }
  for (const [neighborId, seedTitles] of neighborSeeds) {
    if (refs.has(neighborId)) continue
    const page = graph.pages.get(neighborId)!
    const degree = graph.adjacency.get(neighborId)?.size ?? 0
    refs.set(neighborId, wikiReference(page, {
      source: 'Graph',
      channels: ['graph'],
      relation: 'neighbor',
      score: 5_000 + degree,
      keywordScore: 5_000 + degree,
      snippet: page.summary?.trim() || buildSnippet(page.contentMd, q),
      graphRelations: [...seedTitles].sort(),
    }))
  }
  return [...refs.values()]
    .sort((a, b) => (b.score - a.score) || a.id.localeCompare(b.id))
    .slice(0, Math.max(0, limit))
}

/** RRF：只看名次，score(d) = Σ 1/(60 + rank_i(d))。 */
export function rrfFuse(channels: Array<{ channel: 'wiki' | 'source'; refs: readonly RetrievalReference[] }>, k = RRF_K): RetrievalReference[] {
  const merged = new Map<string, RetrievalReference>()
  for (const { channel, refs } of channels) {
    const seen = new Set<string>()
    let rank = 0
    for (const ref of refs) {
      if (seen.has(ref.id)) continue
      seen.add(ref.id)
      rank += 1
      const current = merged.get(ref.id)
      const contribution = 1 / (k + rank)
      if (current === undefined) {
        merged.set(ref.id, {
          ...ref,
          channels: [channel],
          source: channel === 'wiki' ? 'Wiki' : 'Source',
          score: contribution,
        })
      } else {
        current.score += contribution
        if (!current.channels.includes(channel)) current.channels.push(channel)
        current.keywordScore = Math.max(current.keywordScore ?? 0, ref.keywordScore ?? 0)
        if ((ref.snippet?.length ?? 0) > (current.snippet?.length ?? 0)) current.snippet = ref.snippet
      }
    }
  }
  return [...merged.values()].sort((a, b) => (b.score - a.score) || ((b.keywordScore ?? 0) - (a.keywordScore ?? 0)) || a.id.localeCompare(b.id))
}

export function graphResultQuota(limit: number, vectorHits: number): number {
  if (limit < 2) return 0
  const coverage = Math.min(vectorHits, limit) / limit
  const ratio = MAX_GRAPH_RESULT_RATIO - (MAX_GRAPH_RESULT_RATIO - MIN_GRAPH_RESULT_RATIO) * coverage
  return Math.min(limit - 1, Math.max(1, Math.ceil(limit * ratio)))
}

/**
 * llm_wiki blend_graph_results 的无向量版本：RRF 排序完成后，取前 20 个命中里
 * 的 Wiki 页作种子，给一跳邻居按 1/(seed rank+1) 累加；无向量命中时保留 30%
 * 名额给邻居，未用满的名额自动还给原排序。
 */
export function blendGraphNeighbors(
  pages: readonly WikiPageRecord[],
  ranked: readonly RetrievalReference[],
  limit: number,
): { references: RetrievalReference[]; graphHits: number } {
  if (limit < 2 || ranked.length === 0 || pages.length === 0) {
    return { references: ranked.slice(0, Math.max(0, limit)), graphHits: 0 }
  }
  const graph = buildWikiGraph(pages)
  const titleById = new Map<string, string>()
  for (const [id, page] of graph.pages) titleById.set(id, page.title)
  const top = ranked.slice(0, Math.min(limit, MAX_GRAPH_SEEDS))
  const seedIds = new Set(top.filter(ref => graph.pages.has(ref.id)).map(ref => ref.id))
  const candidateScores = new Map<string, number>()
  const candidateSeeds = new Map<string, Set<string>>()
  top.forEach((ref, index) => {
    if (!seedIds.has(ref.id)) return
    const seedPage = graph.pages.get(ref.id)!
    for (const neighborId of graph.adjacency.get(ref.id) ?? []) {
      if (seedIds.has(neighborId)) continue
      candidateScores.set(neighborId, (candidateScores.get(neighborId) ?? 0) + 1 / (index + 1))
      const seeds = candidateSeeds.get(neighborId) ?? new Set<string>()
      seeds.add(seedPage.title)
      candidateSeeds.set(neighborId, seeds)
    }
  })
  const quota = graphResultQuota(limit, 0)
  const candidates = [...candidateScores.entries()]
    .sort(([idA, scoreA], [idB, scoreB]) => (scoreB - scoreA) || idA.localeCompare(idB))
    .slice(0, quota)
  if (candidates.length === 0) return { references: ranked.slice(0, limit), graphHits: 0 }

  const selectedIds = new Set(candidates.map(([id]) => id))
  const byId = new Map(ranked.map(ref => [ref.id, ref]))
  const base = ranked.filter(ref => !selectedIds.has(ref.id)).slice(0, limit - candidates.length)
  const appended: RetrievalReference[] = []
  for (const [id, score] of candidates) {
    const seedTitles = [...(candidateSeeds.get(id) ?? [])]
    const existing = byId.get(id)
    if (existing !== undefined) {
      appended.push({
        ...existing,
        channels: existing.channels.includes('graph') ? existing.channels : [...existing.channels, 'graph'],
        graphRelations: seedTitles,
        relation: 'neighbor',
      })
      continue
    }
    const page = graph.pages.get(id)
    if (page === undefined) continue
    appended.push(wikiReference(page, {
      source: 'Graph',
      channels: ['graph'],
      relation: 'neighbor',
      score: score / (RRF_K + 1),
      snippet: page.summary?.trim() || buildSnippet(page.contentMd ?? '', seedTitles[0] ?? ''),
      graphRelations: seedTitles,
    }))
  }
  const result = [...base, ...appended]
  return { references: result, graphHits: appended.length }
}

export function referenceSourceLabel(ref: RetrievalReference): string {
  const labels: string[] = []
  if (ref.channels.includes('wiki')) labels.push('Wiki')
  if (ref.channels.includes('source')) labels.push('原始资料')
  if (ref.channels.includes('graph')) labels.push('图谱')
  if (labels.length === 0) return ref.source
  return labels.join('+')
}

/**
 * 生成主会话「关系结构」卡片的数据：引用节点全部保留，并补充：
 *  - 引用页之间直接的 [[wikilink]] 边；frontmatter related 已在图谱邻接里；
 *  - graphRelations 反映的 种子 → 邻居 关联边；
 *  - 引用页的一跳上下文节点（仅用于解释结构，不计入引用列表）。
 * 节点默认上限 18，按“引用优先、上下文随后”的顺序截断。
 */
export function buildRelationStructure(
  pages: readonly WikiPageRecord[],
  references: readonly RetrievalReference[],
  maxNodes = 18,
): RetrievalRelationStructure {
  const graph = buildWikiGraph(pages)
  const nodes = new Map<string, RetrievalRelationNode>()
  const edges = new Map<string, RetrievalRelationEdge>()
  const refIdByTitle = new Map<string, string>()
  const titleToPageId = new Map<string, string>()
  for (const [id, page] of graph.pages) {
    titleToPageId.set(page.title, id)
    titleToPageId.set(normalizeGraphAlias(page.title), id)
  }
  // 关系结构只展示参与 Wiki 链接的引用页；纯文档引用留在「引用」列表里，
  // 避免大量孤立的原始资料节点把关系图撑宽。若本次只有原始资料、没有 Wiki 页，
  // 则退化为这些引用的平铺节点，保证仍有结构可看。
  const wikiRefs = references.filter(ref => ref.kind === 'wiki')
  const relationRefs = wikiRefs.length > 0 ? wikiRefs : references
  for (const ref of relationRefs) {
    nodes.set(ref.id, { id: ref.id, title: ref.title, kind: 'reference', referenceId: ref.id })
    refIdByTitle.set(ref.title, ref.id)
  }
  const addEdge = (source: string, target: string, relation: RetrievalRelationEdge['relation']): void => {
    if (source === target || !nodes.has(source) || !nodes.has(target)) return
    const key = `${source}\u0000${target}\u0000${relation}`
    if (!edges.has(key)) edges.set(key, { source, target, relation })
  }
  // 图谱扩展：邻居 → 种子（graphRelations 存的是种子标题）
  for (const ref of relationRefs) {
    for (const title of ref.graphRelations ?? []) {
      let sourceId = refIdByTitle.get(title)
      if (sourceId === undefined) {
        const pageId = titleToPageId.get(title) ?? titleToPageId.get(normalizeGraphAlias(title))
        if (pageId === undefined) continue
        const page = graph.pages.get(pageId)
        if (page === undefined) continue
        sourceId = pageId
        if (!nodes.has(sourceId)) {
          if (nodes.size >= maxNodes) continue
          nodes.set(sourceId, { id: sourceId, title: page.title, kind: 'context' })
        }
      }
      addEdge(sourceId, ref.id, 'related')
    }
  }
  // 引用页之间的直接链接（A 的正文链接到 B → A → B）
  for (const ref of relationRefs) {
    if (ref.kind !== 'wiki' || !graph.pages.has(ref.id)) continue
    for (const neighborId of graph.adjacency.get(ref.id) ?? []) {
      if (nodes.has(neighborId)) addEdge(ref.id, neighborId, 'wikilink')
    }
  }
  // 引用页的一跳上下文节点（只解释结构，不是引用）
  const titleOf = (id: string): string => graph.pages.get(id)?.title ?? id
  for (const ref of relationRefs) {
    if (ref.kind !== 'wiki' || !graph.pages.has(ref.id)) continue
    const neighbors = [...(graph.adjacency.get(ref.id) ?? [])].sort((a, b) => titleOf(a).localeCompare(titleOf(b), 'zh-CN'))
    for (const neighborId of neighbors) {
      if (nodes.has(neighborId) || !graph.pages.has(neighborId)) continue
      if (nodes.size >= maxNodes) break
      nodes.set(neighborId, { id: neighborId, title: titleOf(neighborId), kind: 'context' })
      addEdge(ref.id, neighborId, 'related')
    }
  }
  return { nodes: [...nodes.values()], edges: [...edges.values()] }
}

/** 给工具文本输出用的统一引用编号列表。 */
export function formatReferences(references: readonly RetrievalReference[], meta: { mode: string; counts: RetrievalCounts }): string {
  if (references.length === 0) return '未在知识库中找到相关内容。'
  const lines: string[] = []
  for (const [index, ref] of references.entries()) {
    const where = ref.kind === 'wiki' ? 'Wiki' : '原始资料'
    const relations = ref.graphRelations && ref.graphRelations.length > 0 ? `\n   关系: ${ref.graphRelations.join('、')}` : ''
    const snippet = ref.snippet.replace(/\s+/gu, ' ').trim().slice(0, 220)
    lines.push(`[${index + 1}] ${ref.title} | id: \`${ref.readId}\` | 来源: ${referenceSourceLabel(ref)} | 类型: ${where}${relations}\n    ${snippet}`)
  }
  return [
    `检索结果（模式 ${meta.mode} · Wiki ${meta.counts.tokenHits} · 原始资料 ${meta.counts.sourceHits} · 图谱 ${meta.counts.graphHits} · 返回 ${meta.counts.returned}）`,
    '引用时请在对应结论后用 [1]、[2] 标注下列编号；原文用 kb_read 读取对应 id。',
    '',
    ...lines,
  ].join('\n')
}
