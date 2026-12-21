/**
 * 三位一体核心存储引擎（纯 Node.js + node:sqlite）：
 *  1. 先场景后专家（knowledge_scenes）：自动发现、活力衰减休眠（≤10 活跃上限）、合并留别名；
 *  2. 长期记忆（memory_items）：profile / preference / episodic / constraint，五态判重与时序替代；
 *  3. KV Cache 零破坏冻结快照（session_prompt_snapshots）：整场会话 L0 字节级一致；
 *  4. 会话知识调用链 DAG（session_knowledge_dag_nodes / edges）：记录每轮启动的场景、专家、记忆、Wiki、文档、Skill 与工具调用。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { nowIso } from '../domain.js'
import { computeTimeConfidence, DEFAULT_FORGETTING_POLICY, sanitizeForgettingPolicy, type ConfidenceFreshness, type ForgettingPolicy } from '../memory/forgetting.js'
import type { RetrievalSnapshot } from '../knowledge-retrieval.js'

export type SceneStatus = 'proto' | 'active' | 'dormant' | 'merged'
export type MemoryKind = 'profile' | 'preference' | 'episodic' | 'constraint'
export type MemoryStatus = 'active' | 'superseded' | 'archived'
export type DagNodeKind = 'session' | 'turn' | 'scene' | 'expert' | 'memory' | 'wiki' | 'document' | 'skill' | 'tool' | 'writeback'

export interface SceneRecord {
  id: string
  expertId: string
  name: string
  triggerSummary: string
  schemaMd: string
  aliases: string[]
  cwdPatterns: string[]
  toolSignals: string[]
  l1BriefMd: string
  status: SceneStatus
  pinned: boolean
  hitCount: number
  lastHitAt: string
  mergedInto?: string
  updatedAt: string
  vitality: number
}

export interface MemoryItemRecord {
  id: string
  sceneId: string
  kind: MemoryKind
  summary: string
  detail: string
  confidence: number
  /** 经时间衰减与命中强化后的实时有效置信度（0.05 ~ 1.0） */
  effectiveConfidence: number
  /** 距上次命中/更新的天数 */
  ageDays: number
  /** 新鲜度分档：pinned / fresh / aging / fading / expired */
  freshness: ConfidenceFreshness
  hitCount: number
  status: MemoryStatus
  supersededBy?: string
  sourceSessionId?: string
  lastUsedAt: string
  updatedAt: string
}

export interface DagNodeRecord {
  sessionId: string
  nodeId: string
  turn: number
  step: number
  nodeKind: DagNodeKind
  label: string
  refId?: string
  meta: Record<string, unknown>
  createdAt: string
}

export interface DagEdgeRecord {
  sessionId: string
  fromNodeId: string
  toNodeId: string
  relation: string
  turn: number
  createdAt: string
}

export interface SessionDagGraph {
  sessionId: string
  nodes: DagNodeRecord[]
  edges: DagEdgeRecord[]
  summary: {
    nodeCount: number
    edgeCount: number
    scenes: string[]
    experts: string[]
    memories: number
    wikis: number
    documents: number
    skills: number
  }
}

export interface SleepConsolidationReport {
  archivedMemories: number
  dormantScenes: string[]
  mergedScenes: Array<{ from: string; into: string }>
  promotedScenes: string[]
  refreshedBriefs: number
}

type SqlRow = Record<string, unknown>

const MAX_ACTIVE_SCENES = 10
const MAX_L1_MEMORY_ITEMS = 3
const MAX_L1_WIKI_ITEMS = 3
const MAX_L1_DOC_ITEMS = 3
const MAX_L1_SKILL_ITEMS = 3

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || raw.length === 0) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []
  } catch {
    return []
  }
}

function parseMeta(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || raw.length === 0) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/** 活力衰减分：hitCount * exp(-days / 30)，置顶场景额外加权 */
export function computeVitality(hitCount: number, lastHitAt: string, pinned: boolean, nowMs = Date.now()): number {
  const parsed = Date.parse(lastHitAt)
  const days = Number.isFinite(parsed) ? Math.max(0, (nowMs - parsed) / 86_400_000) : 0
  const base = Math.max(1, hitCount) * Math.exp(-days / 30)
  return Math.round((pinned ? base + 1000 : base) * 1000) / 1000
}

