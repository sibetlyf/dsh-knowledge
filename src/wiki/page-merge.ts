/**
 * 三层防线智能 Wiki 页面合并（移植自 nashsu/llm_wiki `page-merge.ts`）。
 *
 * 解决多源文档贡献同一实体/概念页时 LLM 静默删减旧内容、篡改标题/类型的痛点：
 *  1. 第 1 层（确定性零成本）：Frontmatter 数组字段（sources/tags/related/links）在代码层做集合并集；
 *  2. 第 2 层（LLM 语义合并 + 0.7 缩水熔断）：合并后正文长度若短于 max(旧正文, 新正文) * 0.7，
 *     判定为 LLM 偷懒截断，拒绝合并并触发备份回调后回退；
 *  3. 第 3 层（锁定不可变标量）：强制恢复原有 type / title / created，防止破坏全库双链。
 */
import { extractWikiFrontmatter } from './graph.js'

const UNION_FIELDS = ['sources', 'tags', 'related', 'links'] as const
const LOCKED_FIELDS = ['type', 'title', 'created'] as const
const BODY_SHRINK_THRESHOLD = 0.7

export type WikiPageMergerFn = (input: {
  existingContent: string
  incomingContent: string
  sourceLabel: string
  signal?: AbortSignal
}) => Promise<string>

export interface MergeWikiPageOptions {
  sourceLabel: string
  slug: string
  signal?: AbortSignal
  backup?: (existingContent: string) => Promise<void> | void
  today?: () => string
}

export interface MergeWikiPageResult {
  content: string
  strategy: 'new' | 'identical' | 'array_only' | 'llm_merged' | 'fallback_shrunk' | 'fallback_error'
  warning?: string
}

function splitFrontmatter(markdown: string): { fm: string; body: string; hasFm: boolean } {
  const text = String(markdown ?? '').replace(/\r\n/g, '\n')
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(text)
  if (!match) return { fm: '', body: text, hasFm: false }
  return { fm: match[1] ?? '', body: text.slice(match[0].length), hasFm: true }
}

function extractScalar(fm: string, key: string): string {
  const m = new RegExp(`^${key}:\\s*["']?(.+?)["']?\\s*$`, 'm').exec(fm)
  return m?.[1]?.trim() ?? ''
}

