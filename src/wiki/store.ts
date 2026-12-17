/**
 * Wiki 存储：pages / revisions / ingest runs。
 *
 * 设计要点：
 *  · 页面状态只有 done / partial / needs_review，**没有"隐式成功"**；
 *  · 每次写入都留一个 revision（可回滚），并记录 change_kind；
 *  · 入库任务用 (document_hash, pipeline_version, prompt_hash) 做幂等，重复入库直接跳过；
 *  · Wiki 失败只影响 wiki 状态，不影响文档本身可检索。
 */
import type { DatabaseSync } from 'node:sqlite'
import { wikiTokens } from './search.js'
import type { WikiDraft, WikiIssue, WikiStatus } from './compile.js'

type Row = Record<string, unknown>

export interface WikiPageRecord {
  slug: string
  kbId: string
  title: string
  summary: string
  contentMd: string
  citationsJson: string
  status: WikiStatus
  reason: string
  pipelineVersion: number
  promptHash: string
  updatedAt: string
}

export type IngestRunStatus = 'queued' | 'running' | 'done' | 'partial' | 'failed' | 'skipped'

export interface IngestRunRecord {
  id: string
  kbId: string
  documentId: string
  status: IngestRunStatus
  reason: string
  pages: number
  tokensEst: number
  startedAt: string
  finishedAt: string | null
}

export class WikiStore {
  constructor(private readonly db: DatabaseSync, private readonly now: () => Date = () => new Date()) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS wiki_pages (
        slug TEXT PRIMARY KEY,
        kb_id TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        content_md TEXT NOT NULL,
        citations_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        pipeline_version INTEGER NOT NULL,
        prompt_hash TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS wiki_pages_kb ON wiki_pages(kb_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS wiki_revisions (
        slug TEXT NOT NULL,
        version INTEGER NOT NULL,
        content_md TEXT NOT NULL,
        change_kind TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (slug, version)
      );
      CREATE TABLE IF NOT EXISTS wiki_ingest_runs (
        id TEXT PRIMARY KEY,
        kb_id TEXT NOT NULL,
        document_id TEXT NOT NULL,
        status TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        pages INTEGER NOT NULL DEFAULT 0,
        tokens_est INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS wiki_ingest_once ON wiki_ingest_runs(kb_id, document_id, status)
        WHERE status IN ('done','partial','skipped');
      CREATE VIRTUAL TABLE IF NOT EXISTS wiki_pages_fts USING fts5(
        slug UNINDEXED,
        kb_id UNINDEXED,
        title_tokens,
        summary_tokens,
        body_tokens,
        tokenize = 'unicode61'
      );
    `)
    this.ensureSearchIndex()
  }

  private ensureSearchIndex(): void {
    const pages = Number((this.db.prepare('SELECT COUNT(*) AS n FROM wiki_pages').get() as Row | undefined)?.n ?? 0)
    const indexed = Number((this.db.prepare('SELECT COUNT(*) AS n FROM wiki_pages_fts').get() as Row | undefined)?.n ?? 0)
    if (pages === indexed) return
    this.db.exec('DELETE FROM wiki_pages_fts')
    for (const page of this.listAllPages()) this.indexPage(page.slug, page.kbId, page.title, page.summary, page.contentMd)
  }

  private indexPage(slug: string, kbId: string, title: string, summary: string, body: string): void {
    this.db.prepare('DELETE FROM wiki_pages_fts WHERE slug=?').run(slug)
    this.db.prepare('INSERT INTO wiki_pages_fts(slug,kb_id,title_tokens,summary_tokens,body_tokens) VALUES(?,?,?,?,?)')
      .run(slug, kbId, wikiTokens(title).join(' '), wikiTokens(summary).join(' '), wikiTokens(body).join(' '))
  }

  /** FTS 只负责缩小候选集；最终打分仍由 wiki/search.ts 的加权规则完成。 */
  searchSlugs(query: string, kbIds: readonly string[], limit = 30): string[] {
    const tokens = wikiTokens(query)
    if (tokens.length === 0) return []
    const match = tokens.map(token => `"${token.replace(/"/g, '""')}"`).join(' OR ')
    const ids = [...new Set(kbIds.filter(Boolean))]
    const sql = ids.length === 0
      ? 'SELECT slug FROM wiki_pages_fts WHERE wiki_pages_fts MATCH ? ORDER BY bm25(wiki_pages_fts) LIMIT ?'
      : `SELECT slug FROM wiki_pages_fts WHERE wiki_pages_fts MATCH ? AND kb_id IN (${ids.map(() => '?').join(',')}) ORDER BY bm25(wiki_pages_fts) LIMIT ?`
    try {
      const rows = (ids.length === 0
        ? this.db.prepare(sql).all(match, limit)
        : this.db.prepare(sql).all(match, ...ids, limit)) as Row[]
      return rows.map(row => String(row.slug ?? '')).filter(Boolean)
    } catch {
      return []
    }
  }

