/**
 * 入库即 Wiki 的编排器：把「解析好的文档章节」变成「一版正确的 Wiki」。
 *
 * 依赖注入，方便单测（不真调模型）：
 *   · callModel：由调用方接 `ctx.llm.stream`（走 models/route 的降级序列）
 *   · store：WikiStore
 *
 * 语义（与计划文档一致）：
 *   · 未启用 → skipped，入库不受影响
 *   · 同一文档已 done/partial → skipped（幂等）
 *   · 单章节失败不影响其它章节；全部失败 → failed
 *   · 有 needs_review 页 → 整体 partial，绝不报 done
 */
import type { WikiIssue, WikiStatus } from './compile.js'
import { mergeWikiPages, parseWikiDraft, validateWikiDraft, wikiSlug, type WikiDraft } from './compile.js'
import type { WikiStore } from './store.js'

export interface WikiChunk {
  id: string
  text: string
}

export interface WikiDocSection {
  heading: string
  chunks: WikiChunk[]
}

export interface WikiIngestInput {
  kbId: string
  documentId: string
  /** 文档内容哈希：用于幂等 */
  documentHash: string
  documentTitle: string
  sections: WikiDocSection[]
  /** 功能开关：未启用时只记 skipped */
  enabled?: boolean
}

export interface WikiModelRequest {
  system: string
  user: string
  maxTokens: number
  signal?: AbortSignal
}

export interface WikiIngestDeps {
  store: WikiStore
  callModel(request: WikiModelRequest): Promise<string>
  now?: () => Date
  runId?: () => string
  pipelineVersion?: number
  promptHash?: string
  /** 单文档 token 预算（估算），超限只处理前面几个章节并标 partial */
  budgetTokens?: number
  /** 最多生成多少页 */
  maxPages?: number
}

export interface WikiIngestResult {
  status: 'done' | 'partial' | 'failed' | 'skipped'
  pages: number
  tokensEst: number
  reason: string
  issues: WikiIssue[]
}

const DEFAULT_BUDGET = 8000
const DEFAULT_MAX_PAGES = 8
const SECTION_CHAR_BUDGET = 2400

let wikiSchemaProvider: () => string = () => ''
/** 设置 Wiki Schema 读取器（设置页可编辑），每次编译实时读取。 */
export function setWikiSchemaProvider(getter: () => string): void { wikiSchemaProvider = getter }

export function buildWikiSectionPrompt(input: {
  documentTitle: string
  section: WikiDocSection
  existingPage?: WikiDraft
}): WikiModelRequest {
  const chunkText = input.section.chunks
    .map((chunk) => `- [c:${chunk.id}] ${chunk.text.slice(0, 800)}`)
    .join('\n')
    .slice(0, SECTION_CHAR_BUDGET)

  const system = [
    '你是知识库的 Wiki 编译器。把一节文档编译成一个结构化的 Wiki 页草案。',
    '硬性要求：',
    '1. 只输出 Markdown，开头必须是一段 frontmatter：--- title: … summary: … links: […] ---',
    '2. 正文用 ## 小节组织，每个小节末尾必须写出它依据的来源标记，形如 [c:chunk-id]。',
    '3. 只能使用下面给出的 chunk id；没有依据就少写，不要编造。',
    '4. 不要复述原文，要写成"可被后人直接照着做"的过程/结论。',
    '5. 不要输出解释、不要代码围栏。',
    '6. 这是写给人看的页面，不是 agent 记忆：必须包含「## 当前状态」（一段话说明现在进行到哪、读者接下来要做什么）、「## 已定决策」（谁、何时定的、放弃了什么）、「## 未决问题」（负责人 + 下一步）。没有内容的小节写「无」。',
    '7. 失忆测试：如果把这一页交给失忆的自己或一个新人，能否只凭它重建当前状态并继续推进？不能就补充必要事实，不要写流水账；只保留重要决策、待办与结论。',
    '8. 每个小节仍必须带 [c:chunk-id] 引用；「当前状态 / 未决问题」若来自归纳，引用支持该归纳的 chunk。',
    ...(wikiSchemaProvider().trim().length === 0 ? [] : ['', 'Wiki Schema（用户维护的约定，必须遵守）：', '', wikiSchemaProvider().trim()]),
  ].join('\n')

  const parts = [`## 文档：${input.documentTitle}`, `## 本节：${input.section.heading}`, '## 可用来源', chunkText]
  if (input.existingPage) {
    parts.push('## 该页已有内容（合并时保留旧结论，只在必要处补充）', input.existingPage.sections.map((s) => `### ${s.heading}\n${s.body}`).join('\n\n'))
  }
  return { system, user: parts.join('\n\n'), maxTokens: 1200 }
}

