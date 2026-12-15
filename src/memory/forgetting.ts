/**
 * 记忆与知识的时间衰减动态置信度 & 艾宾浩斯自动遗忘引擎（纯函数，零外部依赖）。
 *
 * 规则：
 *  1. `constraint`（红线约束）永不衰减、永不自动遗忘；
 *  2. 其余类型按「指数半衰期衰减」计算实时有效置信度：
 *       effectiveHalfLife = halfLifeDays * kindMultiplier * (1 + 0.5 * ln(1 + hitCount))
 *       effectiveConfidence = baseConfidence * 0.5^(ageDays / effectiveHalfLife)
 *  3. 每次命中召回（hitCount + 1 且刷新 lastUsedAt）都会“强化续命”，重置年龄并拉长半衰期；
 *  4. 当非红线记忆的 effectiveConfidence 跌破 forgetThreshold 时，在 Sleep-Dream 周期自动软归档为 archived。
 */

export type DecayItemKind = 'constraint' | 'profile' | 'preference' | 'episodic' | 'document'

export type ConfidenceFreshness = 'pinned' | 'fresh' | 'aging' | 'fading' | 'expired'

export interface ForgettingPolicy {
  /** 是否开启自动遗忘（关闭时仍计算时间置信度用于排序展示，但不自动归档） */
  enabled: boolean
  /** 基准半衰期（天，默认 30，范围 3..365） */
  halfLifeDays: number
  /** 触发自动归档的置信度阈值（默认 0.25，范围 0.05..0.8） */
  forgetThreshold: number
}

export const DEFAULT_FORGETTING_POLICY: ForgettingPolicy = {
  enabled: true,
  halfLifeDays: 30,
  forgetThreshold: 0.25,
}

const KIND_HALF_LIFE_MULTIPLIER: Readonly<Record<DecayItemKind, number>> = {
  constraint: Number.POSITIVE_INFINITY,
  profile: 4.0,
  document: 3.0,
  preference: 2.0,
  episodic: 1.0,
}

export interface TimeConfidenceInput {
  baseConfidence: number
  lastUsedAt: string | number | Date
  hitCount?: number
  kind?: DecayItemKind
  now?: number | Date
  policy?: Partial<ForgettingPolicy>
}

export interface TimeConfidenceResult {
  /** 经时间衰减与命中强化后的实时置信度（0.05 ~ 1.0） */
  effectiveConfidence: number
  /** 衰减系数（0 ~ 1） */
  decayFactor: number
  /** 距最近一次使用/更新经过的天数 */
  ageDays: number
  /** 经过类型倍率与命中次数强化后的有效半衰期（天） */
  effectiveHalfLifeDays: number
  /** 新鲜度分档 */
  freshness: ConfidenceFreshness
  /** 是否已满足自动遗忘归档条件 */
  shouldForget: boolean
}

export function sanitizeForgettingPolicy(raw?: Partial<ForgettingPolicy>): ForgettingPolicy {
  const half = Number(raw?.halfLifeDays)
  const threshold = Number(raw?.forgetThreshold)
  return {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : DEFAULT_FORGETTING_POLICY.enabled,
    halfLifeDays: Number.isFinite(half) ? Math.max(3, Math.min(365, Math.round(half))) : DEFAULT_FORGETTING_POLICY.halfLifeDays,
    forgetThreshold: Number.isFinite(threshold) ? Math.max(0.05, Math.min(0.8, Math.round(threshold * 100) / 100)) : DEFAULT_FORGETTING_POLICY.forgetThreshold,
  }
}

function toTimestampMs(value: string | number | Date): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : Date.now()
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : Date.now()
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : Date.now()
}

/** 计算单条记忆/文档基于时间的实时置信度与遗忘建议。 */
export function computeTimeConfidence(input: TimeConfidenceInput): TimeConfidenceResult {
  const policy = sanitizeForgettingPolicy(input.policy)
  const kind: DecayItemKind = input.kind ?? 'episodic'
  const base = Math.max(0.05, Math.min(1, Number.isFinite(input.baseConfidence) ? input.baseConfidence : 0.75))
  const hits = Math.max(1, Math.floor(input.hitCount ?? 1))
  const nowMs = input.now === undefined ? Date.now() : toTimestampMs(input.now)
  const lastMs = toTimestampMs(input.lastUsedAt)
  const ageDays = Math.max(0, Math.round(((nowMs - lastMs) / 86_400_000) * 100) / 100)

  if (kind === 'constraint') {
    return {
      effectiveConfidence: Math.round(base * 1000) / 1000,
      decayFactor: 1,
      ageDays,
      effectiveHalfLifeDays: Number.POSITIVE_INFINITY,
      freshness: 'pinned',
      shouldForget: false,
    }
  }

  const kindMult = KIND_HALF_LIFE_MULTIPLIER[kind] ?? 1.0
  // 命中次数越多（间隔重复复习），有效半衰期越长
  const reinforceFactor = 1 + 0.5 * Math.log(1 + hits)
  const effectiveHalfLifeDays = Math.round(policy.halfLifeDays * kindMult * reinforceFactor * 100) / 100
  const decayFactor = Math.pow(0.5, ageDays / Math.max(1, effectiveHalfLifeDays))
  const rawEffective = Math.max(0.05, Math.min(1, base * decayFactor))
  const effectiveConfidence = Math.round(rawEffective * 1000) / 1000

  // profile 仅衰减降权，不触发自动归档；episodic / preference 低于阈值可自动归档
  const canAutoForget = policy.enabled && (kind === 'episodic' || kind === 'preference')
  const shouldForget = canAutoForget && effectiveConfidence < policy.forgetThreshold

  let freshness: ConfidenceFreshness
  if (effectiveConfidence < policy.forgetThreshold) freshness = 'expired'
  else if (effectiveConfidence < 0.4) freshness = 'fading'
  else if (effectiveConfidence < 0.7) freshness = 'aging'
  else freshness = 'fresh'

  return {
    effectiveConfidence,
    decayFactor: Math.round(decayFactor * 1000) / 1000,
    ageDays,
    effectiveHalfLifeDays,
    freshness,
    shouldForget,
  }
}
