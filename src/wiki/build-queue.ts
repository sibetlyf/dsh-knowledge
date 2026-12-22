/**
 * Wiki 持久化串行编译队列（移植自 nashsu/llm_wiki `ingest-queue.ts` 并原生接入 DSH TaskStore）。
 *
 * 核心特性：
 *  1. 持久化落盘（`<dir>/wiki-build-queue.json`，原子写盘 tmp + rename），Host 重启自动崩溃续跑；
 *  2. 串行消费（避免并发 LLM 限流与写盘冲突），支持批量入队去重；
 *  3. 失败自动指数退避重试（默认最多 3 次），支持手动 cancel / retry / pause / resume；
 *  4. 实时同步进度与状态到 `TaskStore`，直接在 DSH 控制台左侧「后台任务」面板展示进度条。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { TaskStore } from '../tasks.js'

export type WikiBuildQueueStatus = 'pending' | 'running' | 'done' | 'failed' | 'cancelled'

export interface WikiBuildQueueItem {
  id: string
  entryId: string
  kbId: string
  title: string
  provider: string
  model: string
  mode: 'section' | 'cot'
  maxPages?: number
  budgetTokens?: number
  status: WikiBuildQueueStatus
  retryCount: number
  maxRetries: number
  nextRetryAt?: number
  error?: string
  pages?: number
  tokensEst?: number
  taskStoreId?: string
  createdAt: number
  updatedAt: number
}

export interface WikiBuildQueueRunnerInput {
  item: WikiBuildQueueItem
  signal: AbortSignal
  onProgress: (progress: number, detail: string) => void
}

export interface WikiBuildQueueRunnerOutput {
  status: string
  pages: number
  tokensEst: number
  reason?: string
}

export interface WikiBuildQueueOptions {
  /** 持久化目录；传 undefined 则仅内存运行（便于单测） */
  persistDir?: string
  taskStore?: TaskStore
  /** 并发编译数（1..6，默认 3） */
  concurrency?: number
  maxRetries?: number
  retryBaseDelayMs?: number
  runner: (input: WikiBuildQueueRunnerInput) => Promise<WikiBuildQueueRunnerOutput>
  log?: (message: string) => void
}

const QUEUE_FILE = 'wiki-build-queue.json'
const MAX_HISTORY_ITEMS = 120

export class WikiBuildQueue {
  private items: WikiBuildQueueItem[] = []
  private readonly persistPath: string | undefined
  private readonly maxRetries: number
  private readonly retryBaseDelayMs: number
  private concurrency: number
  private activeCount = 0
  private paused = false
  private stopped = false
  private readonly activeAborts = new Map<string, AbortController>()
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private persistChain: Promise<void> = Promise.resolve()

  constructor(private readonly options: WikiBuildQueueOptions) {
    this.persistPath = options.persistDir ? join(options.persistDir, QUEUE_FILE) : undefined
    this.maxRetries = Math.max(0, options.maxRetries ?? 3)
    this.retryBaseDelayMs = Math.max(50, options.retryBaseDelayMs ?? 3_000)
    this.concurrency = Math.max(1, Math.min(6, Math.round(options.concurrency ?? 3)))
  }

  setConcurrency(limit: number): void {
    this.concurrency = Math.max(1, Math.min(6, Math.round(limit)))
    this.schedulePump()
  }

  /** 启动并从磁盘恢复未完成队列：上次崩溃时处于 running 的任务自动复位为 pending 续跑。 */
  async restore(): Promise<{ restored: number }> {
    this.stopped = false
    if (!this.persistPath) return { restored: 0 }
    let restored = 0
    try {
      const raw = await readFile(this.persistPath, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      if (Array.isArray(parsed)) {
        this.items = (parsed as WikiBuildQueueItem[]).map((item) => {
          if (item.status === 'running') {
            restored += 1
            return { ...item, status: 'pending' as const, updatedAt: Date.now() }
          }
          if (item.status === 'pending') restored += 1
          return item
        })
      }
    } catch {
      this.items = []
    }
    // 为恢复的 pending 任务在 TaskStore 中补建进度条目
    for (const item of this.items) {
      if (item.status === 'pending') this.ensureTaskStoreEntry(item, 'Host 重启恢复排队…')
    }
    if (restored > 0) {
      await this.persist()
      this.schedulePump()
    }
    return { restored }
  }

  /** 优雅停止队列（不删除磁盘状态，下次启动可续跑）。 */
  stop(): void {
    this.stopped = true
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    }
    for (const controller of this.activeAborts.values()) controller.abort()
    this.activeAborts.clear()
  }

