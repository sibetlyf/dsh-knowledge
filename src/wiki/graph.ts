/**
 * Wiki 关系图自动抽取、4-信号相关性检索扩展、Louvain 社区发现与图谱洞察引擎。
 *
 * 融合移植自 nashsu/llm_wiki (`wiki-graph.ts` / `graph-relevance.ts` / `graph-insights.ts`)，
 * 针对 dsh-knowledge 做了 SQLite/Citations/NoteReferences 原生适配，且保持零外部依赖：
 *  1. 节点与三路边自动抽取：正文 [[wikilink]] & Markdown 链接 + Frontmatter related[] + 共源/chunk 引用；
 *  2. 4-信号相关性模型：直接链接 ×3.0 + 共同来源 ×4.0 + Adamic-Adar 共同邻居 ×1.5 + 类型亲和 ×1.0；
 *  3. 2 跳衰减图谱扩展：供 wiki/search.ts 与 recall.ts 在关键词/向量命中后补充隐性关联页；
 *  4. 纯 TS Louvain 社区发现：输出社区划分、内聚度（cohesion）与规模无关平均内部度（meanIntraDegree）；
 *  5. 图谱洞察：惊喜连接（跨社区/跨类型/边缘连 Hub）+ 知识缺口（孤立页/稀疏社区/桥接节点）+ 研究种子词。
 */
import type { WikiPageRecord } from './store.js'

export interface WikiGraphNode {
  id: string
  slug: string
  kbId: string
  label: string
  type: string
  summary: string
  status: string
  sources: string[]
  tags: string[]
  linkCount: number
  inDegree: number
  outDegree: number
  community: number
}

export interface WikiGraphEdge {
  source: string
  target: string
  weight: number
  signals: {
    directLink: number
    sourceOverlap: number
    commonNeighbor: number
    typeAffinity: number
  }
  kind: 'wikilink' | 'related' | 'co_source' | 'note_ref'
}

export interface WikiCommunityInfo {
  id: number
  nodeCount: number
  cohesion: number
  meanIntraDegree: number
  topNodes: string[]
  nodeIds: string[]
}

export interface SurprisingConnection {
  source: WikiGraphNode
  target: WikiGraphNode
  score: number
  reasons: string[]
  key: string
}

export interface KnowledgeGap {
  type: 'isolated-node' | 'sparse-community' | 'bridge-node'
  title: string
  description: string
  nodeIds: string[]
  suggestion: string
  researchSeed: { term: string; context: string }
}

export interface WikiGraphSnapshot {
  nodes: WikiGraphNode[]
  edges: WikiGraphEdge[]
  unresolved: Array<{ from: string; target: string }>
  communities: WikiCommunityInfo[]
  surprisingConnections: SurprisingConnection[]
  knowledgeGaps: KnowledgeGap[]
}

export interface GraphExpansionHit {
  slug: string
  score: number
  hop: 1 | 2
  via: string
}

export interface ExternalRelationInput {
  fromSlug: string
  toSlug: string
  kind?: 'note_ref' | 'related'
}

