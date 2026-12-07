/**
 * 文档编辑的锚点补丁（纯逻辑）。
 *
 * 与技能的 applySkillEdits 同思想，但面向知识条目的正文/Markdown：
 *  · 锚点必须存在且唯一，否则整份拒绝（绝不"改一半"）；
 *  · 返回失败的具体锚点，便于 UI/工具告诉用户为什么不能应用。
 */

export interface DocEdit {
  /** 原文里必须唯一出现的片段 */
  target: string
  /** 替换成的内容（空串＝删除） */
  content: string
}

export interface DocEditResult {
  ok: boolean
  text: string
  applied: number
  failed?: { index: number; target: string; reason: 'missing' | 'ambiguous' | 'empty_target' }
}

export function applyDocEdits(text: string, edits: readonly DocEdit[]): DocEditResult {
  let out = String(text ?? '')
  let applied = 0
  for (let index = 0; index < edits.length; index += 1) {
    const edit = edits[index] as DocEdit
    const target = String(edit?.target ?? '')
    if (target.length === 0) return { ok: false, text: out, applied, failed: { index, target, reason: 'empty_target' } }
    const first = out.indexOf(target)
    if (first < 0) return { ok: false, text: out, applied, failed: { index, target, reason: 'missing' } }
    if (out.indexOf(target, first + target.length) >= 0) {
      return { ok: false, text: out, applied, failed: { index, target, reason: 'ambiguous' } }
    }
    out = out.slice(0, first) + String(edit?.content ?? '') + out.slice(first + target.length)
    applied += 1
  }
  return { ok: true, text: out, applied }
}

/** 简单行级 diff 摘要（供审计记录，不用于展示） */
export function summarizeDiff(before: string, after: string): string {
  const a = String(before ?? '').split('\n')
  const b = String(after ?? '').split('\n')
  let added = 0
  let removed = 0
  const max = Math.max(a.length, b.length)
  for (let i = 0; i < max; i += 1) {
    if (a[i] === b[i]) continue
    if (a[i] !== undefined) removed += 1
    if (b[i] !== undefined) added += 1
  }
  return `+${added}/-${removed}（${a.length}→${b.length} 行）`
}
