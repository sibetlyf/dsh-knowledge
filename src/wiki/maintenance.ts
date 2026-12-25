/**
 * LLM Wiki 的维护层：索引（index.md）、日志（log.md）与健康检查（lint）。
 *
 * 参考 "LLM Wiki" 模式：
 *  · 原始资料只读，Wiki 由 LLM 维护；
 *  · index.md 是面向内容的目录（每页一行：链接 + 摘要 + 状态）；
 *  · log.md 只追加，记录 ingest / query / lint 事件；
 *  · lint 检查：孤立页、死链、缺引用、过时页、疑似矛盾。
 *
 * 本文件只做纯计算与文本渲染，IO 由调用方负责（便于测试）。
 */
import type { WikiPageRecord } from './store.js'
import { extractWikiFrontmatter } from './graph.js'
import { wikiTokens } from './search.js'

export type WikiLogKind = 'ingest' | 'query' | 'lint' | 'build'

export interface LintFinding {
  kind: 'orphan' | 'dead_link' | 'missing_citation' | 'stale' | 'contradiction'
  slug: string
  detail: string
}

export interface LintReport {
  generatedAt: string
  totalPages: number
  findings: LintFinding[]
  summary: string
}

const STALE_MS = 90 * 24 * 60 * 60 * 1000

