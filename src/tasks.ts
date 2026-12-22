/**
 * Background task registry for slow, blocking work (web clips, folder imports).
 *
 * Tasks live in the Host process and are exposed through the management API so
 * the library can render a progress panel instead of freezing the dialog. When
 * constructed with a path, unfinished and recent tasks survive Host restarts.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export type TaskStatus = 'queued' | 'running' | 'done' | 'failed'

export interface TaskRecord {
  id: string
  kind: 'web-clip' | 'folder-import' | 'wiki-build' | 'ocr'
  title: string
  /** 0..1, best effort. */
  progress: number
  status: TaskStatus
  detail?: string
  error?: string
  /** Queue item id for wiki-build tasks, so the UI can cancel/retry it. */
  refId?: string
  createdAt: number
  updatedAt: number
  /** Extra result payload (entryId, imported count, …). */
  result?: Record<string, unknown>
}

const KEEP_MS = 24 * 60 * 60_000
const MAX_TASKS = 200

export class TaskStore {
  private readonly tasks = new Map<string, TaskRecord>()

  constructor(private readonly persistPath?: string) {
    this.load()
  }

  create(input: { kind: TaskRecord['kind']; title: string }): TaskRecord {
    const now = Date.now()
    const record: TaskRecord = {
      id: `${input.kind}-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      kind: input.kind,
      title: input.title,
      progress: 0,
      status: 'queued',
      createdAt: now,
      updatedAt: now,
    }
    this.tasks.set(record.id, record)
    this.prune()
    this.persist()
    return record
  }

  update(id: string, patch: Partial<Pick<TaskRecord, 'progress' | 'status' | 'detail' | 'error' | 'result' | 'refId'>>): void {
    const record = this.tasks.get(id)
    if (record === undefined) return
    Object.assign(record, patch, { updatedAt: Date.now() })
    this.persist()
  }

  get(id: string): TaskRecord | undefined {
    return this.tasks.get(id)
  }

  list(): TaskRecord[] {
    this.prune()
    return [...this.tasks.values()].sort((left, right) => right.createdAt - left.createdAt)
  }

  private prune(): void {
    const now = Date.now()
    let changed = false
    for (const [id, record] of this.tasks) {
      if (record.status !== 'done' && record.status !== 'failed') continue
      if (now - record.updatedAt > KEEP_MS) {
        this.tasks.delete(id)
        changed = true
      }
    }
    if (this.tasks.size <= MAX_TASKS) {
      if (changed) this.persist()
      return
    }
    const finished = [...this.tasks.values()].filter(record => record.status === 'done' || record.status === 'failed')
      .sort((left, right) => left.updatedAt - right.updatedAt)
    for (const record of finished.slice(0, this.tasks.size - MAX_TASKS)) this.tasks.delete(record.id)
    this.persist()
  }

  private load(): void {
    if (this.persistPath === undefined) return
    try {
      if (!existsSync(this.persistPath)) return
      const parsed = JSON.parse(readFileSync(this.persistPath, 'utf8')) as unknown
      const rows = Array.isArray(parsed) ? parsed : (parsed !== null && typeof parsed === 'object' && Array.isArray((parsed as { tasks?: unknown }).tasks) ? (parsed as { tasks: unknown[] }).tasks : [])
      const now = Date.now()
      for (const raw of rows) {
        if (raw === null || typeof raw !== 'object') continue
        const row = raw as Partial<TaskRecord>
        if (typeof row.id !== 'string' || typeof row.title !== 'string' || typeof row.kind !== 'string' || typeof row.createdAt !== 'number' || typeof row.updatedAt !== 'number') continue
        if (row.kind !== 'web-clip' && row.kind !== 'folder-import' && row.kind !== 'wiki-build' && row.kind !== 'ocr') continue
        if (row.status !== 'queued' && row.status !== 'running' && row.status !== 'done' && row.status !== 'failed') continue
        if ((row.status === 'done' || row.status === 'failed') && now - row.updatedAt > KEEP_MS) continue
        let status = row.status
        let error = row.error
        let detail = row.detail
        let progress = typeof row.progress === 'number' && Number.isFinite(row.progress) ? Math.max(0, Math.min(1, row.progress)) : 0
        if (status === 'running') {
          // wiki-build entries are reconciled by WikiBuildQueue.restore(); other kinds cannot resume.
          if (row.kind === 'wiki-build') { status = 'queued'; detail = 'Host 重启后等待恢复…' }
          else { status = 'failed'; error = 'Host 重启，任务已中断'; detail = '任务中断'; }
        }
        this.tasks.set(row.id, {
          id: row.id, kind: row.kind, title: row.title, progress, status,
          ...(detail === undefined ? {} : { detail }),
          ...(error === undefined ? {} : { error }),
          ...(typeof row.refId === 'string' ? { refId: row.refId } : {}),
          createdAt: row.createdAt, updatedAt: row.updatedAt,
          ...(row.result !== null && typeof row.result === 'object' ? { result: row.result } : {}),
        })
      }
      this.prune()
    } catch {
      this.tasks.clear()
    }
  }

  private persist(): void {
    if (this.persistPath === undefined) return
    try {
      mkdirSync(dirname(this.persistPath), { recursive: true })
      const tmp = `${this.persistPath}.tmp-${process.pid}`
      writeFileSync(tmp, JSON.stringify({ version: 1, tasks: [...this.tasks.values()] }), { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, this.persistPath)
    } catch { /* task persistence is best-effort */ }
  }
}
