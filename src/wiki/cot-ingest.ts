/**
 * 两阶段 Chain-of-Thought Wiki 自动抽取与生成引擎（融合 llm_wiki + dsh-knowledge 五道质量门）。
 *
 * 核心特性：
 *  1. 推理 / 正文 Token 分离预算：避免深度思考模型耗尽 maxTokens 导致截断；
 *  2. 超长文档语义分块 + 断点续传 Checkpoint + Global Digest `Page-worthy` 准入裁决；
 *  3. Step 1 结构化分析（严格主体边界 + 保留 DDL/API/表格 + 结合 L0/L1 概览与 purpose/schema）；
 *  4. Step 2 多页生成 + `=== FILE: ... ===` 解析 + 截断页面定向续写修复 + 确定性兜底 Source Summary；
 *  5. 三层防线 `mergeWikiPageContent`（防 0.7 缩水丢数据） + 无损 `applyWikilinkSuggestions`；
 *  6. 全部产出必须经过 dsh-knowledge 原有五道质量门（validateWikiDraft）后落库。
 */
import { createHash } from 'node:crypto'
import { parseWikiDraft, validateWikiDraft, wikiSlug, type WikiIssue, type WikiStatus } from './compile.js'
import { extractWikiFrontmatter } from './graph.js'
import { mergeWikiPageContent, type WikiPageMergerFn } from './page-merge.js'
import { parseWikiSchemaRouting, resolveWikiPageRoute, STANDARD_WIKI_TYPES } from './schema-routing.js'
import { wikiTokens } from './search.js'
import type { WikiPageRecord, WikiStore } from './store.js'
import { applyWikilinkSuggestions, buildWikilinkEnrichPrompt, parseWikilinkSuggestions } from './wikilink-enricher.js'

export interface CotWikiModelRequest {
  system: string
  user: string
  maxTokens: number
  reasoningBudgetTokens?: number
  signal?: AbortSignal
}

export interface CotChunkCheckpoint {
  fingerprint: string
  completedChunks: number
  chunkAnalyses: string[]
}

export interface CotCheckpointStore {
  load(key: string): Promise<CotChunkCheckpoint | undefined> | CotChunkCheckpoint | undefined
  save(key: string, value: CotChunkCheckpoint): Promise<void> | void
  clear(key: string): Promise<void> | void
}

export interface CotWikiReviewItem {
  kind: 'contradiction' | 'duplicate' | 'missing-page' | 'suggestion'
  title: string
  detail: string
  options: Array<'Create Page' | 'Skip'>
  searchQueries: string[]
}

export interface CotWikiIngestInput {
  kbId: string
  documentId: string
  documentTitle: string
  sourceFileName: string
  content: string
  knownChunkIds: readonly string[]
  purpose?: string
  schemaMarkdown?: string
  /** 来自 OpenViking 或 HierarchyIndex 的 L0/L1 概览（替代全量 index.md，大幅省 Token） */
  hierarchyOverview?: string
  folderHint?: string
  maxContextTokens?: number
  reasoningBudgetTokens?: number
  enableWikilinkEnrich?: boolean
}

export interface CotWikiIngestDeps {
  store: WikiStore
  callModel(request: CotWikiModelRequest): Promise<string>
  checkpoints?: CotCheckpointStore
  backupPage?: (slug: string, existingContent: string) => Promise<void> | void
  now?: () => Date
  signal?: AbortSignal
}

export interface CotWikiIngestResult {
  status: 'done' | 'partial' | 'failed'
  analysis: string
  writtenSlugs: string[]
  reviews: CotWikiReviewItem[]
  repairedSlugs: string[]
  issues: WikiIssue[]
  tokensEst: number
}

export interface ParsedFileBlock {
  path: string
  content: string
  truncated: boolean
}

