/**
 * Background task registry for slow, blocking work (web clips, folder imports).
 *
 * Tasks live in the Host process and are exposed through the management API so
 * the library can render a progress panel instead of freezing the dialog. A
 * finished task is kept for a short while, then pruned.
 */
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
  createdAt: number
  updatedAt: number
  /** Extra result payload (entryId, imported count, …). */
  result?: Record<string, unknown>
}

const KEEP_MS = 10 * 60_000
const MAX_TASKS = 40

export class TaskStore {
  private readonly tasks = new Map<string, TaskRecord>()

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
    return record
  }

  update(id: string, patch: Partial<Pick<TaskRecord, 'progress' | 'status' | 'detail' | 'error' | 'result'>>): void {
    const record = this.tasks.get(id)
    if (record === undefined) return
    Object.assign(record, patch, { updatedAt: Date.now() })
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
    for (const [id, record] of this.tasks) {
      if (record.status !== 'done' && record.status !== 'failed') continue
      if (now - record.updatedAt > KEEP_MS) this.tasks.delete(id)
    }
    if (this.tasks.size <= MAX_TASKS) return
    const finished = [...this.tasks.values()].filter(record => record.status === 'done' || record.status === 'failed')
      .sort((left, right) => left.updatedAt - right.updatedAt)
    for (const record of finished.slice(0, this.tasks.size - MAX_TASKS)) this.tasks.delete(record.id)
  }
}
