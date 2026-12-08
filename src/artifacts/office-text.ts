import { readZipEntries } from './zip.js'
import * as XLSX from 'xlsx'

/**
 * Dependency-free text extraction for Office Open XML and OpenDocument
 * artifacts. The archiver indexes the user-visible text so archived deck,
 * report and spreadsheet deliverables stay searchable in the knowledge base.
 * Only container members are read; macros, embedded objects and images are
 * never executed or inflated beyond the shared zip bounds.
 */

export type OfficeKind = 'docx' | 'pptx' | 'xlsx' | 'odf'

const OFFICE_EXTENSIONS: Record<string, OfficeKind> = {
  docx: 'docx',
  docm: 'docx',
  dotx: 'docx',
  pptx: 'pptx',
  pptm: 'pptx',
  ppsx: 'pptx',
  xlsx: 'xlsx',
  xlsm: 'xlsx',
  odt: 'odf',
  ott: 'odf',
  ods: 'odf',
  ots: 'odf',
  odp: 'odf',
  otp: 'odf',
}

/** Normalized Office kind for one extension, or undefined for other files. */
export function officeKind(extension: string): OfficeKind | undefined {
  return OFFICE_EXTENSIONS[extension.replace(/^\./u, '').toLowerCase()]
}

/** Extract bounded plain text from an Office/ODF buffer; never throws for unknown content. */
export function extractOfficeText(extension: string, buffer: Buffer, maxChars: number): string {
  const kind = officeKind(extension)
  if (kind === undefined) return ''
  const isOdf = kind === 'odf'
  const entries = readZipEntries(buffer, {
    match: name => isOdf ? name === 'content.xml' : /^(word|ppt|xl)\//u.test(name) && name.endsWith('.xml'),
    maxEntries: 512,
    maxEntryBytes: 24 * 1024 * 1024,
    maxTotalBytes: 48 * 1024 * 1024,
  })
  if (isOdf) {
    const content = entries.get('content.xml')
    return content === undefined ? '' : clip(xmlText(content.toString('utf8')), maxChars)
  }
  if (kind === 'docx') return clip(docxText(entries), maxChars)
  if (kind === 'pptx') return clip(pptxText(entries), maxChars)
  return clip(xlsxSpreadsheetText(buffer, maxChars), maxChars)
}

function docxText(entries: Map<string, Buffer>): string {
  const parts: string[] = []
  const main = entries.get('word/document.xml')
  if (main !== undefined) parts.push(docxBodyMarkdown(main.toString('utf8')))
  const headers = [...entries.keys()]
    .filter(name => /^word\/(header|footer)\d*\.xml$/u.test(name))
    .sort()
  for (const name of headers) {
    const data = entries.get(name)
    if (data !== undefined) {
      const text = xmlText(data.toString('utf8'))
      if (text.length > 0) parts.push(`<!-- ${name.split('/').pop()} -->\n${text}`)
    }
  }
  for (const name of ['word/footnotes.xml', 'word/endnotes.xml']) {
    const data = entries.get(name)
    if (data !== undefined) {
      const text = xmlText(data.toString('utf8'))
      if (text.length > 0) parts.push(text)
    }
  }
  return parts.filter(part => part.length > 0).join('\n\n')
}

function docxBodyMarkdown(xml: string): string {
  const body = /<w:body\b[^>]*>([\s\S]*?)<\/w:body>/u.exec(xml)?.[1] ?? xml
  const blocks: string[] = []
  const pattern = /<w:tbl\b[\s\S]*?<\/w:tbl>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/gu
  let match: RegExpExecArray | null
  while ((match = pattern.exec(body)) !== null) {
    const block = match[0]
    if (/^<w:tbl\b/u.test(block)) {
      const table = tableMarkdown(block)
      if (table.length > 0) blocks.push(table)
      continue
    }
    const text = xmlText(block).replace(/\n+/gu, ' ').trim()
    if (text.length === 0) continue
    const style = /\bw:pStyle\b[^>]*w:val="([^"]+)"/u.exec(block)?.[1] ?? ''
    const outline = /\bw:outlineLvl\b[^>]*w:val="(\d+)"/u.exec(block)?.[1]
    const heading = /^Heading\s*([1-6])$/iu.exec(style)?.[1] ?? (outline === undefined ? undefined : String(Math.min(6, Number(outline) + 1)))
    blocks.push(heading === undefined ? text : `${'#'.repeat(Number(heading))} ${text}`)
  }
  return blocks.join('\n\n').trim()
}

