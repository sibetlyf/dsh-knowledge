/**
 * pdfjs-dist 引擎：Mozilla PDF.js 的官方式文本提取，支持真实页数 / 逐页文本 / 文档标题。
 *
 * 相比早先手写的 stream 扫描器，PDF.js 正确处理 FlateDecode 之外的对象流、
 * ToUnicode CMap / CID 字体、加密（有密码时抛错）与页面树，是可靠的纯 JS 基线。
 * poppler 的 pdftotext -layout 仍然可用时优先用于保留排版。
 */
import { createRequire } from 'node:module'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import type { PdfPageText } from './pdf-pages.js'

export interface PdfEngineResult {
  pages: PdfPageText[]
  totalPages: number
  title?: string
}

export interface PdfEngineOptions {
  /** 最多解析多少页；undefined 表示全部（受 pages 选择限制）。 */
  maxPages?: number
  /** 1-based 页码选择；undefined 表示全部页。 */
  pages?: readonly number[]
  signal?: AbortSignal
}

const require = createRequire(import.meta.url)

function standardFontDataUrl(): string | undefined {
  try {
    const packageRoot = require.resolve('pdfjs-dist/package.json').replace(/[\\/]package\.json$/u, '')
    return `${packageRoot}/standard_fonts/`
  } catch { return undefined }
}

/** 用 PDF.js 逐页提取文本；失败时抛错，由调用方决定回退方式。 */
export async function extractPdfWithPdfjs(bytes: Buffer, options: PdfEngineOptions = {}): Promise<PdfEngineResult> {
  // pdfjs 会接管缓冲区，必须给普通 Uint8Array 副本而不是 Buffer 视图。
  const data = Uint8Array.from(bytes)
  const fontUrl = standardFontDataUrl()
  const task = getDocument({
    data,
    ...fontUrl === undefined ? {} : { standardFontDataUrl: fontUrl },
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: 0,
  })
  const document = await task.promise
  try {
    const totalPages = document.numPages
    let title: string | undefined
    try {
      const metadata = await document.getMetadata()
      const info = metadata.info as Record<string, unknown> | undefined
      if (typeof info?.Title === 'string' && info.Title.trim().length > 0) title = info.Title.trim()
    } catch { /* metadata is optional */ }
    const wanted = options.pages !== undefined && options.pages.length > 0
      ? [...new Set(options.pages)].filter(page => Number.isInteger(page) && page >= 1 && page <= totalPages).sort((a, b) => a - b)
      : Array.from({ length: totalPages }, (_, index) => index + 1)
    const cap = options.maxPages !== undefined && options.maxPages > 0 ? Math.min(wanted.length, options.maxPages) : wanted.length
    const pages: PdfPageText[] = []
    for (const pageNumber of wanted.slice(0, cap)) {
      if (options.signal?.aborted === true) break
      const page = await document.getPage(pageNumber)
      const content = await page.getTextContent()
      let text = ''
      for (const item of content.items as Array<{ str?: string; hasEOL?: boolean }>) {
        if (typeof item.str === 'string') text += item.str
        text += item.hasEOL === true ? '\n' : ' '
      }
      pages.push({
        page: pageNumber,
        text: text.replace(/[ \t]+\n/gu, '\n').replace(/[ \t]{2,}/gu, ' ').trim(),
      })
      try { page.cleanup?.() } catch { /* old pdfjs versions */ }
    }
    return { pages, totalPages, ...title === undefined ? {} : { title } }
  } finally {
    try { await task.destroy() } catch { /* ignore */ }
  }
}