const WIKILINK_REGEX = /\[\[([^\]|]+?)(?:\|[^\]]+?)?\]\]/g
const MD_LINK_REGEX = /\]\(([^)\s#]+)\)/g
const STRUCTURAL_SLUGS = new Set(['index', 'log'])

const WEIGHTS = {
  directLink: 3.0,
  sourceOverlap: 4.0,
  commonNeighbor: 1.5,
  typeAffinity: 1.0,
} as const

const TYPE_AFFINITY: Record<string, Record<string, number>> = {
  entity: { concept: 1.2, entity: 0.8, source: 1.0, synthesis: 1.0, query: 0.8, comparison: 1.0 },
  concept: { entity: 1.2, concept: 0.8, source: 1.0, synthesis: 1.2, query: 1.0, comparison: 1.1 },
  source: { entity: 1.0, concept: 1.0, source: 0.5, query: 0.8, synthesis: 1.0, comparison: 0.9 },
  query: { concept: 1.0, entity: 0.8, synthesis: 1.0, source: 0.8, query: 0.5, comparison: 0.9 },
  synthesis: { concept: 1.2, entity: 1.0, source: 1.0, query: 1.0, synthesis: 0.8, comparison: 1.1 },
  comparison: { entity: 1.0, concept: 1.1, synthesis: 1.1, source: 0.9, query: 0.9, comparison: 0.7 },
}

const DISTANT_TYPE_PAIRS = new Set([
  'source-concept', 'concept-source',
  'source-synthesis', 'synthesis-source',
  'query-entity', 'entity-query',
  'finding-concept', 'concept-finding',
])

/** 轻量 YAML Frontmatter 解析（兼容多行列表与行内数组）。 */
export function extractWikiFrontmatter(markdown: string): {
  type: string
  title: string
  sources: string[]
  related: string[]
  tags: string[]
  aliases: string[]
  category?: string
  folder?: string
  path?: string
} {
  const text = String(markdown ?? '').replace(/\r\n/g, '\n')
  const fmMatch = /^---\n([\s\S]*?)\n---/.exec(text)
  const fm = fmMatch?.[1] ?? ''

  const scalar = (key: string): string => {
    const m = new RegExp(`^${key}:\\s*["']?(.+?)["']?\\s*$`, 'm').exec(fm)
    return m?.[1]?.trim() ?? ''
  }

  const listField = (key: string): string[] => {
    const out: string[] = []
    const blockMatch = new RegExp(`^${key}:\\s*\\n((?:\\s+-\\s+.+\\n?)*)`, 'm').exec(fm)
    if (blockMatch?.[1]) {
      for (const line of blockMatch[1].split('\n')) {
        const item = /^\s+-\s+["']?(.+?)["']?\s*$/.exec(line)
        if (item?.[1]) out.push(item[1].trim())
      }
      return out
    }
    const inlineMatch = new RegExp(`^${key}:\\s*\\[([^\\]]*)\\]`, 'm').exec(fm)
    if (inlineMatch?.[1]) {
      for (const raw of inlineMatch[1].split(',')) {
        const trimmed = raw.trim().replace(/^["']|["']$/g, '')
        if (trimmed) out.push(trimmed)
      }
    }
    return out
  }

  const normalizeSlugRef = (raw: string): string => raw
    .trim()
    .replace(/^\[\[|\]\]$/g, '')
    .split('|')[0]!
    .split('#')[0]!
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    ?.replace(/\.md$/i, '')
    .trim() ?? ''

  const related = [...listField('related'), ...listField('links')]
    .map(normalizeSlugRef)
    .filter(Boolean)

  const category = scalar('category')
  const folder = scalar('folder')
  const path = scalar('path')

  return {
    type: (scalar('type') || 'concept').toLowerCase(),
    title: scalar('title'),
    sources: listField('sources'),
    related: [...new Set(related)],
    tags: listField('tags'),
    aliases: listField('aliases'),
    ...(category ? { category } : {}),
    ...(folder ? { folder } : {}),
    ...(path ? { path } : {}),
  }
}

/** 从 citationsJson 提取文档级来源标识（补齐 dsh-knowledge 的 chunk 溯源共源信号）。 */
function extractCitationSources(citationsJson: string): string[] {
  try {
    const parsed: unknown = JSON.parse(citationsJson || '[]')
    if (!Array.isArray(parsed)) return []
    const sources = new Set<string>()
    for (const item of parsed) {
      const raw = String(item ?? '').trim()
      if (!raw) continue
      // 约定：chunk id 形如 docId:chunk-1 或 docId#1，提取前缀作为共源标识；否则保留原 id
      const prefix = raw.includes(':') ? raw.split(':')[0] : raw.includes('#') ? raw.split('#')[0] : raw
      if (prefix) sources.add(prefix)
    }
    return [...sources]
  } catch {
    return []
  }
}

/** 提取正文中的所有出链目标（[[wikilink]] 与 Markdown 相对链接）。 */
export function extractBodyLinks(markdown: string): string[] {
  const links = new Set<string>()
  const text = String(markdown ?? '')
  for (const match of text.matchAll(WIKILINK_REGEX)) {
    const raw = (String(match[1] ?? '').split('#')[0] ?? '').trim()
    if (raw) links.add(raw)
  }
  for (const match of text.matchAll(MD_LINK_REGEX)) {
    const raw = String(match[1] ?? '').trim()
    if (!raw || /^(?:https?:|mailto:|#)/i.test(raw)) continue
    const cleaned = raw.replace(/\\/g, '/').split('/').pop()?.replace(/\.md$/i, '').trim() ?? ''
    if (cleaned) links.add(cleaned)
  }
  return [...links]
}

/** 精确 slug 优先，再回退小写、连字符别名和标题精确匹配。 */
function buildTargetIndex(pages: readonly WikiPageRecord[]): Map<string, string> {
  const index = new Map<string, string>()
  for (const page of pages) index.set(page.slug, page.slug)
  for (const page of pages) {
    const lowerSlug = page.slug.toLowerCase()
    if (!index.has(lowerSlug)) index.set(lowerSlug, page.slug)
    const kebabSlug = lowerSlug.replace(/\s+/g, '-')
    if (!index.has(kebabSlug)) index.set(kebabSlug, page.slug)
    const title = page.title.trim()
    if (title && !index.has(title)) index.set(title, page.slug)
    const lowerTitle = title.toLowerCase()
    if (lowerTitle && !index.has(lowerTitle)) index.set(lowerTitle, page.slug)
  }
  return index
}

function typeAffinityScore(typeA: string, typeB: string): number {
  const row = TYPE_AFFINITY[typeA]
  if (row && typeof row[typeB] === 'number') return row[typeB]
  return typeA === typeB ? 0.8 : 0.6
}

/**
 * 4-信号相关性计算：
 *   DirectLink × 3.0 + SourceOverlap × 4.0 + Adamic-Adar × 1.5 + TypeAffinity × 1.0
 */
export function computePairRelevance(
  a: { slug: string; type: string; sources: ReadonlySet<string>; neighbors: ReadonlySet<string> },
  b: { slug: string; type: string; sources: ReadonlySet<string>; neighbors: ReadonlySet<string> },
  degreeOf: (slug: string) => number,
): { total: number; signals: WikiGraphEdge['signals'] } {
  const hasDirect = a.neighbors.has(b.slug) || b.neighbors.has(a.slug)
  const directLink = hasDirect ? WEIGHTS.directLink : 0

  let sharedSources = 0
  for (const src of a.sources) {
    if (b.sources.has(src)) sharedSources += 1
  }
  const sourceOverlap = sharedSources > 0
    ? WEIGHTS.sourceOverlap * Math.min(1.5, 0.5 + 0.5 * sharedSources)
    : 0

  // Adamic-Adar: sum_{z in N(a) ∩ N(b)} 1 / log2(deg(z) + 1)
  let aa = 0
  for (const neighbor of a.neighbors) {
    if (neighbor === b.slug || !b.neighbors.has(neighbor)) continue
    const deg = Math.max(1, degreeOf(neighbor))
    aa += 1 / Math.log2(deg + 2)
  }
  const commonNeighbor = aa > 0 ? WEIGHTS.commonNeighbor * Math.min(2.0, aa) : 0

  const hasAnyRelation = directLink > 0 || sourceOverlap > 0 || commonNeighbor > 0
  const typeAffinity = hasAnyRelation ? WEIGHTS.typeAffinity * typeAffinityScore(a.type, b.type) : 0

  const total = Math.round((directLink + sourceOverlap + commonNeighbor + typeAffinity) * 1000) / 1000
  return {
    total,
    signals: {
      directLink: Math.round(directLink * 1000) / 1000,
      sourceOverlap: Math.round(sourceOverlap * 1000) / 1000,
      commonNeighbor: Math.round(commonNeighbor * 1000) / 1000,
      typeAffinity: Math.round(typeAffinity * 1000) / 1000,
    },
  }
}

/**
 * 零依赖纯 TS Louvain 模块度优化社区发现。
 * 适合几十到数千节点的知识图谱，返回节点社区归属与社区统计指标。
 */
export function detectLouvainCommunities(
  nodes: readonly { id: string; label: string; linkCount: number }[],
  edges: readonly { source: string; target: string; weight: number }[],
): { assignments: Map<string, number>; communities: WikiCommunityInfo[] } {
  const assignments = new Map<string, number>()
  if (nodes.length === 0) return { assignments, communities: [] }

  const nodeIds = nodes.map((n) => n.id)
  const labelMap = new Map(nodes.map((n) => [n.id, n.label]))
  const linkMap = new Map(nodes.map((n) => [n.id, n.linkCount]))

  // 无向加权邻接表
  const adj = new Map<string, Map<string, number>>()
  for (const id of nodeIds) adj.set(id, new Map())
  let totalWeight = 0
  for (const edge of edges) {
    if (edge.source === edge.target) continue
    if (!adj.has(edge.source) || !adj.has(edge.target)) continue
    const w = Math.max(0.1, edge.weight || 1)
    const prevAB = adj.get(edge.source)!.get(edge.target) ?? 0
    adj.get(edge.source)!.set(edge.target, prevAB + w)
    adj.get(edge.target)!.set(edge.source, prevAB + w)
    totalWeight += w
  }

  const nodeStrength = new Map<string, number>()
  for (const id of nodeIds) {
    let s = 0
    for (const w of adj.get(id)!.values()) s += w
    nodeStrength.set(id, s)
  }

  // 初始：每个节点独立一个社区
  const comm = new Map<string, number>()
  const commTotalWeight = new Map<number, number>()
  nodeIds.forEach((id, idx) => {
    comm.set(id, idx)
    commTotalWeight.set(idx, nodeStrength.get(id) ?? 0)
  })

  const m2 = Math.max(1e-9, totalWeight * 2)
  const maxPasses = 15
  for (let pass = 0; pass < maxPasses; pass += 1) {
    let moved = false
    for (const id of nodeIds) {
      const neighbors = adj.get(id)!
      if (neighbors.size === 0) continue
      const currentComm = comm.get(id)!
      const ki = nodeStrength.get(id) ?? 0

      // 统计节点到各邻居社区的边权和
      const commWeights = new Map<number, number>()
      for (const [neighbor, w] of neighbors.entries()) {
        const nc = comm.get(neighbor)!
        commWeights.set(nc, (commWeights.get(nc) ?? 0) + w)
      }

      // 临时移出当前社区
      commTotalWeight.set(currentComm, (commTotalWeight.get(currentComm) ?? 0) - ki)
      const currentIn = commWeights.get(currentComm) ?? 0
      const currentTot = commTotalWeight.get(currentComm) ?? 0
      let bestComm = currentComm
      let bestGain = currentIn - (currentTot * ki) / m2

      for (const [candidateComm, kiIn] of commWeights.entries()) {
        if (candidateComm === currentComm) continue
        const sigmaTot = commTotalWeight.get(candidateComm) ?? 0
        const gain = kiIn - (sigmaTot * ki) / m2
        if (gain > bestGain + 1e-9) {
          bestGain = gain
          bestComm = candidateComm
        }
      }

      comm.set(id, bestComm)
      commTotalWeight.set(bestComm, (commTotalWeight.get(bestComm) ?? 0) + ki)
      if (bestComm !== currentComm) moved = true
    }
    if (!moved) break
  }

  // 重新连续编号（按社区大小降序）
  const grouped = new Map<number, string[]>()
  for (const id of nodeIds) {
    const c = comm.get(id)!
    const list = grouped.get(c) ?? []
    list.push(id)
    grouped.set(c, list)
  }

  const sortedGroups = [...grouped.values()].sort((a, b) => b.length - a.length || a[0]!.localeCompare(b[0]!))
  const communities: WikiCommunityInfo[] = []

  sortedGroups.forEach((memberIds, newId) => {
    const memberSet = new Set(memberIds)
    for (const id of memberIds) assignments.set(id, newId)

    let intraEdges = 0
    for (const edge of edges) {
      if (edge.source !== edge.target && memberSet.has(edge.source) && memberSet.has(edge.target)) {
        intraEdges += 1
      }
    }
    const n = memberIds.length
    const maxPossible = n > 1 ? (n * (n - 1)) / 2 : 1
    const cohesion = n > 1 ? Math.round((intraEdges / maxPossible) * 1000) / 1000 : 1
    const meanIntraDegree = n > 0 ? Math.round(((2 * intraEdges) / n) * 1000) / 1000 : 0
    const topNodes = [...memberIds]
      .sort((a, b) => (linkMap.get(b) ?? 0) - (linkMap.get(a) ?? 0) || a.localeCompare(b))
      .slice(0, 3)
      .map((id) => labelMap.get(id) ?? id)

    communities.push({
      id: newId,
      nodeCount: n,
      cohesion,
      meanIntraDegree,
      topNodes,
      nodeIds: memberIds,
    })
  })

  return { assignments, communities }
}

/** 识别惊喜连接（跨社区 +3、远距跨类型 +2、边缘连 Hub +2、弱连接 +1）。 */
export function findSurprisingConnections(
  nodes: readonly WikiGraphNode[],
  edges: readonly WikiGraphEdge[],
  limit = 6,
): SurprisingConnection[] {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]))
  const maxDegree = Math.max(...nodes.map((n) => n.linkCount), 1)
  const scored: SurprisingConnection[] = []

  for (const edge of edges) {
    const source = nodeMap.get(edge.source)
    const target = nodeMap.get(edge.target)
    if (!source || !target) continue
    if (STRUCTURAL_SLUGS.has(source.slug) || STRUCTURAL_SLUGS.has(target.slug)) continue

    let score = 0
    const reasons: string[] = []

    if (source.community !== target.community) {
      score += 3
      reasons.push('跨社区连接')
    }
    if (source.type !== target.type) {
      const pair = `${source.type}-${target.type}`
      if (DISTANT_TYPE_PAIRS.has(pair)) {
        score += 2
        reasons.push(`跨类型连接（${source.type} ↔ ${target.type}）`)
      } else {
        score += 1
        reasons.push('不同页面类型')
      }
    }
    const minDeg = Math.min(source.linkCount, target.linkCount)
    const maxDeg = Math.max(source.linkCount, target.linkCount)
    if (minDeg <= 2 && maxDeg >= maxDegree * 0.5 && maxDeg >= 3) {
      score += 2
      reasons.push('边缘节点连接核心枢纽')
    }
    if (edge.weight > 0 && edge.weight < 2.5) {
      score += 1
      reasons.push('隐性弱关联')
    }

    if (score >= 3 && reasons.length > 0) {
      const key = [source.id, target.id].sort().join(':::')
      scored.push({ source, target, score, reasons, key })
    }
  }

  scored.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
  return scored.slice(0, limit)
}

/** 识别知识缺口：孤立页、稀疏社区、桥接枢纽，并生成定向研究种子词。 */
export function detectKnowledgeGaps(
  nodes: readonly WikiGraphNode[],
  edges: readonly WikiGraphEdge[],
  communities: readonly WikiCommunityInfo[],
  limit = 8,
): KnowledgeGap[] {
  const gaps: KnowledgeGap[] = []
  const nodeMap = new Map(nodes.map((n) => [n.id, n]))

  // 1) 孤立节点（degree <= 1）
  const isolated = nodes
    .filter((n) => !STRUCTURAL_SLUGS.has(n.slug) && n.linkCount <= 1)
    .sort((a, b) => a.linkCount - b.linkCount || a.label.localeCompare(b.label))
  for (const node of isolated.slice(0, 4)) {
    gaps.push({
      type: 'isolated-node',
      title: `孤立页：${node.label}`,
      description: `「${node.label}」目前仅有 ${node.linkCount} 条关联边，与主知识网脱节。`,
      nodeIds: [node.id],
      suggestion: '补充上下文资料或执行双链补全，将其接入相关实体与概念。',
      researchSeed: { term: node.label, context: node.summary.slice(0, 80) },
    })
  }

  // 2) 稀疏社区（>= 3 个节点且平均内部度 < 2 或内聚度 < 0.15）
  for (const comm of communities) {
    if (comm.nodeCount < 3) continue
    if (comm.meanIntraDegree >= 2 && comm.cohesion >= 0.15) continue
    const rep = comm.topNodes[0] ?? `社区 #${comm.id}`
    const ctx = comm.topNodes.slice(1, 3).join(' ')
    gaps.push({
      type: 'sparse-community',
      title: `稀疏知识集群：${rep}`,
      description: `包含 ${comm.nodeCount} 个页面，但内部平均度数仅 ${comm.meanIntraDegree.toFixed(2)}（内聚度 ${comm.cohesion.toFixed(2)}）。`,
      nodeIds: comm.nodeIds,
      suggestion: '建议生成一篇跨资料综合页（synthesis）或对比页（comparison）串联该集群。',
      researchSeed: { term: rep, context: ctx },
    })
  }

  // 3) 桥接节点（连接 >= 3 个不同社区的关键枢纽）
  const touchedComms = new Map<string, Set<number>>()
  for (const edge of edges) {
    const a = nodeMap.get(edge.source)
    const b = nodeMap.get(edge.target)
    if (!a || !b) continue
    const setA = touchedComms.get(a.id) ?? new Set([a.community])
    setA.add(b.community)
    touchedComms.set(a.id, setA)
    const setB = touchedComms.get(b.id) ?? new Set([b.community])
    setB.add(a.community)
    touchedComms.set(b.id, setB)
  }
  const bridges = [...touchedComms.entries()]
    .filter(([id, set]) => set.size >= 3 && !STRUCTURAL_SLUGS.has(id))
    .sort((a, b) => b[1].size - a[1].size)
  for (const [id, set] of bridges.slice(0, 3)) {
    const node = nodeMap.get(id)
    if (!node) continue
    gaps.push({
      type: 'bridge-node',
      title: `关键桥接节点：${node.label}`,
      description: `横跨 ${set.size} 个知识社区，是不同主题之间的核心枢纽。`,
      nodeIds: [node.id],
      suggestion: '值得围绕该节点发起深度研究或整理专题综述，巩固跨领域连接。',
      researchSeed: { term: node.label, context: node.tags.slice(0, 3).join(' ') },
    })
  }

  return gaps.slice(0, limit)
}

/**
 * 主入口：从 WikiPageRecord[] 自动抽取完整的关系图、社区与洞察。
 */
export function buildWikiKnowledgeGraph(
  pages: readonly WikiPageRecord[],
  options: {
    externalRelations?: readonly ExternalRelationInput[]
    includeCoSourceEdges?: boolean
  } = {},
): WikiGraphSnapshot {
  const activePages = pages.filter((p) => !STRUCTURAL_SLUGS.has(p.slug))
  const targetIndex = buildTargetIndex(activePages)

  interface WorkingNode {
    page: WikiPageRecord
    type: string
    label: string
    sources: Set<string>
    tags: string[]
    outLinks: Set<string>
    inLinks: Set<string>
    neighbors: Set<string>
    edgeKinds: Map<string, WikiGraphEdge['kind']>
  }

  const working = new Map<string, WorkingNode>()
  for (const page of activePages) {
    const fm = extractWikiFrontmatter(page.contentMd)
    const hasExplicitType = /^type:\s*\S+/m.test(page.contentMd)
    let resolvedType = fm.type || 'concept'
    if (!hasExplicitType) {
      const hashType = /^cot-v\d+:([a-z0-9_-]+)$/i.exec(page.promptHash ?? '')?.[1]?.toLowerCase()
      if (hashType) resolvedType = hashType
      else if (page.promptHash?.startsWith('answer-archive') || page.slug.startsWith('answer-')) resolvedType = 'query'
      else if (page.slug.startsWith('source-')) resolvedType = 'source'
      else if (page.slug.includes('overview')) resolvedType = 'overview'
    }
    const sources = new Set<string>([
      ...fm.sources,
      ...extractCitationSources(page.citationsJson),
    ])
    working.set(page.slug, {
      page,
      type: resolvedType,
      label: fm.title || page.title || page.slug,
      sources,
      tags: fm.tags,
      outLinks: new Set(),
      inLinks: new Set(),
      neighbors: new Set(),
      edgeKinds: new Map(),
    })
  }

  const unresolved: Array<{ from: string; target: string }> = []
  const unresolvedSeen = new Set<string>()

  const addDirectedLink = (fromSlug: string, rawTarget: string, kind: WikiGraphEdge['kind']): void => {
    const from = working.get(fromSlug)
    if (!from) return
    const resolved = targetIndex.get(rawTarget)
      ?? targetIndex.get(rawTarget.toLowerCase())
      ?? targetIndex.get(rawTarget.toLowerCase().replace(/\s+/g, '-'))
    if (!resolved) {
      const key = `${fromSlug}::${rawTarget}`
      if (!unresolvedSeen.has(key)) {
        unresolvedSeen.add(key)
        unresolved.push({ from: fromSlug, target: rawTarget })
      }
      return
    }
    if (resolved === fromSlug) return
    const to = working.get(resolved)
    if (!to) return
    from.outLinks.add(resolved)
    to.inLinks.add(fromSlug)
    from.neighbors.add(resolved)
    to.neighbors.add(fromSlug)
    if (!from.edgeKinds.has(resolved) || kind === 'wikilink') {
      from.edgeKinds.set(resolved, kind)
    }
  }

  // 1) 正文双链 + Frontmatter related[]
  for (const page of activePages) {
    const fm = extractWikiFrontmatter(page.contentMd)
    for (const target of extractBodyLinks(page.contentMd)) {
      addDirectedLink(page.slug, target, 'wikilink')
    }
    for (const rel of fm.related) {
      addDirectedLink(page.slug, rel, 'related')
    }
  }

  // 2) 外部关系（如 knowledge_note_references）
  for (const rel of options.externalRelations ?? []) {
    addDirectedLink(rel.fromSlug, rel.toSlug, rel.kind ?? 'note_ref')
  }

  // 3) 生成无向加权边（包含显式边 + 可选共源隐性边）
  const edgeMap = new Map<string, WikiGraphEdge>()
  const degreeOf = (slug: string): number => working.get(slug)?.neighbors.size ?? 0
  const nodeList = [...working.values()]

  const upsertPair = (a: WorkingNode, b: WorkingNode, kind: WikiGraphEdge['kind']): void => {
    const [u, v] = a.page.slug < b.page.slug ? [a, b] : [b, a]
    const key = `${u.page.slug}:::${v.page.slug}`
    if (edgeMap.has(key)) return
    const rel = computePairRelevance(
      { slug: u.page.slug, type: u.type, sources: u.sources, neighbors: u.neighbors },
      { slug: v.page.slug, type: v.type, sources: v.sources, neighbors: v.neighbors },
      degreeOf,
    )
    if (rel.total <= 0) return
    edgeMap.set(key, {
      source: u.page.slug,
      target: v.page.slug,
      weight: rel.total,
      signals: rel.signals,
      kind,
    })
  }

  for (const node of nodeList) {
    for (const targetSlug of node.outLinks) {
      const target = working.get(targetSlug)
      if (!target) continue
      upsertPair(node, target, node.edgeKinds.get(targetSlug) ?? 'wikilink')
    }
  }

  // 隐性共源边：通过倒排 source -> slugs 避免 O(N^2) 扫描
  if (options.includeCoSourceEdges !== false) {
    const bySource = new Map<string, WorkingNode[]>()
    for (const node of nodeList) {
      for (const src of node.sources) {
        const list = bySource.get(src) ?? []
        list.push(node)
        bySource.set(src, list)
      }
    }
    for (const group of bySource.values()) {
      // 单个超大源最多连接前 25 个页面，避免产生全连接噪声团
      const capped = group.slice(0, 25)
      for (let i = 0; i < capped.length; i += 1) {
        for (let j = i + 1; j < capped.length; j += 1) {
          upsertPair(capped[i]!, capped[j]!, 'co_source')
        }
      }
    }
  }

  const edges = [...edgeMap.values()].sort((a, b) => b.weight - a.weight)

  // 更新最终度数（包含共源边）
  const degCount = new Map<string, number>()
  for (const edge of edges) {
    degCount.set(edge.source, (degCount.get(edge.source) ?? 0) + 1)
    degCount.set(edge.target, (degCount.get(edge.target) ?? 0) + 1)
  }

  const rawNodes = nodeList.map((n) => ({
    id: n.page.slug,
    label: n.label,
    linkCount: degCount.get(n.page.slug) ?? 0,
  }))
  const { assignments, communities } = detectLouvainCommunities(rawNodes, edges)

  const nodes: WikiGraphNode[] = nodeList.map((n) => ({
    id: n.page.slug,
    slug: n.page.slug,
    kbId: n.page.kbId,
    label: n.label,
    type: n.type,
    summary: n.page.summary,
    status: n.page.status,
    sources: [...n.sources],
    tags: n.tags,
    linkCount: degCount.get(n.page.slug) ?? 0,
    inDegree: n.inLinks.size,
    outDegree: n.outLinks.size,
    community: assignments.get(n.page.slug) ?? 0,
  }))

  const surprisingConnections = findSurprisingConnections(nodes, edges)
  const knowledgeGaps = detectKnowledgeGaps(nodes, edges, communities)

  return {
    nodes,
    edges,
    unresolved,
    communities,
    surprisingConnections,
    knowledgeGaps,
  }
}

/**
 * 2 跳衰减图谱扩展：给定种子页面及初始分，返回按相关性排序的扩展关联页。
 */
export function expandWikiGraphFromSeeds(
  graph: Pick<WikiGraphSnapshot, 'edges'>,
  seeds: readonly { slug: string; score: number }[],
  options: { limit?: number; hop1Decay?: number; hop2Decay?: number } = {},
): GraphExpansionHit[] {
  const limit = options.limit ?? 5
  const hop1Decay = options.hop1Decay ?? 0.65
  const hop2Decay = options.hop2Decay ?? 0.35
  if (seeds.length === 0 || graph.edges.length === 0 || limit <= 0) return []

  const adj = new Map<string, Array<{ target: string; weight: number }>>()
  for (const edge of graph.edges) {
    const a = adj.get(edge.source) ?? []
    a.push({ target: edge.target, weight: edge.weight })
    adj.set(edge.source, a)
    const b = adj.get(edge.target) ?? []
    b.push({ target: edge.source, weight: edge.weight })
    adj.set(edge.target, b)
  }

  const seedSet = new Set(seeds.map((s) => s.slug))
  const best = new Map<string, GraphExpansionHit>()

  const consider = (slug: string, score: number, hop: 1 | 2, via: string): void => {
    if (seedSet.has(slug) || score <= 0) return
    const prev = best.get(slug)
    if (!prev || score > prev.score) {
      best.set(slug, { slug, score: Math.round(score * 1000) / 1000, hop, via })
    }
  }

  for (const seed of seeds) {
    const hop1List = adj.get(seed.slug) ?? []
    for (const n1 of hop1List) {
      // 边权归一化到 [0.2, 1.0] 避免单条高权边压过直接命中
      const normW1 = Math.min(1, Math.max(0.2, n1.weight / 8))
      const score1 = seed.score * hop1Decay * normW1
      consider(n1.target, score1, 1, seed.slug)

      const hop2List = adj.get(n1.target) ?? []
      for (const n2 of hop2List) {
        if (n2.target === seed.slug) continue
        const normW2 = Math.min(1, Math.max(0.2, n2.weight / 8))
        const score2 = seed.score * hop2Decay * normW1 * normW2
        consider(n2.target, score2, 2, n1.target)
      }
    }
  }

  return [...best.values()]
    .sort((a, b) => b.score - a.score || a.slug.localeCompare(b.slug))
    .slice(0, limit)
}
