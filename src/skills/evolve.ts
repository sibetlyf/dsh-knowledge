/**
 * 技能自进化的编排器：Wiki 页 → 提案 → 门控 → 落库（投影由调用方完成）。
 *
 * 依赖注入（可在测试里用确定性假模型 + 假评测器）：
 *   · callModel：接 `ctx.llm.stream`
 *   · skills：SkillStore
 *   · evaluate：跑验证集/保护集，返回分数（真实实现由评测器提供）
 *
 * 保证：
 *   · 同一提案（同 name/base/action/内容）只提一次（proposal_hash 去重）
 *   · 未过门控绝不写 active；被拒只留账本
 *   · 只有 accept 才返回 `activate: true`（调用方据此投影到 ~/.dsh/skills）
 */
import type { SkillProposal, WikiPageForSkill } from './propose.js'
import { buildSkillProposalPrompt, materializeProposal, parseSkillProposal } from './propose.js'
import { checkSkillSize, decideGate, proposalHash, type GateResult } from './gate.js'
import { parseSkillMarkdown, skillSlug } from './schema.js'
import type { SkillStore } from './store.js'

export interface SkillModelRequest {
  system: string
  user: string
  maxTokens: number
  signal?: AbortSignal
}

export interface EvaluationResult {
  rBest: number
  rVal: number
  caseCount: number
  protectedRegressions: number
}

export interface SkillEvolutionDeps {
  skills: SkillStore
  callModel(request: SkillModelRequest): Promise<string>
  evaluate(input: { skillName: string; contentMd: string }): Promise<EvaluationResult>
  rejectedSummary?: readonly string[]
  signal?: AbortSignal
}

export interface SkillEvolutionInput {
  wikiPages: readonly WikiPageForSkill[]
  /** 已有技能名（update 时提供其当前全文） */
  targetSkill?: { name: string; contentMd: string }
}

export interface SkillEvolutionResult {
  decision: 'accept' | 'pending_review' | 'reject' | 'no_action'
  proposal?: SkillProposal
  gate?: GateResult
  activate: boolean
  name?: string
  version?: number
  reason: string
}

export async function runSkillEvolution(
  deps: SkillEvolutionDeps,
  input: SkillEvolutionInput,
): Promise<SkillEvolutionResult> {
  if (input.wikiPages.length === 0) {
    return { decision: 'no_action', activate: false, reason: 'Wiki 里还没有可沉淀的页面' }
  }

  const prompt = buildSkillProposalPrompt({
    wikiPages: input.wikiPages,
    ...(input.targetSkill ? { existingSkillMd: input.targetSkill.contentMd } : {}),
    ...(deps.rejectedSummary ? { rejectedSummary: deps.rejectedSummary } : {}),
  })

  let raw = ''
  try {
    raw = await deps.callModel({ ...prompt, maxTokens: 3000, ...(deps.signal ? { signal: deps.signal } : {}) })
  } catch (error) {
    return { decision: 'no_action', activate: false, reason: `模型调用失败：${error instanceof Error ? error.message.slice(0, 120) : 'unknown'}` }
  }

  const { proposal } = parseSkillProposal(raw, input.targetSkill?.contentMd)
  if (proposal.action === 'no_action') {
    return { decision: 'no_action', activate: false, proposal, reason: proposal.reason || '模型判断暂不值得固化' }
  }

  const materialized = materializeProposal(proposal, input.targetSkill?.contentMd)
  if (!materialized.ok || !materialized.contentMd) {
    return { decision: 'reject', activate: false, proposal, reason: materialized.reason ?? '提案无法落地' }
  }
  const size = checkSkillSize(materialized.contentMd)
  if (!size.ok) {
    return { decision: 'reject', activate: false, proposal, reason: size.reason ?? '技能过大' }
  }

  const parsedSkill = parseSkillMarkdown(materialized.contentMd)
  if (!parsedSkill.doc) {
    return { decision: 'reject', activate: false, proposal, reason: '技能不合法' }
  }
  const name = skillSlug(proposal.name ?? parsedSkill.doc.frontmatter.name)
  const existing = deps.skills.get(name)
  const baseVersion = existing?.version ?? 0

  // 与当前版本完全相同 → 什么也不用做
  if (existing && existing.contentMd.trim() === materialized.contentMd.trim()) {
    return { decision: 'reject', activate: false, proposal, name, reason: '内容与当前版本相同' }
  }

  // create 的指纹不含基线版本（内容已完全决定）；update 才需要，因为同一补丁打在不同基线结果不同
  const hash = proposalHash({
    skillName: name,
    baseVersion: proposal.action === 'update' ? baseVersion : 0,
    action: proposal.action,
    content: materialized.contentMd,
  })

  if (deps.skills.hasProposal(hash)) {
    return { decision: 'reject', activate: false, proposal, name, reason: '同一方案已提过（去重）' }
  }

  const evaluation = await deps.evaluate({ skillName: name, contentMd: materialized.contentMd })
  const gate = decideGate(evaluation)

  deps.skills.recordProposal({
    hash,
    name,
    action: proposal.action,
    baseVersion,
    decision: gate.decision,
    delta: gate.delta,
    reason: gate.reason,
    motivatingPatterns: proposal.motivatingPatterns,
    linkedDocIds: proposal.linkedDocIds,
    contentMd: materialized.contentMd,
  })

  if (gate.decision === 'reject') {
    return { decision: 'reject', activate: false, proposal, gate, name, reason: gate.reason }
  }

  const saved = deps.skills.save({
    doc: parsedSkill.doc,
    status: gate.decision === 'accept' ? 'active' : 'candidate',
    source: proposal.linkedDocIds.length > 0 ? `wiki:${proposal.linkedDocIds.join(',')}` : 'wiki',
    changeKind: proposal.action === 'create' ? 'create' : 'update',
  })

  return {
    decision: gate.decision,
    activate: gate.decision === 'accept',
    proposal,
    gate,
    name: saved.name,
    version: saved.version,
    reason: gate.reason,
  }
}
