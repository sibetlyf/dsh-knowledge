/**
 * 知识库 L0 / L1 分层索引（参考 OpenViking 的 .abstract.md / .overview.md）。
 *
 * 目录布局（<knowledgeDir>/hierarchy/）：
 *   .abstract.md                          全部知识库的一句话索引（L0）
 *   jobs.json                             持久任务：pending（重试退避）/ last（最近结果）
 *   <baseId>/.abstract.md                 知识库 L0
 *   <baseId>/.overview.md                 知识库 L1（分组 + 文档摘要 + 更新时间）
 *   <baseId>/<group>/.abstract.md         分组 L0
 *   <baseId>/<group>/.overview.md         分组 L1（每篇文档一行摘要）
 *
 * 默认走无模型的确定性摘要（标题 + 正文首句），不调用 LLM；任务按版本/内容
 * 变更入队，失败按指数退避重试并持久化，Host 重启后继续。
 */
import { mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { KnowledgeDocument } from './domain.js'
import type { KnowledgeProvider } from './provider.js'
import type { OpenVikingRetrievalAdapter } from './retrieval/openviking-adapter.js'

export const HIERARCHY_DIR = 'hierarchy'
export const ABSTRACT_FILE = '.abstract.md'
export const OVERVIEW_FILE = '.overview.md'

export interface HierarchyJob {
  reason: string
  attempts: number
  nextAt: number
}

export interface HierarchyState {
  pending: Record<string, HierarchyJob>
  last?: { baseId: string; ok: boolean; at: number; error?: string }
}

/** 安全文件名片段：去掉路径分隔符和控制字符，保留中文。 */
export function hierarchySegment(value: string): string {
  const cleaned = value.normalize('NFKC')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 80)
  return cleaned.length === 0 ? '_' : cleaned
}

