import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

/**
 * 文件修改树（严格只记录「人 human」与「Agent agent」的显式修改）：
 * 后台自动任务（OCR、Wiki 编译、每日整理、自动抽取、Ciri 镜像同步等）一律不写入此表，
 * 保证修改树极度干净、可读、可追溯、可分叉回滚。
 */

export type RevisionActor = 'human' | 'agent'
export type RevisionAction = 'create' | 'edit' | 'fork' | 'restore'

export interface FileRevisionNode {
  id: string
  entryId: string
  parentId: string | null
  version: number
  actor: RevisionActor
  action: RevisionAction
  summary: string
  contentSha: string
  bodySnapshot: string
  createdAt: string
}

export interface FileRevisionRecordInput {
  entryId: string
  parentId?: string | null
  version: number
  actor: RevisionActor
  action: RevisionAction
  summary: string
  body: string
}

function sha256Short(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)
}

export class FileRevisionTreeStore {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS file_revision_tree (
        id TEXT PRIMARY KEY,
        entry_id TEXT NOT NULL,
        parent_id TEXT,
        version INTEGER NOT NULL,
        actor TEXT NOT NULL CHECK(actor IN ('human','agent')),
        action TEXT NOT NULL CHECK(action IN ('create','edit','fork','restore')),
        summary TEXT NOT NULL DEFAULT '',
        content_sha TEXT NOT NULL,
        body_snapshot TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_revision_tree_entry
        ON file_revision_tree(entry_id, created_at ASC, version ASC);
    `)
  }

  /** 记录一次人或 Agent 的修改节点；若内容未变且非 restore，跳过重复节点。 */
  record(input: FileRevisionRecordInput): FileRevisionNode | undefined {
    const sha = sha256Short(input.body)
    const latest = this.latestNode(input.entryId)
    if (input.action !== 'restore' && latest !== undefined && latest.contentSha === sha) {
      return undefined
    }
    const parentId = input.parentId !== undefined ? input.parentId : (latest?.id ?? null)
    const node: FileRevisionNode = {
      id: `rev_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      entryId: input.entryId,
      parentId,
      version: input.version,
      actor: input.actor,
      action: input.action,
      summary: input.summary.trim().slice(0, 200) || (input.actor === 'human' ? '人工修改' : 'Agent 修改'),
      contentSha: sha,
      bodySnapshot: input.body,
      createdAt: new Date().toISOString(),
    }
    this.db.prepare(`
      INSERT INTO file_revision_tree(
        id, entry_id, parent_id, version, actor, action, summary, content_sha, body_snapshot, created_at
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      node.id,
      node.entryId,
      node.parentId,
      node.version,
      node.actor,
      node.action,
      node.summary,
      node.contentSha,
      node.bodySnapshot,
      node.createdAt,
    )
    return node
  }

  latestNode(entryId: string): FileRevisionNode | undefined {
    const row = this.db.prepare(`
      SELECT id, entry_id, parent_id, version, actor, action, summary, content_sha, body_snapshot, created_at
      FROM file_revision_tree
      WHERE entry_id = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    `).get(entryId) as Record<string, unknown> | undefined
    return row === undefined ? undefined : rowToNode(row)
  }

  getNode(nodeId: string): FileRevisionNode | undefined {
    const row = this.db.prepare(`
      SELECT id, entry_id, parent_id, version, actor, action, summary, content_sha, body_snapshot, created_at
      FROM file_revision_tree
      WHERE id = ?
    `).get(nodeId) as Record<string, unknown> | undefined
    return row === undefined ? undefined : rowToNode(row)
  }

  listByEntry(entryId: string, limit = 100): FileRevisionNode[] {
    const rows = this.db.prepare(`
      SELECT id, entry_id, parent_id, version, actor, action, summary, content_sha, body_snapshot, created_at
      FROM file_revision_tree
      WHERE entry_id = ?
      ORDER BY created_at ASC, rowid ASC
      LIMIT ?
    `).all(entryId, Math.max(1, Math.min(500, limit))) as Array<Record<string, unknown>>
    return rows.map(rowToNode)
  }

  deleteByEntry(entryId: string): void {
    this.db.prepare('DELETE FROM file_revision_tree WHERE entry_id = ?').run(entryId)
  }
}

function rowToNode(row: Record<string, unknown>): FileRevisionNode {
  return {
    id: String(row.id),
    entryId: String(row.entry_id),
    parentId: row.parent_id == null ? null : String(row.parent_id),
    version: Number(row.version ?? 1),
    actor: row.actor === 'agent' ? 'agent' : 'human',
    action: (row.action === 'create' || row.action === 'edit' || row.action === 'fork' || row.action === 'restore')
      ? row.action
      : 'edit',
    summary: String(row.summary ?? ''),
    contentSha: String(row.content_sha ?? ''),
    bodySnapshot: String(row.body_snapshot ?? ''),
    createdAt: String(row.created_at ?? ''),
  }
}
