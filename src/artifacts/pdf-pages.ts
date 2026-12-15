/**
 * Page-level PDF text through poppler's pdftotext.
 *
 * The built-in TypeScript extractor scans content streams without a page tree,
 * so it cannot say which page a sentence came from. pdftotext writes one form
 * feed per page, which gives real page boundaries for indexing and lets a mixed
 * document OCR only the pages that have no text layer.
 */
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractPdfWithPdfjs } from './pdf-engine.js'

export interface PdfPageText {
  page: number
  text: string
}

export interface PdfDocumentText {
  pages: PdfPageText[]
  totalPages: number
  title?: string
  engine: 'pdfjs+poppler' | 'pdfjs' | 'poppler'
}

/**
 * 首选解析入口：
 *  - PDF.js 提供可靠的逐页文本、真实页数与文档标题（无外部依赖）；
 *  - 本机有 poppler（pdftotext -layout）时，用它保留排版的页文本替换同页内容；
 *  - PDF.js 失败时退回 poppler；两者都不可用返回 undefined，由调用方回退到内置扫描器。
 */
export async function extractPdfDocument(bytes: Buffer, options: { maxPages?: number } = {}): Promise<PdfDocumentText | undefined> {
  let pdfjsPages: PdfPageText[] | undefined
  let totalPages = 0
  let title: string | undefined
  try {
    const result = await extractPdfWithPdfjs(bytes, options.maxPages === undefined ? {} : { maxPages: options.maxPages })
    pdfjsPages = result.pages
    totalPages = result.totalPages
    title = result.title
  } catch { pdfjsPages = undefined }
  const popplerPages = await extractPdfPages(bytes)
  if (pdfjsPages !== undefined) {
    if (popplerPages !== undefined && popplerPages.length > 0) {
      const count = Math.max(totalPages, pdfjsPages.length, popplerPages.length)
      const cap = options.maxPages !== undefined && options.maxPages > 0 ? Math.min(count, options.maxPages) : count
      const merged: PdfPageText[] = []
      for (let index = 0; index < cap; index += 1) {
        const pdfText = pdfjsPages.find(page => page.page === index + 1)?.text ?? ''
        const popText = popplerPages.find(page => page.page === index + 1)?.text ?? ''
        merged.push({ page: index + 1, text: popText.trim().length > 0 ? popText : pdfText })
      }
      return { pages: merged, totalPages: count, ...title === undefined ? {} : { title }, engine: 'pdfjs+poppler' }
    }
    return { pages: pdfjsPages, totalPages, ...title === undefined ? {} : { title }, engine: 'pdfjs' }
  }
  if (popplerPages !== undefined && popplerPages.length > 0) {
    return { pages: popplerPages, totalPages: popplerPages.length, engine: 'poppler' }
  }
  return undefined
}

/** Returns undefined when the rasteriser is unavailable or produced nothing. */
export async function extractPdfPages(bytes: Buffer): Promise<PdfPageText[] | undefined> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-knowledge-pdftotext-'))
  try {
    const source = join(directory, 'source.pdf')
    const output = join(directory, 'pages.txt')
    await writeFile(source, bytes)
    const ok = await new Promise<boolean>(resolve => {
      execFile('pdftotext', ['-layout', '-enc', 'UTF-8', source, output], { windowsHide: true, timeout: 300_000 }, error => resolve(error === null))
    })
    if (!ok) return undefined
    const raw = await readFile(output, 'utf8').catch(() => '')
    if (raw.trim().length === 0) return undefined
    const parts = raw.split('\f')
    // pdftotext 每页末尾带一个换页符，最后会多出一个空片段。
    while (parts.length > 1 && parts[parts.length - 1] !== undefined && parts[parts.length - 1]!.trim().length === 0) parts.pop()
    return parts.map((text, index) => ({
      page: index + 1,
      text: text.replace(/[ \t]+\n/gu, '\n').trim(),
    }))
  } catch {
    return undefined
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined)
  }
}

/** Pages whose text layer is effectively empty; only these need recognition. */
export function pagesWithoutText(pages: readonly PdfPageText[], minimumChars = 12): number[] {
  return pages.filter(page => page.text.trim().length < minimumChars).map(page => page.page)
}

/** Markdown body that keeps page boundaries, used for indexing and preview. */
export function pagesToMarkdown(pages: readonly PdfPageText[]): string {
  return pages
    .filter(page => page.text.trim().length > 0)
    .map(page => `## 第 ${page.page} 页\n\n${page.text.trim()}`)
    .join('\n\n')
}
