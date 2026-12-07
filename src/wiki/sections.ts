/**
 * 把一条知识条目的正文切成 Wiki 编译用的章节。
 *
 * 规则（简单、可预测，宁可多切也不丢内容）：
 *  · 以 Markdown 二/三级标题（`##` / `###`）为界；
 *  · 没有标题时整篇作为一节，标题取条目自身标题；
 *  · 每节都带 chunk id（`<entryId>#sN`），供 Wiki 页做引用校验；
 *  · 超长正文按段落切到 chunk 里，避免单块过大撑爆提示词。
 */
export interface EntrySection {
  heading: string
  chunks: { id: string; text: string }[]
}

const MAX_CHUNK_CHARS = 1200

function chunkText(text: string): string[] {
  const body = text.trim()
  if (body.length === 0) return ['']
  if (body.length <= MAX_CHUNK_CHARS) return [body]
  const parts: string[] = []
  let rest = body
  while (rest.length > MAX_CHUNK_CHARS) {
    let cut = rest.lastIndexOf('\n', MAX_CHUNK_CHARS)
    if (cut <= 0) cut = MAX_CHUNK_CHARS
    parts.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest.length > 0) parts.push(rest)
  return parts
}

export function splitEntrySections(body: string, fallbackTitle = '正文'): EntrySection[] {
  const text = String(body ?? '').replace(/\r\n/g, '\n')
  if (text.trim().length === 0) return [{ heading: fallbackTitle, chunks: [{ id: 's0', text: '' }] }]

  const lines = text.split('\n')
  const sections: { heading: string; body: string[] }[] = []
  let current: { heading: string; body: string[] } | undefined
  for (const line of lines) {
    const heading = /^(#{2,3})\s+(.+?)\s*$/.exec(line)
    if (heading) {
      if (current) sections.push(current)
      current = { heading: heading[2] as string, body: [] }
      continue
    }
    if (!current) current = { heading: fallbackTitle, body: [] }
    current.body.push(line)
  }
  if (current) sections.push(current)

  return sections
    .map((section, sectionIndex) => ({
      heading: section.heading,
      chunks: chunkText(section.body.join('\n')).map((chunk, chunkIndex) => ({
        id: `s${sectionIndex}c${chunkIndex}`,
        text: chunk,
      })),
    }))
    .filter((section) => section.chunks.some((chunk) => chunk.text.length > 0))
}