  pause(): void {
    this.paused = true
  }

  resume(): void {
    this.paused = false
    this.schedulePump()
  }

  list(): WikiBuildQueueItem[] {
    return this.items.map((item) => ({ ...item }))
  }

  stats(): { pending: number; running: number; done: number; failed: number; cancelled: number; paused: boolean } {
    const out = { pending: 0, running: 0, done: 0, failed: 0, cancelled: 0, paused: this.paused }
    for (const item of this.items) out[item.status] += 1
    return out
  }

  /** 入队单条编译任务；若同一 entryId 已在 pending/running 中则直接复用，防止重复烧 Token。 */
  enqueue(input: {
    entryId: string
    kbId: string
    title: string
    provider: string
    model: string
    mode?: 'section' | 'cot'
    maxPages?: number
    budgetTokens?: number
  }): WikiBuildQueueItem {
    const existing = this.items.find(
      (item) => item.entryId === input.entryId && (item.status === 'pending' || item.status === 'running'),
    )
    if (existing) return { ...existing }

    const now = Date.now()
    const item: WikiBuildQueueItem = {
      id: `wb-${randomUUID().slice(0, 8)}`,
      entryId: input.entryId,
      kbId: input.kbId,
      title: input.title,
      provider: input.provider,
      model: input.model,
      mode: input.mode ?? 'section',
      ...(input.maxPages === undefined ? {} : { maxPages: input.maxPages }),
      ...(input.budgetTokens === undefined ? {} : { budgetTokens: input.budgetTokens }),
      status: 'pending',
      retryCount: 0,
      maxRetries: this.maxRetries,
      createdAt: now,
      updatedAt: now,
    }
    this.ensureTaskStoreEntry(item, '排队等待编译 Wiki…')
    this.items.push(item)
    this.pruneHistory()
    void this.persist()
    this.schedulePump()
    return { ...item }
  }

  /** 取消排队中或正在运行的任务。 */
  cancel(id: string): boolean {
    const item = this.items.find((x) => x.id === id)
    if (!item || (item.status !== 'pending' && item.status !== 'running')) return false
    item.status = 'cancelled'
    item.updatedAt = Date.now()
    delete item.nextRetryAt
    const active = this.activeAborts.get(id)
    if (active) {
      active.abort()
      this.activeAborts.delete(id)
    }
    if (item.taskStoreId) {
      this.options.taskStore?.update(item.taskStoreId, { status: 'failed', detail: '已取消', error: '用户取消' })
    }
    void this.persist()
    return true
  }

  /** 手动重试失败或已取消的任务。 */
  retry(id: string): boolean {
    const item = this.items.find((x) => x.id === id)
    if (!item || (item.status !== 'failed' && item.status !== 'cancelled')) return false
    item.status = 'pending'
    item.retryCount = 0
    delete item.error
    delete item.nextRetryAt
    item.updatedAt = Date.now()
    this.ensureTaskStoreEntry(item, '手动重试排队中…')
    void this.persist()
    this.schedulePump()
    return true
  }

