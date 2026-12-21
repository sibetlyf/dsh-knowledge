import type {
  KnowledgeDocumentGroup,
} from './document-groups.js'
import type { WikiSearchHit } from './wiki/search.js'
import type { WikiPageRecord } from './wiki/store.js'
import type { LinkedSourceInput, LinkedSourceResult } from './linked-source.js'
import type {
  CandidateProposal,
  CandidateBatchReviewResult,
  ExtractionJobCompletion,
  ExtractionJobRecord,
  KnowledgeCandidate,
  KnowledgeBase,
  KnowledgeBaseDraft,
  KnowledgeBasePatch,
  KnowledgeDraft,
  KnowledgeEntry,
  KnowledgeDocument,
  KnowledgeDocumentIndexRequest,
  KnowledgeDocumentIndexResult,
  KnowledgeStats,
  KnowledgeVersion,
  KnowledgeMount,
  KnowledgeMountBatch,
  KnowledgeMountBatchResult,
  KnowledgeMountDraft,
  KnowledgeMountTargetKind,
  KnowledgeSettings,
  KnowledgeSettingsPatch,
  ResolvedKnowledgeMount,
  DirectWriteResult,
  ListRequest,
  ListResult,
  ReviewDecision,
  SearchHit,
  SearchRequest,
} from './domain.js'
import type { KnowledgeNoteReference, KnowledgeNoteReferenceSource, NoteListRequest, NoteNode, NoteVersion } from './notes/domain.js'

