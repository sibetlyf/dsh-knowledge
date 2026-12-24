/**
 * DSH 资料库 v1.4 核心存储与业务规则引擎（除语义向量外的全量后端能力）：
 * - 独立 3 级文件夹树（<=3 级、<=20 字、同级不重名、删目录不删资料移入「未分类」）
 * - 自定义标签管理（单资料 <=10 个、<=20 字、重命名同步、删标签不删资料）
 * - 资料扩展元数据与四档解析状态机（uploading / parsing / ready / failed）
 * - 归档闭环（归档/取消归档恢复原文件夹、已归档独立查询、默认检索排除已归档）
 * - 上传前置校验（格式白名单含音视频、压缩包/加密/单文件/页数/批量/20GB 配额、SHA-256 去重、同名冲突）
 * - 对话沉淀（整条回答含非文字资源 / 圈选文字、同回答幂等防重、生成产物关联不重复计容量）
 * - 引用溯源锚点、引用反查（被引用 N 次 + 失效判定 valid/updated/deleted）
 * - 审计操作记录（保留 180 天）与 180 天未访问「可归档」提示
 * - 清单导出（CSV / XLSX）
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { strToU8, zipSync } from 'fflate'

type SqlRow = Record<string, unknown>

export const QUOTA_BYTES_V14 = 20 * 1024 * 1024 * 1024 // 20 GB
export const MAX_DOC_BYTES = 200 * 1024 * 1024 // 200 MB
export const MAX_IMAGE_BYTES = 50 * 1024 * 1024 // 50 MB
export const MAX_AV_BYTES = 500 * 1024 * 1024 // 500 MB
export const MAX_BATCH_FILES = 50
export const MAX_BATCH_BYTES = 2 * 1024 * 1024 * 1024 // 2 GB
export const MAX_PAGE_COUNT = 300
export const MAX_FOLDER_DEPTH = 3
export const MAX_FOLDER_NAME_LEN = 20
export const MAX_TAG_NAME_LEN = 20
export const MAX_TAGS_PER_DOC = 10
export const AUDIT_RETENTION_DAYS = 180
export const STALE_ARCHIVE_DAYS = 180

export type V14ParseStatus = 'uploading' | 'parsing' | 'ready' | 'failed'
export type V14SourceKind = 'upload' | 'generated' | 'web_clip' | 'chat_note'
export type V14OcrQuality = 'high' | 'medium' | 'low' | ''
export type V14ConflictPolicy = 'ask' | 'replace' | 'keep_both' | 'cancel'

const DOC_EXTS = new Set(['doc', 'docx', 'md', 'markdown', 'txt', 'html', 'htm', 'rtf', 'odt', 'json', 'yaml', 'yml', 'xml'])
const PPT_EXTS = new Set(['ppt', 'pptx', 'odp'])
const PDF_EXTS = new Set(['pdf'])
const SHEET_EXTS = new Set(['xls', 'xlsx', 'csv', 'ods'])
const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'tif', 'tiff', 'ico'])
const AUDIO_EXTS = new Set(['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'opus', 'wma'])
const VIDEO_EXTS = new Set(['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v'])
const ARCHIVE_EXTS = new Set(['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2'])

export const ALL_ALLOWED_V14_EXTS = new Set([
  ...DOC_EXTS, ...PPT_EXTS, ...PDF_EXTS, ...SHEET_EXTS, ...IMAGE_EXTS, ...AUDIO_EXTS, ...VIDEO_EXTS,
])

export function extOfFileName(name: string): string {
  const leaf = name.trim().split(/[\\/]/u).pop() ?? ''
  const dot = leaf.lastIndexOf('.')
  return dot > 0 && dot < leaf.length - 1 ? leaf.slice(dot + 1).toLowerCase() : ''
}

export function isAudioVideoExt(ext: string): boolean {
  const e = ext.toLowerCase().replace(/^\./u, '')
  return AUDIO_EXTS.has(e) || VIDEO_EXTS.has(e)
}

export function isV14SupportedFileName(name: string): boolean {
  const ext = extOfFileName(name)
  return ALL_ALLOWED_V14_EXTS.has(ext)
}

export function mediaTypeForV14File(name: string): string {
  const ext = extOfFileName(name)
  const map: Record<string, string> = {
    pdf: 'application/pdf',
    md: 'text/markdown; charset=utf-8',
    txt: 'text/plain; charset=utf-8',
    csv: 'text/csv; charset=utf-8',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    webp: 'image/webp',
    bmp: 'image/bmp',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    m4a: 'audio/mp4',
    aac: 'audio/aac',
    ogg: 'audio/ogg',
    flac: 'audio/flac',
    opus: 'audio/opus',
    wma: 'audio/x-ms-wma',
    mp4: 'video/mp4',
    mov: 'video/quicktime',
    webm: 'video/webm',
    mkv: 'video/x-matroska',
    avi: 'video/x-msvideo',
    m4v: 'video/x-m4v',
    svg: 'image/svg+xml',
    json: 'application/json; charset=utf-8',
    yaml: 'text/yaml; charset=utf-8',
    yml: 'text/yaml; charset=utf-8',
    xml: 'application/xml; charset=utf-8',
  }
  return map[ext] ?? 'application/octet-stream'
}

export interface V14Folder {
  id: string
  parentId: string
  name: string
  depth: number
  path: string
  docCount: number
  createdAt: string
  updatedAt: string
}

export interface V14Tag {
  id: string
  name: string
  docCount: number
  createdAt: string
  updatedAt: string
}

export interface V14EntryMeta {
  entryId: string
  folderId: string
  originalFolderId: string
  parseStatus: V14ParseStatus
  parseStage: string
  parseProgress: number
  parseError: string
  pageCount: number | null
  charCount: number | null
  ocrQuality: V14OcrQuality
  isOcr: boolean
  sourceKind: V14SourceKind
  originalFilename: string
  contentSha256: string
  chatMessageId: string
  linkedArtifactIds: string[]
  lastAccessedAt: string
  suggestArchive: boolean
  updatedBy: string
  sourceUrl: string
  updatedAt: string
}

export interface V14AuditLog {
  id: string
  entryId: string
  actor: string
  action: string
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  createdAt: string
}

export interface V14CitationRecord {
  id: string
  entryId: string
  sessionId: string
  messageId: string
  actor: string
  pageNumber: number | null
  paragraphIndex: number | null
  charStart: number | null
  charEnd: number | null
  quoteSnapshot: string
  entryVersion: number
  status: 'valid' | 'updated' | 'deleted'
  createdAt: string
}

export interface UploadPreflightResult {
  allowed: boolean
  code?: 'unsupported_format' | 'archive_not_supported' | 'encrypted_file' | 'file_too_large' | 'page_limit_exceeded' | 'quota_exceeded' | 'duplicate_content' | 'name_conflict'
  message?: string
  duplicateEntryId?: string
  conflictEntry?: { id: string; title: string; sizeBytes: number; updatedAt: string }
  suggestedName?: string
  quota?: { usedBytes: number; quotaBytes: number; remainingBytes: number }
}

function nowIso(): string {
  return new Date().toISOString()
}

function v14Error(status: number, message: string, code?: string): Error & { status: number; code?: string } {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) })
}

function validateFolderName(raw: string): string {
  const name = raw.trim()
  if (name.length === 0) throw v14Error(400, '文件夹名称不能为空')
  if ([...name].length > MAX_FOLDER_NAME_LEN) throw v14Error(400, `文件夹名称不能超过 ${MAX_FOLDER_NAME_LEN} 个字符`)
  if (/[\\/]/u.test(name)) throw v14Error(400, '文件夹名称不能包含 / 或 \\ 字符')
  if (name === '未分类' || name === '全部资料' || name === '已归档') throw v14Error(400, `「${name}」为系统保留名称`)
  return name
}

function validateTagName(raw: string): string {
  const name = raw.trim()
  if (name.length === 0) throw v14Error(400, '标签名称不能为空')
  if ([...name].length > MAX_TAG_NAME_LEN) throw v14Error(400, `标签名称不能超过 ${MAX_TAG_NAME_LEN} 字`)
  return name
}

/** 根据同目录现有名称自动生成「xxx（1）」「xxx（2）」防重名名称。 */
export function nextDeduplicatedName(name: string, existingNames: ReadonlySet<string>): string {
  if (!existingNames.has(name.toLowerCase())) return name
  const dot = name.lastIndexOf('.')
  const hasExt = dot > 0 && dot < name.length - 1
  const stem = hasExt ? name.slice(0, dot) : name
  const ext = hasExt ? name.slice(dot) : ''
  for (let i = 1; i <= 999; i += 1) {
    const candidate = `${stem}（${i}）${ext}`
    if (!existingNames.has(candidate.toLowerCase())) return candidate
  }
  return `${stem}（${Date.now()}）${ext}`
}

