/**
 * 无损双链补全（移植自 nashsu/llm_wiki `enrich-wikilinks.ts`）。
 *
 * 设计要点：
 *  · 不让 LLM 重写整页正文（中等模型会趁机改写/扩写破坏内容）；
 *  · 仅让 LLM 返回 JSON `{ "links": [{ "term": "原文精确子串", "target": "已有页面 slug" }] }`；
 *  · 代码层做权威 slug 校验（防幻觉编造不存在的页面），并在 Frontmatter 之外对正文首次出现处做精确替换，
 *    保证除插入的 `[[...]]` 外正文 100% 字节级一致。
 */

export interface WikilinkSuggestion {
  term: string
  target: string
}

export interface WikilinkEnrichResult {
  content: string
  added: WikilinkSuggestion[]
}

export function buildWikilinkEnrichPrompt(input: {
  pageContent: string
  availableSlugs: readonly { slug: string; title: string }[]
}): { system: string; user: string; maxTokens: number } {
  const indexLines = input.availableSlugs
    .slice(0, 300)
    .map((item) => `- ${item.slug} (${item.title})`)
    .join('\n')

  const system = [
    '你负责识别 Wiki 页面正文中哪些术语应该加上 [[wikilink]] 指向已有页面。',
    '只输出严格 JSON，格式如下，不要输出任何解释或代码围栏：',
    '{"links":[{"term":"正文中精确出现的原文子串","target":"已有页面的 slug"}]}',
    '规则：',
    '1. term 必须是正文中原样出现的子串（区分大小写），不能是 frontmatter 里的字段；',
    '2. target 必须是下面索引中真实存在的 slug；',
    '3. 每个 target 最多出现一次（仅标注首次提及）；',
    '4. 如果没有需要链接的术语，返回 {"links":[]}。',
    '',
    '## 已有 Wiki 索引',
    indexLines,
  ].join('\n')

  return {
    system,
    user: `页面正文：\n\n${input.pageContent}`,
    maxTokens: 1024,
  }
}

export function parseWikilinkSuggestions(raw: string): WikilinkSuggestion[] {
  const text = String(raw ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  const jsonStart = text.indexOf('{')
  const jsonEnd = text.lastIndexOf('}')
  if (jsonStart < 0 || jsonEnd <= jsonStart) return []
  try {
    const parsed = JSON.parse(text.slice(jsonStart, jsonEnd + 1)) as { links?: unknown }
    if (!Array.isArray(parsed.links)) return []
    const out: WikilinkSuggestion[] = []
    for (const item of parsed.links) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const term = typeof rec.term === 'string' ? rec.term.trim() : ''
      const target = typeof rec.target === 'string' ? rec.target.trim() : ''
      if (term.length >= 2 && target.length > 0) out.push({ term, target })
    }
    return out
  } catch {
    return []
  }
}

/**
 * 纯函数无损应用双链：
 *  - 跳过 YAML frontmatter、代码块、行内代码、已有 `[[...]]` 与 Markdown 链接；
 *  - 仅接受在 `knownSlugs` 中权威存在的目标；
 *  - 跳过指向自身的链接。
 */
export function applyWikilinkSuggestions(
  markdown: string,
  suggestions: readonly WikilinkSuggestion[],
  knownSlugs: ReadonlySet<string>,
  selfSlug?: string,
): WikilinkEnrichResult {
  if (suggestions.length === 0 || knownSlugs.size === 0) {
    return { content: markdown, added: [] }
  }

  const canonicalMap = new Map<string, string>()
  for (const slug of knownSlugs) {
    canonicalMap.set(slug, slug)
    const lower = slug.toLowerCase()
    if (!canonicalMap.has(lower)) canonicalMap.set(lower, slug)
  }

  const normalized = String(markdown ?? '').replace(/\r\n/g, '\n')
  const fmMatch = /^---\n[\s\S]*?\n---\n?/.exec(normalized)
  const fmPrefix = fmMatch?.[0] ?? ''
  let body = fmMatch ? normalized.slice(fmPrefix.length) : normalized

  const usedTargets = new Set<string>()
  const added: WikilinkSuggestion[] = []

  // 按术语长度降序，避免短词先替换破坏长词
  const ordered = [...suggestions].sort((a, b) => b.term.length - a.term.length)
  for (const item of ordered) {
    const canonical = canonicalMap.get(item.target) ?? canonicalMap.get(item.target.toLowerCase())
    if (!canonical || canonical === selfSlug || usedTargets.has(canonical)) continue
    if (body.includes(`[[${canonical}]]`) || body.includes(`[[${canonical}|`)) continue

    const replaced = replaceFirstOutsideProtectedZones(body, item.term, (matched) => (
      matched.toLowerCase() === canonical.toLowerCase() ? `[[${canonical}]]` : `[[${canonical}|${matched}]]`
    ))
    if (replaced !== null) {
      body = replaced
      usedTargets.add(canonical)
      added.push({ term: item.term, target: canonical })
    }
  }

  return { content: fmPrefix + body, added }
}

function replaceFirstOutsideProtectedZones(
  body: string,
  term: string,
  replacer: (matched: string) => string,
): string | null {
  // 屏蔽围栏代码块、行内代码、已有 [[...]] 和 Markdown 链接 [text](url)
  const protectedRe = /```[\s\S]*?```|`[^`\n]+`|\[\[[^\]]+\]\]|\[[^\]]+\]\([^)]+\)/g
  const zones: Array<[number, number]> = []
  for (const m of body.matchAll(protectedRe)) {
    if (typeof m.index === 'number') zones.push([m.index, m.index + m[0].length])
  }

  let searchFrom = 0
  while (searchFrom < body.length) {
    const idx = body.indexOf(term, searchFrom)
    if (idx < 0) return null
    const end = idx + term.length
    const insideProtected = zones.some(([zs, ze]) => idx < ze && end > zs)
    if (!insideProtected) {
      return body.slice(0, idx) + replacer(term) + body.slice(end)
    }
    searchFrom = end
  }
  return null
}
