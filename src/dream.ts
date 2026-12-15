/**
 * 每日整理（dream）：把当天会话里的**文字内容**收拢成一篇精简 Markdown。
 *
 * 明确排除制品与用户上传：这里只读会话事件里的文本块，不读附件字节、
 * 不读文件工具产物，也不进入制品知识库。整理结果写入独立知识库
 * （默认「每日整理」），一天一篇，便于回溯与召回。
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export interface DreamEntry {
  /** Local calendar day in the configured time zone. */
  day: string
  sessionId: string
  sessionTitle?: string
  projectId?: string
  turn: number
  /** User's ask, already trimmed of attachment payloads. */
  user: string
  /** Assistant's visible answer text. */
  assistant: string
  at: number
}

export interface DreamSettings {
  enabled: boolean
  /** HH:mm in `timeZone`. */
  time: string
  timeZone: string
  baseName: string
  maxInputChars: number
  retentionDays: number
}

export interface DreamState {
  /** 已经生成过整理文档的日期（用于补整理与去重）。 */
  doneDays?: string[]
  lastRunDay?: string
  lastRunAt?: number
  lastError?: string
  /** Last failed attempt, used for a cooldown instead of a retry storm. */
  lastFailureDay?: string
  lastFailureAt?: number
}

/** Calendar day and minutes-since-midnight for one instant in a time zone. */
export function localClock(now: number, timeZone: string): { day: string; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(now))
  const pick = (type: string): string => parts.find(part => part.type === type)?.value ?? ''
  const hour = Number(pick('hour'))
  return {
    day: `${pick('year')}-${pick('month')}-${pick('day')}`,
    minutes: (Number.isFinite(hour) ? hour % 24 : 0) * 60 + Number(pick('minute')),
  }
}

/** True when tonight's consolidation is due and has not run yet for this day. */
export function dreamDue(now: number, settings: DreamSettings, state: DreamState): boolean {
  if (!settings.enabled) return false
  const { day, minutes } = localClock(now, settings.timeZone)
  if (state.lastRunDay === day) return false
  // A failed run retries, but not on every minute tick.
  if (state.lastFailureDay === day && typeof state.lastFailureAt === 'number' && now - state.lastFailureAt < 10 * 60_000) return false
  const [hour = '0', minute = '0'] = settings.time.split(':')
  return minutes >= Number(hour) * 60 + Number(minute)
}

/** Drop attachment markers and file-path chatter so only prose remains. */
export function cleanSessionText(text: string, maxChars: number): string {
  const cleaned = text
    .replace(/!\[[^\]]*\]\([^)]*\)/gu, '')
    .replace(/\[([^\]]+)\]\((?:file|attachment|dsh-resource):[^)]*\)/gu, '$1')
    .replace(/^\s*[-*]\s*`[^`]+\.(?:md|pdf|docx?|pptx?|xlsx?|csv|tsv|png|jpe?g|gif|webp)`\s*$/gimu, '')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars)}…`
}

