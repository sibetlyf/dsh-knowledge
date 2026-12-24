/**
 * 本地自适应混合检索核心算法集（快 · 准 · 全）：
 * 1. 中文预分词 FTS5（bigram + 原词），消除 SQLite unicode61 中文退化为 LIKE 全表扫描；
 * 2. 两级 FTS 查询（严格 AND 优先 → 宽松 OR 补充）；
 * 3. DBSF 分布分数融合（保留置信度断崖，抗极端离群值）；
 * 4. Adaptive-k 动态数量截断（最大断崖 + 相对比例 + 绝对底线 + 缓冲 + 宽上限）；
 * 5. 轻量 Personalized PageRank（局部图谱多跳关联召回）。
 */

const CJK_RUN_RE = /[\u3400-\u9fff]+/gu
const ASCII_TOKEN_RE = /[a-z0-9]+(?:[_\-][a-z0-9]+)*/gu
const TIME_GENERIC_RE = /^(?:19\d\d|20\d\d|今年|去年|明年|本月|上月|下月|本周|上周|今天|昨天|最近|近期|目前|当前|最新)$/u
const EXHAUSTIVE_INTENT_RE = /(?:列出|列举|罗列|汇总|盘点|有哪些|所有(?!权|制|人|格|地|国)|全部|全集|列表|总览|一共|统计|all\s+|list\s+all|every\s+)/iu

const FTS_STOP_WORDS = new Set([
  '的', '了', '在', '是', '我', '有', '和', '就', '不', '人', '都', '一', '一个', '上', '也', '很', '到', '说', '要', '去', '你', '会', '着', '没有', '看', '好', '自己', '这', '那',
  '什么', '怎么', '如何', '为什么', '哪些', '哪里', '一下', '帮我', '请问', '关于', '一下',
  'the', 'is', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'for', 'with', 'by', 'from', 'as', 'it', 'this', 'that', 'are', 'was', 'were', 'be', 'been',
])

/** 将中英文混合文本预分词为空格分隔的 FTS5 词流（中文生成二元组 + 短原词，英文保留小写词）。 */
export function tokenizeForFts(text: string, maxChars = 60_000): string {
  const normalized = String(text ?? '').slice(0, maxChars).toLowerCase()
  if (normalized.trim().length === 0) return ''
  const out: string[] = []
  let cursor = 0
  const tokenRe = /[\u3400-\u9fff]+|[a-z0-9]+(?:[_\-][a-z0-9]+)*/gu
  let match: RegExpExecArray | null
  while ((match = tokenRe.exec(normalized)) !== null) {
    const run = match[0]
    cursor += 1
    if (cursor > 16_000) break
    if (/^[\u3400-\u9fff]/u.test(run)) {
      const chars = [...run]
      if (chars.length === 1) {
        out.push(chars[0]!)
      } else {
        for (let i = 0; i + 1 < chars.length; i += 1) {
          out.push(`${chars[i]}${chars[i + 1]}`)
        }
        // 3–6 字短中文词保留完整词形，提升精确短语命中权
        if (chars.length >= 3 && chars.length <= 6) {
          out.push(run)
        }
      }
    } else if (run.length >= 2 || /[0-9]/.test(run)) {
      out.push(run)
    }
  }
  return out.join(' ')
}

export interface TwoStageFtsQueries {
  /** 严格 AND 查询：要求所有实质词组同时命中（高精度首轮召回） */
  strictAnd: string
  /** 宽松 OR 查询：任意实质词命中即可（用于召回不足时补充） */
  relaxedOr: string
  /** 实质查询词组（已过滤停用词与泛时间词） */
  substantiveGroups: string[][]
}

function escapeFtsTerm(term: string): string {
  return `"${term.replaceAll('"', '""')}"`
}

/** Conservative English inflections; keep short acronyms, compounds and CJK literal. */
const englishVariantCache = new Map<string, readonly string[]>()

