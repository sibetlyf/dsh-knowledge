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

export interface PdfPageText {
  page: number
  text: string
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
    return raw.split('\f').map((text, index) => ({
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
