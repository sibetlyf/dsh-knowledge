/**
 * Wiki 检索（纯逻辑，不碰 IO）。
 *
 * 为什么不用 FTS5：wiki 页数量小、正文短，直接用"标题 > 摘要 > 正文"的加权词项匹配
 * 更可控，也便于对中文做二元切分（FTS5 的 unicode61 对中文不分词）。
 * 上层（provider / recall / tools）都复用这里的打分，避免三处各写一套。
 */

import { buildWikiKnowledgeGraph, expandWikiGraphFromSeeds } from './graph.js'
import type { WikiPageRecord } from './store.js'

export interface WikiSearchPage {
  slug: string
  kbId: string
  title: string
  summary: string
  contentMd: string
  status: string
  citationsJson?: string
}

export interface WikiSearchHit {
  slug: string
  kbId: string
  title: string
  summary: string
  snippet: string
  status: string
  score: number
  /** 由 4-信号图谱 2 跳扩展补充命中时存在 */
  expandedFrom?: string
  hop?: 1 | 2
}

const CJK = /[\u3040-\u9fff]/

/** 中文按二元组切，英文/数字按词切（保留 `-` 与 `_` 内部的词） */
export function wikiTokens(text: string): string[] {
  const normalized = String(text ?? '').toLowerCase()
  const tokens = new Set<string>()
  const runs = normalized.match(/[\u3040-\u9fff]+|[a-z0-9]+(?:[_\-][a-z0-9]+)*/g) ?? []
  for (const run of runs) {
    if (CJK.test(run)) {
      if (run.length === 1) tokens.add(run)
      for (let i = 0; i + 1 < run.length; i += 1) tokens.add(run.slice(i, i + 2))
    } else if (run.length >= 2 || /[0-9]/.test(run)) {
      tokens.add(run)
    }
  }
  return [...tokens]
}

function coverage(tokens: readonly string[], text: string): number {
  if (tokens.length === 0) return 0
  const target = String(text ?? '').toLowerCase()
  let hit = 0
  for (const token of tokens) if (target.includes(token)) hit += 1
  return hit / tokens.length
}

/** 打分：标题 3、摘要 2、正文 1；needs_review 页降权（它本来就不完整） */
export function scoreWikiPage(page: WikiSearchPage, tokens: readonly string[]): number {
  if (tokens.length === 0) return 0
  const title = coverage(tokens, page.title)
  const summary = coverage(tokens, page.summary)
  const body = coverage(tokens, page.contentMd)
  const base = title * 3 + summary * 2 + body
  const penalty = page.status === 'done' ? 1 : page.status === 'partial' ? 0.75 : 0.5
  return Math.round(base * penalty * 1000) / 1000
}

function snippetOf(page: WikiSearchPage, tokens: readonly string[], width = 160): string {
  const body = String(page.contentMd ?? '').replace(/\s+/g, ' ').trim()
  const lower = body.toLowerCase()
  let at = -1
  for (const token of tokens) {
    const found = lower.indexOf(token)
    if (found >= 0 && (at < 0 || found < at)) at = found
  }
  if (at < 0) return body.slice(0, width)
  const start = Math.max(0, at - Math.floor(width / 3))
  const end = Math.min(body.length, start + width)
  return `${start > 0 ? '…' : ''}${body.slice(start, end)}${end < body.length ? '…' : ''}`
}

export function searchWikiPages(
  pages: readonly WikiSearchPage[],
  query: string,
  limit = 5,
  options: { minScore?: number } = {},
): WikiSearchHit[] {
  const tokens = wikiTokens(query)
  if (tokens.length === 0) return []
  const minScore = options.minScore ?? 0.15
  const scored: WikiSearchHit[] = []
  for (const page of pages) {
    const score = scoreWikiPage(page, tokens)
    if (score < minScore) continue
    scored.push({
      slug: page.slug,
      kbId: page.kbId,
      title: page.title,
      summary: page.summary,
      snippet: snippetOf(page, tokens),
      status: page.status,
      score,
    })
  }
  scored.sort((a, b) => (b.score - a.score) || a.slug.localeCompare(b.slug))
  return scored.slice(0, Math.max(0, limit))
}

/**
 * 词法检索 + 4-信号图谱 2 跳扩展：
 * 先用 searchWikiPages 找种子页，再利用自动抽取的关系图补充隐性关联页。
 */
export function searchWikiPagesWithGraph(
  pages: readonly WikiSearchPage[],
  query: string,
  limit = 5,
  options: { minScore?: number; graphExpand?: boolean } = {},
): WikiSearchHit[] {
  const direct = searchWikiPages(pages, query, limit, options)
  if (options.graphExpand === false || direct.length === 0 || direct.length >= limit || pages.length < 2) {
    return direct
  }
  const pageMap = new Map(pages.map((p) => [p.slug, p]))
  const graphRecords: WikiPageRecord[] = pages.map((p) => ({
    slug: p.slug,
    kbId: p.kbId,
    title: p.title,
    summary: p.summary,
    contentMd: p.contentMd,
    citationsJson: p.citationsJson ?? '[]',
    status: (p.status === 'done' || p.status === 'partial' || p.status === 'needs_review' ? p.status : 'done'),
    reason: '',
    pipelineVersion: 1,
    promptHash: '',
    updatedAt: '',
  }))
  const graph = buildWikiKnowledgeGraph(graphRecords)
  const seeds = direct.slice(0, 3).map((hit) => ({ slug: hit.slug, score: hit.score }))
  const expanded = expandWikiGraphFromSeeds(graph, seeds, { limit: Math.max(1, limit - direct.length) })
  const merged = [...direct]
  for (const item of expanded) {
    const page = pageMap.get(item.slug)
    if (!page) continue
    merged.push({
      slug: page.slug,
      kbId: page.kbId,
      title: page.title,
      summary: page.summary,
      snippet: page.summary || String(page.contentMd ?? '').replace(/\s+/g, ' ').trim().slice(0, 160),
      status: page.status,
      score: item.score,
      expandedFrom: item.via,
      hop: item.hop,
    })
  }
  merged.sort((a, b) => (b.score - a.score) || a.slug.localeCompare(b.slug))
  return merged.slice(0, Math.max(0, limit))
}

/** 自动召回用的文本块（受字符预算约束，超预算先丢低分项） */
export function formatWikiHits(hits: readonly WikiSearchHit[], maxChars: number): string {
  if (hits.length === 0 || maxChars <= 0) return ''
  const lines: string[] = []
  let used = 0
  const header = 'Wiki 页面（自动命中，可作为背景知识；引用时用 slug）：'
  for (const hit of hits) {
    const block = [
      `- ${hit.title}（${hit.slug}，${hit.status}，score ${hit.score.toFixed(2)}）`,
      `  ${hit.summary || hit.snippet}`,
    ].join('\n')
    if (used + block.length + header.length > maxChars && lines.length > 0) break
    lines.push(block)
    used += block.length
  }
  return lines.length === 0 ? '' : `${header}\n${lines.join('\n')}`
}
