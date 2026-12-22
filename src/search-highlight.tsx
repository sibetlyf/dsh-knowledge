import type { ReactElement, ReactNode } from 'react'

/** Split a search query into highlightable terms without discarding CJK phrases. */
export function highlightTerms(query: string): string[] {
  return [...new Set(query.trim().toLowerCase().split(/[\s,，、;；|]+/u).map(term => term.trim()).filter(Boolean))]
    .filter(term => term.length > 0)
    .sort((left, right) => right.length - left.length)
}

/** Render text with case-insensitive search hits wrapped in <mark>. */
export function HighlightText({ text, query }: { text: string; query?: string | undefined }): ReactElement {
  const terms = query === undefined ? [] : highlightTerms(query)
  if (text.length === 0 || terms.length === 0) return <>{text}</>
  const lower = text.toLowerCase()
  const ranges: Array<[number, number]> = []
  for (const term of terms) {
    let from = 0
    while (from < lower.length) {
      const index = lower.indexOf(term, from)
      if (index < 0) break
      ranges.push([index, index + term.length])
      from = index + Math.max(1, term.length)
    }
  }
  if (ranges.length === 0) return <>{text}</>
  ranges.sort((left, right) => left[0] - right[0] || left[1] - right[1])
  const merged: Array<[number, number]> = []
  for (const range of ranges) {
    const last = merged[merged.length - 1]
    if (last !== undefined && range[0] <= last[1]) last[1] = Math.max(last[1], range[1])
    else merged.push([range[0], range[1]])
  }
  const nodes: ReactNode[] = []
  let cursor = 0
  for (const [start, end] of merged) {
    if (start > cursor) nodes.push(text.slice(cursor, start))
    nodes.push(<mark key={`${start}-${end}`} className="dsh-knowledge-search-hit">{text.slice(start, end)}</mark>)
    cursor = end
  }
  if (cursor < text.length) nodes.push(text.slice(cursor))
  return <>{nodes}</>
}