  /** 幂等检查：同一 (kb, document, key) 已 done/partial 就不再跑 */
  findRun(kbId: string, documentId: string): IngestRunRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM wiki_ingest_runs WHERE kb_id=? AND document_id=? AND status IN ('done','partial','skipped')
         ORDER BY started_at DESC LIMIT 1`,
      )
      .get(kbId, documentId) as Row | undefined
    return row ? toRun(row) : undefined
  }

  beginRun(input: { id: string; kbId: string; documentId: string }): IngestRunRecord {
    const startedAt = this.now().toISOString()
    this.db
      .prepare(
        `INSERT INTO wiki_ingest_runs (id, kb_id, document_id, status, reason, pages, tokens_est, started_at, finished_at)
         VALUES (?, ?, ?, 'running', '', 0, 0, ?, NULL)
         ON CONFLICT(id) DO UPDATE SET status='running', started_at=excluded.started_at`,
      )
      .run(input.id, input.kbId, input.documentId, startedAt)
    return { id: input.id, kbId: input.kbId, documentId: input.documentId, status: 'running', reason: '', pages: 0, tokensEst: 0, startedAt, finishedAt: null }
  }

  finishRun(input: { id: string; status: IngestRunStatus; reason?: string; pages?: number; tokensEst?: number }): void {
    this.db
      .prepare('UPDATE wiki_ingest_runs SET status=?, reason=?, pages=?, tokens_est=?, finished_at=? WHERE id=?')
      .run(input.status, (input.reason ?? '').slice(0, 300), input.pages ?? 0, input.tokensEst ?? 0, this.now().toISOString(), input.id)
  }

  listRuns(kbId: string, limit = 20): IngestRunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM wiki_ingest_runs WHERE kb_id=? ORDER BY started_at DESC LIMIT ?')
      .all(kbId, limit) as Row[]
    return rows.map(toRun)
  }

  /** 写入/更新一页：总是留 revision；返回写入后的版本号 */
  upsertPage(input: {
    draft: WikiDraft
    kbId: string
    status: WikiStatus
    issues: readonly WikiIssue[]
    pipelineVersion: number
    promptHash: string
    changeKind?: 'ingest' | 'merge' | 'manual'
    /** 若提供已校验的完整 Markdown（含 frontmatter type/category/sources/related/tags），直接保留落库避免丢元数据 */
    rawContentMd?: string
    /** 可选页面元信息（未提供 rawContentMd 时写入 frontmatter） */
    meta?: { type?: string; category?: string; sources?: string[]; related?: string[]; tags?: string[] }
  }): { version: number } {
    const contentMd = typeof input.rawContentMd === 'string' && input.rawContentMd.trim().length > 0
      ? input.rawContentMd
      : renderForStore(input.draft, input.meta)
    const citations = input.draft.sections.flatMap((s) => s.citations)
    const reason = input.issues.map((i) => i.code + (i.section ? `(${i.section})` : '')).join('; ').slice(0, 300)
    const nowIso = this.now().toISOString()

    const existing = this.db.prepare('SELECT slug FROM wiki_pages WHERE slug=?').get(input.draft.slug) as Row | undefined
    this.db
      .prepare(
        `INSERT INTO wiki_pages (slug, kb_id, title, summary, content_md, citations_json, status, reason, pipeline_version, prompt_hash, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(slug) DO UPDATE SET
           title=excluded.title, summary=excluded.summary, content_md=excluded.content_md,
           citations_json=excluded.citations_json, status=excluded.status, reason=excluded.reason,
           pipeline_version=excluded.pipeline_version, prompt_hash=excluded.prompt_hash, updated_at=excluded.updated_at`,
      )
      .run(
        input.draft.slug,
        input.kbId,
        input.draft.title,
        input.draft.summary,
        contentMd,
        JSON.stringify(Array.from(new Set(citations))),
        input.status,
        reason,
        input.pipelineVersion,
        input.promptHash,
        nowIso,
      )

    const last = this.db.prepare('SELECT MAX(version) AS v FROM wiki_revisions WHERE slug=?').get(input.draft.slug) as Row | undefined
    const version = Number(last?.v ?? 0) + 1
    this.db
      .prepare('INSERT INTO wiki_revisions (slug, version, content_md, change_kind, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(input.draft.slug, version, contentMd, input.changeKind ?? (existing ? 'merge' : 'ingest'), nowIso)
    this.indexPage(input.draft.slug, input.kbId, input.draft.title, input.draft.summary, contentMd)
    return { version }
  }

  getPage(slug: string): WikiPageRecord | undefined {
    const row = this.db.prepare('SELECT * FROM wiki_pages WHERE slug=?').get(slug) as Row | undefined
    return row ? toPage(row) : undefined
  }

  listPages(kbId: string, limit = 200): WikiPageRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM wiki_pages WHERE kb_id=? ORDER BY updated_at DESC LIMIT ?')
      .all(kbId, limit) as Row[]
    return rows.map(toPage)
  }

  /** 全库页面（索引与健康检查使用，跨知识库） */
  listAllPages(limit = 5000): WikiPageRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM wiki_pages ORDER BY kb_id, title LIMIT ?')
      .all(limit) as Row[]
    return rows.map(toPage)
  }

  listSlugs(kbId: string): string[] {
    const rows = this.db.prepare('SELECT slug FROM wiki_pages WHERE kb_id=?').all(kbId) as Row[]
    return rows.map((r) => String(r.slug ?? ''))
  }

  /** 直接更新页面正文并写入 revision 历史（支持回滚，适用于一键修复与手动编辑）。 */
  patchPageContent(slug: string, contentMd: string, changeKind = 'lint-fix'): boolean {
    const now = this.now().toISOString()
    const changed = this.db
      .prepare('UPDATE wiki_pages SET content_md=?, updated_at=? WHERE slug=?')
      .run(contentMd, now, slug)
    if (Number(changed.changes) === 0) return false
    const page = this.getPage(slug)
    if (page !== undefined) this.indexPage(page.slug, page.kbId, page.title, page.summary, page.contentMd)
    const last = this.db.prepare('SELECT MAX(version) AS v FROM wiki_revisions WHERE slug=?').get(slug) as Row | undefined
    this.db
      .prepare('INSERT INTO wiki_revisions (slug, version, content_md, change_kind, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(slug, Number(last?.v ?? 0) + 1, contentMd, changeKind, now)
    return true
  }

  /** 批量删除指定 slug 的 Wiki 页面（含 FTS 索引清理）。 */
  deletePages(slugs: readonly string[]): number {
    if (slugs.length === 0) return 0
    const unique = [...new Set(slugs.map((s) => s.trim()).filter(Boolean))]
    if (unique.length === 0) return 0
    const delPage = this.db.prepare('DELETE FROM wiki_pages WHERE slug=?')
    const delFts = this.db.prepare('DELETE FROM wiki_pages_fts WHERE slug=?')
    let count = 0
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const slug of unique) {
        const res = delPage.run(slug)
        if (Number(res.changes ?? 0) > 0) count += 1
        try { delFts.run(slug) } catch { /* fts optional */ }
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return count
  }

  /** 回滚到指定版本（保留历史，不回删） */
  rollback(slug: string, version: number): boolean {
    const row = this.db.prepare('SELECT content_md FROM wiki_revisions WHERE slug=? AND version=?').get(slug, version) as Row | undefined
    if (!row) return false
    const changed = this.db
      .prepare('UPDATE wiki_pages SET content_md=?, updated_at=? WHERE slug=?')
      .run(String(row.content_md ?? ''), this.now().toISOString(), slug)
    if (Number(changed.changes) === 0) return false
    const page = this.getPage(slug)
    if (page !== undefined) this.indexPage(page.slug, page.kbId, page.title, page.summary, page.contentMd)
    const last = this.db.prepare('SELECT MAX(version) AS v FROM wiki_revisions WHERE slug=?').get(slug) as Row | undefined
    this.db
      .prepare('INSERT INTO wiki_revisions (slug, version, content_md, change_kind, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(slug, Number(last?.v ?? 0) + 1, String(row.content_md ?? ''), 'rollback', this.now().toISOString())
    return true
  }

  revisions(slug: string): { version: number; changeKind: string; createdAt: string }[] {
    const rows = this.db
      .prepare('SELECT version, change_kind, created_at FROM wiki_revisions WHERE slug=? ORDER BY version DESC')
      .all(slug) as Row[]
    return rows.map((r) => ({ version: Number(r.version ?? 0), changeKind: String(r.change_kind ?? ''), createdAt: String(r.created_at ?? '') }))
  }
}

function renderForStore(
  draft: WikiDraft,
  meta?: { type?: string; category?: string; sources?: string[]; related?: string[]; tags?: string[] },
): string {
  const fmLines = ['---', `title: ${draft.title}`]
  if (draft.summary) fmLines.push(`summary: ${draft.summary}`)
  if (meta?.type) fmLines.push(`type: ${meta.type}`)
  if (meta?.category) fmLines.push(`category: ${meta.category}`)
  const links = [...new Set([...draft.links, ...(meta?.related ?? [])])]
  if (links.length > 0) fmLines.push(`links: [${links.join(', ')}]`)
  if (meta?.sources && meta.sources.length > 0) fmLines.push(`sources: [${meta.sources.join(', ')}]`)
  if (meta?.tags && meta.tags.length > 0) fmLines.push(`tags: [${meta.tags.join(', ')}]`)
  fmLines.push('---', '')
  const body = draft.sections.map((s) => {
    const refs = s.citations.map((id) => `[c:${id}]`).join(' ')
    return `## ${s.heading}\n\n${s.body}${refs ? `\n\n${refs}` : ''}`
  })
  return `${fmLines.join('\n')}# ${draft.title}\n\n${draft.summary}\n\n${body.join('\n\n')}\n`
}

function toPage(row: Row): WikiPageRecord {
  return {
    slug: String(row.slug ?? ''),
    kbId: String(row.kb_id ?? ''),
    title: String(row.title ?? ''),
    summary: String(row.summary ?? ''),
    contentMd: String(row.content_md ?? ''),
    citationsJson: String(row.citations_json ?? '[]'),
    status: (String(row.status ?? 'partial') as WikiStatus),
    reason: String(row.reason ?? ''),
    pipelineVersion: Number(row.pipeline_version ?? 0),
    promptHash: String(row.prompt_hash ?? ''),
    updatedAt: String(row.updated_at ?? ''),
  }
}

function toRun(row: Row): IngestRunRecord {
  return {
    id: String(row.id ?? ''),
    kbId: String(row.kb_id ?? ''),
    documentId: String(row.document_id ?? ''),
    status: (String(row.status ?? 'queued') as IngestRunStatus),
    reason: String(row.reason ?? ''),
    pages: Number(row.pages ?? 0),
    tokensEst: Number(row.tokens_est ?? 0),
    startedAt: String(row.started_at ?? ''),
    finishedAt: row.finished_at === null || row.finished_at === undefined ? null : String(row.finished_at),
  }
}
