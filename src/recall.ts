import type { ResolvedConfig } from './config.js'
import { isAiKnowledgeBaseName } from './default-bases.js'
import type { KnowledgeProvider } from './provider.js'
import { usageRecorder } from './recall-usage.js'
import { renderKnowledgePrompt } from './knowledge-prompt.js'
import { formatWikiHits } from './wiki/search.js'
import {
  formatAutomaticRecall,
  KnowledgeHandleCodec,
  resolveRecallMounts,
  searchMountedKnowledge,
  selectAutomaticRecallHits,
} from './retrieval.js'
import {
  createRecallMessage,
  messageText,
  type PreStepDecision,
  type PreStepPayload,
  type RuntimeContextLike,
} from './runtime.js'

/**
 * Append-Only L1 召回（零 Prompt Cache 破坏）：
 * - 每轮 step === 1 且当前这一轮尚未注入过召回消息时触发（不再只限第一轮）；
 * - 历史轮次的召回消息原样保留，只在本轮消息末尾追加，确保前序字节不变、命中 KV Cache；
 * - 先通过 Trinity 场景路由器匹配场景并激活 L1 专家简报，再按需补充 Wiki 与知识库检索命中；
 * - 全程记录调用链 DAG（session -> turn -> scene -> expert -> memory/wiki/document）。
 */
export interface CiriRecallPolicy {
  preferCiri(): boolean
  ciriBaseName(): string
  ciriBaseId(): string | undefined
}

/** 判断当前会话是否运行在 Ciri 个人助理模式下（零强依赖，仅读取公开 preset 信息）。 */
function isCiriSession(ctx: RuntimeContextLike, session: { id: string; header?: { agentPreset?: string } }): boolean {
  try {
    const presets = ctx.get('agentPresets') as { presetForSession?(s: unknown): string | undefined } | undefined
    const active = presets?.presetForSession?.(session) ?? session.header?.agentPreset
    return active === 'ciri'
  } catch {
    return session.header?.agentPreset === 'ciri'
  }
}

