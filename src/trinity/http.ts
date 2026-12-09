/**
 * Trinity（场景/专家、记忆、会话调用链 DAG、Obsidian Wiki 图谱）的 HTTP 接口。
 * 供 /knowledge Web 控制台与管理工具使用。
 */
import type { LocalKnowledgeProvider } from '../local-provider.js'
import type { MemoryKind, MemoryStatus, SceneStatus } from './store.js'

export interface TrinityHttpResult {
  status: number
  body: unknown
}

function ok(body: unknown): TrinityHttpResult {
  return { status: 200, body }
}

function bad(status: number, message: string): TrinityHttpResult {
  return { status, body: { error: message } }
}

export async function handleTrinityHttp(
  provider: LocalKnowledgeProvider,
  method: string,
  segments: readonly string[],
  query: URLSearchParams,
  body: () => Promise<Record<string, unknown>>,
  signal?: AbortSignal,
): Promise<TrinityHttpResult> {
  const resource = segments[1]

  // ── 场景与专家 ────────────────────────────────────────────────
  if (method === 'GET' && resource === 'scenes' && segments.length === 2) {
    const includeDormant = query.get('includeDormant') !== 'false'
    const scenes = provider.trinity.listScenes({ includeDormant })
    return ok({ scenes })
  }

  if (method === 'POST' && resource === 'scenes' && segments.length === 2) {
    const input = await body()
    const name = String(input.name ?? '').trim()
    if (!name) return bad(400, '场景名称不能为空')
    const id = typeof input.id === 'string' && input.id.trim()
      ? input.id.trim()
      : `scene:${name.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/gu, '-').slice(0, 32) || Date.now().toString(36)}`
    const triggerSummary = String(input.triggerSummary ?? input.description ?? name).trim()
    const scene = provider.trinity.upsertScene({
      id,
      name,
      triggerSummary,
      ...(typeof input.expertId === 'string' ? { expertId: input.expertId } : {}),
      ...(Array.isArray(input.aliases) ? { aliases: input.aliases.map(String) } : {}),
      ...(Array.isArray(input.cwdPatterns) ? { cwdPatterns: input.cwdPatterns.map(String) } : {}),
      ...(Array.isArray(input.toolSignals) ? { toolSignals: input.toolSignals.map(String) } : {}),
      ...(typeof input.status === 'string' ? { status: input.status as SceneStatus } : {}),
      ...(typeof input.pinned === 'boolean' ? { pinned: input.pinned } : {}),
    })
    return ok({ scene })
  }

  if (method === 'POST' && resource === 'scenes' && segments[2] === 'merge' && segments.length === 3) {
    const input = await body()
    const sourceId = String(input.sourceId ?? '').trim()
    const targetId = String(input.targetId ?? '').trim()
    if (!sourceId || !targetId) return bad(400, '需要提供 sourceId 和 targetId')
    const merged = provider.trinity.mergeScenes(sourceId, targetId)
    return ok({ scene: merged })
  }

  if (method === 'POST' && resource === 'sleep' && segments.length === 2) {
    const report = provider.trinity.runSleepConsolidation()
    return ok({ report })
  }

  // ── 长期记忆 ──────────────────────────────────────────────────
  if (method === 'GET' && resource === 'memories' && segments.length === 2) {
    const sceneId = query.get('sceneId')?.trim() || undefined
    const kind = (query.get('kind')?.trim() || undefined) as MemoryKind | undefined
    const status = (query.get('status')?.trim() || 'active') as MemoryStatus
    const limit = Math.max(1, Math.min(200, Number(query.get('limit') ?? 50) || 50))
    const memories = provider.trinity.listMemories({
      ...(sceneId ? { sceneId } : {}),
      ...(kind ? { kind } : {}),
      status,
      limit,
    })
    return ok({ memories })
  }

  if (method === 'POST' && resource === 'memories' && segments.length === 2) {
    const input = await body()
    const summary = String(input.summary ?? '').trim()
    if (!summary) return bad(400, 'summary 不能为空')
    const result = provider.trinity.saveMemory({
      sceneId: typeof input.sceneId === 'string' && input.sceneId.trim() ? input.sceneId.trim() : 'scene:general',
      kind: (typeof input.kind === 'string' ? input.kind : 'episodic') as MemoryKind,
      summary,
      ...(typeof input.detail === 'string' ? { detail: input.detail } : {}),
      ...(typeof input.confidence === 'number' ? { confidence: input.confidence } : {}),
      ...(typeof input.supersedeId === 'string' && input.supersedeId.trim() ? { supersedeId: input.supersedeId.trim() } : {}),
    })
    return ok(result)
  }

  // ── 会话知识调用链 DAG ─────────────────────────────────────────
  if (method === 'GET' && resource === 'dag' && segments.length === 2) {
    const limit = Math.max(1, Math.min(100, Number(query.get('limit') ?? 30) || 30))
    const sessions = provider.trinity.listDagSessions(limit)
    return ok({ sessions })
  }

  if (method === 'GET' && resource === 'dag' && segments.length === 3) {
    const sessionId = segments[2] as string
    const dag = provider.trinity.getSessionDag(sessionId)
    return ok(dag)
  }

  // ── Obsidian 风格 Wiki 图谱与归档 ──────────────────────────────
  if (method === 'GET' && resource === 'obsidian-wiki' && segments.length === 2) {
    const kbId = query.get('kbId')?.trim() || undefined
    const graph = await provider.buildObsidianWikiGraph(kbId, signal)
    return ok(graph)
  }

  if (method === 'POST' && resource === 'obsidian-wiki' && segments[2] === 'archive' && segments.length === 3) {
    const input = await body()
    const title = String(input.title ?? '').trim()
    const contentMd = String(input.contentMd ?? '').trim()
    if (!title || !contentMd) return bad(400, 'title 和 contentMd 不能为空')
    const archived = await provider.archiveWikiAnswer({
      ...(typeof input.kbId === 'string' && input.kbId.trim() ? { kbId: input.kbId.trim() } : {}),
      title,
      ...(typeof input.summary === 'string' ? { summary: input.summary } : {}),
      contentMd,
      ...(Array.isArray(input.tags) ? { tags: input.tags.map(String) } : {}),
    }, signal)
    return ok(archived)
  }

  return bad(404, `unknown trinity route: ${method} /trinity/${segments.slice(1).join('/')}`)
}
