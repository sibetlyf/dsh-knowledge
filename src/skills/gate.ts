/**
 * 技能进化门控（纯逻辑）。
 *
 * 论文（WikiSkill）与蓝图都只看 `rVal > rBest`，但小样本下这基本是噪声。
 * 这里改成三档：自动接受 / 人工复核 / 拒绝，并要求保护集零回归。
 */
import { createHash } from 'node:crypto'

export type GateDecision = 'accept' | 'pending_review' | 'reject'

export interface GateInput {
  /** 当前基线分数 [0,1] */
  rBest: number
  /** 候选分数 [0,1] */
  rVal: number
  /** 验证集样本数 */
  caseCount: number
  /** 保护集（必须始终通过的用例）失败数 */
  protectedRegressions: number
  /** 自动接受所需最小提升 */
  minDelta?: number
  /** 自动接受所需最小样本数 */
  minCases?: number
}

export interface GateResult {
  decision: GateDecision
  delta: number
  reason: string
}

export const GATE_DEFAULTS = { minDelta: 0.05, minCases: 10 } as const

export function decideGate(input: GateInput): GateResult {
  const minDelta = input.minDelta ?? GATE_DEFAULTS.minDelta
  const minCases = input.minCases ?? GATE_DEFAULTS.minCases
  const delta = round4(input.rVal - input.rBest)

  if (!Number.isFinite(delta)) return { decision: 'reject', delta: 0, reason: '分数非法' }
  if (input.protectedRegressions > 0) {
    return { decision: 'reject', delta, reason: `保护集回归 ${input.protectedRegressions} 条` }
  }
  if (delta <= 0) return { decision: 'reject', delta, reason: `没有提升（Δ=${delta}）` }
  if (input.caseCount < minCases) {
    return { decision: 'pending_review', delta, reason: `样本不足（${input.caseCount}/${minCases}），仅人工复核` }
  }
  if (delta < minDelta) {
    return { decision: 'pending_review', delta, reason: `提升在噪声范围内（Δ=${delta} < ${minDelta}）` }
  }
  return { decision: 'accept', delta, reason: `提升显著（Δ=${delta} ≥ ${minDelta}，样本 ${input.caseCount}）` }
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000
}

/** 提案指纹：同一方案（同技能、同 base 版本、同 diff）不允许重复提出 */
export function proposalHash(input: {
  skillName: string
  baseVersion: number
  action: 'create' | 'update'
  content: string
}): string {
  return createHash('sha256')
    .update(`${input.skillName}\u0000${input.baseVersion}\u0000${input.action}\u0000${input.content}`)
    .digest('hex')
    .slice(0, 32)
}

/** 技能大小上限：技能是提示词的一部分，越长越贵、越容易跑偏 */
export const SKILL_MAX_BYTES = 24 * 1024

export function checkSkillSize(content: string): { ok: boolean; bytes: number; reason?: string } {
  const bytes = Buffer.byteLength(String(content ?? ''), 'utf8')
  return bytes <= SKILL_MAX_BYTES ? { ok: true, bytes } : { ok: false, bytes, reason: `技能超过 ${SKILL_MAX_BYTES} 字节` }
}
