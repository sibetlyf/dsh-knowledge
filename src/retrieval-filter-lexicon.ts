/**
 * 检索层「文件类型」过滤词典。
 *
 * 把 PPT / PDF / Excel / 表格 / 截图 这类文件类型词识别成**基于元数据**的过滤器，
 * 而不是必须出现在正文里的关键词：查询「PPT 模板」= 类型过滤 ppt + 实质词「模板」。
 *
 * 本模块保持纯逻辑（不依赖 node:fs / node:path），浏览器端也能安全打包；
 * 持久化由调用方注入 LexiconStorageAdapter（kb-search-tools.ts 提供文件实现）。
 *
 * 词典由三部分组成：
 *  - 内置类型别名（BUILTIN_FILTER_TYPES）；
 *  - 从知识库文档 / Wiki 元数据里学到的扩展名映射（例如 .key → ext:key）；
 *  - 从 tags / 分组里学到的高纯度类型同义词，以及高频通用过滤词（genericTokens）。
 */
import { queryTerms } from './wiki/search.js'

export const FILTER_LEXICON_VERSION = 1
export const FILTER_LEXICON_TTL_MS = 6 * 60 * 60 * 1000
export const FILTER_LEXICON_MAX_GENERIC_TOKENS = 40

export type FilterTypeSource = 'builtin' | 'learned'

export interface RetrievalFilterType {
  id: string
  label: string
  /** 查询里可识别的别名（小写，含扩展名） */
  aliases: string[]
  /** 文件扩展名（小写、不带点） */
  extensions: string[]
  source: FilterTypeSource
  support?: number
}

export interface LearnedFilterType {
  id: string
  label: string
  aliases: string[]
  extensions: string[]
  support: number
}

export interface GenericFilterToken {
  token: string
  support: number
  typeId?: string
}

/** 持久化到知识目录 JSON 的词典数据（只保存学到的部分，内置部分在加载时合并）。 */
export interface RetrievalFilterLexiconData {
  version: number
  /** 上次刷新时间（ISO）；从未刷新时为 1970-01-01 */
  updatedAt: string
  /** 上次刷新所用语料元数据的签名（顺序无关） */
  corpusSignature: string
  learnedAliases: Record<string, string[]>
  learnedExtensions: Record<string, string[]>
  learnedTypes: LearnedFilterType[]
  genericTokens: GenericFilterToken[]
}

export interface FilterAliasEntry {
  alias: string
  typeIds: string[]
  ascii: boolean
}

/** 合并内置 + 学到内容后的可检索词典。 */
export interface EffectiveFilterLexicon {
  types: RetrievalFilterType[]
  aliasToTypeIds: Map<string, string[]>
  extensionToTypeIds: Map<string, string[]>
  /** 按别名长度降序（长的优先匹配，避免「电子表格」被「表格」截胡） */
  aliasEntries: FilterAliasEntry[]
  maxAliasLength: number
}

export interface QueryFilterMatch {
  typeId: string
  alias: string
  start: number
  end: number
}

/** analyzeQueryFilters 的结果：查询里的类型过滤项 + 去掉过滤项后的实质词。 */
export interface QueryFilterAnalysis {
  query: string
  filters: QueryFilterMatch[]
  /** 去重后的规范化类型 id，例如 ['ppt'] */
  typeIds: string[]
  hasFilters: boolean
  /** 把识别出的类型词挖空后的查询（用于共现门控与评分） */
  residualQuery: string
  /** 去掉类型词、语气词、纯时间词后的实质关键词（小写） */
  substantiveTerms: string[]
}

export interface FilterDocumentMetadata {
  title?: string | undefined
  relPath?: string | undefined
  slug?: string | undefined
  tags?: readonly string[] | undefined
  group?: string | undefined
  extension?: string | undefined
  contentKind?: string | undefined
  mime?: string | undefined
  citationsJson?: string | undefined
  /** 额外来源引用（如 Wiki frontmatter 的 sources） */
  sources?: readonly string[] | undefined
}

export interface DocumentTypeProfile {
  /** 元数据能证明的类型 id */
  typeIds: string[]
  /** 元数据里出现的文件扩展名 */
  extensions: string[]
  /** 是否存在任何类型元数据（未知扩展名也算；为 false 时才启用词法回退） */
  hasTypeMetadata: boolean
}

export interface TypeFilterMatchResult {
  matched: boolean
  /** 命中的类型 id（元数据命中或词法回退命中） */
  matchedTypes: string[]
  /** 通过元数据命中的类型 id（用于加权） */
  metadataMatchedTypes: string[]
}

export interface LexiconCorpusDocument extends FilterDocumentMetadata {}

export interface LexiconCorpus {
  documents?: readonly LexiconCorpusDocument[]
  pages?: readonly LexiconCorpusDocument[]
}

export interface QueryCorpusOptions {
  now?: number | string
}

export interface LexiconStorageAdapter {
  read(): string | undefined
  write(json: string): void
}

export interface RetrievalFilterLexiconStoreOptions {
  storage?: LexiconStorageAdapter
  now?: () => number
  ttlMs?: number
  /** 测试/恢复用：直接给初始数据或 JSON 文本 */
  initial?: RetrievalFilterLexiconData | string
}