/** Stable storage boundary shared by local SQLite and remote HTTP clients. */
export interface KnowledgeProvider {
  recordRecallIncident?(id: string, value: import('./recall-ranking.js').FrictionInput, signal?: AbortSignal): Promise<{ id: string }>
  recordRecallUsage?(usage: import('./recall-ranking.js').RecallUsage, signal?: AbortSignal): Promise<void>
  writebackProtocol?(signal?: AbortSignal): Promise<{ idempotentDirectWrites: boolean }>
  readonly mode: 'local' | 'remote'
  getSettings(signal?: AbortSignal): Promise<KnowledgeSettings>
  updateSettings(patch: KnowledgeSettingsPatch, signal?: AbortSignal): Promise<KnowledgeSettings>
  listKnowledgeBases(signal?: AbortSignal): Promise<KnowledgeBase[]>
  getKnowledgeBase(id: string, signal?: AbortSignal): Promise<KnowledgeBase | undefined>
  createKnowledgeBase(draft: KnowledgeBaseDraft, signal?: AbortSignal): Promise<KnowledgeBase>
  updateKnowledgeBase(id: string, draft: KnowledgeBaseDraft, signal?: AbortSignal): Promise<KnowledgeBase>
  patchKnowledgeBase(id: string, patch: KnowledgeBasePatch, signal?: AbortSignal): Promise<KnowledgeBase>
  assignKnowledgeBaseGroup(ids: string[], group: string, signal?: AbortSignal): Promise<KnowledgeBase[]>
  archiveKnowledgeBase(id: string, signal?: AbortSignal): Promise<KnowledgeBase>
  restoreKnowledgeBase(id: string, signal?: AbortSignal): Promise<KnowledgeBase>
  deleteKnowledgeBase(id: string, signal?: AbortSignal): Promise<void>
  listDocuments(knowledgeBaseId?: string, query?: string, signal?: AbortSignal): Promise<KnowledgeDocument[]>
  listDocumentGroups(knowledgeBaseId: string, signal?: AbortSignal): Promise<KnowledgeDocumentGroup[]>
  assignDocumentGroup(knowledgeBaseId: string, ids: string[], group: string, signal?: AbortSignal): Promise<KnowledgeEntry[]>
  listDocumentIndex(request: KnowledgeDocumentIndexRequest, signal?: AbortSignal): Promise<KnowledgeDocumentIndexResult>
  getDocument(id: string, signal?: AbortSignal): Promise<KnowledgeDocument | undefined>
  moveDocument(id: string, knowledgeBaseId: string, signal?: AbortSignal): Promise<KnowledgeEntry>
  /** Move every active document of one group, optionally renaming the group. */
  moveDocumentGroup(knowledgeBaseId: string, group: string, targetKnowledgeBaseId: string, targetGroup?: string, signal?: AbortSignal): Promise<{ moved: number }>
  listMounts(targetKind?: KnowledgeMountTargetKind, targetId?: string, signal?: AbortSignal): Promise<KnowledgeMount[]>
  upsertMount(draft: KnowledgeMountDraft, signal?: AbortSignal): Promise<KnowledgeMount>
  applyMountBatch(batch: KnowledgeMountBatch, signal?: AbortSignal): Promise<KnowledgeMountBatchResult>
  deleteMount(id: string, signal?: AbortSignal): Promise<void>
  resolveMounts(sessionId: string, projectId?: string, signal?: AbortSignal): Promise<ResolvedKnowledgeMount[]>
  search(request: SearchRequest, signal?: AbortSignal): Promise<SearchHit[]>
  stats(signal?: AbortSignal): Promise<KnowledgeStats>
  list(request: ListRequest, signal?: AbortSignal): Promise<ListResult<KnowledgeEntry>>
  get(id: string, signal?: AbortSignal): Promise<KnowledgeEntry | undefined>
  versions(id: string, signal?: AbortSignal): Promise<KnowledgeVersion[]>
  create(draft: KnowledgeDraft, signal?: AbortSignal): Promise<KnowledgeEntry>
  update(id: string, draft: KnowledgeDraft, signal?: AbortSignal, expectedVersion?: number): Promise<KnowledgeEntry>
  finalize(id: string, state: 'resolved' | 'complete', note?: string, signal?: AbortSignal): Promise<KnowledgeEntry>
  reopen(id: string, signal?: AbortSignal): Promise<KnowledgeEntry>
  archive(id: string, signal?: AbortSignal): Promise<KnowledgeEntry>
  delete(id: string, signal?: AbortSignal): Promise<void>
  listNotes(request?: NoteListRequest, signal?: AbortSignal): Promise<NoteNode[]>
  getNote(id: string, signal?: AbortSignal): Promise<NoteNode | undefined>
  readNote(id: string, signal?: AbortSignal): Promise<{ node: NoteNode; content: Uint8Array }>
  listNoteVersions(id: string, limit?: number, signal?: AbortSignal): Promise<NoteVersion[]>
  readNoteVersion(id: string, version: number, signal?: AbortSignal): Promise<{ node: NoteNode; version: NoteVersion; content: Uint8Array }>
  restoreNoteVersion(id: string, version: number, expectedVersion?: number, signal?: AbortSignal): Promise<NoteNode>
  createNoteFolder(name: string, parentId?: string | null, signal?: AbortSignal): Promise<NoteNode>
  createNoteDocument(name: string, parentId?: string | null, content?: string, signal?: AbortSignal): Promise<NoteNode>
  updateNoteContent(id: string, content: Uint8Array, signal?: AbortSignal, expectedVersion?: number, source?: string): Promise<NoteNode>
  renameNote(id: string, name: string, signal?: AbortSignal): Promise<NoteNode>
  moveNote(id: string, parentId: string | null, signal?: AbortSignal): Promise<NoteNode>
  deleteNote(id: string, signal?: AbortSignal): Promise<void>
  searchNotes(query: string, limit: number, signal?: AbortSignal): Promise<NoteNode[]>
  listKnowledgeNoteReferences(knowledgeId: string, signal?: AbortSignal): Promise<KnowledgeNoteReference[]>
  addKnowledgeNoteReference(
    knowledgeId: string,
    noteId: string,
    source: KnowledgeNoteReferenceSource,
    sourceSessionId?: string,
    signal?: AbortSignal,
  ): Promise<KnowledgeNoteReference>
  deleteKnowledgeNoteReference(knowledgeId: string, noteId: string, signal?: AbortSignal): Promise<void>
  propose(proposal: CandidateProposal, sourceKey?: string, signal?: AbortSignal): Promise<KnowledgeCandidate>
  writeDirect(proposal: CandidateProposal, sourceKey?: string, signal?: AbortSignal): Promise<DirectWriteResult>
  listCandidates(status: 'pending' | 'approved' | 'rejected', limit: number, signal?: AbortSignal): Promise<KnowledgeCandidate[]>
  review(id: string, decision: ReviewDecision, signal?: AbortSignal): Promise<KnowledgeCandidate>
  approvePendingBatch(limit: number, excludeIds?: string[], signal?: AbortSignal): Promise<CandidateBatchReviewResult>
  claimExtraction(sourceKey: string, signal?: AbortSignal): Promise<boolean>
  completeExtraction(sourceKey: string, completion: ExtractionJobCompletion | number, signal?: AbortSignal): Promise<void>
  failExtraction(sourceKey: string, error: string, signal?: AbortSignal): Promise<void>
  resetExtraction(sourceKey: string, signal?: AbortSignal): Promise<void>
  extractionJob(sourceKey: string, signal?: AbortSignal): Promise<ExtractionJobRecord | undefined>
  close(): Promise<void>

