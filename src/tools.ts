import { randomUUID } from 'node:crypto'
import type { KnowledgeProvider } from './provider.js'
import {
  normalizeTags,
  type KnowledgeBase,
  type KnowledgeBaseDraft,
  type KnowledgeBasePatch,
} from './domain.js'
import {
  formatKnowledgeEntry,
  formatKnowledgeBaseMatches,
  formatSearchResults,
  assembleSearchContext,
  KnowledgeHandleCodec,
  readMountedKnowledge,
  resolveRecallMounts,
  searchMountedKnowledgeBases,
  searchMountedKnowledge,
  selectMounts,
} from './retrieval.js'
import { assertExplicitKnowledgeBaseManagementRequest } from './tool-authorization.js'
import type { AgentLike, LlmLike, RuntimeContextLike, ToolDefinitionLike, ToolRunContextLike } from './runtime.js'
import { registerKnowledgeNoteReferenceTools } from './note-reference-tools.js'
import { registerKnowledgeNoteTools } from './note-tools.js'
import type { KnowledgeNoteHandleCodec } from './note-reference-handle.js'
import { documentLifecycleTool } from './document-lifecycle-tool.js'
import { documentGroupTools } from './document-group-tools.js'
import { recallIncidentTool } from './recall-incident-tool.js'
import { usageRecorder } from './recall-usage.js'
import { knowledgeEntry } from './tool-entry.js'
import { RecallLedger, recallHitKey } from './recall-ledger.js'
import { applyDocEdits, summarizeDiff } from './documents/anchored-edit.js'
import { formatWikiHits } from './wiki/search.js'
import { queryOfficeFile, readOfficeSchema } from './office-query.js'
import { calendarTools } from './calendar-tools.js'
import { worklogTools } from './worklog-tools.js'
import type { JournalRuntime } from './worklog-runtime.js'
import { trinityTools } from './trinity/tools.js'

const searchContextLedger = new RecallLedger()

const textOutput = {
  schema: { type: 'string' },
  render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
} as const

/** Narrow view of the artifact archiver so this module stays free of storage imports. */
export interface ArtifactArchiveLike {
  ingest(
    candidates: readonly { path?: string; source: 'presented' | 'file-tool' | 'reference'; description?: string }[],
    context: { sessionId: string; cwd?: string; turn: number; knowledgeBaseName?: string },
  ): Promise<{ items?: readonly { action: string; path?: string; entryId?: string; reason?: string; knowledgeBaseId?: string; bytes?: number }[] }>
}

/** Register scoped retrieval tools and explicit knowledge-base management tools. */
export function registerKnowledgeTools(
  ctx: RuntimeContextLike,
  provider: KnowledgeProvider,
  codec: KnowledgeHandleCodec,
  noteCodec: KnowledgeNoteHandleCodec,
  readWorklog?: JournalRuntime['read'],
  calendar?: JournalRuntime['calendar'],
  archive?: ArtifactArchiveLike,
): void {
  const operations = new Map<string, ToolDefinitionLike>()
  const register = (tool: ToolDefinitionLike): (() => void) => {
    if (operations.has(tool.name)) throw new Error(`Duplicate knowledge operation: ${tool.name}`)
    const wrapped: ToolDefinitionLike = {
      ...tool,
      async execute(args: unknown, exec: ToolRunContextLike): Promise<unknown> {
        const result = await tool.execute(args, exec)
        const sessionId = exec.agent?.session.id
        if (sessionId && provider.trinity) {
          try {
            const turnNodeId = `turn:${sessionId}:1`
            const toolNodeId = `tool:${tool.name}`
            provider.trinity.recordDagNode({ sessionId, nodeId: `session:${sessionId}`, nodeKind: 'session', label: `会话 ${sessionId.slice(0, 8)}` })
            provider.trinity.recordDagNode({ sessionId, nodeId: turnNodeId, nodeKind: 'turn', label: '会话调用' })
            provider.trinity.recordDagEdge({ sessionId, fromNodeId: `session:${sessionId}`, toNodeId: turnNodeId, relation: 'triggers' })
            provider.trinity.recordDagNode({ sessionId, nodeId: toolNodeId, nodeKind: 'tool', label: tool.name, refId: tool.name })
            provider.trinity.recordDagEdge({ sessionId, fromNodeId: turnNodeId, toNodeId: toolNodeId, relation: 'calls_tool' })
            const input = asRecord(args)
            if ((tool.name === 'wiki_read' || tool.name === 'knowledge_wiki_read') && typeof input.slug === 'string') {
              const wikiNodeId = `wiki:${input.slug}`
              provider.trinity.recordDagNode({ sessionId, nodeId: wikiNodeId, nodeKind: 'wiki', label: input.slug, refId: input.slug })
              provider.trinity.recordDagEdge({ sessionId, fromNodeId: toolNodeId, toNodeId: wikiNodeId, relation: 'reads' })
            } else if ((tool.name === 'doc_read' || tool.name === 'knowledge_read') && typeof (input.id ?? input.handle) === 'string') {
              const ref = String(input.id ?? input.handle)
              const docNodeId = `doc:${ref}`
              provider.trinity.recordDagNode({ sessionId, nodeId: docNodeId, nodeKind: 'document', label: ref, refId: ref })
              provider.trinity.recordDagEdge({ sessionId, fromNodeId: toolNodeId, toNodeId: docNodeId, relation: 'reads' })
            }
          } catch {}
        }
        return result
      },
    }
    operations.set(tool.name, wrapped)
    return () => { operations.delete(tool.name) }
  }
  register(searchKnowledgeBaseTool(provider))
  register(searchTool(provider, codec))
  register(readTool(provider, codec))
  for (const tool of knowledgeCrudTools(provider)) register(tool)
  register(documentLifecycleTool(provider, codec))
  register(recallIncidentTool(provider, codec))
  for (const tool of documentGroupTools(provider, codec)) register(tool)
  register(createKnowledgeBaseTool(provider, ctx.llm))
  register(updateKnowledgeBaseTool(provider, ctx.llm))
  registerKnowledgeNoteTools(ctx, provider, noteCodec, codec, register)
  registerKnowledgeNoteReferenceTools(ctx, provider, codec, noteCodec, register)
  for (const tool of worklogTools(readWorklog)) register(tool)
  for (const tool of calendarTools(calendar)) register(tool)
  register(wikiSearchTool(provider))
  register(wikiReadTool(provider))
  register(docLinkTool(provider))
  register(saveMarkdownTool(provider))
  if (archive !== undefined) register(artifactArchiveTool(archive))
  register(docRefreshTool(provider))
  register(officeQueryTool(provider))
  register(docReadTool(provider))
  register(docApplyEditTool(provider))
  register(wikiBuildTool(ctx, provider))
  register(wikiSaveAnswerTool(provider))
  register(wikiGraphTool(provider))
  register(skillListTool(provider))
  register(skillHarvestTool(ctx, provider))
  register(skillFuelTool(ctx, provider))
  register(skillApplyTool(provider))
  register(skillRollbackTool(provider))
  for (const tool of trinityTools(provider)) register(tool)
  ctx.tools.register(knowledgeEntry(operations))
}

function searchKnowledgeBaseTool(provider: KnowledgeProvider): ToolDefinitionLike {
  return {
    name: 'knowledge_base_search',
    description: 'First-stage knowledge discovery and the preferred first lookup for the user\'s projects, preferences, prior decisions, workflows, installed tools, or mounted topics. Search only knowledge bases mounted for recall in THIS session by their name, routing description, and tags. Call this before workspace-file or web discovery when durable user-managed knowledge may apply, then use knowledge_search. It returns metadata only, never knowledge document content. If nothing matches, continue to the next appropriate source.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'A concise description of the current topic or information need.' },
        limit: { type: 'integer', description: 'Maximum matching knowledge bases, default 5 and maximum 10.' },
      },
      required: ['query'],
    },
    output: textOutput,
    isConcurrencySafe: () => true,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      const agent = requireAgent(exec)
      const args = asRecord(raw)
      const query = requireNonEmptyString(args.query, 'query', 2000)
      const limit = optionalInteger(args.limit, 'limit', 1, 10) ?? 5
      const mounts = await resolveRecallMounts(provider, agent, exec.signal)
      if (mounts.length === 0) return 'No knowledge bases are mounted for recall in this session.'
      return formatKnowledgeBaseMatches(query, searchMountedKnowledgeBases(mounts, query, limit))
    },
  }
}

