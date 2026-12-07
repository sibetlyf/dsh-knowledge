/**
 * 技能库存储：技能本体 / 版本 / 提案与影响力账本。
 *
 * 与文件系统的关系：DB 是"提案与审核状态"的唯一来源；`~/.dsh/skills/<name>/SKILL.md`
 * 是运行时投影。只有 decision=accept 的版本才允许投影过去（由调用方执行），
 * 这样被拒的提案永远不会污染正在用的技能。
 */
import type { DatabaseSync } from 'node:sqlite'
import type { SkillDoc } from './schema.js'
import { matchesModelScope, renderSkillMarkdown, skillSlug } from './schema.js'

type Row = Record<string, unknown>

export type SkillStatus = 'candidate' | 'active' | 'rejected' | 'deprecated'

export interface SkillRecord {
  name: string
  status: SkillStatus
  version: number
  contentMd: string
  modelScope: string[]
  source: string
  usageCount: number
  updatedAt: string
}

export interface SkillProposalRecord {
  hash: string
  name: string
  action: 'create' | 'update'
  baseVersion: number
  decision: 'accept' | 'pending_review' | 'reject'
  delta: number
  reason: string
  motivatingPatterns: string[]
  linkedDocIds: string[]
  createdAt: string
}

export class SkillStore {
  constructor(private readonly db: DatabaseSync, private readonly now: () => Date = () => new Date()) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS skill_items (
        name TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        version INTEGER NOT NULL,
        content_md TEXT NOT NULL,
        model_scope_json TEXT NOT NULL DEFAULT '["*"]',
        source TEXT NOT NULL DEFAULT '',
        usage_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS skill_revisions (
        name TEXT NOT NULL,
        version INTEGER NOT NULL,
        content_md TEXT NOT NULL,
        change_kind TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (name, version)
      );
      CREATE TABLE IF NOT EXISTS skill_proposals (
        hash TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        action TEXT NOT NULL,
        base_version INTEGER NOT NULL,
        decision TEXT NOT NULL,
        delta REAL NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        motivating_json TEXT NOT NULL DEFAULT '[]',
        linked_docs_json TEXT NOT NULL DEFAULT '[]',
        content_md TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS skill_proposals_name ON skill_proposals(name, created_at DESC);
    `)
  }

  /** 是否提过完全相同的提案（同 name/base/action/内容）—— 避免反复撞同一堵墙 */
  hasProposal(hash: string): boolean {
    const row = this.db.prepare('SELECT 1 AS hit FROM skill_proposals WHERE hash=?').get(hash) as Row | undefined
    return row !== undefined
  }

  get(name: string): SkillRecord | undefined {
    const row = this.db.prepare('SELECT * FROM skill_items WHERE name=?').get(name) as Row | undefined
    return row ? toSkill(row) : undefined
  }

  list(status?: SkillStatus): SkillRecord[] {
    const rows = status
      ? (this.db.prepare('SELECT * FROM skill_items WHERE status=? ORDER BY updated_at DESC').all(status) as Row[])
      : (this.db.prepare('SELECT * FROM skill_items ORDER BY updated_at DESC').all() as Row[])
    return rows.map(toSkill)
  }

  /** 只返回当前模型可用的技能（负迁移防线） */
  listForModel(route: { provider: string; model: string }): SkillRecord[] {
    return this.list('active').filter((skill) => matchesModelScope(skill.modelScope, route))
  }

  /**
   * 落库一个技能版本。
   * status=candidate 时只进候选池；accept 后才由调用方把 active 投影到文件系统。
   */
  save(input: {
    doc: SkillDoc
    status: SkillStatus
    source: string
    changeKind: 'create' | 'update' | 'rollback'
  }): { name: string; version: number } {
    const name = skillSlug(input.doc.frontmatter.name)
    const content = renderSkillMarkdown(input.doc)
    const nowIso = this.now().toISOString()
    const existing = this.get(name)
    const version = (existing?.version ?? 0) + 1
    this.db
      .prepare(
        `INSERT INTO skill_items (name, status, version, content_md, model_scope_json, source, usage_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           status=excluded.status, version=excluded.version, content_md=excluded.content_md,
           model_scope_json=excluded.model_scope_json, source=excluded.source, updated_at=excluded.updated_at`,
      )
      .run(
        name,
        input.status,
        version,
        content,
        JSON.stringify(input.doc.frontmatter.modelScope),
        input.source,
        nowIso,
        nowIso,
      )
    this.db
      .prepare('INSERT INTO skill_revisions (name, version, content_md, change_kind, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(name, version, content, input.changeKind, nowIso)
    return { name, version }
  }

  recordProposal(input: {
    hash: string
    name: string
    action: 'create' | 'update'
    baseVersion: number
    decision: 'accept' | 'pending_review' | 'reject'
    delta: number
    reason: string
    motivatingPatterns?: readonly string[]
    linkedDocIds?: readonly string[]
    contentMd: string
  }): void {
    this.db
      .prepare(
        `INSERT INTO skill_proposals (hash, name, action, base_version, decision, delta, reason, motivating_json, linked_docs_json, content_md, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(hash) DO NOTHING`,
      )
      .run(
        input.hash,
        input.name,
        input.action,
        input.baseVersion,
        input.decision,
        input.delta,
        input.reason.slice(0, 300),
        JSON.stringify(input.motivatingPatterns ?? []),
        JSON.stringify(input.linkedDocIds ?? []),
        input.contentMd,
        this.now().toISOString(),
      )
  }

  proposals(name?: string, limit = 20): SkillProposalRecord[] {
    const rows = name
      ? (this.db.prepare('SELECT * FROM skill_proposals WHERE name=? ORDER BY created_at DESC LIMIT ?').all(name, limit) as Row[])
      : (this.db.prepare('SELECT * FROM skill_proposals ORDER BY created_at DESC LIMIT ?').all(limit) as Row[])
    return rows.map(toProposal)
  }

  /** 使用计数：只有真的被注入并完成任务才算一次 */
  recordUse(name: string): void {
    this.db
      .prepare('UPDATE skill_items SET usage_count=usage_count+1, updated_at=? WHERE name=?')
      .run(this.now().toISOString(), name)
  }

  /** 下线（不删历史，可回滚） */
  deprecate(name: string): boolean {
    const changed = this.db
      .prepare("UPDATE skill_items SET status='deprecated', updated_at=? WHERE name=?")
      .run(this.now().toISOString(), name)
    return Number(changed.changes) > 0
  }

  revisions(name: string): { version: number; changeKind: string; createdAt: string }[] {
    const rows = this.db
      .prepare('SELECT version, change_kind, created_at FROM skill_revisions WHERE name=? ORDER BY version DESC')
      .all(name) as Row[]
    return rows.map((r) => ({ version: Number(r.version ?? 0), changeKind: String(r.change_kind ?? ''), createdAt: String(r.created_at ?? '') }))
  }

  /** 回滚到指定版本：写回内容并留一条 rollback revision */
  rollback(name: string, version: number): boolean {
    const row = this.db.prepare('SELECT content_md FROM skill_revisions WHERE name=? AND version=?').get(name, version) as Row | undefined
    if (!row) return false
    const nowIso = this.now().toISOString()
    const changed = this.db
      .prepare('UPDATE skill_items SET content_md=?, updated_at=? WHERE name=?')
      .run(String(row.content_md ?? ''), nowIso, name)
    if (Number(changed.changes) === 0) return false
    const last = this.db.prepare('SELECT MAX(version) AS v FROM skill_revisions WHERE name=?').get(name) as Row | undefined
    this.db
      .prepare('INSERT INTO skill_revisions (name, version, content_md, change_kind, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(name, Number(last?.v ?? 0) + 1, String(row.content_md ?? ''), 'rollback', nowIso)
    return true
  }
}

function toSkill(row: Row): SkillRecord {
  let scope: string[] = ['*']
  try {
    const parsed: unknown = JSON.parse(String(row.model_scope_json ?? '["*"]'))
    if (Array.isArray(parsed)) scope = parsed.map((v) => String(v))
  } catch {
    scope = ['*']
  }
  return {
    name: String(row.name ?? ''),
    status: (String(row.status ?? 'candidate') as SkillStatus),
    version: Number(row.version ?? 0),
    contentMd: String(row.content_md ?? ''),
    modelScope: scope,
    source: String(row.source ?? ''),
    usageCount: Number(row.usage_count ?? 0),
    updatedAt: String(row.updated_at ?? ''),
  }
}

function toProposal(row: Row): SkillProposalRecord {
  const parseList = (value: unknown): string[] => {
    try {
      const parsed: unknown = JSON.parse(String(value ?? '[]'))
      return Array.isArray(parsed) ? parsed.map((v) => String(v)) : []
    } catch {
      return []
    }
  }
  return {
    hash: String(row.hash ?? ''),
    name: String(row.name ?? ''),
    action: String(row.action ?? 'create') === 'update' ? 'update' : 'create',
    baseVersion: Number(row.base_version ?? 0),
    decision: (String(row.decision ?? 'reject') as SkillProposalRecord['decision']),
    delta: Number(row.delta ?? 0),
    reason: String(row.reason ?? ''),
    motivatingPatterns: parseList(row.motivating_json),
    linkedDocIds: parseList(row.linked_docs_json),
    createdAt: String(row.created_at ?? ''),
  }
}
