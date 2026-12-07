/**
 * 技能提案：从 Wiki 页（及失败/成功轨迹摘要）孵化或改进一个技能。
 *
 * 分两步，都可离线测试：
 *  1. `buildSkillProposalPrompt` —— 组装提示词（纯字符串，便于快照测试）
 *  2. `parseSkillProposal` —— 解析模型输出（JSON + SKILL.md），失败即 `no_action`
 *
 * 设计原则：模型只负责"写草案"，是否发布由 `gate.ts` + 人工决定。
 */
import { applySkillEdits, parseSkillMarkdown, skillSlug, validateSkill, type SkillDoc, type SkillEdit } from './schema.js'
import { checkSkillSize } from './gate.js'

export interface WikiPageForSkill {
  slug: string
  title: string
  summary: string
  contentMd: string
  status: string
}

export interface SkillProposal {
  action: 'create' | 'update' | 'no_action'
  name?: string
  /** update 时的锚点替换 */
  edits?: SkillEdit[]
  /** create 时的完整 SKILL.md 文本 */
  skillMd?: string
  purposeMd?: string
  motivatingPatterns: string[]
  linkedDocIds: string[]
  reason: string
}

/** 单页正文最多喂多少字符（技能提案只看结构，不需要全文） */
const PAGE_BUDGET = 2400
const MAX_PAGES = 8

export function buildSkillProposalPrompt(input: {
  wikiPages: readonly WikiPageForSkill[]
  existingSkillMd?: string
  rejectedSummary?: readonly string[]
}): { system: string; user: string } {
  const system = [
    '你是 DSH 技能孵化器。目标：把知识库里已经稳定下来的做法固化成可复用的 SKILL.md。',
    '规则：',
    '1. 只输出一个 JSON 对象，不要解释、不要 Markdown 代码块围栏。',
    '2. 字段：action（create|update|no_action）、name、skill_md（create 时必填）、edits（update 时必填）、motivating_patterns、linked_doc_ids、reason。',
    '3. edits 的每一项是 {"target": "原文里唯一的片段", "content": "替换成什么"}；target 必须在原文里唯一出现，否则整份提案作废。',
    '4. SKILL.md 必须含 frontmatter：name（kebab-case）、description、when_to_apply、when_not_to_apply、model_scope、version。',
    '5. 没有足够证据时返回 {"action":"no_action","reason":"…"}，不要臆造技能。',
    '6. 技能正文聚焦"怎么做"：步骤、边界、失败处理、验收；不要写背景故事。',
    '7. 若某个做法只在特定模型上有效，写进 model_scope（如 ["deepseek/*"]），不要默认 "*"。',
  ].join('\n')

  const pages = input.wikiPages.slice(0, MAX_PAGES).map((page) => {
    const body = page.contentMd.length > PAGE_BUDGET ? page.contentMd.slice(0, PAGE_BUDGET) + '\n…（截断）' : page.contentMd
    return `### ${page.title}（${page.slug}, ${page.status}）\n${body}`
  })

  const parts = [
    '## 知识库中已沉淀的 Wiki 页',
    pages.join('\n\n') || '（暂无）',
  ]
  if (input.existingSkillMd) {
    parts.push('## 待改进的技能（当前版本全文，edits 的 target 必须来自这里）', input.existingSkillMd)
  }
  if (input.rejectedSummary && input.rejectedSummary.length > 0) {
    parts.push('## 已被拒绝的方案（不要重复）', input.rejectedSummary.map((s) => `- ${s}`).join('\n'))
  }
  parts.push('## 输出', '只输出 JSON。')
  return { system, user: parts.join('\n\n') }
}