function createKnowledgeBaseTool(provider: KnowledgeProvider, llm: LlmLike): ToolDefinitionLike {
  return {
    name: 'knowledge_base_create',
    description: 'Create a knowledge base only when the user explicitly asks. By default do NOT fill provider/model: write-back follows this client\'s configured override or the current session at execution time, even with remote knowledge storage. Never copy another machine\'s model route from existing bases. A dedicated model requires the user to request it and useCurrentSessionModel=false. The tool uses the active knowledge storage provider and reports local or remote storage; it never copies or synchronizes. Creating a base does not mount it.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string', description: 'Knowledge-base name, 1-100 characters.' },
        description: { type: 'string', description: 'Routing description used to decide whether conversations belong in this base, at most 2000 characters.' },
        defaultTags: { type: 'array', items: { type: 'string' }, maxItems: 32 },
        extractionInstructions: { type: 'string', description: 'Additional write-back rules, at most 4000 characters.' },
        writebackPolicy: { type: 'string', enum: ['conservative', 'proactive'], description: 'Write-back strictness; defaults to conservative.' },
        useCurrentSessionModel: { type: 'boolean', default: true, description: 'Default true: leave the dedicated route unset and follow this client override, otherwise the current session. Set false ONLY when the user explicitly requests a dedicated write-back model.' },
        writebackProvider: { type: 'string', description: 'Only used when useCurrentSessionModel=false. A provider registered in THIS DSH client, never a copied remote-storage provider. Supply with writebackModel.' },
        writebackModel: { type: 'string', description: 'Only used when useCurrentSessionModel=false. Supply together with writebackProvider; otherwise omit both.' },
      },
      required: ['name'],
    },
    output: textOutput,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      const agent = requireAgent(exec)
      assertExplicitKnowledgeBaseManagementRequest(agent, 'create')
      const args = asRecord(raw)
      if (args.useCurrentSessionModel !== undefined && typeof args.useCurrentSessionModel !== 'boolean') {
        throw new Error('useCurrentSessionModel must be a boolean')
      }
      const dedicated = args.useCurrentSessionModel === false
      // Legacy/auto-filled model fields must not turn an ordinary create into
      // a machine-specific route. Only an explicit mode switch consumes them.
      const writebackProvider = dedicated ? requireNonEmptyString(args.writebackProvider, 'writebackProvider', 100) : undefined
      const writebackModel = dedicated ? requireNonEmptyString(args.writebackModel, 'writebackModel', 200) : undefined
      if (writebackProvider !== undefined && writebackModel !== undefined) {
        await validateWritebackRoute(llm, writebackProvider, writebackModel, exec.signal)
      }
      const draft: KnowledgeBaseDraft = {
        name: requireNonEmptyString(args.name, 'name', 100),
        description: optionalTrimmedString(args.description, 'description', 2000) ?? '',
        defaultTags: normalizeTags(optionalStringArray(args.defaultTags, 'defaultTags', 32, 100)),
        extractionInstructions: optionalTrimmedString(args.extractionInstructions, 'extractionInstructions', 4000) ?? '',
        writebackPolicy: parseWritebackPolicy(args.writebackPolicy) ?? 'conservative',
        ...writebackProvider === undefined || writebackModel === undefined ? {} : { writebackProvider, writebackModel },
      }
      const storage = provider.mode
      const base = await provider.createKnowledgeBase(draft, exec.signal)
      return formatKnowledgeBaseMutation(storage, 'created', base, !dedicated && (args.writebackProvider !== undefined || args.writebackModel !== undefined)
        ? 'Dedicated provider/model fields were ignored because useCurrentSessionModel defaults to true. Write-back follows this client override or the current session; no remote model configuration was copied.'
        : undefined)
    },
  }
}

function updateKnowledgeBaseTool(provider: KnowledgeProvider, llm: LlmLike): ToolDefinitionLike {
  return {
    name: 'knowledge_base_update',
    description: 'Modify an existing knowledge base only when the user explicitly asks. Identify it by exact id or name. The tool always updates the currently active local or remote provider and reports the actual destination; it never moves or synchronizes the base and does not change project/session mounts.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        base: { type: 'string', description: 'Exact knowledge-base id or name.' },
        name: { type: 'string', description: 'New name, 1-100 characters.' },
        description: { type: 'string', description: 'New routing description; an empty string clears it.' },
        defaultTags: { type: 'array', items: { type: 'string' }, maxItems: 32, description: 'Replacement default-tag list.' },
        extractionInstructions: { type: 'string', description: 'New write-back rules; an empty string clears them.' },
        writebackPolicy: { type: 'string', enum: ['conservative', 'proactive'], description: 'Replacement write-back strictness.' },
        writebackProvider: { type: 'string', description: 'Replacement dedicated provider. Must be supplied together with writebackModel.' },
        writebackModel: { type: 'string', description: 'Replacement dedicated model. Must be supplied together with writebackProvider.' },
        useCurrentSessionModel: { type: 'boolean', description: 'Set true to clear the dedicated model and follow this client override, otherwise each current conversation model.' },
      },
      required: ['base'],
    },
    output: textOutput,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      const agent = requireAgent(exec)
      assertExplicitKnowledgeBaseManagementRequest(agent, 'update')
      const args = asRecord(raw)
      const requestedBase = requireNonEmptyString(args.base, 'base', 200)
      const storage = provider.mode
      const base = await resolveKnowledgeBase(provider, requestedBase, exec.signal)
      const patch: KnowledgeBasePatch = {}
      if (args.name !== undefined) patch.name = requireNonEmptyString(args.name, 'name', 100)
      if (args.description !== undefined) patch.description = optionalTrimmedString(args.description, 'description', 2000) as string
      if (args.defaultTags !== undefined) patch.defaultTags = normalizeTags(optionalStringArray(args.defaultTags, 'defaultTags', 32, 100))
      if (args.extractionInstructions !== undefined) {
        patch.extractionInstructions = optionalTrimmedString(args.extractionInstructions, 'extractionInstructions', 4000) as string
      }
      const writebackPolicy = parseWritebackPolicy(args.writebackPolicy)
      if (writebackPolicy !== undefined) patch.writebackPolicy = writebackPolicy
      const writebackProvider = optionalString(args.writebackProvider, 'writebackProvider', 100)
      const writebackModel = optionalString(args.writebackModel, 'writebackModel', 200)
      if ((writebackProvider === undefined) !== (writebackModel === undefined)) {
        throw new Error('writebackProvider and writebackModel must be configured together')
      }
      if (args.useCurrentSessionModel !== undefined && typeof args.useCurrentSessionModel !== 'boolean') {
        throw new Error('useCurrentSessionModel must be a boolean')
      }
      if (args.useCurrentSessionModel === true && writebackProvider !== undefined) {
        throw new Error('useCurrentSessionModel cannot be combined with a dedicated write-back model')
      }
      if (args.useCurrentSessionModel === true) {
        patch.writebackProvider = null
        patch.writebackModel = null
      } else if (writebackProvider !== undefined && writebackModel !== undefined) {
        await validateWritebackRoute(llm, writebackProvider, writebackModel, exec.signal)
        patch.writebackProvider = writebackProvider
        patch.writebackModel = writebackModel
      }
      if (Object.keys(patch).length === 0) throw new Error('knowledge_base_update requires at least one field to modify')
      if (provider.mode !== storage) throw new Error('the active knowledge storage changed while resolving the base; retry the update')
      const updated = await provider.patchKnowledgeBase(base.id, patch, exec.signal)
      return formatKnowledgeBaseMutation(storage, 'updated', updated)
    },
  }
}

