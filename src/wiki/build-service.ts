/**
 * Wiki 构建服务：把「用哪个模型」与「怎么编译」从工具层与 HTTP 层抽出来共用。
 *
 * 关键约束：
 *  · 模型路由只取自**当前会话**最近一条 assistant 消息（与 DSH 设置一致），没有就明确报错；
 *  · 单篇与批量走同一条实现，避免两处行为分叉；
 *  · 失败要能说清楚是哪一条失败，不能整体吞掉。
 */
import type { KnowledgeProvider } from '../provider.js'
import type { LlmLike, MessageLike } from '../runtime.js'
import { randomUUID } from 'node:crypto'

export interface SessionRouteSource {
  snapshotEvents(): readonly { type: string; data: Record<string, unknown> }[]
}

export function resolveSessionModelRoute(agent: { session: SessionRouteSource }): { provider: string; model: string } | undefined {
  const events = agent.session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'assistant/message') continue
    const data = event.data as { source?: { provider?: unknown; model?: unknown } }
    const provider = data.source?.provider
    const model = data.source?.model
    if (typeof provider === 'string' && provider.length > 0 && typeof model === 'string' && model.length > 0) {
      return { provider, model }
    }
  }
  return undefined
}

export interface WikiBuildDeps {
  llm: LlmLike
  agent: { session: SessionRouteSource }
  signal?: AbortSignal
}

export interface WikiBuildOptions {
  id?: string
  knowledgeBaseId?: string
  limit?: number
  maxPages?: number
  budgetTokens?: number
}

export interface WikiBuildOutcome {
  ok: boolean
  route?: { provider: string; model: string }
  lines: string[]
}

function makeUserMessage(text: string): MessageLike {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'plugin', plugin: 'dsh-knowledge:wiki' },
  }
}

export async function buildWikiFor(
  provider: KnowledgeProvider,
  options: WikiBuildOptions,
  deps: WikiBuildDeps,
): Promise<WikiBuildOutcome> {
  if (provider.buildWikiForEntry === undefined) {
    return { ok: false, lines: ['This knowledge provider does not support Wiki compilation.'] }
  }
  if (options.id === undefined && options.knowledgeBaseId === undefined) {
    return { ok: false, lines: ['wiki_build needs either id or knowledgeBaseId'] }
  }
  const route = resolveSessionModelRoute(deps.agent)
  if (route === undefined) {
    return {
      ok: false,
      lines: ['Cannot build Wiki: this session has no resolved model route yet. Send one message in this session (so the model is known), then retry.'],
    }
  }

  const maxPages = Math.max(1, Math.min(options.maxPages ?? 6, 12))
  const budgetTokens = Math.max(500, Math.min(options.budgetTokens ?? 8000, 60_000))
  const callModel = async (request: { system: string; user: string; maxTokens: number }): Promise<string> => {
    let text = ''
    for await (const chunk of deps.llm.stream({
      provider: route.provider,
      model: route.model,
      system: request.system,
      messages: [makeUserMessage(request.user)],
      maxTokens: request.maxTokens,
      temperature: 0,
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    })) {
      if (chunk.type === 'text-delta' && typeof (chunk as { text?: string }).text === 'string') {
        text += (chunk as { text: string }).text
      }
    }
    return text
  }

  if (options.id !== undefined) {
    const result = await provider.buildWikiForEntry(options.id, { callModel, maxPages, budgetTokens }, deps.signal)
    return {
      ok: result.status !== 'failed',
      route,
      lines: [
        `Wiki build ${result.status}（${route.provider}/${route.model}）`,
        `pages: ${result.pages} · tokens≈${result.tokensEst}`,
        ...(result.reason ? [`reason: ${result.reason}`] : []),
      ],
    }
  }

  const limit = Math.max(1, Math.min(options.limit ?? 5, 10))
  const listed = await provider.list(
    { ...(options.knowledgeBaseId === undefined ? {} : { knowledgeBaseId: options.knowledgeBaseId }), limit, status: 'active' },
    deps.signal,
  )
  const lines = [`Batch Wiki build（${route.provider}/${route.model}，上限 ${limit} 条）`]
  for (const item of listed.items.slice(0, limit)) {
    try {
      const result = await provider.buildWikiForEntry(item.id, { callModel, maxPages, budgetTokens }, deps.signal)
      lines.push(`- ${item.title} → ${result.status}（${result.pages} 页）`)
    } catch (error) {
      lines.push(`- ${item.title} → 失败：${error instanceof Error ? error.message.slice(0, 120) : 'unknown'}`)
    }
  }
  return { ok: true, route, lines }
}
