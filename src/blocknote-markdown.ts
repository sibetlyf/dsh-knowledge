/**
 * BlockNote 0.31.3 的 markdown 解析器有一个已知缺陷：任务列表（`- [ ]` / `- [x]`）
 * 里只要出现空行（松散列表、任务项下的段落/图片/引用等子块），解析就会抛出
 * `blockContainer node does not contain a blockContent node in its children`。
 *
 * 这里在交给 BlockNote 之前，把任务列表内部的空行收紧掉（tight list），
 * 保留任务项的复选框和子块内容不变；任务列表结束后的空行、代码块里的空行
 * 以及普通无序/有序列表的空行都不动。
 */
export function prepareMarkdownForBlockNote(markdown: string): string {
  if (markdown.trim().length === 0) return markdown
  const lines = markdown.split(/\r?\n/)
  const out: string[] = []
  let activeTaskIndent: number | undefined
  let inFence = false
  const indentOf = (line: string): number => {
    const match = /^[ \t]*/u.exec(line)![0]
    let width = 0
    for (const ch of match) width += ch === '\t' ? 4 : 1
    return width
  }
  const isListMarker = (line: string): boolean => /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/u.test(line)
  const isTaskMarker = (line: string): boolean => /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+\[[ xX]\][ \t]+/u.test(line)
  const isFence = (line: string): boolean => /^[ \t]*(```|~~~)/u.test(line)

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    if (isFence(line)) {
      inFence = !inFence
      out.push(line)
      continue
    }
    if (inFence) {
      out.push(line)
      continue
    }
    if (line.trim() === '') {
      // Look ahead to the next non-blank line; a blank line inside an active
      // task list is removed only when more of that list/its children follow.
      if (activeTaskIndent !== undefined) {
        let nextIndex = i + 1
        while (nextIndex < lines.length && lines[nextIndex]!.trim() === '') nextIndex += 1
        const nextLine = lines[nextIndex]
        if (nextLine !== undefined) {
          const nextIndent = indentOf(nextLine)
          const continuesList = nextIndent > activeTaskIndent || (nextIndent === activeTaskIndent && isListMarker(nextLine)) || (nextIndent < activeTaskIndent && isListMarker(nextLine))
          if (continuesList) continue // drop this blank line
        }
      }
      out.push(line)
      continue
    }
    if (isTaskMarker(line)) {
      const indent = indentOf(line)
      activeTaskIndent = activeTaskIndent === undefined ? indent : Math.min(activeTaskIndent, indent)
      out.push(line)
      continue
    }
    const indent = indentOf(line)
    if (activeTaskIndent !== undefined) {
      if (indent > activeTaskIndent) {
        // A continuation/child line of a task item (including nested lists).
        if (isTaskMarker(line)) activeTaskIndent = Math.min(activeTaskIndent, indent)
        out.push(line)
        continue
      }
      // A list item at the same level that is not a task item still belongs to
      // the same list, so keep task context while advancing.
      if (indent === activeTaskIndent && isListMarker(line)) {
        out.push(line)
        continue
      }
      // A less-indented task marker starts an outer task list.
      if (isTaskMarker(line)) {
        activeTaskIndent = indent
        out.push(line)
        continue
      }
      // Any other block at or outside the list's base indent ends task context.
      activeTaskIndent = undefined
    }
    out.push(line)
  }
  return out.join('\n')
}

/**
 * Defensive fallback if BlockNote still rejects a document: drop GFM checkbox
 * markers and parse as a regular tight list rather than leaving a blank editor.
 */
export function fallbackPlainTaskLists(markdown: string): string {
  return markdown.replace(/^([ \t]*(?:[-*+]|\d+[.)])[ \t]+)\[[ xX]\][ \t]+/gmu, '$1')
}