  /**
   * Wiki 检索（可选能力）。本地提供者实现；远程端未提供时调用方必须能降级。
   * 返回按相关性排序的命中，不含正文全文，只有摘要与片段。
   */
  searchWiki?(query: string, options: { kbIds?: string[]; limit?: number }, signal?: AbortSignal): Promise<WikiSearchHit[]>
  /** Wiki 全局目录 Markdown（index.md）；远程服务没有该能力时省略。 */
  wikiIndexMarkdown?(): string
  /** 登记本机外链文件：只保存路径与指纹，不复制源文件。 */
  linkSource?(input: LinkedSourceInput): Promise<LinkedSourceResult>
  /** 原文件 mtime/sha 变化后重新解析并更新同一知识文档。 */
  refreshLinkedSource?(entryId: string): Promise<LinkedSourceResult>
  /** 仅在 mtime/size 变化时刷新；无变化返回 undefined。 */
  refreshLinkedSourceIfChanged?(entryId: string): Promise<LinkedSourceResult | undefined>
  /** 外链文档对应的本机源文件路径。 */
  linkedSourcePath?(entryId: string): Promise<string | undefined>
  /** 以指定知识文档为燃料生成/更新技能候选；不自动激活。 */
  fuelSkillFromEntries?(input: {
    entryIds: string[]
    knowledgeBaseId?: string
    targetSkill?: string
    callModel: (request: { system: string; user: string; maxTokens: number }) => Promise<string>
  }): Promise<{ name?: string; decision: string; reason: string; hash?: string }>
  /**
   * 为一篇知识条目构建/更新 Wiki（可选能力）。callModel 由调用方注入，
   * 因此模型路由由上层决定（与 DSH 会话模型一致），提供者只管落库与校验。
   */
  buildWikiForEntry?(entryId: string, options: { callModel: (request: { system: string; user: string; maxTokens: number }) => Promise<string>; budgetTokens?: number; maxPages?: number; mode?: 'cot' | 'section' }, signal?: AbortSignal): Promise<{ status: string; pages: number; tokensEst: number; reason: string }>
  /** 技能库（可选能力） */
  listSkills?(status?: 'candidate' | 'active' | 'rejected' | 'deprecated'): Array<{ name: string; status: string; version: number; usageCount: number; modelScope: string[]; contentMd: string }>
  listSkillProposals?(name?: string, limit?: number): Array<{ hash: string; name: string; decision: string; delta: number; reason: string; createdAt: string }>
  applySkillProposal?(input: { name: string; action: 'create' | 'update'; contentMd: string }): Promise<{ name: string; version: number; path?: string }>
  rollbackSkill?(name: string, version: number): Promise<{ name: string; version: number; path?: string }>
  promoteSkill?(name: string): Promise<{ name: string; version: number; path?: string }>
  deprecateSkill?(name: string): boolean
  /** 跨文档实体页：从现有 Wiki 页中识别跨页实体并合并成实体页（可选能力） */
  buildWikiEntities?(options: { callModel: (request: { system: string; user: string; maxTokens: number }) => Promise<string>; kbId?: string; limit?: number }, signal?: AbortSignal): Promise<{ entities: number; pages: number }>
  /** L0 摘要（知识库级 .abstract.md）；system prompt 注入使用（可选能力） */
  hierarchyAbstract?(knowledgeBaseId: string): Promise<string | undefined>
  /** L1 结构化概览（知识库级 .overview.md） */
  hierarchyOverview?(knowledgeBaseId: string): Promise<string | undefined>
  /** 列出某知识库的 Wiki 页（可选能力） */
  listWikiPages?(kbId: string): WikiPageRecord[]
  /** 从 Wiki 页生成技能候选（可选能力；模型由调用方注入） */
  saveSkillCandidate?(input: {
    knowledgeBaseId: string
    pages: Array<{ slug: string; title: string; summary: string; contentMd: string; status: string }>
    targetSkill?: string
    callModel: (request: { system: string; user: string; maxTokens: number }) => Promise<string>
  }): Promise<{ name?: string; decision: string; reason: string; hash?: string }>

