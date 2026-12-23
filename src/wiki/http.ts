/**
 * Wiki 的 HTTP 接口（供 Web 控制台使用）。
 *
 * 与工具层共用同一批底层能力：
 *  · 列表/详情走 provider.searchWiki / getWikiPage；
 *  · 构建走 provider.buildWikiForEntry，模型路由优先取请求显式指定，
 *    其次取知识库的 writeback 路由；都没有时返回 409 并说明原因。
 */
import { randomUUID } from 'node:crypto'
import type { LocalKnowledgeProvider } from '../local-provider.js'
import type { ModelFeature, ModelRoute } from '../models/route.js'
import type { LlmLike } from '../runtime.js'
import type { WikiBuildQueue } from './build-queue.js'

export interface WikiHttpDeps {
  provider: LocalKnowledgeProvider
  llm: LlmLike
  buildQueue?: WikiBuildQueue
  /** 默认模型路由解析器（由 DSH index 注入：优先主会话当前模型，其次 DSH 默认可用模型） */
  resolveDefaultRoute?: () => Promise<{ provider: string; model: string } | undefined>
  /** 读取已保存的 7 项任务级模型路由覆盖（来自 rules-settings.json） */
  getFeatureRoutes?: () => Partial<Record<ModelFeature, ModelRoute>>
  /** 读取当前 DSH 主会话最近使用模型 */
  getSessionRoute?: () => ModelRoute | undefined
}

export interface WikiHttpResult {
  status: number
  body: unknown
}

function ok(body: unknown): WikiHttpResult {
  return { status: 200, body }
}

function bad(status: number, message: string): WikiHttpResult {
  return { status, body: { error: message } }
}

async function resolveBuildRoute(
  deps: WikiHttpDeps,
  knowledgeBaseId: string | undefined,
  explicit: { provider?: string; model?: string },
): Promise<{ provider: string; model: string } | undefined> {
  if (typeof explicit.provider === 'string' && explicit.provider.length > 0 && typeof explicit.model === 'string' && explicit.model.length > 0) {
    return { provider: explicit.provider, model: explicit.model }
  }
  if (knowledgeBaseId !== undefined) {
    const base = await deps.provider.getKnowledgeBase(knowledgeBaseId)
    if (base !== undefined && base.writebackProvider !== undefined && base.writebackModel !== undefined) {
      return { provider: base.writebackProvider, model: base.writebackModel }
    }
  }
  if (deps.resolveDefaultRoute !== undefined) {
    const fallback = await deps.resolveDefaultRoute().catch(() => undefined)
    if (fallback !== undefined && fallback.provider.length > 0 && fallback.model.length > 0) {
      return fallback
    }
  }
  return undefined
}

