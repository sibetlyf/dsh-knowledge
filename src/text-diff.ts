/** Accurate line diff (LCS after trimming common prefix/suffix) with a bounded-memory fallback. */
export interface DiffLine {
  type: 'same' | 'add' | 'remove'
  text: string
  oldLine?: number
  newLine?: number
}

const MAX_CELLS = 4_000_000

export function diffLines(before: string, after: string): DiffLine[] {
  if (before === after) return []
  const left = before.replace(/\r\n?/gu, '\n').split('\n')
  const right = after.replace(/\r\n?/gu, '\n').split('\n')
  let prefix = 0
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) prefix += 1
  let suffix = 0
  while (suffix < left.length - prefix && suffix < right.length - prefix
    && left[left.length - 1 - suffix] === right[right.length - 1 - suffix]) suffix += 1
  const a = left.slice(prefix, left.length - suffix)
  const b = right.slice(prefix, right.length - suffix)
  const operations: DiffLine[] = []

  if (a.length * b.length > MAX_CELLS) {
    // Extremely large changed regions: keep the common prefix/suffix and mark
    // the middle as replacement instead of allocating an unbounded DP table.
    for (let i = 0; i < a.length; i += 1) if (a[i]!.trim().length > 0) operations.push({ type: 'remove', text: a[i]!, oldLine: prefix + i + 1 })
    for (let j = 0; j < b.length; j += 1) if (b[j]!.trim().length > 0) operations.push({ type: 'add', text: b[j]!, newLine: prefix + j + 1 })
    return operations
  }

  const width = b.length + 1
  const dp = new Uint32Array((a.length + 1) * width)
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      dp[i * width + j] = a[i] === b[j]
        ? dp[(i + 1) * width + j + 1]! + 1
        : Math.max(dp[(i + 1) * width + j]!, dp[i * width + j + 1]!)
    }
  }
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1
      j += 1
    } else if (dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!) {
      if (a[i]!.trim().length > 0) operations.push({ type: 'remove', text: a[i]!, oldLine: prefix + i + 1 })
      i += 1
    } else {
      if (b[j]!.trim().length > 0) operations.push({ type: 'add', text: b[j]!, newLine: prefix + j + 1 })
      j += 1
    }
  }
  while (i < a.length) {
    if (a[i]!.trim().length > 0) operations.push({ type: 'remove', text: a[i]!, oldLine: prefix + i + 1 })
    i += 1
  }
  while (j < b.length) {
    if (b[j]!.trim().length > 0) operations.push({ type: 'add', text: b[j]!, newLine: prefix + j + 1 })
    j += 1
  }
  return operations
}