const CJK_RE = /[\u3400-\u9fff]/
const TIME_GENERIC_RE = /^(?:19\d{2}|20\d{2}|今年|去年|明年|本月|上月|下月|本周|上周|今天|昨天|最近|最新|当前|年度|季度|月度|\d{1,2}月|\d{1,2}日)$/u
const ASCII_ALNUM_RE = /[a-z0-9]/
const ASCII_FORMAT_TOKEN_RE = /^[a-z][a-z0-9+#]{1,11}$/

/** 语气词 / 检索动作词：不算实质关键词。 */
export const QUERY_FILLER_TERMS: ReadonlySet<string> = new Set([
  '怎么', '如何', '什么', '哪些', '哪个', '为什么', '是否', '请', '帮我', '我要', '查找', '搜索', '一下',
  '介绍', '相关', '关于', '查', '找', '搜', '看',
])

/**
 * tags / 分组里常见但与「文件格式」无关的记账词，不能学成类型别名
 * （否则所有 PPT 都带 upload 标签，就会把「upload」学成 ppt 的同义词）。
 */
const LEARN_ALIAS_BLOCKLIST: ReadonlySet<string> = new Set([
  'artifact', 'artifacts', 'involved', 'upload', 'uploads', 'deliverable', 'deliverables',
  'linked', 'source', 'sources', 'ocr', 'paper', 'papers', 'structured', 'extracted',
  'auto', 'writeback', 'record', 'records', 'file', 'files', 'document', 'documents',
  'note', 'notes', 'content', 'import', 'imported', 'export', 'exported', 'web', 'clip',
])

interface BuiltinFilterTypeDef {
  id: string
  label: string
  aliases: readonly string[]
  extensions: readonly string[]
}

const BUILTIN_FILTER_TYPES: readonly BuiltinFilterTypeDef[] = [
  {
    id: 'ppt',
    label: '演示文稿',
    aliases: ['ppt', 'pptx', 'pptm', 'pps', 'ppsx', 'ppsm', 'pot', 'potx', 'potm', 'odp', 'otp', 'powerpoint', '幻灯片', '幻灯片演示', '演示文稿', '演示文件', '演示'],
    extensions: ['ppt', 'pptx', 'pptm', 'pps', 'ppsx', 'ppsm', 'pot', 'potx', 'potm', 'odp', 'otp'],
  },
  {
    id: 'pdf',
    label: 'PDF',
    aliases: ['pdf', 'pdf文件'],
    extensions: ['pdf'],
  },
  {
    id: 'spreadsheet',
    label: '表格',
    aliases: ['excel', 'xlsx', 'xls', 'xlsm', 'xlsb', 'csv', 'tsv', 'ods', 'ots', '表格', '电子表格', '工作表'],
    extensions: ['xlsx', 'xls', 'xlsm', 'xlsb', 'csv', 'tsv', 'ods', 'ots'],
  },
  {
    id: 'word',
    label: 'Word 文档',
    aliases: ['word', 'docx', 'doc', 'docm', 'dotx', 'dot', 'odt', 'ott', 'rtf', 'word文档'],
    extensions: ['docx', 'doc', 'docm', 'dotx', 'dot', 'odt', 'ott', 'rtf'],
  },
  {
    id: 'markdown',
    label: 'Markdown',
    aliases: ['markdown', 'md', 'mdx', 'md文件'],
    extensions: ['markdown', 'md', 'mdx'],
  },
  {
    id: 'image',
    label: '图片',
    aliases: ['image', 'images', 'img', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'tif', 'tiff', 'ico', 'avif', 'heic', '图片', '截图', '图像', '照片'],
    extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'tif', 'tiff', 'ico', 'avif', 'heic'],
  },
  {
    id: 'text',
    label: '文本',
    aliases: ['txt', 'text', '文本', '文本文件', 'txt文件', 'log'],
    extensions: ['txt', 'text', 'log'],
  },
  {
    id: 'html',
    label: '网页',
    aliases: ['html', 'htm', '网页'],
    extensions: ['html', 'htm'],
  },
  {
    id: 'template',
    label: '模板',
    aliases: ['模板', '模板文件', 'template', 'potx', 'potm', 'pot', 'dotx', 'dotm', 'dot', 'xltx', 'xltm', 'xlt', 'otp', 'ott', 'ots'],
    extensions: ['potx', 'potm', 'pot', 'dotx', 'dotm', 'dot', 'xltx', 'xltm', 'xlt', 'otp', 'ott', 'ots'],
  },
]

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function uniqueStrings(values: Iterable<string>): string[] {
  return [...new Set(values)]
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(compareText)
}

function normalizeAliases(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  const out = new Set<string>()
  for (const raw of values) {
    if (typeof raw !== 'string') continue
    const value = raw.trim().toLowerCase()
    if (value.length > 0 && value.length <= 48) out.add(value)
  }
  return [...out].sort(compareText)
}

function addToMultiMap(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key)
  if (list === undefined) map.set(key, [value])
  else if (!list.includes(value)) list.push(value)
}

/** 与 node:crypto 无关的确定性文本指纹（浏览器端也能用）。 */
export function hashText(value: string): string {
  const text = String(value ?? '')
  let forward = 0x811c9dc5
  let backward = 0x9747b28c ^ text.length
  for (let i = 0; i < text.length; i += 1) {
    forward = Math.imul(forward ^ text.charCodeAt(i), 0x01000193)
  }
  for (let i = text.length - 1; i >= 0; i -= 1) {
    backward = Math.imul(backward ^ text.charCodeAt(i), 0x85ebca6b)
  }
  return `${(forward >>> 0).toString(16).padStart(8, '0')}${(backward >>> 0).toString(16).padStart(8, '0')}-${text.length.toString(36)}`
}