export function englishWordVariants(term: string): readonly string[] {
  if (!/^[a-z]{4,}$/u.test(term)) return [term]
  const cached = englishVariantCache.get(term)
  if (cached) return cached
  const variants = new Set([term])
  if (/ies$/u.test(term)) variants.add(`${term.slice(0, -3)}y`)
  if (/es$/u.test(term)) variants.add(term.slice(0, -2))
  if (/s$/u.test(term) && !/(?:ss|us|is)$/u.test(term)) variants.add(term.slice(0, -1))
  if (term.length >= 6 && /(?:ing|ed)$/u.test(term)) {
    const stem = term.replace(/(?:ing|ed)$/u, '')
    if (stem.length >= 3) {
      variants.add(stem)
      variants.add(`${stem}e`)
      if (/([^aeiou])\1$/u.test(stem)) variants.add(stem.slice(0, -1))
    }
  } else if (!/s$/u.test(term)) {
    variants.add(`${term}s`)
    if (/(?:sh|ch|x|z)$/u.test(term)) variants.add(`${term}es`)
    if (/[^aeiou]y$/u.test(term)) variants.add(`${term.slice(0, -1)}ies`)
    variants.add(term.endsWith('e') ? `${term}d` : `${term}ed`)
    variants.add(`${term.endsWith('e') ? term.slice(0, -1) : term}ing`)
  }
  const result = [...variants]
  englishVariantCache.set(term, result)
  if (englishVariantCache.size > 2_000) englishVariantCache.delete(englishVariantCache.keys().next().value!)
  return result
}

/** 为 SQLite FTS5 构建两级查询（严格 AND 优先 + 宽松 OR 补充）。 */
export function buildTwoStageFtsQueries(rawQuery: string): TwoStageFtsQueries {
  const cleaned = String(rawQuery ?? '').trim().toLowerCase()
  if (!cleaned) return { strictAnd: '', relaxedOr: '', substantiveGroups: [] }

  const rawSegments = cleaned
    .split(/[\s,，。！？、；：""''（）()[\]【】|/\\·~～…]+/u)
    .map(s => s.trim())
    .filter(Boolean)

  const substantiveGroups: string[][] = []
  const allTokens = new Set<string>()

  for (const seg of rawSegments) {
    if (FTS_STOP_WORDS.has(seg)) continue
    // 自然语言问句里的“什么是 / 如何 / 帮我…”不应变成必须命中的 bigram。
    const cleanedSeg = seg
      .replace(/^(?:请问|帮我|麻烦)?(?:什么是|什么叫|如何|怎么|怎样|为什么|有哪些|哪些|哪个|哪里|是否|介绍一下|介绍|关于)\s*/u, '')
      .replace(/(?:是什么|有哪些|怎么做|怎么办|如何|怎么)$/u, '')
      .trim()
    if (!cleanedSeg || FTS_STOP_WORDS.has(cleanedSeg)) continue
    const isTime = TIME_GENERIC_RE.test(cleanedSeg)
    const groupTokens = new Set<string>()
    for (const m of cleanedSeg.matchAll(CJK_RUN_RE)) {
      const chars = [...m[0]]
      if (chars.length === 1) {
        if (!FTS_STOP_WORDS.has(chars[0]!)) groupTokens.add(chars[0]!)
      } else {
        for (let i = 0; i + 1 < chars.length; i += 1) {
          groupTokens.add(`${chars[i]}${chars[i + 1]}`)
        }
      }
    }
    for (const m of cleanedSeg.matchAll(ASCII_TOKEN_RE)) {
      const w = m[0]
      if (!FTS_STOP_WORDS.has(w) && (w.length >= 2 || /[0-9]/.test(w))) {
        groupTokens.add(w)
      }
    }
    const list = [...groupTokens].slice(0, 8)
    if (list.length === 0) continue
    for (const t of list) allTokens.add(t)
    if (!isTime) substantiveGroups.push(list)
  }

  // 若全是时间词（如只搜「2026」），允许其作为唯一查询组
  if (substantiveGroups.length === 0 && allTokens.size > 0) {
    substantiveGroups.push([...allTokens].slice(0, 6))
  }

  // 严格 AND：每个实质词组内用 AND（确保完整中文词组全部 bigram 命中），词组间用 AND；最多取前 6 组避免 FTS5 过长
  const strictGroups = substantiveGroups.slice(0, 6).map(group => {
    const terms = group.slice(0, 4).map(token => {
      const variants = englishWordVariants(token).map(escapeFtsTerm)
      return variants.length === 1 ? variants[0]! : `(${variants.join(' OR ')})`
    })
    return terms.length === 1 ? terms[0]! : `(${terms.join(' AND ')})`
  })
  const strictAnd = strictGroups.join(' AND ')

  // 宽松 OR：所有 token 用 OR 拼接（上限 24 个 token）
  const relaxedOr = [...new Set([...allTokens].slice(0, 24).flatMap(englishWordVariants))].map(escapeFtsTerm).join(' OR ')

  return { strictAnd, relaxedOr, substantiveGroups }
}

