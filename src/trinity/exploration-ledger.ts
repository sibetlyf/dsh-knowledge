/**
 * 会话级渐进探索账本（SessionExplorationLedger）：
 *  · 内存中按 sessionId 追踪已激活专家、已查关键词、已读文档/Wiki/记忆的章节与版本号；
 *  · 当模型重复读取未变更的章节时，折叠为 ~35 Token 指针回执，避免反复查文件与 Token 浪费；
 *  · 给搜索结果标注 unread / partial_read / fully_read 并按未读优先排序；
 *  · 所有输出仅发生在新的 tool_result 尾部（严格 Append-Only），绝不破坏 DSH KV Cache。
 */

export interface ReadReceipt {
  alreadyRead: boolean
  readAtTurn: number
  version: number
  digest: string
}

interface AnchorEntry {
  version: number
  sections: Set<string>
  digest: string
  lastTurn: number
}

interface SessionLedgerState {
  activatedExperts: Set<string>
  searchedQueries: Map<string, { turn: number; hitIds: string[] }>
  readAnchors: Map<string, AnchorEntry>
  updatedAt: number
}

const MAX_TRACKED_SESSIONS = 128

export class SessionExplorationLedger {
  private readonly sessions = new Map<string, SessionLedgerState>()

  private stateOf(sessionId: string): SessionLedgerState {
    let state = this.sessions.get(sessionId)
    if (!state) {
      if (this.sessions.size >= MAX_TRACKED_SESSIONS) {
        let oldestKey: string | undefined
        let oldestTime = Infinity
        for (const [k, v] of this.sessions) {
          if (v.updatedAt < oldestTime) { oldestTime = v.updatedAt; oldestKey = k }
        }
        if (oldestKey) this.sessions.delete(oldestKey)
      }
      state = {
        activatedExperts: new Set(),
        searchedQueries: new Map(),
        readAnchors: new Map(),
        updatedAt: Date.now(),
      }
      this.sessions.set(sessionId, state)
    }
    state.updatedAt = Date.now()
    return state
  }

  markExpertActivated(sessionId: string, expertId: string): boolean {
    const state = this.stateOf(sessionId)
    const isNew = !state.activatedExperts.has(expertId)
    state.activatedExperts.add(expertId)
    return isNew
  }

  /**
   * 检查是否已读过同一版本与同一章节；未读或 force=true 时登记本次读取。
   */
  checkOrRecordRead(params: {
    sessionId: string
    resourceId: string
    sectionKey?: string
    version: number
    turn: number
    digest: string
    force?: boolean
  }): ReadReceipt {
    const state = this.stateOf(params.sessionId)
    const section = params.sectionKey?.trim() || '__full__'
    const prev = state.readAnchors.get(params.resourceId)

    if (!params.force && prev && prev.version === params.version && (prev.sections.has(section) || prev.sections.has('__full__'))) {
      return {
        alreadyRead: true,
        readAtTurn: prev.lastTurn,
        version: prev.version,
        digest: prev.digest,
      }
    }

    if (!prev || prev.version !== params.version) {
      state.readAnchors.set(params.resourceId, {
        version: params.version,
        sections: new Set([section]),
        digest: params.digest.slice(0, 140),
        lastTurn: params.turn,
      })
    } else {
      prev.sections.add(section)
      prev.lastTurn = params.turn
      if (params.digest.length > prev.digest.length) prev.digest = params.digest.slice(0, 140)
    }

    return { alreadyRead: false, readAtTurn: params.turn, version: params.version, digest: params.digest.slice(0, 140) }
  }

  /** 给搜索结果标注已读状态，并将未读的高相关条目排到前面 */
  annotateSearchHits<T extends { id: string }>(
    sessionId: string,
    query: string,
    turn: number,
    hits: readonly T[],
  ): Array<T & { explorationState: 'unread' | 'partial_read' | 'fully_read' }> {
    const state = this.stateOf(sessionId)
    const normQuery = query.trim().toLowerCase()
    if (normQuery.length > 0) {
      state.searchedQueries.set(normQuery, { turn, hitIds: hits.map(h => h.id) })
    }
    const annotated = hits.map(hit => {
      const anchor = state.readAnchors.get(hit.id)
      const explorationState: 'unread' | 'partial_read' | 'fully_read' = !anchor
        ? 'unread'
        : anchor.sections.has('__full__')
          ? 'fully_read'
          : 'partial_read'
      return { ...hit, explorationState }
    })
    // 稳定排序：未读 > 部分已读 > 已全读
    const rank = { unread: 0, partial_read: 1, fully_read: 2 } as const
    return annotated.sort((a, b) => rank[a.explorationState] - rank[b.explorationState])
  }

  snapshot(sessionId: string): {
    activatedExperts: string[]
    searchedQueries: Array<{ query: string; turn: number; hitCount: number }>
    readResources: Array<{ resourceId: string; version: number; sections: string[]; lastTurn: number; digest: string }>
  } {
    const state = this.sessions.get(sessionId)
    if (!state) return { activatedExperts: [], searchedQueries: [], readResources: [] }
    return {
      activatedExperts: [...state.activatedExperts],
      searchedQueries: [...state.searchedQueries.entries()].map(([query, info]) => ({
        query,
        turn: info.turn,
        hitCount: info.hitIds.length,
      })),
      readResources: [...state.readAnchors.entries()].map(([resourceId, info]) => ({
        resourceId,
        version: info.version,
        sections: [...info.sections],
        lastTurn: info.lastTurn,
        digest: info.digest,
      })),
    }
  }
}