export function registerKnowledgeRecall(
  ctx: RuntimeContextLike,
  provider: KnowledgeProvider,
  config: ResolvedConfig,
  codec: KnowledgeHandleCodec,
  ciriPolicy?: CiriRecallPolicy,
): () => void {
  return ctx.on('agent/pre-step', async (payload, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    if (config.autoRecallLimit === 0) return decision
    // Append-Only 原则：每轮第 1 步追加一次本轮召回，绝不删改已有前缀消息。
    // 旧实现只允许第 1 轮，导致后续“按知识库里的论文做 PPT”这类请求不会自动召回。
    if (payload.step !== 1) return decision
    const lastUserIndex = decision.messages.map((message, index) => message.source.kind === 'user' ? index : -1).filter(index => index >= 0).at(-1)
    if (lastUserIndex === undefined) return decision
    // 只检查本轮用户消息之后是否已有召回（历史轮次的召回不能阻止本轮重新召回）。
    if (decision.messages.slice(lastUserIndex + 1).some(message => isKnowledgeSurfaceMessage(message))) return decision

    const currentUserText = messageText(decision.messages[lastUserIndex]!)
    if (!shouldRecall(currentUserText)) return decision
    const query = automaticRecallQuery(payload, decision)
    if (query.trim().length === 0) return decision
    const sessionId = payload.agent.session.id
    const cwd = payload.agent.session.header?.cwd
    const preferCiri = Boolean(ciriPolicy?.preferCiri() && isCiriSession(ctx, payload.agent.session))
    const recordUsage = usageRecorder(provider, payload.agent, payload.turn)
    try {
      const sections: string[] = []
      let usedChars = 0

      // 1) 场景优先 → 激活 L1 专家简报（Ciri 模式下跳过 scene:general 泛化场景，优先 Ciri 自身上下文）
      if (provider.trinity !== undefined && provider.activateExpert !== undefined) {
        const matchedScenes = provider.trinity.matchScenes(query, cwd, 2)
          .filter(scene => !preferCiri || scene.id !== 'scene:general')
        for (const scene of matchedScenes) {
          if (usedChars >= Math.floor(config.recallMaxChars * 0.55)) break
          const activated = await provider.activateExpert(
            { sceneIdOrAlias: scene.id, sessionId, turn: payload.turn },
            payload.signal,
          )
          const hasUsefulContent = activated.memoryCount > 0 || activated.wikiCount > 0 || activated.docCount > 0 || activated.skillCount > 0
          if (hasUsefulContent || scene.id !== 'scene:general') {
            sections.push(activated.brief)
            usedChars += activated.brief.length
          }
        }
      }

      // 2) 挂载知识库的 Wiki 与混合检索补充（Ciri 模式下排除 Ciri 大脑镜像库，防止与 Ciri 记忆重复）
      let rawMounts = await resolveRecallMounts(provider, payload.agent, payload.signal)
      // 工作区/会话还没配置挂载时，回退到全部活跃知识库，避免首次对话完全召回不到内容。
      if (rawMounts.length === 0) {
        const bases = await provider.listKnowledgeBases(payload.signal).catch(() => [])
        rawMounts = bases
          .filter(base => base.status === 'active' && (preferCiri ? true : !isAiKnowledgeBaseName(base.name)))
          .map(base => ({
            id: `fallback:${base.id}`,
            knowledgeBaseId: base.id,
            targetKind: 'session' as const,
            targetId: sessionId,
            enabled: true,
            recallEnabled: true,
            writeMode: 'none' as const,
            includeTags: [] as string[],
            excludeTags: [] as string[],
            extractionInstructions: '',
            createdAt: base.createdAt,
            updatedAt: base.updatedAt,
            base,
          }))
      }
      const ciriBaseId = ciriPolicy?.ciriBaseId()
      const mounts = preferCiri && ciriBaseId
        ? rawMounts.filter(mount => mount.knowledgeBaseId !== ciriBaseId)
        : rawMounts
      const included: string[] = []
      if (mounts.length > 0) {
        const remainingForWiki = Math.max(0, Math.min(1_200, config.recallMaxChars - usedChars))
        const wiki = remainingForWiki > 120
          ? await automaticWikiRecall(
              provider,
              query,
              mounts.map(mount => mount.knowledgeBaseId),
              remainingForWiki,
              payload.signal,
            )
          : { text: '', topScore: 0, slugs: [] as Array<{ slug: string; title: string; score: number }> }
        if (wiki.text) {
          sections.push(wiki.text)
          usedChars += wiki.text.length
        }

        const remaining = Math.max(0, config.recallMaxChars - usedChars)
        if (remaining > 120 && wiki.topScore < 0.75) {
          const searched = await searchMountedKnowledge(
            provider,
            payload.agent,
            mounts,
            query,
            Math.min(config.autoRecallLimit * 3, 20),
            codec,
            payload.signal,
          )
          const hits = selectAutomaticRecallHits(searched, config.autoRecallLimit, config.autoRecallMinScore)
          const rawText = formatAutomaticRecall(hits, remaining, included)
          if (rawText) sections.push(rawText)

          // 将直接命中的知识条目补充记录到 Session DAG
          if (provider.trinity !== undefined && hits.length > 0) {
            const turnNodeId = `turn:${sessionId}:${payload.turn}`
            provider.trinity.recordDagNode({ sessionId, nodeId: `session:${sessionId}`, nodeKind: 'session', label: `会话 ${sessionId.slice(0, 8)}`, turn: payload.turn })
            provider.trinity.recordDagNode({ sessionId, nodeId: turnNodeId, nodeKind: 'turn', label: `第 ${payload.turn} 轮`, turn: payload.turn })
            provider.trinity.recordDagEdge({ sessionId, fromNodeId: `session:${sessionId}`, toNodeId: turnNodeId, relation: 'triggers', turn: payload.turn })
            for (const hit of hits.slice(0, 5)) {
              const docNodeId = `doc:${hit.entry.id}`
              provider.trinity.recordDagNode({
                sessionId,
                nodeId: docNodeId,
                nodeKind: 'document',
                label: hit.entry.title,
                refId: hit.entry.id,
                meta: { score: hit.score },
                turn: payload.turn,
              })
              provider.trinity.recordDagEdge({ sessionId, fromNodeId: turnNodeId, toNodeId: docNodeId, relation: 'recalls', turn: payload.turn })
            }
          }
        }
      }

      const text = sections.filter(Boolean).join('\n\n')
      if (text.length === 0) return decision
      if (included.length > 0) recordUsage('auto', included)
      return { kind: 'enter', messages: [...decision.messages, createRecallMessage(text)] }
    } catch (error) {
      if (!payload.signal.aborted) {
        ctx.logger.warn(`dsh-knowledge: automatic recall failed open: ${error instanceof Error ? error.message : String(error)}`)
      }
      return decision
    }
  })
}