export function createEmptyLexiconData(now = 0): RetrievalFilterLexiconData {
  const time = Number.isFinite(now) ? now : 0
  return {
    version: FILTER_LEXICON_VERSION,
    updatedAt: new Date(time).toISOString(),
    corpusSignature: '',
    learnedAliases: {},
    learnedExtensions: {},
    learnedTypes: [],
    genericTokens: [],
  }
}

/** 把（可能来自磁盘的）任意 JSON 规整成合法词典数据；无法识别时返回 undefined。 */
export function normalizeLexiconData(raw: unknown): RetrievalFilterLexiconData | undefined {
  let value: unknown = raw
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw) as unknown } catch { return undefined }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const obj = value as Record<string, unknown>
  if (obj.version !== FILTER_LEXICON_VERSION) return undefined
  const updatedAt = typeof obj.updatedAt === 'string' && Number.isFinite(Date.parse(obj.updatedAt))
    ? new Date(Date.parse(obj.updatedAt)).toISOString()
    : new Date(0).toISOString()
  const learnedAliases: Record<string, string[]> = {}
  if (obj.learnedAliases !== null && typeof obj.learnedAliases === 'object' && !Array.isArray(obj.learnedAliases)) {
    for (const [key, list] of Object.entries(obj.learnedAliases as Record<string, unknown>)) {
      const aliases = normalizeAliases(list)
      if (key && aliases.length > 0) learnedAliases[key] = aliases
    }
  }
  const learnedExtensions: Record<string, string[]> = {}
  if (obj.learnedExtensions !== null && typeof obj.learnedExtensions === 'object' && !Array.isArray(obj.learnedExtensions)) {
    for (const [key, list] of Object.entries(obj.learnedExtensions as Record<string, unknown>)) {
      const exts = normalizeAliases(list)
      if (key && exts.length > 0) learnedExtensions[key] = exts
    }
  }
  const learnedTypes: LearnedFilterType[] = []
  if (Array.isArray(obj.learnedTypes)) {
    for (const item of obj.learnedTypes) {
      if (item === null || typeof item !== 'object') continue
      const entry = item as Record<string, unknown>
      const id = typeof entry.id === 'string' ? entry.id.trim() : ''
      if (!id) continue
      const extensions = normalizeAliases(entry.extensions)
      const aliases = uniqueSorted([...normalizeAliases(entry.aliases), ...extensions])
      if (aliases.length === 0) continue
      learnedTypes.push({
        id,
        label: typeof entry.label === 'string' && entry.label.trim().length > 0 ? entry.label.trim() : id.toUpperCase(),
        aliases,
        extensions,
        support: typeof entry.support === 'number' && Number.isFinite(entry.support) ? Math.max(0, Math.trunc(entry.support)) : 0,
      })
    }
  }
  const genericTokens: GenericFilterToken[] = []
  if (Array.isArray(obj.genericTokens)) {
    for (const item of obj.genericTokens) {
      if (item === null || typeof item !== 'object') continue
      const entry = item as Record<string, unknown>
      const token = typeof entry.token === 'string' ? entry.token.trim().toLowerCase() : ''
      if (!token) continue
      const support = typeof entry.support === 'number' && Number.isFinite(entry.support) ? Math.max(0, Math.trunc(entry.support)) : 0
      genericTokens.push({
        token,
        support,
        ...(typeof entry.typeId === 'string' && entry.typeId.length > 0 ? { typeId: entry.typeId } : {}),
      })
    }
  }
  return {
    version: FILTER_LEXICON_VERSION,
    updatedAt,
    corpusSignature: typeof obj.corpusSignature === 'string' ? obj.corpusSignature : '',
    learnedAliases,
    learnedExtensions,
    learnedTypes,
    genericTokens,
  }
}