function normalizeTokens(text: string): string[] {
  const lower = text.normalize('NFKC').toLowerCase()
  const runs = lower.match(/[\u3040-\u9fff]+|[a-z0-9][a-z0-9._:-]*/gu) ?? []
  const out = new Set<string>()
  for (const run of runs) {
    if (/[\u3040-\u9fff]/u.test(run)) {
      if (run.length === 1) out.add(run)
      for (let i = 0; i + 1 < run.length; i += 1) out.add(run.slice(i, i + 2))
    } else if (run.length >= 2) {
      out.add(run)
    }
  }
  return [...out]
}

function jaccardSimilarity(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return 0
  const setA = new Set(a)
  let inter = 0
  for (const item of b) if (setA.has(item)) inter += 1
  return inter / (setA.size + new Set(b).size - inter)
}

export class TrinityStore {
  private readonly l0Cache = new Map<string, string>()

  constructor(private readonly db: DatabaseSync) {}

  // ==================== 1. 场景与专家管理 ====================

  listScenes(options: { includeDormant?: boolean; includeMerged?: boolean } = {}): SceneRecord[] {
    const statuses: SceneStatus[] = ['active']
    if (options.includeDormant) statuses.push('dormant', 'proto')
    if (options.includeMerged) statuses.push('merged')
    const placeholders = statuses.map(() => '?').join(',')
    const rows = this.db.prepare(
      `SELECT * FROM knowledge_scenes WHERE status IN (${placeholders}) ORDER BY pinned DESC, hit_count DESC, id ASC`,
    ).all(...statuses) as SqlRow[]
    return rows.map(row => this.rowToScene(row))
  }

  getScene(idOrAlias: string): SceneRecord | undefined {
    const direct = this.db.prepare('SELECT * FROM knowledge_scenes WHERE id = ? OR expert_id = ?').get(idOrAlias, idOrAlias) as SqlRow | undefined
    if (direct) {
      const rec = this.rowToScene(direct)
      if (rec.status === 'merged' && rec.mergedInto) return this.getScene(rec.mergedInto)
      return rec
    }
    const all = this.db.prepare('SELECT * FROM knowledge_scenes WHERE status != ?').all('merged') as SqlRow[]
    for (const row of all) {
      const rec = this.rowToScene(row)
      if (rec.aliases.includes(idOrAlias)) return rec
    }
    return undefined
  }

  upsertScene(input: {
    id: string
    expertId?: string
    name: string
    triggerSummary: string
    schemaMd?: string
    aliases?: string[]
    cwdPatterns?: string[]
    toolSignals?: string[]
    l1BriefMd?: string
    status?: SceneStatus
    pinned?: boolean
  }): SceneRecord {
    const ts = nowIso()
    const id = input.id.startsWith('scene:') ? input.id : `scene:${input.id}`
    const existing = this.getScene(id)
    const expertId = input.expertId ?? existing?.expertId ?? `expert:${id.slice('scene:'.length)}`
    const mergedAliases = [...new Set([...(existing?.aliases ?? []), ...(input.aliases ?? [])])]
    const mergedCwd = [...new Set([...(existing?.cwdPatterns ?? []), ...(input.cwdPatterns ?? [])])]
    const mergedTools = [...new Set([...(existing?.toolSignals ?? []), ...(input.toolSignals ?? [])])]
    const status = input.status ?? existing?.status ?? 'active'
    const pinned = input.pinned ?? existing?.pinned ?? false

    this.db.prepare(`
      INSERT INTO knowledge_scenes (
        id, expert_id, name, trigger_summary, schema_md, aliases_json,
        cwd_patterns_json, tool_signals_json, l1_brief_md, status, pinned, hit_count, last_hit_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        trigger_summary = excluded.trigger_summary,
        schema_md = excluded.schema_md,
        aliases_json = excluded.aliases_json,
        cwd_patterns_json = excluded.cwd_patterns_json,
        tool_signals_json = excluded.tool_signals_json,
        l1_brief_md = excluded.l1_brief_md,
        status = excluded.status,
        pinned = excluded.pinned,
        updated_at = excluded.updated_at
    `).run(
      id,
      expertId,
      input.name.trim(),
      input.triggerSummary.trim().slice(0, 160),
      input.schemaMd ?? existing?.schemaMd ?? '',
      JSON.stringify(mergedAliases),
      JSON.stringify(mergedCwd),
      JSON.stringify(mergedTools),
      input.l1BriefMd ?? existing?.l1BriefMd ?? '',
      status,
      pinned ? 1 : 0,
      existing?.hitCount ?? 1,
      existing?.lastHitAt ?? ts,
      ts,
    )
    if (status === 'active') this.enforceActiveSceneBudget(MAX_ACTIVE_SCENES)
    return this.getScene(id)!
  }