/**
 * 通过 DSH 官方 `system-prompt/assemble` 注入 L0 场景路由器与知识库目录。
 * 同一 sessionId 首次生成后字节级冻结在 SQLite (`session_prompt_snapshots`)，
 * 整个会话期间绝不变化，保证 Prompt Cache (KV Cache) 100% 命中。
 */
export function registerKnowledgeCatalog(
  ctx: RuntimeContextLike,
  provider: KnowledgeProvider,
  _config: ResolvedConfig,
  ciriPolicy?: CiriRecallPolicy,
  options: { allowSave?: () => boolean; showAiKnowledgeBase?: () => boolean } = {},
): () => void {
  return ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const transformed = await next()
    if (context.agent === undefined) return transformed
    try {
      const preferCiri = Boolean(ciriPolicy?.preferCiri() && isCiriSession(ctx, context.agent.session))
      const ciriBaseName = ciriPolicy?.ciriBaseName()
      const bases = (await provider.listKnowledgeBases(context.signal))
        .filter(base => base.status === 'active'
          && (!preferCiri || !ciriBaseName || base.name !== ciriBaseName)
          && (options.showAiKnowledgeBase?.() === true || !isAiKnowledgeBaseName(base.name)))
        .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
      // 每个库一次轻量索引查询（limit:1）取文档数；只读 L0 摘要，不加载正文。
      const stats = await Promise.all(bases.map(async base => {
        const count = await provider.listDocumentIndex({ knowledgeBaseIds: [base.id], limit: 1 }, context.signal)
          .then(result => result.total)
          .catch(() => 0)
        const abstract = await provider.hierarchyAbstract?.(base.id).catch(() => undefined)
        const firstLine = abstract
          ?.split('\n')
          .map(line => line.trim())
          .find(line => line.length > 0 && !line.startsWith('#'))
        return {
          base,
          count,
          wikiCount: provider.listWikiPages?.(base.id)?.length ?? 0,
          desc: (firstLine ?? base.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 60),
        }
      }))
      const nonEmpty = stats.filter(item => item.count > 0 || item.wikiCount > 0)
      const empty = stats.filter(item => item.count === 0 && item.wikiCount === 0)
      const catalogLines: string[] = []
      // 有内容的库优先展示；数量相同按名称，顺序稳定不抖动。
      const shown = [...nonEmpty]
        .sort((a, b) => (b.count - a.count) || a.base.name.localeCompare(b.base.name, 'zh-CN'))
        .slice(0, 12)
      for (const item of shown) {
        const meta = [item.count > 0 ? `${item.count} 篇` : '', item.wikiCount > 0 ? `Wiki ${item.wikiCount} 页` : '']
          .filter(Boolean)
          .join(' · ')
        catalogLines.push(`- **${item.base.name}**（${meta}）：${item.desc || '通用知识库'}`)
      }
      if (nonEmpty.length > shown.length) catalogLines.push(`- … 另有 ${nonEmpty.length - shown.length} 个资料库，可用 kb_search("目录") 查看。`)
      if (empty.length > 0) {
        const names = empty.slice(0, 8).map(item => item.base.name).join('、')
        catalogLines.push(`- 空库（暂无可检索内容）：${names}${empty.length > 8 ? ' 等' : ''}`)
      }
      let baseCatalog = catalogLines.join('\n')
      // L0 目录固定预算，资料库多时也不挤占对话上下文。
      if (baseCatalog.length > 1600) baseCatalog = `${baseCatalog.slice(0, 1580)}…（完整目录用 kb_search("目录") 查看）`
      const allowSave = options.allowSave?.() === true
      const text = renderKnowledgePrompt({ mode: preferCiri ? 'ciri' : 'default', baseCatalog, hasSave: allowSave })
      const existingSections = Array.isArray(transformed.sections)
        ? transformed.sections.filter(item => item.name !== 'dsh-knowledge:mounts')
        : []
      const l0Section = {
        name: 'dsh-knowledge:mounts',
        order: 9500,
        text,
        interpolate: false,
      }
      const nextSections = [...existingSections, l0Section].sort(
        (a, b) => (a.order ?? 0) - (b.order ?? 0) || a.name.localeCompare(b.name),
      )
      return {
        ...transformed,
        sections: nextSections,
        contexts: transformed.contexts.filter(item => item.name !== 'dsh-knowledge:mounts'),
      }
    } catch (error) {
      if (!context.signal?.aborted) {
        ctx.logger.warn(`dsh-knowledge: mounted-base catalog failed open: ${error instanceof Error ? error.message : String(error)}`)
      }
      return transformed
    }
  })
}