export async function handleWikiHttp(
  deps: WikiHttpDeps,
  method: string,
  segments: readonly string[],
  query: URLSearchParams,
  body: () => Promise<Record<string, unknown>>,
  signal?: AbortSignal,
): Promise<WikiHttpResult> {
  const resource = segments[1]

  if (method === 'GET' && resource === 'index' && segments.length === 2) {
    return ok({ markdown: deps.provider.wikiIndexMarkdown() })
  }

  if (method === 'GET' && resource === 'log' && segments.length === 2) {
    const tail = Math.max(1, Math.min(Number(query.get('tail') ?? 20) || 20, 200))
    return ok({ markdown: deps.provider.wikiLogMarkdown(), tail })
  }

  if (method === 'POST' && resource === 'lint' && segments.length === 2) {
    const report = deps.provider.lintWikiPages()
    deps.provider.appendWikiLog('lint', report.summary, '')
    return ok(report)
  }

  if (method === 'POST' && resource === 'lint' && segments[2] === 'fix' && segments.length === 3) {
    const input = await body()
    const slug = typeof input.slug === 'string' && input.slug.trim().length > 0 ? input.slug.trim() : undefined
    const repaired = await deps.provider.repairWikiPages(slug ? { targetSlug: slug } : {})
    return ok(repaired)
  }

  if (method === 'GET' && resource === 'graph' && segments.length === 2) {
    const knowledgeBaseId = query.get('knowledgeBaseId') ?? undefined
    const graph = deps.provider.wikiKnowledgeGraph(knowledgeBaseId)
    return ok(graph)
  }

  if (method === 'GET' && resource === 'insights' && segments.length === 2) {
    const knowledgeBaseId = query.get('knowledgeBaseId') ?? undefined
    const graph = deps.provider.wikiKnowledgeGraph(knowledgeBaseId)
    return ok({
      nodeCount: graph.nodes.length,
      edgeCount: graph.edges.length,
      communities: graph.communities,
      surprisingConnections: graph.surprisingConnections,
      knowledgeGaps: graph.knowledgeGaps,
      unresolvedCount: graph.unresolved.length,
    })
  }

  if (method === 'GET' && resource === 'models' && segments.length === 2) {
    const featureRoutes = deps.getFeatureRoutes?.() ?? {}
    const sessionRoute = deps.getSessionRoute?.()
    const defaultRoute = deps.resolveDefaultRoute ? await deps.resolveDefaultRoute().catch(() => undefined) : undefined
    return ok(deps.provider.wikiModelOverview({
      featureRoutes,
      ...(sessionRoute === undefined ? {} : { sessionRoute }),
      ...(defaultRoute === undefined ? {} : { defaultRoute }),
    }))
  }

  if (method === 'GET' && resource === 'available-models' && segments.length === 2) {
    const items: Array<{ provider: string; model: string }> = []
    try {
      const providers = deps.llm.listProviders?.() ?? []
      for (const p of providers) {
        const models = (await deps.llm.listModels?.(p.id).catch(() => [])) ?? []
        for (const m of models) {
          if (m?.id) items.push({ provider: p.id, model: m.id })
        }
      }
    } catch { /* ignore */ }
    const defaultRoute = deps.resolveDefaultRoute ? await deps.resolveDefaultRoute().catch(() => undefined) : undefined
    return ok({ models: items, defaultRoute: defaultRoute ?? null })
  }

  if (method === 'GET' && resource === 'openviking' && segments[2] === 'health' && segments.length === 3) {
    const status = await deps.provider.openVikingAdapter().health(signal)
    return ok(status)
  }

  if (method === 'GET' && resource === 'queue' && segments.length === 2) {
    if (!deps.buildQueue) return ok({ stats: { pending: 0, running: 0, done: 0, failed: 0, cancelled: 0, paused: false }, items: [] })
    return ok({ stats: deps.buildQueue.stats(), items: deps.buildQueue.list() })
  }

  if (method === 'POST' && resource === 'queue' && segments.length === 4 && (segments[3] === 'cancel' || segments[3] === 'retry')) {
    if (!deps.buildQueue) return bad(501, 'Wiki 编译队列未启用')
    const taskId = segments[2] as string
    const okFlag = segments[3] === 'cancel' ? deps.buildQueue.cancel(taskId) : deps.buildQueue.retry(taskId)
    if (!okFlag) return bad(404, `队列任务 ${taskId} 不存在或当前状态不支持 ${segments[3]}`)
    return ok({ ok: true, id: taskId, action: segments[3], stats: deps.buildQueue.stats() })
  }
  if (method === 'GET' && resource === 'pages' && segments.length === 2) {
    const knowledgeBaseId = query.get('knowledgeBaseId') ?? undefined
    const pages = knowledgeBaseId === undefined
      ? []
      : deps.provider.wikiPages(knowledgeBaseId)
    return ok({ pages })
  }

  if (method === 'POST' && resource === 'pages' && segments[2] === 'batch-delete' && segments.length === 3) {
    const input = await body()
    const slugs = Array.isArray(input.slugs) ? input.slugs.filter((s): s is string => typeof s === 'string' && s.trim().length > 0) : undefined
    const knowledgeBaseId = typeof input.knowledgeBaseId === 'string' && input.knowledgeBaseId.trim().length > 0 ? input.knowledgeBaseId.trim() : undefined
    if ((!slugs || slugs.length === 0) && !knowledgeBaseId) return bad(400, 'batch-delete needs slugs or knowledgeBaseId')
    const result = await deps.provider.deleteWikiPages({
      ...(slugs ? { slugs } : {}),
      ...(knowledgeBaseId ? { knowledgeBaseId } : {}),
    })
    return ok({ ok: true, ...result })
  }

  if (method === 'GET' && resource === 'pages' && segments.length === 3) {
    const slug = segments[2] as string
    const page = await deps.provider.getWikiPage(slug, signal)
    if (page === undefined) return bad(404, `Wiki page ${slug} was not found`)
    return ok({ page })
  }

  if (method === 'PUT' && resource === 'pages' && segments.length === 3) {
    const slug = segments[2] as string
    const input = await body()
    const contentMd = typeof input.contentMd === 'string' ? input.contentMd : ''
    if (!contentMd.trim()) return bad(400, 'contentMd is required')
    const updated = await deps.provider.updateWikiPageContent(slug, contentMd)
    if (!updated) return bad(404, `Wiki page ${slug} was not found`)
    const page = await deps.provider.getWikiPage(slug, signal)
    return ok({ ok: true, page })
  }

  if (method === 'POST' && resource === 'build' && segments.length === 2) {
    const input = await body()
    const id = typeof input.id === 'string' && input.id.length > 0 ? input.id : undefined
    const knowledgeBaseId = typeof input.knowledgeBaseId === 'string' && input.knowledgeBaseId.length > 0 ? input.knowledgeBaseId : undefined
    const rawSelected = Array.isArray(input.entryIds) ? input.entryIds : Array.isArray(input.ids) ? input.ids : []
    const selectedIds = [...new Set(rawSelected.filter((value: unknown): value is string => typeof value === 'string' && value.trim().length > 0).map((value: string) => value.trim()))].slice(0, 200)
    if (id === undefined && selectedIds.length === 0 && knowledgeBaseId === undefined) return bad(400, 'wiki build needs id, entryIds or knowledgeBaseId')
    if (deps.provider.buildWikiForEntry === undefined) return bad(501, 'this provider does not support wiki compilation')

    const entry = id === undefined ? undefined : await deps.provider.get(id)
    const selectedEntries = []
    for (const entryId of selectedIds) {
      const selected = await deps.provider.get(entryId)
      if (selected === undefined) return bad(404, `文档 ${entryId} 不存在`)
      if (selected.status !== 'active') return bad(400, `文档 ${entryId} 已归档，不能编译 Wiki`)
      selectedEntries.push(selected)
    }
    const kbId = knowledgeBaseId ?? entry?.knowledgeBaseId ?? selectedEntries[0]?.knowledgeBaseId
    const route = await resolveBuildRoute(deps, kbId, {
      ...(typeof input.provider === 'string' ? { provider: input.provider } : {}),
      ...(typeof input.model === 'string' ? { model: input.model } : {}),
    })
    if (route === undefined) {
      return bad(409, '没有可用的模型路由：请先在该知识库设置 writeback 模型，或在请求里显式指定 provider/model')
    }

    const callModel = async (request: { system: string; user: string; maxTokens: number }): Promise<string> => {
      let text = ''
      for await (const chunk of deps.llm.stream({
        provider: route.provider,
        model: route.model,
        system: request.system,
        messages: [{ id: randomUUID(), role: 'user', content: [{ type: 'text', text: request.user }], source: { kind: 'plugin', plugin: 'dsh-knowledge:wiki' } }],
        maxTokens: request.maxTokens,
        temperature: 0,
        ...(signal === undefined ? {} : { signal }),
      })) {
        if (chunk.type === 'text-delta' && typeof (chunk as { text?: string }).text === 'string') text += (chunk as { text: string }).text
      }
      return text
    }

    const maxPages = typeof input.maxPages === 'number' ? input.maxPages : undefined
    const budgetTokens = typeof input.budgetTokens === 'number' ? input.budgetTokens : undefined
    const preferQueue = deps.buildQueue !== undefined && (input.async === true || (id === undefined && selectedIds.length === 0 && input.sync !== true))
    const mode: 'cot' | 'section' = input.mode === 'cot'
      ? 'cot'
      : input.mode === 'section'
        ? 'section'
        : preferQueue
          ? 'cot'
          : 'section'

    if (preferQueue && deps.buildQueue !== undefined) {
      let targets = selectedEntries
      if (id !== undefined) {
        const target = entry ?? await deps.provider.get(id)
        if (!target) return bad(404, `文档 ${id} 不存在`)
        if (target.status !== 'active') return bad(400, `文档 ${id} 已归档，不能编译 Wiki`)
        targets = [target]
      } else if (targets.length === 0) {
        if (kbId === undefined) return bad(400, 'wiki build needs id or knowledgeBaseId')
        targets = (await deps.provider.list({ knowledgeBaseId: kbId, status: 'active', limit: 50 })).items
      }
      if (targets.length === 0) return bad(404, `知识库 ${kbId ?? ''} 没有可编译的文档`)
      const tasks = targets.map((item) => deps.buildQueue!.enqueue({
        entryId: item.id,
        kbId: item.knowledgeBaseId,
        title: item.title,
        provider: route.provider,
        model: route.model,
        mode,
        ...(maxPages === undefined ? {} : { maxPages }),
        ...(budgetTokens === undefined ? {} : { budgetTokens }),
      }))
      return ok({ status: 'queued', queued: tasks.length, tasks, provider: route.provider, model: route.model })
    }

    if (id === undefined) {
      let targets = selectedEntries
      if (targets.length === 0) {
        if (kbId === undefined) return bad(400, 'wiki build needs id or knowledgeBaseId')
        targets = (await deps.provider.list({ knowledgeBaseId: kbId, status: 'active', limit: 20 })).items
      }
      if (targets.length === 0) return bad(404, `知识库 ${kbId ?? ''} 没有可编译的文档`)
      const runs = []
      for (const item of targets) {
        const result = await deps.provider.buildWikiForEntry(item.id, { callModel, mode, ...(maxPages === undefined ? {} : { maxPages }), ...(budgetTokens === undefined ? {} : { budgetTokens }) }, signal)
        runs.push({ id: item.id, title: item.title, ...result })
      }
      return ok({
        status: 'batch',
        pages: runs.reduce((sum, run) => sum + run.pages, 0),
        tokensEst: runs.reduce((sum, run) => sum + run.tokensEst, 0),
        runs,
        provider: route.provider,
        model: route.model,
      })
    }
    const result = await deps.provider.buildWikiForEntry(id, { callModel, mode, ...(maxPages === undefined ? {} : { maxPages }), ...(budgetTokens === undefined ? {} : { budgetTokens }) }, signal)
    return ok({ ...result, provider: route.provider, model: route.model })
  }

  return bad(404, 'unknown wiki route')
}