/** 从页面正文里抽出 wiki 链接目标（`](slug)` 或 `[[slug]]`） */
export function pageLinks(markdown: string): string[] {
  const links = new Set<string>()
  for (const match of String(markdown ?? '').matchAll(/\]\(([^)\s#]+)\)/g)) links.add(String(match[1]))
  for (const match of String(markdown ?? '').matchAll(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)) links.add(String(match[1]).trim())
  return [...links].filter((link) => link.length > 0 && !/^https?:/i.test(link))
}

export function pageCitations(page: WikiPageRecord): number {
  try {
    const parsed: unknown = JSON.parse(page.citationsJson || '[]')
    return Array.isArray(parsed) ? parsed.length : 0
  } catch {
    return 0
  }
}

/** index.md：按知识库分组，每页一行；只列状态为 done/partial 的页 */
export function renderWikiIndex(pages: readonly WikiPageRecord[], now: Date = new Date()): string {
  const byBase = new Map<string, WikiPageRecord[]>()
  for (const page of pages) {
    const list = byBase.get(page.kbId) ?? []
    list.push(page)
    byBase.set(page.kbId, list)
  }
  const lines = ['# Wiki 索引', '', `> 由 LLM 维护，最近更新：${now.toISOString()}。共 ${pages.length} 页。`, '']
  for (const [kbId, list] of [...byBase.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`## ${kbId}`, '')
    for (const page of list.sort((a, b) => a.title.localeCompare(b.title))) {
      const summary = page.summary.replace(/\s+/g, ' ').trim().slice(0, 80)
      const citations = pageCitations(page)
      const flag = page.status === 'done' ? '' : ` ⚠️${page.status}`
      lines.push(`- [${page.title}](${page.slug}) — ${summary || '（无摘要）'} · ${citations} 条引用${flag}`)
    }
    lines.push('')
  }
  return lines.join('\n')
}

/** log.md 的单行格式：`## [2026-04-02T03:00:00.000Z] ingest | 主题` */
export function formatLogLine(kind: WikiLogKind, subject: string, at: Date = new Date(), detail = ''): string {
  const head = `## [${at.toISOString()}] ${kind} | ${subject.replace(/\s+/g, ' ').trim()}`
  return detail.trim().length === 0 ? head : `${head}\n${detail.trim()}`
}

export function appendLog(existing: string, line: string): string {
  const base = existing.trimEnd()
  return base.length === 0 ? `${line}\n` : `${base}\n\n${line}\n`
}

/** 健康检查：孤立页 / 死链 / 缺引用 / 过时页 / 疑似矛盾 */
export function lintWiki(pages: readonly WikiPageRecord[], now: Date = new Date()): LintReport {
  const slugs = new Set(pages.map((page) => page.slug))
  const inbound = new Map<string, number>()
  for (const page of pages) {
    for (const link of pageLinks(page.contentMd)) {
      inbound.set(link, (inbound.get(link) ?? 0) + 1)
    }
  }
  const findings: LintFinding[] = []
  for (const page of pages) {
    const outbound = pageLinks(page.contentMd)
    if (outbound.length === 0 && (inbound.get(page.slug) ?? 0) === 0) {
      findings.push({ kind: 'orphan', slug: page.slug, detail: '既没有出链也没有入链，读者到不了这里' })
    }
    for (const link of outbound) {
      if (!slugs.has(link)) findings.push({ kind: 'dead_link', slug: page.slug, detail: `链接指向不存在的页面：${link}` })
    }
    if (pageCitations(page) === 0) {
      findings.push({ kind: 'missing_citation', slug: page.slug, detail: '页面没有任何 chunk 引用，无法回溯原文' })
    }
    const updated = Date.parse(page.updatedAt)
    if (Number.isFinite(updated) && now.getTime() - updated > STALE_MS) {
      findings.push({ kind: 'stale', slug: page.slug, detail: `超过 90 天未更新（${page.updatedAt.slice(0, 10)}）` })
    }
  }

  // 疑似矛盾：不同页标题相近但摘要里的数字不同
  const byTitle = new Map<string, WikiPageRecord[]>()
  for (const page of pages) {
    const key = page.title.replace(/\s+/g, '').toLowerCase()
    const list = byTitle.get(key) ?? []
    list.push(page)
    byTitle.set(key, list)
  }
  for (const list of byTitle.values()) {
    if (list.length < 2) continue
    const numbers = new Set(list.map((page) => (page.summary.match(/\d+(?:\.\d+)?%?/g) ?? []).join(',')))
    if (numbers.size > 1) {
      findings.push({ kind: 'contradiction', slug: list[0]?.slug ?? '', detail: `同名页面数字口径不一致：${[...numbers].join(' / ')}` })
    }
  }

  const counts = findings.reduce<Record<string, number>>((acc, item) => {
    acc[item.kind] = (acc[item.kind] ?? 0) + 1
    return acc
  }, {})
  const summary = findings.length === 0
    ? `健康检查通过：${pages.length} 页无问题`
    : `发现 ${findings.length} 个问题（${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join('，')}）`

  return { generatedAt: now.toISOString(), totalPages: pages.length, findings, summary }
}

export function renderLintMarkdown(report: LintReport): string {
  const lines = ['# Wiki 健康检查', '', `- 时间：${report.generatedAt}`, `- 页数：${report.totalPages}`, `- 结论：${report.summary}`, '']
  if (report.findings.length === 0) {
    lines.push('没有发现问题。')
  } else {
    lines.push('| 类型 | 页面 | 说明 |', '| --- | --- | --- |')
    for (const finding of report.findings) {
      lines.push(`| ${finding.kind} | ${finding.slug} | ${finding.detail} |`)
    }
  }
  return lines.join('\n')
}

export interface CascadeDeletePlan {
  /** 仅由被删源独占的页面：可安全删除 */
  deleteSlugs: string[]
  /** 被多源共享的实体/概念页：仅移除该源条目，保留页面本身 */
  stripSourceUpdates: Array<{ slug: string; remainingSources: string[]; updatedContentMd: string }>
  /** 删除页面后需要清理死链的其余页面 */
  deadLinkCleanups: Array<{ slug: string; removedLinks: string[]; updatedContentMd: string }>
}

/**
 * 3 重匹配智能级联删除（移植自 llm_wiki `source-lifecycle.ts`）：
 *  1. 匹配 Frontmatter `sources[]`；
 *  2. 匹配单源摘要页 slug；
 *  3. 匹配 citationsJson 中的 documentId 前缀。
 * 若页面被多个源共享，仅剔除被删源，保护共享实体页不被误删，并同步清理其余页面中的死链。
 */
function expandSourceNeedles(values: readonly (string | undefined)[]): Set<string> {
  const out = new Set<string>()
  for (const raw of values) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim().toLowerCase()
    if (!trimmed) continue
    out.add(trimmed)
    const strippedExt = trimmed.replace(/\.(?:md|markdown|txt|pdf|docx?|pptx?|xlsx?|html?|csv|json|png|jpe?g|webp)$/iu, '').trim()
    if (strippedExt) out.add(strippedExt)
  }
  return out
}

export function planCascadeSourceDelete(
  pages: readonly WikiPageRecord[],
  target: { sourceFileName?: string; originalFilename?: string; documentId?: string; sourceSummarySlug?: string },
): CascadeDeletePlan {
  const needles = expandSourceNeedles([target.sourceFileName, target.originalFilename, target.documentId, target.sourceSummarySlug])
  const deleteSlugs: string[] = []
  const stripSourceUpdates: CascadeDeletePlan['stripSourceUpdates'] = []

  const matchesNeedle = (src: string): boolean => {
    const norm = src.trim().toLowerCase()
    if (!norm) return false
    if (needles.has(norm)) return true
    const noExt = norm.replace(/\.(?:md|markdown|txt|pdf|docx?|pptx?|xlsx?|html?|csv|json|png|jpe?g|webp)$/iu, '').trim()
    return noExt.length > 0 && needles.has(noExt)
  }

  for (const page of pages) {
    if (page.slug === 'index' || page.slug === 'log' || page.slug.startsWith('overview-')) continue
    const fm = extractWikiFrontmatter(page.contentMd)
    const isExactSummary = Boolean(
      target.sourceSummarySlug && page.slug.toLowerCase() === target.sourceSummarySlug.toLowerCase(),
    )
    const matchedFmSources = fm.sources.filter(matchesNeedle)
    const hasCitationMatch = Boolean(
      target.documentId && page.citationsJson.toLowerCase().includes(target.documentId.toLowerCase()),
    )

    if (!isExactSummary && matchedFmSources.length === 0 && !hasCitationMatch) continue

    const remainingSources = fm.sources.filter((s) => !matchesNeedle(s))
    if (isExactSummary || remainingSources.length === 0) {
      deleteSlugs.push(page.slug)
    } else {
      const rendered = `[${remainingSources.map((v) => (/[,:[\]{}#]/.test(v) ? JSON.stringify(v) : v)).join(', ')}]`
      const updated = page.contentMd.replace(/^sources:\s*(?:\[[^\]]*\]|\n(?:\s+-\s+.+\n?)*)/m, `sources: ${rendered}`)
      stripSourceUpdates.push({ slug: page.slug, remainingSources, updatedContentMd: updated })
    }
  }

  const deletedSet = new Set(deleteSlugs)
  const deadLinkCleanups: CascadeDeletePlan['deadLinkCleanups'] = []
  if (deletedSet.size > 0) {
    for (const page of pages) {
      if (deletedSet.has(page.slug)) continue
      const { content, removed } = stripDeadWikilinks(page.contentMd, deletedSet)
      if (removed.length > 0) {
        deadLinkCleanups.push({ slug: page.slug, removedLinks: removed, updatedContentMd: content })
      }
    }
  }

  return { deleteSlugs, stripSourceUpdates, deadLinkCleanups }
}

/** 将指向已删页面的 `[[slug]]` 或 `[[slug|alias]]` 无损降级为纯文本。 */
export function stripDeadWikilinks(
  markdown: string,
  deletedSlugs: ReadonlySet<string>,
): { content: string; removed: string[] } {
  const removed = new Set<string>()
  const lowerDeleted = new Set([...deletedSlugs].map((s) => s.toLowerCase()))
  const content = String(markdown ?? '').replace(/\[\[([^\]|]+?)(?:\|([^\]]+?))?\]\]/g, (full, rawTarget: string, alias?: string) => {
    const clean = rawTarget.trim()
    if (!lowerDeleted.has(clean.toLowerCase())) return full
    removed.add(clean)
    return (alias ?? clean).trim()
  })
  return { content, removed: [...removed] }
}