/** 知识条目的增 / 改 / 删（查 = knowledge_search）。 */
function knowledgeCrudTools(provider: KnowledgeProvider): ToolDefinitionLike[] {
  return [
    {
      name: 'knowledge_add',
      description: 'Create one knowledge entry (document) in a knowledge base. Use for durable knowledge that should be reusable later; prefer knowledge_search first to avoid duplicates.',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          knowledgeBaseId: { type: 'string', description: 'Target knowledge base id; defaults to the default base.' },
          group: { type: 'string', description: 'Required document group inside the base.' },
          title: { type: 'string', description: 'Document title.' },
          body: { type: 'string', description: 'Markdown body.' },
          type: { type: 'string', enum: ['preference', 'fact', 'decision', 'procedure', 'lesson'], description: 'Knowledge type; default fact.' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags.' },
        },
        required: ['group', 'title', 'body'],
      },
      output: textOutput,
      isConcurrencySafe: () => false,
      async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
        const args = asRecord(raw)
        const title = requireNonEmptyString(args.title, 'title', 400)
        const body = requireNonEmptyString(args.body, 'body', 1000000)
        const group = requireNonEmptyString(args.group, 'group', 120)
        const knowledgeBaseId = typeof args.knowledgeBaseId === 'string' && args.knowledgeBaseId.trim() ? args.knowledgeBaseId.trim() : 'default'
        const type = typeof args.type === 'string' && ['preference', 'fact', 'decision', 'procedure', 'lesson'].includes(args.type) ? args.type : 'fact'
        const tags = Array.isArray(args.tags) ? args.tags.filter((tag): tag is string => typeof tag === 'string') : []
        const created = await provider.create({ knowledgeBaseId, group, title, body, type: type as never, tags, scope: { kind: 'global' }, confidence: 0.9 }, exec.signal)
        return `已新增知识条目：${created.title}（id=${created.id}，版本 ${created.version}）`
      },
    },
    {
      name: 'knowledge_update',
      description: 'Update an existing knowledge entry by id. Provide only the fields to change; pass expectedVersion (from knowledge_read/search) to avoid overwriting concurrent edits.',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'Entry id.' },
          expectedVersion: { type: 'integer', description: 'Version you last read; mismatch is rejected.' },
          title: { type: 'string' }, body: { type: 'string' },
          group: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } },
          type: { type: 'string', enum: ['preference', 'fact', 'decision', 'procedure', 'lesson'] },
        },
        required: ['id'],
      },
      output: textOutput,
      isConcurrencySafe: () => false,
      async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
        const args = asRecord(raw)
        const id = requireNonEmptyString(args.id, 'id', 200)
        const current = await provider.get(id, exec.signal)
        if (current === undefined) throw new Error(`knowledge entry ${id} was not found`)
        const next = {
          ...current,
          ...typeof args.title === 'string' && args.title.trim() ? { title: args.title.trim() } : {},
          ...typeof args.body === 'string' && args.body.trim() ? { body: args.body } : {},
          ...typeof args.group === 'string' && args.group.trim() ? { group: args.group.trim() } : {},
          ...typeof args.type === 'string' && ['preference', 'fact', 'decision', 'procedure', 'lesson'].includes(args.type) ? { type: args.type } : {},
          ...Array.isArray(args.tags) ? { tags: args.tags.filter((tag): tag is string => typeof tag === 'string') } : {},
        }
        const expected = typeof args.expectedVersion === 'number' ? args.expectedVersion : current.version
        const updated = await provider.update(id, next as never, exec.signal, expected)
        return `已更新知识条目：${updated.title}（id=${updated.id}，新版本 ${updated.version}）`
      },
    },
    {
      name: 'knowledge_delete',
      description: 'Delete a knowledge entry by id (moves it to trash; the row is kept as inactive).',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: { id: { type: 'string', description: 'Entry id.' } },
        required: ['id'],
      },
      output: textOutput,
      isConcurrencySafe: () => false,
      async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
        const args = asRecord(raw)
        const id = requireNonEmptyString(args.id, 'id', 200)
        await provider.delete(id, exec.signal)
        return `已删除知识条目：${id}`
      },
    },
  ]
}

function searchTool(provider: KnowledgeProvider, codec: KnowledgeHandleCodec): ToolDefinitionLike {
  return {
    name: 'knowledge_search',
    description: 'Query knowledge in one call (automatically searches both structured Wiki pages and raw documents). mode=search (default): find relevant Wiki hits and document snippets across mounted bases, or one base when base is given. mode=wiki: search Wiki pages directly. mode=bases: locate mounted knowledge bases by topic. mode=read: read more of a document using a handle returned by search (offset/maxChars). Never invent handles; if a reference is unavailable, search again.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        mode: { type: 'string', enum: ['search', 'wiki', 'bases', 'read'], description: 'search (default) returns matched Wiki pages + document snippets; wiki searches Wiki only; bases locates knowledge bases; read reads a prior search handle.' },
        query: { type: 'string', description: 'mode=search/wiki/bases: what to find.' },
        base: { type: 'string', description: 'Optional for mode=search: exact mounted knowledge-base id or name; omit to search all mounted bases.' },
        limit: { type: 'integer', description: 'Max results for search/bases, default 8 and maximum 20.' },
        handle: { type: 'string', description: 'mode=read: exact handle returned by mode=search.' },
        offset: { type: 'integer', description: 'mode=read: character offset, default 0.' },
        maxChars: { type: 'integer', description: 'search: context budget in characters, default 6000; read: characters to return, default 12000; maximum 20000.' },
        expectedVersion: { type: 'integer', description: 'mode=read: version from search; mismatch is rejected.' },
      },
      required: [],
    },
    output: textOutput,
    isConcurrencySafe: () => true,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      const args = asRecord(raw)
      const mode = typeof args.mode === 'string' ? args.mode : (args.handle !== undefined && args.query === undefined ? 'read' : 'search')
      if (mode === 'bases') return String(await searchKnowledgeBaseTool(provider).execute(args, exec))
      if (mode === 'read') return String(await readTool(provider, codec).execute(args, exec))
      if (mode === 'wiki') return String(await wikiSearchTool(provider).execute({ ...(typeof args.query === 'string' ? { query: args.query } : {}), ...(typeof args.limit === 'number' ? { limit: Math.min(10, args.limit) } : {}) }, exec))
      if (mode !== 'search') throw new Error('mode must be search, wiki, bases or read')
      const agent = requireAgent(exec)
      const query = requireNonEmptyString(args.query, 'query', 6000)
      const limit = optionalInteger(args.limit, 'limit', 1, 20) ?? 8
      const recordUsage = usageRecorder(provider, agent)
      const allMounts = await resolveRecallMounts(provider, agent, exec.signal)
      const mounts = args.base === undefined ? allMounts : selectMounts(allMounts, requireNonEmptyString(args.base, 'base', 200))
      const kbIds = mounts.length > 0 ? mounts.map(m => m.knowledgeBaseId) : undefined
      const wikiHits = provider.searchWiki !== undefined
        ? await provider.searchWiki(query, { limit: 3, ...(kbIds ? { kbIds } : {}) }, exec.signal).catch(() => [])
        : []
      const wikiBlock = wikiHits.length > 0
        ? `[Wiki 结构化命中（优先参考，可用 wiki_read(slug) 读完整页）]\n${formatWikiHits(wikiHits, 1800)}`
        : ''
      if (mounts.length === 0) {
        return wikiBlock.length > 0 ? wikiBlock : 'No knowledge bases are mounted for recall in this session.'
      }
      const hits = await searchMountedKnowledge(provider, agent, mounts, query, limit, codec, exec.signal)
      const sessionId = agent.session.id
      const hitKeys = hits.map(hit => recallHitKey(hit))
      const { duplicates } = searchContextLedger.partition(sessionId, hitKeys)
      const overviews: Array<{ base: string; text: string }> = []
      for (const mount of mounts) {
        const overview = await provider.hierarchyOverview?.(mount.knowledgeBaseId).catch(() => undefined)
        if (overview !== undefined && overview.trim().length > 0) overviews.push({ base: mount.base.name, text: overview })
      }
      const budget = optionalInteger(args.maxChars, 'maxChars', 1000, 20_000) ?? 6000
      const built = assembleSearchContext({ query, hits, budgetChars: Math.max(1000, budget - wikiBlock.length), overviews, duplicateKeys: new Set(duplicates) })
      searchContextLedger.mark(sessionId, built.freshKeys)
      recordUsage('search', hits.map(hit => hit.entry.id))
      return wikiBlock.length > 0 ? `${wikiBlock}\n\n${built.text}` : built.text
    },
  }
}
function readTool(provider: KnowledgeProvider, codec: KnowledgeHandleCodec): ToolDefinitionLike {
  return {
    name: 'knowledge_read',
    description: 'Read one approved knowledge document using the exact short handle returned by knowledge_search. Handles are session-bound and may expire after restart or a source switch; search again on REFERENCE_UNAVAILABLE, never repeat the stale reference. Long documents are paginated; when a result says it was truncated, call again with the reported offset. Body truncation is separate from reference validity.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        handle: { type: 'string', description: 'Exact opaque handle returned by knowledge_search. Do not reconstruct it.' },
        offset: { type: 'integer', description: 'Character offset for continuing a long section; default 0.' },
        maxChars: { type: 'integer', description: 'Characters to return, default 12000 and maximum 20000.' },
        expectedVersion: { type: 'integer', description: 'Version returned by search; use when reading a passage offset. If changed, search again for its new location.' },
      },
      required: ['handle'],
    },
    output: textOutput,
    isConcurrencySafe: () => true,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      const agent = requireAgent(exec)
      const args = asRecord(raw)
      const handle = requireNonEmptyString(args.handle, 'handle', 4096)
      const offset = optionalInteger(args.offset, 'offset', 0, 1_000_000) ?? 0
      const maxChars = optionalInteger(args.maxChars, 'maxChars', 500, 20_000) ?? 12_000
      const expectedVersion = optionalInteger(args.expectedVersion, 'expectedVersion', 1, Number.MAX_SAFE_INTEGER)
      const recordUsage = usageRecorder(provider, agent)
      const { entry, mount } = await readMountedKnowledge(provider, agent, handle, codec, exec.signal)
      if (expectedVersion !== undefined && entry.version !== expectedVersion) {
        throw new Error('[DOCUMENT_VERSION_CHANGED] 文档已更新，请重新搜索获取新的段落位置；不要重试旧 offset。')
      }
      const chars = Array.from(entry.body), start = Math.min(offset, chars.length), end = Math.min(chars.length, start + maxChars)
      const startLine = 1 + (chars.slice(0, start).join('').match(/\n/g)?.length ?? 0)
      const endLine = startLine + (chars.slice(start, end).join('').replace(/\n$/, '').match(/\n/g)?.length ?? 0)
      const result = formatKnowledgeEntry(entry, mount, offset, maxChars, codec.citation(agent, entry, startLine, endLine))
      recordUsage('read', [entry.id])
      return result
    },
  }
}

