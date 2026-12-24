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
import type { WikiPageRecord } from './wiki/store.js'
import { englishWordVariants, runPersonalizedPageRank } from './retrieval/adaptive-search.js'
import { passesTermCooccurrence, wikiTokens } from './wiki/search.js'
import type { KnowledgePassage } from './retrieval-passages.js'
import {
  analyzeQueryFilters,
  compileFilterLexicon,
  describeDocumentTypes,
  hashText,
  matchTypeFilter,
  type EffectiveFilterLexicon,
  type QueryFilterAnalysis,
  type RetrievalFilterLexiconData,
} from './retrieval-filter-lexicon.js'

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
/** 文件类型过滤词通过元数据命中时给予的轻量加权（不靠它决定是否召回）。 */
export const TYPE_FILTER_MATCH_BOOST = 8
export const DEFAULT_DOCUMENT_CACHE_MAX = 2000
export const DEFAULT_DOCUMENT_CACHE_TTL_MS = 30 * 60 * 1000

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
  /** 归一化置信度 0..1（由关键词分平滑得到；图谱邻居为 0） */
  confidence?: number
  /** 混合置信度 0..1 = 0.6×关键词/Wiki 置信度 + 0.4×最终 RRF/图谱得分归一化值 */
  hybridConfidence?: number
  knowledgeBaseId?: string
  wikiSlug?: string
  /** Proven one-to-one source copy merged into this Wiki reference. */
  sourceReadId?: string
  /** Verbatim paragraph excerpts, each addressed to the document actually read. */
  evidencePassages?: Array<KnowledgePassage & { readId: string }>
  /** 关系图中连接的种子标题（来自图谱扩展/图谱搜索） */
  graphRelations?: string[]
  relation?: 'matched' | 'neighbor'
  /** 命中的实质关键词（小写，已剔除 PPT/PDF 这类类型过滤词），供 UI 高亮 */
  matchedTerms?: string[]
  /** 命中的文件类型过滤项（规范化 id，例如 ppt / pdf / spreadsheet） */
  matchedTypes?: string[]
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
  /** 分页/批量检索元数据（老快照没有这些字段） */
  offset?: number
  hasMore?: boolean
  searchMode?: 'full' | 'compact'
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

export interface IndexedKeywordFields {
  title: string
  fileName: string
  content: string
  /** title + fileName + content 的确定性内容指纹 */
  fingerprint: string
  titleLower: string
  fileNameLower: string
  contentLower: string
  /** `${titleLower}\n${contentLower}` —— 精度门控使用的完整小写文本 */
  combinedLower: string
  stem: string
  /** title / fileName / content 的 CJK 二元组、单字与 ASCII 词集合 */
  tokenSet: ReadonlySet<string>
  titleWords: ReadonlySet<string>
  contentWords: ReadonlySet<string>
}

export interface KeywordQueryPlan {
  tokens: string[]
  phrase: string
  /** 原始查询（找不到正文锚点时的兜底） */
  raw: string
}

export interface RetrievalDocumentCacheOptions {
  maxDocuments?: number
  /** 0 表示不按时间过期（内容指纹变化仍会立即失效） */
  ttlMs?: number
  now?: () => number
}

export interface RetrievalDocumentCacheStats {
  size: number
  hits: number
  misses: number
  evictions: number
}

/** 可检索的 Wiki 页形状（比 WikiPageRecord 宽松，允许测试/轻量调用方只传必要字段）。 */
export type WikiKeywordPage = Pick<WikiPageRecord, 'kbId' | 'slug' | 'title'> & {
  summary?: string
  contentMd?: string
  citationsJson?: string
  status?: string
  tags?: readonly string[]
  relPath?: string
  extension?: string
  contentKind?: string
  group?: string
}

export type WikiReferencePage = Pick<WikiPageRecord, 'kbId' | 'slug' | 'title'> & {
  summary?: string
  contentMd?: string
}

/** 可检索的原始资料形状：KnowledgeEntry 之外允许携带扩展名/标签等元数据。 */
export interface SourceKeywordEntry {
  id: string
  knowledgeBaseId: string
  title: string
  body: string
  tags?: readonly string[]
  group?: string
  relPath?: string
  extension?: string
  contentKind?: string
  mime?: string
  bm25Score?: number
  providerScore?: number
}

export interface RetrievalSearchOptions {
  lexicon?: RetrievalFilterLexiconData | undefined
  /** 由 RetrievalFilterLexiconStore.analyze 预先算好的过滤分析（可选） */
  analysis?: QueryFilterAnalysis | undefined
  /** 跨查询复用的索引缓存（可选；不传则本次调用内临时索引） */
  cache?: RetrievalDocumentCache | undefined
}

