/**
 * OpenViking 可选 Sidecar 适配器（零强依赖、严格权限子树过滤、100% fail-open 降级）。
 *
 * 设计红线：
 *  · SQLite / Cloud 仍是 dsh-knowledge 的唯一权威事实源；
 *  · OpenViking 仅作为可选派生加速层（Dense/Sparse 混合向量 + Rerank + L0/L1 语义摘要 + 长期记忆）；
 *  · 所有检索请求必须把 dsh-knowledge 的 mountedBaseIds 映射为 `viking://resources/base-<id>` 目录过滤，
 *    利用 OpenViking C++ dir_index 保证物理权限隔离；
 *  · 任何网络超时、服务未启动或错误均 fail-open，绝不阻塞本地 FTS5 与确定性 HierarchyIndex。
 */

export interface OpenVikingConfig {
  enabled: boolean
  baseUrl: string
  apiKey?: string
  timeoutMs?: number
  mode?: 'quick' | 'thinking'
}

export interface OpenVikingSearchHit {
  uri: string
  baseId?: string
  slugOrId: string
  level: 0 | 1 | 2
  abstract: string
  score: number
  contextType: 'resource' | 'memory' | 'skill'
}

export interface HybridRecallCandidate {
  id: string
  title: string
  score: number
  source: 'fts' | 'openviking' | 'graph'
  abstract?: string
  overview?: string
  body?: string
}

export function resolveOpenVikingConfigFromEnv(override?: Partial<OpenVikingConfig>): OpenVikingConfig {
  const envUrl = (process.env.OPENVIKING_URL ?? '').trim().replace(/\/+$/, '')
  const envKey = (process.env.OPENVIKING_API_KEY ?? '').trim()
  const baseUrl = (override?.baseUrl ?? envUrl).trim().replace(/\/+$/, '')
  const enabled = override?.enabled ?? baseUrl.length > 0
  return {
    enabled: enabled && baseUrl.length > 0,
    baseUrl,
    ...(override?.apiKey ?? envKey ? { apiKey: override?.apiKey ?? envKey } : {}),
    timeoutMs: override?.timeoutMs ?? 2500,
    mode: override?.mode ?? 'thinking',
  }
}

export function baseResourceUri(baseId: string): string {
  const safe = baseId.replace(/[^a-zA-Z0-9._-]/g, '_')
  return `viking://resources/base-${safe}`
}

export function wikiResourceUri(baseId: string, slug: string): string {
  const safeSlug = slug.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]/g, '_')
  return `${baseResourceUri(baseId)}/wiki/${safeSlug}.md`
}

export class OpenVikingRetrievalAdapter {
  private readonly config: OpenVikingConfig
  private readonly fetchImpl: typeof fetch

  constructor(config?: Partial<OpenVikingConfig>, fetchImpl: typeof fetch = fetch) {
    this.config = resolveOpenVikingConfigFromEnv(config)
    this.fetchImpl = fetchImpl
  }