export interface DuplicateWikiCandidate {
  slugA: string
  slugB: string
  titleA: string
  titleB: string
  similarity: number
  reason: string
}

/** 跨页重复实体/概念检测（标题规范化 + 摘要词项 Jaccard 相似度）。 */
export function detectDuplicateWikiPages(
  pages: readonly WikiPageRecord[],
  threshold = 0.65,
): DuplicateWikiCandidate[] {
  const candidates: DuplicateWikiCandidate[] = []
  const tokenSets = pages.map((p) => new Set(wikiTokens(`${p.title} ${p.summary}`)))

  for (let i = 0; i < pages.length; i += 1) {
    for (let j = i + 1; j < pages.length; j += 1) {
      const a = pages[i]!
      const b = pages[j]!
      if (a.kbId !== b.kbId) continue
      const normA = a.title.toLowerCase().replace(/[\s\-_]+/g, '')
      const normB = b.title.toLowerCase().replace(/[\s\-_]+/g, '')
      if (normA.length > 0 && normA === normB) {
        candidates.push({ slugA: a.slug, slugB: b.slug, titleA: a.title, titleB: b.title, similarity: 1, reason: '标题规范化后完全一致' })
        continue
      }
      const setA = tokenSets[i]!
      const setB = tokenSets[j]!
      if (setA.size === 0 || setB.size === 0) continue
      let inter = 0
      for (const tok of setA) if (setB.has(tok)) inter += 1
      const union = setA.size + setB.size - inter
      const sim = union > 0 ? Math.round((inter / union) * 1000) / 1000 : 0
      if (sim >= threshold) {
        candidates.push({ slugA: a.slug, slugB: b.slug, titleA: a.title, titleB: b.title, similarity: sim, reason: `标题与摘要词项相似度 ${sim.toFixed(2)}` })
      }
    }
  }
  return candidates.sort((a, b) => b.similarity - a.similarity)
}

export interface WikiLintRepairPatch {
  slug: string
  updatedContentMd: string
  actions: string[]
}

export interface WikiLintRepairPlan {
  patches: WikiLintRepairPatch[]
  fixedDeadLinks: number
  fixedOrphans: number
}