/** 合并内置类型 + 学到的类型/别名/扩展名，编译成可高效查询的词典。 */
export function compileFilterLexicon(data?: RetrievalFilterLexiconData | null): EffectiveFilterLexicon {
  const byId = new Map<string, RetrievalFilterType>()
  for (const def of BUILTIN_FILTER_TYPES) {
    byId.set(def.id, {
      id: def.id,
      label: def.label,
      aliases: uniqueSorted([...def.aliases, ...def.extensions]),
      extensions: uniqueSorted(def.extensions),
      source: 'builtin',
    })
  }
  if (data !== undefined && data !== null) {
    for (const raw of Array.isArray(data.learnedTypes) ? data.learnedTypes : []) {
      if (raw === null || typeof raw !== 'object') continue
      const id = typeof raw.id === 'string' ? raw.id.trim() : ''
      if (!id) continue
      const extensions = normalizeAliases(raw.extensions)
      const aliases = uniqueSorted([...normalizeAliases(raw.aliases), ...extensions])
      if (aliases.length === 0) continue
      const existing = byId.get(id)
      if (existing !== undefined) {
        existing.aliases = uniqueSorted([...existing.aliases, ...aliases])
        existing.extensions = uniqueSorted([...existing.extensions, ...extensions])
        continue
      }
      byId.set(id, {
        id,
        label: typeof raw.label === 'string' && raw.label.trim().length > 0 ? raw.label.trim() : id.toUpperCase(),
        aliases,
        extensions,
        source: 'learned',
        ...(typeof raw.support === 'number' && Number.isFinite(raw.support) ? { support: Math.max(0, raw.support) } : {}),
      })
    }
    if (data.learnedAliases !== null && typeof data.learnedAliases === 'object') {
      for (const [id, values] of Object.entries(data.learnedAliases)) {
        const type = byId.get(id)
        if (type === undefined) continue
        const aliases = normalizeAliases(values)
        if (aliases.length > 0) type.aliases = uniqueSorted([...type.aliases, ...aliases])
      }
    }
    if (data.learnedExtensions !== null && typeof data.learnedExtensions === 'object') {
      for (const [id, values] of Object.entries(data.learnedExtensions)) {
        const type = byId.get(id)
        if (type === undefined) continue
        const extensions = normalizeAliases(values)
        if (extensions.length === 0) continue
        type.extensions = uniqueSorted([...type.extensions, ...extensions])
        type.aliases = uniqueSorted([...type.aliases, ...extensions])
      }
    }
  }
  const types = [...byId.values()]
    .map(type => ({
      ...type,
      aliases: uniqueSorted([...type.aliases, ...type.extensions]),
      extensions: uniqueSorted(type.extensions),
    }))
    .sort((a, b) => compareText(a.id, b.id))
  const aliasToTypeIds = new Map<string, string[]>()
  const extensionToTypeIds = new Map<string, string[]>()
  for (const type of types) {
    for (const alias of type.aliases) addToMultiMap(aliasToTypeIds, alias, type.id)
    for (const ext of type.extensions) addToMultiMap(extensionToTypeIds, ext, type.id)
  }
  const aliasEntries: FilterAliasEntry[] = [...aliasToTypeIds.entries()]
    .map(([alias, typeIds]) => ({ alias, typeIds, ascii: !CJK_RE.test(alias) }))
    .sort((a, b) => (b.alias.length - a.alias.length) || compareText(a.alias, b.alias))
  return {
    types,
    aliasToTypeIds,
    extensionToTypeIds,
    aliasEntries,
    maxAliasLength: aliasEntries[0]?.alias.length ?? 0,
  }
}

const EMPTY_FILTER_LEXICON: EffectiveFilterLexicon = compileFilterLexicon(createEmptyLexiconData(0))

export function isEffectiveFilterLexicon(value: unknown): value is EffectiveFilterLexicon {
  if (value === null || typeof value !== 'object') return false
  const candidate = value as Partial<EffectiveFilterLexicon>
  return Array.isArray(candidate.aliasEntries) && candidate.aliasToTypeIds instanceof Map && Array.isArray(candidate.types)
}

function asCompiledLexicon(lexicon?: RetrievalFilterLexiconData | EffectiveFilterLexicon | null): EffectiveFilterLexicon {
  if (lexicon === undefined || lexicon === null) return EMPTY_FILTER_LEXICON
  return isEffectiveFilterLexicon(lexicon) ? lexicon : compileFilterLexicon(lexicon)
}

function isAsciiWordChar(ch: string | undefined): boolean {
  return ch !== undefined && ASCII_ALNUM_RE.test(ch)
}

/** 实体词拆分方式与知识检索原有的精度门控保持一致：按空白/标点 + 中英文边界切开。 */
function splitSubstantiveParts(query: string): string[] {
  const parts = String(query ?? '').trim()
    .split(/[\s,，、;；|｜/]+/u)
    .flatMap(part => part.match(/[A-Za-z0-9][A-Za-z0-9_.+-]*|[\u3400-\u9fff]+/gu) ?? [])
  return parts
}

function isSubstantiveQueryPart(part: string): boolean {
  const lower = part.toLowerCase()
  if (QUERY_FILLER_TERMS.has(lower)) return false
  const terms = queryTerms(lower)
  return terms.length > 0 && !terms.every(term => term.isGenericTime)
}

/** 识别查询里的类型过滤词，返回过滤项与去掉过滤项后的实质关键词。 */
export function analyzeQueryFilters(
  queryInput: string,
  lexicon?: RetrievalFilterLexiconData | EffectiveFilterLexicon | null,
): QueryFilterAnalysis {
  const query = String(queryInput ?? '')
  const lower = query.toLowerCase()
  const compiled = asCompiledLexicon(lexicon)
  const masked = new Uint8Array(lower.length)
  const filters: QueryFilterMatch[] = []
  for (const entry of compiled.aliasEntries) {
    const alias = entry.alias
    if (alias.length === 0 || alias.length > lower.length) continue
    let from = 0
    for (;;) {
      const idx = lower.indexOf(alias, from)
      if (idx < 0) break
      from = idx + 1
      const end = idx + alias.length
      let occupied = false
      for (let i = idx; i < end; i += 1) {
        if (masked[i] === 1) { occupied = true; break }
      }
      if (occupied) continue
      if (entry.ascii) {
        if (isAsciiWordChar(lower[idx - 1]) || isAsciiWordChar(lower[end])) continue
      }
      for (let i = idx; i < end; i += 1) masked[i] = 1
      for (const typeId of entry.typeIds) filters.push({ typeId, alias, start: idx, end })
      from = end
    }
  }
  filters.sort((a, b) => (a.start - b.start) || compareText(a.typeId, b.typeId))
  const typeIds = uniqueStrings(filters.map(filter => filter.typeId))
  if (filters.length === 0) {
    const substantiveTerms: string[] = []
    const seen = new Set<string>()
    for (const part of splitSubstantiveParts(query)) {
      const term = part.toLowerCase()
      if (seen.has(term) || !isSubstantiveQueryPart(term)) continue
      seen.add(term)
      substantiveTerms.push(term)
    }
    return {
      query,
      filters: [],
      typeIds: [],
      hasFilters: false,
      residualQuery: query.trim(),
      substantiveTerms,
    }
  }
  let residual = ''
  for (let i = 0; i < lower.length; i += 1) residual += masked[i] === 1 ? ' ' : lower[i]
  const residualQuery = residual.replace(/\s+/gu, ' ').trim()
  const substantiveTerms: string[] = []
  const seen = new Set<string>()
  for (const part of splitSubstantiveParts(residualQuery)) {
    const term = part.toLowerCase()
    if (seen.has(term) || !isSubstantiveQueryPart(term)) continue
    seen.add(term)
    substantiveTerms.push(term)
  }
  return {
    query,
    filters,
    typeIds,
    hasFilters: true,
    residualQuery,
    substantiveTerms,
  }
}

