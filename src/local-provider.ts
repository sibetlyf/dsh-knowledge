import { basename, dirname, extname, join } from 'node:path'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { locateLinkedSource } from './document-locator.js'
import { migrateKnowledgeDatabase } from './storage/migrations.js'
import { FileRevisionTreeStore } from './revision-tree.js'
import { RemoteSourceStore } from './connectors.js'
import { KnowledgeV14Store } from './v14-store.js'
import { documentTitleQuery } from './search-query.js'
import { buildTwoStageFtsQueries, tokenizeForFts } from './retrieval/adaptive-search.js'
import { noteExcerptMarkdown, type NoteExcerptRequest } from './note-excerpt.js'
import {
  contentHash,
  DEFAULT_KNOWLEDGE_BASE_ID,
  newId,
  normalizeDraft,
  normalizeKnowledgeBaseDraft,
  normalizeKnowledgeBaseGroup,
  normalizeKnowledgeMountDraft,
  normalizeKnowledgeSettings,
  nowIso,
  type CandidateProposal,
  type CandidateBatchReviewResult,
  type CandidateChange,
  type ApiTokenRecord,
  type ExtractionJobCompletion,
  type ExtractionJobRecord,
  type KnowledgeCandidate,
  type KnowledgeBase,
  type KnowledgeBaseDraft,
  type KnowledgeBasePatch,
  type KnowledgeDraft,
  type KnowledgeEntry,
  type KnowledgeDocument,
  type KnowledgeDocumentIndexRequest,
  type KnowledgeDocumentIndexResult,
  type KnowledgeDocumentSummary,
  type KnowledgeStatus,
  type KnowledgeStats,
  type KnowledgeVersion,
  type KnowledgeMount,
  type KnowledgeMountBatch,
  type KnowledgeMountBatchResult,
  type KnowledgeMountDraft,
  type KnowledgeMountTargetKind,
  type KnowledgeSettings,
  type KnowledgeSettingsPatch,
  type ResolvedKnowledgeMount,
  type DirectWriteResult,
  type ListRequest,
  type ListResult,
  type ReviewDecision,
  type SearchHit,
  type SearchRequest,
  type TokenPermission,
} from './domain.js'
import type { KnowledgeProvider } from './provider.js'
import type { HierarchyIndex } from './hierarchy-index.js'
import { markdownHash, renderKnowledgeMarkdown } from './documents/markdown.js'
import { knowledgeDocumentPath } from './documents/path.js'
import { KnowledgeDocumentStore } from './documents/store.js'
import { WikiSkillService } from './wiki/service.js'
import { SkillStore } from './skills/store.js'
import { buildSkillProposalPrompt, materializeProposal, parseSkillProposal } from './skills/propose.js'
import { decideGate, proposalHash } from './skills/gate.js'
import { parseSkillMarkdown } from './skills/schema.js'
import { runWikiIngest } from './wiki/ingest.js'
import { runTwoStepCotWikiIngest } from './wiki/cot-ingest.js'
import { appendLog, formatLogLine, lintWiki, planCascadeSourceDelete, planWikiLintRepairs, renderWikiIndex, stripDeadWikilinks, type LintReport, type WikiLogKind } from './wiki/maintenance.js'
import { splitEntrySections } from './wiki/sections.js'
import { searchWikiPagesWithGraph, type WikiSearchHit } from './wiki/search.js'
import { extractWikiFrontmatter, type GraphExpansionHit, type WikiGraphSnapshot } from './wiki/graph.js'
import { fuseThreeWayCandidates, OpenVikingRetrievalAdapter } from './retrieval/openviking-adapter.js'
import type { WikiPageRecord } from './wiki/store.js'
import { linkedSourceMarkdown, readLinkedSource, type LinkedSourceInput, type LinkedSourceResult } from './linked-source.js'
import type { OcrConfig } from './ocr.js'
import { recognizePdf } from './artifacts/ocr.js'
import { enqueueDocumentProjection } from './documents/projection-queue.js'
import { applyKnowledgeTextEdits, mergeKnowledgeBodies } from './knowledge-merge.js'
import { normalizeFinalizationChange } from './document-lifecycle.js'
import { NoteStore } from './notes/store.js'
import { normalizeDocumentGroup, matchDocumentGroup, type KnowledgeDocumentGroup } from './document-groups.js'
import {
  type KnowledgeNoteReference,
  type KnowledgeNoteReferenceSource,
  type NoteListRequest,
  type NoteNode,
  type NoteReference,
  type NoteVersion,
} from './notes/domain.js'
import { compareNames } from './collation.js'
import { decodePageCursor, encodePageCursor } from './page-cursor.js'
import { RecallRankingStore, type RecallUsage, validateUsage } from './recall-ranking.js'
import { RetrievalIndex } from './retrieval-index.js'
import { TrinityStore } from './trinity/store.js'
import { SessionExplorationLedger } from './trinity/exploration-ledger.js'
import type { ObsidianWikiGraph, ObsidianWikiNode } from './provider.js'

type SqlRow = Record<string, unknown>

const ENTRY_COLUMNS = `
  id, knowledge_base_id, title, body, type, tags_json, scope_kind, scope_id, confidence,
  status, document_group, document_state, finalized_at, finalization_note, version, source_json, created_at, updated_at
`

const JOINED_ENTRY_COLUMNS = `
  e.id AS id, e.knowledge_base_id AS knowledge_base_id, e.title AS title, e.body AS body, e.type AS type,
  e.tags_json AS tags_json, e.document_group AS document_group, e.scope_kind AS scope_kind, e.scope_id AS scope_id,
  e.confidence AS confidence, e.status AS status, e.document_state AS document_state,
  e.finalized_at AS finalized_at, e.finalization_note AS finalization_note, e.version AS version,
  e.source_json AS source_json, e.created_at AS created_at, e.updated_at AS updated_at
`

const EXTRACTION_LEASE_MS = 15 * 60 * 1000

export class LocalKnowledgeProvider implements KnowledgeProvider {
  readonly recallRanking: RecallRankingStore
  readonly retrievalIndex: RetrievalIndex
  readonly trinity: TrinityStore
  readonly revisionTree: FileRevisionTreeStore
  readonly remoteSources: RemoteSourceStore
  readonly v14: KnowledgeV14Store
  readonly ledger: SessionExplorationLedger

  async recordRecallIncident(id: string, value: import('./recall-ranking.js').FrictionInput, signal?: AbortSignal): Promise<{ id: string }> {
    signal?.throwIfAborted()
    return this.recallRanking.incident(id, value)
  }
  readonly mode = 'local' as const
  readonly notes: NoteStore
  private readonly db: DatabaseSync
  private readonly documentStore: KnowledgeDocumentStore
  private readonly documentsReady: Promise<void>
  private batchReviewTail: Promise<void> = Promise.resolve()
  private closed = false
  private readonly linkedSourceRelocations = new Map<string, Promise<string | undefined>>()

