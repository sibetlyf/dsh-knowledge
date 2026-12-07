/**
 * 能力矩阵缓存：`(provider, model, field) → supported | unsupported | unknown`。
 *
 * 为什么需要：不同 provider/模型对同一参数的接受度不同；只要失败过一次就把位图记下来，
 * 下次不再试错（默认 TTL 7 天，可手动重探）。表格与模型管理页的"能力矩阵"共用它。
 */
import type { DatabaseSync } from 'node:sqlite'
import type { CapabilityField, ModelRoute } from './route.js'

export type CapabilityState = 'supported' | 'unsupported' | 'unknown'

export interface CapabilityRow {
  provider: string
  model: string
  field: CapabilityField
  state: CapabilityState
  evidence: string
  updatedAt: string
}

type Row = Record<string, unknown>

const TTL_MS = 7 * 24 * 60 * 60 * 1000

function asState(value: unknown): CapabilityState {
  return value === 'supported' || value === 'unsupported' ? value : 'unknown'
}

export class CapabilityCache {
  constructor(private readonly db: DatabaseSync, private readonly now: () => number = Date.now) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS model_capabilities (
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        field TEXT NOT NULL,
        state TEXT NOT NULL,
        evidence TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (provider, model, field)
      )
    `)
  }

  get(route: ModelRoute, field: CapabilityField): CapabilityState {
    const row = this.db
      .prepare('SELECT state, updated_at FROM model_capabilities WHERE provider=? AND model=? AND field=?')
      .get(route.provider, route.model, field) as Row | undefined
    if (!row) return 'unknown'
    const updated = Date.parse(String(row.updated_at ?? ''))
    if (Number.isFinite(updated) && this.now() - updated > TTL_MS) return 'unknown'
    return asState(row.state)
  }

  set(route: ModelRoute, field: CapabilityField, state: CapabilityState, evidence = ''): void {
    this.db
      .prepare(
        `INSERT INTO model_capabilities (provider, model, field, state, evidence, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider, model, field) DO UPDATE SET
           state=excluded.state, evidence=excluded.evidence, updated_at=excluded.updated_at`,
      )
      .run(route.provider, route.model, field, state, evidence.slice(0, 300), new Date(this.now()).toISOString())
  }

  /** 记录一次真实调用的结果：成功写 supported；参数类错误写 unsupported；其余不动 */
  recordCall(route: ModelRoute, fields: readonly CapabilityField[], ok: boolean, errorClass?: string): void {
    for (const field of fields) {
      if (ok) this.set(route, field, 'supported', 'call ok')
      else if (errorClass === 'unsupported_param') this.set(route, field, 'unsupported', 'call failed: unsupported param')
    }
  }

  list(route?: ModelRoute): CapabilityRow[] {
    const rows = route
      ? (this.db
          .prepare('SELECT * FROM model_capabilities WHERE provider=? AND model=? ORDER BY field')
          .all(route.provider, route.model) as Row[])
      : (this.db.prepare('SELECT * FROM model_capabilities ORDER BY provider, model, field').all() as Row[])
    return rows.map((row) => ({
      provider: String(row.provider ?? ''),
      model: String(row.model ?? ''),
      field: String(row.field ?? '') as CapabilityField,
      state: asState(row.state),
      evidence: String(row.evidence ?? ''),
      updatedAt: String(row.updated_at ?? ''),
    }))
  }
}