/** 计算推理/正文分离后的 maxTokens 预算。 */
export function computeSeparatedTokenBudget(input: {
  maxContextTokens?: number | undefined
  stage: 'analysis' | 'generation' | 'repair'
  reasoningBudgetTokens?: number | undefined
}): { contentTokens: number; reasoningTokens: number; totalMaxTokens: number } {
  const ctx = input.maxContextTokens ?? 128_000
  const reasoningTokens = Math.max(0, Math.min(input.reasoningBudgetTokens ?? 0, 16_384))
  let contentTokens = 4_096
  if (input.stage === 'generation') {
    contentTokens = ctx >= 512_000 ? 24_576 : ctx >= 256_000 ? 16_384 : ctx >= 128_000 ? 12_288 : 8_192
  } else if (input.stage === 'analysis') {
    contentTokens = ctx >= 128_000 ? 6_144 : 4_096
  } else {
    contentTokens = 4_096
  }
  return { contentTokens, reasoningTokens, totalMaxTokens: contentTokens + reasoningTokens }
}

/** 按 Markdown 标题路径将超长文档切成语义块（附 overlap 尾巴防跨块丢上下文）。 */
export function splitSourceIntoSemanticChunks(
  content: string,
  targetChars = 24_000,
  overlapChars = 400,
): Array<{ index: number; headingPath: string; text: string }> {
  const normalized = String(content ?? '').replace(/\r\n/g, '\n')
  if (normalized.length <= targetChars) {
    return [{ index: 0, headingPath: '全文', text: normalized }]
  }

  const lines = normalized.split('\n')
  const headingStack: Array<{ level: number; title: string }> = []
  const chunks: Array<{ index: number; headingPath: string; text: string }> = []
  let buffer: string[] = []
  let bufferLen = 0
  let currentPath = '文档开头'

  const flush = (): void => {
    const joined = buffer.join('\n').trim()
    if (!joined) return
    chunks.push({ index: chunks.length, headingPath: currentPath, text: joined })
    const tail = overlapChars > 0 ? joined.slice(-overlapChars) : ''
    buffer = tail ? [tail] : []
    bufferLen = tail.length
  }

  for (const line of lines) {
    const h = /^(#{1,4})\s+(.+)$/.exec(line)
    if (h) {
      const level = h[1]!.length
      const title = h[2]!.trim()
      while (headingStack.length > 0 && headingStack[headingStack.length - 1]!.level >= level) {
        headingStack.pop()
      }
      headingStack.push({ level, title })
      if (bufferLen >= targetChars * 0.6) flush()
      currentPath = headingStack.map((item) => item.title).join(' > ')
    }
    buffer.push(line)
    bufferLen += line.length + 1
    if (bufferLen >= targetChars) flush()
  }
  if (buffer.join('\n').trim().length > overlapChars || chunks.length === 0) {
    flush()
  }
  return chunks
}

/** 解析 `=== FILE: path === ... === END FILE ===` 块，并检测末尾截断块。 */
export function parseGeneratedFileBlocks(raw: string): {
  files: ParsedFileBlock[]
  reviews: CotWikiReviewItem[]
} {
  const text = String(raw ?? '').replace(/\r\n/g, '\n')
  const files: ParsedFileBlock[] = []
  const fileRe = /===\s*FILE:\s*([^\n=]+?)\s*===\n([\s\S]*?)(?====\s*END FILE\s*===|===\s*FILE:|===\s*REVIEW:|$)/g

  for (const match of text.matchAll(fileRe)) {
    const path = String(match[1] ?? '').trim().replace(/\\/g, '/')
    const body = String(match[2] ?? '').trim()
    if (!path || !body) continue
    const endPos = (match.index ?? 0) + match[0].length
    const tailSlice = text.slice(endPos, endPos + 32)
    const properlyClosed = /^===\s*END FILE\s*===/.test(tailSlice)
    files.push({ path, content: body, truncated: !properlyClosed })
  }

  const reviews: CotWikiReviewItem[] = []
  const reviewRe = /===\s*REVIEW:\s*(contradiction|duplicate|missing-page|suggestion)\s*===\n([\s\S]*?)(?====\s*END REVIEW\s*===|===\s*REVIEW:|$)/gi
  for (const match of text.matchAll(reviewRe)) {
    const kind = String(match[1] ?? 'suggestion').toLowerCase() as CotWikiReviewItem['kind']
    const block = String(match[2] ?? '').trim()
    const title = /^TITLE:\s*(.+)$/im.exec(block)?.[1]?.trim() ?? '待审核项'
    const detail = /^DETAIL:\s*(.+)$/im.exec(block)?.[1]?.trim() ?? block.slice(0, 240)
    const searchRaw = /^SEARCH:\s*(.+)$/im.exec(block)?.[1]?.trim() ?? ''
    const searchQueries = searchRaw ? searchRaw.split('|').map((s) => s.trim()).filter(Boolean) : []
    reviews.push({ kind, title, detail, options: ['Create Page', 'Skip'], searchQueries })
  }

  return { files, reviews }
}

/** 确定性兜底 Source Summary（当 LLM 漏生成单源摘要页时保证 1:1 存在）。 */
export function buildFallbackSourceSummary(input: {
  title: string
  sourceFileName: string
  analysis: string
  chunkIds: readonly string[]
  date: string
}): string {
  const cite = input.chunkIds[0] ? `[c:${input.chunkIds[0]}]` : ''
  const excerpt = input.analysis.trim().slice(0, 1200) || '已完成初步入库，等待后续人工或模型补充。'
  return [
    '---',
    'type: source',
    `title: ${JSON.stringify(input.title)}`,
    `summary: ${JSON.stringify(`来源《${input.title}》的自动兜底摘要`)}`,
    `created: ${input.date}`,
    `updated: ${input.date}`,
    `sources: [${JSON.stringify(input.sourceFileName)}]`,
    'links: []',
    '---',
    '',
    '## 当前状态',
    `已完成来源《${input.title}》的基础入库（兜底摘要）。${cite}`,
    '',
    '## 核心分析摘录',
    `${excerpt} ${cite}`,
    '',
    '## 已定决策',
    `无 ${cite}`,
    '',
    '## 未决问题',
    `建议复核本页并补充关键实体双链。${cite}`,
  ].join('\n')
}

function buildStep1AnalysisPrompt(input: CotWikiIngestInput, contentSlice: string, isChunk: boolean): CotWikiModelRequest {
  const budget = computeSeparatedTokenBudget({
    maxContextTokens: input.maxContextTokens,
    stage: 'analysis',
    reasoningBudgetTokens: input.reasoningBudgetTokens,
  })
  const system = [
    isChunk
      ? '你是知识库研究分析师，正在分析超长文档的一个分块。请只提炼本块的证据、候选实体/概念与硬数据，不要直接决定建页。'
      : '你是知识库研究分析师。请先分析文档，再输出结构化分析报告（不要输出思考过程）。',
    '必须包含以下 6 个板块：',
    '## Key Entities（命名实体及是否已在索引中存在）',
    '## Key Concepts（核心概念/方法/技术）',
    '## Main Arguments & Findings（核心论点、证据；严禁把 A 主体的结论/限制混到 B 主体；原样保留 SQL DDL/API 签名/配置/表格）',
    '## Connections to Existing Wiki（与现有 Wiki 的关联）',
    '## Contradictions & Tensions（与现有知识的冲突或内部张力）',
    '## Recommendations（明确标出哪些实体/概念属于 Page-worthy 值得单独建页）',
    input.purpose ? `\n## 知识库目标 (purpose)\n${input.purpose}` : '',
    input.schemaMarkdown ? `\n## Schema 路由约定\n${input.schemaMarkdown}` : '',
    input.hierarchyOverview ? `\n## 现有知识库 L0/L1 概览\n${input.hierarchyOverview.slice(0, 8000)}` : '',
  ].filter(Boolean).join('\n')

  const user = [
    `文档标题：${input.documentTitle}`,
    `源文件名：${input.sourceFileName}`,
    input.folderHint ? `目录分类提示：${input.folderHint}` : '',
    `可用引用标记（节选）：${input.knownChunkIds.slice(0, 40).map((id) => `[c:${id}]`).join(' ')}`,
    '',
    contentSlice,
  ].filter(Boolean).join('\n')

  return { system, user, maxTokens: budget.totalMaxTokens, reasoningBudgetTokens: budget.reasoningTokens }
}

function buildStep2GenerationPrompt(input: CotWikiIngestInput, analysis: string, today: string): CotWikiModelRequest {
  const budget = computeSeparatedTokenBudget({
    maxContextTokens: input.maxContextTokens,
    stage: 'generation',
    reasoningBudgetTokens: input.reasoningBudgetTokens,
  })
  const sourceSlug = wikiSlug(input.documentTitle)
  const system = [
    '你是知识库 Wiki 编译器。基于提供的结构化分析，生成多个高质量 Wiki 页面（不要输出解释）。',
    '严格使用如下分块协议输出每个页面：',
    '=== FILE: wiki/<type_dir>/<slug>.md ===',
    '---',
    `type: ${STANDARD_WIKI_TYPES.join(' | ')}`,
    'title: 页面标题',
    'summary: 一句话摘要',
    `created: ${today}`,
    `updated: ${today}`,
    `sources: ["${input.sourceFileName}"]`,
    'related: [相关slug1, 相关slug2]',
    'links: [相关slug1, 相关slug2]',
    '---',
    '## 当前状态',
    '... [c:chunk-id]',
    '## 已定决策',
    '... [c:chunk-id]',
    '## 未决问题',
    '... [c:chunk-id]',
    '=== END FILE ===',
    '',
    '硬性规则：',
    `1. 必须生成且仅生成 1 篇单源摘要页：=== FILE: wiki/sources/${sourceSlug}.md ===，原样保留 SQL DDL/API/表格；`,
    '2. 仅为分析中判定为 Page-worthy 的核心实体/概念生成 wiki/entities/ 或 wiki/concepts/（或 schema 自定义目录）页面；',
    '3. 每个 ## 小节末尾必须附带真实存在的 [c:chunk-id] 引用，绝不编造 chunk id；',
    '4. 严守主体边界，不得把 A 对象的局限/指标迁移给 B 对象；正文中使用 [[slug]] 交叉引用；',
    '5. 禁止生成 wiki/index.md 或 wiki/overview.md（由应用层确定性维护）；',
    '6. 如发现矛盾/重复/缺页，可在末尾附加 === REVIEW: contradiction|duplicate|missing-page|suggestion === 块（含 TITLE/DETAIL/SEARCH）。',
    input.schemaMarkdown ? `\n## Schema 路由约定\n${input.schemaMarkdown}` : '',
  ].filter(Boolean).join('\n')

  const user = [
    `可用 chunk id：${input.knownChunkIds.slice(0, 60).map((id) => `[c:${id}]`).join(' ')}`,
    '',
    '## Step 1 结构化分析（Final Global Digest）',
    analysis,
  ].join('\n')

  return { system, user, maxTokens: budget.totalMaxTokens, reasoningBudgetTokens: budget.reasoningTokens }
}

/**
 * 执行完整的两阶段 CoT Wiki 抽取、合并、双链补全与五道质量门校验。
 */
export async function runTwoStepCotWikiIngest(
  deps: CotWikiIngestDeps,
  input: CotWikiIngestInput,
): Promise<CotWikiIngestResult> {
  const now = deps.now ?? (() => new Date())
  const today = now().toISOString().slice(0, 10)
  const routing = parseWikiSchemaRouting(input.schemaMarkdown ?? '')
  const knownChunks = new Set(input.knownChunkIds)
  let tokensEst = 0

  const invoke = async (req: CotWikiModelRequest): Promise<string> => {
    tokensEst += Math.ceil((req.system.length + req.user.length) / 4)
    const out = await deps.callModel({ ...req, ...(deps.signal ? { signal: deps.signal } : {}) })
    tokensEst += Math.ceil(out.length / 4)
    return out
  }

  // ── Step 1：长文档语义分块 + 断点续传 Checkpoint → Final Global Digest ──
  const chunks = splitSourceIntoSemanticChunks(input.content)
  const fingerprint = createHash('sha256').update(`${input.documentId}:${input.content}`).digest('hex').slice(0, 16)
  const ckptKey = `cot:${input.kbId}:${input.documentId}`
  let analysis = ''

  try {
    if (chunks.length === 1) {
      analysis = await invoke(buildStep1AnalysisPrompt(input, chunks[0]!.text, false))
    } else {
      const saved = await deps.checkpoints?.load(ckptKey)
      const chunkAnalyses: string[] = saved && saved.fingerprint === fingerprint ? [...saved.chunkAnalyses] : []
      for (let i = chunkAnalyses.length; i < chunks.length; i += 1) {
        deps.signal?.throwIfAborted()
        const c = chunks[i]!
        const res = await invoke(buildStep1AnalysisPrompt(input, `[章节路径: ${c.headingPath}]\n\n${c.text}`, true))
        chunkAnalyses.push(`### Chunk ${i + 1} (${c.headingPath})\n${res}`)
        await deps.checkpoints?.save(ckptKey, { fingerprint, completedChunks: i + 1, chunkAnalyses })
      }
      // 归约成 Final Global Digest（只有它有权做 Page-worthy 裁决）
      const digestPrompt = buildStep1AnalysisPrompt(
        input,
        `以下是超长文档的 ${chunks.length} 个分块分析。请综合去重为最终全局摘要（Final Global Digest），并明确标出哪些实体/概念真正达到 Page-worthy 建页标准：\n\n${chunkAnalyses.join('\n\n')}`,
        false,
      )
      analysis = await invoke(digestPrompt)
      await deps.checkpoints?.clear(ckptKey)
    }
  } catch (error) {
    return {
      status: 'failed',
      analysis,
      writtenSlugs: [],
      reviews: [],
      repairedSlugs: [],
      issues: [{ code: 'structure_invalid', detail: `Step 1 分析失败：${error instanceof Error ? error.message : String(error)}` }],
      tokensEst,
    }
  }

  // ── Step 2：批量生成 + 截断块定向续写修复 ──
  let generationRaw = ''
  try {
    generationRaw = await invoke(buildStep2GenerationPrompt(input, analysis, today))
  } catch (error) {
    return {
      status: 'failed',
      analysis,
      writtenSlugs: [],
      reviews: [],
      repairedSlugs: [],
      issues: [{ code: 'structure_invalid', detail: `Step 2 生成失败：${error instanceof Error ? error.message : String(error)}` }],
      tokensEst,
    }
  }

  const parsed = parseGeneratedFileBlocks(generationRaw)
  const repairedSlugs: string[] = []

  for (const file of parsed.files) {
    if (!file.truncated) continue
    const repairBudget = computeSeparatedTokenBudget({ maxContextTokens: input.maxContextTokens, stage: 'repair' })
    try {
      const repaired = await invoke({
        system: '下面的 Wiki 页面在生成时被截断了。请输出完整、未截断的整页 Markdown（保留原有 frontmatter 与 [c:chunk-id] 引用，不要输出代码围栏或解释）。',
        user: `目标路径：${file.path}\n\n截断内容：\n${file.content}`,
        maxTokens: repairBudget.totalMaxTokens,
      })
      if (repaired.trim().length > file.content.length) {
        file.content = repaired.trim()
        file.truncated = false
        repairedSlugs.push(file.path)
      }
    } catch {
      // 续写失败保留原截断内容，由五道质量门判定是否标 needs_review
    }
  }

  // 兜底检查：确保单源摘要页 1:1 存在
  const sourceSlug = wikiSlug(input.documentTitle)
  const hasSourceSummary = parsed.files.some((f) => f.path.includes('/sources/') || f.path.endsWith(`/${sourceSlug}.md`))
  if (!hasSourceSummary) {
    parsed.files.unshift({
      path: `wiki/sources/${sourceSlug}.md`,
      content: buildFallbackSourceSummary({
        title: input.documentTitle,
        sourceFileName: input.sourceFileName,
        analysis,
        chunkIds: input.knownChunkIds,
        date: today,
      }),
      truncated: false,
    })
  }

  // ── Step 3：Schema 路由纠偏 + 三层防线合并 + 无损双链 + 五道质量门落库 ──
  const llmMerger: WikiPageMergerFn = async ({ existingContent, incomingContent, sourceLabel, signal }) => {
    const mergeBudget = computeSeparatedTokenBudget({ maxContextTokens: input.maxContextTokens, stage: 'repair' })
    return invoke({
      system: '将已有 Wiki 页面与新来源增量内容无缝合并为一篇完整页面。严禁删减已有正确结论与 [c:chunk-id] 引用，保留 frontmatter 格式。',
      user: `新来源：${sourceLabel}\n\n## 已有页面\n${existingContent}\n\n## 新增内容\n${incomingContent}`,
      maxTokens: mergeBudget.totalMaxTokens,
      ...(signal ? { signal } : {}),
    })
  }

  const existingPages = deps.store.listPages(input.kbId, 500)
  const existingSlugs = new Set(existingPages.map((p) => p.slug))
  const writtenSlugs: string[] = []
  const allIssues: WikiIssue[] = []
  let hasPartialOrReview = false

  for (const file of parsed.files) {
    const rawSlug = wikiSlug(file.path.split('/').pop()?.replace(/\.md$/i, '') || input.documentTitle)
    const routed = resolveWikiPageRoute(rawSlug, file.content, routing)
    // 写前实体消歧与别名去重（非 source 页命中同义实体/别名时自动重定向合并到规范 slug，防止碎片页爆炸）
    const resolved = routed.type === 'source'
      ? { slug: rawSlug, mergedAlias: undefined as string | undefined }
      : resolveCanonicalWikiSlug(rawSlug, file.content, existingPages)
    const fileSlug = resolved.slug
    const existing = deps.store.getPage(fileSlug)

    const merged = await mergeWikiPageContent(file.content, existing?.contentMd, llmMerger, {
      sourceLabel: input.sourceFileName,
      slug: fileSlug,
      ...(deps.signal ? { signal: deps.signal } : {}),
      ...(deps.backupPage ? { backup: (old) => deps.backupPage!(fileSlug, old) } : {}),
      today: () => today,
    })

    let finalMd = merged.content
    if (resolved.mergedAlias) {
      finalMd = appendAliasToFrontmatter(finalMd, resolved.mergedAlias)
    }
    if (input.enableWikilinkEnrich && existingSlugs.size > 0) {
      try {
        const enrichPrompt = buildWikilinkEnrichPrompt({
          pageContent: finalMd,
          availableSlugs: existingPages.map((p) => ({ slug: p.slug, title: p.title })),
        })
        const enrichRaw = await invoke(enrichPrompt)
        const suggestions = parseWikilinkSuggestions(enrichRaw)
        finalMd = applyWikilinkSuggestions(finalMd, suggestions, existingSlugs, fileSlug).content
      } catch {
        // 双链补全失败不影响主写入
      }
    }

    // 经过 dsh-knowledge 五道质量门
    const draftParsed = parseWikiDraft(finalMd)
    if (!draftParsed.draft) {
      hasPartialOrReview = true
      allIssues.push(...draftParsed.issues)
      continue
    }
    const draft = { ...draftParsed.draft, slug: fileSlug }
    const gate = validateWikiDraft(draft, {
      knownChunkIds: knownChunks,
      existingSlugs,
      documentSections: [],
      allowUpdate: Boolean(existing),
      requireHumanSections: false,
    })
    const combinedIssues = [...draftParsed.issues, ...gate.issues]
    const status: WikiStatus = gate.status
    if (status !== 'done') hasPartialOrReview = true
    allIssues.push(...combinedIssues)

    // 确保 frontmatter 保留准确的 type 与多级目录 category（用于前端按类型与多级目录树归类）
    if (/^---\n[\s\S]*?\n---/.test(finalMd)) {
      if (!/^type:\s*\S+/m.test(finalMd)) {
        finalMd = finalMd.replace(/^---\n/, `---\ntype: ${routed.type}\n`)
      }
      if (input.folderHint && !/^category:\s*\S+/m.test(finalMd)) {
        finalMd = finalMd.replace(/^---\n/, `---\ncategory: ${input.folderHint}\n`)
      }
    }

    deps.store.upsertPage({
      draft,
      kbId: input.kbId,
      status,
      issues: combinedIssues,
      pipelineVersion: 2,
      promptHash: `cot-v2:${routed.type}`,
      changeKind: existing ? 'merge' : 'ingest',
      rawContentMd: finalMd,
    })
    existingSlugs.add(fileSlug)
    writtenSlugs.push(fileSlug)
  }

  // 自动维护本知识库的「概览」页（零额外 LLM Token，确定性汇总来源/实体/概念/综合/查询脉络）
  if (writtenSlugs.length > 0) {
    refreshKnowledgeBaseOverviewPage(deps.store, input.kbId, today)
  }

  return {
    status: writtenSlugs.length === 0 ? 'failed' : hasPartialOrReview ? 'partial' : 'done',
    analysis,
    writtenSlugs,
    reviews: parsed.reviews,
    repairedSlugs,
    issues: allIssues,
    tokensEst,
  }
}

/** 确定性刷新知识库级「概览 (overview)」页，让每个库都有清晰的顶层导航页。 */
function refreshKnowledgeBaseOverviewPage(store: WikiStore, kbId: string, today: string): void {
  const overviewSlug = kbId === 'default' ? 'project-overview' : `overview-${wikiSlug(kbId)}`
  const all = store.listPages(kbId, 500).filter((p) => p.slug !== overviewSlug)
  if (all.length === 0) return

  const buckets: Record<string, Array<{ slug: string; title: string; summary: string }>> = {
    entity: [],
    concept: [],
    source: [],
    synthesis: [],
    query: [],
  }
  const sourceNames = new Set<string>()
  for (const page of all) {
    const typeMatch = /^type:\s*([a-z0-9_-]+)/im.exec(page.contentMd)
    const hashType = /^cot-v\d+:([a-z0-9_-]+)$/i.exec(page.promptHash ?? '')?.[1]?.toLowerCase()
    const rawType = (typeMatch?.[1] ?? hashType ?? (page.slug.startsWith('answer-') ? 'query' : 'concept')).toLowerCase()
    const key = rawType === 'comparison' ? 'synthesis' : (rawType in buckets ? rawType : 'concept')
    buckets[key]!.push({ slug: page.slug, title: page.title || page.slug, summary: page.summary })
    if (key === 'source') sourceNames.add(page.title || page.slug)
  }

  const related = all.slice(0, 12).map((p) => p.slug)
  const sections: string[] = [
    '---',
    'title: 知识库概览 (Overview)',
    `summary: 自动汇总本知识库 ${all.length} 篇 Wiki（实体 ${buckets.entity!.length} · 概念 ${buckets.concept!.length} · 来源 ${buckets.source!.length} · 综合 ${buckets.synthesis!.length} · 查询 ${buckets.query!.length}）`,
    'type: overview',
    `created: ${today}`,
    `updated: ${today}`,
    `sources: [${[...sourceNames].slice(0, 10).join(', ')}]`,
    `related: [${related.join(', ')}]`,
    'tags: [overview, index]',
    '---',
    '',
    '# 知识库概览 (Overview)',
    '',
    `本概览页由系统在编译后自动维护，共收录 **${all.length}** 篇结构化 Wiki 页面。`,
  ]
  const labels: Array<[string, string]> = [
    ['entity', '核心实体'],
    ['concept', '关键概念'],
    ['source', '原始来源摘要'],
    ['synthesis', '综合与对比'],
    ['query', '查询与归档结论'],
  ]
  for (const [key, title] of labels) {
    const list = buckets[key]!
    if (list.length === 0) continue
    sections.push('', `## ${title} (${list.length})`, '')
    for (const item of list.slice(0, 30)) {
      sections.push(`- [[${item.slug}|${item.title}]]${item.summary ? ` — ${item.summary.slice(0, 80)}` : ''}`)
    }
  }
  const rawContentMd = `${sections.join('\n')}\n`
  store.upsertPage({
    draft: {
      slug: overviewSlug,
      title: '知识库概览 (Overview)',
      summary: `自动汇总本知识库 ${all.length} 篇 Wiki（实体 ${buckets.entity!.length} · 概念 ${buckets.concept!.length} · 来源 ${buckets.source!.length} · 查询 ${buckets.query!.length}）`,
      sections: [{ heading: '概览', body: `共收录 ${all.length} 篇 Wiki。`, citations: [] }],
      links: related,
    },
    kbId,
    status: 'done',
    issues: [],
    pipelineVersion: 2,
    promptHash: 'cot-v2:overview',
    changeKind: 'merge',
    rawContentMd,
  })
}

function normalizeEntityKey(text: string): string {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/[\s\-_.:/]+/g, '')
    .trim()
}