  isEnabled(): boolean {
    return this.config.enabled && this.config.baseUrl.length > 0
  }

  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      ...(this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : {}),
    }
  }

  private async requestJson<T>(
    path: string,
    init: { method: 'GET' | 'POST'; body?: unknown; signal?: AbortSignal },
  ): Promise<T | undefined> {
    if (!this.isEnabled()) return undefined
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs ?? 2500)
    const onOuterAbort = () => controller.abort()
    init.signal?.addEventListener('abort', onOuterAbort, { once: true })
    try {
      const response = await this.fetchImpl(`${this.config.baseUrl}${path}`, {
        method: init.method,
        headers: this.headers(),
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: controller.signal,
      })
      if (!response.ok) return undefined
      return (await response.json()) as T
    } catch {
      return undefined
    } finally {
      clearTimeout(timer)
      init.signal?.removeEventListener('abort', onOuterAbort)
    }
  }

  /** 健康检查（用于设置页状态展示）。 */
  async health(signal?: AbortSignal): Promise<{ ok: boolean; status: string }> {
    if (!this.isEnabled()) return { ok: false, status: 'disabled' }
    const res = await this.requestJson<Record<string, unknown>>('/health', { method: 'GET', ...(signal ? { signal } : {}) })
    return res ? { ok: true, status: 'connected' } : { ok: false, status: 'unreachable' }
  }

  /**
   * 权限隔离的混合向量检索：仅在 mountedBaseIds 对应的 viking:// 子树内检索。
   * 失败或未启用时返回空数组（fail-open）。
   */
  async searchMounted(input: {
    query: string
    mountedBaseIds: readonly string[]
    limit?: number
    level?: Array<0 | 1 | 2>
    signal?: AbortSignal
  }): Promise<OpenVikingSearchHit[]> {
    if (!this.isEnabled() || input.mountedBaseIds.length === 0 || !input.query.trim()) return []
    const targetDirectories = [...new Set(input.mountedBaseIds)].map(baseResourceUri)
    const payload = {
      query: input.query,
      target_directories: targetDirectories,
      limit: Math.max(1, Math.min(input.limit ?? 8, 30)),
      mode: this.config.mode ?? 'thinking',
      ...(input.level ? { level: input.level } : {}),
    }
    const raw = await this.requestJson<{
      matched_contexts?: Array<{
        uri?: string
        level?: number
        abstract?: string
        score?: number
        context_type?: string
      }>
    }>('/api/v1/search/find', {
      method: 'POST',
      body: payload,
      ...(input.signal ? { signal: input.signal } : {}),
    })
    const items = raw?.matched_contexts ?? []
    const hits: OpenVikingSearchHit[] = []
    for (const item of items) {
      const uri = String(item.uri ?? '').trim()
      if (!uri) continue
      const baseMatch = /^viking:\/\/resources\/base-([^/]+)/.exec(uri)
      const tail = uri.replace(/\/(?:\.abstract|\.overview)\.md$/i, '').split('/').pop()?.replace(/\.md$/i, '') ?? uri
      const levelNum = item.level === 0 || item.level === 1 || item.level === 2 ? item.level : 2
      const contextType = item.context_type === 'memory' || item.context_type === 'skill' ? item.context_type : 'resource'
      hits.push({
        uri,
        ...(baseMatch?.[1] ? { baseId: baseMatch[1] } : {}),
        slugOrId: tail,
        level: levelNum,
        abstract: String(item.abstract ?? ''),
        score: Number.isFinite(item.score) ? Number(item.score) : 0,
        contextType,
      })
    }
    return hits
  }

  /** 读取 OpenViking 为某知识库生成的 L0 (.abstract.md) 或 L1 (.overview.md)。 */
  async readHierarchySummary(
    baseId: string,
    kind: 'abstract' | 'overview',
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    if (!this.isEnabled()) return undefined
    const file = kind === 'abstract' ? '.abstract.md' : '.overview.md'
    const uri = `${baseResourceUri(baseId)}/${file}`
    const res = await this.requestJson<{ content?: string }>(`/api/v1/fs/read?uri=${encodeURIComponent(uri)}`, {
      method: 'GET',
      ...(signal ? { signal } : {}),
    })
    const text = typeof res?.content === 'string' ? res.content.trim() : ''
    return text.length > 0 ? text : undefined
  }

  /** 单向异步投影：将 Wiki 页或文档推送到 OpenViking（不阻塞主写入）。 */
  async projectMarkdown(input: {
    baseId: string
    relativePath: string
    content: string
    signal?: AbortSignal
  }): Promise<boolean> {
    if (!this.isEnabled()) return false
    const cleanRel = input.relativePath.replace(/^\/+/, '').replace(/\\/g, '/')
    const uri = `${baseResourceUri(input.baseId)}/${cleanRel}`
    const res = await this.requestJson<Record<string, unknown>>('/api/v1/fs/write', {
      method: 'POST',
      body: { uri, content: input.content },
      ...(input.signal ? { signal: input.signal } : {}),
    })
    return res !== undefined
  }

  /** 会话结束或每日整理时可选触发 OpenViking Session Commit 沉淀隐性长期记忆。 */
  async commitSessionMemory(input: {
    sessionId: string
    messages: readonly { role: string; content: string }[]
    signal?: AbortSignal
  }): Promise<boolean> {
    if (!this.isEnabled() || input.messages.length === 0) return false
    const res = await this.requestJson<Record<string, unknown>>(`/api/v1/sessions/${encodeURIComponent(input.sessionId)}/commit`, {
      method: 'POST',
      body: { messages: input.messages },
      ...(input.signal ? { signal: input.signal } : {}),
    })
    return res !== undefined
  }
}

/**
 * 三路融合排序（RRF + 源权重）：
 * 融合 FTS5（精确词法）+ OpenViking（Dense/Sparse/Rerank）+ 4-信号图谱扩展命中。
 */
export function fuseThreeWayCandidates(
  lists: {
    fts?: readonly HybridRecallCandidate[]
    openviking?: readonly HybridRecallCandidate[]
    graph?: readonly HybridRecallCandidate[]
  },
  options: { limit?: number; rrfK?: number } = {},
): Array<HybridRecallCandidate & { fusedScore: number; sources: Array<'fts' | 'openviking' | 'graph'> }> {
  const k = options.rrfK ?? 40
  const limit = options.limit ?? 8
  const sourceWeight = { fts: 1.0, openviking: 1.15, graph: 0.75 } as const

  const acc = new Map<string, HybridRecallCandidate & { fusedScore: number; sources: Set<'fts' | 'openviking' | 'graph'> }>()

  const ingest = (items: readonly HybridRecallCandidate[] | undefined, src: 'fts' | 'openviking' | 'graph'): void => {
    if (!items) return
    items.forEach((item, rank) => {
      const rrf = sourceWeight[src] / (k + rank + 1)
      const prev = acc.get(item.id)
      if (!prev) {
        acc.set(item.id, { ...item, fusedScore: rrf, sources: new Set([src]) })
      } else {
        prev.fusedScore += rrf
        prev.sources.add(src)
        if (!prev.abstract && item.abstract) prev.abstract = item.abstract
        if (!prev.overview && item.overview) prev.overview = item.overview
        if (!prev.body && item.body) prev.body = item.body
      }
    })
  }

  ingest(lists.fts, 'fts')
  ingest(lists.openviking, 'openviking')
  ingest(lists.graph, 'graph')

  return [...acc.values()]
    .map((item) => ({
      ...item,
      fusedScore: Math.round(item.fusedScore * 10000) / 10000,
      sources: [...item.sources],
    }))
    .sort((a, b) => b.fusedScore - a.fusedScore || a.id.localeCompare(b.id))
    .slice(0, Math.max(0, limit))
}