function parseWritebackPolicy(value: unknown): KnowledgeBaseDraft['writebackPolicy'] | undefined {
  if (value === undefined) return undefined
  if (value !== 'conservative' && value !== 'proactive') {
    throw new Error('writebackPolicy must be conservative or proactive')
  }
  return value
}

async function resolveKnowledgeBase(
  provider: KnowledgeProvider,
  requested: string,
  signal?: AbortSignal,
): Promise<KnowledgeBase> {
  const folded = requested.toLocaleLowerCase('zh-CN')
  const matches = (await provider.listKnowledgeBases(signal)).filter(base => base.id === requested
    || base.name.toLocaleLowerCase('zh-CN') === folded)
  if (matches.length === 0) throw new Error(`knowledge base ${JSON.stringify(requested)} was not found in the active ${provider.mode} storage`)
  if (matches.length > 1) throw new Error(`knowledge base ${JSON.stringify(requested)} is ambiguous; use its exact id`)
  return matches[0] as KnowledgeBase
}

async function validateWritebackRoute(
  llm: LlmLike,
  provider: string,
  model: string,
  signal: AbortSignal,
): Promise<void> {
  try {
    await llm.resolveModelInfo(provider, model, signal)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`write-back model ${provider}/${model} is unavailable: ${detail}`)
  }
}

function formatKnowledgeBaseMutation(
  storage: KnowledgeProvider['mode'],
  operation: 'created' | 'updated',
  base: KnowledgeBase,
  warning?: string,
): string {
  return JSON.stringify({
    storage,
    operation,
    knowledgeBase: base,
    mountsChanged: false,
    ...warning ? { warning } : {},
    note: storage === 'remote'
      ? 'The central knowledge service was modified. No local copy was created or synchronized.'
      : 'The current DSH local knowledge database was modified. No remote copy was created or synchronized.',
  }, null, 2)
}

function requireAgent(exec: ToolRunContextLike): AgentLike {
  if (exec.agent === undefined) throw new Error('knowledge tools require a calling DSH agent')
  return exec.agent
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('tool arguments must be an object')
  return value as Record<string, unknown>
}

function requireNonEmptyString(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`${name} must be a non-empty string`)
  const result = value.trim()
  if (result.length > maxLength) throw new Error(`${name} must contain at most ${maxLength} characters`)
  return result
}

function optionalString(value: unknown, name: string, maxLength: number): string | undefined {
  if (value === undefined) return undefined
  return requireNonEmptyString(value, name, maxLength)
}