/**
 * 写前实体消歧与规范化（防止多文档同义概念分裂成重复 Wiki 页）：
 *  1. 精确 slug 命中；
 *  2. 标题/别名规范化完全一致（忽略大小写、空格、连字符、括号备注）；
 *  3. 标题词项 Jaccard 相似度 ≥ 0.75 自动归并，并将新标题追加进 aliases[]。
 */
export function resolveCanonicalWikiSlug(
  incomingSlug: string,
  incomingMarkdown: string,
  existingPages: readonly WikiPageRecord[],
): { slug: string; mergedAlias?: string } {
  if (existingPages.some((p) => p.slug === incomingSlug)) return { slug: incomingSlug }

  const fm = extractWikiFrontmatter(incomingMarkdown)
  const incomingTitle = fm.title || incomingSlug
  const normIncoming = normalizeEntityKey(incomingTitle)
  const incomingTokens = new Set(wikiTokens(incomingTitle))

  for (const page of existingPages) {
    const pageFm = extractWikiFrontmatter(page.contentMd)
    if (pageFm.type === 'source' || pageFm.type === 'overview') continue
    const names = [page.title, page.slug, ...pageFm.aliases]
    if (normIncoming && names.some((n) => normalizeEntityKey(n) === normIncoming)) {
      return {
        slug: page.slug,
        ...(incomingTitle && normalizeEntityKey(incomingTitle) !== normalizeEntityKey(page.title) ? { mergedAlias: incomingTitle } : {}),
      }
    }
  }

  if (incomingTokens.size >= 2) {
    let bestSlug: string | undefined
    let bestScore = 0
    for (const page of existingPages) {
      const pageFm = extractWikiFrontmatter(page.contentMd)
      if (pageFm.type === 'source' || pageFm.type === 'overview') continue
      const pageTokens = new Set(wikiTokens(page.title || page.slug))
      if (pageTokens.size < 2) continue
      let inter = 0
      for (const tok of incomingTokens) if (pageTokens.has(tok)) inter += 1
      const union = incomingTokens.size + pageTokens.size - inter
      const sim = union > 0 ? inter / union : 0
      if (sim >= 0.75 && sim > bestScore) {
        bestScore = sim
        bestSlug = page.slug
      }
    }
    if (bestSlug) {
      return { slug: bestSlug, mergedAlias: incomingTitle }
    }
  }

  return { slug: incomingSlug }
}

function appendAliasToFrontmatter(markdown: string, alias: string): string {
  const clean = alias.trim()
  if (!clean || !/^---\n[\s\S]*?\n---/.test(markdown)) return markdown
  const fm = extractWikiFrontmatter(markdown)
  if (fm.aliases.some((a) => normalizeEntityKey(a) === normalizeEntityKey(clean))) return markdown
  const next = [...fm.aliases, clean].slice(0, 16)
  const rendered = `[${next.map((v) => (/[,:[\]{}#]/.test(v) ? JSON.stringify(v) : v)).join(', ')}]`
  if (/^aliases:\s*/m.test(markdown)) {
    return markdown.replace(/^aliases:\s*(?:\[[^\]]*\]|\n(?:\s+-\s+.+\n?)*)/m, `aliases: ${rendered}`)
  }
  return markdown.replace(/^---\n/, `---\naliases: ${rendered}\n`)
}