function setScalar(markdown: string, key: string, value: string): string {
  const { fm, body, hasFm } = splitFrontmatter(markdown)
  const quoted = /[:#[\]{}]/.test(value) ? JSON.stringify(value) : value
  if (!hasFm) return `---\n${key}: ${quoted}\n---\n\n${body}`
  const re = new RegExp(`^${key}:.*$`, 'm')
  const nextFm = re.test(fm) ? fm.replace(re, `${key}: ${quoted}`) : `${fm.trimEnd()}\n${key}: ${quoted}`
  return `---\n${nextFm}\n---\n${body}`
}

function setInlineArray(markdown: string, key: string, values: readonly string[]): string {
  const { fm, body, hasFm } = splitFrontmatter(markdown)
  const rendered = `[${values.map((v) => (/[,:[\]{}#]/.test(v) ? JSON.stringify(v) : v)).join(', ')}]`
  if (!hasFm) return `---\n${key}: ${rendered}\n---\n\n${body}`
  const blockRe = new RegExp(`^${key}:\\s*\\n(?:\\s+-\\s+.+\\n?)*`, 'm')
  const inlineRe = new RegExp(`^${key}:.*$`, 'm')
  let nextFm = fm
  if (blockRe.test(nextFm)) nextFm = nextFm.replace(blockRe, `${key}: ${rendered}\n`)
  else if (inlineRe.test(nextFm)) nextFm = nextFm.replace(inlineRe, `${key}: ${rendered}`)
  else nextFm = `${nextFm.trimEnd()}\n${key}: ${rendered}`
  return `---\n${nextFm.trimEnd()}\n---\n${body}`
}

function unionFrontmatterArrays(incoming: string, existing: string): string {
  const oldFm = extractWikiFrontmatter(existing)
  const newFm = extractWikiFrontmatter(incoming)
  let out = incoming
  const mergedMap: Record<(typeof UNION_FIELDS)[number], string[]> = {
    sources: [...new Set([...oldFm.sources, ...newFm.sources])],
    tags: [...new Set([...oldFm.tags, ...newFm.tags])],
    related: [...new Set([...oldFm.related, ...newFm.related])],
    links: [...new Set([...oldFm.related, ...newFm.related])],
  }
  for (const field of ['sources', 'tags', 'related'] as const) {
    if (mergedMap[field].length > 0) out = setInlineArray(out, field, mergedMap[field])
  }
  return out
}

function restoreLockedFields(merged: string, existing: string, today: string): string {
  const { fm: oldFm } = splitFrontmatter(existing)
  let out = merged
  for (const field of LOCKED_FIELDS) {
    const prev = extractScalar(oldFm, field)
    if (prev) out = setScalar(out, field, prev)
  }
  return setScalar(out, 'updated', today)
}

/** 规范化畸形双链（例如 `[[[foo]]]` → `[[foo]]`）。 */
export function normalizeMalformedWikilinks(markdown: string): string {
  return String(markdown ?? '')
    .replace(/\[{3,}([^[\]]+?)\]{3,}/g, '[[$1]]')
    .replace(/\[\[\s+([^[\]]+?)\s+\]\]/g, '[[$1]]')
}

export async function mergeWikiPageContent(
  incomingContent: string,
  existingContent: string | null | undefined,
  merger: WikiPageMergerFn | undefined,
  options: MergeWikiPageOptions,
): Promise<MergeWikiPageResult> {
  const today = (options.today ?? (() => new Date().toISOString().slice(0, 10)))()

  if (!existingContent || existingContent.trim().length === 0) {
    return { content: normalizeMalformedWikilinks(incomingContent), strategy: 'new' }
  }
  if (incomingContent === existingContent) {
    return { content: normalizeMalformedWikilinks(existingContent), strategy: 'identical' }
  }

  // 第 1 层：确定性数组字段并集
  const arrayMerged = unionFrontmatterArrays(incomingContent, existingContent)
  const oldParts = splitFrontmatter(existingContent)
  const newParts = splitFrontmatter(arrayMerged)

  if (oldParts.body.trim() === newParts.body.trim() || merger === undefined) {
    return {
      content: normalizeMalformedWikilinks(restoreLockedFields(arrayMerged, existingContent, today)),
      strategy: 'array_only',
    }
  }

  // 第 2 层：LLM 语义合并
  let llmOutput = ''
  try {
    llmOutput = await merger({
      existingContent,
      incomingContent: arrayMerged,
      sourceLabel: options.sourceLabel,
      ...(options.signal ? { signal: options.signal } : {}),
    })
  } catch (error) {
    await options.backup?.(existingContent)
    return {
      content: normalizeMalformedWikilinks(restoreLockedFields(arrayMerged, existingContent, today)),
      strategy: 'fallback_error',
      warning: `LLM 合并失败（${options.slug}）：${error instanceof Error ? error.message : String(error)}`,
    }
  }

  const mergedParts = splitFrontmatter(llmOutput)
  const baselineLen = Math.max(oldParts.body.trim().length, newParts.body.trim().length)
  const mergedLen = mergedParts.body.trim().length

  // 缩水熔断：拒绝无故丢内容的懒惰合并
  if (!mergedParts.hasFm || (baselineLen >= 120 && mergedLen < baselineLen * BODY_SHRINK_THRESHOLD)) {
    await options.backup?.(existingContent)
    return {
      content: normalizeMalformedWikilinks(restoreLockedFields(arrayMerged, existingContent, today)),
      strategy: 'fallback_shrunk',
      warning: `LLM 合并结果疑似丢失内容（${mergedLen}/${baselineLen} chars < 70%），已熔断回退并备份旧版`,
    }
  }

  // 第 3 层：再次确保数组并集 + 锁定标量字段
  const finalContent = restoreLockedFields(
    unionFrontmatterArrays(llmOutput, existingContent),
    existingContent,
    today,
  )
  return {
    content: normalizeMalformedWikilinks(finalContent),
    strategy: 'llm_merged',
  }
}