export async function runWikiIngest(deps: WikiIngestDeps, input: WikiIngestInput): Promise<WikiIngestResult> {
  const now = deps.now ?? (() => new Date())
  const runId = deps.runId ?? (() => `wiki-${Math.random().toString(36).slice(2, 10)}`)
  const pipelineVersion = deps.pipelineVersion ?? 1
  const promptHash = deps.promptHash ?? 'wiki-v1'
  const budget = deps.budgetTokens ?? DEFAULT_BUDGET
  const maxPages = deps.maxPages ?? DEFAULT_MAX_PAGES

  if (input.enabled === false) {
    return { status: 'skipped', pages: 0, tokensEst: 0, reason: '未启用自动 Wiki', issues: [] }
  }
  if (input.sections.length === 0) {
    return { status: 'skipped', pages: 0, tokensEst: 0, reason: '解析未产出任何章节', issues: [] }
  }

  const previousRun = deps.store.findRun(input.kbId, input.documentId)
  if (previousRun) {
    return {
      status: previousRun.status === 'done' ? 'done' : 'partial',
      pages: previousRun.pages,
      tokensEst: previousRun.tokensEst,
      reason: '同一文档已生成过（幂等跳过）',
      issues: [],
    }
  }

  const id = runId()
  deps.store.beginRun({ id, kbId: input.kbId, documentId: input.documentId })

  const documentSections = input.sections.map((s) => s.heading)
  const knownChunkIds = new Set(input.sections.flatMap((s) => s.chunks.map((c) => c.id)))
  const issues: WikiIssue[] = []
  const writtenSlugs = new Set<string>()
  let tokensEst = 0
  let failures = 0
  let partial = false

  // 先按预算筛选待编译章节，再以 3 并发并行调用模型，最后按原顺序校验与落库（3x 提速且保持预算/顺序语义不变）
  const planned: Array<{ section: WikiDocSection; request: WikiModelRequest; estimated: number }> = []
  let plannedTokens = 0
  for (const section of input.sections.slice(0, maxPages)) {
    const request = buildWikiSectionPrompt({ documentTitle: input.documentTitle, section })
    const estimated = Math.ceil((request.user.length + request.system.length) / 4) + request.maxTokens
    if (plannedTokens + estimated > budget) {
      partial = true
      issues.push({ code: 'uncovered_section', detail: `预算不足，跳过章节：${section.heading}`, section: section.heading })
      break
    }
    plannedTokens += estimated
    planned.push({ section, request, estimated })
  }

  const SECTION_CONCURRENCY = 3
  const callOutcomes = new Array<{ raw?: string; error?: unknown }>(planned.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(SECTION_CONCURRENCY, planned.length) }, async () => {
    while (cursor < planned.length) {
      const idx = cursor++
      const item = planned[idx]!
      try {
        callOutcomes[idx] = { raw: await deps.callModel(item.request) }
      } catch (error) {
        callOutcomes[idx] = { error }
      }
    }
  })
  await Promise.all(workers)

  for (let idx = 0; idx < planned.length; idx += 1) {
    const { section, estimated } = planned[idx]!
    const outcome = callOutcomes[idx]
    if (!outcome || outcome.error !== undefined) {
      failures += 1
      const err = outcome?.error
      issues.push({ code: 'structure_invalid', detail: `模型调用失败：${err instanceof Error ? err.message.slice(0, 120) : 'unknown'}`, section: section.heading })
      continue
    }
    tokensEst += estimated
    const raw = outcome.raw ?? ''

    const parsed = parseWikiDraft(raw)
    if (!parsed.draft) {
      failures += 1
      issues.push(...parsed.issues)
      continue
    }

    const existingSlugs = new Set(deps.store.listSlugs(input.kbId))
    const existing = deps.store.getPage(parsed.draft.slug)
    const previous = existing ? parseWikiDraft(existing.contentMd).draft : undefined
    const draft = previous ? mergeWikiPages(previous, parsed.draft) : parsed.draft

    const gate = validateWikiDraft(draft, {
      requireHumanSections: true,
      knownChunkIds,
      // 单页覆盖检查只针对本节，文档整体覆盖由最后统一判断
      documentSections: [section.heading],
      existingSlugs: previous ? new Set() : existingSlugs,
      allowUpdate: previous !== undefined,
    })
    if (gate.status !== 'done') partial = true
    issues.push(...gate.issues)

    deps.store.upsertPage({
      draft,
      kbId: input.kbId,
      status: gate.status as WikiStatus,
      issues: gate.issues,
      pipelineVersion,
      promptHash,
      changeKind: existing ? 'merge' : 'ingest',
    })
    writtenSlugs.add(draft.slug)
  }

  // 文档级覆盖：所有生成页的小节并集必须覆盖文档章节，否则整体 partial
  const allHeadings = new Set<string>()
  for (const page of deps.store.listPages(input.kbId, 200)) {
    const parsed = parseWikiDraft(page.contentMd).draft
    if (!parsed) continue
    for (const s of parsed.sections) allHeadings.add(normalize(s.heading))
  }
  const uncovered = documentSections.filter((h) => ![...allHeadings].some((x) => x.includes(normalize(h)) || normalize(h).includes(x)))
  if (uncovered.length > 0) {
    partial = true
    for (const heading of uncovered) issues.push({ code: 'uncovered_section', detail: `文档章节未被任何 Wiki 页覆盖：${heading}`, section: heading })
  }

  const pages = writtenSlugs.size
  let status: WikiIngestResult['status']
  let reason = ''
  if (pages === 0) {
    status = 'failed'
    reason = failures > 0 ? `全部章节生成失败（${failures}）` : '没有生成任何页面'
  } else if (partial || failures > 0) {
    status = 'partial'
    reason = failures > 0 ? `${failures} 个章节失败` : uncovered.length > 0 ? `缺少 ${uncovered.length} 个章节` : '部分页面需要复核'
  } else {
    status = 'done'
  }

  deps.store.finishRun({ id, status, reason, pages, tokensEst })
  void now
  return { status, pages, tokensEst, reason, issues }
}

function normalize(text: string): string {
  return String(text ?? '')
    .replace(/^[#\s]+/, '')
    .replace(/[（(].*?[）)]/g, '')
    .replace(/[\s、，,。.：:；;·\-—_/]+/g, '')
    .toLowerCase()
}

export { wikiSlug }