function tableMarkdown(xml: string): string {
  const rows = [...xml.matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/gu)].map(match => match[0])
  const previous: string[] = []
  const parsed: string[][] = []
  for (const row of rows) {
    const cells = [...row.matchAll(/<w:tc\b[\s\S]*?<\/w:tc>/gu)].map(match => match[0])
    const values: string[] = []
    for (let index = 0; index < cells.length; index += 1) {
      const cell = cells[index] ?? ''
      const mergedContinue = /\bw:vMerge\b(?![^>]*w:val="restart")[^>]*\/?>/u.test(cell)
      let value = xmlText(cell).replace(/\s*\n\s*/gu, ' ').replace(/\|/gu, '\\|').trim()
      if (value.length === 0 && mergedContinue) value = previous[index] ?? ''
      values.push(value)
    }
    previous.splice(0, previous.length, ...values)
    if (values.some(value => value.length > 0)) parsed.push(values)
  }
  if (parsed.length === 0) return ''
  const width = Math.max(...parsed.map(row => row.length))
  const normalized = parsed.map(row => Array.from({ length: width }, (_value, index) => row[index] ?? ''))
  const header = normalized[0] ?? []
  const body = normalized.slice(1)
  return [
    `| ${header.join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
    ...body.map(row => `| ${row.join(' | ')} |`),
  ].join('\n')
}

function pptxText(entries: Map<string, Buffer>): string {
  const slides = [...entries.keys()]
    .map(name => ({ name, index: Number(/^ppt\/slides\/slide(\d+)\.xml$/u.exec(name)?.[1] ?? Number.NaN) }))
    .filter(item => Number.isFinite(item.index))
    .sort((left, right) => left.index - right.index)
  const parts: string[] = []
  for (const slide of slides) {
    const data = entries.get(slide.name)
    if (data === undefined) continue
    const text = xmlText(data.toString('utf8'))
    const notesData = entries.get(`ppt/notesSlides/notesSlide${slide.index}.xml`)
    const notes = notesData === undefined ? '' : xmlText(notesData.toString('utf8'))
    if (text.length === 0 && notes.length === 0) continue
    const block = [`## [Slide ${slide.index}]`, text.trim(), notes.trim() ? `### 演讲者备注\n${notes.trim()}` : '']
      .filter(part => part.length > 0)
      .join('\n\n')
    parts.push(block)
  }
  return parts.join('\n\n')
}

function xlsxSpreadsheetText(buffer: Buffer, maxChars: number): string {
  try {
    const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true })
    const parts: string[] = []
    let used = 0
    for (const name of workbook.SheetNames) {
      const sheet = workbook.Sheets[name]
      if (sheet === undefined) continue
      const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: '', blankrows: false }) as unknown[][]
      const merges = (sheet['!merges'] ?? []) as XLSX.Range[]
      for (const merge of merges) {
        const source = matrix[merge.s.r]?.[merge.s.c]
        if (source === undefined || source === '') continue
        for (let row = merge.s.r; row <= merge.e.r; row += 1) {
          const targetRow = matrix[row] ?? []
          for (let column = merge.s.c; column <= merge.e.c; column += 1) targetRow[column] = source
          matrix[row] = targetRow
        }
      }
      const width = Math.min(20, matrix.reduce((max, row) => Math.max(max, row.length), 0))
      const rows = matrix.slice(0, 30).map(row => row.slice(0, width).map(value => String(value ?? '').replace(/\|/gu, '\\|').replace(/\r?\n/gu, ' ')))
      if (rows.length === 0) continue
      const header = (rows[0] ?? []).map((value, index) => value || `列${index + 1}`)
      const body = rows.slice(1)
      const table = [
        `| ${header.join(' | ')} |`,
        `| ${header.map(() => '---').join(' | ')} |`,
        ...body.map(row => `| ${row.join(' | ')} |`),
      ].join('\n')
      const block = `## 工作表：${name}\n\n共 ${matrix.length} 行 × ${width} 列（预览前 30 行）\n\n${table}`
      if (used + block.length > maxChars) {
        parts.push(block.slice(0, Math.max(0, maxChars - used)))
        break
      }
      parts.push(block)
      used += block.length
    }
    return parts.join('\n\n')
  } catch {
    const entries = readZipEntries(buffer, {
      match: name => name.startsWith('xl/') && name.endsWith('.xml'),
      maxEntries: 512,
      maxEntryBytes: 24 * 1024 * 1024,
      maxTotalBytes: 48 * 1024 * 1024,
    })
    return xlsxText(entries, maxChars)
  }
}

function xlsxText(entries: Map<string, Buffer>, maxChars: number): string {
  const shared = parseSharedStrings(entries.get('xl/sharedStrings.xml')?.toString('utf8') ?? '')
  const names = parseSheetNames(entries.get('xl/workbook.xml')?.toString('utf8') ?? '')
  const sheets = [...entries.keys()]
    .map(name => ({ name, index: Number(/^xl\/worksheets\/sheet(\d+)\.xml$/u.exec(name)?.[1] ?? Number.NaN) }))
    .filter(item => Number.isFinite(item.index))
    .sort((left, right) => left.index - right.index)
  const parts: string[] = []
  let used = 0
  for (const sheet of sheets) {
    const data = entries.get(sheet.name)
    if (data === undefined) continue
    const title = names[sheet.index - 1] ?? `Sheet${sheet.index}`
    const table = sheetToTsv(data.toString('utf8'), shared, Math.max(0, maxChars - used))
    if (table.length === 0) continue
    const block = `## ${title}\n${table}`
    used += block.length
    parts.push(block)
    if (used >= maxChars) break
  }
  return parts.join('\n\n')
}