const STOP_WORDS = new Set([
  '的', '是', '了', '什么', '在', '有', '和', '与', '对', '从',
  'the', 'is', 'a', 'an', 'what', 'how', 'are', 'was', 'were',
  'do', 'does', 'did', 'be', 'been', 'being', 'have', 'has', 'had',
  'it', 'its', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by',
  'this', 'that', 'these', 'those', 'which', 'who', 'when', 'where', 'why', 'and', 'or',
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

function indexedContainsToken(indexed: IndexedKeywordFields, token: string): boolean {
  if (englishWordVariants(token).some(variant => indexed.tokenSet.has(variant))) return true
  // tokenSet 覆盖全部 CJK 单字与二元组；短 CJK 词不在集合里就一定不在正文里。
  if (token.length <= 2 && CJK_RE.test(token)) return false
  return indexed.combinedLower.includes(token)
}

function relaxedEnglishTerms(analysis: QueryFilterAnalysis): string[] | undefined {
  if (analysis.hasFilters || !analysis.substantiveTerms.every(term => /^[a-z0-9][a-z0-9_-]*$/u.test(term))) return undefined
  const meaningful = analysis.substantiveTerms.filter(term => !isStopWord(term))
  return meaningful.length > 0 ? meaningful : undefined
}

function termMatchedForGate(raw: string, textLower: string, indexed?: IndexedKeywordFields): boolean {
  if (indexed && /^[a-z0-9]{2,}$/u.test(raw) && englishWordVariants(raw).some(variant => indexed.tokenSet.has(variant))) return true
  if (textLower.includes(raw)) return true
  const tokens = wikiTokens(raw)
  if (tokens.length === 0) return false
  const contains = (token: string): boolean => indexed === undefined ? textLower.includes(token) : indexedContainsToken(indexed, token)
  if (tokens.length === 1) return contains(tokens[0]!)
  let hit = 0
  for (const token of tokens) if (contains(token)) hit += 1
  return hit / tokens.length >= 0.67
}

/**
 * 多词组查询才启用我们原有的词共现精度门控；单个连续短语/单词交给 llm_wiki
 * 的分层打分（否则「架构设计」这类包含性查询会被 67% 覆盖率门槛误杀）。
 * 去掉类型过滤词后剩下的所有实质关键词必须同时命中；没有类型过滤词时与旧逻辑一致。
 */
function passesSubstantiveGate(analysis: QueryFilterAnalysis, textLower: string, indexed?: IndexedKeywordFields): boolean {
  if (analysis.substantiveTerms.length === 0) return true
  const english = relaxedEnglishTerms(analysis)
  if (english) {
    const hits = english.filter(term => termMatchedForGate(term, textLower, indexed)).length
    return hits >= (english.length <= 2 ? 1 : Math.ceil(english.length * 0.6))
  }
  if (!passesTermCooccurrence(analysis.residualQuery || analysis.query, textLower)) return false
  for (const term of analysis.substantiveTerms) {
    if (!termMatchedForGate(term, textLower, indexed)) return false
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

/** 文档内容指纹：title / fileName / content 任一变化都会得到新指纹。 */
export function fingerprintKeywordFields(input: KeywordFields): string {
  return `${hashText(String(input.title ?? ''))}|${hashText(String(input.fileName ?? ''))}|${hashText(String(input.content ?? ''))}`
}

/**
 * 预计算一份文档的检索派生数据：小写文本、词干、token 集合。
 * 同一份内容跨查询复用，避免每次查询都重新 toLowerCase / 切词。
 */
export function indexKeywordFields(input: KeywordFields, fingerprint = fingerprintKeywordFields(input)): IndexedKeywordFields {
  const title = String(input.title ?? '')
  const fileName = String(input.fileName ?? '')
  const content = String(input.content ?? '')
  const titleLower = title.toLowerCase()
  const fileNameLower = fileName.toLowerCase()
  const contentLower = content.toLowerCase()
  const combinedLower = `${titleLower}\n${contentLower}`
  const stem = fileName.trimEnd().replace(/\.[^.]+$/u, '').toLowerCase()
  const tokenSet = new Set<string>()
  const titleWords = new Set<string>()
  const contentWords = new Set<string>()
  for (const [text, fieldWords] of [[titleLower, titleWords], [fileNameLower, titleWords], [contentLower, contentWords]] as const) {
    const runs = text.match(/[\u3400-\u9fff]+|[a-z0-9]+(?:[_\-][a-z0-9]+)*/g) ?? []
    for (const run of runs) {
      if (CJK_RE.test(run)) {
        if (run.length === 1) tokenSet.add(run)
        for (let i = 0; i + 1 < run.length; i += 1) tokenSet.add(run.slice(i, i + 2))
      } else {
        tokenSet.add(run)
        fieldWords.add(run)
        for (const part of run.split(/[_\-]+/u)) if (part.length >= 2) { tokenSet.add(part); fieldWords.add(part) }
      }
    }
  }
  // tokenizeQuery 会为 CJK 词产出单字 token；这里同样收录所有汉字。
  for (const run of combinedLower.match(/[\u3400-\u9fff]+/g) ?? []) {
    for (const ch of run) tokenSet.add(ch)
  }
  return {
    title,
    fileName,
    content,
    fingerprint,
    titleLower,
    fileNameLower,
    contentLower,
    combinedLower,
    stem,
    tokenSet,
    titleWords,
    contentWords,
  }
}

/** 一次查询只分词一次：所有候选文档共用同一份 token 计划。 */
export function planKeywordQuery(query: string): KeywordQueryPlan {
  const raw = String(query ?? '')
  return {
    tokens: tokenizeQuery(raw),
    phrase: trimQueryPunctuation(raw.toLowerCase()),
    raw,
  }
}

/** 用已索引的文档打分的 llm_wiki score_file 等价实现。 */
export function scoreIndexedKeywordFields(indexed: IndexedKeywordFields, plan: KeywordQueryPlan): KeywordScore | undefined {
  const { tokens, phrase } = plan
  if (tokens.length === 0 && phrase.length === 0) return undefined
  const titleLower = `${indexed.titleLower} ${indexed.fileNameLower}`
  const filenameExact = phrase.length > 0 && indexed.stem === phrase
  const titleHasPhrase = phrase.length > 0 && titleLower.includes(phrase)
  const contentPhraseOcc = phrase.length > 0
    ? Math.min(countOccurrences(indexed.contentLower, phrase), MAX_PHRASE_OCC_COUNTED)
    : 0
  let titleTokenScore = 0
  let contentTokenScore = 0
  for (const token of tokens) {
    const variants = englishWordVariants(token)
    if (variants.some(variant => indexed.titleWords.has(variant)) || titleLower.includes(token)) titleTokenScore += 1
    if (variants.some(variant => indexed.contentWords.has(variant)) || indexed.contentLower.includes(token)) contentTokenScore += 1
  }
  if (!filenameExact && !titleHasPhrase && contentPhraseOcc === 0 && titleTokenScore === 0 && contentTokenScore === 0) return undefined
  const score = (filenameExact ? FILENAME_EXACT_BONUS : 0)
    + (titleHasPhrase ? PHRASE_IN_TITLE_BONUS : 0)
    + contentPhraseOcc * PHRASE_IN_CONTENT_PER_OCC
    + titleTokenScore * TITLE_TOKEN_WEIGHT
    + contentTokenScore * CONTENT_TOKEN_WEIGHT
  const anchor = contentPhraseOcc > 0
    ? phrase
    : tokens.find(token => indexed.contentLower.includes(token)) ?? plan.raw
  return {
    score,
    titleMatch: titleTokenScore > 0 || titleHasPhrase,
    snippet: buildSnippet(indexed.content, anchor),
  }
}

/** llm_wiki score_file：字段精确度与整句命中优先于零散 token 命中。 */
export function scoreKeywordFields(input: KeywordFields, query: string): KeywordScore | undefined {
  return scoreIndexedKeywordFields(indexKeywordFields(input), planKeywordQuery(query))
}

interface CachedKeywordDocument {
  indexed: IndexedKeywordFields
  storedAt: number
}

/**
 * 增量文档索引缓存：
 *  - 以文档 id（如 wiki:kb:slug / doc:entryId）为键，命中时再比对内容指纹，
 *    页面/条目一更新指纹变化就立刻重算，不会返回旧结果；
 *  - TTL 到期后下一次访问也会重算（防止调用方漏传某些元数据字段）；
 *  - LRU 上限防止长会话无限占内存。
 */
export class RetrievalDocumentCache {
  private readonly entries = new Map<string, CachedKeywordDocument>()
  private readonly maxDocuments: number
  private readonly ttlMs: number
  private readonly now: () => number
  private hits = 0
  private misses = 0
  private evictions = 0

  constructor(options: RetrievalDocumentCacheOptions = {}) {
    this.maxDocuments = Math.max(1, Math.floor(options.maxDocuments ?? DEFAULT_DOCUMENT_CACHE_MAX))
    this.ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_DOCUMENT_CACHE_TTL_MS)
    this.now = options.now ?? (() => Date.now())
  }

  get(key: string, input: KeywordFields): IndexedKeywordFields {
    const now = this.now()
    const cached = this.entries.get(key)
    if (cached !== undefined) {
      const freshByTime = this.ttlMs <= 0 || now - cached.storedAt < this.ttlMs
      if (freshByTime && cached.indexed.title === String(input.title ?? '') && cached.indexed.fileName === String(input.fileName ?? '') && cached.indexed.content === String(input.content ?? '')) {
        this.hits += 1
        // 刷新 LRU 顺序
        this.entries.delete(key)
        this.entries.set(key, cached)
        return cached.indexed
      }
      this.entries.delete(key)
    }
    this.misses += 1
    const indexed = indexKeywordFields(input)
    this.entries.set(key, { indexed, storedAt: now })
    while (this.entries.size > this.maxDocuments) {
      const oldest = this.entries.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.entries.delete(oldest)
      this.evictions += 1
    }
    return indexed
  }

  clear(): void {
    this.entries.clear()
  }

  get size(): number {
    return this.entries.size
  }

  stats(): RetrievalDocumentCacheStats {
    return { size: this.entries.size, hits: this.hits, misses: this.misses, evictions: this.evictions }
  }
}

export function wikiReferenceId(page: Pick<WikiPageRecord, 'kbId' | 'slug'>): string {
  return `wiki:${page.kbId}:${page.slug}`
}

export function wikiReference(page: WikiReferencePage, patch: Partial<RetrievalReference> & { keywordScore?: number } = {}): RetrievalReference {
  return {
    id: wikiReferenceId(page),
    readId: `wiki:${page.slug}`,
    kind: 'wiki',
    title: page.title,
    source: 'Wiki',
    channels: ['wiki'],
    snippet: page.summary?.trim() || buildSnippet(page.contentMd ?? '', ''),
    score: 0,
    knowledgeBaseId: page.kbId,
    wikiSlug: page.slug,
    ...patch,
  }
}

/** 从 Wiki 页 frontmatter 的 sources: 里读取来源文件名（可能带扩展名，如 a.pdf）。 */
function extractFrontmatterSourceRefs(content: string): string[] {
  const normalized = String(content ?? '').replace(/\r\n/gu, '\n')
  if (!normalized.startsWith('---\n')) return []
  const end = normalized.indexOf('\n---', 4)
  if (end < 0) return []
  const lines = normalized.slice(4, end).split('\n')
  const out: string[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!.trim()
    if (!raw.startsWith('sources:')) continue
    const inline = raw.slice('sources:'.length).trim()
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

interface WikiSearchPlan {
  analysis: QueryFilterAnalysis
  compiled: EffectiveFilterLexicon
  plan: KeywordQueryPlan
}

function buildSearchPlan(query: string, options: RetrievalSearchOptions): WikiSearchPlan {
  const compiled = compileFilterLexicon(options.lexicon)
  const analysis = options.analysis ?? analyzeQueryFilters(query, compiled)
  // 没有类型过滤词时保持旧行为：评分仍用原始查询；有过滤词时用去掉类型词后的实质查询评分，
  // 只有类型词（如「PPT」）时才拿原查询来排序。
  const scoringQuery = !analysis.hasFilters
    ? query
    : (analysis.substantiveTerms.length > 0 ? analysis.substantiveTerms.join(' ') : query)
  return { analysis, compiled, plan: planKeywordQuery(scoringQuery) }
}

function coverageAdjustedScore(score: number, analysis: QueryFilterAnalysis, indexed: IndexedKeywordFields): number {
  const terms = relaxedEnglishTerms(analysis)
  if (!terms) return score
  const matches = terms.filter(term => termMatchedForGate(term, indexed.combinedLower, indexed)).length
  return score * (matches / terms.length) ** 2
}

const UNFILTERED_TYPE_MATCH = { matched: true, matchedTypes: [] as string[], metadataMatchedTypes: [] as string[] }

/** Wiki 页关键词检索：类型过滤词走元数据过滤，其余实质词按 llm_wiki 的 score_file 打分。 */
export function searchWikiKeyword(
  pages: readonly WikiKeywordPage[],
  query: string,
  limit = 30,
  options: RetrievalSearchOptions = {},
): RetrievalReference[] {
  const { analysis, compiled, plan } = buildSearchPlan(query, options)
  const cache = options.cache
  const out: RetrievalReference[] = []
  for (const page of pages) {
    const summary = page.summary ?? ''
    const contentMd = page.contentMd ?? ''
    const fields: KeywordFields = {
      title: page.title,
      fileName: sanitizeWikiFileName(page.slug),
      content: `${summary}\n${contentMd}`,
    }
    const indexed = cache === undefined
      ? indexKeywordFields(fields)
      : cache.get(`wiki:${page.kbId}:${page.slug}`, fields)
    const typeGate = analysis.hasFilters ? matchTypeFilter(analysis, describeDocumentTypes({
      title: page.title,
      slug: page.slug,
      relPath: page.relPath,
      tags: page.tags,
      group: page.group,
      extension: page.extension,
      contentKind: page.contentKind,
      citationsJson: page.citationsJson,
      sources: extractFrontmatterSourceRefs(contentMd),
    }, compiled), compiled, indexed.combinedLower) : UNFILTERED_TYPE_MATCH
    if (!typeGate.matched) continue
    if (!passesSubstantiveGate(analysis, indexed.combinedLower, indexed)) continue
    let hit = scoreIndexedKeywordFields(indexed, plan)
    if (hit === undefined) {
      if (!analysis.hasFilters) continue
      // 只有类型过滤词、且文档靠扩展名/tag 命中（正文里没有字面类型词）时仍然召回。
      hit = {
        score: 0,
        titleMatch: false,
        snippet: summary.trim() || buildSnippet(contentMd, analysis.filters[0]?.alias ?? ''),
      }
    }
    const keywordScore = coverageAdjustedScore(hit.score, analysis, indexed) + typeGate.metadataMatchedTypes.length * TYPE_FILTER_MATCH_BOOST
    const matchedTerms = analysis.substantiveTerms.filter(term => termMatchedForGate(term, indexed.combinedLower, indexed))
    out.push(wikiReference(page, {
      keywordScore,
      score: keywordScore,
      snippet: hit.snippet || summary,
      confidence: wikiConfidence(page, keywordScore),
      ...(matchedTerms.length === 0 ? {} : { matchedTerms }),
      ...(typeGate.matchedTypes.length === 0 ? {} : { matchedTypes: typeGate.matchedTypes }),
    }))
  }
  out.sort((a, b) => (b.keywordScore ?? 0) - (a.keywordScore ?? 0) || a.id.localeCompare(b.id))
  return out.slice(0, Math.max(0, limit))
}

function wikiCitationCount(page: WikiKeywordPage): number {
  const raw = page.citationsJson?.trim() ?? ''
  if (raw.length > 2) {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (Array.isArray(parsed)) return parsed.length
      if (parsed !== null && typeof parsed === 'object') return Object.keys(parsed).length
    } catch { return 1 }
  }
  return /\[c:[A-Za-z0-9_-]+\]/u.test(page.contentMd ?? '') ? 1 : 0
}

/** Wiki 页自己的置信度：关键词相关性 × 页面状态 × 引用/来源佐证。 */
export function wikiConfidence(page: Pick<WikiKeywordPage, 'status' | 'citationsJson' | 'contentMd'>, keywordScore: number): number {
  const lexical = keywordScore > 0 ? 1 - Math.exp(-keywordScore / 60) : 0
  const status = page.status ?? 'done'
  const statusFactor = status === 'done' ? 1 : status === 'partial' ? 0.75 : 0.5
  const grounded = wikiCitationCount(page as WikiKeywordPage) > 0
    || extractFrontmatterSourceRefs(page.contentMd ?? '').length > 0
  const groundingFactor = grounded ? 1 : 0.82
  return Math.round(lexical * statusFactor * groundingFactor * 1000) / 1000
}

function sanitizeWikiFileName(slug: string): string {
  const last = String(slug ?? '').split('/').pop() ?? String(slug ?? '')
  return last.endsWith('.md') ? last : `${last}.md`
}

/** 原始资料（知识文档）关键词检索：与 Wiki 用同一套过滤与 score_file。 */
export function searchSourceKeyword(
  entries: readonly SourceKeywordEntry[],
  query: string,
  limit = 60,
  options: RetrievalSearchOptions = {},
): RetrievalReference[] {
  const { analysis, compiled, plan } = buildSearchPlan(query, options)
  const cache = options.cache
  const out: RetrievalReference[] = []
  const maxBm25 = entries.reduce((max, entry) => Math.max(max, entry.bm25Score ?? 0), 0)
  const hasProviderScore = analysis.substantiveTerms.length > 0 && entries.some(entry => typeof entry.providerScore === 'number')
  for (const entry of entries) {
    const fields: KeywordFields = { title: entry.title, fileName: entry.title, content: entry.body }
    const indexed = cache === undefined
      ? indexKeywordFields(fields)
      : cache.get(`doc:${entry.id}`, fields)
    const typeGate = analysis.hasFilters ? matchTypeFilter(analysis, describeDocumentTypes({
      title: entry.title,
      tags: entry.tags,
      group: entry.group,
      relPath: entry.relPath,
      extension: entry.extension,
      contentKind: entry.contentKind,
      mime: entry.mime,
    }, compiled), compiled, indexed.combinedLower) : UNFILTERED_TYPE_MATCH
    if (!typeGate.matched) continue
    if (!passesSubstantiveGate(analysis, indexed.combinedLower, indexed)) continue
    let hit = scoreIndexedKeywordFields(indexed, plan)
    if (hit === undefined) {
      if (!analysis.hasFilters) continue
      hit = {
        score: 0,
        titleMatch: false,
        snippet: buildSnippet(entry.body, analysis.filters[0]?.alias ?? ''),
      }
    }
    const keywordScore = coverageAdjustedScore(hit.score, analysis, indexed) + typeGate.metadataMatchedTypes.length * TYPE_FILTER_MATCH_BOOST
    const providerSignal = maxBm25 > 0 ? (entry.bm25Score ?? 0) / maxBm25 : Math.max(0, Math.min(1, entry.providerScore ?? 0))
    const rankScore = hasProviderScore || maxBm25 > 0
      ? 0.65 * (1 - Math.exp(-keywordScore / 60)) + 0.35 * providerSignal
      : keywordScore
    const matchedTerms = analysis.substantiveTerms.filter(term => termMatchedForGate(term, indexed.combinedLower, indexed))
    out.push({
      id: `doc:${entry.id}`,
      readId: entry.id,
      kind: 'document',
      title: entry.title,
      source: 'Source',
      channels: ['source'],
      snippet: hit.snippet,
      score: rankScore,
      keywordScore,
      knowledgeBaseId: entry.knowledgeBaseId,
      ...(matchedTerms.length === 0 ? {} : { matchedTerms }),
      ...(typeGate.matchedTypes.length === 0 ? {} : { matchedTypes: typeGate.matchedTypes }),
    })
  }
  out.sort((a, b) => b.score - a.score || (b.keywordScore ?? 0) - (a.keywordScore ?? 0) || a.id.localeCompare(b.id))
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

const WIKI_LINK_CACHE_MAX = 4096
const wikiLinkCache = new Map<string, string[]>()

/** 按内容指纹缓存每页解析出的链接，避免每次检索都对整库正文重复解析 [[wikilink]] / related。 */
function extractWikiLinksCached(content: string): string[] {
  const key = hashText(content)
  const cached = wikiLinkCache.get(key)
  if (cached !== undefined) {
    wikiLinkCache.delete(key)
    wikiLinkCache.set(key, cached)
    return cached
  }
  const links = extractWikiLinks(content)
  wikiLinkCache.set(key, links)
  while (wikiLinkCache.size > WIKI_LINK_CACHE_MAX) {
    const oldest = wikiLinkCache.keys().next().value as string | undefined
    if (oldest === undefined) break
    wikiLinkCache.delete(oldest)
  }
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

/** Reuse graph parsing only for an identical ordered Wiki snapshot. */
export class WikiGraphCache {
  private snapshot: WikiPageRecord[] = []
  private graph: WikiGraph | undefined

  get(pages: readonly WikiPageRecord[]): WikiGraph {
    const unchanged = this.graph !== undefined && pages.length === this.snapshot.length && pages.every((page, index) => {
      const previous = this.snapshot[index]!
      return page.slug === previous.slug && page.kbId === previous.kbId && page.title === previous.title
        && page.contentMd === previous.contentMd && page.summary === previous.summary
        && page.status === previous.status && page.citationsJson === previous.citationsJson
    })
    if (unchanged) return this.graph!
    this.snapshot = pages.map(page => ({ ...page }))
    this.graph = buildWikiGraph(this.snapshot)
    return this.graph
  }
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
    for (const link of extractWikiLinksCached(page.contentMd ?? '')) {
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

interface SourceCopyProof {
  title: string
  body: string
  wikiContent: string
  summary: string
  matched: boolean
}

/** Match only full-source Wiki copies with explicit, unambiguous provenance. */
export function sourceCopyFusionKeys(pages: readonly WikiKeywordPage[], entries: readonly SourceKeywordEntry[], proofCache?: Map<string, SourceCopyProof>): Map<string, string> {
  const normalize = (text: string) => text.replace(/\s+/gu, ' ').trim().toLowerCase()
  const byTitle = new Map<string, SourceKeywordEntry[]>()
  for (const entry of entries) {
    const key = `${entry.knowledgeBaseId}\0${normalize(entry.title)}`
    const same = byTitle.get(key) ?? []
    same.push(entry)
    byTitle.set(key, same)
  }
  const keys = new Map<string, string>()
  for (const page of pages) {
    const matching = byTitle.get(`${page.kbId}\0${normalize(page.title)}`) ?? []
    if (matching.length !== 1 || !page.contentMd || !page.summary) continue
    const entry = matching[0]!
    const id = wikiReferenceId(page)
    const cacheKey = `${id}\0${entry.id}`
    const previous = proofCache?.get(cacheKey)
    if (previous && previous.title === entry.title && previous.body === entry.body && previous.wikiContent === page.contentMd && previous.summary === page.summary) {
      if (previous.matched) keys.set(id, `doc:${entry.id}`)
      continue
    }
    const sources = extractFrontmatterSourceRefs(page.contentMd)
    const inlineTitle = `sources: [${entry.title}]`
    const exactInline = page.contentMd.replace(/\r\n/gu, '\n').split('\n---', 1)[0]?.split('\n').includes(inlineTitle)
    const summary = normalize(page.summary)
    const lastParagraph = entry.body.split(/\n\s*\n/u).map(normalize).filter(text => text.length >= 50).at(-1)
    const declared = (sources.length === 1 && (sources[0] === entry.id || normalize(sources[0]!) === normalize(entry.title))) || exactInline === true
    const matched = declared && summary.length >= 40 && normalize(entry.body).includes(summary)
      && !!lastParagraph && normalize(page.contentMd).includes(lastParagraph.slice(0, 90))
    proofCache?.set(cacheKey, { title: entry.title, body: entry.body, wikiContent: page.contentMd, summary: page.summary, matched })
    if (proofCache && proofCache.size > 2_000) proofCache.delete(proofCache.keys().next().value!)
    if (matched) keys.set(id, `doc:${entry.id}`)
  }
  return keys
}

/** RRF：只看名次，score(d) = Σ 1/(60 + rank_i(d))。 */
export function rrfFuse(channels: Array<{ channel: 'wiki' | 'source'; refs: readonly RetrievalReference[] }>, k = RRF_K, fusionKeys: ReadonlyMap<string, string> = new Map()): RetrievalReference[] {
  const merged = new Map<string, RetrievalReference>()
  for (const { channel, refs } of channels) {
    const seen = new Set<string>()
    let rank = 0
    for (const ref of refs) {
      const identity = fusionKeys.get(ref.id) ?? ref.id
      if (seen.has(identity)) continue
      seen.add(identity)
      rank += 1
      const current = merged.get(identity)
      const contribution = 1 / (k + rank)
      if (current === undefined) {
        merged.set(identity, {
          ...ref,
          channels: [channel],
          source: channel === 'wiki' ? 'Wiki' : 'Source',
          score: contribution,
        })
      } else {
        current.score += contribution
        if (!current.channels.includes(channel)) current.channels.push(channel)
        if (current.kind === 'wiki' && ref.kind === 'document' && current.id !== ref.id) current.sourceReadId = ref.readId
        current.keywordScore = Math.max(current.keywordScore ?? 0, ref.keywordScore ?? 0)
        if ((ref.snippet?.length ?? 0) > (current.snippet?.length ?? 0)) current.snippet = ref.snippet
        if (ref.matchedTerms !== undefined && ref.matchedTerms.length > 0) {
          current.matchedTerms = [...new Set([...(current.matchedTerms ?? []), ...ref.matchedTerms])]
        }
        if (ref.matchedTypes !== undefined && ref.matchedTypes.length > 0) {
          current.matchedTypes = [...new Set([...(current.matchedTypes ?? []), ...ref.matchedTypes])]
        }
      }
    }
  }
  return [...merged.values()].sort((a, b) => (b.score - a.score) || ((b.keywordScore ?? 0) - (a.keywordScore ?? 0)) || a.id.localeCompare(b.id))
}

/** RRF 单通道第 1 名的分数上限是 1/(k+1)；两路同时第 1 名是 2/(k+1)。 */
export const MAX_RRF_SCORE = 2 / (RRF_K + 1)
export const HYBRID_LEXICAL_WEIGHT = 0.6
export const HYBRID_RANK_WEIGHT = 0.4

/**
 * 混合检索置信度：关键词/页面置信度（0..1）+ 最终 RRF/图谱得分（归一化到 0..1）的加权和。
 * minConfidence 阈值用这个值，而不是只看关键词分，也不是只看名次分。
 */
export function hybridConfidence(ref: Pick<RetrievalReference, 'score' | 'confidence' | 'keywordScore'> & Partial<Pick<RetrievalReference, 'channels'>>): number {
  const lexical = typeof ref.confidence === 'number' && Number.isFinite(ref.confidence)
    ? Math.max(0, Math.min(1, ref.confidence))
    : (ref.keywordScore !== undefined && ref.keywordScore > 0 ? 1 - Math.exp(-ref.keywordScore / 60) : 0)
  // 单通道的首位也应得到完整的排名置信度；双通道仍使用其真实 RRF 上限。
  const keywordChannels = ref.channels?.filter(channel => channel === 'wiki' || channel === 'source').length
  const rankCeiling = keywordChannels === 1 && !ref.channels?.includes('graph') ? MAX_RRF_SCORE / 2 : MAX_RRF_SCORE
  const rank = Math.max(0, Math.min(1, (Number.isFinite(ref.score) ? ref.score : 0) / rankCeiling))
  return Math.round((HYBRID_LEXICAL_WEIGHT * lexical + HYBRID_RANK_WEIGHT * rank) * 1000) / 1000
}

export function graphResultQuota(limit: number, vectorHits: number): number {
  if (limit < 2) return 0
  const coverage = Math.min(vectorHits, limit) / limit
  const ratio = MAX_GRAPH_RESULT_RATIO - (MAX_GRAPH_RESULT_RATIO - MIN_GRAPH_RESULT_RATIO) * coverage
  return Math.min(limit - 1, Math.max(1, Math.ceil(limit * ratio)))
}

/**
 * 图谱关联扩展（轻量 Personalized PageRank，HippoRAG 思路）：
 * 从前 20 个命中里的 Wiki 页出发跑局部 12 步阻尼迭代（α=0.85），
 * 同时发现强 1 跳与强 2 跳多跳关联页；无向量命中时动态预留 30% 名额给关联页，
 * 未用满的名额自动还给原排序。
 */
export function blendGraphNeighbors(
  pages: readonly WikiPageRecord[],
  ranked: readonly RetrievalReference[],
  limit: number,
  cachedGraph?: WikiGraph,
): { references: RetrievalReference[]; graphHits: number } {
  if (limit < 2 || ranked.length === 0 || pages.length === 0) {
    return { references: ranked.slice(0, Math.max(0, limit)), graphHits: 0 }
  }
  const graph = cachedGraph ?? buildWikiGraph(pages)
  const top = ranked.slice(0, Math.min(limit, MAX_GRAPH_SEEDS))
  const seeds: Array<{ id: string; weight: number }> = []
  const seedIds = new Set<string>()
  top.forEach((ref, index) => {
    if (!graph.pages.has(ref.id) || seedIds.has(ref.id)) return
    seedIds.add(ref.id)
    seeds.push({ id: ref.id, weight: 1 / (index + 1) })
  })
  if (seeds.length === 0) return { references: ranked.slice(0, limit), graphHits: 0 }

  const quota = graphResultQuota(limit, 0)
  const pprHits = runPersonalizedPageRank(graph.adjacency, seeds, { damping: 0.85, iterations: 12, limit: quota })
  if (pprHits.length === 0) return { references: ranked.slice(0, limit), graphHits: 0 }

  // 同时收集直接关联的种子标题用于解释关系边
  const directSeedTitles = new Map<string, Set<string>>()
  for (const seed of seeds) {
    const seedPage = graph.pages.get(seed.id)
    if (!seedPage) continue
    for (const neighborId of graph.adjacency.get(seed.id) ?? []) {
      if (seedIds.has(neighborId)) continue
      const set = directSeedTitles.get(neighborId) ?? new Set<string>()
      set.add(seedPage.title)
      directSeedTitles.set(neighborId, set)
    }
  }

  const selectedIds = new Set(pprHits.map(hit => hit.id))
  const byId = new Map(ranked.map(ref => [ref.id, ref]))
  const base = ranked.filter(ref => !selectedIds.has(ref.id)).slice(0, limit - pprHits.length)
  const appended: RetrievalReference[] = []
  for (const hit of pprHits) {
    const viaTitle = graph.pages.get(hit.viaSeedId)?.title
    const directSet = directSeedTitles.get(hit.id)
    const seedTitles = directSet && directSet.size > 0
      ? [...directSet]
      : (viaTitle ? [hit.hop === 2 ? `${viaTitle}（2跳关联）` : viaTitle] : [])
    const existing = byId.get(hit.id)
    if (existing !== undefined) {
      appended.push({
        ...existing,
        channels: existing.channels.includes('graph') ? existing.channels : [...existing.channels, 'graph'],
        graphRelations: seedTitles,
        relation: 'neighbor',
      })
      continue
    }
    const page = graph.pages.get(hit.id)
    if (page === undefined) continue
    appended.push(wikiReference(page, {
      source: 'Graph',
      channels: ['graph'],
      relation: 'neighbor',
      score: Math.min(1 / (RRF_K + 1), hit.score),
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
  cachedGraph?: WikiGraph,
): RetrievalRelationStructure {
  const graph = cachedGraph ?? buildWikiGraph(pages)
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

/** 给工具文本输出用的统一引用编号列表（支持 L1 核心详情 + L0 紧凑目录分层返回）。 */
export function formatReferences(
  references: readonly RetrievalReference[],
  meta: {
    mode: string
    counts: RetrievalCounts
    startIndex?: number
    hasMore?: boolean
    compact?: boolean
    minConfidence?: number
    autoByConfidence?: boolean
    autoLimit?: number
    /** 自适应分层披露：前 detailLimit 条给完整摘要片段，超出部分自动用紧凑单行目录展示，防爆上下文且不漏命中。 */
    detailLimit?: number
    adaptive?: boolean
    totalQualified?: number
  },
): string {
  if (references.length === 0) return '未在知识库中找到相关内容。'
  const lines: string[] = []
  const detailLimit = meta.compact === true ? 0 : (meta.detailLimit ?? references.length)
  for (const [index, ref] of references.entries()) {
    const where = ref.kind === 'wiki' ? 'Wiki' : '原始资料'
    const relations = ref.graphRelations && ref.graphRelations.length > 0 ? `\n   关系: ${ref.graphRelations.join('、')}` : ''
    const snippet = ref.snippet.replace(/\s+/gu, ' ').trim().slice(0, 220)
    const start = (meta.startIndex ?? 0) + index + 1
    const primaryConfidence = ref.hybridConfidence ?? ref.confidence
    const confidence = primaryConfidence === undefined ? '' : ` | 置信度: ${primaryConfidence.toFixed(2)}${ref.hybridConfidence !== undefined && ref.confidence !== undefined && Math.abs(ref.hybridConfidence - ref.confidence) >= 0.005 ? `（关键词 ${ref.confidence.toFixed(2)}）` : ''}`
    const isCompactRow = meta.compact === true || index >= detailLimit
    const header = `[${start}] ${ref.title} | id: \`${ref.readId}\` | 来源: ${referenceSourceLabel(ref)} | 类型: ${where}${confidence}${relations}`
    if (isCompactRow) lines.push(header)
    else if (ref.evidencePassages?.length) {
      lines.push(header, ...ref.evidencePassages.map(passage => `    [证据 id=\`${passage.readId}\` offset=${passage.offset} end=${passage.endOffset}${passage.heading ? ` | ${passage.heading.replace(/\s+/gu, ' ')}` : ''}] ${passage.text.replace(/\s+/gu, ' ').trim()}`))
    } else lines.push(`${header}\n    ${snippet}`)
  }
  const paging = [
    (meta.startIndex ?? 0) > 0 ? `从第 ${(meta.startIndex ?? 0) + 1} 条开始` : '',
    meta.adaptive === true && references.length > detailLimit && detailLimit > 0
      ? `自适应返回（前 ${detailLimit} 篇含摘要片段，其余 ${references.length - detailLimit} 篇为紧凑目录）`
      : meta.adaptive === true ? '自适应动态条数（按得分断崖截断）' : '',
    meta.totalQualified !== undefined && meta.totalQualified > references.length ? `共 ${meta.totalQualified} 篇合格` : '',
    meta.hasMore === true ? '还有更多，可用 mode="compact" + offset 继续翻页' : '',
    meta.compact === true ? 'compact 紧凑清单（无摘要，需要全文请 kb_read）' : '',
    meta.minConfidence === undefined ? '' : `置信度门槛 ${meta.minConfidence}`,
    meta.autoByConfidence === true ? `按阈值取全部合格结果（未指定 limit，安全上限 ${meta.autoLimit ?? 100} 条）` : '',
  ].filter(Boolean).join(' · ')
  return [
    `检索结果（模式 ${meta.mode} · Wiki ${meta.counts.tokenHits} · 原始资料 ${meta.counts.sourceHits} · 图谱 ${meta.counts.graphHits} · 返回 ${meta.counts.returned}${paging.length > 0 ? ` · ${paging}` : ''}）`,
    '引用时请在对应结论后用 [1]、[2] 标注下列编号；原文用 kb_read 读取对应 id。',
    '',
    ...lines,
  ].join('\n')
}