/** 解析模型输出；任何不合格都收敛成 no_action 并给原因 */
export function parseSkillProposal(
  raw: string,
  existingSkillMd?: string,
): { proposal: SkillProposal; issues: string[] } {
  const issues: string[] = []
  const text = String(raw ?? '').trim()
  const jsonText = extractJson(text)
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(jsonText) as Record<string, unknown>
  } catch {
    return { proposal: { action: 'no_action', motivatingPatterns: [], linkedDocIds: [], reason: '模型输出不是合法 JSON' }, issues: ['json_invalid'] }
  }

  const action = parsed.action === 'create' || parsed.action === 'update' ? parsed.action : 'no_action'
  const nameRaw = typeof parsed.name === 'string' ? parsed.name : ''
  const motivating = Array.isArray(parsed.motivating_patterns) ? parsed.motivating_patterns.map(String) : []
  const linked = Array.isArray(parsed.linked_doc_ids) ? parsed.linked_doc_ids.map(String) : []
  const reason = typeof parsed.reason === 'string' ? parsed.reason : ''

  if (action === 'no_action') {
    return { proposal: { action: 'no_action', motivatingPatterns: motivating, linkedDocIds: linked, reason }, issues }
  }

  if (action === 'create') {
    const skillMd = typeof parsed.skill_md === 'string' ? parsed.skill_md : ''
    const parsedSkill = parseSkillMarkdown(skillMd)
    if (!parsedSkill.doc || parsedSkill.issues.length > 0) {
      issues.push(...parsedSkill.issues.map((i) => i.code + ':' + i.detail))
      return { proposal: { action: 'no_action', motivatingPatterns: motivating, linkedDocIds: linked, reason: `草稿不合法：${issues.join('; ')}` }, issues }
    }
    const size = checkSkillSize(skillMd)
    if (!size.ok) {
      issues.push('too_large')
      return { proposal: { action: 'no_action', motivatingPatterns: motivating, linkedDocIds: linked, reason: size.reason ?? '技能过大' }, issues }
    }
    return {
      proposal: {
        action: 'create',
        name: skillSlug(parsedSkill.doc.frontmatter.name),
        skillMd,
        ...(typeof parsed.purpose_md === 'string' ? { purposeMd: parsed.purpose_md } : {}),
        motivatingPatterns: motivating,
        linkedDocIds: linked,
        reason,
      },
      issues,
    }
  }

  // update：必须有锚点替换，且应用后仍是合法技能
  const editsRaw = Array.isArray(parsed.edits) ? parsed.edits : []
  const edits: SkillEdit[] = []
  for (const item of editsRaw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (typeof rec.target === 'string' && typeof rec.content === 'string') edits.push({ target: rec.target, content: rec.content })
  }
  if (!existingSkillMd) {
    issues.push('missing_base')
    return { proposal: { action: 'no_action', motivatingPatterns: motivating, linkedDocIds: linked, reason: '缺少基线技能全文，无法安全打补丁' }, issues }
  }
  if (edits.length === 0) {
    issues.push('empty_edits')
    return { proposal: { action: 'no_action', motivatingPatterns: motivating, linkedDocIds: linked, reason: 'update 没有给出 edits' }, issues }
  }
  const applied = applySkillEdits(existingSkillMd, edits)
  if (!applied.ok) {
    issues.push('anchor_not_unique')
    return { proposal: { action: 'no_action', motivatingPatterns: motivating, linkedDocIds: linked, reason: `补丁锚点不唯一或不存在：${(applied.failed?.target ?? '').slice(0, 60)}` }, issues }
  }
  const parsedAfter = parseSkillMarkdown(applied.text)
  if (!parsedAfter.doc || parsedAfter.issues.length > 0) {
    issues.push(...parsedAfter.issues.map((i) => i.code))
    return { proposal: { action: 'no_action', motivatingPatterns: motivating, linkedDocIds: linked, reason: '打补丁后的技能不合法' }, issues }
  }
  return {
    proposal: {
      action: 'update',
      name: skillSlug(nameRaw || parsedAfter.doc.frontmatter.name),
      edits,
      motivatingPatterns: motivating,
      linkedDocIds: linked,
      reason,
    },
    issues,
  }
}

/** 从带围栏/前后废话的输出里抠出 JSON */
export function extractJson(raw: string): string {
  const text = String(raw ?? '').trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/u.exec(text)
  if (fenced && fenced[1]) return fenced[1].trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) return text.slice(start, end + 1)
  return text
}

/** 把提案落到基线文本上（create 直接用 skill_md；update 走安全补丁） */
export function materializeProposal(proposal: SkillProposal, existingSkillMd?: string): { ok: boolean; contentMd?: string; reason?: string } {
  if (proposal.action === 'create') {
    if (!proposal.skillMd) return { ok: false, reason: '缺少 skill_md' }
    const parsed = parseSkillMarkdown(proposal.skillMd)
    if (!parsed.doc || parsed.issues.length > 0) return { ok: false, reason: '技能不合法' }
    return { ok: true, contentMd: proposal.skillMd }
  }
  if (proposal.action === 'update') {
    if (!existingSkillMd || !proposal.edits) return { ok: false, reason: '缺少基线或 edits' }
    const applied = applySkillEdits(existingSkillMd, proposal.edits)
    if (!applied.ok) return { ok: false, reason: '补丁锚点不唯一' }
    const parsed = parseSkillMarkdown(applied.text)
    if (!parsed.doc || parseSkillMarkdown(applied.text).issues.length > 0) return { ok: false, reason: '补丁后技能不合法' }
    return { ok: true, contentMd: applied.text }
  }
  return { ok: false, reason: 'no_action' }
}

/** 供外部（评测/门控）复用：把 SKILL.md 文本变成结构化对象 */
export function skillDocFrom(markdown: string): SkillDoc | undefined {
  const parsed = parseSkillMarkdown(markdown)
  if (!parsed.doc) return undefined
  return validateSkill(parsed.doc).length === 0 ? parsed.doc : undefined
}