function cleanExtension(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const value = raw.trim().toLowerCase().replace(/^\.+/u, '')
  if (value.length === 0 || value.length > 16) return ''
  // 扩展名以字母开头，避免把「v1.2」「2026.1」这类版本号误认成文件类型元数据。
  return /^[a-z][a-z0-9+#-]*$/u.test(value) ? value : ''
}

function extensionOfPath(path: unknown): string {
  if (typeof path !== 'string') return ''
  const base = path.trim().split(/[\\/]/u).pop() ?? ''
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot >= base.length - 1) return ''
  return cleanExtension(base.slice(dot + 1))
}

/** 从标题 / relPath / slug / 显式 extension 字段收集扩展名。 */
export function collectDocumentExtensions(meta: FilterDocumentMetadata): string[] {
  const found = new Set<string>()
  const explicit = cleanExtension(meta.extension)
  if (explicit) found.add(explicit)
  for (const field of [meta.relPath, meta.title, meta.slug]) {
    const ext = extensionOfPath(field)
    if (ext) found.add(ext)
  }
  return [...found].sort(compareText)
}

/** 在任意文本里查找出现的类型别名（ASCII 词按词边界，CJK 按子串）。 */
export function matchTypeIdsInText(
  text: string,
  lexicon?: RetrievalFilterLexiconData | EffectiveFilterLexicon | null,
): string[] {
  const lower = String(text ?? '').toLowerCase()
  if (lower.length === 0) return []
  const compiled = asCompiledLexicon(lexicon)
  const ids = new Set<string>()
  for (const entry of compiled.aliasEntries) {
    const alias = entry.alias
    if (alias.length === 0 || alias.length > lower.length) continue
    if (entry.ascii) {
      let from = 0
      for (;;) {
        const idx = lower.indexOf(alias, from)
        if (idx < 0) break
        from = idx + 1
        const end = idx + alias.length
        if (isAsciiWordChar(lower[idx - 1]) || isAsciiWordChar(lower[end])) continue
        for (const typeId of entry.typeIds) ids.add(typeId)
        break
      }
    } else if (lower.includes(alias)) {
      for (const typeId of entry.typeIds) ids.add(typeId)
    }
  }
  return [...ids].sort(compareText)
}

/**
 * 读取文档元数据里的类型信号：扩展名 / tags / 分组 / 标题&slug 里的别名 /
 * citationsJson 与 sources 里引用的文件名 / mime / contentKind。
 */
function nameLooksLikeTemplate(raw: string): boolean {
  const value = String(raw ?? '').trim()
  if (value.length === 0) return false
  const base = value.split(/[\\/]/u).pop() ?? value
  const withoutDescription = base.replace(/[（(][^（()）]*[)）]?$/u, '').trim()
  const stem = withoutDescription.replace(/\.[a-z0-9]{1,8}$/iu, '').trim()
  if (stem.length === 0) return false
  const canonicalStem = stem.replace(/[\s_-]*\d+$/u, '').trim()
  if (/^模板(?:文件|合集|手册|大全|库)?$/u.test(canonicalStem)) return true
  if (/模板(?:文件|合集|手册|大全|库)?$/u.test(canonicalStem)) return true
  if (/(?:^|[\s_-])template$/iu.test(canonicalStem)) return true
  if (/(?:^|[\s_-])templates?\.(?:potx|potm|pot|dotx|dotm|dot|xltx|xltm|xlt|otp|ott|ots)$/iu.test(base)) return true
  return false
}

