/**
 * SKILL.md 的解析、渲染与校验（纯逻辑）。
 *
 * 兼容两种来源：① 人在 `~/.dsh/skills` 手写的技能；② 本插件从 Wiki/轨迹孵化出的技能。
 * 与 DSH 的技能约定保持一致：kebab-case 名称 + 非空 description + frontmatter。
 */

export interface SkillFrontmatter {
  name: string
  description: string
  /** 什么情况下该用（触发词/场景） */
  whenToApply: string[]
  /** 什么情况下不该用（负样本，防止误触发） */
  whenNotToApply: string[]
  /** 模型适用范围：如 ['*'] / ['deepseek/*'] / ['provider/model'] */
  modelScope: string[]
  version: number
}

export interface SkillDoc {
  frontmatter: SkillFrontmatter
  body: string
}

export interface SkillIssue {
  code: 'missing_frontmatter' | 'bad_name' | 'empty_description' | 'empty_body' | 'bad_version' | 'bad_model_scope'
  detail: string
}

const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** 名称 → 目录名 slug（与 DSH 技能目录一致） */
export function skillSlug(name: string): string {
  const base = String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]+/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
  return base || 'unnamed-skill'
}

function parseList(value: string): string[] {
  const raw = String(value ?? '').trim()
  if (!raw) return []
  const inner = raw.replace(/^\[|\]$/g, '')
  return inner
    .split(',')
    .map((s) => s.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean)
}

/** 解析 SKILL.md；容错但会把问题列出来（不静默接受坏文件） */
export function parseSkillMarkdown(raw: string): { doc?: SkillDoc; issues: SkillIssue[] } {
  const text = String(raw ?? '').replace(/\r\n/g, '\n')
  const issues: SkillIssue[] = []
  const fm = /^---\n([\s\S]*?)\n---\n?/.exec(text)
  if (!fm) {
    return { issues: [{ code: 'missing_frontmatter', detail: '缺少 --- frontmatter ---' }] }
  }
  const body = text.slice(fm[0].length)
  const fields: Record<string, string> = {}
  for (const line of (fm[1] ?? '').split('\n')) {
    const m = /^([A-Za-z_]+)\s*:\s*(.*)$/.exec(line.trim())
    if (m) fields[(m[1] as string).toLowerCase()] = (m[2] ?? '').trim()
  }

  const name = (fields.name ?? '').replace(/^["']|["']$/g, '').trim()
  const description = (fields.description ?? '').replace(/^["']|["']$/g, '').trim()
  const version = Number(fields.version ?? 1)

  const frontmatter: SkillFrontmatter = {
    name,
    description,
    whenToApply: parseList(fields.when_to_apply ?? fields.whentoapply ?? ''),
    whenNotToApply: parseList(fields.when_not_to_apply ?? fields.whennottoapply ?? ''),
    modelScope: parseList(fields.model_scope ?? fields.modelscope ?? '') ,
    version: Number.isFinite(version) && version > 0 ? Math.floor(version) : 1,
  }
  if (frontmatter.modelScope.length === 0) frontmatter.modelScope = ['*']

  const doc: SkillDoc = { frontmatter, body: body.trim() }
  issues.push(...validateSkill(doc))
  return { doc, issues }
}

export function validateSkill(doc: SkillDoc): SkillIssue[] {
  const issues: SkillIssue[] = []
  const { frontmatter, body } = doc
  if (!KEBAB.test(frontmatter.name)) issues.push({ code: 'bad_name', detail: `名称必须是 kebab-case：${frontmatter.name || '(空)'}` })
  if (!frontmatter.description.trim()) issues.push({ code: 'empty_description', detail: 'description 为空（技能不会被触发）' })
  if (frontmatter.description.length > 500) issues.push({ code: 'empty_description', detail: 'description 过长（>500 字符）' })
  if (!body.trim()) issues.push({ code: 'empty_body', detail: '正文为空' })
  if (!Number.isInteger(frontmatter.version) || frontmatter.version < 1) issues.push({ code: 'bad_version', detail: 'version 必须是正整数' })
  if (frontmatter.modelScope.length === 0) issues.push({ code: 'bad_model_scope', detail: 'model_scope 不能为空' })
  return issues
}

/** 渲染成标准 SKILL.md */
export function renderSkillMarkdown(doc: SkillDoc): string {
  const f = doc.frontmatter
  const lines = [
    '---',
    `name: ${f.name}`,
    `description: ${f.description}`,
    `when_to_apply: [${f.whenToApply.join(', ')}]`,
    `when_not_to_apply: [${f.whenNotToApply.join(', ')}]`,
    `model_scope: [${f.modelScope.join(', ')}]`,
    `version: ${f.version}`,
    '---',
    '',
    doc.body.trim(),
    '',
  ]
  return lines.join('\n')
}

/**
 * 模型适用范围过滤（负迁移防线）：
 *   `*`             → 所有模型可用
 *   `deepseek/*`    → 只按 provider 匹配
 *   `*&#47;xxx`     → 只按 model 匹配（写作通配前缀斜杠再跟模型名）
 *   `p/m`           → provider 与 model 精确匹配
 */
export function matchesModelScope(scope: readonly string[], route: { provider: string; model: string }): boolean {
  if (scope.length === 0) return true
  return scope.some((raw) => {
    const entry = raw.trim()
    if (!entry || entry === '*') return true
    const [p, m] = entry.includes('/') ? entry.split('/', 2) : [entry, '']
    const providerOk = !p || p === '*' || p === route.provider
    const modelOk = !m || m === '*' || m === route.model
    return providerOk && modelOk
  })
}

export interface SkillEdit {
  /** 旧文本锚点：必须能在原文里精确找到 */
  target: string
  content: string
}

/**
 * 安全打补丁：锚点必须唯一且存在，否则整块拒绝（返回 ok:false）。
 * 模型输出不稳定，绝不允许"猜一个位置"去改技能。
 */
export function applySkillEdits(text: string, edits: readonly SkillEdit[]): { ok: boolean; text: string; failed?: SkillEdit } {
  let out = String(text ?? '')
  for (const edit of edits) {
    const target = String(edit.target ?? '')
    if (!target) return { ok: false, text: out, failed: edit }
    const first = out.indexOf(target)
    if (first < 0) return { ok: false, text: out, failed: edit }
    if (out.indexOf(target, first + target.length) >= 0) return { ok: false, text: out, failed: edit }
    out = out.slice(0, first) + String(edit.content ?? '') + out.slice(first + target.length)
  }
  return { ok: true, text: out }
}
