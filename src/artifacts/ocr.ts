/**
 * OCR fallback for uploaded images and scanned PDFs.
 *
 * Parsing always wins: this runs only when the normal extractor produced no
 * text. Office documents are never sent here.
 */
import { execFile } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface OcrOptions {
  baseUrl: string
  apiKey: string
  model: string
  timeoutMs: number
  /** Pages recognised per document; undefined or 0 means every page. */
  maxPages?: number
}

const INSTRUCTION = '提取图片中的全部文字。保持原有阅读顺序与换行，公式用纯文本表示；不要解释、不要总结，只输出识别到的文字。'
const RENDER_DPI = 180
/** Pages recognised at the same time; output order stays the page order. */
const PDF_OCR_CONCURRENCY = 4

export async function recognizeDocument(bytes: Buffer, mediaType: string, options: OcrOptions): Promise<string | undefined> {
  const dataUrl = 'data:' + mediaType + ';base64,' + bytes.toString('base64')
  const response = await fetch(options.baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + options.apiKey },
    body: JSON.stringify({
      model: options.model,
      temperature: 0,
      max_tokens: 4096,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: INSTRUCTION },
          { type: 'image_url', image_url: { url: dataUrl } },
        ],
      }],
    }),
    signal: AbortSignal.timeout(options.timeoutMs),
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error('OCR 失败（HTTP ' + response.status + '）' + detail.slice(0, 200))
  }
  const payload = await response.json() as { choices?: Array<{ message?: { content?: unknown } }> }
  const content = payload.choices?.[0]?.message?.content
  if (typeof content !== 'string') return undefined
  const trimmed = content.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

/**
 * Rasterise the first pages of a PDF with poppler's pdftoppm, then OCR each page.
 * Returns undefined when the rasteriser is unavailable or produced nothing.
 */
export async function recognizePdf(bytes: Buffer, options: OcrOptions): Promise<string | undefined> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-knowledge-ocr-'))
  try {
    const source = join(directory, 'source.pdf')
    await writeFile(source, bytes)
    const prefix = join(directory, 'page')
    const rendered = await new Promise<boolean>(resolve => {
      execFile('pdftoppm', ['-r', String(RENDER_DPI), '-png', source, prefix], { windowsHide: true, timeout: 3_600_000 }, error => resolve(error === null))
    })
    if (!rendered) return undefined
    const allPages = (await readdir(directory)).filter(name => name.startsWith('page') && name.endsWith('.png')).sort()
    const pages = options.maxPages !== undefined && options.maxPages > 0 ? allPages.slice(0, options.maxPages) : allPages
    if (pages.length === 0) return undefined
    const results: Array<string | undefined> = new Array(pages.length)
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < pages.length) {
        const index = cursor
        cursor += 1
        const page = pages[index]
        if (page === undefined) continue
        const pageBytes = await readFile(join(directory, page)).catch(() => undefined)
        if (pageBytes === undefined) continue
        results[index] = await recognizeDocument(pageBytes, 'image/png', options).catch(() => undefined)
      }
    }
    await Promise.all(Array.from({ length: Math.min(PDF_OCR_CONCURRENCY, pages.length) }, worker))
    const parts: string[] = []
    for (const [index, page] of results.entries()) {
      if (page === undefined || page.trim().length === 0) continue
      parts.push('--- 第 ' + (index + 1) + ' 页 ---\n' + page.trim())
    }
    return parts.length === 0 ? undefined : parts.join('\n\n')
  } catch {
    return undefined
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {})
  }
}