  touchScene(sceneId: string): void {
    const ts = nowIso()
    this.db.prepare(`
      UPDATE knowledge_scenes
      SET hit_count = hit_count + 1,
          last_hit_at = ?,
          status = CASE WHEN status = 'dormant' THEN 'active' ELSE status END,
          updated_at = ?
      WHERE id = ?
    `).run(ts, ts, sceneId)
  }

  /** 将两个相似场景合并，旧场景保留别名并迁移关联记忆与外链文档 */
  mergeScenes(fromId: string, intoId: string): SceneRecord {
    const from = this.getScene(fromId)
    const into = this.getScene(intoId)
    if (!from || !into) throw Object.assign(new Error('待合并场景不存在'), { status: 404, code: 'NOT_FOUND' })
    if (from.id === into.id) return into
    const ts = nowIso()
    const nextAliases = [...new Set([...into.aliases, from.id, from.expertId, ...from.aliases])]
    const nextCwds = [...new Set([...into.cwdPatterns, ...from.cwdPatterns])]
    const nextTools = [...new Set([...into.toolSignals, ...from.toolSignals])]

    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('UPDATE memory_items SET scene_id = ?, updated_at = ? WHERE scene_id = ?').run(into.id, ts, from.id)
      this.db.prepare('UPDATE skill_source_links SET scene_id = ?, updated_at = ? WHERE scene_id = ?').run(into.id, ts, from.id)
      this.db.prepare(`
        UPDATE knowledge_scenes
        SET aliases_json = ?, cwd_patterns_json = ?, tool_signals_json = ?,
            hit_count = hit_count + ?, updated_at = ?
        WHERE id = ?
      `).run(JSON.stringify(nextAliases), JSON.stringify(nextCwds), JSON.stringify(nextTools), from.hitCount, ts, into.id)
      this.db.prepare(`
        UPDATE knowledge_scenes
        SET status = 'merged', merged_into = ?, updated_at = ?
        WHERE id = ?
      `).run(into.id, ts, from.id)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return this.getScene(into.id)!
  }

  /** 反熵增硬上限：活跃场景超过 MAX_ACTIVE_SCENES 时，自动将最冷非置顶场景降级为 dormant */
  enforceActiveSceneBudget(maxActive = MAX_ACTIVE_SCENES): string[] {
    const active = this.listScenes({ includeDormant: false })
    if (active.length <= maxActive) return []
    const sortable = active
      .filter(s => !s.pinned && s.id !== 'scene:general')
      .sort((a, b) => a.vitality - b.vitality)
    const overflow = active.length - maxActive
    const toDormant = sortable.slice(0, overflow)
    const ts = nowIso()
    for (const scene of toDormant) {
      this.db.prepare("UPDATE knowledge_scenes SET status = 'dormant', updated_at = ? WHERE id = ?").run(ts, scene.id)
    }
    return toDormant.map(s => s.id)
  }

  /** 根据首句提问与 cwd 匹配最相关的活跃场景（含休眠唤醒检测） */
  matchScenes(query: string, cwd?: string, limit = 2): SceneRecord[] {
    const candidates = this.listScenes({ includeDormant: true }).filter(s => s.status === 'active' || s.status === 'dormant')
    const qTokens = normalizeTokens(query)
    const normCwd = (cwd ?? '').replace(/\\/g, '/').toLowerCase()
    const scored: Array<{ scene: SceneRecord; score: number }> = []

    for (const scene of candidates) {
      if (scene.id === 'scene:general') continue
      let score = 0
      if (normCwd && scene.cwdPatterns.some(p => normCwd.includes(p.replace(/\\/g, '/').toLowerCase()))) {
        score += 0.45
      }
      const sTokens = normalizeTokens(`${scene.name} ${scene.triggerSummary} ${scene.toolSignals.join(' ')} ${scene.aliases.join(' ')}`)
      const sim = jaccardSimilarity(qTokens, sTokens)
      score += sim * 1.6
      if (query.toLowerCase().includes(scene.name.toLowerCase())) score += 0.4
      if (score >= 0.22) scored.push({ scene, score })
    }
    scored.sort((a, b) => b.score - a.score)
    const picked = scored.slice(0, limit).map(s => s.scene)
    if (picked.length === 0) {
      const general = this.getScene('scene:general')
      if (general) picked.push(general)
    }
    return picked
  }

  // ==================== 2. 长期记忆管理（Mem0 五态 + Graphiti 时序） ====================