function optionalInteger(value: unknown, name: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isInteger(value) || Number(value) < min || Number(value) > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`)
  }
  return Number(value)
}

function optionalTrimmedString(value: unknown, name: string, maxLength: number): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error(`${name} must be a string`)
  const result = value.trim()
  if (result.length > maxLength) throw new Error(`${name} must contain at most ${maxLength} characters`)
  return result
}

function optionalStringArray(
  value: unknown,
  name: string,
  maxItems: number,
  maxLength: number,
): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > maxItems) throw new Error(`${name} must be an array with at most ${maxItems} items`)
  return value.map((item, index) => requireNonEmptyString(item, `${name}[${index}]`, maxLength))
}


/**
 * Wiki 检索：会话里"我记得知识库里有一页讲 X"时用它。
 * 与自动召回共用 provider.searchWiki，因此打分与页面一致。
 */

function skillListTool(provider: KnowledgeProvider): ToolDefinitionLike {
  return {
    name: 'skill_list',
    description: 'List the skill library: active/candidate skills with versions and recent proposals.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { status: { type: 'string', enum: ['active', 'candidate', 'rejected', 'deprecated'], description: 'Optional status filter.' } },
      required: [],
    },
    output: textOutput,
    isConcurrencySafe: () => true,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      requireAgent(exec)
      if (provider.listSkills === undefined) return 'This knowledge provider does not support the skill library.'
      const args = asRecord(raw)
      const status = typeof args.status === 'string' ? args.status : undefined
      const skills = provider.listSkills(status as 'active' | 'candidate' | 'rejected' | 'deprecated' | undefined)
      if (skills.length === 0) return '技能库为空：先用 skill_harvest 从 Wiki 生成候选。'
      const lines = skills.map(skill => `- ${skill.name}（${skill.status}，v${skill.version}，用 ${skill.usageCount} 次）· scope: ${skill.modelScope.join(', ')}`)
      return ['技能库：', ...lines].join('\n')
    },
  }
}

function skillHarvestTool(ctx: RuntimeContextLike, provider: KnowledgeProvider): ToolDefinitionLike {
  return {
    name: 'skill_harvest',
    description: 'Harvest a skill candidate from the knowledge base Wiki using the current session model. Produces a candidate plus a recorded proposal; nothing becomes active without skill_apply.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        knowledgeBaseId: { type: 'string', description: 'Knowledge base to harvest from.' },
        limit: { type: 'integer', description: 'How many Wiki pages to read, default 5, maximum 10.' },
        targetSkill: { type: 'string', description: 'Optional existing skill name to update instead of creating.' },
      },
      required: ['knowledgeBaseId'],
    },
    output: textOutput,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      const agent = requireAgent(exec)
      const args = asRecord(raw)
      const knowledgeBaseId = requireNonEmptyString(args.knowledgeBaseId, 'knowledgeBaseId', 200)
      const limit = optionalInteger(args.limit, 'limit', 1, 10) ?? 5
      if (provider.listWikiPages === undefined || provider.saveSkillCandidate === undefined) {
        return 'This knowledge provider does not support skill harvesting.'
      }
      const pages = provider.listWikiPages(knowledgeBaseId).slice(0, limit)
      if (pages.length === 0) return '这个知识库还没有 Wiki 页：先 wiki_build 再 harvest。'
      const route = resolveSessionModelRoute(agent)
      if (route === undefined) return 'Cannot harvest: this session has no resolved model route yet.'
      const callModel = async (request: { system: string; user: string; maxTokens: number }): Promise<string> => {
        let text = ''
        for await (const chunk of ctx.llm.stream({
          provider: route.provider,
          model: route.model,
          system: request.system,
          messages: [{ id: randomUUID(), role: 'user', content: [{ type: 'text', text: request.user }], source: { kind: 'plugin', plugin: 'dsh-knowledge:skill' } }],
          maxTokens: request.maxTokens,
          temperature: 0.2,
          signal: exec.signal,
        })) {
          if (chunk.type === 'text-delta' && typeof (chunk as { text?: string }).text === 'string') text += (chunk as { text: string }).text
        }
        return text
      }
      const result = await provider.saveSkillCandidate({
        knowledgeBaseId,
        pages: pages.map(page => ({ slug: page.slug, title: page.title, summary: page.summary, contentMd: page.contentMd, status: page.status })),
        ...(typeof args.targetSkill === 'string' && args.targetSkill.length > 0 ? { targetSkill: args.targetSkill } : {}),
        callModel,
      })
      return [
        '技能候选：' + (result.name ?? '（未生成）') + ' · ' + result.decision,
        result.reason ? 'reason: ' + result.reason : '',
        result.hash ? 'proposal: ' + result.hash : '',
        '确认后用 skill_apply 落地（不会自动激活）。',
      ].filter(line => line.length > 0).join('\n')
    },
  }
}

function skillFuelTool(ctx: RuntimeContextLike, provider: KnowledgeProvider): ToolDefinitionLike {
  return {
    name: 'knowledge_skill_fuel',
    description: 'Use selected Office/Wiki-backed knowledge documents as fuel to create or refine a skill candidate. action=list lists skills; action=propose_from_docs or evolve generates a candidate/proposal. Nothing becomes active without skill_apply.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'propose_from_docs', 'evolve'] },
        entryIds: { type: 'array', items: { type: 'string' }, description: 'Knowledge entry ids used as fuel, maximum 10.' },
        knowledgeBaseId: { type: 'string', description: 'Optional target knowledge base.' },
        targetSkill: { type: 'string', description: 'Existing skill name for evolve.' },
        status: { type: 'string', enum: ['active', 'candidate', 'rejected', 'deprecated'], description: 'Status filter for action=list.' },
      },
      required: ['action'],
    },
    output: textOutput,
    isConcurrencySafe: () => false,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      const agent = requireAgent(exec)
      const args = asRecord(raw)
      if (args.action === 'list') {
        if (provider.listSkills === undefined) return 'This knowledge provider does not support skills.'
        const status = args.status === 'active' || args.status === 'candidate' || args.status === 'rejected' || args.status === 'deprecated' ? args.status : undefined
        const skills = provider.listSkills(status)
        return JSON.stringify({ skills, proposals: provider.listSkillProposals?.() ?? [] })
      }
      if (args.action !== 'propose_from_docs' && args.action !== 'evolve') return 'action must be list, propose_from_docs or evolve.'
      const entryIds = Array.isArray(args.entryIds)
        ? args.entryIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).slice(0, 10)
        : []
      if (entryIds.length === 0) return 'entryIds is required.'
      if (provider.fuelSkillFromEntries === undefined) return 'This knowledge provider does not support document-driven skills.'
      const sessionRoute = resolveSessionModelRoute(agent)
      const settings = sessionRoute === undefined ? await provider.getSettings() : undefined
      const route = sessionRoute ?? (settings?.writebackProvider !== undefined && settings.writebackModel !== undefined
        ? { provider: settings.writebackProvider, model: settings.writebackModel }
        : undefined)
      if (route === undefined) return 'Cannot generate skill: this session has no resolved model route yet.'
      const callModel = async (request: { system: string; user: string; maxTokens: number }): Promise<string> => {
        let text = ''
        for await (const chunk of ctx.llm.stream({
          provider: route.provider,
          model: route.model,
          system: request.system,
          messages: [{ id: randomUUID(), role: 'user', content: [{ type: 'text', text: request.user }], source: { kind: 'plugin', plugin: 'dsh-knowledge:skill-fuel' } }],
          maxTokens: request.maxTokens,
          temperature: 0.2,
          signal: exec.signal,
        })) {
          if (chunk.type === 'text-delta' && typeof (chunk as { text?: string }).text === 'string') text += (chunk as { text: string }).text
        }
        return text
      }
      const result = await provider.fuelSkillFromEntries({
        entryIds,
        ...(typeof args.knowledgeBaseId === 'string' && args.knowledgeBaseId.trim() ? { knowledgeBaseId: args.knowledgeBaseId.trim() } : {}),
        ...(typeof args.targetSkill === 'string' && args.targetSkill.trim() ? { targetSkill: args.targetSkill.trim() } : {}),
        callModel,
      })
      return [
        '技能候选：' + (result.name ?? '（未生成）') + ' · ' + result.decision,
        result.reason ? 'reason: ' + result.reason : '',
        result.hash ? 'proposal: ' + result.hash : '',
        '确认后用 skill_apply 落地（不会自动激活）。',
      ].filter(Boolean).join('\n')
    },
  }
}

function skillApplyTool(provider: KnowledgeProvider): ToolDefinitionLike {
  return {
    name: 'skill_apply',
    description: 'Accept a skill candidate/proposal: writes it as active, projects SKILL.md to the knowledge skills directory, and records the version.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string', description: 'Skill name (kebab-case).' },
        contentMd: { type: 'string', description: 'Full SKILL.md content to accept.' },
        action: { type: 'string', enum: ['create', 'update'], description: 'create when new, update when replacing an existing skill.' },
      },
      required: ['name', 'contentMd'],
    },
    output: textOutput,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      requireAgent(exec)
      if (provider.applySkillProposal === undefined) return 'This knowledge provider does not support skills.'
      const args = asRecord(raw)
      const name = requireNonEmptyString(args.name, 'name', 200)
      const contentMd = requireNonEmptyString(args.contentMd, 'contentMd', 60_000)
      const action = args.action === 'update' ? 'update' : 'create'
      const result = await provider.applySkillProposal({ name, action, contentMd })
      return `技能已激活：${result.name} v${result.version}${result.path ? ' · ' + result.path : ''}`
    },
  }
}

function skillRollbackTool(provider: KnowledgeProvider): ToolDefinitionLike {
  return {
    name: 'skill_rollback',
    description: 'Roll a skill back to a previous version and re-project SKILL.md.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string', description: 'Skill name.' },
        version: { type: 'integer', description: 'Target version number.' },
      },
      required: ['name', 'version'],
    },
    output: textOutput,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      requireAgent(exec)
      if (provider.rollbackSkill === undefined) return 'This knowledge provider does not support skills.'
      const args = asRecord(raw)
      const name = requireNonEmptyString(args.name, 'name', 200)
      const version = optionalInteger(args.version, 'version', 1, 1_000_000)
      if (version === undefined) throw new Error('version is required')
      const result = await provider.rollbackSkill(name, version)
      return `已回滚：${result.name} → v${result.version}`
    },
  }
}

function artifactArchiveTool(archive: ArtifactArchiveLike): ToolDefinitionLike {
  return {
    name: 'knowledge_artifact_archive',
    description: 'Archive a local file into the knowledge artifact store, including raw HTML snapshots. Stores the bytes plus an index record; re-archiving the same path updates the same artifact. Use for provenance files that should be kept verbatim next to a parsed knowledge document.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Absolute local file path.' },
        title: { type: 'string', description: 'Optional description shown in the artifact browser.' },
        knowledgeBaseName: { type: 'string', description: 'Archive into this knowledge base by name; created when missing. Omit for the default artifact base.' },
      },
      required: ['path'],
    },
    output: textOutput,
    isConcurrencySafe: () => false,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      const agent = requireAgent(exec)
      const args = asRecord(raw)
      const path = requireNonEmptyString(args.path, 'path', 4000)
      const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim().slice(0, 200) : undefined
      const knowledgeBaseName = typeof args.knowledgeBaseName === 'string' && args.knowledgeBaseName.trim()
        ? args.knowledgeBaseName.trim().slice(0, 100)
        : undefined
      const summary = await archive.ingest(
        [{ path, source: 'presented', ...(title === undefined ? {} : { description: title }) }],
        {
          sessionId: agent.session.id,
          ...(agent.session.header.cwd === undefined ? {} : { cwd: agent.session.header.cwd }),
          ...(knowledgeBaseName === undefined ? {} : { knowledgeBaseName }),
          turn: 0,
        },
      )
      const item = summary.items?.[0]
      if (item === undefined) throw new Error('归档没有返回结果')
      if (item.action === 'failed') throw new Error(item.reason ?? '归档失败')
      return JSON.stringify({
        saved: item.action !== 'skipped',
        action: item.action,
        path: item.path ?? path,
        ...(item.entryId === undefined ? {} : { entryId: item.entryId }),
        ...(item.knowledgeBaseId === undefined ? {} : { knowledgeBaseId: item.knowledgeBaseId }),
        ...(item.bytes === undefined ? {} : { bytes: item.bytes }),
        ...(item.reason === undefined ? {} : { reason: item.reason }),
      })
    },
  }
}

async function ensureKnowledgeBase(provider: KnowledgeProvider, name: string, signal?: AbortSignal): Promise<string> {
  const bases = await provider.listKnowledgeBases(signal)
  const found = bases.find(base => base.name === name)
  if (found !== undefined) return found.id
  const created = await provider.createKnowledgeBase({
    name,
    description: '由插件按名称自动创建的目标知识库。',
    defaultTags: [],
    extractionInstructions: '',
    writebackPolicy: 'conservative',
  }, signal)
  return created.id
}

function docLinkTool(provider: KnowledgeProvider): ToolDefinitionLike {
  return {
    name: 'knowledge_doc_link',
    description: 'Register a local file as a linked knowledge source without copying it. Parses Markdown/text, PDF, Word, Excel and PPT into a knowledge document; only the absolute source path, sha256, mtime and parsed Markdown are stored. Re-linking the same path updates the same document.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Absolute local file path.' },
        knowledgeBaseId: { type: 'string', description: 'Target knowledge base id; defaults to the built-in default base.' },
        knowledgeBaseName: { type: 'string', description: 'Target knowledge base by name; created automatically when it does not exist. Ignored when knowledgeBaseId is set.' },
        title: { type: 'string', description: 'Optional document title.' },
        fuelRole: { type: 'string', enum: ['none', 'sop', 'spec', 'template', 'postmortem'], description: 'Mark this document as Skill fuel.' },
      },
      required: ['path'],
    },
    output: textOutput,
    isConcurrencySafe: () => false,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      requireAgent(exec)
      const args = asRecord(raw)
      const path = requireNonEmptyString(args.path, 'path', 4000)
      if (provider.linkSource === undefined) return 'This knowledge provider does not support linked local files.'
      let knowledgeBaseId = typeof args.knowledgeBaseId === 'string' && args.knowledgeBaseId.trim() ? args.knowledgeBaseId.trim() : undefined
      if (knowledgeBaseId === undefined && typeof args.knowledgeBaseName === 'string' && args.knowledgeBaseName.trim()) {
        knowledgeBaseId = await ensureKnowledgeBase(provider, args.knowledgeBaseName.trim(), exec.signal)
      }
      const result = await provider.linkSource({
        path,
        ...(knowledgeBaseId === undefined ? {} : { knowledgeBaseId }),
        ...(typeof args.title === 'string' && args.title.trim() ? { title: args.title.trim() } : {}),
        ...(typeof args.fuelRole === 'string' ? { fuelRole: args.fuelRole as 'none' | 'sop' | 'spec' | 'template' | 'postmortem' } : {}),
      })
      return [
        `已${result.refreshed ? '刷新' : '登记'}外链文档：${result.title}`,
        `entryId：${result.entryId}`,
        `知识库：${result.knowledgeBaseId}`,
        `源文件：${result.sourcePath}`,
        `sha256：${result.sha256}`,
        `文本：${result.chars} 字符${result.truncated ? '（已截断）' : ''}`,
      ].join('\n')
    },
  }
}


function saveMarkdownTool(provider: KnowledgeProvider): ToolDefinitionLike {
  return {
    name: 'knowledge_save_markdown',
    description: 'Save Markdown into a named knowledge base in one call. Creates the knowledge base when it does not exist, so another plugin can persist extracted web content without knowing ids. Provide either markdown text or an absolute local path (the file is linked and parsed instead of copied).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string', description: 'Document title.' },
        markdown: { type: 'string', description: 'Markdown body to store. Ignored when path is given.' },
        path: { type: 'string', description: 'Absolute local file to link as the document source.' },
        knowledgeBaseId: { type: 'string', description: 'Target knowledge base id.' },
        knowledgeBaseName: { type: 'string', description: 'Target knowledge base by name; created automatically when missing. Ignored when knowledgeBaseId is set.' },
        group: { type: 'string', description: 'Document group inside the base. Defaults to 网页剪藏.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags.' },
        sourceUrl: { type: 'string', description: 'Original URL, stored with the document for traceability.' },
      },
      required: ['title'],
    },
    output: textOutput,
    isConcurrencySafe: () => false,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      requireAgent(exec)
      const args = asRecord(raw)
      const title = requireNonEmptyString(args.title, 'title', 400)
      let knowledgeBaseId = typeof args.knowledgeBaseId === 'string' && args.knowledgeBaseId.trim() ? args.knowledgeBaseId.trim() : undefined
      if (knowledgeBaseId === undefined && typeof args.knowledgeBaseName === 'string' && args.knowledgeBaseName.trim()) {
        knowledgeBaseId = await ensureKnowledgeBase(provider, args.knowledgeBaseName.trim(), exec.signal)
      }
      const group = typeof args.group === 'string' && args.group.trim() ? args.group.trim() : '网页剪藏'
      const path = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : undefined
      if (path !== undefined && provider.linkSource !== undefined) {
        const linked = await provider.linkSource({
          path,
          ...(knowledgeBaseId === undefined ? {} : { knowledgeBaseId }),
          title,
        })
        return [
          '已保存到知识库',
          '标题：' + linked.title,
          'entryId：' + linked.entryId,
          '知识库：' + linked.knowledgeBaseId,
          '来源文件：' + linked.sourcePath,
        ].join('\n')
      }
      const markdown = typeof args.markdown === 'string' ? args.markdown : ''
      if (markdown.trim().length === 0) return '要么给 markdown，要么给 path。'
      const tags = Array.isArray(args.tags) ? args.tags.filter((tag): tag is string => typeof tag === 'string') : []
      const baseId = knowledgeBaseId ?? (await ensureKnowledgeBase(provider, '资料库', exec.signal))
      const created = await provider.create({
        knowledgeBaseId: baseId,
        group,
        title,
        body: markdown,
        type: 'fact',
        tags,
        scope: { kind: 'global' },
        confidence: 0.8,
        ...(typeof args.sourceUrl === 'string' && args.sourceUrl.trim().length > 0
          ? { source: { evidence: 'explicit' as const } }
          : {}),
      }, exec.signal)
      return [
        '已保存到知识库',
        '标题：' + created.title,
        'entryId：' + created.id,
        '知识库：' + created.knowledgeBaseId,
        '分组：' + (created.group ?? group),
      ].join('\n')
    },
  }
}

function docRefreshTool(provider: KnowledgeProvider): ToolDefinitionLike {
  return {
    name: 'knowledge_doc_refresh',
    description: 'Re-parse a linked local document after its source file changed and update the same knowledge document.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: { entryId: { type: 'string', description: 'Linked knowledge entry id.' } },
      required: ['entryId'],
    },
    output: textOutput,
    isConcurrencySafe: () => false,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      requireAgent(exec)
      const entryId = requireNonEmptyString(asRecord(raw).entryId, 'entryId', 200)
      if (provider.refreshLinkedSource === undefined) return 'This knowledge provider does not support linked sources.'
      const result = await provider.refreshLinkedSource(entryId)
      return JSON.stringify(result)
    },
  }
}

function officeQueryTool(provider: KnowledgeProvider): ToolDefinitionLike {
  return {
    name: 'knowledge_office_query',
    description: 'Read schema or run a bounded read-only SELECT over an Excel/CSV linked source. Use action=schema first to learn sheet/table and column names; results are capped at 50 rows. Never returns the whole spreadsheet.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        entryId: { type: 'string', description: 'Linked knowledge entry id.' },
        sourcePath: { type: 'string', description: 'Absolute Excel/CSV path when no entryId is available.' },
        action: { type: 'string', enum: ['schema', 'sql'], description: 'schema or sql.' },
        sql: { type: 'string', description: 'Single read-only SELECT for action=sql.' },
      },
      required: ['action'],
    },
    output: textOutput,
    isConcurrencySafe: () => true,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      requireAgent(exec)
      const args = asRecord(raw)
      const entryId = typeof args.entryId === 'string' ? args.entryId.trim() : ''
      const sourcePath = typeof args.sourcePath === 'string' ? args.sourcePath.trim() : ''
      let path = sourcePath
      if (path.length === 0 && entryId.length > 0) {
        if (provider.refreshLinkedSourceIfChanged !== undefined) await provider.refreshLinkedSourceIfChanged(entryId)
        if (provider.linkedSourcePath === undefined) return 'This knowledge provider does not expose linked source paths.'
        path = (await provider.linkedSourcePath(entryId)) ?? ''
      }
      if (path.length === 0) return 'entryId or sourcePath is required.'
      if (args.action === 'schema') return JSON.stringify(await readOfficeSchema(path))
      if (args.action !== 'sql') return 'action must be schema or sql.'
      const sql = requireNonEmptyString(args.sql, 'sql', 4000)
      return JSON.stringify(await queryOfficeFile(path, sql))
    },
  }
}

function wikiSearchTool(provider: KnowledgeProvider, name = 'wiki_search'): ToolDefinitionLike {
  return {
    name,
    description: 'Search the knowledge-base Wiki (structured pages compiled on ingest) or read the global Wiki navigation map (mode="index"). Preferred low-token lookup for rules, architecture, procedures and prior conclusions; read a page with wiki_read.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mode: { type: 'string', enum: ['search', 'index'], description: 'search (default): keyword search; index: return the full Wiki navigation map (slug, title, summary).' },
        query: { type: 'string', description: 'Topic or question keywords (required when mode="search").' },
        knowledgeBaseIds: { type: 'array', items: { type: 'string' }, description: 'Optional mounted knowledge-base ids to search.' },
        limit: { type: 'integer', description: 'Maximum pages, default 5, maximum 10.' },
      },
      required: [],
    },
    output: textOutput,
    isConcurrencySafe: () => true,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      requireAgent(exec)
      const args = asRecord(raw)
      const mode = args.mode === 'index' ? 'index' : 'search'
      const rawQuery = typeof args.query === 'string' ? args.query.trim() : ''
      if (mode === 'index' || rawQuery.length === 0) {
        if (provider.wikiIndexMarkdown === undefined) return 'This knowledge provider does not support a Wiki index.'
        const markdown = provider.wikiIndexMarkdown()
        return markdown.length > 0 ? markdown.slice(0, 6000) : 'Wiki index is empty. Build Wiki pages first.'
      }
      const query = requireNonEmptyString(rawQuery, 'query', 2000)
      const limit = optionalInteger(args.limit, 'limit', 1, 10) ?? 5
      const kbIds = Array.isArray(args.knowledgeBaseIds)
        ? args.knowledgeBaseIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        : undefined
      if (provider.searchWiki === undefined) return 'This knowledge provider does not support Wiki search.'
      const hits = await provider.searchWiki(query, { limit, ...(kbIds === undefined ? {} : { kbIds }) }, exec.signal)
      if (hits.length === 0) return 'No Wiki page matched. Try knowledge_search for raw documents.'
      return formatWikiHits(hits, 6000)
    },
  }
}

function wikiReadTool(provider: KnowledgeProvider, name = 'wiki_read'): ToolDefinitionLike {
  return {
    name,
    description: 'Read one Wiki page by slug (from wiki_search). Returns its status, citations and Markdown body.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { slug: { type: 'string', description: 'Page slug returned by wiki_search.' } },
      required: ['slug'],
    },
    output: textOutput,
    isConcurrencySafe: () => true,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      const agent = requireAgent(exec)
      const slug = requireNonEmptyString(asRecord(raw).slug, 'slug', 200)
      if (provider.getWikiPage === undefined) return 'This knowledge provider does not support Wiki pages.'
      const page = await provider.getWikiPage(slug, exec.signal)
      if (page === undefined) return 'No Wiki page with slug "' + slug + '".'
      if (provider.ledger !== undefined) {
        const check = provider.ledger.checkOrRecordRead({
          sessionId: agent.session.id,
          resourceId: `wiki:${page.slug}`,
          sectionKey: 'full',
          version: page.pipelineVersion,
          turn: 1,
          digest: page.summary || page.title,
        })
        if (check.alreadyRead) {
          return JSON.stringify({
            alreadyRead: true,
            resourceId: `wiki:${page.slug}`,
            readAtTurn: check.readAtTurn,
            version: check.version,
            digest: check.digest,
            hint: '本会话已读取过该未变更 Wiki 页，请直接复用上文结论。',
          })
        }
      }
      const head = ['# ' + page.title, 'slug: ' + page.slug + ' · status: ' + page.status + ' · version(pipeline): ' + page.pipelineVersion]
      if (page.reason) head.push('note: ' + page.reason)
      return [...head, '', page.contentMd].join('\n')
    },
  }
}

/** 读一条知识条目（文档的"可编辑正文"就是它），带 version 供后续条件写。 */
function docReadTool(provider: KnowledgeProvider): ToolDefinitionLike {
  return {
    name: 'doc_read',
    description: 'Read one knowledge document/entry by id, including its editable body and current version. Use the returned version as expectedVersion when calling doc_apply_edit.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { id: { type: 'string', description: 'Knowledge entry id.' } },
      required: ['id'],
    },
    output: textOutput,
    isConcurrencySafe: () => true,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      requireAgent(exec)
      const id = requireNonEmptyString(asRecord(raw).id, 'id', 200)
      const entry = await provider.get(id, exec.signal)
      if (entry === undefined) return 'No knowledge entry with id "' + id + '".'
      return [
        '# ' + entry.title,
        'id: ' + entry.id + ' · version: ' + entry.version + ' · type: ' + entry.type + ' · status: ' + entry.status,
        'tags: ' + entry.tags.join(', '),
        '',
        entry.body,
      ].join('\n')
    },
  }
}

/**
 * 对正文做锚点替换并以版本号做乐观并发。
 * 锚点必须唯一命中；expectedVersion 不符则拒绝，绝不覆盖别人刚改的内容。
 */
function docApplyEditTool(provider: KnowledgeProvider): ToolDefinitionLike {
  return {
    name: 'doc_apply_edit',
    description: 'Apply anchor-based edits to a knowledge entry body. Each edit.target must appear exactly once in the current body. Fails without writing when expectedVersion does not match the current version.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Knowledge entry id (from doc_read).' },
        expectedVersion: { type: 'integer', description: 'Version returned by doc_read. Required.' },
        edits: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              target: { type: 'string', description: 'Exact text that must appear exactly once.' },
              content: { type: 'string', description: 'Replacement text (empty string deletes).' },
            },
            required: ['target', 'content'],
          },
        },
      },
      required: ['id', 'expectedVersion', 'edits'],
    },
    output: textOutput,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      requireAgent(exec)
      const args = asRecord(raw)
      const id = requireNonEmptyString(args.id, 'id', 200)
      const expectedVersion = optionalInteger(args.expectedVersion, 'expectedVersion', 1, 1_000_000)
      if (expectedVersion === undefined) throw new Error('expectedVersion is required')
      if (!Array.isArray(args.edits) || args.edits.length === 0) throw new Error('edits must be a non-empty array')
      const edits = args.edits.map((item, index) => {
        const record = asRecord(item)
        return {
          target: requireNonEmptyString(record.target, 'edits[' + index + '].target', 20_000),
          content: typeof record.content === 'string' ? record.content : (() => { throw new Error('edits[' + index + '].content must be a string') })(),
        }
      })

      const entry = await provider.get(id, exec.signal)
      if (entry === undefined) return 'No knowledge entry with id "' + id + '".'
      const applied = applyDocEdits(entry.body, edits)
      if (!applied.ok) {
        const failed = applied.failed
        const reason = failed?.reason === 'ambiguous' ? 'appears more than once' : failed?.reason === 'missing' ? 'was not found' : 'was empty'
        return 'Edit rejected: target #' + ((failed?.index ?? 0) + 1) + ' ' + reason + '. Nothing was written.'
      }
      const draft = {
        knowledgeBaseId: entry.knowledgeBaseId,
        title: entry.title,
        body: applied.text,
        type: entry.type,
        tags: entry.tags,
        scope: entry.scope,
        confidence: entry.confidence,
      }
      const updated = await provider.update(id, draft, exec.signal, expectedVersion)
      return [
        'Updated "' + updated.title + '" → version ' + updated.version,
        'diff: ' + summarizeDiff(entry.body, applied.text),
        'anchors applied: ' + applied.applied,
      ].join('\n')
    },
  }
}


/**
 * 为一篇知识条目生成/更新 Wiki。
 *
 * 模型路由来自**当前会话最近一条 assistant 消息**的 provider/model ——
 * 与 DSH「设置 → 模型」完全一致，插件不另存模型配置。
 * 没有可用路由时明确报错，而不是偷偷用别的模型。
 */
/** 把一次回答（或综合结论）回填为 Wiki 页，更新 index.md 与 log.md。 */
function wikiSaveAnswerTool(provider: KnowledgeProvider): ToolDefinitionLike {
  return {
    name: 'wiki_save_answer',
    description: 'Archive a high-value query answer, comparison, or synthesis as a persistent Wiki page with [[wikilink]] backlinks and query log entry.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string', description: 'Page title (stable subject).' },
        content: { type: 'string', description: 'Markdown answer to archive; [[slug]] links become page links.' },
        contentMd: { type: 'string', description: 'Alias of content (legacy compatibility).' },
        summary: { type: 'string', description: 'Optional one-line summary.' },
        knowledgeBaseId: { type: 'string', description: 'Target knowledge base id; defaults to the default base.' },
        kbId: { type: 'string', description: 'Alias of knowledgeBaseId (legacy compatibility).' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags.' },
      },
      required: ['title'],
    },
    output: textOutput,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      const args = asRecord(raw)
      const title = typeof args.title === 'string' ? args.title.trim() : ''
      const contentRaw = typeof args.content === 'string' ? args.content : typeof args.contentMd === 'string' ? args.contentMd : ''
      const content = contentRaw.trim()
      if (title.length === 0 || content.length === 0) throw new Error('wiki_save_answer needs title and content')
      if (provider.archiveWikiAnswer === undefined) return 'This knowledge provider does not support archiving Wiki answers.'
      const kbIdRaw = typeof args.knowledgeBaseId === 'string' && args.knowledgeBaseId.trim()
        ? args.knowledgeBaseId.trim()
        : typeof args.kbId === 'string' && args.kbId.trim()
          ? args.kbId.trim()
          : undefined
      const sessionId = exec.agent?.session.id
      const result = await provider.archiveWikiAnswer({
        ...(kbIdRaw ? { kbId: kbIdRaw } : {}),
        title, contentMd: content,
        ...(typeof args.summary === 'string' && args.summary.trim() ? { summary: args.summary.trim() } : {}),
        ...(Array.isArray(args.tags) ? { tags: args.tags.filter((tag): tag is string => typeof tag === 'string') } : {}),
        ...(sessionId ? { sessionId } : {}),
      }, exec.signal)
      return `Archived Wiki answer: ${result.title} ([[${result.slug}]]) in ${result.kbId}`
    },
  }
}

function wikiBuildTool(ctx: RuntimeContextLike, provider: KnowledgeProvider): ToolDefinitionLike {
  return {
    name: 'wiki_build',
    description: 'Compile one knowledge entry into Wiki pages (ingest-time Wiki). Uses the current session model; fails clearly when the session has no resolved model route yet.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Knowledge entry id to compile (single mode).' },
        knowledgeBaseId: { type: 'string', description: 'Batch mode: compile up to limit entries of this knowledge base.' },
        limit: { type: 'integer', description: 'Batch mode entry cap, default 5, maximum 10.' },
        maxPages: { type: 'integer', description: 'Maximum pages to generate, default 6, maximum 12.' },
        budgetTokens: { type: 'integer', description: 'Token budget for this build, default 8000.' },
      },
      required: [],
    },
    output: textOutput,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      const agent = requireAgent(exec)
      const args = asRecord(raw)
      const singleId = typeof args.id === 'string' && args.id.trim().length > 0 ? args.id.trim() : undefined
      const baseId = typeof args.knowledgeBaseId === 'string' && args.knowledgeBaseId.trim().length > 0 ? args.knowledgeBaseId.trim() : undefined
      if (singleId === undefined && baseId === undefined) throw new Error('wiki_build needs either id or knowledgeBaseId')
      const maxPages = optionalInteger(args.maxPages, 'maxPages', 1, 12) ?? 6
      const budgetTokens = optionalInteger(args.budgetTokens, 'budgetTokens', 500, 60_000) ?? 8000
      if (provider.buildWikiForEntry === undefined) return 'This knowledge provider does not support Wiki compilation.'

      const route = resolveSessionModelRoute(agent)
      if (route === undefined) {
        return 'Cannot build Wiki: this session has no resolved model route yet. Send one message in this session (so the model is known), then retry.'
      }

      const callModel = async (request: { system: string; user: string; maxTokens: number }): Promise<string> => {
        let text = ''
        for await (const chunk of ctx.llm.stream({
          provider: route.provider,
          model: route.model,
          system: request.system,
          messages: [{ id: randomUUID(), role: 'user', content: [{ type: 'text', text: request.user }], source: { kind: 'plugin', plugin: 'dsh-knowledge:wiki' } }],
          maxTokens: request.maxTokens,
          temperature: 0,
          signal: exec.signal,
        })) {
          if (chunk.type === 'text-delta' && typeof (chunk as { text?: string }).text === 'string') {
            text += (chunk as { text: string }).text
          }
        }
        return text
      }

      if (singleId !== undefined) {
        const result = await provider.buildWikiForEntry(singleId, { callModel, maxPages, budgetTokens }, exec.signal)
        return [
          'Wiki build ' + result.status + '（' + route.provider + '/' + route.model + '）',
          'pages: ' + result.pages + ' · tokens≈' + result.tokensEst,
          result.reason ? 'reason: ' + result.reason : '',
        ].filter(line => line.length > 0).join('\n')
      }

      const limit = optionalInteger(args.limit, 'limit', 1, 10) ?? 5
      const listed = await provider.list({ ...(baseId === undefined ? {} : { knowledgeBaseId: baseId }), limit, status: 'active' }, exec.signal)
      const lines: string[] = ['Batch Wiki build（' + route.provider + '/' + route.model + '，上限 ' + limit + ' 条）']
      for (const item of listed.items.slice(0, limit)) {
        try {
          const result = await provider.buildWikiForEntry(item.id, { callModel, maxPages, budgetTokens }, exec.signal)
          lines.push('- ' + item.title + ' → ' + result.status + '（' + result.pages + ' 页）')
        } catch (error) {
          lines.push('- ' + item.title + ' → 失败：' + (error instanceof Error ? error.message.slice(0, 120) : 'unknown'))
        }
      }
      return lines.join('\n')
    },
  }
}

/** 会话最近一条 assistant 消息的模型路由（与 DSH 设置一致，不另存配置）。 */
function resolveSessionModelRoute(agent: { session: { snapshotEvents(): readonly { type: string; data: Record<string, unknown> }[] } }): { provider: string; model: string } | undefined {
  const events = agent.session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'assistant/message') continue
    const data = event.data as { source?: { provider?: unknown; model?: unknown } }
    const provider = data.source?.provider
    const model = data.source?.model
    if (typeof provider === 'string' && typeof model === 'string' && provider.length > 0 && model.length > 0) {
      return { provider, model }
    }
  }
  return undefined
}

/** 统一的 Wiki 知识图谱工具：支持单页 1-2 跳邻居探索（neighbors）与全局图谱洞察（insights）。 */
function wikiGraphTool(provider: KnowledgeProvider): ToolDefinitionLike {
  return {
    name: 'wiki_graph',
    description: 'Explore the automatically extracted Wiki knowledge graph: action="neighbors" returns 1-hop and 2-hop related pages around a slug (4-signal relevance); action="insights" surfaces Louvain communities, surprising cross-community connections, and knowledge gaps.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['neighbors', 'insights'], description: 'neighbors: explore 1-2 hop neighbors around slug; insights: global communities, surprising connections and knowledge gaps.' },
        slug: { type: 'string', description: 'Wiki page slug to inspect (required when action="neighbors").' },
        knowledgeBaseId: { type: 'string', description: 'Optional knowledge base id filter.' },
        limit: { type: 'integer', description: 'Maximum neighbor count for action="neighbors", default 8, maximum 20.' },
      },
      required: ['action'],
    },
    output: textOutput,
    isConcurrencySafe: () => true,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      requireAgent(exec)
      const args = asRecord(raw)
      const action = args.action === 'neighbors' ? 'neighbors' : args.action === 'insights' ? 'insights' : ''
      const kbId = typeof args.knowledgeBaseId === 'string' && args.knowledgeBaseId.trim().length > 0 ? args.knowledgeBaseId.trim() : undefined

      if (action === 'neighbors') {
        const slug = typeof args.slug === 'string' ? args.slug.trim() : ''
        if (!slug) throw new Error('wiki_graph(action="neighbors") requires slug')
        const limit = optionalInteger(args.limit, 'limit', 1, 20) ?? 8
        if (provider.wikiGraphNeighbors === undefined) return 'This provider does not support Wiki knowledge graph queries.'
        const res = provider.wikiGraphNeighbors(slug, kbId, limit)
        if (!res.node) return `Wiki page not found in graph: ${slug}`
        if (res.neighbors.length === 0) return `「${res.node.label}」（${res.node.slug}，社区 #${res.node.community}）暂无关联邻居。`
        const lines = [
          `节点：${res.node.label}（${res.node.slug}，类型 ${res.node.type}，社区 #${res.node.community}，度数 ${res.node.linkCount}）`,
          '关联邻居（按 4-信号相关性排序）：',
          ...res.neighbors.map((n) => `- ${n.slug}（${n.hop} 跳，score ${n.score.toFixed(2)}，经由 ${n.via}）`),
        ]
        return lines.join('\n')
      }

      if (action === 'insights') {
        if (provider.wikiKnowledgeGraph === undefined) return 'This provider does not support Wiki knowledge graph insights.'
        const graph = provider.wikiKnowledgeGraph(kbId)
        const lines = [
          `Wiki 关系图洞察：${graph.nodes.length} 节点 · ${graph.edges.length} 边 · ${graph.communities.length} 社区 · ${graph.unresolved.length} 处未解析链接`,
        ]
        if (graph.communities.length > 0) {
          lines.push('', '## Louvain 知识社区')
          for (const c of graph.communities.slice(0, 6)) {
            lines.push(`- 社区 #${c.id}（${c.nodeCount} 页，内聚度 ${c.cohesion.toFixed(2)}，平均内部度 ${c.meanIntraDegree.toFixed(2)}）：${c.topNodes.join('、')}`)
          }
        }
        if (graph.surprisingConnections.length > 0) {
          lines.push('', '## 惊喜连接')
          for (const s of graph.surprisingConnections) {
            lines.push(`- ${s.source.label} ↔ ${s.target.label}（score ${s.score}：${s.reasons.join('、')}）`)
          }
        }
        if (graph.knowledgeGaps.length > 0) {
          lines.push('', '## 知识缺口（建议优先补齐或调研）')
          for (const g of graph.knowledgeGaps) {
            lines.push(`- [${g.type}] ${g.title}：${g.description} 建议：${g.suggestion}（研究词：${g.researchSeed.term}）`)
          }
        }
        return lines.join('\n')
      }

      throw new Error('wiki_graph action must be "neighbors" or "insights"')
    },
  }
}