function isKnowledgeSurfaceMessage(message: { source: { kind: string; plugin?: string; form?: string } }): boolean {
  const form = message.source.form
  if (form !== 'notice' && form !== 'recall') return false
  // Current producer-owned kind, plus the retired wrapper still persisted by
  // older hosts so historical injections are sanitized out of the context.
  return message.source.kind === 'plugin:dsh-knowledge'
    || (message.source.kind === 'plugin' && message.source.plugin === 'dsh-knowledge')
}

function automaticRecallQuery(
  payload: PreStepPayload,
  decision: Extract<PreStepDecision, { kind: 'enter' }>,
): string {
  if (payload.step !== 1) return ''
  const texts = decision.messages
    .filter(message => message.source.kind === 'user')
    .map(messageText)
    .filter(Boolean)
  const last = texts.at(-1) ?? ''
  const previous = texts.at(-2)
  // 短追问（"按照上面的论文做PPT"）带上上一句用户主题，避免丢失上下文；
  // 长消息只需最后一条，避免历史话题干扰本轮检索。
  return (last.length < 120 && previous !== undefined ? `${previous.slice(-2000)}\n${last}` : last).slice(0, 6000)
}

function shouldRecall(query: string): boolean {
  const normalized = query.normalize('NFKC').trim().toLocaleLowerCase('zh-CN')
  if (normalized.length < 2) return false
  return !/^(?:你好|您好|嗨|哈喽|hello|hi|hey|谢谢|感谢|ok|okay|好的|在吗|继续|继续吧|接着来|开始|开始吧|可以|行|嗯|对|是的|没问题|收到|go on|continue)[!！,.，。?？~\s]*$/iu.test(normalized)
}


/**
 * Wiki 自动召回：与知识召回并列的一路。
 * 失败必须 fail-open（返回空串），不能让一次 wiki 查询把整个召回打断。
 */
async function automaticWikiRecall(
  provider: KnowledgeProvider,
  query: string,
  kbIds: readonly string[],
  maxChars: number,
  signal: AbortSignal,
): Promise<{ text: string; topScore: number }> {
  if (provider.searchWiki === undefined) return { text: '', topScore: 0 }
  try {
    const hits = await provider.searchWiki(query, { kbIds: [...kbIds], limit: 3 }, signal)
    if (hits.length === 0) return { text: '', topScore: 0 }
    return { text: formatWikiHits(hits, maxChars), topScore: hits[0]?.score ?? 0 }
  } catch {
    return { text: '', topScore: 0 }
  }
}