/** Group the day's entries by session, newest turn last, and render the model input. */
export function renderDreamPrompt(entries: readonly DreamEntry[], day: string, maxChars: number): { text: string; sessions: number; turns: number } {
  const bySession = new Map<string, DreamEntry[]>()
  for (const entry of entries) {
    if (entry.day !== day) continue
    const bucket = bySession.get(entry.sessionId)
    if (bucket === undefined) bySession.set(entry.sessionId, [entry])
    else bucket.push(entry)
  }
  const blocks: string[] = []
  let turns = 0
  for (const [sessionId, items] of bySession) {
    const sorted = [...items].sort((left, right) => left.turn - right.turn)
    const title = sorted.find(item => (item.sessionTitle ?? '').trim().length > 0)?.sessionTitle?.trim() ?? sessionId
    const lines = sorted.map(item => {
      turns += 1
      return [
        `### 第 ${item.turn} 轮`,
        item.user.length > 0 ? `用户：${item.user}` : '',
        item.assistant.length > 0 ? `助手：${item.assistant}` : '',
      ].filter(Boolean).join('\n')
    })
    blocks.push(`## 会话：${title}\n\n${lines.join('\n\n')}`)
  }
  const text = blocks.join('\n\n')
  return {
    text: text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n\n（后续内容已省略）`,
    sessions: bySession.size,
    turns,
  }
}

const SYSTEM = [
  '你负责把一天里的多段会话整理成一篇精简的中文 Markdown 笔记，供日后检索与回顾。',
  '只写会话里真实出现的事实、决定、结论与未决问题；不要编造，不要写过程性寒暄。',
  '不要收录文件清单、上传附件、制品产物或工具调用日志。',
  '这份整理是以后检索当天信息的第一入口，所以必须**简短但覆盖当天全部要点**（决定、结论、待办、关键路径、未决问题）；宁可压缩措辞，也不要漏掉主题。',
  '结构固定为：`# 每日整理 · <日期>`，随后是 `## 今天做了什么`、`## 决定与结论`、`## 未决问题`、`## 值得记住的细节`。',
  '每一节用短句或列表，总长度控制在 800 字以内；没有内容的节写「无」。',
].join('\n')

function documentTitle(day: string): string {
  return `每日整理 · ${day}`
}

/** Append-only daily buffer plus tiny run-state file. */
export class DreamStore {
  private readonly directory: string
  private readonly bufferPath: string
  private readonly statePath: string

  public constructor(root: string) {
    this.directory = join(root, 'dream')
    this.bufferPath = join(this.directory, 'entries.jsonl')
    this.statePath = join(this.directory, 'state.json')
  }

  public async append(entry: DreamEntry): Promise<void> {
    await mkdir(this.directory, { recursive: true })
    const line = `${JSON.stringify(entry)}\n`
    const existing = await readFile(this.bufferPath, 'utf8').catch(() => '')
    await writeFile(this.bufferPath, `${existing}${line}`, 'utf8')
  }

  /** 文档 id → 已并入整理的 updatedAt，用于避免重复收集同一版本。 */
  public async consolidated(): Promise<Record<string, string>> {
    const raw = await readFile(join(this.directory, 'consolidated.json'), 'utf8').catch(() => '{}')
    try { return JSON.parse(raw) as Record<string, string> } catch { return {} }
  }

  public async recordConsolidated(items: Array<{ id: string; updatedAt: string }>): Promise<void> {
    const current = await this.consolidated()
    for (const item of items) current[item.id] = item.updatedAt
    await mkdir(this.directory, { recursive: true })
    const temporary = `${this.directory}/consolidated.json.tmp`
    await writeFile(temporary, JSON.stringify(current, null, 2), 'utf8')
    await rename(temporary, join(this.directory, 'consolidated.json'))
  }

  /** 缓冲里出现过的日期（升序）。 */
  public async days(): Promise<string[]> {
    const raw = await readFile(this.bufferPath, 'utf8').catch(() => '')
    const set = new Set<string>()
    for (const line of raw.split('\n')) {
      if (line.trim().length === 0) continue
      try { const day = (JSON.parse(line) as DreamEntry).day; if (typeof day === 'string' && day.length > 0) set.add(day) } catch { /* skip */ }
    }
    return [...set].sort()
  }

  /** 全部日期：按写入顺序返回全部缓冲条目。 */
  public async readAll(): Promise<DreamEntry[]> {
    const raw = await readFile(this.bufferPath, 'utf8').catch(() => '')
    const entries: DreamEntry[] = []
    for (const line of raw.split('\n')) {
      if (line.trim().length === 0) continue
      try { entries.push(JSON.parse(line) as DreamEntry) } catch { /* skip damaged line */ }
    }
    return entries
  }

  public async readDay(day: string): Promise<DreamEntry[]> {
    const raw = await readFile(this.bufferPath, 'utf8').catch(() => '')
    const entries: DreamEntry[] = []
    for (const line of raw.split('\n')) {
      if (line.trim().length === 0) continue
      try {
        const parsed = JSON.parse(line) as DreamEntry
        if (parsed.day === day && typeof parsed.sessionId === 'string') entries.push(parsed)
      } catch { /* one corrupt line must not drop the whole day */ }
    }
    return entries
  }

  /** Keep the buffer bounded: rewrite only the retained days. */
  public async prune(retentionDays: number, today: string): Promise<void> {
    const raw = await readFile(this.bufferPath, 'utf8').catch(() => '')
    const cutoff = new Date(`${today}T00:00:00Z`).getTime() - retentionDays * 86_400_000
    const kept = raw.split('\n').filter(line => {
      if (line.trim().length === 0) return false
      try {
        const parsed = JSON.parse(line) as DreamEntry
        return new Date(`${parsed.day}T00:00:00Z`).getTime() >= cutoff
      } catch { return false }
    })
    if (kept.length === 0) return
    const temporary = `${this.bufferPath}.tmp`
    await writeFile(temporary, `${kept.join('\n')}\n`, 'utf8')
    await rename(temporary, this.bufferPath)
  }

  public async state(): Promise<DreamState> {
    const raw = await readFile(this.statePath, 'utf8').catch(() => '')
    if (raw.trim().length === 0) return {}
    try {
      const parsed = JSON.parse(raw) as DreamState
      return typeof parsed === 'object' && parsed !== null ? parsed : {}
    } catch { return {} }
  }

  public async setState(state: DreamState): Promise<void> {
    await mkdir(dirname(this.statePath), { recursive: true })
    await writeFile(this.statePath, JSON.stringify(state), 'utf8')
  }
}

export interface DreamRunDependencies {
  store: DreamStore
  settings: DreamSettings
  now(): number
  /** Calls the model and returns the Markdown body. */
  complete(input: { system: string; user: string }): Promise<string>
  /** Creates or replaces the single document for `day`; returns its id. */
  publish(input: { title: string; day: string; body: string }): Promise<string>
  /** 当天写入 AI 知识库的零散条目，用于场景化归并。 */
  collectTodayKnowledge?: () => Promise<Array<{ id: string; updatedAt: string; title: string; body: string; group?: string }>>
  /** 记录已并入当天整理的条目，之后不再重复收集。 */
  markConsolidated?: (items: Array<{ id: string; updatedAt: string }>) => Promise<void>
  /** 每日整理成功落盘后的异步回调（例如同步触发 OpenViking Session Commit 沉淀长期记忆）。 */
  onConsolidated?: (input: { day: string; entries: readonly DreamEntry[]; documentId: string; summary: string }) => Promise<void> | void
  log(message: string): void
}

export interface DreamRunResult {
  status: 'skipped' | 'written' | 'failed'
  day: string
  sessions?: number
  turns?: number
  documentId?: string
  reason?: string
}

/** Run tonight's consolidation once. Safe to call repeatedly: state guards re-runs. */
export async function runDream(deps: DreamRunDependencies, force = false, scope: { day?: string; all?: boolean } = {}): Promise<DreamRunResult> {
  const now = deps.now()
  const today = localClock(now, deps.settings.timeZone).day
  const day = scope.day ?? today
  const all = scope.all === true
  const state = await deps.store.state()
  // A manual run ignores the clock and the failure cooldown; the same-day
  // document is updated in place, so running twice never duplicates it.
  if (!force && !all && scope.day === undefined && !dreamDue(now, deps.settings, state)) return { status: 'skipped', day, reason: 'not due' }

  const entries = all ? await deps.store.readAll() : await deps.store.readDay(day)
  if (all && entries.length === 0) return { status: 'skipped', day, reason: 'no entries' }
  if (entries.length === 0) {
    if (!all && scope.day === undefined) await deps.store.setState({ ...state, lastRunDay: day, lastRunAt: now })
    deps.log(`dsh-knowledge: dream ${day} had no conversation text`)
    return { status: 'skipped', day, reason: 'no entries' }
  }

  const prompt = renderDreamPrompt(entries, all ? '全部日期' : day, deps.settings.maxInputChars)
  const todayKnowledge = all || scope.day !== undefined ? [] : (await deps.collectTodayKnowledge?.().catch(() => [])) ?? []
  const knowledgeBlock = todayKnowledge.length === 0 ? '' : [
    '', '', '## 当天写入 AI 知识库的零散条目（请按场景归并）',
    ...todayKnowledge.slice(0, 20).map((item, index) => `### ${index + 1}. ${item.title}${item.group === undefined ? '' : `（分组：${item.group}）`}\n${item.body.slice(0, 600)}`),
  ].join('\n')
  try {
    const body = await deps.complete({ system: SYSTEM, user: `日期：${day}\n\n${prompt.text}${knowledgeBlock}` })
    const trimmed = body.trim()
    if (trimmed.length === 0) throw new Error('模型返回了空内容')
    const title = all ? '每日整理 · 知识库汇总' : documentTitle(day)
    const documentId = await deps.publish({ title, day: all ? today : day, body: trimmed })
    if (!all && scope.day === undefined) await deps.store.setState({ lastRunDay: day, lastRunAt: now, doneDays: [...new Set([...(state.doneDays ?? []), day])] })
    else if (!all && scope.day !== undefined) await deps.store.setState({ ...state, doneDays: [...new Set([...(state.doneDays ?? []), day])] }).catch(() => {})
    if (!all && scope.day === undefined) await deps.markConsolidated?.(todayKnowledge.map(item => ({ id: item.id, updatedAt: item.updatedAt }))).catch(() => {})
    if (!all && scope.day === undefined) await deps.store.prune(deps.settings.retentionDays, day).catch(() => {})
    await Promise.resolve(deps.onConsolidated?.({ day, entries, documentId, summary: trimmed })).catch(() => {})
    deps.log(`dsh-knowledge: dream ${day} wrote ${trimmed.length} chars from ${prompt.sessions} sessions`)
    return { status: 'written', day, sessions: prompt.sessions, turns: prompt.turns, documentId }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    await deps.store.setState({ ...state, lastError: reason, lastFailureDay: day, lastFailureAt: now }).catch(() => {})
    deps.log(`dsh-knowledge: dream ${day} failed: ${reason}`)
    return { status: 'failed', day, reason }
  }
}

/** Pull just this turn's prose out of a session: no attachment bytes, no tool output. */
export function collectTurnText(events: readonly unknown[], turn: number): { user: string; assistant: string } {
  let user = ''
  let assistant = ''
  const textOf = (content: unknown): string => {
    if (!Array.isArray(content)) return ''
    const parts: string[] = []
    for (const block of content) {
      if (block === null || typeof block !== 'object') continue
      const record = block as Record<string, unknown>
      if (record.type === 'text' && typeof record.text === 'string') parts.push(record.text)
      // file / image / tool blocks are deliberately skipped here.
    }
    return parts.join('\n').trim()
  }
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    const record = event as Record<string, unknown>
    const data = (record.data ?? {}) as Record<string, unknown>
    if (Number(data.turn) !== turn) continue
    const message = (data.message ?? {}) as Record<string, unknown>
    if (record.type === 'user/message') user = textOf(message.content)
    if (record.type === 'assistant/message') assistant = textOf(message.content)
  }
  return { user, assistant }
}
/** Stable document body so a re-run replaces instead of appending. */
export function dreamDocumentHash(day: string, body: string): string {
  return createHash('sha256').update(`${day}\0${body}`).digest('hex')
}
