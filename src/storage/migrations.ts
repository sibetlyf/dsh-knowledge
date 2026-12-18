import type { DatabaseSync } from 'node:sqlite'
import type { NoteStore } from '../notes/store.js'
import { DEFAULT_KNOWLEDGE_BASE_ID, nowIso } from '../domain.js'
import { WikiStore } from '../wiki/store.js'
import { SkillStore } from '../skills/store.js'
import { CapabilityCache } from '../models/capability.js'

type SqlRow = Record<string, unknown>

/** Versioned upgrades preserve the provider's database and transaction boundaries. */
export function migrateKnowledgeDatabase(db: DatabaseSync, notes: NoteStore): void {
  let version = Number((db.prepare('PRAGMA user_version').get() as SqlRow).user_version ?? 0)
  if (version > 21) throw new Error(`knowledge database schema ${version} is newer than this plugin supports`)
  if (version === 0) db.exec(`
    BEGIN IMMEDIATE;
    CREATE TABLE knowledge_entries (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('preference','fact','decision','procedure','lesson')),
      tags_json TEXT NOT NULL,
      scope_kind TEXT NOT NULL CHECK(scope_kind IN ('global','project')),
      scope_id TEXT,
      confidence REAL NOT NULL CHECK(confidence >= 0 AND confidence <= 1),
      status TEXT NOT NULL CHECK(status IN ('active','archived')),
      version INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      source_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK((scope_kind = 'global' AND scope_id IS NULL) OR (scope_kind = 'project' AND length(scope_id) > 0))
    );
    CREATE INDEX knowledge_entries_scope_status ON knowledge_entries(status, scope_kind, scope_id, updated_at DESC);
    CREATE INDEX knowledge_entries_type ON knowledge_entries(type, status);
    CREATE UNIQUE INDEX knowledge_entries_active_hash ON knowledge_entries(content_hash) WHERE status = 'active';

    CREATE TABLE knowledge_versions (
      id TEXT PRIMARY KEY,
      knowledge_id TEXT NOT NULL REFERENCES knowledge_entries(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      snapshot_json TEXT NOT NULL,
      change_kind TEXT NOT NULL CHECK(change_kind IN ('create','update','archive','restore')),
      created_at TEXT NOT NULL,
      UNIQUE(knowledge_id, version)
    );

    CREATE TABLE knowledge_candidates (
      id TEXT PRIMARY KEY,
      action TEXT NOT NULL CHECK(action IN ('create','update','conflict')),
      target_id TEXT,
      draft_json TEXT NOT NULL,
      reason TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected')),
      source_key TEXT,
      proposal_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      reviewed_at TEXT,
      review_note TEXT
    );
    CREATE UNIQUE INDEX knowledge_candidates_dedupe ON knowledge_candidates(source_key, proposal_hash) WHERE source_key IS NOT NULL;
    CREATE INDEX knowledge_candidates_status ON knowledge_candidates(status, created_at DESC);

    CREATE TABLE extraction_jobs (
      source_key TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK(status IN ('running','completed','failed')),
      attempts INTEGER NOT NULL,
      candidate_count INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE api_tokens (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      permissions_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      revoked_at TEXT
    );

    CREATE VIRTUAL TABLE knowledge_fts USING fts5(
      knowledge_id UNINDEXED,
      title,
      body,
      tags,
      tokenize = 'unicode61 remove_diacritics 2'
    );
    PRAGMA user_version = 1;
    COMMIT;
  `)
  if (version === 0) version = 1
  if (version === 1) db.exec(`
    BEGIN IMMEDIATE;
    CREATE TABLE knowledge_bases (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      default_tags_json TEXT NOT NULL,
      extraction_instructions TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('active','archived')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO knowledge_bases(
      id,name,description,default_tags_json,extraction_instructions,status,created_at,updated_at
    ) VALUES(
      'default','默认知识库','','[]','仅收录可跨会话复用、且与当前挂载范围相关的知识。','active',datetime('now'),datetime('now')
    );
    ALTER TABLE knowledge_entries ADD COLUMN knowledge_base_id TEXT NOT NULL DEFAULT 'default';
    CREATE INDEX knowledge_entries_base_status ON knowledge_entries(knowledge_base_id, status, updated_at DESC);
    CREATE TABLE knowledge_mounts (
      id TEXT PRIMARY KEY,
      target_kind TEXT NOT NULL CHECK(target_kind IN ('project','session')),
      target_id TEXT NOT NULL,
      knowledge_base_id TEXT NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
      enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
      recall_enabled INTEGER NOT NULL CHECK(recall_enabled IN (0,1)),
      write_mode TEXT NOT NULL CHECK(write_mode IN ('none','audit','direct')),
      include_tags_json TEXT NOT NULL,
      exclude_tags_json TEXT NOT NULL,
      extraction_instructions TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(target_kind, target_id, knowledge_base_id)
    );
    CREATE INDEX knowledge_mounts_target ON knowledge_mounts(target_kind, target_id, enabled);
    PRAGMA user_version = 2;
    COMMIT;
  `)
  if (version <= 1) version = 2
  if (version === 2) db.exec(`
    BEGIN IMMEDIATE;
    ALTER TABLE knowledge_bases ADD COLUMN writeback_provider TEXT;
    ALTER TABLE knowledge_bases ADD COLUMN writeback_model TEXT;
    PRAGMA user_version = 3;
    COMMIT;
  `)
  if (version <= 2) version = 3
  if (version === 3) db.exec(`
    BEGIN IMMEDIATE;
    CREATE TABLE knowledge_documents (
      id TEXT PRIMARY KEY,
      knowledge_base_id TEXT NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
      rel_path TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      entry_count INTEGER NOT NULL CHECK(entry_count >= 0),
      content_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(knowledge_base_id, rel_path)
    );
    CREATE INDEX knowledge_documents_base_updated ON knowledge_documents(knowledge_base_id, updated_at DESC);
    PRAGMA user_version = 4;
    COMMIT;
  `)
  if (version <= 3) version = 4
  if (version === 4) db.exec(`
    BEGIN IMMEDIATE;
    CREATE TABLE knowledge_settings (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      writeback_policy TEXT NOT NULL CHECK(writeback_policy IN ('conservative','proactive')),
      updated_at TEXT NOT NULL
    );
    INSERT INTO knowledge_settings(id,writeback_policy,updated_at)
    VALUES(1,'conservative',datetime('now'));
    PRAGMA user_version = 5;
    COMMIT;
  `)
  if (version <= 4) version = 5
  if (version === 5) db.exec('PRAGMA user_version = 6;')
  if (version <= 5) version = 6
  if (version === 6) db.exec(`
    BEGIN IMMEDIATE;
    ALTER TABLE knowledge_entries ADD COLUMN document_state TEXT NOT NULL DEFAULT 'open'
      CHECK(document_state IN ('open','resolved','complete'));
    ALTER TABLE knowledge_entries ADD COLUMN finalized_at TEXT;
    ALTER TABLE knowledge_entries ADD COLUMN finalization_note TEXT;
    ALTER TABLE knowledge_documents ADD COLUMN document_state TEXT NOT NULL DEFAULT 'open'
      CHECK(document_state IN ('open','resolved','complete'));
    ALTER TABLE knowledge_documents ADD COLUMN finalized_at TEXT;
    ALTER TABLE knowledge_documents ADD COLUMN finalization_note TEXT;
    PRAGMA user_version = 7;
    COMMIT;
  `)
  if (version <= 6) version = 7
  if (version === 7) db.exec(`
    BEGIN IMMEDIATE;
    ALTER TABLE knowledge_bases ADD COLUMN writeback_policy TEXT NOT NULL DEFAULT 'conservative'
      CHECK(writeback_policy IN ('conservative','proactive'));
    UPDATE knowledge_bases SET writeback_policy=(SELECT writeback_policy FROM knowledge_settings WHERE id=1);
    PRAGMA user_version = 8;
    COMMIT;
  `)
  if (version <= 7) version = 8
  if (version === 8) db.exec(`
    BEGIN IMMEDIATE;
    ALTER TABLE knowledge_settings ADD COLUMN writeback_provider TEXT;
    ALTER TABLE knowledge_settings ADD COLUMN writeback_model TEXT;
    PRAGMA user_version = 9;
    COMMIT;
  `)
  if (version <= 8) version = 9
  if (version === 9) {
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(`
        CREATE TABLE knowledge_note_references (
          knowledge_id TEXT NOT NULL REFERENCES knowledge_entries(id) ON DELETE CASCADE,
          note_id TEXT NOT NULL,
          source TEXT NOT NULL CHECK(source IN ('user','agent','legacy')),
          source_session_id TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY(knowledge_id, note_id)
        );
        CREATE INDEX knowledge_note_references_note ON knowledge_note_references(note_id, created_at DESC);
      `)
      backfillLegacyNoteReferences(db, notes)
      db.exec('PRAGMA user_version = 10; COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  if (version <= 9) version = 10
  if (version === 10) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const candidateTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='knowledge_candidates'").get()
      const candidateColumns = candidateTable === undefined
        ? []
        : db.prepare('PRAGMA table_info(knowledge_candidates)').all() as SqlRow[]
      if (candidateTable !== undefined && !candidateColumns.some(column => String(column.name) === 'change_json')) {
        db.exec('ALTER TABLE knowledge_candidates ADD COLUMN change_json TEXT')
      }
      db.exec('PRAGMA user_version = 11; COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  if (version <= 10) version = 11
  if (version === 11) db.exec(`
    BEGIN IMMEDIATE;
    CREATE INDEX IF NOT EXISTS knowledge_documents_index_order ON knowledge_documents(
      knowledge_base_id,
      (CASE WHEN rel_path='README.md' THEN 0 ELSE 1 END),
      rel_path,
      id
    );
    PRAGMA user_version = 12;
    COMMIT;
  `)
  if (version <= 11) version = 12
  if (version === 12) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const extractionTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='extraction_jobs'").get()
      if (extractionTable === undefined) {
        db.exec(`
          CREATE TABLE extraction_jobs (
            source_key TEXT PRIMARY KEY,
            status TEXT NOT NULL CHECK(status IN ('running','completed','failed')),
            attempts INTEGER NOT NULL,
            candidate_count INTEGER NOT NULL DEFAULT 0,
            last_error TEXT,
            completion_json TEXT,
            updated_at TEXT NOT NULL
          )
        `)
      } else {
        const extractionColumns = db.prepare('PRAGMA table_info(extraction_jobs)').all() as SqlRow[]
        if (!extractionColumns.some(column => String(column.name) === 'completion_json')) {
          db.exec('ALTER TABLE extraction_jobs ADD COLUMN completion_json TEXT')
        }
      }
      db.exec('PRAGMA user_version = 13; COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  if (version <= 12) version = 13
  if (version === 13) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const columns = db.prepare('PRAGMA table_info(knowledge_bases)').all() as SqlRow[]
      if (!columns.some(column => column.name === 'group_name')) db.exec("ALTER TABLE knowledge_bases ADD COLUMN group_name TEXT NOT NULL DEFAULT ''")
      db.exec('PRAGMA user_version = 14; COMMIT')
    } catch (error) { db.exec('ROLLBACK'); throw error }
  }
  if (version <= 13) version = 14
  if (version === 14) {
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const table of ['knowledge_entries', 'knowledge_documents']) {
        const columns = db.prepare(`PRAGMA table_info(${table})`).all() as SqlRow[]
        if (!columns.some(column => column.name === 'document_group')) db.exec(`ALTER TABLE ${table} ADD COLUMN document_group TEXT NOT NULL DEFAULT ''`)
      }
      db.exec('CREATE INDEX IF NOT EXISTS knowledge_entries_document_group ON knowledge_entries(knowledge_base_id,status,document_group); PRAGMA user_version = 15; COMMIT')
    } catch (error) { db.exec('ROLLBACK'); throw error }
  }
  if (version <= 16) {
    // v17：把两个默认库的语义说清楚 —— AI 写入库 vs 上传资料库
    db.prepare("UPDATE knowledge_bases SET name='AI 知识库（AI 写入）' WHERE id=? AND name='默认知识库'").run(DEFAULT_KNOWLEDGE_BASE_ID)
    db.prepare("UPDATE knowledge_bases SET name='我的上传' WHERE name='制品归档' AND NOT EXISTS (SELECT 1 FROM knowledge_bases WHERE name='我的上传')").run()
    db.exec('PRAGMA user_version = 17')
    version = 17
  }

  // Alpha v2 used a migration note as the default base's routing description.
  // Clear only that exact placeholder so existing user-authored descriptions stay untouched.
  db.prepare("UPDATE knowledge_bases SET description='' WHERE id=? AND description=?")
    .run(DEFAULT_KNOWLEDGE_BASE_ID, '由 0.2 版本迁移的知识。')

  if (version <= 15) {
    // v16：自动 Wiki / 技能库 / 模型能力位图。
    // 表结构由各自 store 的构造器负责（CREATE TABLE IF NOT EXISTS），迁移只建表并推进版本号，
    // 因此重复执行为幂等；任一建表失败整事务回滚，不会留下半个 schema。
    db.exec('BEGIN IMMEDIATE')
    try {
      new WikiStore(db)
      new SkillStore(db)
      new CapabilityCache(db)
      db.exec('PRAGMA user_version = 16; COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    version = 16
  }

  if (version <= 17) {
    // v18：外链源文件位置、指纹和定位映射；源文件不复制到 blobs。
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS knowledge_document_sources (
          entry_id TEXT PRIMARY KEY,
          storage_mode TEXT NOT NULL DEFAULT 'managed',
          source_path TEXT,
          source_sha256 TEXT NOT NULL DEFAULT '',
          source_mtime_ms INTEGER NOT NULL DEFAULT 0,
          source_size INTEGER NOT NULL DEFAULT 0,
          extension TEXT NOT NULL DEFAULT '',
          fuel_role TEXT NOT NULL DEFAULT 'none',
          locator_map_json TEXT NOT NULL DEFAULT '[]',
          table_schema_json TEXT,
          last_parsed_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_doc_sources_path ON knowledge_document_sources(source_path);
        PRAGMA user_version = 18;
        COMMIT
      `)
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    version = 18
  }

  if (version <= 18) {
    // v19：三位一体（先场景后专家 + 长期记忆 + 会话级 L0 冻结快照 + 会话知识调用链 DAG + Skill 血缘）
    db.exec('BEGIN IMMEDIATE')
    try {
      const ts = nowIso()
      db.exec(`
        CREATE TABLE IF NOT EXISTS knowledge_scenes (
          id TEXT PRIMARY KEY,
          expert_id TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          trigger_summary TEXT NOT NULL,
          schema_md TEXT NOT NULL DEFAULT '',
          aliases_json TEXT NOT NULL DEFAULT '[]',
          cwd_patterns_json TEXT NOT NULL DEFAULT '[]',
          tool_signals_json TEXT NOT NULL DEFAULT '[]',
          l1_brief_md TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('proto','active','dormant','merged')),
          pinned INTEGER NOT NULL DEFAULT 0,
          hit_count INTEGER NOT NULL DEFAULT 0,
          last_hit_at TEXT NOT NULL,
          merged_into TEXT,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS memory_items (
          id TEXT PRIMARY KEY,
          scene_id TEXT NOT NULL DEFAULT 'scene:general',
          kind TEXT NOT NULL CHECK(kind IN ('profile','preference','episodic','constraint')),
          summary TEXT NOT NULL,
          detail TEXT NOT NULL DEFAULT '',
          confidence REAL NOT NULL DEFAULT 0.7,
          hit_count INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','superseded','archived')),
          superseded_by TEXT,
          source_session_id TEXT,
          last_used_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_memory_items_scene_status ON memory_items(scene_id, status, kind, last_used_at DESC);

        CREATE TABLE IF NOT EXISTS session_prompt_snapshots (
          session_id TEXT PRIMARY KEY,
          l0_text TEXT NOT NULL,
          active_scenes_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS session_knowledge_dag_nodes (
          session_id TEXT NOT NULL,
          node_id TEXT NOT NULL,
          turn INTEGER NOT NULL DEFAULT 1,
          step INTEGER NOT NULL DEFAULT 1,
          node_kind TEXT NOT NULL,
          label TEXT NOT NULL,
          ref_id TEXT,
          meta_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL,
          PRIMARY KEY (session_id, node_id)
        );
        CREATE INDEX IF NOT EXISTS idx_dag_nodes_session_time ON session_knowledge_dag_nodes(session_id, created_at ASC);

        CREATE TABLE IF NOT EXISTS session_knowledge_dag_edges (
          session_id TEXT NOT NULL,
          from_node_id TEXT NOT NULL,
          to_node_id TEXT NOT NULL,
          relation TEXT NOT NULL,
          turn INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          PRIMARY KEY (session_id, from_node_id, to_node_id, relation)
        );

        CREATE TABLE IF NOT EXISTS skill_source_links (
          skill_name TEXT NOT NULL,
          scene_id TEXT NOT NULL DEFAULT 'scene:general',
          source_kind TEXT NOT NULL CHECK(source_kind IN ('entry','wiki','memory')),
          source_id TEXT NOT NULL,
          source_hash TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (skill_name, source_kind, source_id)
        );
      `)
      db.prepare(`
        INSERT OR IGNORE INTO knowledge_scenes (
          id, expert_id, name, trigger_summary, schema_md, aliases_json,
          cwd_patterns_json, tool_signals_json, l1_brief_md, status, pinned, hit_count, last_hit_at, updated_at
        ) VALUES (
          'scene:general', 'expert:general', '通用工作区',
          '跨领域通用任务、未归类资料与临时探索的兜底场景',
          '# 通用场景 Wiki 约定\n- 保持条目精炼，优先归类到已有领域场景\n- 标注来源文档与更新时间',
          '[]', '[]', '[]', '', 'active', 1, 1, ?, ?
        )
      `).run(ts, ts)
      db.exec('PRAGMA user_version = 19; COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    version = 19
  }

  if (version <= 19) {
    // v20：将历史同类库（「资料库（上传与解析）」「我的资料」「制品归档」）统一合并到「我的上传」，只保留一个上传资料库
    db.exec('BEGIN IMMEDIATE')
    try {
      const legacyNames = ['资料库（上传与解析）', '我的资料', '制品归档']
      const target = db.prepare("SELECT id FROM knowledge_bases WHERE name='我的上传' LIMIT 1").get() as { id?: string } | undefined
      const legacyRows = db.prepare(
        `SELECT id, name FROM knowledge_bases WHERE name IN (${legacyNames.map(() => '?').join(',')})`,
      ).all(...legacyNames) as Array<{ id: string; name: string }>
      if (legacyRows.length > 0) {
        let keepId = target?.id
        if (!keepId) {
          keepId = legacyRows[0]!.id
          db.prepare("UPDATE knowledge_bases SET name='我的上传' WHERE id=?").run(keepId)
        }
        const mergeIds = legacyRows.map(r => r.id).filter(id => id !== keepId)
        for (const oldId of mergeIds) {
          db.prepare('UPDATE knowledge_entries SET knowledge_base_id=? WHERE knowledge_base_id=?').run(keepId, oldId)
          // 避免 (knowledge_base_id, rel_path) 唯一冲突
          db.prepare(`
            DELETE FROM knowledge_documents
            WHERE knowledge_base_id=?
              AND EXISTS (
                SELECT 1 FROM knowledge_documents d2
                WHERE d2.knowledge_base_id=? AND d2.rel_path=knowledge_documents.rel_path
              )
          `).run(oldId, keepId)
          db.prepare('UPDATE knowledge_documents SET knowledge_base_id=? WHERE knowledge_base_id=?').run(keepId, oldId)
          db.prepare(`
            DELETE FROM knowledge_mounts
            WHERE knowledge_base_id=?
              AND EXISTS (
                SELECT 1 FROM knowledge_mounts m2
                WHERE m2.knowledge_base_id=? AND m2.target_kind=knowledge_mounts.target_kind AND m2.target_id=knowledge_mounts.target_id
              )
          `).run(oldId, keepId)
          db.prepare('UPDATE knowledge_mounts SET knowledge_base_id=? WHERE knowledge_base_id=?').run(keepId, oldId)
          try { db.prepare('UPDATE wiki_pages SET kb_id=? WHERE kb_id=?').run(keepId, oldId) } catch { /* ignore */ }
          try { db.prepare('UPDATE wiki_ingest_runs SET kb_id=? WHERE kb_id=?').run(keepId, oldId) } catch { /* ignore */ }
          db.prepare('DELETE FROM knowledge_bases WHERE id=?').run(oldId)
        }
      }
      db.exec('PRAGMA user_version = 20; COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    version = 20
  }

  if (version <= 20) {
    // v21：为 knowledge_entries 与 knowledge_documents 增加显式来源字段（source_session_id / source_origin / source_turn）与索引，并从历史 source_json 自动回填
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const table of ['knowledge_entries', 'knowledge_documents']) {
        const cols = db.prepare(`PRAGMA table_info(${table})`).all() as SqlRow[]
        const names = new Set(cols.map(c => String(c.name)))
        if (!names.has('source_session_id')) db.exec(`ALTER TABLE ${table} ADD COLUMN source_session_id TEXT`)
        if (!names.has('source_origin')) db.exec(`ALTER TABLE ${table} ADD COLUMN source_origin TEXT NOT NULL DEFAULT ''`)
        if (!names.has('source_turn')) db.exec(`ALTER TABLE ${table} ADD COLUMN source_turn INTEGER`)
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_knowledge_entries_source_session ON knowledge_entries(source_session_id)')
      db.exec('CREATE INDEX IF NOT EXISTS idx_knowledge_documents_source_session ON knowledge_documents(source_session_id)')

      // 从历史 source_json / 正文会话标记自动回填已有记录
      const existing = db.prepare('SELECT id, source_json, tags_json, body FROM knowledge_entries').all() as SqlRow[]
      const updateEntryStmt = db.prepare('UPDATE knowledge_entries SET source_session_id=?, source_origin=?, source_turn=? WHERE id=?')
      const updateDocStmt = db.prepare('UPDATE knowledge_documents SET source_session_id=?, source_origin=?, source_turn=? WHERE id=?')
      for (const row of existing) {
        let sessionId: string | null = null
        let turn: number | null = null
        let origin = ''
        if (typeof row.source_json === 'string' && row.source_json.trim().length > 0) {
          try {
            const parsed = JSON.parse(row.source_json) as { sessionId?: unknown; turn?: unknown; origin?: unknown }
            if (typeof parsed.origin === 'string' && parsed.origin.trim()) origin = parsed.origin.trim()
            if (typeof parsed.sessionId === 'string' && parsed.sessionId.trim()) {
              const sid = parsed.sessionId.trim()
              if (sid === 'manual-upload') {
                if (!origin) origin = 'manual-upload'
              } else {
                sessionId = sid
                if (!origin) origin = 'session'
              }
            }
            if (typeof parsed.turn === 'number' && Number.isInteger(parsed.turn) && parsed.turn >= 0) {
              turn = parsed.turn
            }
          } catch { /* ignore */ }
        }
        if (!sessionId && typeof row.body === 'string') {
          const m = row.body.match(/会话：`([^`]+)`(?:\s*·\s*第\s*(\d+)\s*轮)?/u)
          if (m?.[1] && m[1] !== 'manual-upload') {
            sessionId = m[1].trim()
            if (!origin) origin = 'session'
            if (m[2] && turn === null) turn = Number(m[2])
          }
        }
        if (!origin && typeof row.tags_json === 'string') {
          if (row.tags_json.includes('外部文档')) origin = 'connector'
          else if (row.tags_json.includes('团队资料')) origin = 'team-sync'
          else if (row.tags_json.includes('我的收藏')) origin = 'favorite'
          else if (row.tags_json.includes('网页抓取')) origin = 'web-clip'
        }
        updateEntryStmt.run(sessionId, origin, turn, String(row.id))
        updateDocStmt.run(sessionId, origin, turn, String(row.id))
      }
      db.exec('PRAGMA user_version = 21; COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    version = 21
  }
}

function backfillLegacyNoteReferences(db: DatabaseSync, notes: NoteStore): void {
  const insert = db.prepare(`
    INSERT OR IGNORE INTO knowledge_note_references(knowledge_id,note_id,source,source_session_id,created_at)
    VALUES(?,?,'legacy',NULL,?)
  `)
  const timestamp = nowIso()
  const rows = db.prepare("SELECT id,body FROM knowledge_entries WHERE body LIKE '%note://note_%'").all() as SqlRow[]
  for (const row of rows) {
    const noteIds = String(row.body).match(/note:\/\/(note_[a-f0-9]{32})/giu) ?? []
    for (const reference of new Set(noteIds)) {
      const noteId = reference.slice('note://'.length).toLocaleLowerCase()
      const note = notes.get(noteId)
      if (note !== undefined && note.kind !== 'folder') insert.run(String(row.id), note.id, timestamp)
    }
  }
}
