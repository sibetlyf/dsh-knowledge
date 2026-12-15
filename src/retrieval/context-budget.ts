/**
 * L0 / L1 / L2 阶梯预算装填与跨轮去重账本（借鉴 OpenViking ContextAssembler）。
 *
 * 解决大知识库场景下上下文窗口迅速被撑爆的两个核心痛点：
 *  1. 阶梯降级装填：高分命中给 L2（完整片段），预算紧张时次高分自动降级给 L1（概览），
 *     边缘命中降级给 L0（一句话摘要），而不是直接丢弃或粗暴截断；
 *  2. 跨轮去重账本（SessionRecallLedger）：同一会话最近 N 轮已完整注入过的文档/Wiki，
 *     后续轮次不再重复全量注入，只保留极简引用锚点，显著节省 Token。
 */

export type ContextTier = 'L2' | 'L1' | 'L0' | 'ref'

export interface TieredContextEntry {
  id: string
  title: string
  score: number
  /** L0 一句话摘要 */
  abstract: string
  /** L1 结构化概览 */
  overview?: string
  /** L2 完整片段/正文 */
  body?: string
}

export interface AssembledContextItem {
  id: string
  title: string
  tier: ContextTier
  text: string
  chars: number
}

export class SessionRecallLedger {
  private readonly records = new Map<string, Map<string, number>>()

  constructor(private readonly dedupTurns = 3) {}

  /** 记录某会话在当前轮次已注入过 L2 正文的条目 ID。 */
  markInjected(sessionId: string, turn: number, ids: readonly string[]): void {
    if (!sessionId || ids.length === 0) return
    let map = this.records.get(sessionId)
    if (!map) {
      map = new Map()
      this.records.set(sessionId, map)
    }
    for (const id of ids) map.set(id, turn)
    // 清理过早的历史记录，控制内存
    for (const [id, lastTurn] of map.entries()) {
      if (turn - lastTurn > this.dedupTurns * 2) map.delete(id)
    }
  }

  /** 判断某条目是否在最近 dedupTurns 轮内已完整注入过。 */
  wasRecentlyInjected(sessionId: string, turn: number, id: string): boolean {
    const lastTurn = this.records.get(sessionId)?.get(id)
    if (lastTurn === undefined) return false
    return turn > lastTurn && turn - lastTurn <= this.dedupTurns
  }

  clearSession(sessionId: string): void {
    this.records.delete(sessionId)
  }
}

/**
 * 按总字符预算将候选条目自动阶梯装填（L2 → L1 → L0 → ref）。
 */
export function assembleTieredContext(
  entries: readonly TieredContextEntry[],
  options: {
    maxChars: number
    sessionId?: string
    turn?: number
    ledger?: SessionRecallLedger
    maxL2Count?: number
  },
): {
  items: AssembledContextItem[]
  rendered: string
  usedChars: number
  dedupedIds: string[]
} {
  const maxChars = Math.max(0, options.maxChars)
  const maxL2 = options.maxL2Count ?? 3
  const items: AssembledContextItem[] = []
  const dedupedIds: string[] = []
  let usedChars = 0
  let l2Used = 0

  for (const entry of entries) {
    if (usedChars >= maxChars) break

    const recentlyInjected = Boolean(
      options.ledger && options.sessionId && options.turn !== undefined
      && options.ledger.wasRecentlyInjected(options.sessionId, options.turn, entry.id),
    )

    if (recentlyInjected) {
      const refLine = `- [已在本会话前文引用] ${entry.title}（${entry.id}）`
      if (usedChars + refLine.length + 1 <= maxChars) {
        items.push({ id: entry.id, title: entry.title, tier: 'ref', text: refLine, chars: refLine.length })
        usedChars += refLine.length + 1
        dedupedIds.push(entry.id)
      }
      continue
    }

    const candidates: Array<{ tier: ContextTier; text: string }> = []
    if (l2Used < maxL2 && entry.body && entry.body.trim().length > 0) {
      candidates.push({ tier: 'L2', text: `### ${entry.title}（${entry.id}）\n${entry.body.trim()}` })
    }
    if (entry.overview && entry.overview.trim().length > 0) {
      candidates.push({ tier: 'L1', text: `- **${entry.title}**（${entry.id}，L1 概览）：${entry.overview.trim()}` })
    }
    if (entry.abstract.trim().length > 0) {
      candidates.push({ tier: 'L0', text: `- **${entry.title}**（${entry.id}，L0 摘要）：${entry.abstract.trim()}` })
    }

    const picked = candidates.find((c) => usedChars + c.text.length + 2 <= maxChars)
    if (!picked) continue
    if (picked.tier === 'L2') l2Used += 1
    items.push({ id: entry.id, title: entry.title, tier: picked.tier, text: picked.text, chars: picked.text.length })
    usedChars += picked.text.length + 2
  }

  if (options.ledger && options.sessionId && options.turn !== undefined) {
    const l2Ids = items.filter((item) => item.tier === 'L2').map((item) => item.id)
    if (l2Ids.length > 0) options.ledger.markInjected(options.sessionId, options.turn, l2Ids)
  }

  return {
    items,
    rendered: items.map((item) => item.text).join('\n\n'),
    usedChars,
    dedupedIds,
  }
}