  /** 读取单个 Wiki 页（可选能力） */
  getWikiPage?(slug: string, signal?: AbortSignal): Promise<WikiPageRecord | undefined>

  /** Trinity 存储（场景/专家、记忆、会话 L0 快照、调用链 DAG），仅本地提供者具备 */
  readonly trinity?: import('./trinity/store.js').TrinityStore
  /** 会话级渐进式探索账本（防重复读/防重复搜），仅本地提供者具备 */
  readonly ledger?: import('./trinity/exploration-ledger.js').SessionExplorationLedger
  /** 激活指定场景/专家，返回 L1 紧凑简报并自动记录调用链 DAG */
  activateExpert?(input: {
    sceneIdOrAlias: string
    sessionId?: string
    turn?: number
  }, signal?: AbortSignal): Promise<{
    sceneId: string
    sceneName: string
    expertId: string
    expertName: string
    brief: string
    memoryCount: number
    wikiCount: number
    docCount: number
    skillCount: number
  }>
  /** 计算 Obsidian 风格的 Wiki 图谱（含双向链接、反链、孤立页、目录树、Louvain 社区与洞察） */
  buildObsidianWikiGraph?(kbId?: string, signal?: AbortSignal): Promise<ObsidianWikiGraph>
  /** 自动抽取 Wiki 关系图、Louvain 社区与图谱洞察 */
  wikiKnowledgeGraph?(kbId?: string): import('./wiki/graph.js').WikiGraphSnapshot
  /** 查询单个 Wiki 页的 1–2 跳关联邻居 */
  wikiGraphNeighbors?(slug: string, kbId?: string, limit?: number): {
    node?: import('./wiki/graph.js').WikiGraphNode
    neighbors: import('./wiki/graph.js').GraphExpansionHit[]
  }
  /** 将对话中的高价值综合回答直接归档为 Wiki 页面 */
  archiveWikiAnswer?(input: {
    kbId?: string
    title: string
    summary?: string
    contentMd: string
    tags?: string[]
    sessionId?: string
    turn?: number
  }, signal?: AbortSignal): Promise<{ slug: string; title: string; kbId: string }>
}

export interface ObsidianWikiNode {
  slug: string
  kbId: string
  kbName: string
  title: string
  summary: string
  status: string
  updatedAt: string
  tags: string[]
  sceneId?: string
  outLinks: string[]
  inLinks: string[]
  degree: number
  orphan: boolean
  citations: Array<Record<string, unknown>>
  /** 自动抽取的页面类型（entity/concept/source/synthesis/...） */
  pageType?: string
  /** Louvain 社区编号 */
  community?: number
  /** 多级目录归属路径（例如 "AI-Notebook/Diffusion" 或 "知识库/概念"） */
  folderPath?: string
}

export interface ObsidianWikiGraph {
  nodes: ObsidianWikiNode[]
  edges: Array<{ source: string; target: string; kind: 'wikilink' | 'unresolved' | 'related' | 'co_source' | 'note_ref'; weight?: number }>
  orphans: string[]
  unresolved: Array<{ source: string; target: string }>
  folders: Array<{ kbId: string; kbName: string; count: number; slugs: string[] }>
  /** 资料库现有文档文件夹路径（形如 "<库名>/<多级文件夹>"），用于与 Wiki 多级目录联动 */
  entryFolders?: string[]
  /** Louvain 社区发现结果 */
  communities?: import('./wiki/graph.js').WikiCommunityInfo[]
  /** 惊喜连接洞察 */
  surprisingConnections?: import('./wiki/graph.js').SurprisingConnection[]
  /** 知识缺口洞察（孤立页 / 稀疏社区 / 桥接节点） */
  knowledgeGaps?: import('./wiki/graph.js').KnowledgeGap[]
}