  /** 等待当前队列所有可执行任务清空（供测试使用）。 */
  async drain(timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const hasActive = this.items.some((item) => item.status === 'pending' || item.status === 'running')
      if (!hasActive && this.activeCount === 0) return
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  private ensureTaskStoreEntry(item: WikiBuildQueueItem, detail: string): void {
    if (!this.options.taskStore) return
    if (item.taskStoreId && this.options.taskStore.get(item.taskStoreId)) {
      this.options.taskStore.update(item.taskStoreId, { status: 'queued', progress: 0, detail, refId: item.id })
      return
    }
    const created = this.options.taskStore.create({ kind: 'wiki-build', title: `编译 Wiki：${item.title}` })
    item.taskStoreId = created.id
    this.options.taskStore.update(created.id, { detail, refId: item.id })
  }

  private schedulePump(delayMs = 0): void {
    if (this.stopped || this.paused) return
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    }
    if (delayMs > 0) {
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined
        void this.pump()
      }, delayMs)
      this.retryTimer.unref?.()
      return
    }
    queueMicrotask(() => { void this.pump() })
  }

  private async pump(): Promise<void> {
    if (this.paused || this.stopped) return
    while (!this.paused && !this.stopped && this.activeCount < this.concurrency) {
      const now = Date.now()
      const due = this.items.find((item) => item.status === 'pending' && (item.nextRetryAt ?? 0) <= now)
      if (!due) {
        const nextAt = this.items
          .filter((item) => item.status === 'pending' && typeof item.nextRetryAt === 'number')
          .map((item) => item.nextRetryAt!)
          .sort((a, b) => a - b)[0]
        if (nextAt !== undefined) {
          this.schedulePump(Math.max(20, nextAt - now))
        }
        break
      }
      due.status = 'running'
      this.activeCount += 1
      void this.executeOne(due).finally(() => {
        this.activeCount = Math.max(0, this.activeCount - 1)
        this.schedulePump()
      })
    }
  }

  private async executeOne(item: WikiBuildQueueItem): Promise<void> {
    item.status = 'running'
    item.updatedAt = Date.now()
    delete item.nextRetryAt
    if (item.taskStoreId) {
      this.options.taskStore?.update(item.taskStoreId, {
        status: 'running',
        progress: 0.1,
        detail: item.retryCount > 0 ? `第 ${item.retryCount + 1} 次重试编译…` : '正在编译 Wiki…',
      })
    }
    await this.persist()

    const controller = new AbortController()
    this.activeAborts.set(item.id, controller)
    try {
      const result = await this.options.runner({
        item: { ...item },
        signal: controller.signal,
        onProgress: (progress, detail) => {
          if (item.taskStoreId) {
            this.options.taskStore?.update(item.taskStoreId, {
              progress: Math.max(0.05, Math.min(0.95, progress)),
              detail,
            })
          }
        },
      })
      if ((item.status as WikiBuildQueueStatus) === 'cancelled' || controller.signal.aborted) return
      if (result.status === 'failed') {
        throw new Error(result.reason || 'Wiki 编译返回 failed')
      }
      item.status = 'done'
      item.pages = result.pages
      item.tokensEst = result.tokensEst
      delete item.error
      item.updatedAt = Date.now()
      if (item.taskStoreId) {
        this.options.taskStore?.update(item.taskStoreId, {
          status: 'done',
          progress: 1,
          detail: `编译完成（${result.pages} 页）`,
          result: { entryId: item.entryId, pages: result.pages, tokensEst: result.tokensEst, status: result.status },
        })
      }
    } catch (error) {
      if ((item.status as WikiBuildQueueStatus) === 'cancelled' || controller.signal.aborted) return
      const message = error instanceof Error ? error.message : String(error)
      item.error = message.slice(0, 300)
      item.updatedAt = Date.now()
      if (item.retryCount < item.maxRetries) {
        item.retryCount += 1
        item.status = 'pending'
        const backoff = this.retryBaseDelayMs * 2 ** (item.retryCount - 1)
        item.nextRetryAt = Date.now() + backoff
        if (item.taskStoreId) {
          this.options.taskStore?.update(item.taskStoreId, {
            status: 'queued',
            progress: 0,
            detail: `失败待重试（${item.retryCount}/${item.maxRetries}）：${item.error}`,
            error: item.error,
          })
        }
        this.options.log?.(`dsh-knowledge: Wiki 编译失败，将在 ${backoff}ms 后重试 (${item.retryCount}/${item.maxRetries}): ${item.title}`)
      } else {
        item.status = 'failed'
        if (item.taskStoreId) {
          this.options.taskStore?.update(item.taskStoreId, {
            status: 'failed',
            detail: `编译失败（已重试 ${item.retryCount} 次）`,
            error: item.error,
          })
        }
        this.options.log?.(`dsh-knowledge: Wiki 编译最终失败: ${item.title} - ${item.error}`)
      }
    } finally {
      this.activeAborts.delete(item.id)
      this.pruneHistory()
      await this.persist()
    }
  }

  private pruneHistory(): void {
    if (this.items.length <= MAX_HISTORY_ITEMS) return
    const active = this.items.filter((i) => i.status === 'pending' || i.status === 'running')
    const finished = this.items
      .filter((i) => i.status !== 'pending' && i.status !== 'running')
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, Math.max(0, MAX_HISTORY_ITEMS - active.length))
    this.items = [...active, ...finished]
  }

  private persist(): Promise<void> {
    if (!this.persistPath) return Promise.resolve()
    const path = this.persistPath
    const snapshot = JSON.stringify(this.items, null, 2)
    this.persistChain = this.persistChain.then(async () => {
      try {
        await mkdir(dirname(path), { recursive: true })
        const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
        await writeFile(tmp, snapshot, 'utf8')
        await rename(tmp, path)
      } catch {
        // 持久化失败不崩溃主进程
      }
    })
    return this.persistChain
  }
}