/** 判断查询是否属于汇总 / 盘点 / 全量列举意图。 */
export function isExhaustiveQuery(query: string): boolean {
  return EXHAUSTIVE_INTENT_RE.test(String(query ?? '').trim())
}

/**
 * 去掉“列出所有 / 有哪些 / 汇总盘点”等检索意图词，只留下真正的检索主题。
 * 否则这些词会被当成必须命中的实质关键词，导致「列出所有 PPT 模板」查出 0 条。
 */
export function stripExhaustiveIntent(query: string): string {
  return String(query ?? '')
    .replace(/(?:列出所有|列举所有|罗列所有|汇总所有|盘点所有|所有关于|所有(?!权|制|人|格|地|国)|全部|有哪些|全集|列表|总览|一共|列出|列举|罗列|汇总|盘点|统计|all\s+|list\s+all|every\s+)/giu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,，。:：、;；]+|[\s,，。:：、;；]+$/g, '')
    .trim()
}

/**
 * DBSF（Distribution-Based Score Fusion）：
 * 按均值 ± 3σ 将多路分数映射到 [0, 1] 后加权求和，
 * 既抗极端离群值，又保留置信度断崖（供 Adaptive-k 截断使用）。
 */
export function normalizeScoresDbsf(scores: readonly number[]): number[] {
  if (scores.length === 0) return []
  if (scores.length === 1) return [scores[0]! > 0 ? 1 : 0]
  let sum = 0
  for (const s of scores) sum += s
  const mean = sum / scores.length
  let varSum = 0
  for (const s of scores) {
    const d = s - mean
    varSum += d * d
  }
  const std = Math.sqrt(varSum / scores.length)
  if (std < 1e-9) {
    return scores.map(s => (s > 0 ? 1 : 0))
  }
  const low = mean - 3 * std
  const span = 6 * std
  return scores.map(s => Math.max(0, Math.min(1, (s - low) / span)))
}

export interface DbsfChannelInput<T> {
  weight: number
  items: readonly T[]
  getId: (item: T) => string
  getScore: (item: T) => number
}

export function fuseChannelsDbsf<T>(channels: readonly DbsfChannelInput<T>[]): Map<string, number> {
  const fused = new Map<string, number>()
  let totalWeight = 0
  for (const ch of channels) {
    if (ch.items.length === 0 || ch.weight <= 0) continue
    totalWeight += ch.weight
    const rawScores = ch.items.map(ch.getScore)
    const normed = normalizeScoresDbsf(rawScores)
    for (let i = 0; i < ch.items.length; i += 1) {
      const id = ch.getId(ch.items[i]!)
      fused.set(id, (fused.get(id) ?? 0) + ch.weight * normed[i]!)
    }
  }
  if (totalWeight > 0 && Math.abs(totalWeight - 1) > 1e-6) {
    for (const [id, score] of fused.entries()) {
      fused.set(id, score / totalWeight)
    }
  }
  return fused
}

export interface AdaptiveCutoffOptions {
  /** 绝对最低分底线（低于该分一律淘汰，防全库无关时硬凑结果） */
  minAbsoluteScore?: number
  /** 相对第 1 名的最低比例（默认 0.42） */
  minRelativeRatio?: number
  /** 至少保留的条数（当至少有 1 条过绝对底线时，默认 1） */
  minKeep?: number
  /** 最大安全上限（防止极端情况撑爆上下文，默认 25） */
  maxKeep?: number
  /** 最大断崖后的安全缓冲条数（默认 1，防止次相关证据刚好落在断崖后 1 位被切掉） */
  buffer?: number
  /** 判定为有效断崖的最小相邻跌幅（相对于 top1 的比例，默认 0.18） */
  minDropRatio?: number
}