export class KnowledgeV14Store {
  constructor(private readonly db: DatabaseSync) {
    this.initSchema()
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS knowledge_folders (
        id TEXT PRIMARY KEY,
        parent_id TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL,
        depth INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(parent_id, name)
      );
      CREATE INDEX IF NOT EXISTS idx_knowledge_folders_parent ON knowledge_folders(parent_id, sort_order, created_at);

      CREATE TABLE IF NOT EXISTS knowledge_custom_tags (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS knowledge_entry_meta (
        entry_id TEXT PRIMARY KEY,
        folder_id TEXT NOT NULL DEFAULT '',
        original_folder_id TEXT NOT NULL DEFAULT '',
        parse_status TEXT NOT NULL DEFAULT 'ready',
        parse_stage TEXT NOT NULL DEFAULT '',
        parse_progress INTEGER NOT NULL DEFAULT 100,
        parse_error TEXT NOT NULL DEFAULT '',
        page_count INTEGER,
        char_count INTEGER,
        ocr_quality TEXT NOT NULL DEFAULT '',
        is_ocr INTEGER NOT NULL DEFAULT 0,
        source_kind TEXT NOT NULL DEFAULT 'upload',
        original_filename TEXT NOT NULL DEFAULT '',
        content_sha256 TEXT NOT NULL DEFAULT '',
        chat_message_id TEXT NOT NULL DEFAULT '',
        linked_artifact_ids_json TEXT NOT NULL DEFAULT '[]',
        last_accessed_at TEXT NOT NULL DEFAULT '',
        updated_by TEXT NOT NULL DEFAULT '当前账号',
        source_url TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_entry_meta_folder ON knowledge_entry_meta(folder_id);
      CREATE INDEX IF NOT EXISTS idx_entry_meta_sha ON knowledge_entry_meta(content_sha256);
      CREATE INDEX IF NOT EXISTS idx_entry_meta_chat ON knowledge_entry_meta(chat_message_id);

      CREATE TABLE IF NOT EXISTS knowledge_audit_logs (
        id TEXT PRIMARY KEY,
        entry_id TEXT NOT NULL,
        actor TEXT NOT NULL DEFAULT '当前账号',
        action TEXT NOT NULL,
        before_json TEXT,
        after_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_logs_entry ON knowledge_audit_logs(entry_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS knowledge_citation_records (
        id TEXT PRIMARY KEY,
        entry_id TEXT NOT NULL,
        session_id TEXT NOT NULL DEFAULT '',
        message_id TEXT NOT NULL DEFAULT '',
        actor TEXT NOT NULL DEFAULT '当前账号',
        page_number INTEGER,
        paragraph_index INTEGER,
        char_start INTEGER,
        char_end INTEGER,
        quote_snapshot TEXT NOT NULL DEFAULT '',
        entry_version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_citation_entry ON knowledge_citation_records(entry_id, created_at DESC);
    `)
    // 兼容存量库：无痛补充 updated_by 与 source_url 两列
    try { this.db.exec("ALTER TABLE knowledge_entry_meta ADD COLUMN updated_by TEXT NOT NULL DEFAULT '当前账号'") } catch {}
    try { this.db.exec("ALTER TABLE knowledge_entry_meta ADD COLUMN source_url TEXT NOT NULL DEFAULT ''") } catch {}
  }

  // ==================== 1. 独立 3 级文件夹树 ====================

  listFolders(): V14Folder[] {
    const rows = this.db.prepare('SELECT * FROM knowledge_folders ORDER BY depth ASC, sort_order ASC, created_at ASC').all() as SqlRow[]
    const byId = new Map<string, { id: string; parentId: string; name: string; depth: number; createdAt: string; updatedAt: string }>()
    const childrenMap = new Map<string, string[]>()
    for (const r of rows) {
      const id = String(r.id)
      const parentId = String(r.parent_id ?? '')
      byId.set(id, {
        id,
        parentId,
        name: String(r.name),
        depth: Number(r.depth ?? 1),
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
      })
      const list = childrenMap.get(parentId) ?? []
      list.push(id)
      childrenMap.set(parentId, list)
    }

    // 统计每个文件夹直接包含的活跃文档数（归档不计入默认文件夹计数）
    const directCounts = new Map<string, number>()
    const countRows = this.db.prepare(`
      SELECT m.folder_id AS fid, COUNT(*) AS cnt
      FROM knowledge_entry_meta m
      JOIN knowledge_entries e ON e.id = m.entry_id
      WHERE e.status = 'active' AND m.folder_id != ''
      GROUP BY m.folder_id
    `).all() as SqlRow[]
    for (const row of countRows) {
      directCounts.set(String(row.fid), Number(row.cnt ?? 0))
    }

    const totalCountOf = (id: string): number => {
      let sum = directCounts.get(id) ?? 0
      for (const childId of childrenMap.get(id) ?? []) sum += totalCountOf(childId)
      return sum
    }

    const pathOf = (id: string): string => {
      const parts: string[] = []
      let cur = byId.get(id)
      const guard = new Set<string>()
      while (cur && !guard.has(cur.id)) {
        guard.add(cur.id)
        parts.unshift(cur.name)
        cur = cur.parentId ? byId.get(cur.parentId) : undefined
      }
      return parts.join('/')
    }

    return [...byId.values()].map(f => ({
      ...f,
      path: pathOf(f.id),
      docCount: totalCountOf(f.id),
    }))
  }

  getFolder(id: string): V14Folder | undefined {
    return this.listFolders().find(f => f.id === id)
  }

  getFolderDescendantIds(folderId: string): string[] {
    const rows = this.db.prepare('SELECT id, parent_id FROM knowledge_folders').all() as SqlRow[]
    const children = new Map<string, string[]>()
    for (const r of rows) {
      const p = String(r.parent_id ?? '')
      const list = children.get(p) ?? []
      list.push(String(r.id))
      children.set(p, list)
    }
    const out: string[] = [folderId]
    const queue = [folderId]
    while (queue.length > 0) {
      const cur = queue.shift()!
      for (const c of children.get(cur) ?? []) {
        out.push(c)
        queue.push(c)
      }
    }
    return out
  }

  createFolder(input: { name: string; parentId?: string }): V14Folder {
    const name = validateFolderName(input.name)
    const parentId = (input.parentId ?? '').trim()
    let depth = 1
    if (parentId.length > 0) {
      const parent = this.db.prepare('SELECT id, depth FROM knowledge_folders WHERE id=?').get(parentId) as SqlRow | undefined
      if (!parent) throw v14Error(404, '父文件夹不存在')
      depth = Number(parent.depth) + 1
      if (depth > MAX_FOLDER_DEPTH) {
        throw v14Error(400, `文件夹最多支持 ${MAX_FOLDER_DEPTH} 级，三级文件夹下不可再新建子文件夹`)
      }
    }
    const dup = this.db.prepare('SELECT id FROM knowledge_folders WHERE parent_id=? AND lower(name)=lower(?)').get(parentId, name)
    if (dup) throw v14Error(409, '该文件夹下已有同名文件夹')

    const id = randomUUID()
    const now = nowIso()
    this.db.prepare(
      'INSERT INTO knowledge_folders(id, parent_id, name, depth, sort_order, created_at, updated_at) VALUES(?,?,?,?,0,?,?)',
    ).run(id, parentId, name, depth, now, now)
    return this.getFolder(id)!
  }

  updateFolder(id: string, patch: { name?: string; parentId?: string }): V14Folder {
    const existing = this.db.prepare('SELECT * FROM knowledge_folders WHERE id=?').get(id) as SqlRow | undefined
    if (!existing) throw v14Error(404, '文件夹不存在')
    const nextName = patch.name !== undefined ? validateFolderName(patch.name) : String(existing.name)
    const nextParentId = patch.parentId !== undefined ? patch.parentId.trim() : String(existing.parent_id ?? '')

    // 校验不可移动到自身或其子文件夹
    const descendants = new Set(this.getFolderDescendantIds(id))
    if (nextParentId.length > 0 && descendants.has(nextParentId)) {
      throw v14Error(400, '不可将文件夹移动到自身或其子文件夹内')
    }

    let nextDepth = 1
    if (nextParentId.length > 0) {
      const parent = this.db.prepare('SELECT id, depth FROM knowledge_folders WHERE id=?').get(nextParentId) as SqlRow | undefined
      if (!parent) throw v14Error(404, '目标父文件夹不存在')
      nextDepth = Number(parent.depth) + 1
    }

    // 计算当前子树的最大相对深度，确保移动后最深节点不超过 3 级
    const allRows = this.db.prepare('SELECT id, depth FROM knowledge_folders').all() as SqlRow[]
    const curDepth = Number(existing.depth)
    let maxSubOffset = 0
    for (const r of allRows) {
      if (descendants.has(String(r.id))) {
        maxSubOffset = Math.max(maxSubOffset, Number(r.depth) - curDepth)
      }
    }
    if (nextDepth + maxSubOffset > MAX_FOLDER_DEPTH) {
      throw v14Error(400, `移动后层级超过最大限制（最多 ${MAX_FOLDER_DEPTH} 级）`)
    }

    const dup = this.db.prepare('SELECT id FROM knowledge_folders WHERE parent_id=? AND lower(name)=lower(?) AND id!=?').get(nextParentId, nextName, id)
    if (dup) throw v14Error(409, '该文件夹下已有同名文件夹')

    const now = nowIso()
    const depthDelta = nextDepth - curDepth
    this.db.exec('BEGIN')
    try {
      this.db.prepare('UPDATE knowledge_folders SET name=?, parent_id=?, depth=?, updated_at=? WHERE id=?')
        .run(nextName, nextParentId, nextDepth, now, id)
      if (depthDelta !== 0) {
        for (const subId of descendants) {
          if (subId === id) continue
          this.db.prepare('UPDATE knowledge_folders SET depth = depth + ?, updated_at=? WHERE id=?')
            .run(depthDelta, now, subId)
        }
      }
      // 同步更新归属于该目录树下所有资料的 document_group 显示路径
      const updatedMap = new Map(this.listFolders().map(f => [f.id, f.path]))
      for (const fid of descendants) {
        const newPath = updatedMap.get(fid) ?? ''
        this.db.prepare(`
          UPDATE knowledge_entries SET document_group=?
          WHERE id IN (SELECT entry_id FROM knowledge_entry_meta WHERE folder_id=?)
        `).run(newPath, fid)
      }
      this.db.exec('COMMIT')
    } catch (err) {
      try { this.db.exec('ROLLBACK') } catch {}
      throw err
    }
    return this.getFolder(id)!
  }

  /**
   * v1.4 规定：删除文件夹只删除目录本身（含子文件夹），文件夹内所有资料不删除，全部移至「未分类」。
   */
  deleteFolder(id: string): { deletedFolderIds: string[]; movedDocsToUncategorized: number } {
    const existing = this.db.prepare('SELECT id FROM knowledge_folders WHERE id=?').get(id)
    if (!existing) throw v14Error(404, '文件夹不存在')
    const toDelete = this.getFolderDescendantIds(id)
    const placeholders = toDelete.map(() => '?').join(',')
    const now = nowIso()
    let movedCount = 0
    this.db.exec('BEGIN')
    try {
      const affected = this.db.prepare(
        `SELECT entry_id FROM knowledge_entry_meta WHERE folder_id IN (${placeholders})`,
      ).all(...toDelete) as SqlRow[]
      movedCount = affected.length
      if (movedCount > 0) {
        this.db.prepare(
          `UPDATE knowledge_entry_meta SET folder_id='', updated_at=? WHERE folder_id IN (${placeholders})`,
        ).run(now, ...toDelete)
        this.db.prepare(
          `UPDATE knowledge_entries SET document_group='' WHERE id IN (${affected.map(() => '?').join(',')})`,
        ).run(...affected.map(r => String(r.entry_id)))
      }
      this.db.prepare(`DELETE FROM knowledge_folders WHERE id IN (${placeholders})`).run(...toDelete)
      this.db.exec('COMMIT')
    } catch (err) {
      try { this.db.exec('ROLLBACK') } catch {}
      throw err
    }
    return { deletedFolderIds: toDelete, movedDocsToUncategorized: movedCount }
  }

  /** 将资料批量移动到指定文件夹（folderId 为空表示移入「未分类」）。 */
  moveEntriesToFolder(entryIds: readonly string[], folderId: string, actor = '当前账号'): { moved: number; folderPath: string } {
    const cleanFolderId = folderId.trim()
    let folderPath = ''
    if (cleanFolderId.length > 0) {
      const folder = this.getFolder(cleanFolderId)
      if (!folder) throw v14Error(404, '目标文件夹不存在')
      folderPath = folder.path
    }
    const now = nowIso()
    let moved = 0
    this.db.exec('BEGIN')
    try {
      for (const eid of [...new Set(entryIds)]) {
        const entry = this.db.prepare('SELECT id, title, document_group FROM knowledge_entries WHERE id=?').get(eid) as SqlRow | undefined
        if (!entry) continue
        const prevMeta = this.getEntryMeta(eid)
        this.upsertEntryMeta(eid, { folderId: cleanFolderId })
        this.db.prepare('UPDATE knowledge_entries SET document_group=?, updated_at=? WHERE id=?').run(folderPath, now, eid)
        this.appendAuditLog({
          entryId: eid,
          actor,
          action: 'move',
          before: { folderId: prevMeta?.folderId ?? '', group: String(entry.document_group ?? '') },
          after: { folderId: cleanFolderId, group: folderPath || '未分类' },
        })
        moved += 1
      }
      this.db.exec('COMMIT')
    } catch (err) {
      try { this.db.exec('ROLLBACK') } catch {}
      throw err
    }
    return { moved, folderPath }
  }

  // ==================== 2. 自定义标签管理 ====================

  listTags(): V14Tag[] {
    const rows = this.db.prepare('SELECT * FROM knowledge_custom_tags ORDER BY created_at ASC').all() as SqlRow[]
    const entries = this.db.prepare("SELECT tags_json FROM knowledge_entries WHERE status='active'").all() as SqlRow[]
    const counts = new Map<string, number>()
    for (const row of entries) {
      try {
        const arr = JSON.parse(String(row.tags_json ?? '[]')) as unknown
        if (Array.isArray(arr)) {
          for (const t of arr) {
            const k = String(t)
            counts.set(k, (counts.get(k) ?? 0) + 1)
          }
        }
      } catch {}
    }
    return rows.map(r => ({
      id: String(r.id),
      name: String(r.name),
      docCount: counts.get(String(r.name)) ?? 0,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }))
  }

  createTag(nameRaw: string): V14Tag {
    const name = validateTagName(nameRaw)
    const existing = this.db.prepare('SELECT id FROM knowledge_custom_tags WHERE lower(name)=lower(?)').get(name) as SqlRow | undefined
    if (existing) throw v14Error(409, `标签「${name}」已存在`)
    const id = randomUUID()
    const now = nowIso()
    this.db.prepare('INSERT INTO knowledge_custom_tags(id, name, created_at, updated_at) VALUES(?,?,?,?)').run(id, name, now, now)
    return { id, name, docCount: 0, createdAt: now, updatedAt: now }
  }

  renameTag(id: string, nextNameRaw: string): V14Tag {
    const existing = this.db.prepare('SELECT * FROM knowledge_custom_tags WHERE id=?').get(id) as SqlRow | undefined
    if (!existing) throw v14Error(404, '标签不存在')
    const oldName = String(existing.name)
    const nextName = validateTagName(nextNameRaw)
    const dup = this.db.prepare('SELECT id FROM knowledge_custom_tags WHERE lower(name)=lower(?) AND id!=?').get(nextName, id)
    if (dup) throw v14Error(409, `标签「${nextName}」已存在`)
    const now = nowIso()
    this.db.exec('BEGIN')
    try {
      this.db.prepare('UPDATE knowledge_custom_tags SET name=?, updated_at=? WHERE id=?').run(nextName, now, id)
      const entries = this.db.prepare('SELECT id, tags_json FROM knowledge_entries').all() as SqlRow[]
      const updateEntry = this.db.prepare('UPDATE knowledge_entries SET tags_json=? WHERE id=?')
      for (const row of entries) {
        try {
          const arr = JSON.parse(String(row.tags_json ?? '[]')) as unknown
          if (!Array.isArray(arr) || !arr.includes(oldName)) continue
          const nextTags = [...new Set(arr.map(t => (t === oldName ? nextName : String(t))))]
          updateEntry.run(JSON.stringify(nextTags), String(row.id))
        } catch {}
      }
      this.db.exec('COMMIT')
    } catch (err) {
      try { this.db.exec('ROLLBACK') } catch {}
      throw err
    }
    return this.listTags().find(t => t.id === id)!
  }

  /** 删除标签只解除资料与该标签的关联，不删除资料。 */
  deleteTag(id: string): { deleted: boolean; detachedDocs: number } {
    const existing = this.db.prepare('SELECT * FROM knowledge_custom_tags WHERE id=?').get(id) as SqlRow | undefined
    if (!existing) throw v14Error(404, '标签不存在')
    const oldName = String(existing.name)
    let detachedDocs = 0
    this.db.exec('BEGIN')
    try {
      this.db.prepare('DELETE FROM knowledge_custom_tags WHERE id=?').run(id)
      const entries = this.db.prepare('SELECT id, tags_json FROM knowledge_entries').all() as SqlRow[]
      const updateEntry = this.db.prepare('UPDATE knowledge_entries SET tags_json=? WHERE id=?')
      for (const row of entries) {
        try {
          const arr = JSON.parse(String(row.tags_json ?? '[]')) as unknown
          if (!Array.isArray(arr) || !arr.includes(oldName)) continue
          const nextTags = arr.filter(t => t !== oldName)
          updateEntry.run(JSON.stringify(nextTags), String(row.id))
          detachedDocs += 1
        } catch {}
      }
      this.db.exec('COMMIT')
    } catch (err) {
      try { this.db.exec('ROLLBACK') } catch {}
      throw err
    }
    return { deleted: true, detachedDocs }
  }

  /** 批量更新多条资料的自定义标签（add / remove / set），严格校验单资料 <= 10 个标签。 */
  batchUpdateEntryTags(input: { entryIds: readonly string[]; mode: 'add' | 'remove' | 'set'; tags: readonly string[]; actor?: string }): { updated: number } {
    const cleanTags = [...new Set(input.tags.map(validateTagName))]
    const now = nowIso()
    // 确保涉及的标签都登记在标签表里
    if (input.mode !== 'remove') {
      for (const t of cleanTags) {
        this.db.prepare('INSERT OR IGNORE INTO knowledge_custom_tags(id, name, created_at, updated_at) VALUES(?,?,?,?)').run(randomUUID(), t, now, now)
      }
    }
    let updated = 0
    this.db.exec('BEGIN')
    try {
      for (const eid of [...new Set(input.entryIds)]) {
        const row = this.db.prepare('SELECT id, tags_json FROM knowledge_entries WHERE id=?').get(eid) as SqlRow | undefined
        if (!row) continue
        let current: string[] = []
        try {
          const parsed = JSON.parse(String(row.tags_json ?? '[]')) as unknown
          if (Array.isArray(parsed)) current = parsed.map(String)
        } catch {}
        let next: string[]
        if (input.mode === 'set') {
          next = cleanTags
        } else if (input.mode === 'add') {
          next = [...new Set([...current, ...cleanTags])]
        } else {
          const removeSet = new Set(cleanTags)
          next = current.filter(t => !removeSet.has(t))
        }
        if (next.length > MAX_TAGS_PER_DOC) {
          throw v14Error(400, `单份资料最多支持 ${MAX_TAGS_PER_DOC} 个自定义标签`)
        }
        this.db.prepare('UPDATE knowledge_entries SET tags_json=?, updated_at=? WHERE id=?').run(JSON.stringify(next), now, eid)
        this.appendAuditLog({
          entryId: eid,
          actor: input.actor ?? '当前账号',
          action: 'tags_update',
          before: { tags: current },
          after: { tags: next },
        })
        updated += 1
      }
      this.db.exec('COMMIT')
    } catch (err) {
      try { this.db.exec('ROLLBACK') } catch {}
      throw err
    }
    return { updated }
  }

  // ==================== 3. 资料扩展元数据与四档解析状态机 ====================

  getEntryMeta(entryId: string): V14EntryMeta | undefined {
    const row = this.db.prepare('SELECT * FROM knowledge_entry_meta WHERE entry_id=?').get(entryId) as SqlRow | undefined
    return row ? this.rowToMeta(row) : undefined
  }

  listEntryMetaMap(entryIds?: readonly string[]): Map<string, V14EntryMeta> {
    const rows = entryIds && entryIds.length > 0
      ? (this.db.prepare(`SELECT * FROM knowledge_entry_meta WHERE entry_id IN (${entryIds.map(() => '?').join(',')})`).all(...entryIds) as SqlRow[])
      : (this.db.prepare('SELECT * FROM knowledge_entry_meta').all() as SqlRow[])
    const map = new Map<string, V14EntryMeta>()
    for (const r of rows) map.set(String(r.entry_id), this.rowToMeta(r))
    return map
  }

  private rowToMeta(row: SqlRow): V14EntryMeta {
    let linked: string[] = []
    try {
      const parsed = JSON.parse(String(row.linked_artifact_ids_json ?? '[]')) as unknown
      if (Array.isArray(parsed)) linked = parsed.map(String)
    } catch {}
    const lastAccessedAt = String(row.last_accessed_at ?? '')
    const refTime = Date.parse(lastAccessedAt || String(row.updated_at ?? ''))
    const suggestArchive = Number.isFinite(refTime) && (Date.now() - refTime) > STALE_ARCHIVE_DAYS * 86_400_000
    return {
      entryId: String(row.entry_id),
      folderId: String(row.folder_id ?? ''),
      originalFolderId: String(row.original_folder_id ?? ''),
      parseStatus: (String(row.parse_status ?? 'ready') as V14ParseStatus),
      parseStage: String(row.parse_stage ?? ''),
      parseProgress: Number(row.parse_progress ?? 100),
      parseError: String(row.parse_error ?? ''),
      pageCount: row.page_count == null ? null : Number(row.page_count),
      charCount: row.char_count == null ? null : Number(row.char_count),
      ocrQuality: String(row.ocr_quality ?? '') as V14OcrQuality,
      isOcr: Number(row.is_ocr ?? 0) === 1,
      sourceKind: (String(row.source_kind ?? 'upload') as V14SourceKind),
      originalFilename: String(row.original_filename ?? ''),
      contentSha256: String(row.content_sha256 ?? ''),
      chatMessageId: String(row.chat_message_id ?? ''),
      linkedArtifactIds: linked,
      lastAccessedAt,
      suggestArchive,
      updatedBy: String(row.updated_by ?? '') || '当前账号',
      sourceUrl: String(row.source_url ?? ''),
      updatedAt: String(row.updated_at ?? ''),
    }
  }

  upsertEntryMeta(entryId: string, patch: Partial<{
    folderId: string
    originalFolderId: string
    parseStatus: V14ParseStatus
    parseStage: string
    parseProgress: number
    parseError: string
    pageCount: number | null
    charCount: number | null
    ocrQuality: V14OcrQuality
    isOcr: boolean
    sourceKind: V14SourceKind
    originalFilename: string
    contentSha256: string
    chatMessageId: string
    linkedArtifactIds: string[]
    lastAccessedAt: string
    updatedBy: string
    sourceUrl: string
  }>): V14EntryMeta {
    const cur = this.getEntryMeta(entryId)
    const now = nowIso()
    const next = {
      folderId: patch.folderId ?? cur?.folderId ?? '',
      originalFolderId: patch.originalFolderId ?? cur?.originalFolderId ?? '',
      parseStatus: patch.parseStatus ?? cur?.parseStatus ?? 'ready',
      parseStage: patch.parseStage ?? cur?.parseStage ?? '',
      parseProgress: patch.parseProgress ?? cur?.parseProgress ?? 100,
      parseError: patch.parseError ?? cur?.parseError ?? '',
      pageCount: patch.pageCount !== undefined ? patch.pageCount : (cur?.pageCount ?? null),
      charCount: patch.charCount !== undefined ? patch.charCount : (cur?.charCount ?? null),
      ocrQuality: patch.ocrQuality ?? cur?.ocrQuality ?? '',
      isOcr: patch.isOcr !== undefined ? (patch.isOcr ? 1 : 0) : (cur?.isOcr ? 1 : 0),
      sourceKind: patch.sourceKind ?? cur?.sourceKind ?? 'upload',
      originalFilename: patch.originalFilename ?? cur?.originalFilename ?? '',
      contentSha256: patch.contentSha256 ?? cur?.contentSha256 ?? '',
      chatMessageId: patch.chatMessageId ?? cur?.chatMessageId ?? '',
      linkedArtifactIdsJson: JSON.stringify(patch.linkedArtifactIds ?? cur?.linkedArtifactIds ?? []),
      lastAccessedAt: patch.lastAccessedAt ?? cur?.lastAccessedAt ?? now,
      updatedBy: patch.updatedBy ?? cur?.updatedBy ?? '当前账号',
      sourceUrl: patch.sourceUrl ?? cur?.sourceUrl ?? '',
    }
    this.db.prepare(`
      INSERT INTO knowledge_entry_meta (
        entry_id, folder_id, original_folder_id, parse_status, parse_stage, parse_progress, parse_error,
        page_count, char_count, ocr_quality, is_ocr, source_kind, original_filename, content_sha256,
        chat_message_id, linked_artifact_ids_json, last_accessed_at, updated_by, source_url, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(entry_id) DO UPDATE SET
        folder_id=excluded.folder_id, original_folder_id=excluded.original_folder_id,
        parse_status=excluded.parse_status, parse_stage=excluded.parse_stage,
        parse_progress=excluded.parse_progress, parse_error=excluded.parse_error,
        page_count=excluded.page_count, char_count=excluded.char_count,
        ocr_quality=excluded.ocr_quality, is_ocr=excluded.is_ocr,
        source_kind=excluded.source_kind, original_filename=excluded.original_filename,
        content_sha256=excluded.content_sha256, chat_message_id=excluded.chat_message_id,
        linked_artifact_ids_json=excluded.linked_artifact_ids_json,
        last_accessed_at=excluded.last_accessed_at,
        updated_by=excluded.updated_by, source_url=excluded.source_url, updated_at=excluded.updated_at
    `).run(
      entryId, next.folderId, next.originalFolderId, next.parseStatus, next.parseStage, next.parseProgress, next.parseError,
      next.pageCount, next.charCount, next.ocrQuality, next.isOcr, next.sourceKind, next.originalFilename, next.contentSha256,
      next.chatMessageId, next.linkedArtifactIdsJson, next.lastAccessedAt, next.updatedBy, next.sourceUrl, now,
    )
    return this.getEntryMeta(entryId)!
  }

  touchAccess(entryId: string): void {
    try {
      const now = nowIso()
      const res = this.db.prepare('UPDATE knowledge_entry_meta SET last_accessed_at=? WHERE entry_id=?').run(now, entryId)
      if (Number(res.changes ?? 0) === 0) {
        this.upsertEntryMeta(entryId, { lastAccessedAt: now })
      }
    } catch {}
  }

  // ==================== 4. 归档闭环 ====================

  archiveEntries(entryIds: readonly string[], actor = '当前账号'): { archived: number } {
    const now = nowIso()
    let archived = 0
    this.db.exec('BEGIN')
    try {
      for (const eid of [...new Set(entryIds)]) {
        const row = this.db.prepare("SELECT id, status, document_group FROM knowledge_entries WHERE id=? AND status='active'").get(eid) as SqlRow | undefined
        if (!row) continue
        const meta = this.getEntryMeta(eid)
        this.upsertEntryMeta(eid, { originalFolderId: meta?.folderId ?? '' })
        this.db.prepare("UPDATE knowledge_entries SET status='archived', updated_at=? WHERE id=?").run(now, eid)
        // 从 FTS 索引移除，确保默认搜索与对话召回彻底排除已归档资料
        try { this.db.prepare('DELETE FROM knowledge_fts WHERE knowledge_id=?').run(eid) } catch {}
        this.appendAuditLog({
          entryId: eid,
          actor,
          action: 'archive',
          before: { status: 'active', folderId: meta?.folderId ?? '' },
          after: { status: 'archived' },
        })
        archived += 1
      }
      this.db.exec('COMMIT')
    } catch (err) {
      try { this.db.exec('ROLLBACK') } catch {}
      throw err
    }
    return { archived }
  }

  /** 取消归档：恢复到原文件夹；若原文件夹已删除，则回到「未分类」。 */
  unarchiveEntries(entryIds: readonly string[], actor = '当前账号'): { unarchived: number; restoredIds: string[] } {
    const now = nowIso()
    const restoredIds: string[] = []
    this.db.exec('BEGIN')
    try {
      for (const eid of [...new Set(entryIds)]) {
        const row = this.db.prepare("SELECT id, status FROM knowledge_entries WHERE id=? AND status='archived'").get(eid) as SqlRow | undefined
        if (!row) continue
        const meta = this.getEntryMeta(eid)
        const targetFolderId = meta?.originalFolderId || meta?.folderId || ''
        const folder = targetFolderId ? this.getFolder(targetFolderId) : undefined
        const resolvedFolderId = folder ? folder.id : ''
        const resolvedGroup = folder ? folder.path : ''
        this.upsertEntryMeta(eid, { folderId: resolvedFolderId })
        this.db.prepare("UPDATE knowledge_entries SET status='active', document_group=?, updated_at=? WHERE id=?")
          .run(resolvedGroup, now, eid)
        this.appendAuditLog({
          entryId: eid,
          actor,
          action: 'unarchive',
          before: { status: 'archived' },
          after: { status: 'active', folderId: resolvedFolderId, group: resolvedGroup || '未分类' },
        })
        restoredIds.push(eid)
      }
      this.db.exec('COMMIT')
    } catch (err) {
      try { this.db.exec('ROLLBACK') } catch {}
      throw err
    }
    return { unarchived: restoredIds.length, restoredIds }
  }

  // ==================== 5. 上传前置校验、容量配额与同名冲突 ====================

  getQuotaStats(artifactsTotalBytes = 0): {
    totalBytes: number
    quotaBytes: number
    remainingBytes: number
    usageRatio: number
    level: 'normal' | 'warn80' | 'warn95' | 'full'
    activeDocs: number
    archivedDocs: number
  } {
    const activeRow = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(CAST(body AS BLOB))),0) AS b FROM knowledge_entries WHERE status='active'").get() as SqlRow
    const archRow = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(CAST(body AS BLOB))),0) AS b FROM knowledge_entries WHERE status='archived'").get() as SqlRow
    const activeDocs = Number(activeRow?.n ?? 0)
    const archivedDocs = Number(archRow?.n ?? 0)
    const dbBytes = Number(activeRow?.b ?? 0) + Number(archRow?.b ?? 0)
    const totalBytes = Math.max(artifactsTotalBytes, dbBytes)
    const usageRatio = Math.min(1, totalBytes / QUOTA_BYTES_V14)
    const level = totalBytes >= QUOTA_BYTES_V14
      ? 'full'
      : usageRatio >= 0.95
        ? 'warn95'
        : usageRatio >= 0.8
          ? 'warn80'
          : 'normal'
    return {
      totalBytes,
      quotaBytes: QUOTA_BYTES_V14,
      remainingBytes: Math.max(0, QUOTA_BYTES_V14 - totalBytes),
      usageRatio: Math.round(usageRatio * 10000) / 10000,
      level,
      activeDocs,
      archivedDocs,
    }
  }

  preflightUpload(input: {
    fileName: string
    sizeBytes: number
    folderId?: string
    sha256?: string
    encrypted?: boolean
    pageCount?: number
    artifactsTotalBytes?: number
  }): UploadPreflightResult {
    const ext = extOfFileName(input.fileName)
    const quota = this.getQuotaStats(input.artifactsTotalBytes ?? 0)
    if (input.encrypted === true) {
      return { allowed: false, code: 'encrypted_file', message: '文件已加密，请去除密码后重新上传', quota: { usedBytes: quota.totalBytes, quotaBytes: quota.quotaBytes, remainingBytes: quota.remainingBytes } }
    }
    if (ARCHIVE_EXTS.has(ext)) {
      return { allowed: false, code: 'archive_not_supported', message: '请解压后上传其中的文件', quota: { usedBytes: quota.totalBytes, quotaBytes: quota.quotaBytes, remainingBytes: quota.remainingBytes } }
    }
    if (!ALL_ALLOWED_V14_EXTS.has(ext)) {
      return { allowed: false, code: 'unsupported_format', message: ext ? `暂不支持 .${ext} 格式` : '暂不支持无扩展名文件', quota: { usedBytes: quota.totalBytes, quotaBytes: quota.quotaBytes, remainingBytes: quota.remainingBytes } }
    }
    const maxBytes = IMAGE_EXTS.has(ext) ? MAX_IMAGE_BYTES : isAudioVideoExt(ext) ? MAX_AV_BYTES : MAX_DOC_BYTES
    if (input.sizeBytes > maxBytes) {
      const mb = Math.round(maxBytes / (1024 * 1024))
      return { allowed: false, code: 'file_too_large', message: `单文件超过上限（最大 ${mb} MB）`, quota: { usedBytes: quota.totalBytes, quotaBytes: quota.quotaBytes, remainingBytes: quota.remainingBytes } }
    }
    if (typeof input.pageCount === 'number' && input.pageCount > MAX_PAGE_COUNT) {
      return { allowed: false, code: 'page_limit_exceeded', message: `单份文档超过页数上限（最多 ${MAX_PAGE_COUNT} 页）`, quota: { usedBytes: quota.totalBytes, quotaBytes: quota.quotaBytes, remainingBytes: quota.remainingBytes } }
    }
    if (quota.totalBytes + input.sizeBytes > QUOTA_BYTES_V14) {
      return { allowed: false, code: 'quota_exceeded', message: '账号存储空间已满（上限 20 GB），请清理空间后再上传', quota: { usedBytes: quota.totalBytes, quotaBytes: quota.quotaBytes, remainingBytes: quota.remainingBytes } }
    }

    // 1) SHA-256 内容完全一致去重
    if (input.sha256 && input.sha256.trim().length > 0) {
      const same = this.db.prepare(`
        SELECT m.entry_id FROM knowledge_entry_meta m
        JOIN knowledge_entries e ON e.id = m.entry_id
        WHERE m.content_sha256 = ? AND e.status != 'deleted'
        LIMIT 1
      `).get(input.sha256.trim()) as SqlRow | undefined
      if (same) {
        return {
          allowed: false,
          code: 'duplicate_content',
          message: '内容相同，已存在',
          duplicateEntryId: String(same.entry_id),
          quota: { usedBytes: quota.totalBytes, quotaBytes: quota.quotaBytes, remainingBytes: quota.remainingBytes },
        }
      }
    }

    // 2) 同文件夹同名冲突检测
    const folderId = (input.folderId ?? '').trim()
    const folder = folderId ? this.getFolder(folderId) : undefined
    const targetGroup = folder ? folder.path : ''
    const existingRows = this.db.prepare(`
      SELECT e.id, e.title, e.updated_at, COALESCE(LENGTH(CAST(e.body AS BLOB)),0) AS size_bytes
      FROM knowledge_entries e
      LEFT JOIN knowledge_entry_meta m ON m.entry_id = e.id
      WHERE e.status = 'active'
        AND COALESCE(m.folder_id, '') = ?
        AND (e.document_group = ? OR (? = '' AND e.document_group IN ('', '上传文件', '未分组', '默认')))
    `).all(folderId, targetGroup, targetGroup) as SqlRow[]

    const nameSet = new Set(existingRows.map(r => String(r.title).toLowerCase()))
    const conflict = existingRows.find(r => String(r.title).toLowerCase() === input.fileName.trim().toLowerCase())
    if (conflict) {
      return {
        allowed: false,
        code: 'name_conflict',
        message: `已存在同名资料《${String(conflict.title)}》`,
        conflictEntry: {
          id: String(conflict.id),
          title: String(conflict.title),
          sizeBytes: Number(conflict.size_bytes ?? 0),
          updatedAt: String(conflict.updated_at ?? ''),
        },
        suggestedName: nextDeduplicatedName(input.fileName.trim(), nameSet),
        quota: { usedBytes: quota.totalBytes, quotaBytes: quota.quotaBytes, remainingBytes: quota.remainingBytes },
      }
    }

    return { allowed: true, quota: { usedBytes: quota.totalBytes, quotaBytes: quota.quotaBytes, remainingBytes: quota.remainingBytes } }
  }

  /** 为自动入库（生成产物/网页剪藏/对话沉淀）在同文件夹下自动去重命名。 */
  resolveAutoUniqueTitle(title: string, folderId = ''): string {
    const cleanFolderId = folderId.trim()
    const rows = this.db.prepare(`
      SELECT e.title FROM knowledge_entries e
      LEFT JOIN knowledge_entry_meta m ON m.entry_id = e.id
      WHERE e.status = 'active' AND COALESCE(m.folder_id, '') = ?
    `).all(cleanFolderId) as SqlRow[]
    const set = new Set(rows.map(r => String(r.title).toLowerCase()))
    return nextDeduplicatedName(title.trim() || '未命名资料', set)
  }

  /** 按 chatMessageId 查找是否已沉淀过该回答（幂等防重）。 */
  findByChatMessageId(chatMessageId: string): { entryId: string; title: string } | undefined {
    if (!chatMessageId.trim()) return undefined
    const row = this.db.prepare(`
      SELECT e.id, e.title FROM knowledge_entry_meta m
      JOIN knowledge_entries e ON e.id = m.entry_id
      WHERE m.chat_message_id = ? AND e.status != 'deleted'
      LIMIT 1
    `).get(chatMessageId.trim()) as SqlRow | undefined
    return row ? { entryId: String(row.id), title: String(row.title) } : undefined
  }

  // ==================== 6. 引用溯源与反查 ====================

  recordCitation(input: {
    entryId: string
    sessionId?: string
    messageId?: string
    actor?: string
    pageNumber?: number | null
    paragraphIndex?: number | null
    charStart?: number | null
    charEnd?: number | null
    quoteSnapshot: string
    entryVersion?: number
  }): V14CitationRecord {
    const id = randomUUID()
    const now = nowIso()
    const entry = this.db.prepare('SELECT version FROM knowledge_entries WHERE id=?').get(input.entryId) as SqlRow | undefined
    const version = input.entryVersion ?? Number(entry?.version ?? 1)
    this.db.prepare(`
      INSERT INTO knowledge_citation_records (
        id, entry_id, session_id, message_id, actor, page_number, paragraph_index,
        char_start, char_end, quote_snapshot, entry_version, created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      id, input.entryId, input.sessionId ?? '', input.messageId ?? '', input.actor ?? '当前账号',
      input.pageNumber ?? null, input.paragraphIndex ?? null, input.charStart ?? null, input.charEnd ?? null,
      input.quoteSnapshot.slice(0, 2000), version, now,
    )
    return {
      id,
      entryId: input.entryId,
      sessionId: input.sessionId ?? '',
      messageId: input.messageId ?? '',
      actor: input.actor ?? '当前账号',
      pageNumber: input.pageNumber ?? null,
      paragraphIndex: input.paragraphIndex ?? null,
      charStart: input.charStart ?? null,
      charEnd: input.charEnd ?? null,
      quoteSnapshot: input.quoteSnapshot.slice(0, 2000),
      entryVersion: version,
      status: 'valid',
      createdAt: now,
    }
  }

  listCitationsForEntry(entryId: string): { count: number; items: V14CitationRecord[] } {
    const entry = this.db.prepare('SELECT id, status, version FROM knowledge_entries WHERE id=?').get(entryId) as SqlRow | undefined
    const rows = this.db.prepare('SELECT * FROM knowledge_citation_records WHERE entry_id=? ORDER BY created_at DESC LIMIT 200').all(entryId) as SqlRow[]
    const items: V14CitationRecord[] = rows.map(r => {
      const citedVer = Number(r.entry_version ?? 1)
      let status: 'valid' | 'updated' | 'deleted' = 'valid'
      if (!entry || String(entry.status) === 'deleted') status = 'deleted'
      else if (Number(entry.version ?? 1) > citedVer) status = 'updated'
      return {
        id: String(r.id),
        entryId: String(r.entry_id),
        sessionId: String(r.session_id ?? ''),
        messageId: String(r.message_id ?? ''),
        actor: String(r.actor ?? '当前账号'),
        pageNumber: r.page_number == null ? null : Number(r.page_number),
        paragraphIndex: r.paragraph_index == null ? null : Number(r.paragraph_index),
        charStart: r.char_start == null ? null : Number(r.char_start),
        charEnd: r.char_end == null ? null : Number(r.char_end),
        quoteSnapshot: String(r.quote_snapshot ?? ''),
        entryVersion: citedVer,
        status,
        createdAt: String(r.created_at),
      }
    })
    return { count: items.length, items }
  }

  // ==================== 7. 审计操作记录（保留 180 天） ====================

  appendAuditLog(input: {
    entryId: string
    actor?: string
    action: string
    before?: Record<string, unknown> | null
    after?: Record<string, unknown> | null
  }): V14AuditLog {
    const id = randomUUID()
    const now = nowIso()
    this.db.prepare(
      'INSERT INTO knowledge_audit_logs(id, entry_id, actor, action, before_json, after_json, created_at) VALUES(?,?,?,?,?,?,?)',
    ).run(
      id,
      input.entryId,
      input.actor ?? '当前账号',
      input.action,
      input.before ? JSON.stringify(input.before) : null,
      input.after ? JSON.stringify(input.after) : null,
      now,
    )
    // 自动清理超过 180 天的审计日志
    const cutoff = new Date(Date.now() - AUDIT_RETENTION_DAYS * 86_400_000).toISOString()
    try { this.db.prepare('DELETE FROM knowledge_audit_logs WHERE created_at < ?').run(cutoff) } catch {}
    return {
      id,
      entryId: input.entryId,
      actor: input.actor ?? '当前账号',
      action: input.action,
      before: input.before ?? null,
      after: input.after ?? null,
      createdAt: now,
    }
  }

  listAuditLogs(entryId: string, limit = 100): V14AuditLog[] {
    const cutoff = new Date(Date.now() - AUDIT_RETENTION_DAYS * 86_400_000).toISOString()
    const rows = this.db.prepare(
      'SELECT * FROM knowledge_audit_logs WHERE entry_id=? AND created_at >= ? ORDER BY created_at DESC LIMIT ?',
    ).all(entryId, cutoff, Math.max(1, Math.min(500, limit))) as SqlRow[]
    return rows.map(r => ({
      id: String(r.id),
      entryId: String(r.entry_id),
      actor: String(r.actor ?? '当前账号'),
      action: String(r.action),
      before: r.before_json ? (JSON.parse(String(r.before_json)) as Record<string, unknown>) : null,
      after: r.after_json ? (JSON.parse(String(r.after_json)) as Record<string, unknown>) : null,
      createdAt: String(r.created_at),
    }))
  }

  // ==================== 8. 清单导出（CSV / XLSX） ====================

  buildCatalogCsv(rows: ReadonlyArray<{
    title: string
    sourceLabel: string
    format: string
    sizeLabel: string
    folder: string
    tags: string
    updatedAt: string
    updatedBy: string
  }>): Uint8Array {
    const escapeCsv = (val: string): string => `"${val.replaceAll('"', '""')}"`
    const header = ['名称', '来源', '格式', '大小', '文件夹', '自定义标签', '更新时间', '更新人'].map(escapeCsv).join(',')
    const lines = rows.map(r => [
      r.title, r.sourceLabel, r.format, r.sizeLabel, r.folder || '未分类', r.tags, r.updatedAt, r.updatedBy,
    ].map(escapeCsv).join(','))
    return Buffer.from('\uFEFF' + [header, ...lines].join('\r\n'), 'utf8')
  }

  buildCatalogXlsx(rows: ReadonlyArray<{
    title: string
    sourceLabel: string
    format: string
    sizeLabel: string
    folder: string
    tags: string
    updatedAt: string
    updatedBy: string
  }>): Uint8Array {
    const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    const allRows: string[][] = [
      ['名称', '来源', '格式', '大小', '文件夹', '自定义标签', '更新时间', '更新人'],
      ...rows.map(r => [r.title, r.sourceLabel, r.format, r.sizeLabel, r.folder || '未分类', r.tags, r.updatedAt, r.updatedBy]),
    ]
    const colLetters = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']
    const sheetRowsXml = allRows.map((cols, rIdx) => {
      const cells = cols.map((val, cIdx) => `<c r="${colLetters[cIdx]}${rIdx + 1}" t="inlineStr"><is><t>${esc(val)}</t></is></c>`).join('')
      return `<row r="${rIdx + 1}">${cells}</row>`
    }).join('')
    return zipSync({
      '[Content_Types].xml': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`),
      '_rels/.rels': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`),
      'xl/workbook.xml': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="资料清单" sheetId="1" r:id="rId1"/></sheets>
</workbook>`),
      'xl/_rels/workbook.xml.rels': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>`),
      'xl/worksheets/sheet1.xml': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRowsXml}</sheetData></worksheet>`),
    })
  }
}