  /**
   * @param options.sourceSearchRoots roots tried when a linked source file is no
   *   longer at its recorded path (defaults to cwd, the database directory and
   *   its parent, then the user's home directory).
   */
  constructor(path: string, private readonly options: { ocr?: OcrConfig; sourceSearchRoots?: string[] } = {}) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    const inMemory = path === ':memory:'
    const storageRoot = inMemory
      ? join(tmpdir(), `dsh-knowledge-${randomUUID()}`)
      : dirname(path)
    this.notes = new NoteStore(
      inMemory ? storageRoot : join(storageRoot, 'notes'),
      inMemory,
    )
    this.documentStore = new KnowledgeDocumentStore(join(storageRoot, 'documents'))
    this.dbPath = inMemory ? ':memory:' : path
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
    migrateKnowledgeDatabase(this.db, this.notes)
    this.recallRanking = new RecallRankingStore(this.db)
    this.retrievalIndex = new RetrievalIndex(this.db)
    this.trinity = new TrinityStore(this.db)
    this.revisionTree = new FileRevisionTreeStore(this.db)
    this.remoteSources = new RemoteSourceStore(this.db)
    this.v14 = new KnowledgeV14Store(this.db)
    this.ledger = new SessionExplorationLedger()
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='knowledge_candidates'").get()) {
      this.db.exec('CREATE INDEX IF NOT EXISTS knowledge_candidates_page ON knowledge_candidates(status, created_at DESC, id DESC);')
    }
    this.db.exec('CREATE TABLE IF NOT EXISTS note_excerpt_receipts (request_id TEXT PRIMARY KEY, input_hash TEXT NOT NULL, knowledge_id TEXT NOT NULL);')
    this.db.exec('CREATE TABLE IF NOT EXISTS writeback_receipts (source_key TEXT NOT NULL, proposal_hash TEXT NOT NULL, result_json TEXT NOT NULL, PRIMARY KEY(source_key, proposal_hash));')
    this.db.exec('CREATE TABLE IF NOT EXISTS knowledge_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);')
    this.ensureCjkFtsIndex()
    this.backfillArtifactSources()
    this.documentsReady = this.enqueueDocumentSync(() => this.syncAllDocuments())
    if (this.dbPath !== ':memory:') this.scheduleLinkedOcr(1500)
  }

  /** 从 FTS5 与中文预分词索引中移除指定条目（用于解析失败或归档隔离）。 */
  removeEntryFromFts(entryId: string): void {
    this.assertOpen()
    try { this.db.prepare('DELETE FROM knowledge_fts WHERE knowledge_id=?').run(entryId) } catch {}
    try { this.db.prepare('DELETE FROM knowledge_cjk_fts WHERE knowledge_id=?').run(entryId) } catch {}
  }

  /** 将托管文件（手动上传 / 对话上传附件 / 对话最终制品）统一落库至 knowledge_document_sources 与 knowledge_entry_meta。 */
  registerManagedFileSource(input: {
    entryId: string
    sourcePath: string
    sha256?: string
    sizeBytes?: number
    extension?: string
    originalFilename?: string
    sourceKind?: 'upload' | 'generated' | 'web_clip' | 'chat_note'
    pageCount?: number
    charCount?: number
    isOcr?: boolean
    ocrQuality?: '' | 'high' | 'medium' | 'low'
    folderId?: string
  }): void {
    this.assertOpen()
    let size = input.sizeBytes ?? 0
    let mtime = 0
    try {
      if (input.sourcePath && existsSync(input.sourcePath)) {
        const info = statSync(input.sourcePath)
        size = info.size
        mtime = Math.trunc(info.mtimeMs)
      }
    } catch {}
    const ext = (input.extension ?? '').replace(/^\./u, '').toLowerCase()
    this.db.prepare(`
      INSERT INTO knowledge_document_sources(
        entry_id,storage_mode,source_path,source_sha256,source_mtime_ms,source_size,
        extension,fuel_role,locator_map_json,table_schema_json,last_parsed_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(entry_id) DO UPDATE SET
        storage_mode='managed',
        source_path=excluded.source_path,
        source_sha256=excluded.source_sha256,
        source_mtime_ms=excluded.source_mtime_ms,
        source_size=excluded.source_size,
        extension=excluded.extension,
        last_parsed_at=excluded.last_parsed_at
    `).run(
      input.entryId, 'managed', input.sourcePath, input.sha256 ?? '', mtime, size,
      ext, 'none', '[]', null, nowIso(),
    )
    this.v14.upsertEntryMeta(input.entryId, {
      ...(input.folderId !== undefined ? { folderId: input.folderId } : {}),
      parseStatus: 'ready',
      parseStage: '已完成',
      parseProgress: 100,
      parseError: '',
      ...(input.pageCount !== undefined && input.pageCount > 0 ? { pageCount: input.pageCount } : {}),
      ...(input.charCount !== undefined ? { charCount: input.charCount } : {}),
      ...(input.isOcr !== undefined ? { isOcr: input.isOcr } : {}),
      ...(input.ocrQuality !== undefined ? { ocrQuality: input.ocrQuality } : {}),
      ...(input.sourceKind !== undefined ? { sourceKind: input.sourceKind } : {}),
      ...(input.originalFilename !== undefined ? { originalFilename: input.originalFilename } : {}),
      ...(input.sha256 !== undefined ? { contentSha256: input.sha256 } : {}),
      updatedBy: input.sourceKind === 'generated' ? 'AI 助手' : '当前账号',
    })
  }

  /** Artifact docs already carry entryId; expose their managed archive path and v1.4 metadata uniformly in SQLite. */
  private backfillArtifactSources(): void {
    if (this.dbPath === ':memory:') return
    const root = join(dirname(this.dbPath), 'artifacts')
    let index: unknown
    try { index = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as unknown } catch { return }
    if (index === null || typeof index !== 'object') return
    const records = (index as { artifacts?: Record<string, unknown> }).artifacts
    if (records === null || typeof records !== 'object') return
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO knowledge_document_sources(
        entry_id,storage_mode,source_path,source_sha256,source_mtime_ms,source_size,
        extension,fuel_role,locator_map_json,table_schema_json,last_parsed_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?)
    `)
    for (const value of Object.values(records)) {
      if (value === null || typeof value !== 'object') continue
      const record = value as Record<string, unknown>
      const entryId = typeof record.entryId === 'string' ? record.entryId : ''
      const blob = typeof record.blob === 'string' ? record.blob : ''
      if (entryId.length === 0) continue
      const original = typeof record.path === 'string' ? record.path : ''
      // 优先使用稳定的托管归档副本路径，确保所有上传/对话附件/最终制品统一由资料库管理
      const blobFull = blob.length > 0 ? join(root, blob) : ''
      const source = blobFull.length > 0 && existsSync(blobFull)
        ? blobFull
        : (original.length > 0 && existsSync(original) ? original : '')
      if (source.length === 0) continue
      let size = Number(record.size ?? 0)
      let mtime = 0
      try { const info = statSync(source); size = info.size; mtime = Math.trunc(info.mtimeMs) } catch {}
      const sha256 = String(record.sha256 ?? '')
      const ext = String(record.extension ?? '').replace(/^\./u, '').toLowerCase()
      insert.run(
        entryId, 'managed', source, sha256, mtime, size,
        ext, 'none', '[]', null, nowIso(),
      )
      // 仅对尚未建立 v1.4 元数据的历史条目回填，不覆盖用户已设置的目录/状态
      if (!this.v14.getEntryMeta(entryId)) {
        const rawSrc = typeof record.source === 'string' ? record.source : ''
        const sourceKind: 'upload' | 'generated' = rawSrc === 'upload' ? 'upload' : 'generated'
        const display = typeof record.display === 'string' ? record.display : ''
        const textChars = Number(record.textChars ?? 0)
        this.v14.upsertEntryMeta(entryId, {
          parseStatus: 'ready',
          parseStage: '已完成',
          parseProgress: 100,
          sourceKind,
          originalFilename: display,
          contentSha256: sha256,
          ...(textChars > 0 ? { charCount: textChars } : {}),
        })
      }
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('knowledge provider is closed')
  }

  async recordRecallUsage(usage: RecallUsage, _signal?: AbortSignal, namespace = 'local'): Promise<void> {
    this.assertOpen(); validateUsage(usage)
    // Telemetry is a narrowly scoped read-side effect, never document write authority.
    const mounts = await this.resolveMounts(usage.sessionId, usage.projectId)
    const allowed = mounts.filter(mount => mount.enabled && mount.recallEnabled && mount.base.status === 'active')
    const ids: string[] = []
    for (const id of new Set(usage.ids)) {
      const row = this.db.prepare('SELECT knowledge_base_id,status,scope_kind,scope_id,tags_json FROM knowledge_entries WHERE id=?').get(id) as SqlRow | undefined
      if (!row || row.status !== 'active' || (row.scope_kind === 'project' && row.scope_id !== usage.projectId)) continue
      const tags = JSON.parse(String(row.tags_json)) as string[]
      if (allowed.some(mount => mount.knowledgeBaseId === row.knowledge_base_id && (!mount.includeTags.length || mount.includeTags.some(tag => tags.includes(tag))) && !mount.excludeTags.some(tag => tags.includes(tag)))) ids.push(id)
    }
    if (ids.length) this.recallRanking.record({ ...usage, ids }, namespace)
  }

  async writebackProtocol(): Promise<{ idempotentDirectWrites: boolean }> { return { idempotentDirectWrites: true } }

  async getSettings(): Promise<KnowledgeSettings> {
    this.assertOpen()
    const row = this.db.prepare('SELECT writeback_policy,writeback_provider,writeback_model,updated_at FROM knowledge_settings WHERE id=1').get() as SqlRow
    const provider = row.writeback_provider == null ? undefined : String(row.writeback_provider)
    const model = row.writeback_model == null ? undefined : String(row.writeback_model)
    return {
      writebackPolicy: String(row.writeback_policy) as KnowledgeSettings['writebackPolicy'],
      ...provider === undefined || model === undefined ? {} : { writebackProvider: provider, writebackModel: model },
      updatedAt: String(row.updated_at),
    }
  }

  async updateSettings(input: KnowledgeSettingsPatch): Promise<KnowledgeSettings> {
    this.assertOpen()
    const patch = normalizeKnowledgeSettings(input)
    const updatedAt = nowIso()
    const current = await this.getSettings()
    const clearRoute = patch.writebackProvider === null || patch.writebackModel === null
    const next = {
      writebackPolicy: patch.writebackPolicy ?? current.writebackPolicy,
      ...clearRoute ? {} : patch.writebackProvider && patch.writebackModel
        ? { writebackProvider: patch.writebackProvider, writebackModel: patch.writebackModel }
        : current.writebackProvider && current.writebackModel ? { writebackProvider: current.writebackProvider, writebackModel: current.writebackModel } : {},
      updatedAt,
    }
    this.db.prepare('UPDATE knowledge_settings SET writeback_policy=?,writeback_provider=?,writeback_model=?,updated_at=? WHERE id=1')
      .run(next.writebackPolicy, next.writebackProvider ?? null, next.writebackModel ?? null, updatedAt)
    return next
  }

  async listKnowledgeBases(): Promise<KnowledgeBase[]> {
    this.assertOpen()
    return (this.db.prepare('SELECT * FROM knowledge_bases ORDER BY status, updated_at DESC, id').all() as SqlRow[])
      .map(rowToKnowledgeBase)
  }

  async getKnowledgeBase(id: string): Promise<KnowledgeBase | undefined> {
    this.assertOpen()
    const row = this.db.prepare('SELECT * FROM knowledge_bases WHERE id = ?').get(id) as SqlRow | undefined
    return row === undefined ? undefined : rowToKnowledgeBase(row)
  }

  async createKnowledgeBase(input: KnowledgeBaseDraft): Promise<KnowledgeBase> {
    this.assertOpen()
    await this.documentsReady
    const draft = normalizeKnowledgeBaseDraft(input)
    const timestamp = nowIso()
    const base: KnowledgeBase = { ...draft, id: newId(), status: 'active', createdAt: timestamp, updatedAt: timestamp }
    this.db.prepare(`
      INSERT INTO knowledge_bases(
        id,name,description,default_tags_json,extraction_instructions,writeback_policy,writeback_provider,writeback_model,status,created_at,updated_at,group_name
      ) VALUES(?,?,?,?,?,?,?,?,'active',?,?,?)
    `).run(
      base.id, base.name, base.description, JSON.stringify(base.defaultTags), base.extractionInstructions,
      base.writebackPolicy, base.writebackProvider ?? null, base.writebackModel ?? null, timestamp, timestamp, base.group ?? '',
    )
    await this.syncKnowledgeBaseManifestQueued(base.id)
    return base
  }

  async updateKnowledgeBase(id: string, input: KnowledgeBaseDraft): Promise<KnowledgeBase> {
    this.assertOpen()
    await this.documentsReady
    const current = await this.getKnowledgeBase(id)
    if (current === undefined) throw notFound('knowledge base', id)
    // Older clients omit grouping from their full editor payload; preserve it.
    const draft = normalizeKnowledgeBaseDraft({ ...input, group: input.group ?? current.group ?? '' })
    const updated: KnowledgeBase = {
      id: current.id,
      status: current.status,
      createdAt: current.createdAt,
      ...draft,
      updatedAt: nowIso(),
    }
    this.db.prepare(`
      UPDATE knowledge_bases SET
        name=?,description=?,default_tags_json=?,extraction_instructions=?,writeback_policy=?,writeback_provider=?,writeback_model=?,updated_at=?,group_name=?
      WHERE id=?
    `).run(
      updated.name, updated.description, JSON.stringify(updated.defaultTags), updated.extractionInstructions,
      updated.writebackPolicy, updated.writebackProvider ?? null, updated.writebackModel ?? null, updated.updatedAt, updated.group ?? '', id,
    )
    await this.syncKnowledgeBaseManifestQueued(id)
    return updated
  }

  async patchKnowledgeBase(id: string, patch: KnowledgeBasePatch): Promise<KnowledgeBase> {
    this.assertOpen()
    const current = await this.getKnowledgeBase(id)
    if (current === undefined) throw notFound('knowledge base', id)
    const clearRoute = patch.writebackProvider === null || patch.writebackModel === null
    const provider = typeof patch.writebackProvider === 'string' ? patch.writebackProvider : current.writebackProvider
    const model = typeof patch.writebackModel === 'string' ? patch.writebackModel : current.writebackModel
    return this.updateKnowledgeBase(id, {
      name: patch.name ?? current.name,
      group: patch.group === null ? '' : patch.group ?? current.group ?? '',
      description: patch.description ?? current.description,
      defaultTags: patch.defaultTags ?? current.defaultTags,
      extractionInstructions: patch.extractionInstructions ?? current.extractionInstructions,
      writebackPolicy: patch.writebackPolicy ?? current.writebackPolicy,
      ...clearRoute || provider === undefined || model === undefined ? {} : { writebackProvider: provider, writebackModel: model },
    })
  }

  async assignKnowledgeBaseGroup(ids: string[], value: string): Promise<KnowledgeBase[]> {
    this.assertOpen()
    await this.documentsReady
    const group = normalizeKnowledgeBaseGroup(value)
    const unique = [...new Set(ids)]
    if (!unique.length || unique.length > 1000) throw new Error('select 1-1000 knowledge bases')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const id of unique) {
        if (!this.db.prepare('SELECT id FROM knowledge_bases WHERE id=?').get(id)) throw notFound('knowledge base', id)
      }
      const update = this.db.prepare('UPDATE knowledge_bases SET group_name=?,updated_at=? WHERE id=?')
      const timestamp = nowIso()
      for (const id of unique) update.run(group, timestamp, id)
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
    for (const id of unique) await this.syncKnowledgeBaseManifestQueued(id)
    return (await this.listKnowledgeBases()).filter(base => unique.includes(base.id))
  }

  async archiveKnowledgeBase(id: string): Promise<KnowledgeBase> {
    this.assertOpen()
    if (id === DEFAULT_KNOWLEDGE_BASE_ID) throw conflict('the default knowledge base cannot be archived')
    const current = await this.getKnowledgeBase(id)
    if (current === undefined) throw notFound('knowledge base', id)
    if (current.status === 'archived') return current
    const updated: KnowledgeBase = { ...current, status: 'archived', updatedAt: nowIso() }
    this.transaction(() => {
      this.db.prepare("UPDATE knowledge_bases SET status='archived',updated_at=? WHERE id=?").run(updated.updatedAt, id)
      this.db.prepare('UPDATE knowledge_mounts SET enabled=0,updated_at=? WHERE knowledge_base_id=?').run(updated.updatedAt, id)
    })
    return updated
  }

  async restoreKnowledgeBase(id: string): Promise<KnowledgeBase> {
    this.assertOpen()
    const current = await this.getKnowledgeBase(id)
    if (current === undefined) throw notFound('knowledge base', id)
    if (current.status === 'active') return current
    const updated: KnowledgeBase = { ...current, status: 'active', updatedAt: nowIso() }
    this.db.prepare("UPDATE knowledge_bases SET status='active',updated_at=? WHERE id=?").run(updated.updatedAt, id)
    return updated
  }

  async deleteKnowledgeBase(id: string): Promise<void> {
    this.assertOpen()
    await this.documentsReady
    const base = await this.getKnowledgeBase(id)
    if (id === DEFAULT_KNOWLEDGE_BASE_ID) throw conflict('the default knowledge base cannot be deleted')
    if (base === undefined) throw notFound('knowledge base', id)
    if (base.status !== 'archived') throw conflict('knowledge base must be archived before deletion')
    await this.enqueueDocumentSync(() => this.documentStore.deleteBase(this.documentStore.baseDirectory(base)))
    try {
      this.transaction(() => {
        const row = this.db.prepare('SELECT status FROM knowledge_bases WHERE id=?').get(id) as SqlRow | undefined
        if (row === undefined) throw notFound('knowledge base', id)
        if (row.status !== 'archived') throw conflict('knowledge base must be archived before deletion')
        this.db.prepare(`
          DELETE FROM knowledge_candidates
          WHERE json_extract(draft_json, '$.knowledgeBaseId')=?
             OR target_id IN (SELECT id FROM knowledge_entries WHERE knowledge_base_id=?)
        `).run(id, id)
        this.db.prepare(`
          DELETE FROM knowledge_fts
          WHERE knowledge_id IN (SELECT id FROM knowledge_entries WHERE knowledge_base_id=?)
        `).run(id)
        this.db.prepare('DELETE FROM knowledge_entries WHERE knowledge_base_id=?').run(id)
        this.db.prepare('DELETE FROM knowledge_mounts WHERE knowledge_base_id=?').run(id)
        this.db.prepare('DELETE FROM knowledge_documents WHERE knowledge_base_id=?').run(id)
        this.db.prepare('DELETE FROM knowledge_bases WHERE id=?').run(id)
      })
    } catch (error) {
      await this.syncKnowledgeDocumentsQueued(id).catch(() => {})
      throw error
    }
  }

  async listDocuments(knowledgeBaseId?: string, query?: string): Promise<KnowledgeDocument[]> {
    this.assertOpen()
    await this.documentsReady
    const where: string[] = []
    const args: string[] = []
    if (knowledgeBaseId !== undefined) { where.push('knowledge_base_id=?'); args.push(knowledgeBaseId) }
    const text = query?.trim()
    if (text) {
      where.push('(title LIKE ? ESCAPE \'\\\' OR rel_path LIKE ? ESCAPE \'\\\' OR content LIKE ? ESCAPE \'\\\')')
      const like = `%${text.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`
      args.push(like, like, like)
    }
    const sql = `SELECT
      knowledge_documents.*,
      (SELECT source_path FROM knowledge_document_sources WHERE entry_id=knowledge_documents.id LIMIT 1) AS source_path,
      COALESCE(
        (SELECT source_size FROM knowledge_document_sources WHERE entry_id=knowledge_documents.id AND source_size > 0 LIMIT 1),
        LENGTH(CAST(content AS BLOB))
      ) AS size_bytes
    FROM knowledge_documents${where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`} ORDER BY knowledge_base_id, CASE WHEN rel_path='README.md' THEN 0 ELSE 1 END, rel_path`
    return (this.db.prepare(sql).all(...args) as SqlRow[]).map(rowToDocument)
  }

  async listDocumentIndex(request: KnowledgeDocumentIndexRequest): Promise<KnowledgeDocumentIndexResult> {
    this.assertOpen()
    await this.documentsReady
    const limit = Math.max(1, Math.min(request.limit, 100))
    const where: string[] = []
    const args: Array<string | number> = []
    const knowledgeBaseIds = request.knowledgeBaseIds === undefined
      ? undefined
      : [...new Set(request.knowledgeBaseIds.map(id => id.trim()).filter(Boolean))]
    if (knowledgeBaseIds !== undefined && knowledgeBaseIds.length === 0) return { items: [], total: 0 }
    if (knowledgeBaseIds !== undefined) {
      where.push(`knowledge_base_id IN (${knowledgeBaseIds.map(() => '?').join(',')})`)
      args.push(...knowledgeBaseIds)
    }
    if (request.activeKnowledgeBasesOnly) {
      where.push("knowledge_base_id IN (SELECT id FROM knowledge_bases WHERE status='active')")
    }
    if (request.group !== undefined && request.group.trim().length > 0) {
      where.push('document_group = ?')
      args.push(request.group.trim())
    }
    const query = request.query?.trim()
    if (query) {
      const like = `%${escapeSqlLike(query)}%`
      where.push(`(title LIKE ? ESCAPE '\\' OR rel_path LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\')`)
      args.push(like, like, like)
    }
    const sourceWhere = where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`
    const cursorWhere: string[] = []
    const cursorArgs: Array<string | number> = []
    if (request.cursor !== undefined) {
      const cursor = decodeDocumentCursor(request.cursor)
      cursorWhere.push(`(
        knowledge_base_id > ? OR
        (knowledge_base_id = ? AND sort_rank > ?) OR
        (knowledge_base_id = ? AND sort_rank = ? AND rel_path > ?) OR
        (knowledge_base_id = ? AND sort_rank = ? AND rel_path = ? AND id > ?)
      )`)
      cursorArgs.push(
        cursor.knowledgeBaseId,
        cursor.knowledgeBaseId, cursor.sortRank,
        cursor.knowledgeBaseId, cursor.sortRank, cursor.relPath,
        cursor.knowledgeBaseId, cursor.sortRank, cursor.relPath, cursor.id,
      )
    }
    const rows = this.db.prepare(`
      WITH document_index AS (
        SELECT
          id, knowledge_base_id, rel_path, title, entry_count, content_hash, document_group,
          document_state, finalized_at, finalization_note, source_session_id, source_origin, source_turn,
          created_at, updated_at,
          (SELECT source_path FROM knowledge_document_sources s
            WHERE s.entry_id=knowledge_documents.id) AS source_path,
          (SELECT provider FROM knowledge_remote_sources r
            WHERE r.entry_id=knowledge_documents.id) AS remote_provider,
          (SELECT provider_label FROM knowledge_remote_sources r
            WHERE r.entry_id=knowledge_documents.id) AS remote_provider_label,
          COALESCE(
            (SELECT source_size FROM knowledge_document_sources s
              WHERE s.entry_id=knowledge_documents.id AND s.source_size > 0),
            LENGTH(CAST(content AS BLOB))
          ) AS size_bytes,
          CASE WHEN rel_path='README.md' THEN 0 ELSE 1 END AS sort_rank
        FROM knowledge_documents${sourceWhere}
      )
      SELECT * FROM document_index
      ${cursorWhere.length === 0 ? '' : `WHERE ${cursorWhere.join(' AND ')}`}
      ORDER BY knowledge_base_id, sort_rank, rel_path, id
      LIMIT ?
    `).all(...args, ...cursorArgs, limit + 1) as SqlRow[]
    const pageRows = rows.slice(0, limit)
    const items = pageRows.map(rowToDocumentSummary)
    const last = pageRows.at(-1)
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS total FROM knowledge_documents${sourceWhere}`).get(...args) as SqlRow).total ?? 0)
    return {
      items,
      total,
      ...rows.length <= limit || last === undefined ? {} : {
        nextCursor: encodeDocumentCursor(
          String(last.knowledge_base_id), Number(last.sort_rank), String(last.rel_path), String(last.id),
        ),
      },
    }
  }

  async previewDocumentCleanup(input: { groups: string[]; olderThanDays: number }): Promise<{ total: number; groups: Array<{ group: string; count: number; sample: string[] }> }> {
    const rows = this.cleanupRows(input)
    const groups = new Map<string, { group: string; count: number; sample: string[] }>()
    for (const row of rows) {
      const group = String(row.document_group ?? '未分组')
      const entry = groups.get(group) ?? { group, count: 0, sample: [] }
      entry.count += 1
      if (entry.sample.length < 5) entry.sample.push(String(row.title ?? ''))
      groups.set(group, entry)
    }
    return { total: rows.length, groups: [...groups.values()].sort((a, b) => b.count - a.count) }
  }

  async archiveDocuments(input: { groups: string[]; olderThanDays: number; limit?: number }): Promise<{ archived: number }> {
    const rows = this.cleanupRows(input).slice(0, Math.max(1, Math.min(input.limit ?? 2000, 5000)))
    let archived = 0
    for (const row of rows) {
      try {
        await this.archive(String(row.id))
        archived += 1
      } catch {
        // One failed document must not abort the rest of the cleanup.
      }
    }
    return { archived }
  }

  private cleanupRows(input: { groups: string[]; olderThanDays: number }): SqlRow[] {
    const groups = [...new Set(input.groups.map(group => group.trim()).filter(Boolean))]
    if (groups.length === 0) return []
    const days = Math.max(1, Math.min(Math.trunc(input.olderThanDays), 3650))
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString()
    return this.db.prepare(`
      SELECT id,title,document_group FROM knowledge_documents
      WHERE entry_count=1 AND updated_at < ? AND document_group IN (${groups.map(() => '?').join(',')})
      ORDER BY updated_at ASC
    `).all(cutoff, ...groups) as SqlRow[]
  }

  async documentStats(): Promise<Array<{ knowledgeBaseId: string; group: string; count: number }>> {
    this.assertOpen(); await this.documentsReady
    return (this.db.prepare(`
      SELECT knowledge_base_id, document_group, COUNT(*) AS count
      FROM knowledge_documents GROUP BY knowledge_base_id, document_group
    `).all() as SqlRow[]).map(row => ({
      knowledgeBaseId: String(row.knowledge_base_id),
      group: String(row.document_group ?? ''),
      count: Number(row.count),
    }))
  }

  /** Compact repository overview for the small type/size card on the knowledge home. */
  async documentOverview(): Promise<{ total: number; totalBytes: number; byExtension: Array<{ extension: string; count: number; bytes: number }> }> {
    this.assertOpen(); await this.documentsReady
    const rows = this.db.prepare(`
      SELECT d.rel_path, d.title,
        (SELECT s.extension FROM knowledge_document_sources s WHERE s.entry_id = d.id LIMIT 1) AS source_extension,
        COALESCE(
          (SELECT s.source_size FROM knowledge_document_sources s
            WHERE s.entry_id = d.id AND s.source_size > 0),
          LENGTH(CAST(d.content AS BLOB))
        ) AS size_bytes
      FROM knowledge_documents d
    `).all() as SqlRow[]
    const buckets = new Map<string, { extension: string; count: number; bytes: number }>()
    let total = 0
    let totalBytes = 0
    for (const row of rows) {
      const name = String(row.rel_path || row.title || '')
      const base = name.split(/[\\/]/u).pop() ?? name
      const dot = base.lastIndexOf('.')
      const pathExtension = (dot > 0 ? base.slice(dot + 1) : 'md').trim().toLowerCase() || 'md'
      const sourceExtension = String(row.source_extension ?? '').trim().toLowerCase().replace(/^\./u, '')
      const extension = sourceExtension || pathExtension
      const bytes = Number(row.size_bytes ?? 0)
      const size = Number.isFinite(bytes) && bytes > 0 ? bytes : 0
      total += 1
      totalBytes += size
      const bucket = buckets.get(extension)
      if (bucket === undefined) buckets.set(extension, { extension, count: 1, bytes: size })
      else { bucket.count += 1; bucket.bytes += size }
    }
    const byExtension = [...buckets.values()].sort((left, right) => right.count - left.count || right.bytes - left.bytes || left.extension.localeCompare(right.extension))
    return { total, totalBytes, byExtension }
  }

  async getDocument(id: string): Promise<KnowledgeDocument | undefined> {
    this.assertOpen()
    await this.documentsReady
    const row = this.db.prepare('SELECT * FROM knowledge_documents WHERE id=?').get(id) as SqlRow | undefined
    return row === undefined ? undefined : rowToDocument(row)
  }

  async listDocumentGroups(knowledgeBaseId: string): Promise<KnowledgeDocumentGroup[]> {
    this.assertOpen()
    if (!await this.getKnowledgeBase(knowledgeBaseId)) throw notFound('knowledge base', knowledgeBaseId)
    return this.documentGroups(knowledgeBaseId)
  }

  private documentGroups(knowledgeBaseId: string): KnowledgeDocumentGroup[] {
    return (this.db.prepare("SELECT document_group,COUNT(*) AS count FROM knowledge_entries WHERE knowledge_base_id=? AND status='active' GROUP BY document_group ORDER BY document_group COLLATE NOCASE").all(knowledgeBaseId) as SqlRow[])
      .map(row => ({ name: String(row.document_group), count: Number(row.count) }))
  }

  private resolveDocumentGroup(baseId: string, name: string): string {
    return matchDocumentGroup(name, this.documentGroups(baseId).map(group => group.name))
  }

  async assignDocumentGroup(knowledgeBaseId: string, ids: string[], group: string): Promise<KnowledgeEntry[]> {
    this.assertOpen(); await this.documentsReady
    const name = normalizeDocumentGroup(group)
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 500 || ids.some(id => typeof id !== 'string')) throw inputError('请选择 1 到 500 篇文档')
    const entries = this.transaction(() => {
      if (!this.db.prepare("SELECT id FROM knowledge_bases WHERE id=? AND status='active'").get(knowledgeBaseId)) throw notFound('active knowledge base', knowledgeBaseId)
      const canonical = this.resolveDocumentGroup(knowledgeBaseId, name)
      const selected = [...new Set(ids)].map(id => {
        const row = this.db.prepare(`SELECT ${ENTRY_COLUMNS} FROM knowledge_entries WHERE id=?`).get(id) as SqlRow | undefined
        if (!row || row.knowledge_base_id !== knowledgeBaseId || row.status !== 'active') throw conflict('文档已移动、归档或删除，请刷新分组后重试')
        return rowToEntry(row)
      })
      return selected.map(current => this.setEntryGroup(current, canonical))
    })
    for (const entry of entries) await this.syncKnowledgeEntryQueued(entry.id)
    this.notifyDocumentsChanged(knowledgeBaseId)
    return entries
  }

  async renameDocument(id: string, title: string): Promise<KnowledgeEntry> {
    this.assertOpen(); await this.documentsReady
    const name = title.trim()
    if (name.length === 0 || name.length > 200) throw inputError('名称长度必须在 1 到 200 个字符之间')
    const row = this.db.prepare(`SELECT ${ENTRY_COLUMNS} FROM knowledge_entries WHERE id=?`).get(id) as SqlRow | undefined
    if (!row || row.status !== 'active') throw notFound('active knowledge document', id)
    const current = rowToEntry(row)
    const updated = { ...current, title: name, version: current.version + 1, updatedAt: nowIso() }
    this.db.prepare('UPDATE knowledge_entries SET title=?,version=?,updated_at=? WHERE id=?').run(name, updated.version, updated.updatedAt, id)
    this.writeVersion(updated, 'update')
    await this.syncKnowledgeEntryQueued(id)
    this.notifyDocumentsChanged(updated.knowledgeBaseId)
    return updated
  }

  async archiveDocument(id: string): Promise<KnowledgeEntry> {
    return this.archive(id)
  }

  private setEntryGroup(current: KnowledgeEntry, group: string): KnowledgeEntry {
    const canonical = this.resolveDocumentGroup(current.knowledgeBaseId, normalizeDocumentGroup(group))
    if ((current.group ?? '') === canonical) return current
    const updated = { ...current, group: canonical, version: current.version + 1, updatedAt: nowIso() }
    this.db.prepare('UPDATE knowledge_entries SET document_group=?,version=?,updated_at=? WHERE id=?').run(canonical, updated.version, updated.updatedAt, updated.id)
    this.writeVersion(updated, 'update')
    return updated
  }

  async listMounts(targetKind?: KnowledgeMountTargetKind, targetId?: string): Promise<KnowledgeMount[]> {
    this.assertOpen()
    const where: string[] = []
    const args: string[] = []
    if (targetKind !== undefined) { where.push('target_kind=?'); args.push(targetKind) }
    if (targetId !== undefined) { where.push('target_id=?'); args.push(targetId) }
    return (this.db.prepare(`SELECT * FROM knowledge_mounts${where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`} ORDER BY updated_at DESC`)
      .all(...args) as SqlRow[]).map(rowToMount)
  }

  async upsertMount(input: KnowledgeMountDraft): Promise<KnowledgeMount> {
    this.assertOpen()
    return this.upsertMountRow(input)
  }

  async applyMountBatch(batch: KnowledgeMountBatch): Promise<KnowledgeMountBatchResult> {
    this.assertOpen()
    if (batch.upserts.length + batch.deleteIds.length > 500) throw new Error('mount batch must contain at most 500 operations')
    const deleteIds = [...new Set(batch.deleteIds.map(id => id.trim()).filter(Boolean))]
    return this.transaction(() => {
      const mounts = batch.upserts.map(input => this.upsertMountRow(input))
      for (const id of deleteIds) {
        const result = this.db.prepare('DELETE FROM knowledge_mounts WHERE id=?').run(id)
        if (result.changes === 0) throw notFound('knowledge mount', id)
      }
      return { mounts, deletedIds: deleteIds }
    })
  }

  private upsertMountRow(input: KnowledgeMountDraft): KnowledgeMount {
    const draft = normalizeKnowledgeMountDraft(input)
    const base = this.db.prepare('SELECT status FROM knowledge_bases WHERE id=?').get(draft.knowledgeBaseId) as SqlRow | undefined
    if (base === undefined) throw notFound('knowledge base', draft.knowledgeBaseId)
    if (base.status !== 'active') throw conflict(`knowledge base "${draft.knowledgeBaseId}" is archived`)
    const previous = this.db.prepare(`
      SELECT * FROM knowledge_mounts WHERE target_kind=? AND target_id=? AND knowledge_base_id=?
    `).get(draft.targetKind, draft.targetId, draft.knowledgeBaseId) as SqlRow | undefined
    const timestamp = nowIso()
    const mount: KnowledgeMount = {
      ...draft,
      id: previous === undefined ? newId() : String(previous.id),
      createdAt: previous === undefined ? timestamp : String(previous.created_at),
      updatedAt: timestamp,
    }
    this.db.prepare(`
      INSERT INTO knowledge_mounts(
        id,target_kind,target_id,knowledge_base_id,enabled,recall_enabled,write_mode,
        include_tags_json,exclude_tags_json,extraction_instructions,created_at,updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(target_kind,target_id,knowledge_base_id) DO UPDATE SET
        enabled=excluded.enabled,recall_enabled=excluded.recall_enabled,write_mode=excluded.write_mode,
        include_tags_json=excluded.include_tags_json,exclude_tags_json=excluded.exclude_tags_json,
        extraction_instructions=excluded.extraction_instructions,updated_at=excluded.updated_at
    `).run(
      mount.id, mount.targetKind, mount.targetId, mount.knowledgeBaseId,
      mount.enabled ? 1 : 0, mount.recallEnabled ? 1 : 0, mount.writeMode,
      JSON.stringify(mount.includeTags), JSON.stringify(mount.excludeTags), mount.extractionInstructions,
      mount.createdAt, mount.updatedAt,
    )
    return mount
  }

  async deleteMount(id: string): Promise<void> {
    this.assertOpen()
    const result = this.db.prepare('DELETE FROM knowledge_mounts WHERE id=?').run(id)
    if (result.changes === 0) throw notFound('knowledge mount', id)
  }

  async resolveMounts(sessionId: string, projectId?: string): Promise<ResolvedKnowledgeMount[]> {
    this.assertOpen()
    const project = projectId === undefined ? [] : await this.listMounts('project', projectId)
    const session = await this.listMounts('session', sessionId)
    const resolved = new Map<string, { mount: KnowledgeMount; inheritedFrom?: 'project' }>()
    for (const mount of project) resolved.set(mount.knowledgeBaseId, { mount, inheritedFrom: 'project' })
    for (const mount of session) resolved.set(mount.knowledgeBaseId, { mount })
    const bases = new Map((await this.listKnowledgeBases()).map(base => [base.id, base]))
    const output: ResolvedKnowledgeMount[] = []
    for (const { mount, inheritedFrom } of resolved.values()) {
      if (!mount.enabled) continue
      const base = bases.get(mount.knowledgeBaseId)
      if (base === undefined || base.status !== 'active') continue
      output.push({ ...mount, base, ...inheritedFrom === undefined ? {} : { inheritedFrom } })
    }
    return output.sort((left, right) => compareNames(left.base.name, right.base.name))
  }

  async stats(): Promise<KnowledgeStats> {
    this.assertOpen()
    const entryRows = this.db.prepare('SELECT status, type, COUNT(*) AS count FROM knowledge_entries GROUP BY status, type').all() as SqlRow[]
    const candidateRows = this.db.prepare('SELECT status, COUNT(*) AS count FROM knowledge_candidates GROUP BY status').all() as SqlRow[]
    const jobRows = this.db.prepare('SELECT status, COUNT(*) AS count FROM extraction_jobs GROUP BY status').all() as SqlRow[]
    const baseRows = this.db.prepare('SELECT status, COUNT(*) AS count FROM knowledge_bases GROUP BY status').all() as SqlRow[]
    const byType: KnowledgeStats['entries']['byType'] = {
      preference: 0,
      fact: 0,
      decision: 0,
      procedure: 0,
      lesson: 0,
    }
    let active = 0
    let archived = 0
    for (const row of entryRows) {
      const count = Number(row.count)
      byType[String(row.type) as keyof typeof byType] += count
      if (row.status === 'active') active += count
      if (row.status === 'archived') archived += count
    }
    const candidates = { pending: 0, approved: 0, rejected: 0 }
    for (const row of candidateRows) candidates[String(row.status) as keyof typeof candidates] = Number(row.count)
    const extractionJobs = { running: 0, completed: 0, failed: 0 }
    for (const row of jobRows) extractionJobs[String(row.status) as keyof typeof extractionJobs] = Number(row.count)
    const knowledgeBases = { active: 0, archived: 0 }
    for (const row of baseRows) knowledgeBases[String(row.status) as keyof typeof knowledgeBases] = Number(row.count)
    return {
      knowledgeBases: { total: knowledgeBases.active + knowledgeBases.archived, ...knowledgeBases },
      entries: { total: active + archived, active, archived, byType },
      candidates: { total: candidates.pending + candidates.approved + candidates.rejected, ...candidates },
      extractionJobs: { total: extractionJobs.running + extractionJobs.completed + extractionJobs.failed, ...extractionJobs },
    }
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  async search(request: SearchRequest): Promise<SearchHit[]> {
    this.assertOpen()
    const limit = Math.max(0, Math.min(request.limit, 100))
    const offset = Math.max(0, Math.trunc(request.offset ?? 0))
    if (limit === 0) return []
    const scopeSql = request.projectId === undefined
      ? `e.scope_kind = 'global'`
      : `(e.scope_kind = 'global' OR (e.scope_kind = 'project' AND e.scope_id = ?))`
    const scopeArgs = request.projectId === undefined ? [] : [request.projectId]
    const typeSql = request.types === undefined || request.types.length === 0
      ? ''
      : ` AND e.type IN (${request.types.map(() => '?').join(',')})`
    const typeArgs = request.types ?? []
    const baseIds = [...new Set(request.knowledgeBaseIds ?? [])].filter(Boolean)
    const baseSql = baseIds.length === 0 ? '' : ` AND e.knowledge_base_id IN (${baseIds.map(() => '?').join(',')})`
    const includeTags = [...new Set(request.includeTags ?? [])].filter(Boolean)
    const includeSql = includeTags.length === 0 ? '' : ` AND EXISTS (
      SELECT 1 FROM json_each(e.tags_json) tags WHERE tags.value IN (${includeTags.map(() => '?').join(',')})
    )`
    const excludeTags = [...new Set(request.excludeTags ?? [])].filter(Boolean)
    const excludeSql = excludeTags.length === 0 ? '' : ` AND NOT EXISTS (
      SELECT 1 FROM json_each(e.tags_json) tags WHERE tags.value IN (${excludeTags.map(() => '?').join(',')})
    )`
    const filterSql = `${typeSql}${baseSql}${includeSql}${excludeSql}`
    const filterArgs = [...typeArgs, ...baseIds, ...includeTags, ...excludeTags]
    const text = request.text.trim()
    const candidateLimit = text ? Math.min(1000, Math.max((offset + limit) * 4, 20)) : offset + limit
    let rows: SqlRow[]
    if (text.length === 0) {
      rows = this.db.prepare(`
        SELECT ${ENTRY_COLUMNS}, 0.0 AS rank
        FROM knowledge_entries e
        WHERE e.status = 'active' AND ${scopeSql}${filterSql}
        ORDER BY CASE WHEN e.scope_kind = 'project' THEN 0 ELSE 1 END, e.updated_at DESC
        LIMIT ?
      `).all(...scopeArgs, ...filterArgs, offset + limit) as SqlRow[]
    } else {
      const twoStage = buildTwoStageFtsQueries(text)
      const runFts = (ftsQuery: string, cap: number): SqlRow[] => {
        if (!ftsQuery || cap <= 0) return []
        try {
          return this.db.prepare(`
            SELECT ${JOINED_ENTRY_COLUMNS}, bm25(knowledge_fts, 0.0, 4.0, 1.0, 0.8) AS rank, 1 AS from_fts
            FROM knowledge_fts
            JOIN knowledge_entries e ON e.id = knowledge_fts.knowledge_id
            WHERE knowledge_fts MATCH ? AND e.status = 'active' AND ${scopeSql}${filterSql}
            ORDER BY CASE WHEN e.scope_kind = 'project' THEN 0 ELSE 1 END, rank, e.updated_at DESC
            LIMIT ?
          `).all(ftsQuery, ...scopeArgs, ...filterArgs, cap) as SqlRow[]
        } catch {
          return []
        }
      }
      // 两级 FTS5 召回：先严格 AND（精准高相关），不足再用宽松 OR 补充，避免单泛词挤占候选池
      rows = runFts(twoStage.strictAnd, candidateLimit)
      if (rows.length < candidateLimit && twoStage.relaxedOr && twoStage.relaxedOr !== twoStage.strictAnd) {
        const seenIds = new Set(rows.map(row => String(row.id)))
        const relaxed = runFts(twoStage.relaxedOr, candidateLimit)
        for (const row of relaxed) {
          const rid = String(row.id)
          if (seenIds.has(rid)) continue
          seenIds.add(rid)
          rows.push(row)
          if (rows.length >= candidateLimit) break
        }
      }
      // Preserve exact document-name matches before a crowded content pool is capped.
      // Apply precisely the same project/base/tag restrictions as full-text search.
      const titleQuery = documentTitleQuery(text)
      if (titleQuery.length <= 200) {
        const named = this.db.prepare(`
          SELECT ${ENTRY_COLUMNS}, -50.0 AS rank FROM knowledge_entries e
          WHERE e.status = 'active' AND ${scopeSql}${filterSql} AND lower(trim(e.title)) = lower(?)
          ORDER BY e.updated_at DESC, e.id LIMIT ?
        `).all(...scopeArgs, ...filterArgs, titleQuery, candidateLimit) as SqlRow[]
        const namedIds = new Set(named.map(row => String(row.id)))
        rows = [...named, ...rows.filter(row => !namedIds.has(String(row.id)))].slice(0, candidateLimit)
      }
      if (rows.length < candidateLimit) {
        const supplements = this.searchByTerms(text, scopeSql, scopeArgs, filterSql, filterArgs, candidateLimit)
        const seen = new Set(rows.map(row => String(row.id)))
        rows.push(...supplements.filter(row => !seen.has(String(row.id))).slice(0, candidateLimit - rows.length))
      }
    }
    const hits = rows.map(row => {
      const entry = rowToEntry(row)
      const lexScore = relevanceScore(entry, text)
      const rawRank = typeof row.rank === 'number' && Number.isFinite(row.rank) ? row.rank : 0
      // SQLite bm25 返回负值（越小越相关），转为 0..1 与字面精确分融合，保留 TF-IDF 区分力
      const bm25Signal = rawRank < 0 ? 1 - Math.exp(-Math.min(50, -rawRank) / 6) : 0
      const score = text
        ? (lexScore >= 0.97 ? lexScore : Math.min(0.96, Math.max(lexScore, lexScore * 0.65 + bm25Signal * 0.35)))
        : lexScore
      return { entry, score, ...(row.from_fts === 1 && rawRank < 0 ? { bm25Score: -rawRank } : {}) }
    })
    return (text ? this.recallRanking.boost(hits) : hits.sort((a, b) => b.entry.updatedAt.localeCompare(a.entry.updatedAt)))
      .slice(offset, offset + limit).map(hit => request.includePassage ? { ...hit, ...this.retrievalIndex.passage(hit.entry, text) } : hit)
  }

  private searchByTerms(
    text: string,
    scopeSql: string,
    scopeArgs: string[],
    filterSql: string,
    filterArgs: string[],
    limit: number,
  ): SqlRow[] {
    const terms = fallbackTerms(text)
    if (terms.length === 0) return []
    const clauses = terms.map(() => `(e.title LIKE ? ESCAPE '\\' OR e.body LIKE ? ESCAPE '\\' OR e.tags_json LIKE ? ESCAPE '\\')`)
    const args = terms.flatMap((term) => {
      const like = `%${term.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`
      return [like, like, like]
    })
    return this.db.prepare(`
      SELECT ${ENTRY_COLUMNS}, 3.0 AS rank
      FROM knowledge_entries e
      WHERE e.status = 'active' AND ${scopeSql}${filterSql} AND (${clauses.join(' OR ')})
      ORDER BY CASE WHEN e.scope_kind = 'project' THEN 0 ELSE 1 END, e.updated_at DESC
      LIMIT ?
    `).all(...scopeArgs, ...filterArgs, ...args, limit) as SqlRow[]
  }

  async list(request: ListRequest): Promise<ListResult<KnowledgeEntry>> {
    this.assertOpen()
    const limit = Math.max(1, Math.min(request.limit, 100))
    const where: string[] = []
    const args: Array<string | number> = []
    if (request.status !== undefined) { where.push('status = ?'); args.push(request.status) }
    if (request.type !== undefined) { where.push('type = ?'); args.push(request.type) }
    if (request.knowledgeBaseId !== undefined) { where.push('knowledge_base_id = ?'); args.push(request.knowledgeBaseId) }
    if (request.projectId !== undefined) {
      where.push(`(scope_kind = 'global' OR (scope_kind = 'project' AND scope_id = ?))`)
      args.push(request.projectId)
    }
    if (request.cursor !== undefined) {
      const cursor = decodeCursor(request.cursor)
      where.push('(updated_at < ? OR (updated_at = ? AND id < ?))')
      args.push(cursor.updatedAt, cursor.updatedAt, cursor.id)
    }
    const sql = `SELECT ${ENTRY_COLUMNS} FROM knowledge_entries${where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`} ORDER BY updated_at DESC, id DESC LIMIT ?`
    const rows = this.db.prepare(sql).all(...args, limit + 1) as SqlRow[]
    const page = rows.slice(0, limit).map(rowToEntry)
    const last = page.at(-1)
    return {
      items: page,
      ...rows.length <= limit || last === undefined ? {} : { nextCursor: encodeCursor(last.updatedAt, last.id) },
    }
  }

  async get(id: string): Promise<KnowledgeEntry | undefined> {
    this.assertOpen()
    const row = this.db.prepare(`SELECT ${ENTRY_COLUMNS} FROM knowledge_entries WHERE id = ?`).get(id) as SqlRow | undefined
    return row === undefined ? undefined : rowToEntry(row)
  }

  /** Management-only bulk lookup used to avoid one HTTP/SQL round trip per review target. */
  entriesByIds(ids: string[]): KnowledgeEntry[] {
    this.assertOpen()
    const uniqueIds = [...new Set(ids.map(id => id.trim()).filter(Boolean))].slice(0, 100)
    if (uniqueIds.length === 0) return []
    const placeholders = uniqueIds.map(() => '?').join(',')
    const rows = this.db.prepare(`SELECT ${ENTRY_COLUMNS} FROM knowledge_entries WHERE id IN (${placeholders})`)
      .all(...uniqueIds) as SqlRow[]
    const entries = new Map(rows.map(row => {
      const entry = rowToEntry(row)
      return [entry.id, entry]
    }))
    return uniqueIds.flatMap(id => {
      const entry = entries.get(id)
      return entry === undefined ? [] : [entry]
    })
  }

  async versions(id: string): Promise<KnowledgeVersion[]> {
    this.assertOpen()
    const rows = this.db.prepare('SELECT * FROM knowledge_versions WHERE knowledge_id = ? ORDER BY version DESC').all(id) as SqlRow[]
    return rows.map(rowToVersion)
  }

  async create(draft: KnowledgeDraft): Promise<KnowledgeEntry> {
    this.assertOpen()
    await this.documentsReady
    const entry = this.transaction(() => this.insertEntry(draft))
    await this.syncKnowledgeEntryQueued(entry.id)
    this.notifyDocumentsChanged(entry.knowledgeBaseId)
    this.notifyEntryMutated({ kind: 'create', entryId: entry.id, knowledgeBaseId: entry.knowledgeBaseId, title: entry.title })
    return entry
  }

  /** Content, reference, and retry receipt share one SQLite transaction. */
  async excerptNote(input: NoteExcerptRequest): Promise<KnowledgeEntry> {
    this.assertOpen()
    await this.documentsReady
    if (!/^[a-zA-Z0-9_-]{16,100}$/.test(input.requestId)) throw inputError('无效的摘录请求标识')
    if (!/^note_[a-f0-9]{32}$/.test(input.noteId)) throw inputError('无效的来源笔记')
    if (!input.text.trim() || input.text.length > 50_000) throw inputError('请选择 1 到 50000 字的笔记内容')
    const body = noteExcerptMarkdown(input.noteId, input.text)
    const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex')
    const entry = this.transaction(() => {
      const receipt = this.db.prepare('SELECT input_hash,knowledge_id FROM note_excerpt_receipts WHERE request_id=?').get(input.requestId) as SqlRow | undefined
      if (receipt) {
        if (receipt.input_hash !== hash) throw conflict('本次摘录请求已提交，请重新打开摘录窗口')
        const previous = this.entriesByIds([String(receipt.knowledge_id)])[0]
        if (!previous) throw conflict('已摘录的知识文档已删除，不会重复创建')
        return previous
      }
      const note = this.notes.get(input.noteId)
      if (!note || note.kind === 'folder') throw inputError('来源笔记已删除或不可用')
      let result: KnowledgeEntry
      if (input.documentId) {
        const current = this.entriesByIds([input.documentId])[0]
        if (!current || current.knowledgeBaseId !== input.knowledgeBaseId) throw conflict('目标知识文档不存在或已移动')
        if (current.status !== 'active' || current.documentState !== 'open') throw conflict('目标文档已归档或定稿，请选择可编辑的文档')
        if (current.version !== input.expectedVersion) throw conflict('目标文档已更新，请重新选择后确认摘录')
        if (!this.db.prepare("SELECT id FROM knowledge_bases WHERE id=? AND status='active'").get(current.knowledgeBaseId)) throw conflict('目标知识库已归档')
        result = this.updateEntry(current.id, { ...current, body: `${current.body.trimEnd()}\n\n${body}`.trim() }, 'update')
      } else {
        result = this.insertEntry({ knowledgeBaseId: input.knowledgeBaseId, ...(input.group === undefined ? {} : { group: input.group }), title: input.title?.trim() || note.name.replace(/\.md$/i, ''), body, type: 'fact', tags: [], scope: { kind: 'global' }, confidence: 0.8 })
      }
      this.db.prepare('INSERT OR IGNORE INTO knowledge_note_references(knowledge_id,note_id,source,source_session_id,created_at) VALUES(?,?,?,NULL,?)').run(result.id, note.id, 'user', nowIso())
      this.db.prepare('INSERT INTO note_excerpt_receipts(request_id,input_hash,knowledge_id) VALUES(?,?,?)').run(input.requestId, hash, result.id)
      return result
    })
    await this.syncKnowledgeEntryQueued(entry.id)
    this.notifyDocumentsChanged(entry.knowledgeBaseId)
    this.notifyEntryMutated({ kind: 'archive', entryId: entry.id, knowledgeBaseId: entry.knowledgeBaseId, title: entry.title })
    return entry
  }

  private insertEntry(input: KnowledgeDraft): KnowledgeEntry {
    const draft = normalizeDraft(input)
    draft.group = this.resolveDocumentGroup(draft.knowledgeBaseId, normalizeDocumentGroup(input.group, true))
    if (this.db.prepare("SELECT id FROM knowledge_bases WHERE id=? AND status='active'").get(draft.knowledgeBaseId) === undefined) {
      throw notFound('active knowledge base', draft.knowledgeBaseId)
    }
    const id = newId()
    const timestamp = nowIso()
    const entry: KnowledgeEntry = {
      ...draft, id, status: 'active', documentState: 'open', version: 1,
      createdAt: timestamp, updatedAt: timestamp,
    }
    const srcCols = resolveSourceColumns(draft.source, draft.tags)
    this.db.prepare(`
      INSERT INTO knowledge_entries (
        id,knowledge_base_id,title,body,type,tags_json,scope_kind,scope_id,confidence,status,
        document_state,finalized_at,finalization_note,version,content_hash,source_json,
        source_session_id,source_origin,source_turn,created_at,updated_at,document_group
      ) VALUES (?,?,?,?,?,?,?,?,?,?,'open',NULL,NULL,?,?,?,?,?,?,?,?,?)
    `).run(
      id, draft.knowledgeBaseId, draft.title, draft.body, draft.type, JSON.stringify(draft.tags), draft.scope.kind,
      draft.scope.kind === 'project' ? draft.scope.id : null, draft.confidence, 'active', 1,
      contentHash(draft), draft.source === undefined ? null : JSON.stringify(draft.source),
      srcCols.sourceSessionId, srcCols.sourceOrigin, srcCols.sourceTurn,
      timestamp, timestamp, draft.group,
    )
    this.writeVersion(entry, 'create')
    this.upsertFts(entry)
    return entry
  }

  async update(id: string, draft: KnowledgeDraft, _signal?: AbortSignal, expectedVersion?: number): Promise<KnowledgeEntry> {
    this.assertOpen()
    await this.documentsReady
    const entry = this.transaction(() => {
      if (expectedVersion !== undefined) {
        const current = this.entriesByIds([id])[0]
        if (current === undefined || current.version !== expectedVersion) throw conflict('文档已被修改，请重新读取并合并后保存')
      }
      return this.updateEntry(id, draft, 'update')
    })
    await this.syncKnowledgeEntryQueued(entry.id)
    this.notifyDocumentsChanged(entry.knowledgeBaseId)
    this.notifyEntryMutated({ kind: 'update', entryId: entry.id, knowledgeBaseId: entry.knowledgeBaseId, title: entry.title })
    return entry
  }

  async finalize(id: string, state: 'resolved' | 'complete', note?: string): Promise<KnowledgeEntry> {
    this.assertOpen()
    await this.documentsReady
    const entry = this.transaction(() => this.finalizeEntry(id, state, note))
    await this.syncKnowledgeEntryQueued(entry.id)
    this.notifyDocumentsChanged(entry.knowledgeBaseId)
    return entry
  }

  private finalizeEntry(id: string, state: 'resolved' | 'complete', note?: string): KnowledgeEntry {
    const row = this.db.prepare(`SELECT ${ENTRY_COLUMNS} FROM knowledge_entries WHERE id=?`).get(id) as SqlRow | undefined
    if (row === undefined) throw notFound('knowledge entry', id)
    const current = rowToEntry(row)
    if (current.status !== 'active') throw conflict('only active knowledge documents can be finalized')
    const finalizationNote = normalizeFinalizationNote(note)
    if (current.documentState === state && current.finalizationNote === finalizationNote) return current
    if (current.documentState !== 'open') throw finalizedConflict(current)
    const timestamp = nowIso()
    const updated: KnowledgeEntry = {
      ...current,
      documentState: state,
      finalizedAt: timestamp,
      ...finalizationNote === undefined ? {} : { finalizationNote },
      version: current.version + 1,
      updatedAt: timestamp,
    }
    this.db.prepare(`
      UPDATE knowledge_entries
      SET document_state=?,finalized_at=?,finalization_note=?,version=?,updated_at=?
      WHERE id=?
    `).run(state, timestamp, finalizationNote ?? null, updated.version, timestamp, id)
    this.writeVersion(updated, 'update')
    this.upsertFts(updated)
    return updated
  }

  async reopen(id: string): Promise<KnowledgeEntry> {
    this.assertOpen()
    await this.documentsReady
    const entry = this.transaction(() => {
      const row = this.db.prepare(`SELECT ${ENTRY_COLUMNS} FROM knowledge_entries WHERE id=?`).get(id) as SqlRow | undefined
      if (row === undefined) throw notFound('knowledge entry', id)
      const current = rowToEntry(row)
      if (current.status !== 'active') throw conflict('only active knowledge documents can be reopened')
      if (current.documentState === 'open') return current
      const timestamp = nowIso()
      const { finalizedAt: _finalizedAt, finalizationNote: _finalizationNote, ...reopened } = current
      const updated: KnowledgeEntry = {
        ...reopened,
        documentState: 'open',
        version: current.version + 1,
        updatedAt: timestamp,
      }
      this.db.prepare(`
        UPDATE knowledge_entries
        SET document_state='open',finalized_at=NULL,finalization_note=NULL,version=?,updated_at=?
        WHERE id=?
      `).run(updated.version, timestamp, id)
      this.writeVersion(updated, 'update')
      this.upsertFts(updated)
      return updated
    })
    await this.syncKnowledgeEntryQueued(entry.id)
    this.notifyDocumentsChanged(entry.knowledgeBaseId)
    this.notifyEntryMutated({ kind: 'archive', entryId: entry.id, knowledgeBaseId: entry.knowledgeBaseId, title: entry.title })
    return entry
  }

  async moveDocument(id: string, knowledgeBaseId: string): Promise<KnowledgeEntry> {
    this.assertOpen()
    await this.documentsReady
    const previousBaseId = (await this.get(id))?.knowledgeBaseId
    let changed = false
    const entry = this.transaction(() => {
      const row = this.db.prepare(`SELECT ${ENTRY_COLUMNS} FROM knowledge_entries WHERE id=?`).get(id) as SqlRow | undefined
      if (row === undefined) throw notFound('knowledge entry', id)
      const current = rowToEntry(row)
      if (current.status !== 'active') throw conflict('only active knowledge documents can be moved')
      if (current.knowledgeBaseId === knowledgeBaseId) return current
      if (this.db.prepare("SELECT id FROM knowledge_bases WHERE id=? AND status='active'").get(knowledgeBaseId) === undefined) {
        throw notFound('active knowledge base', knowledgeBaseId)
      }
      const updated: KnowledgeEntry = {
        ...current,
        knowledgeBaseId,
        version: current.version + 1,
        updatedAt: nowIso(),
      }
      this.db.prepare(`
        UPDATE knowledge_entries
        SET knowledge_base_id=?,version=?,updated_at=?
        WHERE id=?
      `).run(knowledgeBaseId, updated.version, updated.updatedAt, id)
      this.writeVersion(updated, 'update')
      changed = true
      return updated
    })
    if (changed) await this.syncKnowledgeEntryQueued(entry.id)
    if (changed) this.notifyDocumentsChanged(previousBaseId, entry.knowledgeBaseId)
    return entry
  }

  async moveDocumentGroup(knowledgeBaseId: string, group: string, targetKnowledgeBaseId: string, targetGroup?: string): Promise<{ moved: number }> {
    this.assertOpen()
    await this.documentsReady
    const source = normalizeDocumentGroup(group)
    const target = targetGroup === undefined || targetGroup.trim().length === 0 ? source : normalizeDocumentGroup(targetGroup)
    const rows = this.db.prepare(
      "SELECT id FROM knowledge_entries WHERE knowledge_base_id=? AND document_group=? AND status='active' ORDER BY title COLLATE NOCASE",
    ).all(knowledgeBaseId, source) as SqlRow[]
    let moved = 0
    for (const row of rows) {
      const id = String(row.id)
      await this.moveDocument(id, targetKnowledgeBaseId)
      await this.assignDocumentGroup(targetKnowledgeBaseId, [id], target)
      moved += 1
    }
    this.notifyDocumentsChanged(knowledgeBaseId, targetKnowledgeBaseId)
    return { moved }
  }

  private updateEntry(id: string, input: KnowledgeDraft, changeKind: 'update' | 'restore'): KnowledgeEntry {
    const currentRow = this.db.prepare(`SELECT ${ENTRY_COLUMNS} FROM knowledge_entries WHERE id = ?`).get(id) as SqlRow | undefined
    if (currentRow === undefined) throw notFound('knowledge entry', id)
    const current = rowToEntry(currentRow)
    if (current.status !== 'active' && changeKind !== 'restore') {
      throw conflict(`knowledge document "${current.title}" is archived and cannot be edited`)
    }
    if (current.documentState !== 'open') throw finalizedConflict(current)
    const draft = normalizeDraft(input)
    draft.group = input.group === undefined ? current.group ?? '' : this.resolveDocumentGroup(draft.knowledgeBaseId, normalizeDocumentGroup(input.group))
    if (this.db.prepare("SELECT id FROM knowledge_bases WHERE id=? AND status='active'").get(draft.knowledgeBaseId) === undefined) {
      throw notFound('active knowledge base', draft.knowledgeBaseId)
    }
    const timestamp = nowIso()
    const entry: KnowledgeEntry = {
      ...draft,
      id,
      status: 'active',
      documentState: current.documentState,
      version: current.version + 1,
      createdAt: current.createdAt,
      updatedAt: timestamp,
    }
    const effectiveSource = draft.source ?? current.source
    const entryWithSource: KnowledgeEntry = effectiveSource === undefined ? entry : { ...entry, source: effectiveSource }
    const srcCols = resolveSourceColumns(effectiveSource, draft.tags)
    this.db.prepare(`
      UPDATE knowledge_entries SET
        knowledge_base_id=?,title=?,body=?,type=?,tags_json=?,scope_kind=?,scope_id=?,confidence=?,status='active',
        version=?,content_hash=?,source_json=?,source_session_id=?,source_origin=?,source_turn=?,updated_at=?,document_group=?
      WHERE id=?
    `).run(
      draft.knowledgeBaseId, draft.title, draft.body, draft.type, JSON.stringify(draft.tags), draft.scope.kind,
      draft.scope.kind === 'project' ? draft.scope.id : null, draft.confidence, entryWithSource.version,
      contentHash(draft), effectiveSource === undefined ? null : JSON.stringify(effectiveSource),
      srcCols.sourceSessionId, srcCols.sourceOrigin, srcCols.sourceTurn,
      timestamp, draft.group, id,
    )
    this.writeVersion(entryWithSource, changeKind)
    this.upsertFts(entryWithSource)
    return entryWithSource
  }

  async archive(id: string): Promise<KnowledgeEntry> {
    this.assertOpen()
    await this.documentsReady
    const entry = this.transaction(() => {
      const row = this.db.prepare(`SELECT ${ENTRY_COLUMNS} FROM knowledge_entries WHERE id = ?`).get(id) as SqlRow | undefined
      if (row === undefined) throw notFound('knowledge entry', id)
      const current = rowToEntry(row)
      if (current.status === 'archived') return current
      const updated: KnowledgeEntry = { ...current, status: 'archived', version: current.version + 1, updatedAt: nowIso() }
      this.db.prepare(`UPDATE knowledge_entries SET status='archived', version=?, updated_at=? WHERE id=?`).run(updated.version, updated.updatedAt, id)
      this.writeVersion(updated, 'archive')
      this.db.prepare('DELETE FROM knowledge_fts WHERE knowledge_id = ?').run(id)
      return updated
    })
    await this.syncKnowledgeEntryQueued(entry.id)
    this.notifyDocumentsChanged(entry.knowledgeBaseId)
    this.notifyEntryMutated({ kind: 'archive', entryId: entry.id, knowledgeBaseId: entry.knowledgeBaseId, title: entry.title })
    return entry
  }

  async delete(id: string): Promise<void> {
    this.assertOpen()
    await this.documentsReady
    const current = await this.get(id)
    this.transaction(() => {
      this.db.prepare('DELETE FROM knowledge_fts WHERE knowledge_id = ?').run(id)
      const result = this.db.prepare('DELETE FROM knowledge_entries WHERE id = ?').run(id)
      if (result.changes === 0) throw notFound('knowledge entry', id)
    })
    if (current !== undefined) {
      await this.syncKnowledgeEntryQueued(current.id)
      this.revisionTree.deleteByEntry(current.id)
      this.remoteSources.deleteByEntry(current.id)
    }
    this.notifyDocumentsChanged(current?.knowledgeBaseId)
    if (current !== undefined) {
      this.notifyEntryMutated({ kind: 'delete', entryId: current.id, knowledgeBaseId: current.knowledgeBaseId, title: current.title })
    }
  }

  async listNotes(request: NoteListRequest = {}): Promise<NoteNode[]> {
    this.assertOpen()
    return this.notes.list(request)
  }

  async getNote(id: string): Promise<NoteNode | undefined> {
    this.assertOpen()
    return this.notes.get(id)
  }

  async readNote(id: string): Promise<{ node: NoteNode; content: Uint8Array }> {
    this.assertOpen()
    return this.notes.readSnapshot(id)
  }

  async listNoteVersions(id: string, limit = 100): Promise<NoteVersion[]> {
    this.assertOpen()
    return this.notes.listVersions(id, limit)
  }

  async readNoteVersion(id: string, version: number): Promise<{ node: NoteNode; version: NoteVersion; content: Uint8Array }> {
    this.assertOpen()
    return this.notes.readVersion(id, version)
  }

  async restoreNoteVersion(id: string, version: number, expectedVersion?: number): Promise<NoteNode> {
    this.assertOpen()
    return this.notes.restoreVersion(id, version, expectedVersion)
  }

  async createNoteFolder(name: string, parentId: string | null = null): Promise<NoteNode> {
    this.assertOpen()
    return this.notes.createFolder(name, parentId)
  }

  async createNoteDocument(name: string, parentId: string | null = null, content = ''): Promise<NoteNode> {
    this.assertOpen()
    return this.notes.createDocument(name, parentId, content)
  }

  async updateNoteContent(id: string, content: Uint8Array, _signal?: AbortSignal, expectedVersion?: number, source = '应用修改'): Promise<NoteNode> {
    this.assertOpen()
    return this.notes.updateContent(id, content, expectedVersion, source)
  }

  async renameNote(id: string, name: string): Promise<NoteNode> {
    this.assertOpen()
    return this.notes.rename(id, name)
  }

  async moveNote(id: string, parentId: string | null): Promise<NoteNode> {
    this.assertOpen()
    return this.notes.move(id, parentId)
  }

  async deleteNote(id: string): Promise<void> {
    this.assertOpen()
    const noteIds = this.notes.subtree(id).filter(node => node.kind !== 'folder').map(node => node.id)
    const references = this.noteReferencesForNotes(noteIds)
    if (references.length > 0) throw conflict(`note content is referenced by ${references.length} knowledge document(s)`)
    await this.notes.delete(id)
    this.deleteNoteReferences(noteIds)
  }

  async searchNotes(query: string, limit: number): Promise<NoteNode[]> {
    this.assertOpen()
    const value = query.trim()
    if (value.length === 0) return []
    const boundedLimit = Math.max(1, Math.min(Math.trunc(limit), 100))
    return this.notes.list({ query: value, limit: Math.min(500, boundedLimit * 3) })
      .filter(node => node.kind !== 'folder')
      .slice(0, boundedLimit)
  }

  async listKnowledgeNoteReferences(knowledgeId: string): Promise<KnowledgeNoteReference[]> {
    this.assertOpen()
    const entry = await this.get(knowledgeId)
    if (entry === undefined) throw notFound('knowledge entry', knowledgeId)
    const rows = this.db.prepare(`
      SELECT knowledge_id,note_id,source,source_session_id,created_at
      FROM knowledge_note_references
      WHERE knowledge_id=?
      ORDER BY created_at,note_id
    `).all(knowledgeId) as SqlRow[]
    return rows.flatMap(row => {
      const note = this.notes.get(String(row.note_id))
      if (note === undefined || note.kind === 'folder') return []
      return [{
        knowledgeId: entry.id,
        knowledgeBaseId: entry.knowledgeBaseId,
        documentTitle: entry.title,
        note,
        source: String(row.source) as KnowledgeNoteReferenceSource,
        ...row.source_session_id == null ? {} : { sourceSessionId: String(row.source_session_id) },
        createdAt: String(row.created_at),
      }]
    })
  }

  async addKnowledgeNoteReference(
    knowledgeId: string,
    noteId: string,
    source: KnowledgeNoteReferenceSource,
    sourceSessionId?: string,
  ): Promise<KnowledgeNoteReference> {
    this.assertOpen()
    const entry = await this.get(knowledgeId)
    if (entry === undefined) throw notFound('knowledge entry', knowledgeId)
    if (entry.status !== 'active') throw conflict('archived knowledge documents cannot change note references')
    if (entry.documentState !== 'open') throw finalizedConflict(entry)
    const note = this.notes.get(noteId)
    if (note === undefined) throw notFound('note node', noteId)
    if (note.kind === 'folder') throw inputError('knowledge documents can reference note documents or files, not folders')
    if (source !== 'user' && source !== 'agent' && source !== 'legacy') throw inputError('invalid knowledge note reference source')
    const sessionId = sourceSessionId?.trim() || undefined
    if (sessionId !== undefined && sessionId.length > 200) throw inputError('reference source session id is too long')
    const createdAt = nowIso()
    this.db.prepare(`
      INSERT OR IGNORE INTO knowledge_note_references(knowledge_id,note_id,source,source_session_id,created_at)
      VALUES(?,?,?,?,?)
    `).run(entry.id, note.id, source, sessionId ?? null, createdAt)
    const reference = (await this.listKnowledgeNoteReferences(entry.id)).find(item => item.note.id === note.id)
    if (reference === undefined) throw new Error('knowledge note reference was not persisted')
    return reference
  }

  async deleteKnowledgeNoteReference(knowledgeId: string, noteId: string): Promise<void> {
    this.assertOpen()
    const entry = await this.get(knowledgeId)
    if (entry === undefined) throw notFound('knowledge entry', knowledgeId)
    if (entry.status !== 'active') throw conflict('archived knowledge documents cannot change note references')
    if (entry.documentState !== 'open') throw finalizedConflict(entry)
    const result = this.db.prepare('DELETE FROM knowledge_note_references WHERE knowledge_id=? AND note_id=?').run(knowledgeId, noteId)
    if (result.changes === 0) throw notFound('knowledge note reference', `${knowledgeId}/${noteId}`)
  }

  noteReferencesForNotes(noteIds: string[]): NoteReference[] {
    this.assertOpen()
    const ids = [...new Set(noteIds)]
    if (ids.length === 0) return []
    const placeholders = ids.map(() => '?').join(',')
    return (this.db.prepare(`
      SELECT r.note_id,e.knowledge_base_id,e.id AS document_id,e.title AS document_title
      FROM knowledge_note_references r
      JOIN knowledge_entries e ON e.id=r.knowledge_id
      WHERE r.note_id IN (${placeholders})
      ORDER BY e.updated_at DESC,e.id
    `).all(...ids) as SqlRow[]).map(row => ({
      noteId: String(row.note_id),
      knowledgeBaseId: String(row.knowledge_base_id),
      documentId: String(row.document_id),
      documentTitle: String(row.document_title),
    }))
  }

  /** Compatibility path for manually embedded legacy note:// markers. */
  legacyNoteReferencesForNotes(noteIds: string[]): NoteReference[] {
    this.assertOpen()
    const requested = new Set(noteIds.map(id => id.toLocaleLowerCase()))
    if (requested.size === 0) return []
    const rows = this.db.prepare(`
      SELECT knowledge_base_id,id,title,content
      FROM knowledge_documents
      WHERE content LIKE '%note://note_%'
      ORDER BY updated_at DESC,id
    `).all() as SqlRow[]
    return rows.flatMap(row => {
      const references = String(row.content).match(/note:\/\/(note_[a-f0-9]{32})/giu) ?? []
      return [...new Set(references.map(value => value.slice('note://'.length).toLocaleLowerCase()))]
        .filter(noteId => requested.has(noteId))
        .map(noteId => ({
          noteId,
          knowledgeBaseId: String(row.knowledge_base_id),
          documentId: String(row.id),
          documentTitle: String(row.title),
        }))
    })
  }

  deleteNoteReferences(noteIds: string[]): void {
    this.assertOpen()
    const ids = [...new Set(noteIds)]
    if (ids.length === 0) return
    const placeholders = ids.map(() => '?').join(',')
    this.db.prepare(`DELETE FROM knowledge_note_references WHERE note_id IN (${placeholders})`).run(...ids)
  }

  async propose(input: CandidateProposal, sourceKey?: string): Promise<KnowledgeCandidate> {
    this.assertOpen()
    const proposal = normalizeProposal(input)
    const finalized = this.finalizedMatch(proposal)
    if (finalized !== undefined) throw finalizedConflict(finalized)
    return this.insertCandidate(proposal, sourceKey)
  }

  async writeDirect(input: CandidateProposal, sourceKey?: string): Promise<DirectWriteResult> {
    this.assertOpen()
    await this.documentsReady
    let touchedEntryId: string | undefined
    const normalized = normalizeProposal(input)
    const requestHash = createHash('sha256').update(JSON.stringify([
      contentHash(normalized.draft), normalized.action, normalized.targetId ?? '', normalized.change ?? null,
    ])).digest('hex')
    const result = this.transaction((): DirectWriteResult => {
      if (sourceKey !== undefined) {
        const receipt = this.db.prepare('SELECT result_json FROM writeback_receipts WHERE source_key=? AND proposal_hash=?').get(sourceKey, requestHash) as SqlRow | undefined
        if (receipt) {
          const previous = JSON.parse(String(receipt.result_json)) as DirectWriteResult
          touchedEntryId = previous.entry?.id
          return previous
        }
      }
      const resolution = this.resolveDirectProposal(normalized)
      if (resolution.outcome === 'duplicate') return { outcome: 'duplicate', ...resolution.entry === undefined ? {} : { entry: resolution.entry } }
      if (resolution.outcome === 'finalized') return { outcome: 'finalized', entry: resolution.entry }
      const candidate = this.insertCandidate(resolution.proposal, sourceKey)
      if (candidate.status !== 'pending') return { outcome: 'duplicate', candidate }
      if (resolution.outcome === 'conflict') {
        const pending: DirectWriteResult = { outcome: 'conflict', candidate }
        if (sourceKey !== undefined) this.db.prepare('INSERT INTO writeback_receipts VALUES(?,?,?)').run(sourceKey, requestHash, JSON.stringify(pending))
        return pending
      }
      const entry = resolution.proposal.action === 'create'
        ? this.insertEntry(resolution.proposal.draft)
        : resolution.proposal.change?.kind === 'group'
          ? this.setEntryGroup(this.activeEntry(resolution.proposal.targetId as string), resolution.proposal.change.group)
        : resolution.proposal.change?.kind === 'finalize'
          ? this.finalizeEntry(resolution.proposal.targetId as string, resolution.proposal.change.state, resolution.proposal.change.note)
          : this.updateEntry(resolution.proposal.targetId as string, resolution.proposal.draft, 'update')
      const reviewedAt = nowIso()
      this.db.prepare('UPDATE knowledge_candidates SET status=?, reviewed_at=?, review_note=? WHERE id=?')
        .run('approved', reviewedAt, resolution.outcome === 'merged'
          ? 'Automatically merged by direct-write reconciliation.'
          : 'Automatically approved by direct-write policy.', candidate.id)
      touchedEntryId = entry.id
      const committed: DirectWriteResult = {
        outcome: resolution.outcome,
        candidate: {
          ...candidate,
          status: 'approved',
          reviewedAt,
          reviewNote: resolution.outcome === 'merged'
            ? 'Automatically merged by direct-write reconciliation.'
            : 'Automatically approved by direct-write policy.',
        },
        entry,
      }
      if (sourceKey !== undefined) this.db.prepare('INSERT INTO writeback_receipts VALUES(?,?,?)').run(sourceKey, requestHash, JSON.stringify(committed))
      return committed
    })
    if (touchedEntryId !== undefined) await this.syncKnowledgeEntryQueued(touchedEntryId)
    return result
  }

  private insertCandidate(proposal: CandidateProposal, sourceKey?: string): KnowledgeCandidate {
    const hash = contentHash(proposal.draft) + `:${proposal.action}:${proposal.targetId ?? ''}:${JSON.stringify(proposal.change ?? null)}`
    if (sourceKey !== undefined) {
      const existing = this.db.prepare('SELECT * FROM knowledge_candidates WHERE source_key = ? AND proposal_hash = ?').get(sourceKey, hash) as SqlRow | undefined
      if (existing !== undefined) return rowToCandidate(existing)
    }
    const candidate: KnowledgeCandidate = {
      ...proposal,
      id: newId(),
      status: 'pending',
      ...sourceKey === undefined ? {} : { sourceKey },
      createdAt: nowIso(),
    }
    this.db.prepare(`
      INSERT INTO knowledge_candidates(id,action,target_id,change_json,draft_json,reason,status,source_key,proposal_hash,created_at)
      VALUES(?,?,?,?,?,?,'pending',?,?,?)
    `).run(candidate.id, candidate.action, candidate.targetId ?? null, candidate.change === undefined ? null : JSON.stringify(candidate.change), JSON.stringify(candidate.draft), candidate.reason, sourceKey ?? null, hash, candidate.createdAt)
    return candidate
  }

  private resolveDirectProposal(proposal: CandidateProposal): DirectProposalResolution {
    if (proposal.action === 'conflict') return { outcome: 'conflict', proposal }
    if (proposal.action === 'update') {
      const target = this.activeEntry(proposal.targetId as string)
      if (target.documentState !== 'open' && proposal.change?.kind !== 'group') return { outcome: 'finalized', entry: target }
      if (target.knowledgeBaseId !== proposal.draft.knowledgeBaseId) {
        throw conflict('direct-write update cannot move knowledge between knowledge bases')
      }
      if (!sameScope(target.scope, proposal.draft.scope)) {
        return { outcome: 'conflict', proposal: { ...proposal, action: 'conflict' } }
      }
      const applied = applyCandidateToTarget(target, proposal, true)
      if (!applied.ok) {
        return { outcome: 'conflict', proposal: { ...proposal, action: 'conflict' } }
      }
      const draft = applied.draft
      if (proposal.change?.kind === 'group' ? (draft.group ?? '') === (target.group ?? '') : proposal.change?.kind !== 'finalize' && contentHash(draft) === contentHash(target)) return { outcome: 'duplicate', entry: target }
      return { outcome: 'merged', proposal: { ...proposal, action: 'update', draft } }
    }

    const entries = this.activeEntriesForDraft(proposal.draft)
    const bodyMatch = entries.find(entry => normalizedBody(entry.body) === normalizedBody(proposal.draft.body))
    const titleMatch = entries.find(entry => normalizedTitle(entry.title) === normalizedTitle(proposal.draft.title))
    const referenceMatch = entries.find(entry => sharesCanonicalTopicReference(entry, proposal.draft))
    const target = bodyMatch ?? titleMatch ?? referenceMatch
    if (target === undefined) return { outcome: 'created', proposal }
    if (target.documentState !== 'open') return { outcome: 'finalized', entry: target }
    if (potentiallyConflicts(target, proposal.draft)) {
      return {
        outcome: 'conflict',
        proposal: { ...proposal, action: 'conflict', targetId: target.id },
      }
    }
    const draft = mergeKnowledgeDraft(target, proposal.draft, false)
    if (contentHash(draft) === contentHash(target)) return { outcome: 'duplicate', entry: target }
    return {
      outcome: 'merged',
      proposal: { ...proposal, action: 'update', targetId: target.id, draft },
    }
  }

  private finalizedMatch(proposal: CandidateProposal): KnowledgeEntry | undefined {
    if (proposal.action !== 'create') {
      const target = this.activeEntry(proposal.targetId as string)
      return target.documentState === 'open' ? undefined : target
    }
    const entries = this.activeEntriesForDraft(proposal.draft)
    return entries.find(entry => entry.documentState !== 'open' && (
      normalizedBody(entry.body) === normalizedBody(proposal.draft.body)
      || normalizedTitle(entry.title) === normalizedTitle(proposal.draft.title)
      || sharesCanonicalTopicReference(entry, proposal.draft)
    ))
  }

  private activeEntry(id: string): KnowledgeEntry {
    const row = this.db.prepare(`SELECT ${ENTRY_COLUMNS} FROM knowledge_entries WHERE id=? AND status='active'`).get(id) as SqlRow | undefined
    if (row === undefined) throw notFound('active knowledge entry', id)
    return rowToEntry(row)
  }

  private activeEntriesForDraft(draft: KnowledgeDraft): KnowledgeEntry[] {
    const scopeId = draft.scope.kind === 'project' ? draft.scope.id : null
    return (this.db.prepare(`
      SELECT ${ENTRY_COLUMNS} FROM knowledge_entries
      WHERE status='active' AND knowledge_base_id=? AND scope_kind=?
        AND ((scope_id IS NULL AND ? IS NULL) OR scope_id=?)
      ORDER BY updated_at DESC
    `).all(draft.knowledgeBaseId, draft.scope.kind, scopeId, scopeId) as SqlRow[]).map(rowToEntry)
  }

  async listCandidates(status: 'pending' | 'approved' | 'rejected', limit: number): Promise<KnowledgeCandidate[]> {
    this.assertOpen()
    return (this.db.prepare('SELECT * FROM knowledge_candidates WHERE status = ? ORDER BY created_at DESC LIMIT ?')
      .all(status, Math.max(1, Math.min(limit, 100))) as SqlRow[]).map(rowToCandidate).map(candidate => {
        if (candidate.status !== 'pending' || candidate.targetId === undefined || candidate.change?.kind !== 'revise') return candidate
        try {
          const applied = applyCandidateToTarget(this.activeEntry(candidate.targetId), candidate, true)
          return applied.ok ? { ...candidate, draft: applied.draft } : candidate
        } catch {
          return candidate
        }
      })
  }

  candidateCounts(): { pending: number; approved: number; rejected: number } {
    this.assertOpen()
    const counts = { pending: 0, approved: 0, rejected: 0 }
    for (const row of this.db.prepare('SELECT status, count(*) AS count FROM knowledge_candidates GROUP BY status').all() as SqlRow[]) {
      if (row.status === 'pending' || row.status === 'approved' || row.status === 'rejected') counts[row.status] = Number(row.count)
    }
    return counts
  }

  candidatePage(status: 'pending' | 'approved' | 'rejected', limit: number, cursor?: string) {
    this.assertOpen()
    const scope = `candidates:${status}`
    const after = decodePageCursor(cursor, scope, ['string', 'string'])
    const size = Math.max(1, Math.min(limit, 100))
    const rows = this.db.prepare(`SELECT * FROM knowledge_candidates WHERE status = ?
      ${after ? 'AND (created_at, id) < (?, ?)' : ''}
      ORDER BY created_at DESC, id DESC LIMIT ?`).all(status, ...(after || []), size + 1) as SqlRow[]
    const items = rows.slice(0, size).map(rowToCandidate).map(candidate => {
      if (candidate.status !== 'pending' || !candidate.targetId || candidate.change?.kind !== 'revise') return candidate
      try {
        const applied = applyCandidateToTarget(this.activeEntry(candidate.targetId), candidate, true)
        return applied.ok ? { ...candidate, draft: applied.draft } : candidate
      } catch { return candidate }
    })
    const counts = this.candidateCounts()
    const last = items.at(-1)
    return { items, counts, total: counts[status], nextCursor: rows.length > size && last ? encodePageCursor(scope, [last.createdAt, last.id]) : undefined }
  }

  async review(id: string, decision: ReviewDecision): Promise<KnowledgeCandidate> {
    this.assertOpen()
    await this.documentsReady
    let touchedEntryId: string | undefined
    const reviewed: KnowledgeCandidate = this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM knowledge_candidates WHERE id = ?').get(id) as SqlRow | undefined
      if (row === undefined) throw notFound('knowledge candidate', id)
      const candidate = rowToCandidate(row)
      if (candidate.status !== 'pending') throw conflict(`candidate ${id} was already ${candidate.status}`)
      let draft = decision.draft === undefined ? candidate.draft : normalizeDraft(decision.draft)
      if (decision.decision === 'approve') {
        if (candidate.change?.kind === 'group') {
          if (decision.draft !== undefined) throw conflict('分组候选不能替换正文，请拒绝后重新提交')
          const target = this.activeEntry(candidate.targetId as string)
          assertExpectedReviewVersion(target, decision.expectedVersion)
          const applied = applyCandidateToTarget(target, candidate, false)
          if (!applied.ok) throw conflict(applied.reason)
          touchedEntryId = this.setEntryGroup(target, candidate.change.group).id
        } else if (candidate.change?.kind === 'finalize') {
          if (decision.draft !== undefined) throw conflict('结束候选不能替换正文，请拒绝后重新提交')
          const target = this.activeEntry(candidate.targetId as string)
          assertExpectedReviewVersion(target, decision.expectedVersion)
          const applied = applyCandidateToTarget(target, candidate, false)
          if (!applied.ok) throw conflict(`${applied.reason}；请拒绝过期的结束候选并重新确认`)
          touchedEntryId = this.finalizeEntry(target.id, candidate.change.state, candidate.change.note).id
        } else if (candidate.action !== 'create' && decision.draft !== undefined) {
          if (candidate.action === 'conflict' && decision.resolution !== 'merge') {
            throw conflict('conflict candidate requires an explicit merge resolution')
          }
          if (candidate.targetId === undefined) throw new Error('candidate target is missing')
          const target = this.activeEntry(candidate.targetId)
          if (draft.knowledgeBaseId !== target.knowledgeBaseId) {
            throw conflict('candidate approval cannot move a document between knowledge bases')
          }
          assertExpectedReviewVersion(target, decision.expectedVersion)
          touchedEntryId = this.updateEntry(candidate.targetId, editedKnowledgeDraft(target, draft), 'update').id
        } else if (candidate.action === 'conflict') {
          if (decision.resolution !== 'merge') {
            throw conflict('conflict candidate requires an explicit merge resolution')
          }
          if (candidate.targetId === undefined) throw new Error('candidate target is missing')
          const target = this.activeEntry(candidate.targetId)
          if (draft.knowledgeBaseId !== target.knowledgeBaseId) {
            throw conflict('candidate approval cannot move a document between knowledge bases')
          }
          const applied = applyCandidateToTarget(target, candidate, true)
          if (!applied.ok) throw conflict(`${applied.reason}; edit the current document to resolve this conflict`)
          touchedEntryId = this.updateEntry(candidate.targetId, applied.draft, 'update').id
        } else {
          const resolution = this.resolveDirectProposal({
            action: candidate.action,
            ...candidate.targetId === undefined ? {} : { targetId: candidate.targetId },
            ...candidate.change === undefined ? {} : { change: candidate.change },
            draft,
            reason: candidate.reason,
          })
          if (resolution.outcome === 'conflict') {
            const proposal = resolution.proposal
            this.db.prepare(`
              UPDATE knowledge_candidates
              SET action='conflict', target_id=?, change_json=?, draft_json=?, reason=?
              WHERE id=? AND status='pending'
            `).run(proposal.targetId ?? null, proposal.change === undefined ? null : JSON.stringify(proposal.change), JSON.stringify(proposal.draft), proposal.reason, id)
            return {
              ...candidate,
              action: 'conflict',
              ...proposal.targetId === undefined ? {} : { targetId: proposal.targetId },
              draft: proposal.draft,
              reason: proposal.reason,
            }
          }
          if (resolution.outcome === 'finalized') throw finalizedConflict(resolution.entry)
          if (resolution.outcome !== 'duplicate') {
            const entry = resolution.proposal.action === 'create'
              ? this.insertEntry(resolution.proposal.draft)
              : this.updateEntry(resolution.proposal.targetId as string, resolution.proposal.draft, 'update')
            touchedEntryId = entry.id
          }
        }
      }
      const status = decision.decision === 'approve' ? 'approved' : 'rejected'
      const reviewedAt = nowIso()
      const note = decision.note?.trim().slice(0, 2000)
      this.db.prepare('UPDATE knowledge_candidates SET status=?, reviewed_at=?, review_note=? WHERE id=?')
        .run(status, reviewedAt, note ?? null, id)
      return { ...candidate, status, reviewedAt, ...note === undefined ? {} : { reviewNote: note } }
    })
    if (touchedEntryId !== undefined) await this.syncKnowledgeEntryQueued(touchedEntryId)
    return reviewed
  }

  async approvePendingBatch(limit: number, excludeIds: string[] = []): Promise<CandidateBatchReviewResult> {
    this.assertOpen()
    const previous = this.batchReviewTail
    let release!: () => void
    this.batchReviewTail = new Promise<void>(resolve => { release = resolve })
    await previous
    try {
      await this.documentsReady
      const batchLimit = Math.max(1, Math.min(Math.trunc(limit), 50))
      const excluded = [...new Set(excludeIds.filter(id => typeof id === 'string' && id.length > 0))].slice(0, 5000)
      const exclusionSql = excluded.length === 0 ? '' : ` AND id NOT IN (${excluded.map(() => '?').join(',')})`
      const selected = (this.db.prepare(`
        SELECT id FROM knowledge_candidates
        WHERE status='pending' AND action<>'conflict'${exclusionSql}
        ORDER BY created_at ASC, id ASC
        LIMIT ?
      `).all(...excluded, batchLimit) as SqlRow[]).map(row => String(row.id))

      let approved = 0
      let deferred = 0
      const failed: CandidateBatchReviewResult['failed'] = []
      for (const id of selected) {
        try {
          const reviewed = await this.review(id, { decision: 'approve' })
          if (reviewed.status === 'approved') approved += 1
          else if (reviewed.status === 'pending' && reviewed.action === 'conflict') deferred += 1
          else failed.push({ id, error: `candidate remained ${reviewed.status}` })
        } catch (error) {
          failed.push({ id, error: error instanceof Error ? error.message : String(error) })
        }
      }

      const remainingExcluded = [...new Set([...excluded, ...failed.map(item => item.id)])]
      const remainingExclusionSql = remainingExcluded.length === 0
        ? ''
        : ` AND id NOT IN (${remainingExcluded.map(() => '?').join(',')})`
      const remainingReviewable = Number((this.db.prepare(`
        SELECT COUNT(*) AS count FROM knowledge_candidates
        WHERE status='pending' AND action<>'conflict'${remainingExclusionSql}
      `).get(...remainingExcluded) as SqlRow).count ?? 0)
      const pendingTotal = Number((this.db.prepare(`
        SELECT COUNT(*) AS count FROM knowledge_candidates WHERE status='pending'
      `).get() as SqlRow).count ?? 0)
      return {
        selected: selected.length,
        approved,
        deferred,
        failed,
        remainingReviewable,
        remainingManual: Math.max(0, pendingTotal - remainingReviewable),
      }
    } finally {
      release()
    }
  }

  async claimExtraction(sourceKey: string): Promise<boolean> {
    this.assertOpen()
    const claimedAt = nowIso()
    const staleBefore = new Date(Date.now() - EXTRACTION_LEASE_MS).toISOString()
    const result = this.db.prepare(`
      INSERT INTO extraction_jobs(source_key,status,attempts,candidate_count,updated_at)
      VALUES(?,'running',1,0,?)
      ON CONFLICT(source_key) DO UPDATE SET
        status='running', attempts=extraction_jobs.attempts+1, candidate_count=0,
        last_error=NULL, completion_json=NULL, updated_at=excluded.updated_at
      WHERE (
        (extraction_jobs.status='failed' AND extraction_jobs.attempts < 3)
        OR (extraction_jobs.status='running' AND extraction_jobs.updated_at < ?)
      )
    `).run(sourceKey, claimedAt, staleBefore)
    return result.changes === 1
  }

  async completeExtraction(sourceKey: string, value: ExtractionJobCompletion | number): Promise<void> {
    this.assertOpen()
    const completion = normalizeExtractionCompletion(value)
    const result = this.db.prepare(`
      UPDATE extraction_jobs SET status='completed', candidate_count=?, last_error=NULL, completion_json=?, updated_at=?
      WHERE source_key=? AND status='running'
    `).run(completion.candidateCount, JSON.stringify(completion), nowIso(), sourceKey)
    if (result.changes === 0) {
      const current = await this.extractionJob(sourceKey)
      if (current?.status !== 'completed') throw conflict(`extraction job "${sourceKey}" is not running`)
    }
  }

  async failExtraction(sourceKey: string, error: string): Promise<void> {
    this.assertOpen()
    const result = this.db.prepare(`
      UPDATE extraction_jobs SET status='failed', last_error=?, updated_at=?
      WHERE source_key=? AND status='running'
    `).run(error.slice(0, 4000), nowIso(), sourceKey)
    if (result.changes === 0) {
      const current = await this.extractionJob(sourceKey)
      if (current?.status !== 'failed') throw conflict(`extraction job "${sourceKey}" is not running`)
    }
  }

  async resetExtraction(sourceKey: string): Promise<void> {
    this.assertOpen()
    this.db.prepare(`UPDATE extraction_jobs SET status='failed', attempts=0, candidate_count=0, last_error=NULL, completion_json=NULL, updated_at=? WHERE source_key=?`)
      .run(nowIso(), sourceKey)
  }

  async extractionJob(sourceKey: string): Promise<ExtractionJobRecord | undefined> {
    this.assertOpen()
    const row = this.db.prepare('SELECT * FROM extraction_jobs WHERE source_key = ?').get(sourceKey) as SqlRow | undefined
    return row === undefined ? undefined : rowToExtractionJob(row)
  }

  ensureBootstrapToken(token: string): void {
    this.assertOpen()
    const value = token.trim()
    if (value.length < 24) throw new Error('knowledge API token must contain at least 24 characters')
    const hash = tokenHash(value)
    const existing = this.db.prepare('SELECT id FROM api_tokens WHERE token_hash = ?').get(hash)
    if (existing !== undefined) return
    this.db.prepare(`INSERT INTO api_tokens(id,name,token_hash,permissions_json,created_at) VALUES(?,?,?,?,?)`)
      .run(newId(), 'bootstrap-admin', hash, JSON.stringify(['read', 'propose', 'write', 'admin']), nowIso())
  }

  authenticate(token: string): ApiTokenRecord | undefined {
    this.assertOpen()
    const row = this.db.prepare('SELECT * FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL')
      .get(tokenHash(token)) as SqlRow | undefined
    if (row === undefined) return undefined
    const previous = row.last_used_at == null ? undefined : String(row.last_used_at)
    const now = Date.now()
    const shouldRefresh = previous === undefined || !Number.isFinite(Date.parse(previous)) || now - Date.parse(previous) >= 60_000
    if (!shouldRefresh) return rowToToken(row)
    const usedAt = new Date(now).toISOString()
    this.db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(usedAt, String(row.id))
    return rowToToken({ ...row, last_used_at: usedAt })
  }

  createApiToken(name: string, permissions: TokenPermission[]): { record: ApiTokenRecord; token: string } {
    this.assertOpen()
    const cleanName = name.trim()
    if (cleanName.length === 0 || cleanName.length > 100) throw new Error('token name must contain 1-100 characters')
    const allowed = new Set<TokenPermission>(['read', 'propose', 'write', 'admin'])
    const normalized = [...new Set(permissions)]
    if (normalized.length === 0 || normalized.some(permission => !allowed.has(permission))) {
      throw new Error('token permissions must contain read, propose, write, or admin')
    }
    const token = `dshk_${randomBytes(32).toString('base64url')}`
    const record: ApiTokenRecord = { id: newId(), name: cleanName, permissions: normalized, createdAt: nowIso() }
    this.db.prepare(`INSERT INTO api_tokens(id,name,token_hash,permissions_json,created_at) VALUES(?,?,?,?,?)`)
      .run(record.id, record.name, tokenHash(token), JSON.stringify(record.permissions), record.createdAt)
    return { record, token }
  }

  listApiTokens(): ApiTokenRecord[] {
    this.assertOpen()
    return (this.db.prepare('SELECT * FROM api_tokens ORDER BY created_at DESC').all() as SqlRow[]).map(rowToToken)
  }

  revokeApiToken(id: string): void {
    this.assertOpen()
    const result = this.db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(nowIso(), id)
    if (result.changes === 0) throw notFound('API token', id)
  }

  deleteApiToken(id: string): void {
    this.assertOpen()
    const row = this.db.prepare('SELECT revoked_at FROM api_tokens WHERE id = ?').get(id) as SqlRow | undefined
    if (row === undefined) throw notFound('API token', id)
    if (row.revoked_at === null) throw conflict('only revoked API tokens can be deleted')
    this.db.prepare('DELETE FROM api_tokens WHERE id = ?').run(id)
  }

  /** 登记本机外链文件：只保存路径、哈希和解析后的 Markdown，不复制源文件。 */
  async linkSource(input: LinkedSourceInput): Promise<LinkedSourceResult> {
    this.assertOpen()
    await this.documentsReady
    await this.ensureLinkedOcrState()
    const ocrConfig = this.linkedOcrConfig() ?? this.options.ocr
    const file = await readLinkedSource({ ...input, ...(ocrConfig === undefined ? {} : { ocr: ocrConfig }) })
    const knowledgeBaseId = input.knowledgeBaseId?.trim() || DEFAULT_KNOWLEDGE_BASE_ID
    const existing = this.db.prepare('SELECT entry_id FROM knowledge_document_sources WHERE source_path=?').get(file.path) as SqlRow | undefined
    const cachedOcr = this.linkedOcrState.cache[file.sha256]
    const body = linkedSourceMarkdown(file, file.path) + (cachedOcr === undefined || cachedOcr.trim().length === 0 ? '' : `\n\n${cachedOcr}`)
    let entryId: string
    let refreshed = false
    if (existing !== undefined) {
      let entry = await this.get(String(existing.entry_id))
      if (entry === undefined) throw new Error(`外链文档 ${existing.entry_id} 已不存在`)
      // A path already captured by the artifact archiver lives in the artifact base.
      // An explicit target base must win so web clips land where the caller asked.
      if (entry.knowledgeBaseId !== knowledgeBaseId) {
        entry = await this.moveDocument(entry.id, knowledgeBaseId)
      }
      await this.update(entry.id, {
        knowledgeBaseId: entry.knowledgeBaseId,
        group: entry.group ?? '外链文档',
        title: input.title?.trim() || entry.title,
        body,
        type: entry.type,
        tags: [...new Set([...entry.tags, 'linked-source', file.extension])],
        scope: entry.scope,
        confidence: entry.confidence,
      }, undefined, entry.version)
      entryId = entry.id
      refreshed = true
    } else {
      const entry = await this.create({
        knowledgeBaseId,
        group: input.group?.trim() || '外链文档',
        title: input.title?.trim() || file.title,
        body,
        type: 'fact',
        tags: ['linked-source', file.extension],
        scope: { kind: 'global' },
        confidence: 0.9,
      })
      entryId = entry.id
    }
    this.db.prepare(`
      INSERT INTO knowledge_document_sources(
        entry_id,storage_mode,source_path,source_sha256,source_mtime_ms,source_size,
        extension,fuel_role,locator_map_json,table_schema_json,last_parsed_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(entry_id) DO UPDATE SET
        source_path=excluded.source_path, source_sha256=excluded.source_sha256,
        source_mtime_ms=excluded.source_mtime_ms, source_size=excluded.source_size,
        extension=excluded.extension, fuel_role=excluded.fuel_role, last_parsed_at=excluded.last_parsed_at
    `).run(
      entryId, 'linked', file.path, file.sha256, file.mtimeMs, file.size,
      file.extension, input.fuelRole ?? 'none', '[]', null, nowIso(),
    )
    if (file.pdfMissingPages !== undefined && file.pdfMissingPages.length > 0 && this.linkedOcrConfig() !== undefined) {
      await this.enqueueLinkedOcr(entryId, file.path, file.sha256, file.pdfMissingPages).catch(() => undefined)
    }
    const entry = await this.get(entryId)
    return {
      entryId,
      title: entry?.title ?? file.title,
      knowledgeBaseId: entry?.knowledgeBaseId ?? knowledgeBaseId,
      storageMode: 'linked',
      sourcePath: file.path,
      sha256: file.sha256,
      size: file.size,
      mtimeMs: file.mtimeMs,
      chars: body.length,
      truncated: file.truncated,
      refreshed,
    }
  }

  /** 查询文档关联的本地源文件路径（不区分 linked / archived）。 */
  getDocumentSourcePath(entryId: string): string | undefined {
    const row = this.db.prepare('SELECT source_path FROM knowledge_document_sources WHERE entry_id=? LIMIT 1').get(entryId) as SqlRow | undefined
    return typeof row?.source_path === 'string' && row.source_path.trim().length > 0 ? row.source_path.trim() : undefined
  }

  /** 仅在源文件 mtime/size 变化时刷新；检索和打开前可低成本调用。 */
  async refreshLinkedSourceIfChanged(entryId: string): Promise<LinkedSourceResult | undefined> {
    const readSource = (): SqlRow | undefined => this.db.prepare('SELECT source_path,source_mtime_ms,source_size FROM knowledge_document_sources WHERE entry_id=? AND storage_mode=?').get(entryId, 'linked') as SqlRow | undefined
    let source = readSource()
    if (source === undefined || typeof source.source_path !== 'string') return undefined
    // Stat values recorded by the last parse. Relocation refreshes the row's
    // mtime/size to the new file, so compare against these originals instead.
    const parsedMtimeMs = Number(source.source_mtime_ms)
    const parsedSize = Number(source.source_size)
    let info: Awaited<ReturnType<typeof stat>> | undefined
    try {
      info = await stat(source.source_path)
    } catch {
      // The recorded path vanished (moved machine / folder): try to relocate
      // it once, then compare the relocated file's stat like a normal check.
      if (await this.linkedSourcePath(entryId).catch(() => undefined) === undefined) return undefined
      source = readSource()
      if (source === undefined || typeof source.source_path !== 'string') return undefined
      try {
        info = await stat(source.source_path)
      } catch {
        return undefined
      }
    }
    if (Math.trunc(info.mtimeMs) === parsedMtimeMs && info.size === parsedSize) return undefined
    return this.refreshLinkedSource(entryId)
  }

  /** 扫描笔记工作区，把上传的 Office/PDF/图片自动纳入指定知识库。 */
  async importNoteVaultSources(knowledgeBaseId: string): Promise<{ scanned: number; linked: number; skipped: number; errors: string[] }> {
    const root = `${this.dbPath}.note-workspaces/local/vault`
    const allowed = new Set(['md', 'markdown', 'txt', 'pdf', 'docx', 'docm', 'xlsx', 'xlsm', 'pptx', 'pptm', 'ppsx', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'])
    const files: string[] = []
    const walk = async (directory: string): Promise<void> => {
      let entries
      try { entries = await readdir(directory, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue
        const path = join(directory, entry.name)
        if (entry.isDirectory()) await walk(path)
        else if (allowed.has(entry.name.split('.').pop()?.toLowerCase() ?? '')) files.push(path)
        if (files.length >= 100) return
      }
    }
    await walk(root)
    let linked = 0
    let skipped = 0
    const errors: string[] = []
    for (const path of files) {
      const existing = this.db.prepare('SELECT source_mtime_ms,source_size FROM knowledge_document_sources WHERE source_path=?').get(path) as SqlRow | undefined
      try {
        const info = await stat(path)
        if (existing !== undefined && Math.trunc(info.mtimeMs) === Number(existing.source_mtime_ms) && info.size === Number(existing.source_size)) {
          skipped += 1
          continue
        }
        await this.linkSource({ path, knowledgeBaseId, group: '笔记上传' })
        linked += 1
      } catch (error) {
        if (errors.length < 10) errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return { scanned: files.length, linked, skipped, errors }
  }

  /** 外链文档对应的本机源文件路径。 */
  async linkedSourcePath(entryId: string): Promise<string | undefined> {
    try {
      if (this.closed || typeof entryId !== 'string' || entryId.length === 0) return undefined
      const pending = this.linkedSourceRelocations.get(entryId)
      if (pending !== undefined) return await pending
      const task = this.resolveLinkedSourcePath(entryId).catch(() => undefined)
      this.linkedSourceRelocations.set(entryId, task)
      try {
        return await task
      } finally {
        if (this.linkedSourceRelocations.get(entryId) === task) this.linkedSourceRelocations.delete(entryId)
      }
    } catch {
      return undefined
    }
  }

  /**
   * 导出的 Office 文件被其他程序锁住（Windows EBUSY）时的无损兜底：
   * 不覆盖被锁原件，改为在同目录落一个新文件并把 knowledge_document_sources.source_path 指向它。
   * 只处理 uploads 管理的文件；外链文件不擅自改写用户磁盘上的原路径。
   */
  async adoptManagedExportSource(entryId: string, bytes: Uint8Array): Promise<{ path: string; name: string } | undefined> {
    this.assertOpen()
    const row = this.db.prepare(
      'SELECT storage_mode, source_path, extension FROM knowledge_document_sources WHERE entry_id=?',
    ).get(entryId) as SqlRow | undefined
    if (row === undefined || row.storage_mode !== 'managed' || typeof row.source_path !== 'string' || row.source_path.trim().length === 0) return undefined
    const oldPath = row.source_path
    const ext = typeof row.extension === 'string' && row.extension.trim().length > 0
      ? `.${row.extension.replace(/^\./u, '')}`
      : extname(oldPath)
    const stem = basename(oldPath, extname(oldPath))
    const directory = dirname(oldPath)
    const nextPath = join(directory, `${stem}-edited-${randomUUID().slice(0, 8)}${ext}`)
    const data = Buffer.from(bytes)
    await writeFile(nextPath, data, { flag: 'wx' })
    const info = await stat(nextPath)
    const sha256 = createHash('sha256').update(data).digest('hex')
    this.db.prepare(
      'UPDATE knowledge_document_sources SET source_path=?,source_sha256=?,source_mtime_ms=?,source_size=?,last_parsed_at=? WHERE entry_id=?',
    ).run(nextPath, sha256, info.mtimeMs, info.size, nowIso(), entryId)
    return { path: nextPath, name: basename(nextPath) }
  }

  /** Roots a linked source may have moved under on this machine. */
  private linkedSourceSearchRoots(): string[] {
    if (this.options.sourceSearchRoots !== undefined) return [...this.options.sourceSearchRoots]
    const roots = [process.cwd()]
    if (this.dbPath !== '' && this.dbPath !== ':memory:') {
      const databaseDirectory = dirname(this.dbPath)
      roots.push(databaseDirectory, dirname(databaseDirectory))
    }
    roots.push(homedir())
    return roots
  }

  /**
   * Resolve the source row's recorded path, relocating the file when the
   * machine / drive layout changed. A relocated path is written back to the
   * database so later calls are a single existence check again. Never throws.
   */
  private async resolveLinkedSourcePath(entryId: string): Promise<string | undefined> {
    const row = this.db.prepare(
      'SELECT source_path, source_sha256, extension FROM knowledge_document_sources WHERE entry_id=?',
    ).get(entryId) as SqlRow | undefined
    if (row === undefined || typeof row.source_path !== 'string' || row.source_path.trim().length === 0) return undefined
    const storedPath = row.source_path
    const storedSha = typeof row.source_sha256 === 'string' ? row.source_sha256 : ''
    const located = await locateLinkedSource(
      {
        sourcePath: storedPath,
        sourceSha256: storedSha,
        ...(typeof row.extension === 'string' ? { extension: row.extension } : {}),
      },
      { roots: this.linkedSourceSearchRoots() },
    )
    if (located === undefined) return undefined
    if (located.match !== 'stored') {
      this.assertOpen()
      // Compare-and-swap on the old path: if another writer re-linked this
      // entry while we were searching, keep its newer path.
      this.db.prepare(
        'UPDATE knowledge_document_sources SET source_path=?, source_sha256=?, source_mtime_ms=?, source_size=? WHERE entry_id=? AND source_path=?',
      ).run(located.path, located.sha256 ?? storedSha, located.mtimeMs, located.size, entryId, storedPath)
    }
    return located.path
  }

  /** 原文件 mtime/大小变化后重新解析，沿用同一 entry 与版本历史。 */
  async refreshLinkedSource(entryId: string): Promise<LinkedSourceResult> {
    this.assertOpen()
    const source = this.db.prepare('SELECT * FROM knowledge_document_sources WHERE entry_id=?').get(entryId) as SqlRow | undefined
    if (source === undefined || source.storage_mode !== 'linked' || typeof source.source_path !== 'string') {
      throw new Error('这个知识文档不是外链文件')
    }
    await this.ensureLinkedOcrState()
    const ocrConfig = this.linkedOcrConfig() ?? this.options.ocr
    // A moved source file is relocated (and its stored path healed) first.
    const sourcePath = (await this.linkedSourcePath(entryId)) ?? source.source_path
    const file = await readLinkedSource({ path: sourcePath, maxChars: 46_000, ...(ocrConfig === undefined ? {} : { ocr: ocrConfig }) })
    const entry = await this.get(entryId)
    if (entry === undefined) throw new Error(`外链文档 ${entryId} 已不存在`)
    await this.update(entry.id, {
      knowledgeBaseId: entry.knowledgeBaseId,
      group: entry.group ?? '外链文档',
      title: entry.title,
      body: linkedSourceMarkdown(file, file.path) + (this.linkedOcrState.cache[file.sha256] === undefined ? '' : `\n\n${this.linkedOcrState.cache[file.sha256]}`),
      type: entry.type,
      tags: [...new Set([...entry.tags, 'linked-source', file.extension])],
      scope: entry.scope,
      confidence: entry.confidence,
    }, undefined, entry.version)
    if (file.pdfMissingPages !== undefined && file.pdfMissingPages.length > 0 && this.linkedOcrConfig() !== undefined) {
      await this.enqueueLinkedOcr(entryId, file.path, file.sha256, file.pdfMissingPages).catch(() => undefined)
    }
    this.db.prepare('UPDATE knowledge_document_sources SET source_path=?,source_sha256=?,source_mtime_ms=?,source_size=?,last_parsed_at=? WHERE entry_id=?')
      .run(file.path, file.sha256, file.mtimeMs, file.size, nowIso(), entryId)
    return {
      entryId,
      title: entry.title,
      knowledgeBaseId: entry.knowledgeBaseId,
      storageMode: 'linked',
      sourcePath: file.path,
      sha256: file.sha256,
      size: file.size,
      mtimeMs: file.mtimeMs,
      chars: file.text.length,
      truncated: file.truncated,
      refreshed: true,
    }
  }

  /** 把一条知识条目的正文编译成 Wiki：支持 CoT 两阶段多层抽取（mode='cot'）或按章节快速编译（mode='section'）。 */
  async buildWikiForEntry(
    entryId: string,
    options: {
      callModel: (request: { system: string; user: string; maxTokens: number }) => Promise<string>
      budgetTokens?: number
      maxPages?: number
      mode?: 'cot' | 'section'
    },
    signal?: AbortSignal,
  ): Promise<{ status: string; pages: number; tokensEst: number; reason: string }> {
    signal?.throwIfAborted()
    const entry = await this.get(entryId)
    if (entry === undefined) throw Object.assign(new Error(`knowledge entry ${entryId} was not found`), { code: 'NOT_FOUND', status: 404 })
    const sections = splitEntrySections(entry.body)
    if (options.mode === 'cot') {
      const knownChunkIds = sections.flatMap((s) => s.chunks.map((c) => c.id))
      // 局部 Top-15 相关目录注入（O(1) 恒定上下文，防止大库 index.md 爆炸）
      const seedQuery = `${entry.title} ${entry.body.slice(0, 320).replace(/\s+/g, ' ')}`
      const topRelated = await this.searchWiki(seedQuery, { kbIds: [entry.knowledgeBaseId], limit: 15 }, signal).catch(() => [])
      const localOverview = topRelated.length > 0
        ? topRelated.map((h) => `- [[${h.slug}]] ${h.title}：${(h.summary || '').slice(0, 80)}`).join('\n')
        : this.wikiIndexMarkdown().slice(0, 2000)
      const cot = await runTwoStepCotWikiIngest(
        {
          store: this.wikiServiceInstance().wiki,
          callModel: options.callModel,
          ...(signal === undefined ? {} : { signal }),
        },
        {
          kbId: entry.knowledgeBaseId,
          documentId: `${entry.id}@v${entry.version}`,
          documentTitle: entry.title,
          sourceFileName: entry.title,
          content: entry.body,
          knownChunkIds,
          ...(entry.group ? { folderHint: entry.group } : {}),
          hierarchyOverview: localOverview,
          enableWikilinkEnrich: true,
        },
      )
      await this.projectWikiFiles().catch(() => undefined)
      return {
        status: cot.status,
        pages: cot.writtenSlugs.length,
        tokensEst: cot.tokensEst,
        reason: cot.writtenSlugs.length > 0 ? `CoT 多层抽取完成：${cot.writtenSlugs.join(', ')}` : 'CoT 编译未产出新页面',
      }
    }
    const run = await runWikiIngest(
      {
        store: this.wikiServiceInstance().wiki,
        callModel: options.callModel,
        ...(options.budgetTokens === undefined ? {} : { budgetTokens: options.budgetTokens }),
        ...(options.maxPages === undefined ? {} : { maxPages: options.maxPages }),
        promptHash: `wiki-build:${entry.version}`,
      },
      {
        kbId: entry.knowledgeBaseId,
        // 版本入键：同一版本幂等跳过，改过内容后重新编译
        documentId: `${entry.id}@v${entry.version}`,
        documentHash: entry.version + ":" + entry.updatedAt,
        documentTitle: entry.title,
        sections,
        ...(signal === undefined ? {} : { enabled: true }),
      },
    )
    await this.projectWikiFiles().catch(() => undefined)
    return { status: run.status, pages: run.pages, tokensEst: run.tokensEst, reason: run.reason }
  }
  // ── 技能库（skill library）：候选 / 激活 / 投影 / 回滚 ────────────────

  private skillStoreCache: SkillStore | undefined

  private skillStore(): SkillStore {
    this.skillStoreCache ??= new SkillStore(this.db)
    return this.skillStoreCache
  }

  /** 技能库根目录：与数据库同级，便于整体备份 */
  private skillsDir(): string {
    return join(dirname(this.dbLocation()), 'skills')
  }

  /** 数据库文件位置（:memory: 时退化为临时目录） */
  private dbLocation(): string {
    return this.dbPath
  }

  private dbPath = ''

  /** 动态 OCR 配置（设置页 ocr-settings 的实时值）；缺省回退构造参数。 */
  ocrConfigProvider?: () => (OcrConfig & { maxPages?: number }) | undefined
  private linkedOcrState: { jobs: Record<string, { entryId: string; sourcePath: string; sha256: string; pages: number[]; attempts: number; nextAt: number }>; cache: Record<string, string> } = { jobs: {}, cache: {} }
  private linkedOcrStateLoaded = false
  private linkedOcrTimer: ReturnType<typeof setTimeout> | undefined
  private linkedOcrRunning = false

  private linkedOcrFilePath(): string | undefined {
    return this.dbPath === '' || this.dbPath === ':memory:' ? undefined : `${this.dbPath}.linked-ocr.json`
  }
  private async ensureLinkedOcrState(): Promise<void> {
    if (this.linkedOcrStateLoaded) return
    this.linkedOcrStateLoaded = true
    const file = this.linkedOcrFilePath()
    if (file === undefined) return
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<typeof this.linkedOcrState>
      if (parsed !== null && typeof parsed === 'object') {
        this.linkedOcrState = { jobs: parsed.jobs ?? {}, cache: parsed.cache ?? {} }
      }
    } catch { /* first run */ }
  }
  private async persistLinkedOcrState(): Promise<void> {
    const file = this.linkedOcrFilePath()
    if (file === undefined) return
    try { await writeFile(file, JSON.stringify(this.linkedOcrState), 'utf8') } catch { /* best effort */ }
  }
  private linkedOcrConfig(): (OcrConfig & { maxPages?: number }) | undefined {
    const config = this.ocrConfigProvider?.() ?? this.options.ocr
    return config !== undefined && config.enabled && typeof config.apiKey === 'string' && config.apiKey.trim().length > 0 ? config : undefined
  }
  /** 后台 OCR：只识别外链 PDF 中缺少文字层的页（缺字页列表由解析结果给出），完成后追加到条目正文。 */
  async enqueueLinkedOcr(entryId: string, sourcePath: string, sha256: string, pages: readonly number[]): Promise<void> {
    const clean = [...new Set(pages.filter(page => Number.isInteger(page) && page > 0))].sort((a, b) => a - b)
    if (clean.length === 0) return
    await this.ensureLinkedOcrState()
    const previous = this.linkedOcrState.jobs[entryId]
    const merged = previous !== undefined && previous.sha256 === sha256 ? [...new Set([...previous.pages, ...clean])].sort((a, b) => a - b) : clean
    this.linkedOcrState.jobs[entryId] = { entryId, sourcePath, sha256, pages: merged, attempts: previous !== undefined && previous.sha256 === sha256 ? previous.attempts : 0, nextAt: Date.now() }
    await this.persistLinkedOcrState()
    this.scheduleLinkedOcr(300)
  }
  private scheduleLinkedOcr(delay: number): void {
    if (this.closed) return
    if (this.linkedOcrTimer !== undefined) clearTimeout(this.linkedOcrTimer)
    this.linkedOcrTimer = setTimeout(() => { this.linkedOcrTimer = undefined; void this.pumpLinkedOcr() }, Math.max(0, delay))
    this.linkedOcrTimer.unref?.()
  }
  private async pumpLinkedOcr(): Promise<void> {
    if (this.linkedOcrRunning || this.closed) return
    this.linkedOcrRunning = true
    try {
      await this.ensureLinkedOcrState()
      const now = Date.now()
      const due = Object.values(this.linkedOcrState.jobs).filter(job => job.nextAt <= now)
      if (due.length === 0) {
        const next = Object.values(this.linkedOcrState.jobs).map(job => job.nextAt).sort((a, b) => a - b)[0]
        if (next !== undefined) this.scheduleLinkedOcr(Math.max(1000, next - Date.now()))
        return
      }
      const config = this.linkedOcrConfig()
      if (config === undefined) { this.scheduleLinkedOcr(60_000); return }
      for (const job of due.slice(0, 2)) {
        try {
          const bytes = await readFile(job.sourcePath)
          const options = { baseUrl: config.baseUrl, apiKey: config.apiKey ?? '', model: config.model, timeoutMs: config.timeoutMs, ...config.maxPages === undefined ? {} : { maxPages: config.maxPages } }
          const selected = config.maxPages !== undefined && config.maxPages > 0 ? job.pages.slice(0, config.maxPages) : job.pages
          const text = await recognizePdf(bytes, options, undefined, selected)
          if (text === undefined || text.trim().length === 0) throw new Error('OCR 未识别到文字')
          const block = `## OCR 识别文字\n\n${text.trim()}`
          const current = await this.get(job.entryId)
          if (current !== undefined && current.status === 'active' && current.documentState === 'open') {
            await this.update(current.id, { ...current, body: `${current.body.trimEnd()}\n\n${block}`, tags: [...new Set([...current.tags, 'ocr'])] }, undefined, current.version)
          }
          const cached = this.linkedOcrState.cache[job.sha256]
          this.linkedOcrState.cache[job.sha256] = cached === undefined ? block : `${cached}\n\n${block}`
          delete this.linkedOcrState.jobs[job.entryId]
          await this.persistLinkedOcrState()
        } catch {
          job.attempts += 1
          job.nextAt = Date.now() + Math.min(10 * 60_000, 30_000 * 2 ** Math.min(job.attempts, 5))
          await this.persistLinkedOcrState().catch(() => undefined)
        }
      }
      if (Object.keys(this.linkedOcrState.jobs).length > 0) this.scheduleLinkedOcr(1000)
    } finally { this.linkedOcrRunning = false }
  }

  /** L0/L1 分层索引（由插件挂载）；内容变更后入队重建。 */
  hierarchyIndexInstance?: HierarchyIndex
  onDocumentsChanged?: (knowledgeBaseIds: string[]) => void
  onEntryMutated?: (event: { kind: 'create' | 'update' | 'delete' | 'archive'; entryId: string; knowledgeBaseId: string; title?: string }) => void

  private notifyDocumentsChanged(...ids: Array<string | undefined>): void {
    try {
      const clean = [...new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0))]
      if (clean.length > 0) this.onDocumentsChanged?.(clean)
    } catch { /* index refresh must never break writes */ }
  }

  private notifyEntryMutated(event: { kind: 'create' | 'update' | 'delete' | 'archive'; entryId: string; knowledgeBaseId: string; title?: string }): void {
    try {
      this.onEntryMutated?.(event)
    } catch { /* mutation hook must never break writes */ }
  }

  /** 文档被删除或归档时，自动清理来源仅指向该文档的孤立 Wiki 页并刷新 index/log。 */
  async pruneWikiForRemovedEntry(entryId: string, kbId: string): Promise<{ removedSlugs: string[] }> {
    const wiki = this.wikiServiceInstance().wiki
    const pages = wiki.listPages(kbId)
    const removedSlugs: string[] = []
    for (const page of pages) {
      if (page.slug === 'index' || page.slug === 'log' || page.slug === 'overview') continue
      const content = page.contentMd ?? ''
      const citations = page.citationsJson ?? ''
      const mentionsEntry = content.includes(entryId) || citations.includes(entryId)
      if (!mentionsEntry) continue
      // 若 frontmatter 中 sources 仅包含被删文档（或未列出其他来源），直接清理该孤立页
      const sourcesMatch = /^sources:\s*\[([^\]]*)\]/mu.exec(content)
      const listedSources = sourcesMatch?.[1]
        ? sourcesMatch[1].split(',').map(s => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
        : []
      const remaining = listedSources.filter(src => src !== entryId)
      if (remaining.length === 0) {
        removedSlugs.push(page.slug)
      }
    }
    if (removedSlugs.length > 0) {
      wiki.deletePages(removedSlugs)
      this.appendWikiLog('prune', `文档移除自动清理 (${entryId.slice(0, 8)})`, `已移除 ${removedSlugs.length} 页孤立 Wiki`)
      await this.projectWikiFiles().catch(() => undefined)
    }
    return { removedSlugs }
  }

  async hierarchyOverview(knowledgeBaseId: string): Promise<string | undefined> {
    return this.hierarchyIndexInstance?.baseOverview(knowledgeBaseId)
  }

  async hierarchyAbstract(knowledgeBaseId: string): Promise<string | undefined> {
    return this.hierarchyIndexInstance?.baseAbstract(knowledgeBaseId)
  }

  listSkills(status?: 'candidate' | 'active' | 'rejected' | 'deprecated'): ReturnType<SkillStore['list']> {
    return this.skillStore().list(status)
  }

  listSkillProposals(name?: string, limit?: number): ReturnType<SkillStore['proposals']> {
    return this.skillStore().proposals(name, limit)
  }

  /** 把某个技能投影到磁盘（`<knowledgeDir>/skills/<name>/SKILL.md`），返回路径 */
  async projectSkill(name: string): Promise<string | undefined> {
    const record = this.skillStore().get(name)
    if (record === undefined) return undefined
    const dir = join(this.skillsDir(), record.name)
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'SKILL.md')
    await writeFile(file, record.contentMd, 'utf8')
    return file
  }

  /** 接受一条提案：写入技能库、标记 active，并投影到磁盘 */
  async applySkillProposal(input: { name: string; action: 'create' | 'update'; contentMd: string }): Promise<{ name: string; version: number; path?: string }> {
    const parsed = parseSkillMarkdown(input.contentMd)
    if (!parsed.doc || parsed.issues.length > 0) {
      throw httpErrorLike(400, `技能内容不合法：${parsed.issues.map(issue => issue.code).join(', ') || 'unknown'}`)
    }
    const saved = this.skillStore().save({
      doc: parsed.doc,
      status: 'active',
      source: 'proposal',
      changeKind: input.action === 'create' ? 'create' : 'update',
    })
    const path = await this.projectSkill(saved.name)
    return { name: saved.name, version: saved.version, ...(path === undefined ? {} : { path }) }
  }

  /** 候选转正 */
  async promoteSkill(name: string): Promise<{ name: string; version: number; path?: string }> {
    const record = this.skillStore().get(name)
    if (record === undefined) throw notFound('skill', name)
    const parsed = parseSkillMarkdown(record.contentMd)
    if (!parsed.doc) throw httpErrorLike(400, '技能内容缺少合法 frontmatter')
    const saved = this.skillStore().save({ doc: parsed.doc, status: 'active', source: record.source, changeKind: 'update' })
    const path = await this.projectSkill(saved.name)
    return { name: saved.name, version: saved.version, ...(path === undefined ? {} : { path }) }
  }

  /** 回滚到指定版本并重新投影 */
  async rollbackSkill(name: string, version: number): Promise<{ name: string; version: number; path?: string }> {
    const ok = this.skillStore().rollback(name, version)
    if (!ok) throw notFound('skill version', `${name}@${version}`)
    const record = this.skillStore().get(name)
    const path = record === undefined ? undefined : await this.projectSkill(record.name)
    return { name, version: record?.version ?? version, ...(path === undefined ? {} : { path }) }
  }

  /** 下线技能（不删历史） */
  deprecateSkill(name: string): boolean {
    return this.skillStore().deprecate(name)
  }

  private openVikingAdapterInstance: OpenVikingRetrievalAdapter | undefined

  /** 绑定或覆盖可选 OpenViking Sidecar 适配器。 */
  setOpenVikingAdapter(adapter: OpenVikingRetrievalAdapter | undefined): void {
    this.openVikingAdapterInstance = adapter
  }

  /** 获取当前 OpenViking 适配器（默认读取 OPENVIKING_URL 环境变量，未配置则 disabled）。 */
  openVikingAdapter(): OpenVikingRetrievalAdapter {
    this.openVikingAdapterInstance ??= new OpenVikingRetrievalAdapter()
    return this.openVikingAdapterInstance
  }

  /** 把 Wiki 页、index.md、log.md 落到 <knowledgeDir>/wiki/ 目录（Markdown 文件层），并异步投影到 OpenViking。 */
  async projectWikiFiles(): Promise<void> {
    if (this.dbPath === '' || this.dbPath === ':memory:') return
    const dir = join(dirname(this.dbPath), 'wiki')
    await mkdir(dir, { recursive: true })
    const pages = this.wikiServiceInstance().wiki.listAllPages()
    const ov = this.openVikingAdapter()
    for (const page of pages) {
      await writeFile(join(dir, `${page.slug}.md`), page.contentMd, 'utf8').catch(() => undefined)
      if (ov.isEnabled()) {
        void ov.projectMarkdown({ baseId: page.kbId, relativePath: `wiki/${page.slug}.md`, content: page.contentMd })
      }
    }
    await writeFile(join(dir, 'index.md'), this.wikiIndexMarkdown(), 'utf8').catch(() => undefined)
    await writeFile(join(dir, 'log.md'), this.wikiLogMarkdown(), 'utf8').catch(() => undefined)
  }

  /** Wiki 索引（index.md）：面向内容的目录，由 LLM 维护 */
  wikiIndexMarkdown(): string {
    return renderWikiIndex(this.wikiServiceInstance().wiki.listAllPages())
  }

  /** 追加一条 wiki 日志（log.md），返回最新内容 */
  appendWikiLog(kind: string, subject: string, detail = ""): string {
    const next = appendLog(this.wikiLogMarkdown(), formatLogLine(kind as WikiLogKind, subject, new Date(), detail))
    this.wikiLogCache = next
    return next
  }

  /** 读取 wiki 日志（进程内累积；调用方需要可写入文件） */
  wikiLogMarkdown(): string {
    return this.wikiLogCache ?? ""
  }

  private wikiLogCache: string | undefined

  /** 健康检查：孤立页 / 死链 / 缺引用 / 过时 / 疑似矛盾 */
  lintWikiPages(): LintReport {
    return lintWiki(this.wikiServiceInstance().wiki.listAllPages())
  }

  /** 健康检查一键修复：确定性修复死链与孤立页，全部写入 revision 历史（支持回滚）并刷新索引/图谱。 */
  async repairWikiPages(options: { targetSlug?: string } = {}): Promise<{
    repairedPages: number
    fixedDeadLinks: number
    fixedOrphans: number
    actions: Array<{ slug: string; actions: string[] }>
    report: LintReport
    summary: string
  }> {
    const wiki = this.wikiServiceInstance().wiki
    const pages = wiki.listAllPages()
    const plan = planWikiLintRepairs(pages, options)
    let repairedPages = 0
    for (const patch of plan.patches) {
      if (wiki.patchPageContent(patch.slug, patch.updatedContentMd, 'lint-fix')) {
        repairedPages += 1
      }
    }
    if (repairedPages > 0) {
      this.wikiGraphCache.clear()
      await this.projectWikiFiles().catch(() => undefined)
      this.appendWikiLog('lint', `一键修复 ${repairedPages} 页（死链 ${plan.fixedDeadLinks}，孤立页 ${plan.fixedOrphans}）`, '')
    }
    const report = this.lintWikiPages()
    const summary = repairedPages > 0
      ? `已自动修复 ${repairedPages} 页（修复死链 ${plan.fixedDeadLinks} 处、孤立页建链 ${plan.fixedOrphans} 页）；当前状态：${report.summary}`
      : `无可自动修复项（死链/孤立页已清零）；当前状态：${report.summary}`
    return {
      repairedPages,
      fixedDeadLinks: plan.fixedDeadLinks,
      fixedOrphans: plan.fixedOrphans,
      actions: plan.patches.map((p) => ({ slug: p.slug, actions: p.actions })),
      report,
      summary,
    }
  }
  /** 列出某知识库的 Wiki 页（工具层别名） */
  listWikiPages(kbId: string): WikiPageRecord[] {
    return this.wikiPages(kbId)
  }

  /** 手动编辑并保存单篇 Wiki 正文（自动写入 revision 历史、清图谱缓存并投影落盘） */
  async updateWikiPageContent(slug: string, contentMd: string): Promise<boolean> {
    const ok = this.wikiServiceInstance().wiki.patchPageContent(slug, contentMd, 'manual')
    if (!ok) return false
    this.wikiGraphCache.clear()
    await this.projectWikiFiles().catch(() => undefined)
    return true
  }

  /** 批量删除 Wiki 页面（支持指定 slugs 或清空整个知识库），并自动无损清理其余页面指向被删页的死链。 */
  async deleteWikiPages(input: { slugs?: readonly string[]; knowledgeBaseId?: string }): Promise<{ deletedCount: number; cleanedDeadLinks: number }> {
    const wiki = this.wikiServiceInstance().wiki
    const targetSlugs = input.slugs && input.slugs.length > 0
      ? [...new Set(input.slugs.map((s) => s.trim()).filter(Boolean))]
      : input.knowledgeBaseId
        ? wiki.listSlugs(input.knowledgeBaseId)
        : []
    if (targetSlugs.length === 0) return { deletedCount: 0, cleanedDeadLinks: 0 }

    const deletedCount = wiki.deletePages(targetSlugs)
    let cleanedDeadLinks = 0
    if (deletedCount > 0) {
      const deletedSet = new Set(targetSlugs)
      const remaining = wiki.listAllPages()
      for (const page of remaining) {
        const { content, removed } = stripDeadWikilinks(page.contentMd, deletedSet)
        if (removed.length > 0) {
          wiki.patchPageContent(page.slug, content, 'lint-fix')
          cleanedDeadLinks += removed.length
        }
      }
      this.wikiGraphCache.clear()
      await this.projectWikiFiles().catch(() => undefined)
      this.appendWikiLog('lint', `批量删除 ${deletedCount} 页 Wiki（同步清理 ${cleanedDeadLinks} 处死链）`, '')
    }
    return { deletedCount, cleanedDeadLinks }
  }

  /**
   * 对账并自动清理孤儿 Wiki 页：
   *  1. 已删除知识库或活跃文档数为 0 的知识库下残留的 Wiki 页（含空库 overview）；
   *  2. frontmatter `sources[]` 中所有引用文档均已不存在的孤立页，并同步清理其余页面中的死链。
   */
  async reconcileWikiWithDocuments(): Promise<{ deletedWikiPages: number; updatedWikiPages: number }> {
    const wiki = this.wikiServiceInstance().wiki
    const allPages = wiki.listAllPages()
    if (allPages.length === 0) return { deletedWikiPages: 0, updatedWikiPages: 0 }

    const validKbIds = new Set(
      (this.db.prepare('SELECT id FROM knowledge_bases').all() as SqlRow[]).map(r => String(r.id ?? '')),
    )
    const docRows = this.db.prepare(`
      SELECT d.id, d.knowledge_base_id, d.title, m.original_filename
      FROM knowledge_documents d
      LEFT JOIN knowledge_entry_meta m ON m.entry_id = d.id
      WHERE COALESCE(d.document_state, 'open') != 'archived'
    `).all() as SqlRow[]

    const activeDocCountByKb = new Map<string, number>()
    const activeNeedles = new Set<string>()
    const addNeedle = (raw: unknown): void => {
      if (typeof raw !== 'string') return
      const v = raw.trim().toLowerCase()
      if (!v) return
      activeNeedles.add(v)
      const noExt = v.replace(/\.(?:md|markdown|txt|pdf|docx?|pptx?|xlsx?|html?|csv|json|png|jpe?g|webp)$/iu, '').trim()
      if (noExt) activeNeedles.add(noExt)
    }
    for (const row of docRows) {
      const kbId = String(row.knowledge_base_id ?? '')
      activeDocCountByKb.set(kbId, (activeDocCountByKb.get(kbId) ?? 0) + 1)
      addNeedle(row.id)
      addNeedle(row.title)
      addNeedle(row.original_filename)
    }

    const isSourceAlive = (src: string): boolean => {
      const norm = src.trim().toLowerCase()
      if (!norm) return false
      if (activeNeedles.has(norm)) return true
      const noExt = norm.replace(/\.(?:md|markdown|txt|pdf|docx?|pptx?|xlsx?|html?|csv|json|png|jpe?g|webp)$/iu, '').trim()
      return noExt.length > 0 && activeNeedles.has(noExt)
    }

    const deleteSlugs: string[] = []
    const stripUpdates: Array<{ slug: string; content: string }> = []
    for (const page of allPages) {
      if (page.slug === 'index' || page.slug === 'log') continue
      // 知识库已删除或库内已无任何活跃文档：连同 overview 一起清理
      if (!validKbIds.has(page.kbId) || (activeDocCountByKb.get(page.kbId) ?? 0) === 0) {
        deleteSlugs.push(page.slug)
        continue
      }
      if (page.slug.startsWith('overview-')) continue
      const sourcesMatch = /^sources:\s*\[([^\]]*)\]/mu.exec(page.contentMd)
      if (!sourcesMatch) continue
      const listed = sourcesMatch[1]
        ? sourcesMatch[1].split(',').map(s => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
        : []
      if (listed.length === 0) continue
      const alive = listed.filter(isSourceAlive)
      if (alive.length === 0) {
        deleteSlugs.push(page.slug)
      } else if (alive.length < listed.length) {
        const rendered = `[${alive.map(v => (/[,:[\]{}#]/.test(v) ? JSON.stringify(v) : v)).join(', ')}]`
        const updated = page.contentMd.replace(/^sources:\s*\[[^\]]*\]/mu, `sources: ${rendered}`)
        stripUpdates.push({ slug: page.slug, content: updated })
      }
    }

    let deletedWikiPages = 0
    let updatedWikiPages = 0
    if (deleteSlugs.length > 0) {
      deletedWikiPages = wiki.deletePages(deleteSlugs)
    }
    for (const upd of stripUpdates) {
      wiki.patchPageContent(upd.slug, upd.content, 'lint-fix')
      updatedWikiPages += 1
    }
    if (deletedWikiPages > 0) {
      const deletedSet = new Set(deleteSlugs)
      for (const page of wiki.listAllPages()) {
        const { content, removed } = stripDeadWikilinks(page.contentMd, deletedSet)
        if (removed.length > 0) {
          wiki.patchPageContent(page.slug, content, 'lint-fix')
          updatedWikiPages += 1
        }
      }
    }
    if (deletedWikiPages > 0 || updatedWikiPages > 0) {
      this.wikiGraphCache.clear()
      await this.projectWikiFiles().catch(() => undefined)
      this.appendWikiLog('prune', `文档变动自动同步 Wiki（清理 ${deletedWikiPages} 页，更新 ${updatedWikiPages} 页）`, '')
    }
    return { deletedWikiPages, updatedWikiPages }
  }

  /** 批量删除原始知识文档，并可选级联清理被删文档独占的 Wiki 页面（保护共享实体页）。 */
  async deleteEntriesBatch(input: { ids: readonly string[]; cascadeWiki?: boolean }): Promise<{ deletedCount: number; deletedWikiPages: number; failedIds: string[] }> {
    const uniqueIds = [...new Set(input.ids.map((id) => id.trim()).filter(Boolean))]
    let deletedCount = 0
    let deletedWikiPages = 0
    const failedIds: string[] = []
    const wiki = this.wikiServiceInstance().wiki

    for (const id of uniqueIds) {
      try {
        const entry = await this.get(id)
        if (entry === undefined) continue
        const meta = this.v14?.getEntryMeta(id)
        await this.delete(id)
        deletedCount += 1
        if (input.cascadeWiki !== false) {
          const plan = planCascadeSourceDelete(wiki.listAllPages(), {
            sourceFileName: entry.title,
            ...(meta?.originalFilename ? { originalFilename: meta.originalFilename } : {}),
            documentId: entry.id,
          })
          if (plan.deleteSlugs.length > 0) {
            deletedWikiPages += wiki.deletePages(plan.deleteSlugs)
          }
          for (const upd of plan.stripSourceUpdates) {
            wiki.patchPageContent(upd.slug, upd.updatedContentMd, 'lint-fix')
          }
          for (const clean of plan.deadLinkCleanups) {
            wiki.patchPageContent(clean.slug, clean.updatedContentMd, 'lint-fix')
          }
        }
      } catch {
        failedIds.push(id)
      }
    }
    if (input.cascadeWiki !== false) {
      const reconciled = await this.reconcileWikiWithDocuments().catch(() => ({ deletedWikiPages: 0, updatedWikiPages: 0 }))
      deletedWikiPages += reconciled.deletedWikiPages
    }
    if (deletedWikiPages > 0 || deletedCount > 0) {
      this.wikiGraphCache.clear()
      await this.projectWikiFiles().catch(() => undefined)
    }
    return { deletedCount, deletedWikiPages, failedIds }
  }

  /** 从 Wiki 页生成技能候选：模型出提案 → 门控（无评测时落 candidate）→ 记录提案 */
  async saveSkillCandidate(input: {
    knowledgeBaseId: string
    pages: Array<{ slug: string; title: string; summary: string; contentMd: string; status: string }>
    targetSkill?: string
    callModel: (request: { system: string; user: string; maxTokens: number }) => Promise<string>
  }): Promise<{ name?: string; decision: string; reason: string; hash?: string }> {
    const existing = input.targetSkill === undefined ? undefined : this.skillStore().get(input.targetSkill)
    const prompt = buildSkillProposalPrompt({
      wikiPages: input.pages,
      ...(existing === undefined ? {} : { existingSkillMd: existing.contentMd }),
    })
    const raw = await input.callModel({ ...prompt, maxTokens: 3000 })
    const parsed = parseSkillProposal(raw, existing?.contentMd)
    if (parsed.proposal.action === 'no_action') return { decision: 'no_action', reason: parsed.proposal.reason || '模型判断暂不值得固化' }
    const materialized = materializeProposal(parsed.proposal, existing?.contentMd)
    if (!materialized.ok || materialized.contentMd === undefined) return { decision: 'reject', reason: materialized.reason ?? '提案无法落地' }
    const name = parsed.proposal.name ?? 'unnamed-skill'
    const baseVersion = existing?.version ?? 0
    const hash = proposalHash({ skillName: name, baseVersion: parsed.proposal.action === 'update' ? baseVersion : 0, action: parsed.proposal.action, content: materialized.contentMd })
    const gate = decideGate({ rBest: 0, rVal: 0.5, caseCount: 0, protectedRegressions: 0 })
    this.skillStore().recordProposal({
      hash,
      name,
      action: parsed.proposal.action,
      baseVersion,
      decision: gate.decision,
      delta: gate.delta,
      reason: gate.reason,
      motivatingPatterns: parsed.proposal.motivatingPatterns,
      linkedDocIds: parsed.proposal.linkedDocIds,
      contentMd: materialized.contentMd,
    })
    const doc = parseSkillMarkdown(materialized.contentMd)
    if (doc.doc === undefined) return { decision: 'reject', reason: '技能内容不合法', hash }
    this.skillStore().save({ doc: doc.doc, status: 'candidate', source: 'wiki:' + input.knowledgeBaseId, changeKind: parsed.proposal.action === 'update' ? 'update' : 'create' })
    return { name, decision: gate.decision, reason: gate.reason, hash }
  }
  /** 以指定知识文档（含外链 Office）为燃料生成/更新技能候选。 */
  async fuelSkillFromEntries(input: {
    entryIds: string[]
    knowledgeBaseId?: string
    targetSkill?: string
    callModel: (request: { system: string; user: string; maxTokens: number }) => Promise<string>
  }): Promise<{ name?: string; decision: string; reason: string; hash?: string }> {
    const entries = (await Promise.all(input.entryIds.map(id => this.get(id)))).filter((entry): entry is KnowledgeEntry => entry !== undefined)
    if (entries.length === 0) throw new Error('没有找到可用于 Skill 燃料的知识文档')
    const knowledgeBaseId = input.knowledgeBaseId ?? entries[0]!.knowledgeBaseId
    const pages = entries.map(entry => ({
      slug: `doc:${entry.id}`,
      title: entry.title,
      summary: entry.body.replace(/\s+/gu, ' ').slice(0, 300),
      contentMd: entry.body,
      status: 'done',
    }))
    return this.saveSkillCandidate({
      knowledgeBaseId,
      pages,
      ...(input.targetSkill === undefined ? {} : { targetSkill: input.targetSkill }),
      callModel: input.callModel,
    })
  }

  /** 列出某知识库的 Wiki 页（供控制台列表；不做检索打分）。 */
  wikiPages(kbId: string): WikiPageRecord[] {
    return this.wikiServiceInstance().listWikiPages(kbId)
  }

  private wikiGraphCache = new Map<string, { fingerprint: string; snapshot: WikiGraphSnapshot }>()

  private wikiPagesFingerprint(kbId?: string): string {
    try {
      const row = (kbId
        ? this.db.prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), \'\') AS max_at FROM wiki_pages WHERE kb_id=?').get(kbId)
        : this.db.prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), \'\') AS max_at FROM wiki_pages').get()) as SqlRow | undefined
      return `${Number(row?.cnt ?? 0)}:${String(row?.max_at ?? '')}`
    } catch {
      return '0:'
    }
  }

  /** 自动抽取 Wiki 关系图、Louvain 社区与图谱洞察（带版本指纹内存缓存，未变更 0ms 返回）。 */
  wikiKnowledgeGraph(kbId?: string): WikiGraphSnapshot {
    const cacheKey = kbId ?? '__all__'
    const fingerprint = this.wikiPagesFingerprint(kbId)
    const cached = this.wikiGraphCache.get(cacheKey)
    if (cached && cached.fingerprint === fingerprint) return cached.snapshot
    const snapshot = this.wikiServiceInstance().buildKnowledgeGraph(kbId)
    if (this.wikiGraphCache.size > 16) this.wikiGraphCache.clear()
    this.wikiGraphCache.set(cacheKey, { fingerprint, snapshot })
    return snapshot
  }

  /** 查询单个 Wiki 页的 1–2 跳关联邻居。 */
  wikiGraphNeighbors(slug: string, kbId?: string, limit = 8): {
    node?: WikiGraphSnapshot['nodes'][number]
    neighbors: GraphExpansionHit[]
  } {
    return this.wikiServiceInstance().getGraphNeighbors(slug, kbId, limit)
  }

  /** 模型管理二级页概览（任务路由解析 + 能力位图）。 */
  wikiModelOverview(input: Parameters<WikiSkillService['modelOverview']>[0] = {}) {
    return this.wikiServiceInstance().modelOverview(input)
  }

  /**
   * 激活指定场景/专家：
   * 1) 查找并命中对应场景（若未找到则回落到 scene:general）
   * 2) 汇总该场景的 L1 记忆、相关 Wiki 摘要、关联文档与活跃技能
   * 3) 自动记录本次激活到会话调用链 DAG 与探索账本
   */
  async activateExpert(
    input: { sceneIdOrAlias: string; sessionId?: string; turn?: number },
    signal?: AbortSignal,
  ): Promise<{
    sceneId: string
    sceneName: string
    expertId: string
    expertName: string
    brief: string
    memoryCount: number
    wikiCount: number
    docCount: number
    skillCount: number
  }> {
    signal?.throwIfAborted()
    this.assertOpen()
    const scenes = this.trinity.listScenes({ includeDormant: true })
    const raw = input.sceneIdOrAlias.trim().toLowerCase()
    const matched = scenes.find(scene =>
      scene.id.toLowerCase() === raw
      || scene.expertId.toLowerCase() === raw
      || scene.name.toLowerCase() === raw
      || scene.aliases.some(alias => alias.toLowerCase() === raw),
    ) ?? this.trinity.getScene('scene:general') ?? scenes[0]

    if (!matched) {
      throw new Error('没有可用的知识场景')
    }

    this.trinity.touchScene(matched.id)
    const memories = this.trinity.listMemories({ sceneId: matched.id, status: 'active', limit: 8 })
    const wikiQuery = [matched.name, matched.triggerSummary, ...matched.aliases.slice(0, 3)].join(' ')
    const wikiHits = await this.searchWiki(wikiQuery, { limit: 4 }, signal).catch(() => [])
    const docs = (await this.listDocuments(undefined, matched.id === 'scene:general' ? undefined : matched.name).catch(() => [])).slice(0, 4)
    const skills = this.listSkills('active').filter(skill =>
      matched.id === 'scene:general'
      || matched.toolSignals.includes(skill.name)
      || skill.name.toLowerCase().includes(matched.name.toLowerCase()),
    ).slice(0, 4)

    const brief = this.trinity.buildExpertL1Brief(
      matched,
      wikiHits.map(hit => ({ slug: hit.slug, title: hit.title, summary: hit.summary })),
      skills.map(skill => ({ name: skill.name, description: `v${skill.version} (${skill.status})` })),
      docs.map(doc => ({ entryId: doc.id, title: doc.title, sourcePath: doc.sourcePath ?? doc.relPath })),
    )

    if (input.sessionId) {
      const turn = input.turn ?? 1
      this.ledger.markExpertActivated(input.sessionId, matched.expertId)
      const sessionNodeId = `session:${input.sessionId}`
      const turnNodeId = `turn:${input.sessionId}:${turn}`
      const sceneNodeId = `scene:${matched.id}`
      const expertNodeId = `expert:${matched.expertId}`
      this.trinity.recordDagNode({
        sessionId: input.sessionId,
        nodeId: sessionNodeId,
        nodeKind: 'session',
        label: `会话 ${input.sessionId.slice(0, 8)}`,
        turn,
      })
      this.trinity.recordDagNode({
        sessionId: input.sessionId,
        nodeId: turnNodeId,
        nodeKind: 'turn',
        label: `第 ${turn} 轮`,
        turn,
      })
      this.trinity.recordDagNode({
        sessionId: input.sessionId,
        nodeId: sceneNodeId,
        nodeKind: 'scene',
        label: matched.name,
        refId: matched.id,
        turn,
      })
      this.trinity.recordDagNode({
        sessionId: input.sessionId,
        nodeId: expertNodeId,
        nodeKind: 'expert',
        label: `${matched.name}专家`,
        refId: matched.expertId,
        turn,
      })
      this.trinity.recordDagEdge({ sessionId: input.sessionId, fromNodeId: sessionNodeId, toNodeId: turnNodeId, relation: 'triggers', turn })
      this.trinity.recordDagEdge({ sessionId: input.sessionId, fromNodeId: turnNodeId, toNodeId: sceneNodeId, relation: 'routes_to', turn })
      this.trinity.recordDagEdge({ sessionId: input.sessionId, fromNodeId: sceneNodeId, toNodeId: expertNodeId, relation: 'activates', turn })

      for (const mem of memories.slice(0, 5)) {
        const memNodeId = `memory:${mem.id}`
        this.trinity.recordDagNode({
          sessionId: input.sessionId,
          nodeId: memNodeId,
          nodeKind: 'memory',
          label: mem.summary.slice(0, 36),
          refId: mem.id,
          meta: { kind: mem.kind, summary: mem.summary },
          turn,
        })
        this.trinity.recordDagEdge({ sessionId: input.sessionId, fromNodeId: expertNodeId, toNodeId: memNodeId, relation: 'recalls', turn })
      }
      for (const hit of wikiHits.slice(0, 4)) {
        const wikiNodeId = `wiki:${hit.slug}`
        this.trinity.recordDagNode({
          sessionId: input.sessionId,
          nodeId: wikiNodeId,
          nodeKind: 'wiki',
          label: hit.title,
          refId: hit.slug,
          meta: { score: hit.score, kbId: hit.kbId },
          turn,
        })
        this.trinity.recordDagEdge({ sessionId: input.sessionId, fromNodeId: expertNodeId, toNodeId: wikiNodeId, relation: 'recalls', turn })
      }
      for (const doc of docs.slice(0, 3)) {
        const docNodeId = `doc:${doc.id}`
        this.trinity.recordDagNode({
          sessionId: input.sessionId,
          nodeId: docNodeId,
          nodeKind: 'document',
          label: doc.title,
          refId: doc.id,
          turn,
        })
        this.trinity.recordDagEdge({ sessionId: input.sessionId, fromNodeId: expertNodeId, toNodeId: docNodeId, relation: 'references', turn })
      }
      for (const skill of skills.slice(0, 3)) {
        const skillNodeId = `skill:${skill.name}`
        this.trinity.recordDagNode({
          sessionId: input.sessionId,
          nodeId: skillNodeId,
          nodeKind: 'skill',
          label: skill.name,
          refId: skill.name,
          meta: { version: skill.version },
          turn,
        })
        this.trinity.recordDagEdge({ sessionId: input.sessionId, fromNodeId: expertNodeId, toNodeId: skillNodeId, relation: 'uses_skill', turn })
      }
    }

    return {
      sceneId: matched.id,
      sceneName: matched.name,
      expertId: matched.expertId,
      expertName: `${matched.name}专家`,
      brief,
      memoryCount: memories.length,
      wikiCount: wikiHits.length,
      docCount: docs.length,
      skillCount: skills.length,
    }
  }

  /** 构建 Obsidian 风格 Wiki 图谱：解析 [[wikilink]] 双链、反链、孤立页与文件夹结构。 */
  async buildObsidianWikiGraph(kbId?: string, signal?: AbortSignal): Promise<ObsidianWikiGraph> {
    signal?.throwIfAborted()
    this.assertOpen()
    const bases = await this.listKnowledgeBases()
    const kbNameMap = new Map(bases.map(base => [base.id, base.name]))
    const pages = kbId
      ? this.wikiServiceInstance().wiki.listPages(kbId, 1000)
      : this.wikiServiceInstance().wiki.listAllPages(2000)

    // 读取资料库文档的最新文件夹路径，使文档归入/移动文件夹后与 Wiki 多级目录自动联动
    const defaultGroups = new Set(['', '默认', '未分组', '会话文件', '外链文档', '会话附件'])
    const entryFolderById = new Map<string, string>()
    const entryFolderByTitle = new Map<string, string>()
    const chunkToEntryId = new Map<string, string>()
    const entryFolderSet = new Set<string>()
    try {
      const entryRows = (kbId
        ? this.db.prepare('SELECT id, knowledge_base_id, title, document_group FROM knowledge_entries WHERE knowledge_base_id=? AND status=?').all(kbId, 'active')
        : this.db.prepare('SELECT id, knowledge_base_id, title, document_group FROM knowledge_entries WHERE status=?').all('active')) as SqlRow[]
      for (const row of entryRows) {
        const entryId = String(row.id ?? '')
        const entryKbId = String(row.knowledge_base_id ?? '')
        const entryTitle = String(row.title ?? '').trim().toLowerCase()
        const rawGroup = String(row.document_group ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
        if (!rawGroup || defaultGroups.has(rawGroup)) continue
        const entryKbName = kbNameMap.get(entryKbId) ?? entryKbId
        const fullFolder = `${entryKbName}/${rawGroup}`
        if (entryId) entryFolderById.set(entryId, fullFolder)
        if (entryTitle) entryFolderByTitle.set(entryTitle, fullFolder)
        entryFolderSet.add(fullFolder)
      }
      if (entryFolderById.size > 0) {
        const chunkRows = this.db.prepare('SELECT id, entry_id FROM knowledge_chunks').all() as SqlRow[]
        for (const row of chunkRows) {
          const cid = String(row.id ?? '')
          const eid = String(row.entry_id ?? '')
          if (cid && eid && entryFolderById.has(eid)) chunkToEntryId.set(cid, eid)
        }
      }
    } catch {}

    const slugSet = new Set(pages.map(page => page.slug))
    const titleToSlug = new Map<string, string>()
    for (const page of pages) {
      titleToSlug.set(page.title.trim().toLowerCase(), page.slug)
    }

    const outMap = new Map<string, Set<string>>()
    const inMap = new Map<string, Set<string>>()
    const edges: ObsidianWikiGraph['edges'] = []
    const unresolved: ObsidianWikiGraph['unresolved'] = []

    const wikilinkRe = /\[\[([^[\]|#]+)(?:#[^[\]|]*)?(?:\|[^[\]]*)?\]\]/gu
    const tagRe = /(?:^|\s)#([A-Za-z0-9_\-\u4e00-\u9fa5]+)/gu

    for (const page of pages) {
      const outs = new Set<string>()
      outMap.set(page.slug, outs)
      if (!inMap.has(page.slug)) inMap.set(page.slug, new Set())

      for (const match of page.contentMd.matchAll(wikilinkRe)) {
        const rawTarget = (match[1] ?? '').trim()
        if (!rawTarget) continue
        const resolved = slugSet.has(rawTarget)
          ? rawTarget
          : titleToSlug.get(rawTarget.toLowerCase())
        if (resolved && resolved !== page.slug) {
          if (!outs.has(resolved)) {
            outs.add(resolved)
            if (!inMap.has(resolved)) inMap.set(resolved, new Set())
            inMap.get(resolved)!.add(page.slug)
            edges.push({ source: page.slug, target: resolved, kind: 'wikilink' })
          }
        } else if (!resolved) {
          unresolved.push({ source: page.slug, target: rawTarget })
        }
      }
    }

    const foldersMap = new Map<string, { kbId: string; kbName: string; slugs: string[] }>()
    const nodes: ObsidianWikiNode[] = pages.map(page => {
      const outLinks = [...(outMap.get(page.slug) ?? [])]
      const inLinks = [...(inMap.get(page.slug) ?? [])]
      const degree = outLinks.length + inLinks.length
      const tags = new Set<string>()
      for (const match of page.contentMd.matchAll(tagRe)) {
        if (match[1]) tags.add(match[1])
      }
      let citations: Array<Record<string, unknown>> = []
      try {
        const parsed = JSON.parse(page.citationsJson) as unknown
        if (Array.isArray(parsed)) citations = parsed as Array<Record<string, unknown>>
      } catch {}

      const kbName = kbNameMap.get(page.kbId) ?? page.kbId
      const folder = foldersMap.get(page.kbId) ?? { kbId: page.kbId, kbName, slugs: [] }
      folder.slugs.push(page.slug)
      foldersMap.set(page.kbId, folder)

      const fm = extractWikiFrontmatter(page.contentMd)
      const explicitFolder = (fm.category ?? fm.folder ?? fm.path ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
      const slugDir = page.slug.includes('/') ? page.slug.split('/').slice(0, -1).join('/') : ''
      // 优先同步源文档当前的文件夹归属（用户拖动文档到新建文件夹后，Wiki 目录即时联动）
      let sourceEntryFolder = ''
      for (const cite of citations as unknown[]) {
        if (typeof cite === 'string') {
          const eid = chunkToEntryId.get(cite) ?? cite
          if (entryFolderById.has(eid)) {
            sourceEntryFolder = entryFolderById.get(eid)!
            break
          }
        } else if (cite && typeof cite === 'object') {
          const rec = cite as Record<string, unknown>
          const eid = typeof rec.entryId === 'string' ? rec.entryId : typeof rec.documentId === 'string' ? rec.documentId : ''
          if (eid && entryFolderById.has(eid)) {
            sourceEntryFolder = entryFolderById.get(eid)!
            break
          }
        }
      }
      if (!sourceEntryFolder && Array.isArray(fm.sources)) {
        for (const src of fm.sources) {
          const key = String(src).trim()
          if (entryFolderById.has(key)) {
            sourceEntryFolder = entryFolderById.get(key)!
            break
          }
          if (entryFolderByTitle.has(key.toLowerCase())) {
            sourceEntryFolder = entryFolderByTitle.get(key.toLowerCase())!
            break
          }
        }
      }
      const normalizedExplicit = explicitFolder
        ? (explicitFolder.startsWith(`${kbName}/`) ? explicitFolder : `${kbName}/${explicitFolder}`)
        : ''
      const folderPath = sourceEntryFolder || normalizedExplicit || slugDir || `${kbName}/${fm.type || 'concept'}`

      return {
        slug: page.slug,
        kbId: page.kbId,
        kbName,
        title: page.title,
        summary: page.summary,
        status: page.status,
        updatedAt: page.updatedAt,
        tags: [...tags],
        outLinks,
        inLinks,
        degree,
        orphan: degree === 0,
        citations,
        folderPath,
      }
    })

    const enriched = this.wikiKnowledgeGraph(kbId)
    const enrichedNodeMap = new Map(enriched.nodes.map(n => [n.slug, n]))
    for (const node of nodes) {
      const info = enrichedNodeMap.get(node.slug)
      if (!info) continue
      node.pageType = info.type
      node.community = info.community
      if (info.linkCount > node.degree) {
        node.degree = info.linkCount
        node.orphan = node.degree === 0
      }
    }
    const edgeWeightMap = new Map<string, { weight: number; kind: 'wikilink' | 'related' | 'co_source' | 'note_ref' }>()
    for (const e of enriched.edges) {
      edgeWeightMap.set(`${e.source}:::${e.target}`, { weight: e.weight, kind: e.kind })
      edgeWeightMap.set(`${e.target}:::${e.source}`, { weight: e.weight, kind: e.kind })
    }
    const existingEdgeKeys = new Set<string>()
    const mergedEdges: ObsidianWikiGraph['edges'] = edges.map(edge => {
      const key = [edge.source, edge.target].sort().join(':::')
      existingEdgeKeys.add(key)
      const meta = edgeWeightMap.get(`${edge.source}:::${edge.target}`)
      return meta ? { ...edge, weight: meta.weight } : edge
    })
    for (const e of enriched.edges) {
      const key = [e.source, e.target].sort().join(':::')
      if (existingEdgeKeys.has(key)) continue
      existingEdgeKeys.add(key)
      mergedEdges.push({ source: e.source, target: e.target, kind: e.kind, weight: e.weight })
    }

    return {
      nodes,
      edges: mergedEdges,
      orphans: nodes.filter(node => node.orphan).map(node => node.slug),
      unresolved,
      folders: [...foldersMap.values()].map(folder => ({ ...folder, count: folder.slugs.length })),
      entryFolders: [...entryFolderSet].sort((a, b) => a.localeCompare(b, 'zh-CN')),
      communities: enriched.communities,
      surprisingConnections: enriched.surprisingConnections,
      knowledgeGaps: enriched.knowledgeGaps,
    }
  }

  /** 将对话中的高价值综合分析/对比归档到 Wiki（Karpathy LLM Wiki Query → Archive 闭环）。 */
  /** 跨文档实体页：跨多页出现的实体合成为实体页。 */
  async buildWikiEntities(
    options: { callModel: (request: { system: string; user: string; maxTokens: number }) => Promise<string>; kbId?: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<{ entities: number; pages: number }> {
    signal?.throwIfAborted()
    const wiki = this.wikiServiceInstance().wiki
    const all = wiki.listAllPages()
    const targetKb = options.kbId ?? all[0]?.kbId ?? DEFAULT_KNOWLEDGE_BASE_ID
    const pages = all.filter(page => page.kbId === targetKb && (page.status === 'done' || page.status === 'partial') && !page.slug.startsWith('entity-'))
    if (pages.length < 2) return { entities: 0, pages: 0 }
    const listing = pages.slice(0, 80).map(page => `- ${page.slug} | ${page.title} | ${page.summary.slice(0, 100)}`).join('\n')
    let raw = ''
    try {
      raw = await options.callModel({
        system: 'You extract cross-document entities. Output strict JSON only: {"entities":[{"name":"实体名","slug":"english-or-pinyin-slug","pages":["page-slug"]}]}. Only include entities that appear in at least two pages. At most 6 entities.',
        user: `Existing Wiki pages:\n${listing}`,
        maxTokens: 1200,
      })
    } catch { return { entities: 0, pages: 0 } }
    const cleaned = raw.replace(/^```(?:json)?\s*/u, '').replace(/\s*```$/u, '').trim()
    let entities: Array<{ name?: unknown; slug?: unknown; pages?: unknown }> = []
    try { const parsed = JSON.parse(cleaned) as { entities?: unknown }; if (Array.isArray(parsed.entities)) entities = parsed.entities as typeof entities } catch { return { entities: 0, pages: 0 } }
    const known = new Map(pages.map(page => [page.slug, page]))
    const existingSlugs = new Set(wiki.listSlugs(targetKb))
    let written = 0
    for (const entity of entities.slice(0, options.limit ?? 4)) {
      const name = typeof entity.name === 'string' ? entity.name.trim() : ''
      const rawSlug = typeof entity.slug === 'string' ? entity.slug.trim() : ''
      const related = Array.isArray(entity.pages) ? entity.pages.filter((slug): slug is string => typeof slug === 'string' && known.has(slug)) : []
      if (name.length === 0 || rawSlug.length === 0 || related.length < 2) continue
      const slug = `entity-${rawSlug.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 40)}`
      const sources = related.slice(0, 6).map(sourceSlug => { const page = known.get(sourceSlug)!; return `## [[${sourceSlug}]] ${page.title}\n${page.contentMd.slice(0, 700)}` }).join('\n\n')
      let body = ''
      try {
        body = await options.callModel({
          system: 'You write a wiki entity page for a human reader. Output markdown only with frontmatter --- title: … summary: … links: [slug1, slug2] ---. Required sections: ## 当前状态, ## 已定决策, ## 未决问题, ## 相关页面 (links to source pages as [[slug]]). Merge facts from multiple sources, flag contradictions, keep it short. Do not invent facts. No code fences.',
          user: `实体：${name}\n来源页：${related.map(s => `[[${s}]]`).join(', ')}\n\n${sources}`,
          maxTokens: 1400,
        })
      } catch { continue }
      const trimmed = body.trim()
      if (trimmed.length === 0) continue
      const sections = related.map(sourceSlug => ({ heading: `来源：${known.get(sourceSlug)!.title}`, body: `见 [[${sourceSlug}]]。`, citations: [] as string[] }))
      wiki.upsertPage({
        kbId: targetKb,
        draft: { slug, title: `实体：${name}`, summary: `跨文档实体页：${name}（${related.length} 个来源）`, sections: [{ heading: '综合', body: trimmed, citations: [] }, ...sections], links: related },
        status: 'done', issues: [], pipelineVersion: 1, promptHash: 'entity:v1', changeKind: 'manual',
      })
      this.appendWikiLog('build', `实体页：${name}`, `entity page [[${slug}]] from ${related.length} pages`)
      if (!existingSlugs.has(slug)) written += 1
    }
    await this.projectWikiFiles().catch(() => undefined)
    return { entities: written, pages: pages.length }
  }

  async archiveWikiAnswer(
    input: {
      kbId?: string
      title: string
      summary?: string
      contentMd: string
      tags?: string[]
      sessionId?: string
      turn?: number
    },
    signal?: AbortSignal,
  ): Promise<{ slug: string; title: string; kbId: string }> {
    signal?.throwIfAborted()
    this.assertOpen()
    const kbId = input.kbId?.trim() || DEFAULT_KNOWLEDGE_BASE_ID
    const title = input.title.trim()
    if (!title) throw new Error('归档 Wiki 标题不能为空')
    const baseSlug = title
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5]+/gu, '-')
      .replace(/^-+|-+$/gu, '')
      .slice(0, 48) || `note-${Date.now().toString(36)}`
    const slug = `answer-${baseSlug}`
    const summary = (input.summary?.trim() || input.contentMd.replace(/\s+/gu, ' ').slice(0, 180))
    const tagLine = input.tags && input.tags.length > 0 ? `\n\n${input.tags.map(tag => `#${tag.replace(/^#/u, '')}`).join(' ')}` : ''
    const body = `${input.contentMd.trim()}${tagLine}`
    const wikilinks = [...body.matchAll(/\[\[([^[\]|#]+)/gu)].map(m => (m[1] ?? '').trim()).filter(Boolean)
    this.wikiServiceInstance().wiki.upsertPage({
      draft: {
        slug,
        title,
        summary,
        sections: [{ heading: '结论与综合', body, citations: [] }],
        links: [...new Set(wikilinks)],
      },
      kbId,
      status: 'done',
      issues: [],
      pipelineVersion: 1,
      promptHash: 'answer-archive:v1',
      changeKind: 'manual',
      meta: { type: 'query', ...(input.tags && input.tags.length > 0 ? { tags: input.tags } : {}) },
    })
    this.appendWikiLog('query', title, `archived as [[${slug}]]`)
    await this.projectWikiFiles().catch(() => undefined)
    if (input.sessionId) {
      const turn = input.turn ?? 1
      const writeNodeId = `writeback:wiki:${slug}`
      this.trinity.recordDagNode({
        sessionId: input.sessionId,
        nodeId: writeNodeId,
        nodeKind: 'writeback',
        label: `归档 Wiki: ${title}`,
        refId: slug,
        turn,
      })
      this.trinity.recordDagEdge({
        sessionId: input.sessionId,
        fromNodeId: `turn:${input.sessionId}:${turn}`,
        toNodeId: writeNodeId,
        relation: 'writes_back',
        turn,
      })
    }
    return { slug, title, kbId }
  }
  /** Wiki 检索：本地库直接跑加权匹配，远程端不实现（调用方降级）。 */
  async searchWiki(
    query: string,
    options: { kbIds?: string[]; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<WikiSearchHit[]> {
    signal?.throwIfAborted()
    const service = this.wikiServiceInstance()
    const kbIds = options.kbIds
    const ids = kbIds !== undefined && kbIds.length > 0
      ? kbIds
      : (this.db.prepare('SELECT DISTINCT kb_id FROM wiki_pages').all() as SqlRow[]).map(row => String(row.kb_id ?? '')).filter(id => id.length > 0)
    const limit = Math.max(1, Math.min(options.limit ?? 5, 20))
    const slugs = service.wiki.searchSlugs(query, ids, Math.max(limit * 6, 30))
    const pages = ids.flatMap(kbId => service.listWikiPages(kbId))
    const candidateSlugs = new Set(slugs)
    const rankedPool = slugs.length > 0 && pages.length > 60
      ? pages.filter(p => candidateSlugs.has(p.slug))
      : pages
    const localHits = searchWikiPagesWithGraph(
      rankedPool.map(page => ({
        slug: page.slug,
        kbId: page.kbId,
        title: page.title,
        summary: page.summary,
        contentMd: page.contentMd,
        status: page.status,
        citationsJson: page.citationsJson,
      })),
      query,
      limit,
    )
    const ov = this.openVikingAdapter()
    if (!ov.isEnabled() || ids.length === 0) return localHits
    const ovHits = await ov.searchMounted({ query, mountedBaseIds: ids, limit, ...(signal ? { signal } : {}) })
    if (ovHits.length === 0) return localHits

    const pageBySlug = new Map(pages.map(p => [p.slug, p]))
    const fused = fuseThreeWayCandidates(
      {
        fts: localHits.filter(h => h.expandedFrom === undefined).map(h => ({ id: h.slug, title: h.title, score: h.score, source: 'fts' as const, abstract: h.summary })),
        graph: localHits.filter(h => h.expandedFrom !== undefined).map(h => ({ id: h.slug, title: h.title, score: h.score, source: 'graph' as const, abstract: h.summary })),
        openviking: ovHits
          .filter(h => pageBySlug.has(h.slugOrId))
          .map(h => ({ id: h.slugOrId, title: pageBySlug.get(h.slugOrId)!.title, score: h.score, source: 'openviking' as const, abstract: h.abstract })),
      },
      { limit },
    )
    const localMap = new Map(localHits.map(h => [h.slug, h]))
    return fused.map(item => {
      const existing = localMap.get(item.id)
      if (existing) return { ...existing, score: Math.max(existing.score, item.fusedScore * 20) }
      const page = pageBySlug.get(item.id)!
      return {
        slug: page.slug,
        kbId: page.kbId,
        title: page.title,
        summary: page.summary,
        snippet: item.abstract || page.summary || page.contentMd.slice(0, 160),
        status: page.status,
        score: Math.round(item.fusedScore * 20 * 1000) / 1000,
      }
    })
  }

  /** 读取单个 Wiki 页（自动召回 / 工具 / 页面共用） */
  async getWikiPage(slug: string, signal?: AbortSignal): Promise<WikiPageRecord | undefined> {
    signal?.throwIfAborted()
    return this.wikiServiceInstance().getWikiPage(slug)
  }

  private wikiServiceCache: WikiSkillService | undefined

  private wikiServiceInstance(): WikiSkillService {
    this.wikiServiceCache ??= new WikiSkillService(this.db)
    return this.wikiServiceCache
  }
  async close(): Promise<void> {
    if (this.closed) return
    if (this.linkedOcrTimer !== undefined) clearTimeout(this.linkedOcrTimer)
    this.linkedOcrTimer = undefined
    await this.documentsReady
    this.closed = true
    this.retrievalIndex.close()
    this.db.close()
    await this.notes.close()
  }

  private writeVersion(entry: KnowledgeEntry, changeKind: KnowledgeVersion['changeKind']): void {
    const snapshot: KnowledgeVersion['snapshot'] = {
      knowledgeBaseId: entry.knowledgeBaseId,
      title: entry.title,
      body: entry.body,
      type: entry.type,
      tags: entry.tags,
      group: entry.group ?? '',
      scope: entry.scope,
      confidence: entry.confidence,
      ...entry.source === undefined ? {} : { source: entry.source },
      status: entry.status,
      documentState: entry.documentState,
      ...entry.finalizedAt === undefined ? {} : { finalizedAt: entry.finalizedAt },
      ...entry.finalizationNote === undefined ? {} : { finalizationNote: entry.finalizationNote },
    }
    this.db.prepare(`INSERT INTO knowledge_versions(id,knowledge_id,version,snapshot_json,change_kind,created_at) VALUES(?,?,?,?,?,?)`)
      .run(newId(), entry.id, entry.version, JSON.stringify(snapshot), changeKind, nowIso())
  }

  /** 一次性将旧库 FTS5 索引升级为中文预分词（bigram + 原词），显著提升中文检索速度与召回率。 */
  private ensureCjkFtsIndex(): void {
    const VERSION = 'cjk_bigram_v1'
    try {
      const current = this.db.prepare("SELECT value FROM knowledge_meta WHERE key='fts_tokenizer_version'").get() as SqlRow | undefined
      if (current?.value === VERSION) return
      const rows = this.db.prepare("SELECT id, title, body, tags_json, document_group FROM knowledge_entries WHERE status='active'").all() as SqlRow[]
      this.db.exec('BEGIN')
      try {
        this.db.exec('DELETE FROM knowledge_fts')
        const insert = this.db.prepare('INSERT INTO knowledge_fts(knowledge_id,title,body,tags) VALUES(?,?,?,?)')
        for (const row of rows) {
          let tagsText = ''
          try {
            const parsed = JSON.parse(String(row.tags_json ?? '[]')) as unknown
            if (Array.isArray(parsed)) tagsText = parsed.map(String).join(' ')
          } catch {}
          const groupText = String(row.document_group ?? '').trim()
          const titleText = String(row.title ?? '')
          const bodyText = groupText ? `${groupText}\n${String(row.body ?? '')}` : String(row.body ?? '')
          insert.run(
            String(row.id),
            tokenizeForFts(titleText, 4_000),
            tokenizeForFts(bodyText, 60_000),
            tokenizeForFts(tagsText, 2_000),
          )
        }
        this.db.prepare("INSERT OR REPLACE INTO knowledge_meta(key,value) VALUES('fts_tokenizer_version',?)").run(VERSION)
        this.db.exec('COMMIT')
      } catch (err) {
        try { this.db.exec('ROLLBACK') } catch {}
        throw err
      }
    } catch { /* 索引重建失败不阻塞数据库打开 */ }
  }

  /** 为单条活跃文档重建 FTS5 中文预分词索引（用于取消归档或 OCR 更正后）。 */
  async rebuildEntryFts(entryId: string): Promise<void> {
    this.assertOpen()
    const entry = await this.get(entryId)
    if (entry !== undefined) this.upsertFts(entry)
  }

  /** 按状态列出条目（支持已归档视图检索与清单导出）。 */
  listEntriesByStatus(status: 'active' | 'archived', query?: string): Array<{
    id: string
    knowledgeBaseId: string
    title: string
    group: string
    tags: string[]
    body: string
    sizeBytes: number
    sourcePath?: string
    sourceSessionId?: string
    sourceOrigin?: string
    createdAt: string
    updatedAt: string
  }> {
    this.assertOpen()
    const args: string[] = [status]
    let where = 'e.status = ?'
    const q = query?.trim()
    if (q) {
      const like = `%${escapeSqlLike(q)}%`
      where += ` AND (e.title LIKE ? ESCAPE '\\' OR e.body LIKE ? ESCAPE '\\' OR e.tags_json LIKE ? ESCAPE '\\')`
      args.push(like, like, like)
    }
    const rows = this.db.prepare(`
      SELECT
        e.id, e.knowledge_base_id, e.title, e.document_group, e.tags_json, e.body,
        e.source_session_id, e.source_origin, e.created_at, e.updated_at,
        (SELECT source_path FROM knowledge_document_sources WHERE entry_id=e.id LIMIT 1) AS source_path,
        COALESCE(
          (SELECT source_size FROM knowledge_document_sources WHERE entry_id=e.id AND source_size > 0 LIMIT 1),
          LENGTH(CAST(e.body AS BLOB))
        ) AS size_bytes
      FROM knowledge_entries e
      WHERE ${where}
      ORDER BY e.updated_at DESC, e.id ASC
      LIMIT 5000
    `).all(...args) as SqlRow[]
    return rows.map(r => {
      let tags: string[] = []
      try {
        const parsed = JSON.parse(String(r.tags_json ?? '[]')) as unknown
        if (Array.isArray(parsed)) tags = parsed.map(String)
      } catch {}
      return {
        id: String(r.id),
        knowledgeBaseId: String(r.knowledge_base_id),
        title: String(r.title),
        group: String(r.document_group ?? ''),
        tags,
        body: String(r.body ?? ''),
        sizeBytes: Number(r.size_bytes ?? 0),
        ...(r.source_path == null ? {} : { sourcePath: String(r.source_path) }),
        ...(r.source_session_id == null ? {} : { sourceSessionId: String(r.source_session_id) }),
        ...(r.source_origin == null ? {} : { sourceOrigin: String(r.source_origin) }),
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
      }
    })
  }

  /** 提交 OCR 识别文字更正：更新正文、重建 FTS5 索引并记录审计日志，原图不变。 */
  async updateOcrText(entryId: string, correctedText: string, actor = '当前账号'): Promise<KnowledgeEntry> {
    this.assertOpen()
    const current = await this.get(entryId)
    if (!current) throw notFound('knowledge entry', entryId)
    const prevBody = current.body
    const updated = await this.update(entryId, {
      knowledgeBaseId: current.knowledgeBaseId,
      group: current.group ?? '',
      title: current.title,
      body: correctedText,
      type: current.type,
      tags: current.tags,
      scope: current.scope,
      confidence: current.confidence,
    }, undefined, current.version)
    this.v14.upsertEntryMeta(entryId, {
      isOcr: true,
      parseStatus: 'ready',
      parseProgress: 100,
      parseError: '',
      charCount: correctedText.length,
    })
    this.v14.appendAuditLog({
      entryId,
      actor,
      action: 'ocr_correct',
      before: { charCount: prevBody.length },
      after: { charCount: correctedText.length },
    })
    return updated
  }

  private upsertFts(entry: KnowledgeEntry): void {
    this.db.prepare('DELETE FROM knowledge_fts WHERE knowledge_id = ?').run(entry.id)
    if (entry.status === 'active') {
      const bodyWithGroup = entry.group ? `${entry.group}\n${entry.body}` : entry.body
      this.db.prepare('INSERT INTO knowledge_fts(knowledge_id,title,body,tags) VALUES(?,?,?,?)')
        .run(
          entry.id,
          tokenizeForFts(entry.title, 4_000),
          tokenizeForFts(bodyWithGroup, 60_000),
          tokenizeForFts(entry.tags.join(' '), 2_000),
        )
    }
  }

  private async syncAllDocuments(): Promise<void> {
    await this.documentStore.initialize()
    const bases = this.db.prepare('SELECT id FROM knowledge_bases').all() as SqlRow[]
    for (const base of bases) await this.syncKnowledgeDocuments(String(base.id))
  }

  private enqueueDocumentSync<T>(operation: () => Promise<T>): Promise<T> {
    return enqueueDocumentProjection(this.documentStore.root, operation)
  }

  private syncKnowledgeDocumentsQueued(knowledgeBaseId: string): Promise<void> {
    return this.enqueueDocumentSync(() => this.syncKnowledgeDocuments(knowledgeBaseId))
  }

  private syncKnowledgeBaseManifestQueued(knowledgeBaseId: string): Promise<void> {
    return this.enqueueDocumentSync(async () => {
      const row = this.db.prepare('SELECT * FROM knowledge_bases WHERE id=?').get(knowledgeBaseId) as SqlRow | undefined
      if (row !== undefined) await this.documentStore.ensureBase(rowToKnowledgeBase(row))
    })
  }

  private syncKnowledgeEntryQueued(entryId: string): Promise<void> {
    return this.enqueueDocumentSync(() => this.syncKnowledgeEntry(entryId))
  }

  /** Keep the derived Markdown projection proportional to one changed entry. */
  private async syncKnowledgeEntry(entryId: string): Promise<void> {
    const projected = this.db.prepare(`
      SELECT id,knowledge_base_id,rel_path FROM knowledge_documents WHERE id=?
    `).get(entryId) as SqlRow | undefined
    const entryRow = this.db.prepare(`SELECT ${ENTRY_COLUMNS} FROM knowledge_entries WHERE id=?`).get(entryId) as SqlRow | undefined
    if (entryRow === undefined || entryRow.status !== 'active') {
      if (projected !== undefined) await this.removeProjectedDocument(projected)
      this.db.prepare('DELETE FROM knowledge_documents WHERE id=?').run(entryId)
      return
    }

    const entry = rowToEntry(entryRow)
    const baseRow = this.db.prepare('SELECT * FROM knowledge_bases WHERE id=?').get(entry.knowledgeBaseId) as SqlRow | undefined
    if (baseRow === undefined) return
    const base = rowToKnowledgeBase(baseRow)
    const directory = await this.documentStore.ensureBase(base)
    const relPath = knowledgeDocumentPath(entry)
    const markdown = renderEntryMarkdown(entry)
    const stored = await this.documentStore.writeDocument(directory, relPath, markdown)
    this.upsertProjectedDocument(entry, relPath, stored.contentHash)

    if (projected !== undefined && (
      String(projected.knowledge_base_id) !== entry.knowledgeBaseId
      || String(projected.rel_path) !== relPath
    )) await this.removeProjectedDocument(projected)
  }

  private async removeProjectedDocument(projected: SqlRow): Promise<void> {
    const baseRow = this.db.prepare('SELECT * FROM knowledge_bases WHERE id=?')
      .get(String(projected.knowledge_base_id)) as SqlRow | undefined
    if (baseRow === undefined) return
    const directory = this.documentStore.baseDirectory(rowToKnowledgeBase(baseRow))
    try {
      await this.documentStore.deleteDocument(directory, String(projected.rel_path))
    } catch (error) {
      if (!(error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT')) throw error
    }
  }

  private upsertProjectedDocument(entry: KnowledgeEntry, relPath: string, projectedHash: string): void {
    const srcCols = resolveSourceColumns(entry.source, entry.tags)
    this.db.prepare(`
      INSERT INTO knowledge_documents(
        id,knowledge_base_id,rel_path,title,content,entry_count,content_hash,
        document_state,finalized_at,finalization_note,source_session_id,source_origin,source_turn,
        created_at,updated_at,document_group
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        knowledge_base_id=excluded.knowledge_base_id,rel_path=excluded.rel_path,
        title=excluded.title,content=excluded.content,entry_count=excluded.entry_count,
        content_hash=excluded.content_hash,document_state=excluded.document_state,
        finalized_at=excluded.finalized_at,finalization_note=excluded.finalization_note,
        source_session_id=excluded.source_session_id,source_origin=excluded.source_origin,source_turn=excluded.source_turn,
        updated_at=excluded.updated_at,document_group=excluded.document_group
      WHERE knowledge_documents.knowledge_base_id<>excluded.knowledge_base_id
         OR knowledge_documents.content_hash<>excluded.content_hash
         OR knowledge_documents.rel_path<>excluded.rel_path
         OR knowledge_documents.title<>excluded.title
         OR knowledge_documents.entry_count<>excluded.entry_count
         OR knowledge_documents.document_state<>excluded.document_state
         OR knowledge_documents.finalized_at IS NOT excluded.finalized_at
         OR knowledge_documents.finalization_note IS NOT excluded.finalization_note
         OR knowledge_documents.source_session_id IS NOT excluded.source_session_id
         OR knowledge_documents.source_origin<>excluded.source_origin
         OR knowledge_documents.source_turn IS NOT excluded.source_turn
         OR knowledge_documents.document_group<>excluded.document_group
    `).run(
      entry.id, entry.knowledgeBaseId, relPath, entry.title, renderEntryContent(entry), 1, projectedHash,
      entry.documentState, entry.finalizedAt ?? null, entry.finalizationNote ?? null,
      srcCols.sourceSessionId, srcCols.sourceOrigin, srcCols.sourceTurn,
      entry.createdAt, entry.updatedAt, entry.group ?? '',
    )
  }

  private async syncKnowledgeDocuments(knowledgeBaseId: string): Promise<void> {
    const baseRow = this.db.prepare('SELECT * FROM knowledge_bases WHERE id=?').get(knowledgeBaseId) as SqlRow | undefined
    if (baseRow === undefined) return
    const base = rowToKnowledgeBase(baseRow)
    const directory = await this.documentStore.ensureBase(base)
    const storedDocuments = await this.documentStore.listDocuments(directory)
    const storedById = new Map(storedDocuments.map(document => [document.metadata.id, document]))
    const entries = (this.db.prepare(`
      SELECT ${ENTRY_COLUMNS} FROM knowledge_entries
      WHERE knowledge_base_id=? AND status='active'
      ORDER BY updated_at DESC, id
    `).all(knowledgeBaseId) as SqlRow[]).map(rowToEntry)
    const desired = new Map<string, { entry: KnowledgeEntry; relPath: string; contentHash: string }>()
    for (const entry of entries) {
      const relPath = knowledgeDocumentPath(entry)
      const markdown = renderEntryMarkdown(entry)
      const current = storedById.get(entry.id)
      const contentHash = markdownHash(markdown)
      const stored = current?.relPath === relPath && current.contentHash === contentHash
        ? current
        : await this.documentStore.writeDocument(directory, relPath, markdown)
      desired.set(entry.id, {
        entry,
        relPath,
        contentHash: stored.contentHash,
      })
    }
    for (const document of storedDocuments) {
      const expected = desired.get(document.metadata.id)
      if (expected === undefined || expected.relPath !== document.relPath) {
        await this.documentStore.deleteDocument(directory, document.relPath, document.contentHash)
      }
    }
    const existing = this.db.prepare('SELECT id FROM knowledge_documents WHERE knowledge_base_id=?')
      .all(knowledgeBaseId) as SqlRow[]
    for (const document of desired.values()) {
      this.upsertProjectedDocument(document.entry, document.relPath, document.contentHash)
    }
    for (const row of existing) {
      if (!desired.has(String(row.id))) this.db.prepare('DELETE FROM knowledge_documents WHERE id=?').run(String(row.id))
    }
  }
}

function renderEntryMarkdown(entry: KnowledgeEntry): string {
  return renderKnowledgeMarkdown({
    metadata: {
      id: entry.id,
      type: entry.type,
      tags: entry.tags,
      group: entry.group ?? '',
      scope: entry.scope,
      confidence: entry.confidence,
      status: entry.status,
      documentState: entry.documentState,
      ...entry.finalizedAt === undefined ? {} : { finalizedAt: entry.finalizedAt },
      ...entry.finalizationNote === undefined ? {} : { finalizationNote: entry.finalizationNote },
    },
    title: entry.title,
    body: entry.body,
  })
}

function renderEntryContent(entry: KnowledgeEntry): string {
  return `# ${markdownHeading(entry.title)}\n\n${entry.body.trim()}\n`
}

function markdownHeading(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/^#+\s*/, '').trim()
}

function rowToEntry(row: SqlRow): KnowledgeEntry {
  const source = row.source_json == null ? undefined : JSON.parse(String(row.source_json)) as KnowledgeDraft['source']
  return {
    id: String(row.id),
    knowledgeBaseId: row.knowledge_base_id == null ? DEFAULT_KNOWLEDGE_BASE_ID : String(row.knowledge_base_id),
    group: String(row.document_group ?? ''),
    title: String(row.title),
    body: String(row.body),
    type: String(row.type) as KnowledgeEntry['type'],
    tags: JSON.parse(String(row.tags_json)) as string[],
    scope: String(row.scope_kind) === 'global'
      ? { kind: 'global' }
      : { kind: 'project', id: String(row.scope_id) },
    confidence: Number(row.confidence),
    status: String(row.status) as KnowledgeStatus,
    documentState: row.document_state == null ? 'open' : String(row.document_state) as KnowledgeEntry['documentState'],
    ...row.finalized_at == null ? {} : { finalizedAt: String(row.finalized_at) },
    ...row.finalization_note == null ? {} : { finalizationNote: String(row.finalization_note) },
    version: Number(row.version),
    ...source === undefined ? {} : { source },
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

function resolveSourceColumns(
  source: KnowledgeDraft['source'],
  tags: readonly string[],
): { sourceSessionId: string | null; sourceOrigin: string; sourceTurn: number | null } {
  const rawSid = typeof source?.sessionId === 'string' ? source.sessionId.trim() : ''
  const isManualUpload = rawSid === 'manual-upload'
  const sourceSessionId = rawSid.length > 0 && !isManualUpload ? rawSid : null
  const sourceTurn = typeof source?.turn === 'number' && Number.isInteger(source.turn) && source.turn >= 0
    ? source.turn
    : null
  let sourceOrigin = typeof source?.origin === 'string' ? source.origin.trim() : ''
  if (!sourceOrigin) {
    if (isManualUpload) sourceOrigin = 'manual-upload'
    else if (sourceSessionId) sourceOrigin = 'session'
    else if (tags.includes('外部文档')) sourceOrigin = 'connector'
    else if (tags.includes('团队资料')) sourceOrigin = 'team-sync'
    else if (tags.includes('我的收藏')) sourceOrigin = 'favorite'
    else if (tags.includes('网页抓取')) sourceOrigin = 'web-clip'
  }
  return { sourceSessionId, sourceOrigin, sourceTurn }
}

function rowToDocument(row: SqlRow): KnowledgeDocument {
  return {
    id: String(row.id),
    knowledgeBaseId: String(row.knowledge_base_id),
    group: String(row.document_group ?? ''),
    relPath: String(row.rel_path),
    title: String(row.title),
    content: String(row.content),
    entryCount: Number(row.entry_count),
    contentHash: String(row.content_hash),
    documentState: row.document_state == null ? 'open' : String(row.document_state) as KnowledgeDocument['documentState'],
    ...row.finalized_at == null ? {} : { finalizedAt: String(row.finalized_at) },
    ...row.finalization_note == null ? {} : { finalizationNote: String(row.finalization_note) },
    ...row.source_session_id == null ? {} : { sourceSessionId: String(row.source_session_id) },
    ...row.source_origin == null || String(row.source_origin).length === 0 ? {} : { sourceOrigin: String(row.source_origin) },
    ...row.source_turn == null ? {} : { sourceTurn: Number(row.source_turn) },
    ...row.remote_provider == null ? {} : { remoteProvider: String(row.remote_provider) },
    ...row.remote_provider_label == null ? {} : { remoteProviderLabel: String(row.remote_provider_label) },
    ...row.size_bytes == null ? {} : { sizeBytes: Number(row.size_bytes) },
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

function rowToDocumentSummary(row: SqlRow): KnowledgeDocumentSummary {
  return {
    id: String(row.id),
    knowledgeBaseId: String(row.knowledge_base_id),
    group: String(row.document_group ?? ''),
    relPath: String(row.rel_path),
    title: String(row.title),
    entryCount: Number(row.entry_count),
    contentHash: String(row.content_hash),
    documentState: row.document_state == null ? 'open' : String(row.document_state) as KnowledgeDocument['documentState'],
    ...row.finalized_at == null ? {} : { finalizedAt: String(row.finalized_at) },
    ...row.finalization_note == null ? {} : { finalizationNote: String(row.finalization_note) },
    ...row.source_path == null ? {} : { sourcePath: String(row.source_path) },
    ...row.source_session_id == null ? {} : { sourceSessionId: String(row.source_session_id) },
    ...row.source_origin == null || String(row.source_origin).length === 0 ? {} : { sourceOrigin: String(row.source_origin) },
    ...row.source_turn == null ? {} : { sourceTurn: Number(row.source_turn) },
    ...row.remote_provider == null ? {} : { remoteProvider: String(row.remote_provider) },
    ...row.remote_provider_label == null ? {} : { remoteProviderLabel: String(row.remote_provider_label) },
    ...row.size_bytes == null ? {} : { sizeBytes: Number(row.size_bytes) },
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

function rowToVersion(row: SqlRow): KnowledgeVersion {
  const snapshot = JSON.parse(String(row.snapshot_json)) as KnowledgeVersion['snapshot']
  if (snapshot.knowledgeBaseId === undefined) snapshot.knowledgeBaseId = DEFAULT_KNOWLEDGE_BASE_ID
  if (snapshot.documentState === undefined) snapshot.documentState = 'open'
  return {
    id: String(row.id),
    knowledgeId: String(row.knowledge_id),
    version: Number(row.version),
    snapshot,
    changeKind: String(row.change_kind) as KnowledgeVersion['changeKind'],
    createdAt: String(row.created_at),
  }
}

function rowToCandidate(row: SqlRow): KnowledgeCandidate {
  const targetId = row.target_id == null ? undefined : String(row.target_id)
  const sourceKey = row.source_key == null ? undefined : String(row.source_key)
  const reviewedAt = row.reviewed_at == null ? undefined : String(row.reviewed_at)
  const reviewNote = row.review_note == null ? undefined : String(row.review_note)
  const draft = JSON.parse(String(row.draft_json)) as KnowledgeDraft
  const change = row.change_json == null ? undefined : normalizeCandidateChange(JSON.parse(String(row.change_json)))
  if (draft.knowledgeBaseId === undefined) draft.knowledgeBaseId = DEFAULT_KNOWLEDGE_BASE_ID
  return {
    id: String(row.id),
    action: String(row.action) as KnowledgeCandidate['action'],
    ...targetId === undefined ? {} : { targetId },
    ...change === undefined ? {} : { change },
    draft,
    reason: String(row.reason),
    status: String(row.status) as KnowledgeCandidate['status'],
    ...sourceKey === undefined ? {} : { sourceKey },
    createdAt: String(row.created_at),
    ...reviewedAt === undefined ? {} : { reviewedAt },
    ...reviewNote === undefined ? {} : { reviewNote },
  }
}

type DirectProposalResolution =
  | { outcome: 'duplicate'; entry?: KnowledgeEntry }
  | { outcome: 'finalized'; entry: KnowledgeEntry }
  | { outcome: 'created' | 'merged' | 'conflict'; proposal: CandidateProposal }

function normalizeProposal(input: CandidateProposal): CandidateProposal {
  const change = normalizeCandidateChange(input.change)
  const proposal: CandidateProposal = {
    action: input.action,
    ...input.targetId === undefined ? {} : { targetId: input.targetId },
    ...change === undefined ? {} : { change },
    draft: normalizeDraft(input.draft),
    reason: input.reason.trim().slice(0, 2000),
  }
  if (proposal.action !== 'create' && proposal.targetId === undefined) {
    throw new Error(`${proposal.action} candidate requires targetId`)
  }
  if (proposal.action === 'create' && proposal.change !== undefined) {
    throw new Error('create candidate cannot contain a document change')
  }
  return proposal
}

function normalizeCandidateChange(input: CandidateChange | undefined): CandidateChange | undefined {
  if (input === undefined) return undefined
  if (input.kind === 'append') return { kind: 'append' }
  if (input.kind === 'group') {
    if (!Number.isSafeInteger(input.baseVersion) || input.baseVersion < 1) throw new Error('分组 baseVersion 必须为正整数')
    return { kind: 'group', baseVersion: input.baseVersion, group: normalizeDocumentGroup(input.group, true) }
  }
  if (input.kind === 'finalize') return normalizeFinalizationChange(input)
  if (input.kind !== 'revise') throw new Error('unsupported candidate change kind')
  if (!Number.isSafeInteger(input.baseVersion) || input.baseVersion < 1) {
    throw new Error('revision baseVersion must be a positive integer')
  }
  const baseHash = input.baseHash.trim().toLocaleLowerCase()
  if (!/^[a-f0-9]{64}$/u.test(baseHash)) throw new Error('revision baseHash must be a SHA-256 hash')
  if (!Array.isArray(input.edits) || input.edits.length < 1 || input.edits.length > 20) {
    throw new Error('revision must contain 1-20 text edits')
  }
  const edits = input.edits.map((edit, index) => {
    const oldText = edit.oldText.replace(/\r\n?/gu, '\n')
    const newText = edit.newText.replace(/\r\n?/gu, '\n')
    if (oldText.length === 0 || oldText.length > 12_000) throw new Error(`revision edit ${index + 1} anchor must contain 1-12000 characters`)
    if (newText.length > 12_000) throw new Error(`revision edit ${index + 1} replacement must contain at most 12000 characters`)
    return { oldText, newText }
  })
  const append = input.append?.trim()
  if (append !== undefined && append.length > 12_000) throw new Error('revision append must contain at most 12000 characters')
  return { kind: 'revise', baseVersion: input.baseVersion, baseHash, edits, ...append ? { append } : {} }
}

function mergeKnowledgeDraft(current: KnowledgeEntry, incoming: KnowledgeDraft, preferIncomingTitle: boolean): KnowledgeDraft {
  return normalizeDraft({
    knowledgeBaseId: current.knowledgeBaseId,
    title: preferIncomingTitle ? incoming.title : current.title,
    body: mergeKnowledgeBodies(current.body, incoming.body),
    type: current.type,
    tags: [...current.tags, ...incoming.tags],
    scope: current.scope,
    confidence: Math.max(current.confidence, incoming.confidence),
    ...incoming.source === undefined
      ? current.source === undefined ? {} : { source: current.source }
      : { source: incoming.source },
  })
}

function applyCandidateToTarget(
  current: KnowledgeEntry,
  proposal: Pick<CandidateProposal, 'change' | 'draft'>,
  preferIncomingTitle: boolean,
): { ok: true; draft: KnowledgeDraft } | { ok: false; reason: string } {
  if (proposal.change?.kind === 'group') {
    if (current.version !== proposal.change.baseVersion || current.knowledgeBaseId !== proposal.draft.knowledgeBaseId) return { ok: false, reason: '分组候选已过期，请重新读取文档后提交' }
    return { ok: true, draft: { ...current, group: proposal.change.group } }
  }
  if (proposal.change?.kind === 'finalize') {
    if (current.documentState !== 'open' || current.version !== proposal.change.baseVersion || contentHash(current) !== proposal.change.baseHash
      || current.knowledgeBaseId !== proposal.draft.knowledgeBaseId || contentHash(current) !== contentHash(proposal.draft)) {
      return { ok: false, reason: '文档或结束范围已变化，不能封存未核验的新内容' }
    }
    return { ok: true, draft: proposal.draft }
  }
  if (proposal.change?.kind !== 'revise') {
    if (potentiallyConflicts(current, proposal.draft)) return { ok: false, reason: 'candidate contradicts the current document' }
    return { ok: true, draft: mergeKnowledgeDraft(current, proposal.draft, preferIncomingTitle) }
  }
  const revised = applyKnowledgeTextEdits(current.body, proposal.change.edits, proposal.change.append)
  if (!revised.ok) return revised
  return {
    ok: true,
    draft: normalizeDraft({
      knowledgeBaseId: current.knowledgeBaseId,
      title: preferIncomingTitle ? proposal.draft.title : current.title,
      body: revised.body,
      type: current.type,
      tags: [...current.tags, ...proposal.draft.tags],
      scope: current.scope,
      confidence: Math.max(current.confidence, proposal.draft.confidence),
      ...proposal.draft.source === undefined
        ? current.source === undefined ? {} : { source: current.source }
        : { source: proposal.draft.source },
    }),
  }
}

function editedKnowledgeDraft(current: KnowledgeEntry, incoming: KnowledgeDraft): KnowledgeDraft {
  return normalizeDraft({
    ...incoming,
    knowledgeBaseId: current.knowledgeBaseId,
    type: current.type,
    scope: current.scope,
  })
}

function assertExpectedReviewVersion(current: KnowledgeEntry, expectedVersion: number | undefined): void {
  if (expectedVersion !== undefined && current.version !== expectedVersion) {
    throw conflict(`knowledge changed during review (expected version ${expectedVersion}, current version ${current.version}); reopen the editor and resolve the current document`)
  }
}

function potentiallyConflicts(current: KnowledgeEntry, incoming: KnowledgeDraft): boolean {
  const currentBody = normalizedBody(current.body)
  const incomingBody = normalizedBody(incoming.body)
  if (currentBody === incomingBody || currentBody.includes(incomingBody) || incomingBody.includes(currentBody)) return false
  if (addsDistinctMarkdownSections(current.body, incoming.body)) return false
  const overlap = termOverlap(currentBody, incomingBody)
  if (overlap < 0.35) return false
  const currentPolarity = polarity(currentBody)
  const incomingPolarity = polarity(incomingBody)
  if (currentPolarity !== 0 && incomingPolarity !== 0 && currentPolarity !== incomingPolarity) return true
  const currentValues = factualValues(currentBody)
  const incomingValues = factualValues(incomingBody)
  return currentValues.length > 0 && incomingValues.length > 0
    && !currentValues.some(value => incomingValues.includes(value))
}

function addsDistinctMarkdownSections(current: string, incoming: string): boolean {
  const currentHeadings = markdownHeadings(current)
  const incomingHeadings = markdownHeadings(incoming)
  if (currentHeadings.size === 0 || incomingHeadings.size === 0) return false
  return [...incomingHeadings].every(heading => !currentHeadings.has(heading))
}

function markdownHeadings(value: string): Set<string> {
  return new Set([...value.matchAll(/^#{1,6}\s+(.+)$/gmu)]
    .map(match => normalizedTitle(match[1] ?? ''))
    .filter(Boolean))
}

function normalizedTitle(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase().replace(/[\p{P}\p{S}\s]+/gu, '')
}

function normalizedBody(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu, ' ').trim()
}

function sharesCanonicalTopicReference(current: KnowledgeEntry, incoming: KnowledgeDraft): boolean {
  const currentReferences = canonicalTopicReferences(`${current.title}\n${current.body}`)
  if (currentReferences.size === 0) return false
  return [...canonicalTopicReferences(`${incoming.title}\n${incoming.body}`)]
    .some(reference => currentReferences.has(reference))
}

function canonicalTopicReferences(value: string): Set<string> {
  const references = new Set<string>()
  for (const match of value.matchAll(/https?:\/\/(?:www\.)?github\.com\/([^\s/?#]+)\/([^\s/?#]+)/giu)) {
    const owner = match[1]?.toLocaleLowerCase()
    const repository = match[2]?.replace(/\.git$/iu, '').replace(/[.,，。;；:：!?！？]+$/u, '').toLocaleLowerCase()
    if (owner && repository) references.add(`github:${owner}/${repository}`)
  }
  return references
}

function sameScope(left: KnowledgeDraft['scope'], right: KnowledgeDraft['scope']): boolean {
  return left.kind === right.kind && (left.kind === 'global' || left.id === (right as { kind: 'project'; id: string }).id)
}

function semanticTerms(value: string): Set<string> {
  const terms = new Set(value.match(/[a-z0-9][a-z0-9_.:/-]*/giu)?.map(term => term.toLocaleLowerCase()) ?? [])
  for (const sequence of value.match(/\p{Script=Han}+/gu) ?? []) {
    const chars = [...sequence]
    for (let index = 0; index < chars.length - 1; index += 1) terms.add(`${chars[index]}${chars[index + 1]}`)
  }
  return terms
}

function termOverlap(left: string, right: string): number {
  const leftTerms = semanticTerms(left)
  const rightTerms = semanticTerms(right)
  const denominator = Math.min(leftTerms.size, rightTerms.size)
  if (denominator === 0) return 0
  let common = 0
  for (const term of leftTerms) if (rightTerms.has(term)) common += 1
  return common / denominator
}

function polarity(value: string): -1 | 0 | 1 {
  const positive = /(?:\b(?:enable|enabled|allow|allowed|true|yes|must|should|use)\b|启用|允许|必须|应该|可以|使用)/iu.test(value)
  const negative = /(?:\b(?:disable|disabled|deny|denied|false|no|never|must not|should not|do not|don't)\b|禁用|禁止|不得|不应|不可以|不要|不能|关闭|无需)/iu.test(value)
  return positive === negative ? 0 : positive ? 1 : -1
}

function factualValues(value: string): string[] {
  return [...new Set(value.match(/\b(?:v?\d+(?:\.\d+){0,3}|true|false|enabled|disabled)\b/giu)?.map(item => item.toLocaleLowerCase()) ?? [])]
}

function rowToKnowledgeBase(row: SqlRow): KnowledgeBase {
  const writebackProvider = row.writeback_provider == null ? undefined : String(row.writeback_provider)
  const writebackModel = row.writeback_model == null ? undefined : String(row.writeback_model)
  return {
    id: String(row.id),
    name: String(row.name),
    ...(row.group_name ? { group: String(row.group_name) } : {}),
    description: String(row.description),
    defaultTags: JSON.parse(String(row.default_tags_json)) as string[],
    extractionInstructions: String(row.extraction_instructions),
    writebackPolicy: String(row.writeback_policy) as KnowledgeBase['writebackPolicy'],
    ...writebackProvider === undefined || writebackModel === undefined ? {} : { writebackProvider, writebackModel },
    status: String(row.status) as KnowledgeBase['status'],
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

function rowToMount(row: SqlRow): KnowledgeMount {
  return {
    id: String(row.id),
    targetKind: String(row.target_kind) as KnowledgeMount['targetKind'],
    targetId: String(row.target_id),
    knowledgeBaseId: String(row.knowledge_base_id),
    enabled: Number(row.enabled) === 1,
    recallEnabled: Number(row.recall_enabled) === 1,
    writeMode: String(row.write_mode) as KnowledgeMount['writeMode'],
    includeTags: JSON.parse(String(row.include_tags_json)) as string[],
    excludeTags: JSON.parse(String(row.exclude_tags_json)) as string[],
    extractionInstructions: String(row.extraction_instructions),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

function rowToExtractionJob(row: SqlRow): ExtractionJobRecord {
  const lastError = row.last_error == null ? undefined : String(row.last_error)
  const completion = row.completion_json == null
    ? undefined
    : normalizeExtractionCompletion(JSON.parse(String(row.completion_json)) as ExtractionJobCompletion)
  return {
    sourceKey: String(row.source_key),
    status: String(row.status) as ExtractionJobRecord['status'],
    attempts: Number(row.attempts),
    candidateCount: Number(row.candidate_count),
    ...lastError === undefined ? {} : { lastError },
    ...completion === undefined ? {} : { completion },
    updatedAt: String(row.updated_at),
  }
}

function normalizeExtractionCompletion(value: ExtractionJobCompletion | number): ExtractionJobCompletion {
  if (typeof value === 'number') {
    const candidateCount = Math.max(0, Math.floor(value))
    return { outcome: 'completed', candidateCount, directCount: 0, auditCount: candidateCount, destinations: [] }
  }
  if (value.outcome !== 'completed' && value.outcome !== 'skipped' && value.outcome !== 'unmounted') {
    throw new Error('extraction completion outcome is invalid')
  }
  const count = (input: number, field: string): number => {
    if (!Number.isInteger(input) || input < 0 || input > 10_000) throw new Error(`extraction completion ${field} is invalid`)
    return input
  }
  if (!Array.isArray(value.destinations) || value.destinations.length > 100) {
    throw new Error('extraction completion destinations are invalid')
  }
  const text = (input: string, field: string, limit: number): string => {
    const normalized = typeof input === 'string' ? input.trim() : ''
    if (normalized.length === 0 || normalized.length > limit) throw new Error(`extraction completion ${field} is invalid`)
    return normalized
  }
  return {
    outcome: value.outcome,
    candidateCount: count(value.candidateCount, 'candidateCount'),
    directCount: count(value.directCount, 'directCount'),
    auditCount: count(value.auditCount, 'auditCount'),
    destinations: value.destinations.map(destination => {
      if (destination.disposition !== 'written' && destination.disposition !== 'pending-review') {
        throw new Error('extraction completion disposition is invalid')
      }
      return {
        knowledgeBaseId: text(destination.knowledgeBaseId, 'knowledgeBaseId', 200),
        knowledgeBaseName: text(destination.knowledgeBaseName, 'knowledgeBaseName', 200),
        ...destination.documentId === undefined ? {} : { documentId: text(destination.documentId, 'documentId', 200) },
        documentTitle: text(destination.documentTitle, 'documentTitle', 500),
        ...destination.documentPath === undefined ? {} : { documentPath: text(destination.documentPath, 'documentPath', 1000) },
        disposition: destination.disposition,
        ...destination.documentState === 'resolved' || destination.documentState === 'complete' ? { documentState: destination.documentState } : {},
      }
    }),
  }
}

function rowToToken(row: SqlRow): ApiTokenRecord {
  const lastUsedAt = row.last_used_at == null ? undefined : String(row.last_used_at)
  const revokedAt = row.revoked_at == null ? undefined : String(row.revoked_at)
  return {
    id: String(row.id),
    name: String(row.name),
    permissions: JSON.parse(String(row.permissions_json)) as TokenPermission[],
    createdAt: String(row.created_at),
    ...lastUsedAt === undefined ? {} : { lastUsedAt },
    ...revokedAt === undefined ? {} : { revokedAt },
  }
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function toFtsQuery(text: string): string {
  const terms = text.split(/\s+/u).map(term => term.trim()).filter(Boolean).slice(0, 20)
  return terms.map(term => `"${term.replaceAll('"', '""')}"`).join(' OR ')
}

function fallbackTerms(text: string): string[] {
  const terms = new Set<string>()
  for (const word of text.toLowerCase().match(/[a-z0-9][a-z0-9_.-]{1,}/g) ?? []) terms.add(word)
  for (const sequence of text.match(/\p{Script=Han}+/gu) ?? []) {
    const chars = [...sequence]
    if (chars.length === 1) terms.add(chars[0] as string)
    for (let index = 0; index < chars.length - 1; index += 1) {
      terms.add(`${chars[index]}${chars[index + 1]}`)
    }
  }
  // Filter before allocating the budget. Sample the whole query instead of
  // silently discarding subjects mentioned near the end of a long request.
  const candidates = [...terms].filter(term => !SEARCH_STOP_TERMS.has(term))
  const limit = 40
  if (candidates.length <= limit) return candidates
  return Array.from({ length: limit }, (_, index) => candidates[Math.round(index * (candidates.length - 1) / (limit - 1))]!)
}

function relevanceScore(entry: KnowledgeEntry, query: string): number {
  const normalizedQuery = normalizedBody(query)
  if (normalizedQuery.length === 0) return 1
  const title = normalizedBody(entry.title)
  if (title === normalizedBody(documentTitleQuery(query))) return 1
  const body = normalizedBody(entry.body)
  const tags = normalizedBody(entry.tags.join(' '))
  const combined = `${title}\n${body}\n${tags}`
  if (combined.includes(normalizedQuery)) return .98
  const terms = fallbackTerms(query).filter(term => !SEARCH_STOP_TERMS.has(term))
  if (terms.length === 0) return .25
  const coverage = terms.filter(term => combined.includes(term)).length / terms.length
  const titleCoverage = terms.filter(term => title.includes(term)).length / terms.length
  const tagCoverage = terms.filter(term => tags.includes(term)).length / terms.length
  // Two distinct title terms are useful evidence even when conversational
  // instructions dilute overall query coverage. One generic word is not.
  const titleMatches = terms.filter(term => title.includes(term)).length
  const titleFloor = titleMatches >= 2 ? .3 : 0
  return Math.min(.97, Math.max(titleFloor, .05 + coverage * .72 + titleCoverage * .13 + tagCoverage * .1))
}

const SEARCH_STOP_TERMS = new Set([
  'a', 'an', 'and', 'are', 'for', 'how', 'is', 'of', 'or', 'the', 'to', 'what', 'when', 'where', 'which', 'who', 'why',
  '什么', '么是', '如何', '怎么', '是否', '介绍',
  '这轮', '不要', '别用', '任何', '工具', '假设', '我要', '要你', '帮我', '请你', '一下', '里面',
])

function encodeCursor(updatedAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ updatedAt, id })).toString('base64url')
}

function decodeCursor(cursor: string): { updatedAt: string; id: string } {
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>
    if (typeof value.updatedAt !== 'string' || typeof value.id !== 'string') throw new Error()
    return { updatedAt: value.updatedAt, id: value.id }
  } catch {
    throw Object.assign(new Error('invalid pagination cursor'), { code: 'BAD_REQUEST' })
  }
}

function encodeDocumentCursor(knowledgeBaseId: string, sortRank: number, relPath: string, id: string): string {
  return Buffer.from(JSON.stringify({ knowledgeBaseId, sortRank, relPath, id })).toString('base64url')
}

function decodeDocumentCursor(cursor: string): { knowledgeBaseId: string; sortRank: number; relPath: string; id: string } {
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>
    if (
      typeof value.knowledgeBaseId !== 'string'
      || (value.sortRank !== 0 && value.sortRank !== 1)
      || typeof value.relPath !== 'string'
      || typeof value.id !== 'string'
    ) throw new Error()
    return {
      knowledgeBaseId: value.knowledgeBaseId,
      sortRank: value.sortRank,
      relPath: value.relPath,
      id: value.id,
    }
  } catch {
    throw Object.assign(new Error('invalid document pagination cursor'), { code: 'BAD_REQUEST', status: 400 })
  }
}

function escapeSqlLike(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
}

function notFound(kind: string, id: string): Error {
  return Object.assign(new Error(`${kind} "${id}" was not found`), { code: 'NOT_FOUND' })
}

function conflict(message: string): Error {
  return Object.assign(new Error(message), { code: 'CONFLICT' })
}

function inputError(message: string): Error {
  return Object.assign(new Error(message), { code: 'BAD_REQUEST', status: 400 })
}

function finalizedConflict(entry: Pick<KnowledgeEntry, 'id' | 'title' | 'documentState'>): Error {
  const label = entry.documentState === 'resolved' ? 'resolved' : 'collection complete'
  return conflict(`knowledge document "${entry.title}" (${entry.id}) is finalized as ${label}; reopen it before making changes`)
}

function normalizeFinalizationNote(value?: string): string | undefined {
  const note = value?.trim()
  if (!note) return undefined
  if (note.length > 1000) throw new Error('finalization note must contain at most 1000 characters')
  return note
}

function httpErrorLike(status: number, message: string): Error {
  const error = new Error(message) as Error & { status?: number; code?: string }
  error.status = status
  error.code = status === 400 ? 'INVALID' : 'ERROR'
  return error
}
