/**
 * 自动 Wiki 的编译与校验（纯逻辑）。
 *
 * 目标：**每次入库都生成一版正确的 Wiki**，宁可标 partial 也不写半成品。
 * 做法：
 *   1. Map：每个文档章节 → 一个 wiki 页草稿（必须带 citations）
 *   2. Reduce：跨页去重/合并/建双链
 *   3. Gate：五道校验（结构 / 引用 / 覆盖 / 去重 / 幂等）
 *
 * 本文件不做 IO、不调模型，便于单测与回放。
 */

export interface WikiSection {
  heading: string
  body: string
  /** 该段引用的 chunk id（必须真实存在） */
  citations: string[]
}

export interface WikiDraft {
  title: string
  slug: string
  summary: string
  sections: WikiSection[]
  /** 指向其它 wiki 页的 slug */
  links: string[]
}

export type WikiStatus = 'done' | 'partial' | 'needs_review'

export interface WikiIssue {
  code:
    | 'structure_invalid'
    | 'missing_citation'
    | 'unknown_citation'
    | 'uncovered_section'
    | 'duplicate_page'
    | 'missing_human_sections'
    | 'slug_conflict'
    | 'empty_page'
  detail: string
  section?: string
}

export interface WikiGateResult {
  status: WikiStatus
  issues: WikiIssue[]
  /** 覆盖检查里缺失的文档章节 */
  uncoveredSections: string[]
}

/** 标题 → slug（与 DSH 技能命名同风格：小写、连字符） */
export function wikiSlug(title: string): string {
  const base = String(title ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^\p{Letter}\p{Number}-]+/gu, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
  return base || 'untitled'
}

/**
 * 解析模型产出的 Wiki 草稿。
 * 期望格式（容错）：
 *   ---
 *   title: xxx
 *   summary: xxx
 *   links: [a, b]
 *   ---
 *   ## 小节标题
 *   正文…
 *   [c:chunk-1] [c:chunk-2]
 */