function parseSharedStrings(xml: string): string[] {
  const values: string[] = []
  const itemPattern = /<si\b[^>]*>([\s\S]*?)<\/si>/gu
  let match: RegExpExecArray | null
  while ((match = itemPattern.exec(xml)) !== null) {
    const inner = match[1] ?? ''
    const text = [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gu)]
      .map(part => decodeEntities(part[1] ?? ''))
      .join(' ')
    values.push(text)
    if (values.length >= 100_000) break
  }
  return values
}

function parseSheetNames(xml: string): string[] {
  return [...xml.matchAll(/<sheet\b[^>]*\bname="([^"]*)"/gu)].map(match => decodeEntities(match[1] ?? ''))
}

function sheetToTsv(xml: string, shared: readonly string[], budget: number): string {
  const lines: string[] = []
  let used = 0
  const rowPattern = /<row\b[^>]*>([\s\S]*?)<\/row>/gu
  let rowMatch: RegExpExecArray | null
  while ((rowMatch = rowPattern.exec(xml)) !== null && lines.length < 5000 && used < budget) {
    const row = rowMatch[1] ?? ''
    const cells: string[] = []
    const cellPattern = /<c\b([^>]*)>([\s\S]*?)<\/c>/gu
    let cellMatch: RegExpExecArray | null
    while ((cellMatch = cellPattern.exec(row)) !== null && cells.length < 64) {
      const attributes = cellMatch[1] ?? ''
      const inner = cellMatch[2] ?? ''
      const column = columnIndex(/\br="([A-Za-z]+)\d+"/u.exec(attributes)?.[1])
      while (column !== undefined && cells.length < column) cells.push('')
      const type = /\bt="([^"]*)"/u.exec(attributes)?.[1]
      const value = cellValue(type, inner, shared)
      if (column === undefined) cells.push(value)
      else cells[column] = value
    }
    const line = cells.map(cell => cell.replace(/[\t\r\n]+/gu, ' ')).join('\t').replace(/\t+$/u, '')
    if (line.trim().length > 0) {
      lines.push(line)
      used += line.length + 1
    }
  }
  return lines.join('\n')
}

function cellValue(type: string | undefined, inner: string, shared: readonly string[]): string {
  if (type === 's') {
    const index = Number(extractTag(inner, 'v'))
    return Number.isInteger(index) ? shared[index] ?? '' : ''
  }
  if (type === 'inlineStr') {
    return [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gu)].map(match => decodeEntities(match[1] ?? '')).join(' ')
  }
  if (type === 'b') return extractTag(inner, 'v') === '1' ? 'TRUE' : 'FALSE'
  return decodeEntities(extractTag(inner, 'v'))
}

function extractTag(xml: string, tag: string): string {
  return new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'u').exec(xml)?.[1] ?? ''
}

function columnIndex(letters: string | undefined): number | undefined {
  if (letters === undefined || !/^[A-Za-z]{1,3}$/u.test(letters)) return undefined
  let value = 0
  for (const letter of letters.toUpperCase()) value = value * 26 + (letter.charCodeAt(0) - 64)
  return value - 1
}

const PARAGRAPH_END = /<\/(?:w:p|a:p|text:p|text:h|table:table-row|w:tr)>/gu
const CELL_END = /<\/(?:w:tc|table:table-cell)>/gu
const BREAK_TAG = /<(?:w:br|w:cr|text:line-break)\b[^>]*\/>/gu
const TAB_TAG = /<(?:w:tab|text:tab)\b[^>]*\/>/gu
const SPACE_TAG = /<(?:text:s|w:softHyphen)\b[^>]*\/>/gu

/** Flatten one WordprocessingML/presentation/ODF XML member into plain text. */
export function xmlText(xml: string): string {
  const text = xml
    .replace(TAB_TAG, '\t')
    .replace(SPACE_TAG, ' ')
    .replace(BREAK_TAG, '\n')
    .replace(CELL_END, '\t')
    .replace(PARAGRAPH_END, '\n')
    .replace(/<[^>]+>/gu, '')
  return decodeEntities(text)
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
}

export function decodeEntities(value: string): string {
  return value.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/gu, (entity, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16)
      return Number.isFinite(code) ? safeCodePoint(code) : entity
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10)
      return Number.isFinite(code) ? safeCodePoint(code) : entity
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? entity
  })
}

function safeCodePoint(code: number): string {
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return ''
  try { return String.fromCodePoint(code) } catch { return '' }
}

function clip(text: string, maxChars: number): string {
  const trimmed = text.trim()
  return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, Math.max(0, maxChars))}\n\n…（内容已截断）`
}