  listMemories(filter: {
    sceneId?: string
    kind?: MemoryKind
    status?: MemoryStatus
    query?: string
    limit?: number
  } = {}): MemoryItemRecord[] {
    const clauses: string[] = []
    const params: Array<string | number> = []
    if (filter.sceneId) { clauses.push('scene_id = ?'); params.push(filter.sceneId) }
    if (filter.kind) { clauses.push('kind = ?'); params.push(filter.kind) }
    clauses.push('status = ?'); params.push(filter.status ?? 'active')
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const limit = Math.max(1, Math.min(filter.limit ?? 40, 200))
    const rows = this.db.prepare(
      `SELECT * FROM memory_items ${where} ORDER BY CASE kind WHEN 'constraint' THEN 0 WHEN 'profile' THEN 1 WHEN 'preference' THEN 2 ELSE 3 END, hit_count DESC, last_used_at DESC LIMIT ?`,
    ).all(...params, limit * 2) as SqlRow[]

    let items = rows.map(row => this.rowToMemory(row))
    if (filter.query && filter.query.trim().length > 0) {
      const qTokens = normalizeTokens(filter.query)
      items = items
        .map(item => {
          const lexical = jaccardSimilarity(qTokens, normalizeTokens(`${item.summary} ${item.detail}`))
          const weighted = lexical * (0.65 + 0.35 * item.effectiveConfidence)
          return { item, lexical, weighted }
        })
        .filter(x => x.lexical > 0.05 || itemMatchesSubstring(x.item, filter.query!))
        .sort((a, b) => b.weighted - a.weighted || b.item.effectiveConfidence - a.item.effectiveConfidence)
        .map(x => x.item)
    }
    return items.slice(0, limit)
  }

  /** 命中召回时强化续命：刷新 last_used_at 并递增 hit_count，拉长艾宾浩斯半衰期。 */
  touchMemories(ids: readonly string[]): void {
    if (ids.length === 0) return
    const ts = nowIso()
    const stmt = this.db.prepare('UPDATE memory_items SET hit_count = hit_count + 1, last_used_at = ? WHERE id = ? AND status = \'active\'')
    for (const id of ids) stmt.run(ts, id)
  }