export function parseWikiDraft(raw: string): { draft?: WikiDraft; issues: WikiIssue[] } {
  const text = String(raw ?? '').replace(/\r\n/g, '\n').trim()
  const issues: WikiIssue[] = []
  if (!text) return { issues: [{ code: 'empty_page', detail: '模型返回空内容' }] }

  let frontmatter: Record<string, string> = {}
  let body = text
  const fm = /^---\n([\s\S]*?)\n---\n?/.exec(text)
  if (fm) {
    body = text.slice(fm[0].length)
    for (const line of (fm[1] ?? '').split('\n')) {
      const m = /^([A-Za-z_]+)\s*:\s*(.*)$/.exec(line.trim())
      if (m) frontmatter[m[1] as string] = (m[2] ?? '').trim()
    }
  } else {
    issues.push({ code: 'structure_invalid', detail: '缺少 frontmatter（--- title/summary ---）' })
  }

  const title = (frontmatter.title ?? '').replace(/^["']|["']$/g, '').trim()
  if (!title) issues.push({ code: 'structure_invalid', detail: 'frontmatter 缺少 title' })

  const linksRaw = (frontmatter.links ?? '').trim()
  const links = linksRaw
    ? linksRaw
        .replace(/^\[|\]$/g, '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : []

  const sections: WikiSection[] = []
  const chunks = body.split(/\n(?=##\s+)/)
  for (const chunk of chunks) {
    const m = /^##\s+(.+)$/m.exec(chunk)
    if (!m) continue
    const heading = (m[1] ?? '').trim()
    const rest = chunk.slice(chunk.indexOf(m[0]) + m[0].length).trim()
    const citations = Array.from(rest.matchAll(/\[c:([^\]\s]+)\]/g)).map((x) => x[1] as string)
    const cleaned = rest.replace(/\[c:[^\]\s]+\]/g, '').replace(/[ \t]+\n/g, '\n').trim()
    sections.push({ heading, body: cleaned, citations })
  }
  if (sections.length === 0) issues.push({ code: 'empty_page', detail: '没有解析到任何 ## 小节' })

  const draft: WikiDraft = {
    title: title || '未命名页面',
    slug: wikiSlug(title || 'untitled'),
    summary: (frontmatter.summary ?? '').replace(/^["']|["']$/g, '').trim(),
    sections,
    links,
  }
  return { draft, issues }
}

export interface ValidateOptions {
  /** 要求 wiki 页面向人可读：含 当前状态 / 已定决策 / 未决问题 三节。 */
  requireHumanSections?: boolean
  /** 本次入库可见的 chunk id 集合 */
  knownChunkIds: ReadonlySet<string>
  /** 文档本身的一级章节（用于覆盖检查） */
  documentSections: readonly string[]
  /** 库里已有的 slug（含本批次已写入的） */
  existingSlugs: ReadonlySet<string>
  /** 是否允许"更新已有页"（同 slug 且视为同一主题） */
  allowUpdate?: boolean
}

/**
 * 五道校验的合成入口。
 * 规则（与计划文档一致）：
 *  · 任一结构问题 → needs_review（不写正式页）
 *  · 有 section 缺 citation / 引用了不存在的 chunk → 该页 needs_review
 *  · 文档章节未被任何 wiki 页覆盖 → 整体 partial（列出缺哪些章）
 *  · slug 冲突且不允许更新 → duplicate_page（跳过新建）
 */
export function validateWikiDraft(draft: WikiDraft, opts: ValidateOptions): WikiGateResult {
  const issues: WikiIssue[] = []

  if (!draft.title.trim()) issues.push({ code: 'structure_invalid', detail: '标题为空' })
  if (draft.sections.length === 0) issues.push({ code: 'empty_page', detail: '没有任何小节' })
  for (const section of draft.sections) {
    if (!section.body.trim()) issues.push({ code: 'structure_invalid', detail: '小节正文为空', section: section.heading })
    if (section.citations.length === 0) {
      issues.push({ code: 'missing_citation', detail: '小节没有引用来源', section: section.heading })
      continue
    }
    for (const id of section.citations) {
      if (!opts.knownChunkIds.has(id)) {
        issues.push({ code: 'unknown_citation', detail: `引用了不存在的 chunk：${id}`, section: section.heading })
      }
    }
  }

  const slugConflict = opts.existingSlugs.has(draft.slug)
  if (slugConflict && opts.allowUpdate !== true) {
    issues.push({ code: 'duplicate_page', detail: `已存在同 slug 页面：${draft.slug}` })
  }

  // 覆盖检查：文档章节 vs 本页小节（宽松匹配：互相包含即算覆盖）
  const covered = new Set<string>()
  for (const docSection of opts.documentSections) {
    const norm = normalizeHeading(docSection)
    const hit = draft.sections.some((s) => {
      const h = normalizeHeading(s.heading)
      return h === norm || h.includes(norm) || norm.includes(h)
    })
    if (hit) covered.add(docSection)
  }
  const uncoveredSections = opts.documentSections.filter((s) => !covered.has(s))

  const fatal = issues.some((i) => i.code === 'structure_invalid' || i.code === 'empty_page' || i.code === 'missing_citation' || i.code === 'unknown_citation')
  const duplicateOnly = issues.length > 0 && issues.every((i) => i.code === 'duplicate_page')

  const humanHeadings = ['当前状态', '已定决策', '未决问题']
  const missingHuman = opts.requireHumanSections === true
    ? humanHeadings.filter(h => !draft.sections.some(s => normalizeHeading(s.heading).includes(normalizeHeading(h))))
    : []
  if (missingHuman.length > 0) {
    issues.push({ code: 'missing_human_sections', detail: `缺少面向读者的必要小节：${missingHuman.join('、')}（需按失忆测试补充）` })
  }

  let status: WikiStatus = 'done'
  if (fatal) status = 'needs_review'
  else if (duplicateOnly) status = 'partial'
  else if (uncoveredSections.length > 0) status = 'partial'
  else if (missingHuman.length > 0) status = 'partial'

  return { status, issues, uncoveredSections }
}

function normalizeHeading(text: string): string {
  return String(text ?? '')
    .replace(/^[#\s]+/, '')
    .replace(/[（(].*?[）)]/g, '')
    .replace(/[\s、，,。.：:；;·\-—_/]+/g, '')
    .toLowerCase()
}

/** 合并两版页面：按小节标题去重，保留旧内容在前、新内容补在后 */
export function mergeWikiPages(previous: WikiDraft, incoming: WikiDraft): WikiDraft {
  const byHeading = new Map<string, WikiSection>()
  for (const s of previous.sections) byHeading.set(normalizeHeading(s.heading), s)
  for (const s of incoming.sections) {
    const key = normalizeHeading(s.heading)
    const old = byHeading.get(key)
    if (!old) { byHeading.set(key, s); continue }
    // 同一小节：引用取并集，正文取更长的那一版（避免越改越短）
    byHeading.set(key, {
      heading: old.heading,
      body: s.body.length > old.body.length ? s.body : old.body,
      citations: Array.from(new Set([...old.citations, ...s.citations])),
    })
  }
  return {
    title: previous.title || incoming.title,
    slug: previous.slug || incoming.slug,
    summary: incoming.summary || previous.summary,
    sections: Array.from(byHeading.values()),
    links: Array.from(new Set([...previous.links, ...incoming.links])),
  }
}

/** 渲染成 markdown（写盘/展示共用一份格式） */
export function renderWikiMarkdown(draft: WikiDraft): string {
  const head = [
    '---',
    `title: ${draft.title}`,
    `summary: ${draft.summary}`,
    `links: [${draft.links.join(', ')}]`,
    '---',
    '',
  ]
  const body = draft.sections.map((s) => {
    const refs = s.citations.map((id) => `[c:${id}]`).join(' ')
    return `## ${s.heading}\n\n${s.body}${refs ? `\n\n${refs}` : ''}\n`
  })
  return head.join('\n') + body.join('\n')
}

/** 幂等键：同一文档 + 同一流水线版本 + 同一提示词 → 直接跳过 */
export function wikiIngestKey(input: { documentHash: string; pipelineVersion: number; promptHash: string }): string {
  return `${input.documentHash}:${input.pipelineVersion}:${input.promptHash}`
}