export interface AdaptiveCutoffResult<T> {
  items: T[]
  cutoffReason: 'empty' | 'below_floor' | 'score_gap' | 'relative_ratio' | 'all_qualified' | 'max_cap'
  topScore: number
  totalQualified: number
}

/**
 * Adaptive-k 动态数量截断（Score Gap 最大断崖 + 相对比例 + 绝对底线 + 安全缓冲）：
 * 1. 先按绝对底线和相对比例（top1 * minRelativeRatio）过滤明显噪音；
 * 2. 若过线条数 <= 3，直接全返（不多砍、不硬凑）；
 * 3. 否则在过线序列上寻找最大相邻得分断崖 argmax(s_i - s_{i+1})：
 *    - 若最大跌幅 >= top1 * minDropRatio，则在断崖处 + buffer 截断；
 *    - 否则说明这一批文档相关度都很接近（如多篇同主题文档），全部保留至 maxKeep！
 */
export function adaptiveCutoff<T>(
  sortedItems: readonly T[],
  getScore: (item: T) => number,
  options: AdaptiveCutoffOptions = {},
): AdaptiveCutoffResult<T> {
  if (sortedItems.length === 0) {
    return { items: [], cutoffReason: 'empty', topScore: 0, totalQualified: 0 }
  }
  const minAbs = options.minAbsoluteScore ?? 0.2
  const minRel = options.minRelativeRatio ?? 0.42
  const minKeep = Math.max(1, options.minKeep ?? 1)
  const maxKeep = Math.max(minKeep, options.maxKeep ?? 25)
  const buffer = Math.max(0, options.buffer ?? 1)
  const minDropRatio = options.minDropRatio ?? 0.18

  const topScore = getScore(sortedItems[0]!)
  if (!Number.isFinite(topScore) || topScore < minAbs) {
    return { items: [], cutoffReason: 'below_floor', topScore: Number.isFinite(topScore) ? topScore : 0, totalQualified: 0 }
  }

  const floor = Math.max(minAbs, topScore * minRel)
  const qualified: T[] = []
  for (const item of sortedItems) {
    const s = getScore(item)
    if (Number.isFinite(s) && s >= floor) qualified.push(item)
  }

  if (qualified.length === 0) {
    return { items: sortedItems.slice(0, minKeep), cutoffReason: 'relative_ratio', topScore, totalQualified: minKeep }
  }

  if (qualified.length <= 3) {
    return {
      items: qualified.slice(0, maxKeep),
      cutoffReason: qualified.length < sortedItems.length ? 'relative_ratio' : 'all_qualified',
      topScore,
      totalQualified: qualified.length,
    }
  }

  // 在有效候选区间内搜索最大相邻得分断崖（跳过最后一条无后继）
  const scanLimit = Math.min(qualified.length - 1, maxKeep)
  let bestGapIndex = -1
  let bestGap = 0
  for (let i = 0; i < scanLimit; i += 1) {
    const gap = getScore(qualified[i]!) - getScore(qualified[i + 1]!)
    if (gap > bestGap) {
      bestGap = gap
      bestGapIndex = i
    }
  }

  if (bestGapIndex >= 0 && bestGap >= topScore * minDropRatio) {
    const cutCount = Math.min(qualified.length, maxKeep, Math.max(minKeep, bestGapIndex + 1 + buffer))
    return {
      items: qualified.slice(0, cutCount),
      cutoffReason: 'score_gap',
      topScore,
      totalQualified: qualified.length,
    }
  }

  if (qualified.length > maxKeep) {
    return {
      items: qualified.slice(0, maxKeep),
      cutoffReason: 'max_cap',
      topScore,
      totalQualified: qualified.length,
    }
  }

  return {
    items: qualified,
    cutoffReason: qualified.length < sortedItems.length ? 'relative_ratio' : 'all_qualified',
    topScore,
    totalQualified: qualified.length,
  }
}

