/**
 * Trinity 渐进式探索、记忆与场景专家工具集。
 * 所有工具均作为 `knowledge` 单一静态工具的子操作注册，不增加顶层 tool schema，
 * 确保 DSH Prompt Cache (KV Cache) 零破坏。
 */
import type { KnowledgeProvider } from '../provider.js'
import type { ToolDefinitionLike, ToolRunContextLike } from '../runtime.js'
import type { MemoryKind } from './store.js'

const textOutput = {
  schema: { type: 'string' },
  render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
} as const

function asRecord(raw: unknown): Record<string, unknown> {
  return raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
}

function sessionIdOf(exec: ToolRunContextLike): string | undefined {
  return exec.agent?.session.id
}

export function trinityTools(provider: KnowledgeProvider): ToolDefinitionLike[] {
  return [
    activateExpertTool(provider),
    memoryRecallTool(provider),
    memorySaveTool(provider),
    exploreStateTool(provider),
    wikiArchiveAnswerTool(provider),
    sleepConsolidateTool(provider),
  ]
}

function activateExpertTool(provider: KnowledgeProvider): ToolDefinitionLike {
  return {
    name: 'knowledge_activate_expert',
    description: '激活指定场景的专家简报（L1 渐进式披露）。当任务涉及特定领域/场景时调用，返回该场景的约束记忆、核心 Wiki 摘要、关联文档与活跃技能，并记录到会话调用链 DAG。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        scene: { type: 'string', description: '场景 ID、名称、别名或专家名（例如 scene:general 或具体场景名）。' },
      },
      required: ['scene'],
    },
    output: textOutput,
    isConcurrencySafe: () => true,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      if (!provider.activateExpert) return '当前远程存储暂不支持场景专家激活。'
      const args = asRecord(raw)
      const scene = String(args.scene ?? '').trim()
      if (!scene) throw new Error('scene 不能为空')
      const sessionId = sessionIdOf(exec)
      const result = await provider.activateExpert({ sceneIdOrAlias: scene, ...(sessionId ? { sessionId } : {}) }, exec.signal)
      return JSON.stringify({
        sceneId: result.sceneId,
        sceneName: result.sceneName,
        expertId: result.expertId,
        expertName: result.expertName,
        counts: {
          memories: result.memoryCount,
          wiki: result.wikiCount,
          documents: result.docCount,
          skills: result.skillCount,
        },
        brief: result.brief,
      }, null, 2)
    },
  }
}

function memoryRecallTool(provider: KnowledgeProvider): ToolDefinitionLike {
  return {
    name: 'knowledge_memory_recall',
    description: '按场景、类型或关键词渐进式召回长期记忆（用户画像/偏好/约束/历史情景）。自动附带已读状态标记，未读项排在前面，避免重复读取。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sceneId: { type: 'string', description: '可选，限定场景 ID。' },
        kind: { type: 'string', enum: ['profile', 'preference', 'episodic', 'constraint'], description: '可选，限定记忆类型。' },
        query: { type: 'string', description: '可选，关键词过滤。' },
        limit: { type: 'integer', minimum: 1, maximum: 30, description: '返回条数上限，默认 10。' },
      },
    },
    output: textOutput,
    isConcurrencySafe: () => true,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      if (!provider.trinity) return '当前存储模式不支持本地长期记忆。'
      const args = asRecord(raw)
      const sceneId = typeof args.sceneId === 'string' && args.sceneId.trim() ? args.sceneId.trim() : undefined
      const kind = typeof args.kind === 'string' ? (args.kind as MemoryKind) : undefined
      const query = typeof args.query === 'string' && args.query.trim() ? args.query.trim().toLowerCase() : undefined
      const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(30, Math.floor(args.limit))) : 10
      const all = provider.trinity.listMemories({
        ...(sceneId ? { sceneId } : {}),
        ...(kind ? { kind } : {}),
        ...(query ? { query } : {}),
        status: 'active',
        limit,
      })
      const sessionId = sessionIdOf(exec)
      const wrapped = all.map(item => ({ id: `memory:${item.id}`, item }))
      const annotated = sessionId && provider.ledger
        ? provider.ledger.annotateSearchHits(sessionId, query ?? '', 1, wrapped)
        : wrapped.map(entry => ({ ...entry, explorationState: 'unread' as const }))

      if (sessionId) {
        const turnNodeId = `turn:${sessionId}:1`
        for (const entry of annotated.slice(0, 6)) {
          const memNodeId = `memory:${entry.item.id}`
          provider.trinity.recordDagNode({
            sessionId,
            nodeId: memNodeId,
            nodeKind: 'memory',
            label: entry.item.summary.slice(0, 36),
            refId: entry.item.id,
            meta: { kind: entry.item.kind },
          })
          provider.trinity.recordDagEdge({ sessionId, fromNodeId: turnNodeId, toNodeId: memNodeId, relation: 'recalls' })
        }
      }

      return JSON.stringify({
        total: annotated.length,
        items: annotated.map(({ item, explorationState }) => ({
          id: item.id,
          sceneId: item.sceneId,
          kind: item.kind,
          summary: item.summary,
          explorationState,
          updatedAt: item.updatedAt,
        })),
      }, null, 2)
    },
  }
}

