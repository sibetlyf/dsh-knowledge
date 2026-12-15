/**
 * Wiki 页面类型体系与 schema.md 动态路由/纠偏（移植自 llm_wiki）。
 *
 * 约定：Wiki 采用 1 层类型扁平目录（sources / entities / concepts / synthesis / comparisons / queries ...），
 * 支持每个知识库通过 schema.md 的 `## Page Types` 表格自定义扩展类型与目录映射。
 */
import { extractWikiFrontmatter } from './graph.js'

export const STANDARD_WIKI_TYPES = [
  'source',
  'entity',
  'concept',
  'comparison',
  'query',
  'synthesis',
  'thesis',
  'methodology',
  'finding',
] as const

export type StandardWikiType = (typeof STANDARD_WIKI_TYPES)[number]

export const DEFAULT_TYPE_DIRS: Record<string, string> = {
  source: 'wiki/sources',
  entity: 'wiki/entities',
  concept: 'wiki/concepts',
  comparison: 'wiki/comparisons',
  query: 'wiki/queries',
  synthesis: 'wiki/synthesis',
  thesis: 'wiki/thesis',
  methodology: 'wiki/methodology',
  finding: 'wiki/findings',
}

export interface WikiSchemaRouting {
  typeDirs: Record<string, string>
}

function isSafeDir(dir: string): boolean {
  const clean = dir.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (!clean || clean.includes('..') || clean.startsWith('/')) return false
  return /^[a-z0-9_/-]+$/i.test(clean)
}

/** 解析 schema.md 中 `## Page Types` 下的 Markdown 表格，提取 `type -> dir` 映射。 */
export function parseWikiSchemaRouting(schemaMarkdown: string): WikiSchemaRouting {
  const typeDirs: Record<string, string> = { ...DEFAULT_TYPE_DIRS }
  const lines = String(schemaMarkdown ?? '').replace(/\r\n/g, '\n').split('\n')
  const start = lines.findIndex((line) => {
    const m = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line.trim())
    return Boolean(m && /^page\s+types$/i.test(m[2]!.trim()))
  })
  if (start < 0) return { typeDirs }

  const headingLevel = /^(#{1,6})/.exec(lines[start]!.trim())?.[1]?.length ?? 6
  for (const line of lines.slice(start + 1)) {
    const h = /^(#{1,6})\s+/.exec(line.trim())
    if (h && h[1]!.length <= headingLevel) break
    if (!line.trim().startsWith('|')) continue
    const cells = line.split('|').slice(1, -1).map((c) => c.trim())
    if (cells.length < 2) continue
    const [rawType, rawDir] = cells
    const type = (rawType ?? '').toLowerCase()
    const dir = (rawDir ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
    if (!/^[a-z][a-z0-9_-]*$/.test(type)) continue
    if (!isSafeDir(dir)) continue
    typeDirs[type] = dir
  }
  return { typeDirs }
}

/** 校验并自动纠正页面路径与 frontmatter `type` 的一致性。 */
export function resolveWikiPageRoute(
  slug: string,
  markdown: string,
  routing: WikiSchemaRouting = { typeDirs: DEFAULT_TYPE_DIRS },
): { type: string; dir: string; relativePath: string; corrected: boolean } {
  const fm = extractWikiFrontmatter(markdown)
  const rawType = (fm.type || 'concept').toLowerCase()
  const dir = routing.typeDirs[rawType] ?? DEFAULT_TYPE_DIRS.concept ?? 'wiki/concepts'
  const safeSlug = slug.replace(/^\/+|\/+$/g, '').replace(/\.md$/i, '')
  const cleanName = safeSlug.split('/').pop() || 'untitled'
  const relativePath = `${dir}/${cleanName}.md`
  const corrected = !(rawType in routing.typeDirs)
  return { type: corrected ? 'concept' : rawType, dir, relativePath, corrected }
}
