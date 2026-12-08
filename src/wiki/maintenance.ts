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