function memorySaveTool(provider: KnowledgeProvider): ToolDefinitionLike {
  return {
    name: 'knowledge_memory_save',
    description: '保存一条结构化长期记忆（profile/preference/episodic/constraint）。自动执行语义去重与冲突取代（superseded_by），并写入会话调用链 DAG。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sceneId: { type: 'string', description: '归属场景 ID，默认 scene:general。' },
        kind: { type: 'string', enum: ['profile', 'preference', 'episodic', 'constraint'], description: '记忆类型。' },
        summary: { type: 'string', description: 'L1 一句话摘要（建议 <= 120 字）。' },
        detail: { type: 'string', description: '可选，L2 详细说明。' },
        confidence: { type: 'number', minimum: 0, maximum: 1 },
        supersedeId: { type: 'string', description: '可选，若覆盖旧记忆，传入旧记忆 ID。' },
      },
      required: ['kind', 'summary'],
    },
    output: textOutput,
    isConcurrencySafe: () => false,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      if (!provider.trinity) return '当前存储模式不支持本地记忆写入。'
      const args = asRecord(raw)
      const sceneId = typeof args.sceneId === 'string' && args.sceneId.trim() ? args.sceneId.trim() : 'scene:general'
      const kind = String(args.kind ?? 'episodic') as MemoryKind
      const summary = String(args.summary ?? '').trim()
      const detail = typeof args.detail === 'string' ? args.detail.trim() : ''
      const confidence = typeof args.confidence === 'number' ? args.confidence : 0.85
      const supersedeId = typeof args.supersedeId === 'string' && args.supersedeId.trim() ? args.supersedeId.trim() : undefined
      if (!summary) throw new Error('summary 不能为空')
      const sessionId = sessionIdOf(exec)
      const saved = provider.trinity.saveMemory({
        sceneId,
        kind,
        summary,
        detail,
        confidence,
        ...(supersedeId ? { supersedeId } : {}),
        ...(sessionId ? { sourceSessionId: sessionId } : {}),
      })
      if (sessionId) {
        const writeNodeId = `writeback:memory:${saved.item.id}`
        provider.trinity.recordDagNode({
          sessionId,
          nodeId: writeNodeId,
          nodeKind: 'writeback',
          label: `写入记忆: ${saved.item.summary.slice(0, 28)}`,
          refId: saved.item.id,
          meta: { action: saved.action, kind },
        })
        provider.trinity.recordDagEdge({
          sessionId,
          fromNodeId: `turn:${sessionId}:1`,
          toNodeId: writeNodeId,
          relation: 'writes_back',
        })
      }
      return JSON.stringify({
        action: saved.action,
        id: saved.item.id,
        sceneId: saved.item.sceneId,
        supersededBy: saved.item.supersededBy,
      })
    },
  }
}

function exploreStateTool(provider: KnowledgeProvider): ToolDefinitionLike {
  return {
    name: 'knowledge_explore_state',
    description: '查询当前会话的渐进式探索账本：列出本会话已经激活过的专家与已经读取过的文档/Wiki 段落，避免重复检索与重复阅读。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    output: textOutput,
    isConcurrencySafe: () => true,
    async execute(_raw: unknown, exec: ToolRunContextLike): Promise<string> {
      const sessionId = sessionIdOf(exec)
      if (!sessionId || !provider.ledger) return JSON.stringify({ activatedExperts: [], readCount: 0, reads: [] })
      return JSON.stringify(provider.ledger.snapshot(sessionId), null, 2)
    },
  }
}

function wikiArchiveAnswerTool(provider: KnowledgeProvider): ToolDefinitionLike {
  return {
    name: 'knowledge_wiki_archive_answer',
    description: '将本轮对话中产出的高价值综合分析、对比表或结论直接归档为持久化的 Wiki 页面（支持 [[wikilink]] 双链与 #标签），让探索成果沉淀到知识库。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        kbId: { type: 'string', description: '目标知识库 ID，省略时写入默认知识库。' },
        title: { type: 'string', description: 'Wiki 页面标题。' },
        summary: { type: 'string', description: '一句话摘要。' },
        contentMd: { type: 'string', description: 'Markdown 正文，可使用 [[slug]] 关联已有 Wiki 页面。' },
        tags: { type: 'array', items: { type: 'string' }, maxItems: 12 },
      },
      required: ['title', 'contentMd'],
    },
    output: textOutput,
    isConcurrencySafe: () => false,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      if (!provider.archiveWikiAnswer) return '当前存储模式不支持直接归档 Wiki。'
      const args = asRecord(raw)
      const sessionId = sessionIdOf(exec)
      const saved = await provider.archiveWikiAnswer({
        ...(typeof args.kbId === 'string' && args.kbId.trim() ? { kbId: args.kbId.trim() } : {}),
        title: String(args.title ?? ''),
        ...(typeof args.summary === 'string' ? { summary: args.summary } : {}),
        contentMd: String(args.contentMd ?? ''),
        ...(Array.isArray(args.tags) ? { tags: args.tags.map(String) } : {}),
        ...(sessionId ? { sessionId } : {}),
      }, exec.signal)
      return JSON.stringify({ archived: true, ...saved })
    },
  }
}

function sleepConsolidateTool(provider: KnowledgeProvider): ToolDefinitionLike {
  return {
    name: 'knowledge_sleep_consolidate',
    description: '立即执行一次 Sleep-Dream 反熵整理：归档超期情景记忆、晋升高频萌芽场景、自动合并高度重合场景并执行活跃场景上限治理（<=10）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    output: textOutput,
    isConcurrencySafe: () => false,
    async execute(): Promise<string> {
      if (!provider.trinity) return '当前存储模式不支持 Sleep 整理。'
      const report = provider.trinity.runSleepConsolidation()
      return JSON.stringify(report, null, 2)
    },
  }
}