  /** 写入或智能合并记忆（同义判重提权，冲突则 supersede 旧条） */
  saveMemory(input: {
    sceneId?: string
    kind: MemoryKind
    summary: string
    detail?: string
    confidence?: number
    sourceSessionId?: string
    supersedeId?: string
  }): { action: 'added' | 'updated' | 'superseded'; item: MemoryItemRecord } {
    const ts = nowIso()
    const sceneId = input.sceneId ?? 'scene:general'
    const summary = input.summary.trim().slice(0, 120)
    const detail = (input.detail ?? '').trim().slice(0, 4000)
    const confidence = Math.max(0.1, Math.min(1, input.confidence ?? 0.75))

    // 1. 若明确替代旧记忆，标记旧条 superseded（Graphiti 时序替代）
    if (input.supersedeId) {
      const newId = `mem_${randomUUID().replace(/-/g, '').slice(0, 12)}`
      this.db.prepare(`
        INSERT INTO memory_items (id, scene_id, kind, summary, detail, confidence, hit_count, status, source_session_id, last_used_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 1, 'active', ?, ?, ?)
      `).run(newId, sceneId, input.kind, summary, detail, confidence, input.sourceSessionId ?? null, ts, ts)
      this.db.prepare("UPDATE memory_items SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?")
        .run(newId, ts, input.supersedeId)
      return { action: 'superseded', item: this.getMemory(newId)! }
    }

    // 2. 同场景同类型语义判重（Mem0 UPDATE 归并）
    const existing = this.listMemories({ sceneId, kind: input.kind, status: 'active', limit: 60 })
    const inTokens = normalizeTokens(summary)
    for (const candidate of existing) {
      const sim = jaccardSimilarity(inTokens, normalizeTokens(candidate.summary))
      if (sim >= 0.72 || candidate.summary === summary) {
        const nextDetail = detail.length > candidate.detail.length ? detail : candidate.detail
        const nextConf = Math.min(1, Math.max(candidate.confidence, confidence) + 0.05)
        this.db.prepare(`
          UPDATE memory_items
          SET summary = ?, detail = ?, confidence = ?, hit_count = hit_count + 1, last_used_at = ?, updated_at = ?
          WHERE id = ?
        `).run(summary.length >= candidate.summary.length ? summary : candidate.summary, nextDetail, nextConf, ts, ts, candidate.id)
        return { action: 'updated', item: this.getMemory(candidate.id)! }
      }
    }

    // 3. 新增
    const id = `mem_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    this.db.prepare(`
      INSERT INTO memory_items (id, scene_id, kind, summary, detail, confidence, hit_count, status, source_session_id, last_used_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, 'active', ?, ?, ?)
    `).run(id, sceneId, input.kind, summary, detail, confidence, input.sourceSessionId ?? null, ts, ts)
    return { action: 'added', item: this.getMemory(id)! }
  }

  getMemory(id: string): MemoryItemRecord | undefined {
    const row = this.db.prepare('SELECT * FROM memory_items WHERE id = ?').get(id) as SqlRow | undefined
    return row ? this.rowToMemory(row) : undefined
  }

  // ==================== 3. KV Cache 零破坏：L0 会话级冻结快照 & L1 专家包 ====================

  /**
   * 为指定 sessionId 生成并持久化冻结 L0 场景路由表。
   * 同一会话后续所有轮次直接返回字节级完全一致的快照，确保 DSH Prompt Cache 100% 命中。
   */
  getOrFreezeSessionL0(sessionId: string, baseCatalogText: string): string {
    const cached = this.l0Cache.get(sessionId)
    if (cached !== undefined) return cached

    const row = this.db.prepare('SELECT l0_text FROM session_prompt_snapshots WHERE session_id = ?').get(sessionId) as SqlRow | undefined
    if (row && typeof row.l0_text === 'string' && row.l0_text.length > 0) {
      this.l0Cache.set(sessionId, row.l0_text)
      return row.l0_text
    }

    const frozen = this.renderDeterministicL0(baseCatalogText)
    const activeIds = this.listScenes({ includeDormant: false }).map(s => s.id)
    this.db.prepare(`
      INSERT OR IGNORE INTO session_prompt_snapshots (session_id, l0_text, active_scenes_json, created_at)
      VALUES (?, ?, ?, ?)
    `).run(sessionId, frozen, JSON.stringify(activeIds), nowIso())
    this.l0Cache.set(sessionId, frozen)
    return frozen
  }

  /** 构建极简确定性、无时间戳的 L0 导航提示（几十字符工具说明 + 全部知识库一行 L0） */
  renderDeterministicL0(baseCatalogText: string): string {
    const scenes = this.listScenes({ includeDormant: false })
      .sort((a, b) => a.id.localeCompare(b.id))
      .slice(0, MAX_ACTIVE_SCENES)

    const globalConstraints = this.listMemories({ sceneId: 'scene:general', kind: 'constraint', limit: 3 })
      .sort((a, b) => a.id.localeCompare(b.id))
      .slice(0, 3)

    const lines: string[] = [
      '## 知识库（L0）',
      '查知识调用 `knowledge` 工具：优先 `wiki_search`（`mode="index"` 看目录或关键词查）→ `wiki_read` / `wiki_graph`，需原文再 `knowledge_search` / `doc_read`；高价值结论可用 `wiki_save_answer` 沉淀。',
    ]
    if (globalConstraints.length > 0) {
      lines.push(`全局约束：${globalConstraints.map(m => m.summary).join('；')}`)
    }
    if (baseCatalogText.trim().length > 0) {
      lines.push(baseCatalogText.trim())
    }
    if (scenes.length > 0) {
      lines.push(`场景专家：${scenes.map(s => `${s.name}(${s.id})`).join('、')}（按需调 \`knowledge_activate_expert\`）。`)
    }
    return lines.join('\n')
  }

  /** 组装单个专家的 L1 上岗简报（硬限槽位，控制 ≤ 450 Tokens） */
  buildExpertL1Brief(
    scene: SceneRecord,
    wikiSummaries: ReadonlyArray<{ slug: string; title: string; summary: string }>,
    skillNames: ReadonlyArray<{ name: string; description: string }>,
    linkedDocs: ReadonlyArray<{ entryId: string; title: string; sourcePath: string }>,
  ): string {
    const memories = this.listMemories({ sceneId: scene.id, status: 'active', limit: MAX_L1_MEMORY_ITEMS })
    const lines: string[] = [`### 专家 \`${scene.expertId}\`（${scene.name} · \`${scene.id}\`）`]
    if (memories.length > 0) {
      lines.push('- **专属记忆与红线**：')
      for (const m of memories) lines.push(`  - [${m.id} | ${m.kind}] ${m.summary}`)
    }
    if (wikiSummaries.length > 0) {
      lines.push('- **核心 Wiki 摘要**（可用 `knowledge_wiki_read` 展开）：')
      for (const w of wikiSummaries.slice(0, MAX_L1_WIKI_ITEMS)) {
        lines.push(`  - \`wiki:${w.slug}\`（${w.title}）：${w.summary.slice(0, 90)}`)
      }
    }
    if (linkedDocs.length > 0) {
      lines.push('- **关联外链/参考文档**：')
      for (const d of linkedDocs.slice(0, MAX_L1_DOC_ITEMS)) {
        lines.push(`  - \`doc:${d.entryId}\` ${d.title}（路径：${d.sourcePath}）`)
      }
    }
    if (skillNames.length > 0) {
      lines.push('- **专属 Skill**（按需用 `knowledge_skill_read` 加载）：')
      for (const s of skillNames.slice(0, MAX_L1_SKILL_ITEMS)) {
        lines.push(`  - \`${s.name}\`：${s.description.slice(0, 80)}`)
      }
    }
    return lines.join('\n')
  }

  // ==================== 4. Sleep-Dream 自动合并与反熵增沉淀 ====================

  runSleepConsolidation(policyInput?: Partial<ForgettingPolicy>): SleepConsolidationReport {
    const ts = nowIso()
    const policy = sanitizeForgettingPolicy(policyInput ?? DEFAULT_FORGETTING_POLICY)
    // 1) 基于时间衰减动态置信度的艾宾浩斯自动遗忘：非红线记忆跌破阈值自动软归档
    let archivedMemories = 0
    if (policy.enabled) {
      const activeMems = this.db.prepare("SELECT * FROM memory_items WHERE status = 'active' AND kind IN ('episodic', 'preference')").all() as SqlRow[]
      const archiveStmt = this.db.prepare("UPDATE memory_items SET status = 'archived', updated_at = ? WHERE id = ?")
      for (const row of activeMems) {
        const evaluated = computeTimeConfidence({
          baseConfidence: Number(row.confidence ?? 0.7),
          lastUsedAt: String(row.last_used_at ?? row.updated_at ?? ts),
          hitCount: Number(row.hit_count ?? 1),
          kind: String(row.kind) as MemoryKind,
          policy,
        })
        if (evaluated.shouldForget) {
          archiveStmt.run(ts, String(row.id))
          archivedMemories += 1
        }
      }
    }

    // 2) 检查 proto 候选场景是否达到晋升门槛（hitCount >= 3）
    const promotedScenes: string[] = []
    const protos = this.db.prepare("SELECT * FROM knowledge_scenes WHERE status = 'proto' AND hit_count >= 3").all() as SqlRow[]
    for (const row of protos) {
      const scene = this.rowToScene(row)
      this.db.prepare("UPDATE knowledge_scenes SET status = 'active', updated_at = ? WHERE id = ?").run(ts, scene.id)
      promotedScenes.push(scene.id)
    }

    // 3) 检查活跃场景是否存在高度重叠（Jaccard >= 0.72），自动合并
    const mergedScenes: Array<{ from: string; into: string }> = []
    const active = this.listScenes({ includeDormant: false }).filter(s => !s.pinned && s.id !== 'scene:general')
    const mergedSet = new Set<string>()
    for (let i = 0; i < active.length; i += 1) {
      const a = active[i]!
      if (mergedSet.has(a.id)) continue
      const tokensA = normalizeTokens(`${a.name} ${a.triggerSummary} ${a.toolSignals.join(' ')}`)
      for (let j = i + 1; j < active.length; j += 1) {
        const b = active[j]!
        if (mergedSet.has(b.id)) continue
        const tokensB = normalizeTokens(`${b.name} ${b.triggerSummary} ${b.toolSignals.join(' ')}`)
        if (jaccardSimilarity(tokensA, tokensB) >= 0.72) {
          const [keeper, donor] = a.hitCount >= b.hitCount ? [a, b] : [b, a]
          this.mergeScenes(donor.id, keeper.id)
          mergedSet.add(donor.id)
          mergedScenes.push({ from: donor.id, into: keeper.id })
        }
      }
    }

    // 4) 强制执行 L0 活跃场景数量上限（≤10）
    const dormantScenes = this.enforceActiveSceneBudget(MAX_ACTIVE_SCENES)

    return {
      archivedMemories,
      dormantScenes,
      mergedScenes,
      promotedScenes,
      refreshedBriefs: this.listScenes({ includeDormant: false }).length,
    }
  }

  // ==================== 5. 会话知识调用链 DAG 记录与查询 ====================

  recordDagNode(input: {
    sessionId: string
    nodeId: string
    turn?: number
    step?: number
    nodeKind: DagNodeKind
    label: string
    refId?: string
    meta?: Record<string, unknown>
  }): void {
    const ts = nowIso()
    this.db.prepare(`
      INSERT INTO session_knowledge_dag_nodes (
        session_id, node_id, turn, step, node_kind, label, ref_id, meta_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id, node_id) DO UPDATE SET
        label = excluded.label,
        meta_json = excluded.meta_json
    `).run(
      input.sessionId,
      input.nodeId,
      input.turn ?? 1,
      input.step ?? 1,
      input.nodeKind,
      input.label.slice(0, 160),
      input.refId ?? null,
      JSON.stringify(input.meta ?? {}),
      ts,
    )
  }

  recordDagEdge(input: {
    sessionId: string
    fromNodeId: string
    toNodeId: string
    relation: string
    turn?: number
  }): void {
    if (input.fromNodeId === input.toNodeId) return
    this.db.prepare(`
      INSERT OR IGNORE INTO session_knowledge_dag_edges (
        session_id, from_node_id, to_node_id, relation, turn, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(input.sessionId, input.fromNodeId, input.toNodeId, input.relation, input.turn ?? 1, nowIso())
  }

  listDagSessions(limit = 30): Array<{ sessionId: string; nodeCount: number; edgeCount: number; updatedAt: string }> {
    const rows = this.db.prepare(`
      SELECT n.session_id,
             COUNT(DISTINCT n.node_id) AS node_count,
             (SELECT COUNT(*) FROM session_knowledge_dag_edges e WHERE e.session_id = n.session_id) AS edge_count,
             MAX(n.created_at) AS updated_at
      FROM session_knowledge_dag_nodes n
      GROUP BY n.session_id
      ORDER BY updated_at DESC
      LIMIT ?
    `).all(Math.max(1, Math.min(limit, 100))) as SqlRow[]
    return rows.map(r => ({
      sessionId: String(r.session_id),
      nodeCount: Number(r.node_count ?? 0),
      edgeCount: Number(r.edge_count ?? 0),
      updatedAt: String(r.updated_at ?? ''),
    }))
  }

  getSessionDag(sessionId: string): SessionDagGraph {
    const nodeRows = this.db.prepare(
      'SELECT * FROM session_knowledge_dag_nodes WHERE session_id = ? ORDER BY turn ASC, step ASC, created_at ASC',
    ).all(sessionId) as SqlRow[]
    const edgeRows = this.db.prepare(
      'SELECT * FROM session_knowledge_dag_edges WHERE session_id = ? ORDER BY turn ASC, created_at ASC',
    ).all(sessionId) as SqlRow[]

    const nodes: DagNodeRecord[] = nodeRows.map(r => ({
      sessionId: String(r.session_id),
      nodeId: String(r.node_id),
      turn: Number(r.turn ?? 1),
      step: Number(r.step ?? 1),
      nodeKind: String(r.node_kind) as DagNodeKind,
      label: String(r.label),
      ...(typeof r.ref_id === 'string' ? { refId: r.ref_id } : {}),
      meta: parseMeta(r.meta_json),
      createdAt: String(r.created_at),
    }))
    const edges: DagEdgeRecord[] = edgeRows.map(r => ({
      sessionId: String(r.session_id),
      fromNodeId: String(r.from_node_id),
      toNodeId: String(r.to_node_id),
      relation: String(r.relation),
      turn: Number(r.turn ?? 1),
      createdAt: String(r.created_at),
    }))

    return {
      sessionId,
      nodes,
      edges,
      summary: {
        nodeCount: nodes.length,
        edgeCount: edges.length,
        scenes: nodes.filter(n => n.nodeKind === 'scene').map(n => n.label),
        experts: nodes.filter(n => n.nodeKind === 'expert').map(n => n.label),
        memories: nodes.filter(n => n.nodeKind === 'memory').length,
        wikis: nodes.filter(n => n.nodeKind === 'wiki').length,
        documents: nodes.filter(n => n.nodeKind === 'document').length,
        skills: nodes.filter(n => n.nodeKind === 'skill').length,
      },
    }
  }

  /** 保存一次成功的检索引用快照（供对话侧边栏展示引用与关系结构）。 */
  recordRetrievalSnapshot(sessionId: string, snapshot: RetrievalSnapshot): void {
    const timestamp = nowIso()
    const nodeId = `retrieval:${sessionId}:${snapshot.callId}`
    const label = `检索引用 · ${snapshot.tool}「${snapshot.query.replace(/\s+/gu, ' ').slice(0, 48)}」`
    this.db.prepare(`
      INSERT INTO session_knowledge_dag_nodes (
        session_id, node_id, turn, step, node_kind, label, ref_id, meta_json, created_at
      ) VALUES (?, ?, ?, ?, 'tool', ?, ?, ?, ?)
      ON CONFLICT(session_id, node_id) DO UPDATE SET
        label = excluded.label, meta_json = excluded.meta_json, created_at = excluded.created_at
    `).run(
      sessionId,
      nodeId,
      1,
      0,
      label.slice(0, 160),
      snapshot.callId,
      JSON.stringify({ retrieval: snapshot }),
      timestamp,
    )
  }

  /** 某会话最近的成功检索快照（最新在前）。 */
  listRetrievalSnapshots(sessionId: string, limit = 5): RetrievalSnapshot[] {
    const rows = this.db.prepare(`
      SELECT meta_json FROM session_knowledge_dag_nodes
      WHERE session_id = ? AND node_kind = 'tool'
        AND json_extract(meta_json, '$.retrieval.callId') IS NOT NULL
      ORDER BY created_at DESC, rowid DESC LIMIT ?
    `).all(sessionId, Math.max(1, Math.min(limit, 20))) as SqlRow[]
    const snapshots: RetrievalSnapshot[] = []
    for (const row of rows) {
      try {
        const meta = JSON.parse(String(row.meta_json ?? '{}')) as { retrieval?: unknown }
        const snapshot = meta.retrieval
        if (snapshot !== null && typeof snapshot === 'object'
          && typeof (snapshot as { callId?: unknown }).callId === 'string'
          && Array.isArray((snapshot as { references?: unknown }).references)) {
          snapshots.push(snapshot as RetrievalSnapshot)
        }
      } catch { /* ignore malformed old rows */ }
    }
    return snapshots
  }

  // ==================== 内部行转换 ====================

  private rowToScene(row: SqlRow): SceneRecord {
    const hitCount = Number(row.hit_count ?? 0)
    const lastHitAt = String(row.last_hit_at ?? nowIso())
    const pinned = Number(row.pinned ?? 0) === 1
    return {
      id: String(row.id),
      expertId: String(row.expert_id),
      name: String(row.name),
      triggerSummary: String(row.trigger_summary ?? ''),
      schemaMd: String(row.schema_md ?? ''),
      aliases: parseStringArray(row.aliases_json),
      cwdPatterns: parseStringArray(row.cwd_patterns_json),
      toolSignals: parseStringArray(row.tool_signals_json),
      l1BriefMd: String(row.l1_brief_md ?? ''),
      status: String(row.status ?? 'active') as SceneStatus,
      pinned,
      hitCount,
      lastHitAt,
      ...(typeof row.merged_into === 'string' && row.merged_into.length > 0 ? { mergedInto: row.merged_into } : {}),
      updatedAt: String(row.updated_at ?? lastHitAt),
      vitality: computeVitality(hitCount, lastHitAt, pinned),
    }
  }

  private rowToMemory(row: SqlRow, policy?: Partial<ForgettingPolicy>): MemoryItemRecord {
    const kind = String(row.kind) as MemoryKind
    const confidence = Number(row.confidence ?? 0.7)
    const hitCount = Number(row.hit_count ?? 1)
    const lastUsedAt = String(row.last_used_at)
    const decayed = computeTimeConfidence({
      baseConfidence: confidence,
      lastUsedAt,
      hitCount,
      kind,
      ...(policy ? { policy } : {}),
    })
    return {
      id: String(row.id),
      sceneId: String(row.scene_id ?? 'scene:general'),
      kind,
      summary: String(row.summary),
      detail: String(row.detail ?? ''),
      confidence,
      effectiveConfidence: decayed.effectiveConfidence,
      ageDays: decayed.ageDays,
      freshness: decayed.freshness,
      hitCount,
      status: String(row.status ?? 'active') as MemoryStatus,
      ...(typeof row.superseded_by === 'string' ? { supersededBy: row.superseded_by } : {}),
      ...(typeof row.source_session_id === 'string' ? { sourceSessionId: row.source_session_id } : {}),
      lastUsedAt,
      updatedAt: String(row.updated_at),
    }
  }
}

function itemMatchesSubstring(item: MemoryItemRecord, query: string): boolean {
  const needle = query.trim().toLowerCase()
  return item.summary.toLowerCase().includes(needle) || item.detail.toLowerCase().includes(needle)
}