export interface PprHit {
  id: string
  score: number
  /** 最强传播路径上的来源种子 ID */
  viaSeedId: string
  /** 1 表示直接邻居，2 表示 2 跳多跳可达 */
  hop: 1 | 2
}

/**
 * 轻量 Personalized PageRank（HippoRAG 思路）：
 * 在本地内存邻接表上从种子节点做 12 步阻尼迭代（α=0.85），
 * 同时发现强 1 跳和强 2 跳多跳关联页，千级节点耗时 < 2ms。
 */
export function runPersonalizedPageRank(
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
  seeds: ReadonlyArray<{ id: string; weight: number }>,
  options: { damping?: number; iterations?: number; limit?: number } = {},
): PprHit[] {
  if (seeds.length === 0 || adjacency.size === 0) return []
  const damping = options.damping ?? 0.85
  const iterations = Math.max(4, Math.min(25, options.iterations ?? 12))
  const limit = Math.max(1, options.limit ?? 10)

  const seedMap = new Map<string, number>()
  let seedSum = 0
  for (const s of seeds) {
    if (!adjacency.has(s.id) || !(s.weight > 0)) continue
    seedMap.set(s.id, (seedMap.get(s.id) ?? 0) + s.weight)
    seedSum += s.weight
  }
  if (seedSum <= 0) return []

  // 归一化个性化重启向量
  const teleport = new Map<string, number>()
  for (const [id, w] of seedMap.entries()) teleport.set(id, w / seedSum)

  // 只在种子 2 跳局部子图内迭代，确保在大图上也是亚毫秒级
  const localNodes = new Set<string>(seedMap.keys())
  const hop1From = new Map<string, { seedId: string; weight: number }>()
  for (const [seedId, w] of teleport.entries()) {
    for (const nb of adjacency.get(seedId) ?? []) {
      localNodes.add(nb)
      if (!seedMap.has(nb)) {
        const prev = hop1From.get(nb)
        if (!prev || w > prev.weight) hop1From.set(nb, { seedId, weight: w })
      }
    }
  }
  const hop2From = new Map<string, { seedId: string; weight: number }>()
  for (const [nb1, info] of hop1From.entries()) {
    for (const nb2 of adjacency.get(nb1) ?? []) {
      localNodes.add(nb2)
      if (!seedMap.has(nb2) && !hop1From.has(nb2)) {
        const prev = hop2From.get(nb2)
        if (!prev || info.weight > prev.weight) hop2From.set(nb2, info)
      }
    }
  }

  let ranks = new Map<string, number>()
  for (const id of localNodes) ranks.set(id, teleport.get(id) ?? 0)

  for (let iter = 0; iter < iterations; iter += 1) {
    const next = new Map<string, number>()
    for (const id of localNodes) {
      next.set(id, (1 - damping) * (teleport.get(id) ?? 0))
    }
    for (const [node, rank] of ranks.entries()) {
      if (rank <= 0) continue
      const neighbors = adjacency.get(node)
      if (!neighbors || neighbors.size === 0) continue
      let deg = 0
      for (const nb of neighbors) if (localNodes.has(nb)) deg += 1
      if (deg === 0) continue
      const share = (damping * rank) / deg
      for (const nb of neighbors) {
        if (!localNodes.has(nb)) continue
        next.set(nb, (next.get(nb) ?? 0) + share)
      }
    }
    ranks = next
  }

  const results: PprHit[] = []
  for (const [id, score] of ranks.entries()) {
    if (seedMap.has(id) || score <= 1e-6) continue
    const h1 = hop1From.get(id)
    const h2 = hop2From.get(id)
    const via = h1 ?? h2
    if (!via) continue
    results.push({
      id,
      score,
      viaSeedId: via.seedId,
      hop: h1 ? 1 : 2,
    })
  }
  results.sort((a, b) => (b.score - a.score) || a.id.localeCompare(b.id))
  return results.slice(0, limit)
}
