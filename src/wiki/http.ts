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
import type { LlmLike } from '../runtime.js'

export interface WikiHttpDeps {
  provider: LocalKnowledgeProvider
  llm: LlmLike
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
  if (method === 'GET' && resource === 'pages' && segments.length === 2) {
    const knowledgeBaseId = query.get('knowledgeBaseId') ?? undefined
    const pages = knowledgeBaseId === undefined
      ? []
      : deps.provider.wikiPages(knowledgeBaseId)
    return ok({ pages })
  }

  if (method === 'GET' && resource === 'pages' && segments.length === 3) {
    const slug = segments[2] as string
    const page = await deps.provider.getWikiPage(slug, signal)
    if (page === undefined) return bad(404, `Wiki page ${slug} was not found`)
    return ok({ page })
  }

  if (method === 'POST' && resource === 'build' && segments.length === 2) {
    const input = await body()
    const id = typeof input.id === 'string' && input.id.length > 0 ? input.id : undefined
    const knowledgeBaseId = typeof input.knowledgeBaseId === 'string' && input.knowledgeBaseId.length > 0 ? input.knowledgeBaseId : undefined
    if (id === undefined && knowledgeBaseId === undefined) return bad(400, 'wiki build needs id or knowledgeBaseId')
    if (deps.provider.buildWikiForEntry === undefined) return bad(501, 'this provider does not support wiki compilation')

    const entry = id === undefined ? undefined : await deps.provider.get(id)
    const kbId = knowledgeBaseId ?? entry?.knowledgeBaseId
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
    if (id === undefined) {
      if (kbId === undefined) return bad(400, 'wiki build needs id or knowledgeBaseId')
      const entries = await deps.provider.list({ knowledgeBaseId: kbId, status: 'active', limit: 20 })
      if (entries.items.length === 0) return bad(404, `知识库 ${kbId} 没有可编译的文档`)
      const runs = []
      for (const item of entries.items) {
        const result = await deps.provider.buildWikiForEntry(item.id, { callModel, ...(maxPages === undefined ? {} : { maxPages }), ...(budgetTokens === undefined ? {} : { budgetTokens }) }, signal)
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
    const result = await deps.provider.buildWikiForEntry(id, { callModel, ...(maxPages === undefined ? {} : { maxPages }), ...(budgetTokens === undefined ? {} : { budgetTokens }) }, signal)
    return ok({ ...result, provider: route.provider, model: route.model })
  }

  return bad(404, 'unknown wiki route')
}