export function describeDocumentTypes(
  meta: FilterDocumentMetadata,
  lexicon?: RetrievalFilterLexiconData | EffectiveFilterLexicon | null,
  ): DocumentTypeProfile {
  const compiled = asCompiledLexicon(lexicon)
  const ids = new Set<string>()
  const isWikiPage = typeof meta.slug === 'string' && meta.slug.trim().length > 0
  const addTypeIds = (values: Iterable<string>): void => {
    for (const typeId of values) {
      // “模板”不是普通内容词：只按明确的模板元数据判定，不能只因标题/正文出现“模板”就命中。
      if (typeId === 'template') continue
      ids.add(typeId)
    }
  }
  const extensions = collectDocumentExtensions(meta)
  for (const ext of extensions) {
    const mapped = compiled.extensionToTypeIds.get(ext) ?? compiled.aliasToTypeIds.get(ext)
    if (mapped !== undefined) addTypeIds(mapped)
  }
  const tagText = [
    ...(Array.isArray(meta.tags) ? meta.tags : []),
    typeof meta.group === 'string' ? meta.group : '',
  ].filter(value => typeof value === 'string' && value.trim().length > 0).join('\n')
  if (tagText.length > 0) addTypeIds(matchTypeIdsInText(tagText, compiled))
  const nameText = [meta.title, meta.relPath, meta.slug]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .join('\n')
  if (nameText.length > 0) addTypeIds(matchTypeIdsInText(nameText, compiled))
  const refText = [
    typeof meta.citationsJson === 'string' ? meta.citationsJson : '',
    ...(Array.isArray(meta.sources) ? meta.sources : []),
    typeof meta.mime === 'string' ? meta.mime : '',
  ].filter(value => typeof value === 'string' && value.trim().length > 0).join('\n')
  if (refText.length > 0) addTypeIds(matchTypeIdsInText(refText, compiled))
  // Template is metadata-based only: template file extensions, explicit template tags/groups,
  // or a file/source name that itself is a template name. Descriptive titles such as
  // "演示文稿1.pptx（…经营模板）" or overview source lists must not make a page a template.
  const hasTemplateExtension = extensions.some(ext => compiled.extensionToTypeIds.get(ext)?.includes('template') === true)
  const tagEntries = [...(Array.isArray(meta.tags) ? meta.tags : []), typeof meta.group === 'string' ? meta.group : '']
  const hasTemplateTag = tagEntries.some(tag => /^(?:模板|模板文件|template)$/iu.test(tag.trim()))
  const templateSourceNames = isWikiPage
    ? (Array.isArray(meta.sources) ? meta.sources : [])
    : [meta.title, meta.relPath].filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
  const hasTemplateName = templateSourceNames.some(nameLooksLikeTemplate)
  if (hasTemplateExtension || hasTemplateTag || hasTemplateName) ids.add('template')
  if (meta.contentKind === 'pdf') ids.add('pdf')
  if (meta.contentKind === 'image') ids.add('image')
  const typeIds = [...ids].sort(compareText)
  return {
    typeIds,
    extensions,
    hasTypeMetadata: extensions.length > 0 || typeIds.length > 0,
  }
}

/**
 * 类型过滤判定：
 *  - 无类型过滤词 → 直接通过；
 *  - 文档元数据命中 → 通过；
 *  - 文档完全没有类型元数据（标题无扩展名/标签无格式词）→ 词法回退，
 *    正文/标题里出现该类型别名也算命中，避免没有扩展名的文档被误杀；
 *  - 文档有元数据但类型不符（比如 .md 文档）→ 不通过。
 * 多个类型过滤词按 AND 处理。
 */
export function matchTypeFilter(
  analysis: QueryFilterAnalysis,
  profile: DocumentTypeProfile,
  lexicon: RetrievalFilterLexiconData | EffectiveFilterLexicon | null | undefined,
  documentText: string,
): TypeFilterMatchResult {
  if (analysis.typeIds.length === 0) {
    return { matched: true, matchedTypes: [], metadataMatchedTypes: [] }
  }
  const compiled = asCompiledLexicon(lexicon)
  const matchedTypes: string[] = []
  const metadataMatchedTypes: string[] = []
  let lexicalTypes: Set<string> | undefined
  for (const typeId of analysis.typeIds) {
    if (profile.typeIds.includes(typeId)) {
      matchedTypes.push(typeId)
      metadataMatchedTypes.push(typeId)
      continue
    }
    if (!profile.hasTypeMetadata) {
      lexicalTypes ??= new Set(matchTypeIdsInText(documentText, compiled).filter(typeId => typeId !== 'template'))
      if (lexicalTypes.has(typeId)) {
        matchedTypes.push(typeId)
        continue
      }
    }
    return { matched: false, matchedTypes: [], metadataMatchedTypes: [] }
  }
  return { matched: true, matchedTypes, metadataMatchedTypes }
}

function corpusDocumentLine(kind: string, doc: LexiconCorpusDocument): string {
  const tags = Array.isArray(doc.tags)
    ? doc.tags.map(tag => String(tag).trim().toLowerCase()).filter(Boolean).sort(compareText).join(',')
    : ''
  return [
    kind,
    typeof doc.title === 'string' ? doc.title : '',
    typeof doc.relPath === 'string' ? doc.relPath : '',
    typeof doc.slug === 'string' ? doc.slug : '',
    typeof doc.extension === 'string' ? doc.extension : '',
    typeof doc.group === 'string' ? doc.group : '',
    typeof doc.contentKind === 'string' ? doc.contentKind : '',
    typeof doc.mime === 'string' ? doc.mime : '',
    typeof doc.citationsJson === 'string' ? doc.citationsJson : '',
    tags,
  ].join('\u0001')
}

/** 语料元数据签名：与顺序无关，用作词典缓存失效依据。 */
export function corpusSignature(corpus: LexiconCorpus): string {
  const lines: string[] = []
  for (const doc of corpus.documents ?? []) lines.push(corpusDocumentLine('d', doc))
  for (const doc of corpus.pages ?? []) lines.push(corpusDocumentLine('p', doc))
  lines.sort(compareText)
  return `${lines.length}:${hashText(lines.join('\n'))}`
}

