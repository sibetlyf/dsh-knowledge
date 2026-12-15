import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { extname, isAbsolute, resolve } from 'node:path'
import { extractOfficeText, officeKind } from './artifacts/office-text.js'
import { extractPdfText } from './pdf-parser.js'
import { extractPdfDocument, pagesToMarkdown, pagesWithoutText } from './artifacts/pdf-pages.js'
import { imageMimeType, ocrImage, type OcrConfig } from './ocr.js'

export interface LinkedSourceInput {
  path: string
  title?: string
  group?: string
  knowledgeBaseId?: string
  fuelRole?: 'none' | 'sop' | 'spec' | 'template' | 'postmortem'
  maxChars?: number
  ocr?: OcrConfig
}

export interface LinkedSourceFile {
  path: string
  title: string
  extension: string
  sha256: string
  size: number
  mtimeMs: number
  text: string
  truncated: boolean
  /** 扫描版 / 混合型 PDF 中缺少文字层、需要后台 OCR 的页码（1-based）。 */
  pdfMissingPages?: number[]
}

export interface LinkedSourceResult {
  entryId: string
  title: string
  knowledgeBaseId: string
  storageMode: 'linked'
  sourcePath: string
  sha256: string
  size: number
  mtimeMs: number
  chars: number
  truncated: boolean
  refreshed: boolean
}

const MAX_BYTES = 32 * 1024 * 1024

export async function readLinkedSource(input: LinkedSourceInput): Promise<LinkedSourceFile> {
  if (typeof input.path !== 'string' || input.path.trim().length === 0) throw new Error('文件路径不能为空')
  const absolute = resolve(input.path.trim())
  if (!isAbsolute(absolute)) throw new Error('必须使用绝对文件路径')
  const info = await stat(absolute)
  if (!info.isFile()) throw new Error(`不是文件：${absolute}`)
  if (info.size > MAX_BYTES) throw new Error(`文件超过 ${Math.round(MAX_BYTES / 1024 / 1024)} MiB 上限`)
  const extension = extname(absolute).replace(/^\./u, '').toLowerCase()
  if (extension.length === 0) throw new Error('文件没有扩展名，无法判断解析方式')
  const bytes = await readFile(absolute)
  const maxChars = Math.max(1_000, Math.min(input.maxChars ?? 46_000, 200_000))
  let text = ''
  let pdfMissingPages: number[] = []
  if (['md', 'markdown', 'mdx', 'txt', 'text', 'log', 'csv', 'tsv', 'json'].includes(extension)) {
    text = bytes.toString('utf8')
  } else if (extension === 'pdf') {
    // PDF.js 为主（逐页、真实页数、标题）；poppler 可用时保留排版；都不可用再回退内置扫描器。
    // 缺文字层的页（扫描页）不报错，而是记入 pdfMissingPages，由后台 OCR 识别后追加到正文。
    const limited = bytes.subarray(0, MAX_BYTES)
    const document = await extractPdfDocument(limited)
    if (document !== undefined) {
      pdfMissingPages = pagesWithoutText(document.pages)
      const markdown = pagesToMarkdown(document.pages)
      if (markdown.trim().length > 0) text = markdown
    }
    if (text.trim().length === 0) {
      try { text = extractPdfText(limited) } catch { text = '' }
    }
    if (text.trim().length === 0 && pdfMissingPages.length > 0) {
      text = `（扫描版 PDF：共 ${document?.totalPages ?? pdfMissingPages.length} 页，文字由后台 OCR 识别中）`
    }
  } else if (officeKind(extension) !== undefined) {
    text = extractOfficeText(extension, bytes, maxChars)
  } else if (imageMimeType(extension) !== undefined) {
    text = await ocrImage({ bytes, mimeType: imageMimeType(extension)!, fileName: absolute }, input.ocr ?? {
      enabled: false, baseUrl: '', model: '', timeoutMs: 90_000,
    })
  } else {
    throw new Error(`暂不支持解析 .${extension}；支持 Markdown/文本、PDF、Word、Excel、PPT`)
  }
  const truncated = text.length > maxChars
  if (truncated) text = text.slice(0, maxChars)
  if (text.trim().length === 0) throw new Error('文件没有可提取的文本（可能是扫描件或二进制内容）')
  const title = input.title?.trim() || absolute.split(/[\\/]/u).pop()?.replace(/\.[^.]+$/u, '') || '外链文档'
  return {
    path: absolute,
    title,
    extension,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    size: info.size,
    mtimeMs: Math.trunc(info.mtimeMs),
    text: text.trim(),
    truncated,
    ...pdfMissingPages.length > 0 ? { pdfMissingPages } : {},
  }
}

export function linkedSourceMarkdown(file: LinkedSourceFile, sourceLabel: string): string {
  return [
    `# ${file.title}`,
    '',
    `> 外链源文件：\`${sourceLabel}\``,
    `> SHA-256：\`${file.sha256}\``,
    '',
    file.text,
    file.truncated ? '\n\n> 文本已按上限截断，完整内容仍在原文件。' : '',
  ].join('\n')
}
