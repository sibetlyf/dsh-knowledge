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
/** Pages rasterised per batch: a batch is released before the next one starts. */
const PDF_RENDER_BATCH = 8

export async function recognizeDocument(
  bytes: Buffer,
  mediaType: string,
  options: OcrOptions,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const dataUrl = 'data:' + mediaType + ';base64,' + bytes.toString('base64')
  const timeout = AbortSignal.timeout(options.timeoutMs)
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
    signal: signal === undefined ? timeout : AbortSignal.any([timeout, signal]),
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
 * Rasterise a PDF with poppler's pdftoppm in small batches and OCR each batch,
 * releasing page images as it goes. Returns undefined when nothing was read.
 */
export async function recognizePdf(bytes: Buffer, options: OcrOptions, signal?: AbortSignal, onlyPages?: readonly number[]): Promise<string | undefined> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-knowledge-ocr-'))
  try {
    const source = join(directory, 'source.pdf')
    await writeFile(source, bytes)
    // When the caller knows which pages lack a text layer, render only those.
    const targets = onlyPages === undefined || onlyPages.length === 0
      ? undefined
      : [...new Set(onlyPages)].filter(page => Number.isFinite(page) && page > 0).sort((left, right) => left - right)
    const limit = options.maxPages !== undefined && options.maxPages > 0 ? options.maxPages : Number.POSITIVE_INFINITY
    const parts: string[] = []
    const runs: Array<{ first: number; last: number }> = []
    if (targets === undefined) {
      let first = 1
      while (first <= limit && runs.length < 10_000) {
        const last = limit === Number.POSITIVE_INFINITY ? first + PDF_RENDER_BATCH - 1 : Math.min(first + PDF_RENDER_BATCH - 1, limit)
        runs.push({ first, last })
        first = last + 1
      }
    } else {
      for (const page of targets.slice(0, limit === Number.POSITIVE_INFINITY ? targets.length : limit)) {
        const previous = runs[runs.length - 1]
        if (previous !== undefined && page === previous.last + 1) previous.last = page
        else runs.push({ first: page, last: page })
      }
    }
    for (const run of runs) {
      if (signal?.aborted === true) break
      const prefix = join(directory, `b${run.first}`)
      const rendered = await new Promise<boolean>(resolve => {
        execFile('pdftoppm', ['-r', String(RENDER_DPI), '-f', String(run.first), '-l', String(run.last), '-png', source, prefix], { windowsHide: true, timeout: 600_000 }, error => resolve(error === null))
      })
      if (!rendered) break
      const batch = (await readdir(directory)).filter(name => name.startsWith(`b${run.first}-`) && name.endsWith('.png')).sort()
      if (batch.length === 0) break
      const results: Array<string | undefined> = new Array(batch.length)
      let cursor = 0
      const worker = async (): Promise<void> => {
        while (cursor < batch.length) {
          if (signal?.aborted === true) return
          const index = cursor
          cursor += 1
          const page = batch[index]
          if (page === undefined) continue
          const pageBytes = await readFile(join(directory, page)).catch(() => undefined)
          if (pageBytes === undefined) continue
          results[index] = await recognizeDocument(pageBytes, 'image/png', options, signal).catch(() => undefined)
        }
      }
      await Promise.all(Array.from({ length: Math.min(PDF_OCR_CONCURRENCY, batch.length) }, worker))
      for (const [index, text] of results.entries()) {
        if (text === undefined || text.trim().length === 0) continue
        parts.push('--- 第 ' + (run.first + index) + ' 页 ---\n' + text.trim())
      }
      await Promise.all(batch.map(name => rm(join(directory, name), { force: true }).catch(() => undefined)))
    }
    return parts.length === 0 ? undefined : parts.join('\n\n')
  } catch {
    return undefined
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined)
  }
}