function collectAliasCandidateTokens(doc: LexiconCorpusDocument): string[] {
  const out = new Set<string>()
  const pushValue = (value: unknown): void => {
    if (typeof value !== 'string') return
    const lower = value.trim().toLowerCase()
    if (lower.length === 0) return
    for (const token of lower.match(/[a-z][a-z0-9+#]{1,11}/g) ?? []) out.add(token)
    for (const piece of lower.split(/[/\\>\s,，、|;；:：]+/u)) {
      if (ASCII_FORMAT_TOKEN_RE.test(piece)) out.add(piece)
    }
  }
  if (Array.isArray(doc.tags)) for (const tag of doc.tags) pushValue(tag)
  if (typeof doc.group === 'string') {
    for (const piece of doc.group.split(/[/\\>\s,，、|;；:：]+/u)) pushValue(piece)
  }
  return [...out].sort(compareText)
}

function sortedAliasRecord(record: Record<string, string[]>): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const key of Object.keys(record).sort(compareText)) {
    const values = uniqueSorted(record[key] ?? [])
    if (values.length > 0) out[key] = values
  }
  return out
}

function pickDominantType(counts: Map<string, number>): { typeId: string; count: number } | undefined {
  let best: { typeId: string; count: number } | undefined
  for (const [typeId, count] of [...counts.entries()].sort((a, b) => (b[1] - a[1]) || compareText(a[0], b[0]))) {
    if (best === undefined || count > best.count) best = { typeId, count }
  }
  return best
}

/**
 * 从活跃文档 / Wiki 元数据里学习：
 *  - 新的扩展名：能归到已知类型就并入该类型（learnedExtensions），否则成为新类型 ext:<ext>；
 *  - 高纯度类型同义词：tags / 分组里的 ASCII 格式词若 ≥2 篇且 ≥80% 属于某类型，学成该类型别名；
 *  - 高频通用过滤词：记录到 genericTokens（便于诊断/测试，不产生新的类型垃圾）。
 *
 * 纯函数、确定性（输入相同则输出相同，updatedAt 由 now 决定）。
 */
export function learnFilterLexicon(corpus: LexiconCorpus, options: QueryCorpusOptions = {}): RetrievalFilterLexiconData {
  const empty = createEmptyLexiconData(typeof options.now === 'number' || typeof options.now === 'string' ? new Date(options.now).getTime() : Date.now())
  const base = compileFilterLexicon(empty)
  const docs: LexiconCorpusDocument[] = [
    ...(corpus.documents ?? []),
    ...(corpus.pages ?? []),
  ]
  interface DocProfile {
    doc: LexiconCorpusDocument
    extensions: string[]
    types: string[]
  }
  const profiles: DocProfile[] = docs.map(doc => {
    const extensions = collectDocumentExtensions(doc)
    const types = describeDocumentTypes(doc, base).typeIds
    return { doc, extensions, types }
  })

  // 1) 扩展名统计：先看哪些扩展名还不认识，以及带这些扩展名的文档在元数据里被标成了什么类型。
  const extensionStats = new Map<string, { support: number; types: Map<string, number> }>()
  for (const profile of profiles) {
    for (const ext of profile.extensions) {
      if (base.aliasToTypeIds.has(ext) || base.extensionToTypeIds.has(ext)) continue
      const stat = extensionStats.get(ext) ?? { support: 0, types: new Map<string, number>() }
      stat.support += 1
      for (const typeId of profile.types) stat.types.set(typeId, (stat.types.get(typeId) ?? 0) + 1)
      extensionStats.set(ext, stat)
    }
  }
  const learnedAliases: Record<string, string[]> = {}
  const learnedExtensions: Record<string, string[]> = {}
  const learnedTypes: LearnedFilterType[] = []
  const addToRecord = (record: Record<string, string[]>, key: string, value: string): void => {
    const list = record[key] ?? []
    if (!list.includes(value)) list.push(value)
    record[key] = list
  }
  for (const ext of [...extensionStats.keys()].sort(compareText)) {
    const stat = extensionStats.get(ext)!
    const dominant = pickDominantType(stat.types)
    if (dominant !== undefined && dominant.count > 0 && dominant.count / stat.support >= 0.8) {
      addToRecord(learnedExtensions, dominant.typeId, ext)
    } else {
      learnedTypes.push({
        id: `ext:${ext}`,
        label: ext.toUpperCase(),
        aliases: [ext],
        extensions: [ext],
        support: stat.support,
      })
    }
  }

  // 2) tags / 分组里的格式词：需要足够高频 + 高纯度才学成别名，避免把主题词（论文、汇报…）当过滤词。
  const interim = compileFilterLexicon({
    ...empty,
    learnedAliases,
    learnedExtensions,
    learnedTypes: learnedTypes.map(type => ({ ...type, aliases: [...type.aliases], extensions: [...type.extensions] })),
  })
  const tokenStats = new Map<string, { support: number; types: Map<string, number> }>()
  for (const profile of profiles) {
    const tokens = collectAliasCandidateTokens(profile.doc)
    if (tokens.length === 0) continue
    const types = describeDocumentTypes(profile.doc, interim).typeIds
    for (const token of tokens) {
      if (token.length < 2 || token.length > 16) continue
      if (interim.aliasToTypeIds.has(token)) continue
      if (QUERY_FILLER_TERMS.has(token) || LEARN_ALIAS_BLOCKLIST.has(token)) continue
      if (TIME_GENERIC_RE.test(token)) continue
      const stat = tokenStats.get(token) ?? { support: 0, types: new Map<string, number>() }
      stat.support += 1
      for (const typeId of types) stat.types.set(typeId, (stat.types.get(typeId) ?? 0) + 1)
      tokenStats.set(token, stat)
    }
  }
  const genericTokens: GenericFilterToken[] = []
  for (const token of [...tokenStats.keys()].sort(compareText)) {
    const stat = tokenStats.get(token)!
    if (stat.support < 2) continue
    const dominant = pickDominantType(stat.types)
    if (dominant === undefined || dominant.count < 2 || dominant.count / stat.support < 0.8) {
      // 高频但类型混杂：只记录成通用过滤词候选，不绑定到某个类型。
      genericTokens.push({ token, support: stat.support })
      continue
    }
    addToRecord(learnedAliases, dominant.typeId, token)
    genericTokens.push({ token, support: stat.support, typeId: dominant.typeId })
  }
  genericTokens.sort((a, b) => (b.support - a.support) || compareText(a.token, b.token))

  return {
    version: FILTER_LEXICON_VERSION,
    updatedAt: empty.updatedAt,
    corpusSignature: corpusSignature(corpus),
    learnedAliases: sortedAliasRecord(learnedAliases),
    learnedExtensions: sortedAliasRecord(learnedExtensions),
    learnedTypes: learnedTypes
      .map(type => ({
        id: type.id,
        label: type.label,
        aliases: uniqueSorted(type.aliases),
        extensions: uniqueSorted(type.extensions),
        support: type.support,
      }))
      .sort((a, b) => compareText(a.id, b.id)),
    genericTokens: genericTokens.slice(0, FILTER_LEXICON_MAX_GENERIC_TOKENS),
  }
}

function updatedAtMs(data: RetrievalFilterLexiconData): number | undefined {
  const ms = Date.parse(data.updatedAt)
  return Number.isFinite(ms) && ms > 0 ? ms : undefined
}

/**
 * 可持久化、带 TTL 与懒刷新的词典仓库。
 *  - load()/save() 走注入的 storage（JSON 文本）；
 *  - refreshIfStale(corpus) 在 TTL 到期或语料签名变化时重算并落盘；
 *  - analyze(query) 用当前词典分析查询。
 */
export class RetrievalFilterLexiconStore {
  private readonly storage: LexiconStorageAdapter | undefined
  private readonly now: () => number
  private readonly ttlMs: number
  private current: RetrievalFilterLexiconData
  private compiled: EffectiveFilterLexicon
  private lastRefreshedAt: number | undefined

  constructor(options: RetrievalFilterLexiconStoreOptions = {}) {
    this.storage = options.storage
    this.now = options.now ?? (() => Date.now())
    this.ttlMs = options.ttlMs !== undefined && Number.isFinite(options.ttlMs) && options.ttlMs > 0
      ? options.ttlMs
      : FILTER_LEXICON_TTL_MS
    const initial = options.initial === undefined
      ? this.readFromStorage()
      : normalizeLexiconData(options.initial)
    this.current = initial ?? createEmptyLexiconData(0)
    this.compiled = compileFilterLexicon(this.current)
    this.lastRefreshedAt = updatedAtMs(this.current)
  }

  get data(): RetrievalFilterLexiconData { return this.current }
  get lexicon(): EffectiveFilterLexicon { return this.compiled }
  get ttl(): number { return this.ttlMs }

  private readFromStorage(): RetrievalFilterLexiconData | undefined {
    if (this.storage === undefined) return undefined
    try {
      const raw = this.storage.read()
      return raw === undefined ? undefined : normalizeLexiconData(raw)
    } catch {
      return undefined
    }
  }

  /** 从 storage 重新读取词典（解析失败时保留当前内存词典）。 */
  load(): RetrievalFilterLexiconData {
    const loaded = this.readFromStorage()
    if (loaded !== undefined) this.apply(loaded)
    return this.current
  }

  /** 把当前词典写入 storage（没有 storage 时是 no-op）。 */
  save(): void {
    this.storage?.write(JSON.stringify(this.current))
  }

  private apply(next: RetrievalFilterLexiconData): void {
    this.current = next
    this.compiled = compileFilterLexicon(next)
    this.lastRefreshedAt = updatedAtMs(next)
  }

  /** 当前是否已过期（TTL 到期，或传入语料签名与上次刷新不同）。 */
  isStale(corpus?: LexiconCorpus, now = this.now()): boolean {
    if (this.lastRefreshedAt === undefined) return true
    if (now - this.lastRefreshedAt >= this.ttlMs) return true
    if (corpus !== undefined && corpusSignature(corpus) !== this.current.corpusSignature) return true
    return false
  }

  /** 无视 TTL 立刻按语料重学并落盘。 */
  refresh(corpus: LexiconCorpus, options: { now?: number } = {}): RetrievalFilterLexiconData {
    const now = options.now ?? this.now()
    this.apply(learnFilterLexicon(corpus, { now }))
    try { this.save() } catch { /* 持久化失败不影响内存词典 */ }
    return this.current
  }

  /** TTL 到期或语料变化时重学；返回是否真的刷新了。 */
  refreshIfStale(corpus: LexiconCorpus, options: { force?: boolean; now?: number } = {}): boolean {
    const now = options.now ?? this.now()
    if (options.force !== true && !this.isStale(corpus, now)) return false
    this.apply(learnFilterLexicon(corpus, { now }))
    try { this.save() } catch { /* 持久化失败不影响内存词典 */ }
    return true
  }

  analyze(query: string): QueryFilterAnalysis {
    return analyzeQueryFilters(query, this.compiled)
  }
}