/**
 * 确定性一键修复计划（零幻觉、秒级执行、全程可回滚）：
 *  1. dead_link：优先按大小写/标题归一化重映射到真实存在的 slug；找不到目标则无损降级为纯文本；
 *  2. orphan：按同知识库词项相似度（无共同词时兜底连接 hub 页）自动追加「## 相关页面」双链，将孤立页接入图谱。
 */
export function planWikiLintRepairs(
  pages: readonly WikiPageRecord[],
  options: { targetSlug?: string } = {},
): WikiLintRepairPlan {
  const bySlug = new Map(pages.map((p) => [p.slug, p]))
  const lowerSlugMap = new Map(pages.map((p) => [p.slug.toLowerCase(), p.slug]))
  const titleSlugMap = new Map<string, string>()
  for (const p of pages) {
    const key = p.title.trim().toLowerCase()
    if (key && !titleSlugMap.has(key)) titleSlugMap.set(key, p.slug)
  }

  const inbound = new Map<string, number>()
  const outbound = new Map<string, string[]>()
  for (const p of pages) {
    const links = pageLinks(p.contentMd).filter((target) => bySlug.has(target) && target !== p.slug)
    outbound.set(p.slug, links)
    for (const target of links) {
      inbound.set(target, (inbound.get(target) ?? 0) + 1)
    }
  }

  const tokenMap = new Map<string, Set<string>>()
  for (const p of pages) {
    tokenMap.set(p.slug, new Set(wikiTokens(`${p.title} ${p.summary}`)))
  }

  const patches: WikiLintRepairPatch[] = []
  let fixedDeadLinks = 0
  let fixedOrphans = 0

  for (const page of pages) {
    if (options.targetSlug && page.slug !== options.targetSlug) continue
    let content = page.contentMd
    const actions: string[] = []

    const missingTargets = new Set<string>()
    content = content.replace(/\[\[([^\]|]+?)(?:\|([^\]]+?))?\]\]/g, (full, rawTarget: string, alias?: string) => {
      const clean = rawTarget.trim()
      if (bySlug.has(clean)) return full
      const remapped = lowerSlugMap.get(clean.toLowerCase()) ?? titleSlugMap.get(clean.toLowerCase())
      if (remapped && remapped !== page.slug) {
        fixedDeadLinks += 1
        actions.push(`重映射死链 [[${clean}]] → [[${remapped}]]`)
        return alias ? `[[${remapped}|${alias.trim()}]]` : `[[${remapped}]]`
      }
      missingTargets.add(clean)
      fixedDeadLinks += 1
      return (alias ?? clean).trim()
    })
    if (missingTargets.size > 0) {
      actions.push(`降级 ${missingTargets.size} 处无目标死链为纯文本（${[...missingTargets].slice(0, 4).join('、')}）`)
    }

    const validLinksAfterDeadFix = pageLinks(content).filter((target) => bySlug.has(target) && target !== page.slug)
    const isOrphan = (inbound.get(page.slug) ?? 0) === 0 && validLinksAfterDeadFix.length === 0
    if (isOrphan && pages.length > 1) {
      const peers = pages.filter((other) => other.slug !== page.slug && other.kbId === page.kbId)
      const candidatesPool = peers.length > 0 ? peers : pages.filter((other) => other.slug !== page.slug)
      const myTokens = tokenMap.get(page.slug) ?? new Set<string>()
      const scored = candidatesPool.map((other) => {
        const otherTokens = tokenMap.get(other.slug) ?? new Set<string>()
        let inter = 0
        for (const t of myTokens) if (otherTokens.has(t)) inter += 1
        const degree = (inbound.get(other.slug) ?? 0) + (outbound.get(other.slug)?.length ?? 0)
        return { other, score: inter * 10 + Math.min(degree, 5) * 0.5 }
      }).sort((a, b) => b.score - a.score)

      const picked = scored.slice(0, Math.min(3, scored.length)).map((item) => item.other)
      if (picked.length > 0) {
        const linkLines = picked.map((target) => `- [[${target.slug}]] — ${target.title || target.slug}`)
        if (/^##\s+相关页面/m.test(content)) {
          content = `${content.trimEnd()}\n${linkLines.join('\n')}\n`
        } else {
          content = `${content.trimEnd()}\n\n## 相关页面\n\n${linkLines.join('\n')}\n`
        }
        fixedOrphans += 1
        actions.push(`为孤立页建立 ${picked.length} 条关联双链（${picked.map((p) => p.slug).join('、')}）`)
      }
    }

    if (actions.length > 0 && content !== page.contentMd) {
      patches.push({ slug: page.slug, updatedContentMd: content, actions })
    }
  }

  return { patches, fixedDeadLinks, fixedOrphans }
}
