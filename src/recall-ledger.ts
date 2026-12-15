/**
 * 会话内跨轮去重账本：同一会话里已经返回过的同一文档版本 + 同一段落，
 * 再次被检索命中时不再重复倾倒正文，只给出引用与句柄，避免上下文重复膨胀。
 */
const DEFAULT_MAX_KEYS = 4000

export interface LedgerHit {
  entry: { id: string; version: number }
  passage?: { startLine: number; endLine: number } | undefined
}

export function recallHitKey(hit: LedgerHit): string {
  const start = hit.passage?.startLine ?? 0
  const end = hit.passage?.endLine ?? 0
  return `${hit.entry.id}@${hit.entry.version}:${start}-${end}`
}

export class RecallLedger {
  private readonly sessions = new Map<string, Map<string, number>>()

  constructor(private readonly maxKeys = DEFAULT_MAX_KEYS) {}

  /** 把命中的 key 分成「本会话首次返回」与「已返回过」两组（不修改账本）。 */
  partition(sessionId: string, keys: readonly string[]): { fresh: string[]; duplicates: string[] } {
    const seen = this.sessions.get(sessionId)
    const fresh: string[] = []
    const duplicates: string[] = []
    for (const key of keys) {
      if (seen?.has(key)) duplicates.push(key)
      else fresh.push(key)
    }
    return { fresh, duplicates }
  }

  /** 记录本会话已返回的段落；超出上限时淘汰最旧的键。 */
  mark(sessionId: string, keys: readonly string[]): void {
    let seen = this.sessions.get(sessionId)
    if (seen === undefined) {
      seen = new Map()
      this.sessions.set(sessionId, seen)
    }
    const now = Date.now()
    for (const key of keys) {
      seen.delete(key)
      seen.set(key, now)
    }
    while (seen.size > this.maxKeys) {
      const oldest = seen.keys().next().value
      if (oldest === undefined) break
      seen.delete(oldest)
    }
  }

  reset(sessionId?: string): void {
    if (sessionId === undefined) this.sessions.clear()
    else this.sessions.delete(sessionId)
  }

  size(sessionId: string): number {
    return this.sessions.get(sessionId)?.size ?? 0
  }
}