/** 取正文中最有信息量的一句话（去掉代码块与 Markdown 标记）。 */
export function firstMeaningfulSentence(content: string, maxChars = 120): string {
  const withoutCode = content.replace(/```[\s\S]*?```/gu, ' ')
  const lines = withoutCode.split('\n')
    .map(line => line.replace(/^\s*(?:[#>*\-+]|\d+[.)])+\s*/u, '').replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1').replace(/[*`_~|]+/gu, '').trim())
    .filter(line => line.length > 0 && !/^[-:|\s]+$/u.test(line))
  const pick = lines.find(line => line.length >= 6) ?? lines[0] ?? ''
  const collapsed = pick.replace(/\s+/gu, ' ').trim()
  return collapsed.length > maxChars ? `${collapsed.slice(0, maxChars)}…` : collapsed
}

export class HierarchyIndex {
  private state: HierarchyState = { pending: {} }
  private semanticCache: Record<string, string> = {}
  private timer: ReturnType<typeof setTimeout> | undefined
  private running = false
  private stopped = true

  constructor(private readonly options: {
    root: string
    provider: KnowledgeProvider
    log?: (message: string) => void
    debounceMs?: number
    /** 可选的语义摘要（由 DSH 原生 LLM 路由提供）；失败或未提供时回退到确定性摘要。 */
    summarize?: (input: { kind: 'abstract' | 'overview'; title: string; lines: string[] }) => Promise<string | undefined>
    /** 可选 OpenViking Sidecar 适配器：开启后优先读取其自底向上 L0/L1，失败自动回退本地。 */
    openViking?: OpenVikingRetrievalAdapter
  }) {}

  private get root(): string { return join(this.options.root, HIERARCHY_DIR) }
  private get statePath(): string { return join(this.root, 'jobs.json') }
  private get semanticPath(): string { return join(this.root, 'semantic.json') }
  private baseDir(baseId: string): string { return join(this.root, hierarchySegment(baseId)) }

  /** 语义摘要缓存：输入（标题+条目摘要）不变时不再重复调用 LLM。 */
  private async loadSemantic(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(this.semanticPath, 'utf8')) as Record<string, string>
      if (parsed !== null && typeof parsed === 'object') this.semanticCache = parsed
    } catch { this.semanticCache = {} }
  }

  private async persistSemantic(): Promise<void> {
    try {
      await mkdir(this.root, { recursive: true })
      await writeFile(this.semanticPath, JSON.stringify(this.semanticCache), 'utf8')
    } catch { /* best effort */ }
  }

  private async semantic(kind: 'abstract' | 'overview', title: string, lines: string[], budget: { remaining: number }): Promise<string | undefined> {
    if (this.options.summarize === undefined || budget.remaining <= 0) return undefined
    const hash = createHash('sha256').update(JSON.stringify(lines)).digest('hex').slice(0, 16)
    const key = `${kind}:${title}:${hash}`
    const cached = this.semanticCache[key]
    if (cached !== undefined) return cached
    budget.remaining -= 1
    try {
      const text = (await this.options.summarize({ kind, title, lines }))?.trim()
      if (text === undefined || text.length === 0) return undefined
      this.semanticCache[key] = text
      // 只在缓存增长时落盘，避免频繁写入。
      if (Object.keys(this.semanticCache).length % 8 === 0) void this.persistSemantic()
      return text
    } catch (error) {
      this.options.log?.(`dsh-knowledge: L0/L1 语义摘要失败（${title}）: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  async start(): Promise<void> {
    this.stopped = false
    await this.load()
    await this.loadSemantic()
    // 首次启动：把所有启用知识库排进队列，保证索引与当前数据一致。
    try {
      const bases = await this.options.provider.listKnowledgeBases()
      for (const base of bases) {
        if (!this.state.pending[base.id]) this.state.pending[base.id] = { reason: 'startup', attempts: 0, nextAt: Date.now() }
      }
      await this.persist()
    } catch { /* start will retry on the next enqueue */ }
    this.arm(200)
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    if (Object.keys(this.semanticCache).length > 0) await this.persistSemantic()
  }

  async load(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(this.statePath, 'utf8')) as Partial<HierarchyState>
      this.state = { pending: parsed.pending ?? {}, ...(parsed.last === undefined ? {} : { last: parsed.last }) }
    } catch { this.state = { pending: {} } }
  }

  private async persist(): Promise<void> {
    try {
      await mkdir(this.root, { recursive: true })
      await writeFile(this.statePath, JSON.stringify(this.state, null, 2), 'utf8')
    } catch { /* best effort */ }
  }

  private arm(delay: number): void {
    if (this.stopped) return
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = setTimeout(() => { this.timer = undefined; void this.pump() }, Math.max(0, delay))
    this.timer.unref?.()
  }

  /** 新文件进入 / 文档变更：登记受影响的知识库，后台重建 L1 与向上汇总的 L0。 */
  enqueue(baseIds: readonly string[], reason = 'change'): void {
    if (this.stopped) return
    const now = Date.now()
    let changed = false
    for (const baseId of baseIds) {
      if (baseId.length === 0) continue
      const prev = this.state.pending[baseId]
      this.state.pending[baseId] = { reason, attempts: prev?.attempts ?? 0, nextAt: now }
      changed = true
    }
    if (!changed) return
    void this.persist()
    this.arm(this.options.debounceMs ?? 400)
  }

  /** 等待当前队列跑完（测试与关闭时使用）。 */
  async flush(): Promise<void> {
    if (this.stopped) return
    await this.pump()
  }

  async overview(): Promise<{ pending: Record<string, HierarchyJob>; last?: HierarchyState['last'] }> {
    await this.load()
    return this.state
  }

  /** 知识库 L0 摘要（system prompt 注入用；优先读取 OpenViking，未开启或失败自动回退本地）。 */
  async baseAbstract(baseId: string): Promise<string | undefined> {
    if (this.options.openViking?.isEnabled()) {
      const remote = await this.options.openViking.readHierarchySummary(baseId, 'abstract')
      if (remote) return remote
    }
    try {
      const text = (await readFile(join(this.baseDir(baseId), ABSTRACT_FILE), 'utf8')).trim()
      return text.length === 0 ? undefined : text
    } catch { return undefined }
  }

  /** 知识库 L1 概览（分层上下文组装用；优先读取 OpenViking，未开启或失败自动回退本地）。 */
  async baseOverview(baseId: string): Promise<string | undefined> {
    if (this.options.openViking?.isEnabled()) {
      const remote = await this.options.openViking.readHierarchySummary(baseId, 'overview')
      if (remote) return remote
    }
    try { return await readFile(join(this.baseDir(baseId), OVERVIEW_FILE), 'utf8') } catch { return undefined }
  }

  async groupOverview(baseId: string, group: string): Promise<string | undefined> {
    try { return await readFile(join(this.baseDir(baseId), hierarchySegment(group), OVERVIEW_FILE), 'utf8') } catch { return undefined }
  }

  async topAbstract(): Promise<string> {
    try { return (await readFile(join(this.root, ABSTRACT_FILE), 'utf8')).trim() } catch { return '' }
  }

  private async writeIfChanged(path: string, content: string): Promise<void> {
    try {
      if (await readFile(path, 'utf8') === content) return
    } catch { /* missing */ }
    await mkdir(dirname(path), { recursive: true })
    const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
    await writeFile(temporary, content, 'utf8')
    await rename(temporary, path)
  }

  private async pump(): Promise<void> {
    if (this.running || this.stopped) return
    this.running = true
    try {
      const now = Date.now()
      const due = Object.entries(this.state.pending).filter(([, job]) => job.nextAt <= now)
      if (due.length === 0) {
        const next = Object.values(this.state.pending).map(job => job.nextAt).sort((a, b) => a - b)[0]
        if (next !== undefined) this.arm(Math.max(500, next - now))
        return
      }
      for (const [baseId] of due.slice(0, 4)) {
        try {
          await this.rebuild(baseId)
          delete this.state.pending[baseId]
          this.state.last = { baseId, ok: true, at: Date.now() }
        } catch (error) {
          const job = this.state.pending[baseId]!
          job.attempts += 1
          job.nextAt = Date.now() + Math.min(5 * 60_000, 15_000 * 2 ** Math.min(job.attempts, 5))
          const message = error instanceof Error ? error.message : String(error)
          this.state.last = { baseId, ok: false, at: Date.now(), error: message }
          this.options.log?.(`dsh-knowledge: 更新 L0/L1 索引失败（${baseId}）: ${message}`)
        }
      }
      await this.persist()
      if (Object.keys(this.state.pending).length > 0) this.arm(1000)
    } finally {
      this.running = false
    }
  }

  private async rebuild(baseId: string): Promise<void> {
    const bases = await this.options.provider.listKnowledgeBases()
    const base = bases.find(item => item.id === baseId)
    if (base === undefined) return
    const documents = await this.options.provider.listDocuments(baseId)
    const dir = this.baseDir(baseId)
    const groups = new Map<string, KnowledgeDocument[]>()
    for (const document of documents) {
      const group = (document.group ?? '').trim() || '未分组'
      const list = groups.get(group)
      if (list === undefined) groups.set(group, [document])
      else list.push(document)
    }
    const groupLines: string[] = []
    const semanticBudget = { remaining: 6 }
    for (const [group, items] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b, 'zh-CN'))) {
      const sorted = [...items].sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'))
      const groupDir = join(dir, hierarchySegment(group))
      const summaryLines = sorted.map(item => `${item.title}: ${firstMeaningfulSentence(item.content, 200) || '（无正文摘要）'}`)
      const semanticAbstract = await this.semantic('abstract', `${base.name} / ${group}`, summaryLines, semanticBudget)
      const abstract = semanticAbstract === undefined
        ? `# ${base.name} / ${group}\n\n${sorted.length} 篇文档：${sorted.slice(0, 12).map(item => item.title).join('、')}${sorted.length > 12 ? ' 等' : ''}。\n`
        : `# ${base.name} / ${group}\n\n${semanticAbstract}\n\n> 语义摘要（DSH 模型）· ${sorted.length} 篇文档\n`
      await this.writeIfChanged(join(groupDir, ABSTRACT_FILE), abstract)
      const semanticOverview = await this.semantic('overview', `${base.name} / ${group}`, summaryLines, semanticBudget)
      const overview = semanticOverview === undefined
        ? [
          `# ${group} · 概览`,
          '',
          ...sorted.map(item => `- **${item.title}** — ${firstMeaningfulSentence(item.content) || '（无正文摘要）'}（${item.updatedAt.slice(0, 10)}）`),
          '',
        ].join('\n')
        : [
          `# ${group} · 概览`,
          '',
          semanticOverview,
          '',
          '## 文档清单',
          ...sorted.map(item => `- **${item.title}**（${item.updatedAt.slice(0, 10)}）`),
          '',
        ].join('\n')
      await this.writeIfChanged(join(groupDir, OVERVIEW_FILE), overview)
      groupLines.push(`- ${group}（${sorted.length}）：${sorted.slice(0, 6).map(item => item.title).join('、')}${sorted.length > 6 ? ' 等' : ''}`)
    }
    const updated = documents.map(item => item.updatedAt).sort().at(-1)?.slice(0, 10) ?? ''
    const description = base.description.trim()
    const semanticBaseAbstract = await this.semantic('abstract', base.name, groupLines.length > 0 ? groupLines : [description || base.name], semanticBudget)
    const baseAbstract = semanticBaseAbstract === undefined
      ? [
        `# ${base.name}`,
        '',
        `${documents.length} 篇文档，${groups.size} 个分组${updated.length > 0 ? `，最近更新 ${updated}` : ''}。`,
        ...description.length === 0 ? [] : [description.slice(0, 200)],
        '',
      ].join('\n')
      : [
        `# ${base.name}`,
        '',
        semanticBaseAbstract,
        '',
        `> 语义摘要（DSH 模型）· ${documents.length} 篇文档，${groups.size} 个分组${updated.length > 0 ? `，最近更新 ${updated}` : ''}。`,
        '',
      ].join('\n')
    await this.writeIfChanged(join(dir, ABSTRACT_FILE), baseAbstract)
    const baseOverview = [
      `# ${base.name} · 概览`,
      '',
      `文档数：${documents.length} · 分组数：${groups.size}${updated.length > 0 ? ` · 最近更新：${updated}` : ''}`,
      ...description.length === 0 ? [] : ['', description],
      '',
      '## 分组',
      ...groupLines,
      '',
    ].join('\n')
    await this.writeIfChanged(join(dir, OVERVIEW_FILE), baseOverview)
    // 顶层 L0：所有知识库的一句话汇总。
    const topLines: string[] = ['# 知识库索引 L0', '']
    for (const item of bases) {
      const abstract = await this.baseAbstract(item.id).catch(() => undefined)
      const line = abstract === undefined ? `${item.name}：${item.description.slice(0, 80)}` : `${item.name}：${abstract.split('\n').find(text => text.trim().length > 0 && !text.startsWith('# ')) ?? ''}`
      topLines.push(`- ${line.trim()}`)
    }
    // 清理：已不存在或已清空的分组 / 知识库，删除其过期的 L0/L1 文件。
    const expectedGroups = new Set([...groups.keys()].map(group => hierarchySegment(group)))
    const baseEntries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of baseEntries) {
      if (!entry.isDirectory() || expectedGroups.has(entry.name) || entry.name.startsWith('.')) continue
      const staleDir = join(dir, entry.name)
      await rm(join(staleDir, ABSTRACT_FILE), { force: true }).catch(() => undefined)
      await rm(join(staleDir, OVERVIEW_FILE), { force: true }).catch(() => undefined)
      const left = await readdir(staleDir).catch(() => [] as string[])
      if (left.length === 0) await rmdir(staleDir).catch(() => undefined)
    }
    const knownBases = new Set(bases.map(item => hierarchySegment(item.id)))
    const rootEntries = await readdir(this.root, { withFileTypes: true }).catch(() => [])
    for (const entry of rootEntries) {
      if (!entry.isDirectory() || knownBases.has(entry.name) || entry.name.startsWith('.')) continue
      await rm(join(this.root, entry.name), { recursive: true, force: true }).catch(() => undefined)
    }

    await this.writeIfChanged(join(this.root, ABSTRACT_FILE), `${topLines.join('\n')}\n`)
  }
}
