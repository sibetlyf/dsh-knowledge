import { createHash } from 'node:crypto'
import { mkdir, readFile, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { atomicWriteFile } from '../atomic-file.js'
import { isRepositoryExtension } from '../repository-files.js'
import { isAudioVideoExt, isV14SupportedFileName, MAX_AV_BYTES, MAX_IMAGE_BYTES } from '../v14-store.js'
import type { KnowledgeDraft, KnowledgeEntry, KnowledgeScope } from '../domain.js'
import type { KnowledgeProvider } from '../provider.js'
import type { SessionLike } from '../runtime.js'
import { extractPaperMetadata, type PaperMetadata } from './paper.js'
import type { KnowledgeWriteEvent } from '../knowledge-events.js'
import { countPdfPages } from '../pdf-parser.js'
import { extractPdfDocument, pagesToMarkdown, pagesWithoutText } from './pdf-pages.js'
import { heuristicStructureOcr } from './ocr-structure.js'
import {
  collectTurnArtifacts,
  type ArtifactCandidate,
  type ArtifactUploadCandidate,
} from './collect.js'
import {
  artifactCategory,
  artifactMediaType,
  extensionForMediaType,
  extractArtifactContent,
  normalizeExtension,
  type ArtifactContent,
} from './text.js'

/** One archived artifact version. `path` is absolute, or the uploaded file name. */
export interface ArtifactRecord {
  id: string
  path: string
  display: string
  sha256: string
  size: number
  extension: string
  mediaType: string
  contentKind: ArtifactContent['kind']
  source: ArtifactCandidate['source']
  description?: string
  sessionId?: string
  turn?: number
  archivedAt: string
  updatedAt: string
  version: number
  blob: string
  knowledgeBaseId: string
  entryId: string
  textChars: number
}

interface Manifest {
  version: 1
  artifacts: Record<string, ArtifactRecord>
}

export interface ArtifactLogger {
  info(message: string): void
  warn(message: string): void
}

/** Bytes of one uploaded attachment read through the Host attachment service. */
export interface ResolvedUpload {
  name: string
  bytes: Buffer
  mediaType?: string
}

export interface ArtifactArchiverOptions {
  /** Directory holding `index.json` and the content-addressed `blobs/` tree. */
  root: string
  provider: KnowledgeProvider
  /** Knowledge base that receives one document per artifact path. */
  baseName: string
  /** Lowercase extensions without a dot; `*` captures every written file. */
  extensions: readonly string[]
  /** Glob-like patterns excluded from capture (matched on the display path). */
  excludePatterns: readonly string[]
  maxFileBytes: number
  /** Maximum indexed characters per artifact document. */
  maxContentChars: number
  /**
   * Embed extracted text in the knowledge document. Off by default: the
   * database keeps metadata, keywords and a link to the file on disk.
   */
  storeContent?: boolean
  /** Upper bound on manifest records; the least recently updated are dropped. */
  maxEntries: number
  /** Mount the artifact base for recall on the artifact's project. */
  autoMount: boolean
  /** Recognize PDF papers and file them in the paper base with metadata. */
  paperEnabled?: boolean
  /** OCR fallback for images and text-less PDFs; Office is always parsed. */
  ocrImage?: (bytes: Buffer, mediaType: string, signal?: AbortSignal, pages?: readonly number[]) => Promise<string | undefined>
  /** Optional post-OCR structuring hook (LLM or rule-based) before saving standalone .md. */
  structureOcr?: (input: { title: string; sourceFileName: string; rawText: string }) => Promise<{ markdown: string; mode: 'llm' | 'heuristic' }>
  /** Wall-clock budget for the whole OCR step; the upload never waits longer. */
  ocrBudgetMs?: number
  /** Keep tool-discovered files inside the session workspace (default on). */
  restrictAutoCaptureToWorkspace?: boolean
  /** Knowledge base that receives papers; created once on first paper. */
  paperBaseName?: string
  /** Reads uploaded attachment bytes; absent when the Host has no attachment service. */
  resolveUpload?: (upload: ArtifactUploadCandidate) => Promise<ResolvedUpload | undefined>
  /** Called after a new artifact document version is stored; feeds the work journal. */
  onArchived?: (event: KnowledgeWriteEvent) => void
  logger: ArtifactLogger
  now?: () => Date
}

export interface ArtifactIngestContext {
  sessionId: string
  cwd?: string
  turn: number
  /** Optional per-batch target base name; created when missing. */
  knowledgeBaseName?: string
  /** Optional explicit target folder/group path chosen by user (e.g. "产品/周报"). */
  group?: string
  /** Session model route, used as a worklog generation fallback. */
  route?: { provider: string; model: string }
}

export type ArtifactIngestAction = 'created' | 'updated' | 'unchanged' | 'skipped' | 'failed'

export interface ArtifactIngestItem {
  path: string
  display: string
  action: ArtifactIngestAction
  entryId?: string
  /** Why a candidate was skipped or failed. */
  reason?: string
  bytes?: number
  /** Display category used by the artifact browser. */
  category?: string
  knowledgeBaseId?: string
  knowledgeBaseName?: string
  group?: string
  paper?: { title: string; categories: string[] }
  pageCount?: number
  charCount?: number
  isOcr?: boolean
  ocrQuality?: string
}

export interface ArtifactIngestSummary {
  captured: number
  updated: number
  unchanged: number
  skipped: number
  failed: number
  items: ArtifactIngestItem[]
}

interface ArtifactInput {
  key: string
  /** Absolute source path, or the uploaded file's display name. */
  path: string
  display: string
  bytes: Buffer
  extension: string
  source: ArtifactCandidate['source']
  mediaType?: string
  description?: string
}

interface CaptureOutcome {
  action: ArtifactIngestAction
  item: ArtifactIngestItem
  key: string
}

const EMPTY_SUMMARY: ArtifactIngestSummary = { captured: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0, items: [] }
const MANIFEST_FILE = 'index.json'
const PENDING_RECOGNITION_FILE = 'ocr-jobs.json'
const MAX_CANDIDATES = 256
const MAX_BODY_CHARS = 49_500
const UPLOAD_KEY = '\u0000upload:'

export interface ArtifactArchiveStatus {
  /** Capture passes waiting behind the active one. */
  queued: number
  active: boolean
  total: number
  done: number
  current?: string
  last?: {
    at: number
    captured: number
    updated: number
    unchanged: number
    skipped: number
    failed: number
  }
  /** Background OCR counters; absent when nothing was recognised yet. */
  recognition?: { total: number; done: number; failed: number; skipped: number; active: number; pending: number }
}

/**
 * Archive files produced by completed turns and index them as knowledge.
 *
 * Product behavior:
 * - the plugin captures declared deliverables (`present`), files written by
 *   file tools, and attachments the user uploaded, as soon as a turn stops,
 *   with no review or confirmation step;
 * - every version of an artifact is kept byte-for-byte in a content-addressed
 *   archive next to the knowledge database;
 * - one knowledge document per artifact is created or updated in place, so its
 *   version history and search index follow the artifact;
 * - documents are grouped per project and the artifact knowledge base is
 *   mounted for recall on the producing project.
 */
export class ArtifactArchiver {
  private readonly root: string
  private readonly extensions: ReadonlySet<string> | 'all'
  private readonly patterns: RegExp[]
  private readonly storeContent: boolean
  private readonly logger: ArtifactLogger
  private readonly now: () => Date
  private readonly records = new Map<string, ArtifactRecord>()
  private readonly recognition = { total: 0, done: 0, failed: 0, skipped: 0, active: 0, lastText: '' }
  private readonly recognitionQueue: Array<{ entryId: string; bytes: Buffer; media: string; extension: string; pages?: number[]; blob?: string }> = []
  private recognitionRunning = 0
  private pendingRecognition: Array<{ entryId: string; blob: string; media: string; extension: string; pages?: number[] }> = []
  private readonly verifiedEntries = new Set<string>()
  private readonly mountedProjects = new Set<string>()
  private loading: Promise<void> | undefined
  private loaded = false
  private dirty = false
  private closed = false
  private baseId: string | undefined
  private paperBaseId: string | undefined
  private tail: Promise<unknown> = Promise.resolve()
  private queuedBatches = 0
  private activeBatch: { total: number; done: number; current?: string } | undefined
  private lastCompletion: ArtifactArchiveStatus['last']

  constructor(private readonly options: ArtifactArchiverOptions) {
    this.root = resolve(options.root)
    this.logger = options.logger
    this.now = options.now ?? (() => new Date())
    const normalized = options.extensions
      .map(extension => normalizeExtension(String(extension)))
      .filter(extension => extension.length > 0)
    this.extensions = normalized.includes('*') ? 'all' : new Set(normalized)
    this.patterns = options.excludePatterns
      .map(pattern => pattern.trim())
      .filter(pattern => pattern.length > 0)
      .map(globToRegExp)
    this.storeContent = options.storeContent ?? false
  }

  /** Artifacts produced by one completed turn, read from its session events. */
  collectTurn(session: SessionLike, turn: number): ArtifactCandidate[] {
    return collectTurnArtifacts(session, turn)
  }

  /**
   * Queue one bounded capture pass. Passes run one at a time so concurrent
   * turns cannot create duplicate documents for the same artifact path.
   */
  ingest(candidates: readonly ArtifactCandidate[], context: ArtifactIngestContext): Promise<ArtifactIngestSummary> {
    if (this.closed) return Promise.resolve({ ...EMPTY_SUMMARY, items: [] })
    this.queuedBatches += 1
    const run = async (): Promise<ArtifactIngestSummary> => {
      this.queuedBatches = Math.max(0, this.queuedBatches - 1)
      this.activeBatch = { total: Math.min(candidates.length, MAX_CANDIDATES), done: 0 }
      try {
        const summary = await this.run(candidates, context)
        this.lastCompletion = {
          at: this.now().getTime(), captured: summary.captured, updated: summary.updated,
          unchanged: summary.unchanged, skipped: summary.skipped, failed: summary.failed,
        }
        return summary
      } finally {
        this.activeBatch = undefined
      }
    }
    const task = this.tail.then(run, run)
    this.tail = task.then(() => undefined, () => undefined)
    return task
  }

  /** Snapshot used by the management console's background activity indicator. */
  status(): ArtifactArchiveStatus {
    return {
      queued: this.queuedBatches,
      active: this.activeBatch !== undefined,
      total: this.activeBatch?.total ?? 0,
      done: this.activeBatch?.done ?? 0,
      ...this.activeBatch?.current === undefined ? {} : { current: this.activeBatch.current },
      ...this.lastCompletion === undefined ? {} : { last: this.lastCompletion },
      recognition: { ...this.recognition, pending: this.recognitionQueue.length },
    }
  }

  /** Resolve and start one capture pass without waiting for it. */
  schedule(candidates: readonly ArtifactCandidate[], context: ArtifactIngestContext): void {
    void this.ingest(candidates, context).catch(error => {
      this.logger.warn(`dsh-knowledge: 制品自动归档异常: ${message(error)}`)
    })
  }

  /** Archive records, most recently updated first. */
  async list(): Promise<ArtifactRecord[]> {
    await this.load()
    return [...this.records.values()].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  }

  /** Read one archived copy by its stable record id. */
  async read(id: string): Promise<{ record: ArtifactRecord; bytes: Buffer } | undefined> {
    await this.load()
    const record = [...this.records.values()].find(item => item.id === id)
    if (record === undefined) return undefined
    try {
      return { record, bytes: await readFile(join(this.root, record.blob)) }
    } catch {
      return undefined
    }
  }

  /** Wait for queued passes (used by tests and shutdown). */
  async flush(): Promise<void> {
    await this.tail.catch(() => undefined)
  }

  async close(): Promise<void> {
    this.closed = true
    await this.flush()
  }

  /**
   * Replace an archived artifact's bytes (for example after Office editing) and
   * refresh its knowledge document in place. The bytes must go through the
   * archiver: it owns the manifest records, so a later manifest flush must not
   * overwrite the saved blob with a stale record.
   */
  async replaceArtifactBytes(artifactId: string, bytes: Uint8Array): Promise<{ status: number; body: Record<string, unknown> }> {
    await this.load()
    await this.tail.catch(() => undefined)
    const found = [...this.records.entries()].find(([key, record]) => record.id === artifactId || key === artifactId)
    if (found === undefined) return { status: 404, body: { error: `artifact ${artifactId} was not found` } }
    const [key, previous] = found
    const buffer = Buffer.from(bytes)
    const sha256 = createHash('sha256').update(buffer).digest('hex')
    const blob = this.blobPath(sha256, previous.extension)
    await this.writeBlob(blob, buffer)
    const content = extractArtifactContent(previous.extension, buffer, this.options.maxContentChars)
    const current = await this.options.provider.get(previous.entryId)
    const context: ArtifactIngestContext = {
      sessionId: previous.sessionId ?? 'office-edit',
      turn: previous.turn ?? Date.now(),
      ...(typeof current?.group === 'string' && current.group.trim().length > 0 ? { group: current.group } : {}),
    }
    const draft = this.buildDraft({
      baseId: previous.knowledgeBaseId,
      input: {
        key,
        path: previous.path,
        display: previous.display,
        bytes: buffer,
        extension: previous.extension,
        source: previous.source,
        mediaType: previous.mediaType,
        ...(previous.description === undefined ? {} : { description: previous.description }),
      },
      sha256,
      blob,
      content,
      context,
      projectId: undefined,
    })
    const entry = current !== undefined && current.status === 'active' && current.documentState === 'open'
      ? await this.options.provider.update(current.id, draft, undefined, current.version)
      : await this.createOrRecover(draft)
    const record: ArtifactRecord = {
      ...previous,
      sha256,
      size: buffer.length,
      contentKind: content.kind,
      updatedAt: this.now().toISOString(),
      version: (previous.version ?? 1) + 1,
      blob,
      entryId: entry.id,
      textChars: content.text.length,
    }
    this.records.set(key, record)
    this.dirty = true
    await this.persist()
    return { status: 200, body: { id: artifactId, version: record.version, sha256, size: record.size, entryId: entry.id, knowledgeVersion: entry.version } }
  }

  private async run(candidates: readonly ArtifactCandidate[], context: ArtifactIngestContext): Promise<ArtifactIngestSummary> {
    const summary: ArtifactIngestSummary = { ...EMPTY_SUMMARY, items: [] }
    if (this.closed) return summary
    await this.load()
    // Scope and mount ids must stay byte-identical to the Session header value:
    // retrieval compares them with `agent.session.header.cwd` directly.
    const projectId = context.cwd !== undefined && context.cwd.trim().length > 0 ? context.cwd.trim() : undefined
    const baseDir = projectId === undefined ? undefined : resolve(projectId)
    const seen = new Set<string>()
    for (const candidate of candidates.slice(0, MAX_CANDIDATES)) {
      try {
        const outcome = await this.captureCandidate(candidate, context, baseDir, projectId)
        if (seen.has(outcome.key)) continue
        seen.add(outcome.key)
        summary[outcome.action === 'created' ? 'captured' : outcome.action === 'updated' ? 'updated' : outcome.action === 'unchanged' ? 'unchanged' : 'skipped'] += 1
        summary.items.push(outcome.item)
      } catch (error) {
        summary.failed += 1
        const display = candidate.path ?? candidate.upload?.name ?? 'unknown'
        summary.items.push({ path: display, display, action: 'failed', reason: message(error) })
        this.logger.warn(`dsh-knowledge: 制品归档失败 ${display}: ${message(error)}`)
      }
      if (this.activeBatch !== undefined) {
        this.activeBatch.done += 1
        const name = candidate.path ?? candidate.upload?.name
        if (name !== undefined) this.activeBatch.current = name
      }
    }
    if (this.dirty) await this.persist()
    if (summary.captured + summary.updated > 0) {
      this.logger.info(`dsh-knowledge: 自动归档 ${summary.captured} 个新制品，更新 ${summary.updated} 个制品`)
    }
    return summary
  }

  private async captureCandidate(
    candidate: ArtifactCandidate,
    context: ArtifactIngestContext,
    baseDir: string | undefined,
    projectId: string | undefined,
  ): Promise<CaptureOutcome> {
    if (candidate.upload !== undefined) {
      const upload = candidate.upload
      const display = uploadDisplay(upload.name)
      const key = `${UPLOAD_KEY}${upload.ref.attachmentId}`
      const skipped = (reason: string): CaptureOutcome => ({ action: 'skipped', item: { path: upload.name, display, action: 'skipped', reason }, key })
      if (!isRepositoryExtension(normalizeExtension(upload.name) || extensionForMediaType(upload.mediaType))) return skipped('仅归档 Markdown、PDF 和 Office 文件')
      if (this.options.resolveUpload === undefined) return skipped('未提供附件读取服务')
      const resolved = await this.options.resolveUpload(upload)
      if (resolved === undefined) return skipped('无法读取附件')
      if (resolved.bytes.length > this.options.maxFileBytes) return skipped('超过单文件大小上限')
      if (this.patterns.some(pattern => pattern.test(display))) return skipped('命中排除规则')
      const extension = normalizeExtension(resolved.name) || extensionForMediaType(resolved.mediaType)
      if (!isRepositoryExtension(extension)) return skipped('仅归档 Markdown、PDF 和 Office 文件')
      return this.store({
        key,
        path: upload.name,
        display,
        bytes: resolved.bytes,
        extension,
        source: 'upload',
        ...resolved.mediaType === undefined ? {} : { mediaType: resolved.mediaType },
        ...candidate.description === undefined ? {} : { description: candidate.description },
      }, context, projectId)
    }

    const absolute = resolveCandidate(candidate.path ?? '', baseDir)
    if (absolute === undefined) {
      const display = toPosix(candidate.path ?? '')
      return { action: 'skipped', item: { path: candidate.path ?? '', display, action: 'skipped', reason: '路径无法解析' }, key: `\u0000invalid:${display}` }
    }
    const display = candidate.displayName !== undefined && candidate.displayName.trim().length > 0
      ? stripHashPrefix(basename(candidate.displayName.trim()))
      : this.displayPath(absolute, baseDir)
    const key = pathKey(absolute)
    const skipped = (reason: string): CaptureOutcome => ({ action: 'skipped', item: { path: absolute, display, action: 'skipped', reason }, key })
    if (this.isExcluded(absolute, candidate.source)) return skipped('命中默认排除目录或系统技能文件')
    // Paths inferred from tool arguments and command text are not user intent:
    // keep them inside the session workspace so nothing outside is archived.
    if (this.options.restrictAutoCaptureToWorkspace !== false && baseDir !== undefined
      && (candidate.source === 'file-tool' || candidate.source === 'workspace-change')) {
      const workspaceRoot = resolve(baseDir)
      const realRoot = await realpath(workspaceRoot).catch(() => workspaceRoot)
      const realTarget = await realpath(absolute).catch(() => undefined)
      if (realTarget === undefined) return skipped('文件不存在，跳过自动归档')
      if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
        return skipped('自动发现的文件不在项目目录内，已跳过（可用 present 明确交付）')
      }
    }
    const extension = normalizeExtension(absolute)
    const allowedByV14 = isV14SupportedFileName(`f.${extension}`)
    // presented 的 SVG 也是可交付图片（设计要求上传白名单不含 SVG，但生成产物应保留）。
    const allowedSvgDeliverable = extension === 'svg' && candidate.source === 'presented'
    if (!isRepositoryExtension(extension) && !allowedByV14 && !allowedSvgDeliverable) return skipped('仅归档 Markdown、PDF、Office 及支持的多媒体资料')
    // Configuration may further narrow files discovered through file tools.
    if (candidate.source === 'file-tool' && this.extensions !== 'all' && !this.extensions.has(extension)) return skipped('扩展名不在归档白名单')
    if (this.patterns.some(pattern => pattern.test(display))) return skipped('命中排除规则')
    const info = await stat(absolute).catch(() => undefined)
    if (info === undefined || !info.isFile()) return skipped('不是可读文件')
    const effectiveMaxBytes = isAudioVideoExt(extension)
      ? Math.max(this.options.maxFileBytes, MAX_AV_BYTES)
      : artifactCategory(extension) === '图片'
        ? Math.max(this.options.maxFileBytes, MAX_IMAGE_BYTES)
        : this.options.maxFileBytes
    if (info.size > effectiveMaxBytes) return skipped('超过单文件大小上限')
    const bytes = await readFile(absolute)
    // An Office document is a ZIP container. A text body under an Office name
    // means the source was still being written or was replaced later; archiving
    // it would poison the artifact with bytes that can never be opened.
    if (['docx', 'xlsx', 'pptx'].includes(extension) && (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b)) {
      return skipped('Office 文件内容不是有效的 ZIP 容器，已跳过归档')
    }
    return this.store({
      key,
      path: absolute,
      display,
      bytes,
      extension,
      source: candidate.source,
      ...candidate.description === undefined ? {} : { description: candidate.description },
    }, context, projectId)
  }

  private async store(input: ArtifactInput, context: ArtifactIngestContext, projectId: string | undefined): Promise<CaptureOutcome> {
    const item = (action: ArtifactIngestAction, entryId?: string, extra: Partial<ArtifactIngestItem> = {}): CaptureOutcome => ({
      action,
      item: { path: input.path, display: input.display, action, ...entryId === undefined ? {} : { entryId }, ...extra },
      key: input.key,
    })
    if (input.extension === 'pdf') {
      const hasPdfMagic = input.bytes.length >= 4
        && input.bytes[0] === 0x25 && input.bytes[1] === 0x50 && input.bytes[2] === 0x44 && input.bytes[3] === 0x46
      if (!hasPdfMagic) {
        return item('skipped', undefined, { reason: '文件内容不是有效的 PDF（缺少 %PDF 文件头），已跳过损坏归档' })
      }
    }
    const sha256 = createHash('sha256').update(input.bytes).digest('hex')
    const previous = this.records.get(input.key)
    if (previous !== undefined && previous.sha256 === sha256 && previous.size === input.bytes.length) {
      if (await this.entryUsable(previous.entryId)) {
        return item('unchanged', previous.entryId, {
          bytes: previous.size,
          category: artifactCategory(previous.extension),
          knowledgeBaseId: previous.knowledgeBaseId,
        })
      }
    }

    // 同一份内容只入库一次：即使从另一个知识库/会话再次上传，也复用已有条目，
    // 不再向第二个知识库复制一份。
    const sameContent = [...this.records.values()].find(record => record.sha256 === sha256 && record.entryId !== previous?.entryId)
    if (sameContent !== undefined && await this.entryUsable(sameContent.entryId)) {
      return item('unchanged', sameContent.entryId, {
        bytes: sameContent.size,
        category: artifactCategory(sameContent.extension),
        knowledgeBaseId: sameContent.knowledgeBaseId,
      })
    }

    const blob = this.blobPath(sha256, input.extension)
    await this.writeBlob(blob, input.bytes)
    let content = extractArtifactContent(input.extension, input.bytes, this.options.maxContentChars)
    // pdf text with real page boundaries: reliable page indexing, and only the
    // pages without a text layer are sent to recognition.
    let missingPages: number[] | undefined
    let extractedPageCount: number | undefined
    if (input.extension === 'pdf') {
      // PDF.js 逐页文本（真实页数 / 标题）+ 可选 poppler 保留排版；两者都不可用时保留内置扫描器结果。
      const document = await extractPdfDocument(input.bytes)
      if (document !== undefined) {
        extractedPageCount = document.pages.length
        missingPages = pagesWithoutText(document.pages)
        const markdown = pagesToMarkdown(document.pages)
        content = {
          kind: 'pdf',
          text: markdown.slice(0, this.options.maxContentChars),
          truncated: markdown.length > this.options.maxContentChars,
        }
      }
    }
    // 带文字层的电子版 PDF 直接保留 PDF.js 提取结果，不再走 OCR；只有纯扫描版/文字极少的 PDF 或图片才送 OCR。
    const pdfPages = input.extension === 'pdf' ? (extractedPageCount ?? countPdfPages(input.bytes)) : 0
    const textLength = content.text.trim().length
    const hasRichTextLayer = input.extension === 'pdf' && textLength >= 300 && (
      missingPages === undefined || pdfPages === 0 || (pdfPages - missingPages.length) / Math.max(1, pdfPages) >= 0.6
    )
    const needsRecognition = hasRichTextLayer
      ? false
      : missingPages !== undefined
        ? missingPages.length > 0
        : textLength === 0 || (pdfPages > 0 && textLength < 40 * pdfPages)
    const ocrMedia = needsRecognition
      ? (input.extension === 'png' ? 'image/png'
        : input.extension === 'jpg' || input.extension === 'jpeg' ? 'image/jpeg'
          : input.extension === 'webp' ? 'image/webp'
            : input.extension === 'gif' ? 'image/gif'
              : input.extension === 'pdf' ? 'application/pdf'
                : undefined)
      : undefined
    const paper = this.options.paperEnabled !== false && input.extension === 'pdf'
      ? extractPaperMetadata(content.text, input.display)
      : undefined
    const baseId = context.knowledgeBaseName !== undefined && context.knowledgeBaseName.trim().length > 0
      ? await this.ensureNamedBase(context.knowledgeBaseName.trim())
      : await this.ensureBase(paper !== undefined)
    const draft = this.buildDraft({ baseId, input, sha256, blob, content, ...paper === undefined ? {} : { paper }, context, projectId })
    const recognition = ocrMedia !== undefined && this.options.ocrImage !== undefined
      ? { entryId: '', bytes: input.bytes, media: ocrMedia, extension: input.extension, ...missingPages === undefined ? {} : { pages: missingPages } }
      : undefined
    let reuse = previous !== undefined && previous.knowledgeBaseId === baseId ? previous : undefined
    // 自动入库优先更新：同一知识库/分组里已有同名文档时更新它，而不是新增副本。
    let reusedEntry: KnowledgeEntry | undefined
    if (reuse === undefined && previous === undefined) {
      const byTitle = await this.findReusableByTitle(baseId, draft.title, draft.group).catch(() => undefined)
      if (byTitle !== undefined) reusedEntry = byTitle
    }
    if (reuse === undefined && previous !== undefined && paper !== undefined) {
      // Migrate an earlier PDF artifact into the paper base instead of creating a
      // second document for the same path.
      try {
        await this.options.provider.moveDocument(previous.entryId, baseId)
        reuse = { ...previous, knowledgeBaseId: baseId }
      } catch (error) {
        this.logger.warn(`dsh-knowledge: 迁移论文 ${input.display} 到论文库失败: ${message(error)}`)
      }
    }
    let action: 'created' | 'updated' = 'created'
    let entry: KnowledgeEntry | undefined
    if (reuse !== undefined) {
      // Let a provider read failure abort this pass: the record and document
      // stay consistent and the next turn retries the same artifact.
      const current = await this.options.provider.get(reuse.entryId)
      if (current !== undefined && current.status === 'active' && current.documentState === 'open') {
        if (current.body === draft.body) {
          this.verifiedEntries.add(current.id)
          return item('unchanged', current.id, this.itemDetails(input, baseId, draft, paper))
        }
        entry = await this.options.provider.update(current.id, draft, undefined, current.version)
        action = 'updated'
      }
    }
    entry ??= reusedEntry ?? await this.createOrRecover(draft)
    this.verifiedEntries.add(entry.id)

    const timestamp = this.now().toISOString()
    const record: ArtifactRecord = {
      id: recordId(input.key),
      path: input.path,
      display: input.display,
      sha256,
      size: input.bytes.length,
      extension: input.extension,
      mediaType: input.mediaType ?? artifactMediaType(input.extension),
      contentKind: content.kind,
      source: input.source,
      ...input.description === undefined ? {} : { description: input.description },
      sessionId: context.sessionId,
      turn: context.turn,
      archivedAt: previous?.archivedAt ?? timestamp,
      updatedAt: timestamp,
      version: (previous?.version ?? 0) + 1,
      blob,
      knowledgeBaseId: baseId,
      entryId: entry.id,
      textChars: content.text.length,
    }
    this.records.set(input.key, record)
    this.dirty = true
    await this.ensureMount(projectId, baseId)
    // Source files stay in the knowledge base and file browser, but must not
    // flood the daily report: the worklog only receives document-like artifacts.
    if (artifactCategory(record.extension) !== '代码') {
      this.notifyArchived({
        id: `${entry.id}:${record.version}`,
        title: entry.title,
        summary: `自动归档制品「${record.display}」（${record.mediaType}，${formatBytes(record.size)}）并写入知识库。`,
        ...projectId === undefined ? {} : { project: projectId },
        sessionId: context.sessionId,
        turn: context.turn,
        knowledgeBaseId: baseId,
        documentId: entry.id,
        action: action === 'updated' ? 'updated' : 'created',
        ...context.route === undefined ? {} : { route: context.route },
      })
    }
    if (recognition !== undefined) this.queueRecognition({ ...recognition, entryId: entry.id, blob })
    const ocrQuality: '' | 'high' | 'medium' | 'low' = recognition !== undefined
      ? (textLength >= 300 ? 'high' : textLength >= 60 ? 'medium' : 'low')
      : ''
    // 统一将所有托管文件（手动上传 / 对话上传附件 / 最终制品）的路径与元信息写入 SQLite 单一事实源
    const managedPath = join(this.options.root, blob)
    const providerWithManaged = this.options.provider as unknown as {
      registerManagedFileSource?: (data: {
        entryId: string
        sourcePath: string
        sha256?: string
        sizeBytes?: number
        extension?: string
        originalFilename?: string
        sourceKind?: 'upload' | 'generated' | 'web_clip' | 'chat_note'
        pageCount?: number
        charCount?: number
        isOcr?: boolean
        ocrQuality?: '' | 'high' | 'medium' | 'low'
      }) => void
    }
    providerWithManaged.registerManagedFileSource?.({
      entryId: entry.id,
      sourcePath: managedPath,
      sha256,
      sizeBytes: input.bytes.length,
      extension: input.extension,
      originalFilename: input.display,
      sourceKind: input.source === 'upload' ? 'upload' : 'generated',
      ...(pdfPages > 0 ? { pageCount: pdfPages } : {}),
      charCount: content.text.length,
      isOcr: recognition !== undefined,
      ocrQuality,
    })
    return item(action, entry.id, {
      ...this.itemDetails(input, baseId, draft, paper),
      ...(pdfPages > 0 ? { pageCount: pdfPages } : {}),
      charCount: content.text.length,
      ...(recognition !== undefined ? { isOcr: true, ocrQuality } : {}),
    })
  }

  private itemDetails(
    input: ArtifactInput,
    baseId: string,
    draft: KnowledgeDraft,
    paper: PaperMetadata | undefined,
  ): Partial<ArtifactIngestItem> {
    return {
      bytes: input.bytes.length,
      category: artifactCategory(input.extension),
      knowledgeBaseId: baseId,
      knowledgeBaseName: paper === undefined ? this.options.baseName : (this.options.paperBaseName ?? this.options.baseName),
      ...draft.group === undefined ? {} : { group: draft.group },
      ...paper === undefined ? {} : { paper: { title: paper.title, categories: paper.categories } },
    }
  }

  private notifyArchived(event: KnowledgeWriteEvent): void {
    if (this.options.onArchived === undefined) return
    try {
      this.options.onArchived(event)
    } catch (error) {
      this.logger.warn(`dsh-knowledge: 制品归档事件通知失败: ${message(error)}`)
    }
  }


  /** Background recognition: fill in the document body once the text is ready. */
  private queueRecognition(job: { entryId: string; bytes: Buffer; media: string; extension: string; pages?: number[]; blob?: string }): void {
    this.recognition.total += 1
    this.recognitionQueue.push(job)
    this.rememberPending(job, true)
    this.pumpRecognition()
  }

  /** Persist which documents still await recognition, so a restart resumes them. */
  private rememberPending(job: { entryId: string; media: string; extension: string; pages?: number[]; blob?: string }, add: boolean): void {
    if (job.blob === undefined) return
    const record = { entryId: job.entryId, blob: job.blob, media: job.media, extension: job.extension, ...job.pages === undefined ? {} : { pages: job.pages } }
    const next = add
      ? [...this.pendingRecognition.filter(item => item.entryId !== job.entryId), record]
      : this.pendingRecognition.filter(item => item.entryId !== job.entryId)
    this.pendingRecognition = next
    void atomicWriteFile(join(this.root, PENDING_RECOGNITION_FILE), `${JSON.stringify({ version: 1, jobs: next }, null, 2)}\n`, { mode: 0o600 }).catch(() => undefined)
  }

  /** Re-queue recognition jobs left behind by a previous process. */
  async resumeRecognition(): Promise<number> {
    if (this.options.ocrImage === undefined) return 0
    let stored: Array<{ entryId: string; blob: string; media: string; extension: string; pages?: number[] }> = []
    try {
      const raw = JSON.parse(await readFile(join(this.root, PENDING_RECOGNITION_FILE), 'utf8')) as { jobs?: unknown }
      if (Array.isArray(raw.jobs)) stored = raw.jobs as typeof stored
    } catch {
      return 0
    }
    let resumed = 0
    for (const job of stored) {
      if (typeof job.entryId !== 'string' || typeof job.blob !== 'string') continue
      const bytes = await readFile(join(this.root, job.blob)).catch(() => undefined)
      if (bytes === undefined) continue
      this.pendingRecognition = this.pendingRecognition.filter(item => item.entryId !== job.entryId)
      this.recognitionQueue.push({ entryId: job.entryId, bytes, media: job.media, extension: job.extension, ...job.pages === undefined ? {} : { pages: job.pages }, blob: job.blob })
      this.recognition.total += 1
      resumed += 1
    }
    this.pumpRecognition()
    return resumed
  }


  /** Two recognitions at a time: bounded model load and predictable memory. */
  private pumpRecognition(): void {
    while (this.recognitionRunning < 2 && this.recognitionQueue.length > 0) {
      const job = this.recognitionQueue.shift()
      if (job === undefined) return
      this.recognitionRunning += 1
      this.recognition.active += 1
      void this.runRecognition(job).finally(() => {
        this.recognitionRunning -= 1
        this.recognition.active -= 1
        this.pumpRecognition()
      })
    }
  }

  private async runRecognition(job: { entryId: string; bytes: Buffer; media: string; extension: string; pages?: number[]; blob?: string }): Promise<void> {
    const controller = new AbortController()
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined
    try {
      const text = await Promise.race([
        this.options.ocrImage!(job.bytes, job.media, controller.signal, job.pages),
        new Promise<undefined>(resolve => {
          timer = globalThis.setTimeout(() => {
            controller.abort()
            resolve(undefined)
          }, this.options.ocrBudgetMs ?? 120_000)
        }),
      ])
      if (text === undefined || text.trim().length === 0) {
        this.recognition.skipped += 1
        return
      }
      const entry = await this.options.provider.get(job.entryId)
      if (entry === undefined) {
        this.recognition.failed += 1
        return
      }
      // Append once per document: a retried job re-reads the body first.
      if (entry.tags.includes('ocr')) {
        this.recognition.skipped += 1
        return
      }
      const body = entry.body.trim().length > 0
        ? entry.body.trim() + '\n\n' + text.trim()
        : text.trim()
      await this.options.provider.update(entry.id, {
        ...entry,
        body: body.slice(0, this.options.maxContentChars),
        tags: [...new Set([...entry.tags, 'ocr'])],
      }, undefined, entry.version)
      // 同步在同知识库生成独立可编辑的结构化 .md 文档
      try {
        const baseName = entry.title.replace(/\.[^.]+$/u, '').trim() || entry.title
        const mdTitle = `${baseName} (OCR).md`
        const structured = this.options.structureOcr
          ? await this.options.structureOcr({ title: baseName, sourceFileName: entry.title, rawText: text })
          : { markdown: heuristicStructureOcr(baseName, entry.title, text), mode: 'heuristic' as const }
        const mdBody = structured.markdown.slice(0, this.options.maxContentChars)
        const existingList = await this.options.provider.list({ knowledgeBaseId: entry.knowledgeBaseId, status: 'active', limit: 200 })
        const existingMd = existingList.items.find(item => item.title === mdTitle)
        if (existingMd !== undefined) {
          await this.options.provider.update(
            existingMd.id,
            { ...existingMd, body: mdBody, tags: [...new Set([...existingMd.tags, 'ocr', 'structured'])] },
            undefined,
            existingMd.version,
          )
        } else {
          await this.options.provider.create({
            knowledgeBaseId: entry.knowledgeBaseId,
            group: entry.group || '上传文件',
            title: mdTitle,
            body: mdBody,
            type: 'fact',
            tags: ['ocr', 'structured'],
            scope: { kind: 'global' },
            confidence: 0.9,
          })
        }
      } catch {
        // 独立 MD 写入失败不影响原条目 OCR 状态
      }
      this.recognition.done += 1
      this.recognition.lastText = text.slice(0, 200)
    } catch {
      this.recognition.failed += 1
    } finally {
      if (timer !== undefined) globalThis.clearTimeout(timer)
      this.rememberPending({ entryId: job.entryId, media: job.media, extension: job.extension, ...job.blob === undefined ? {} : { blob: job.blob } }, false)
    }
  }

  private async entryUsable(entryId: string): Promise<boolean> {
    if (this.verifiedEntries.has(entryId)) return true
    let entry: KnowledgeEntry | undefined
    try {
      entry = await this.options.provider.get(entryId)
    } catch {
      // A transport failure is not proof that the document disappeared. Keep
      // the existing artifact record untouched rather than risk a duplicate.
      return true
    }
    if (entry === undefined || entry.status !== 'active' || entry.documentState !== 'open') return false
    if (this.verifiedEntries.size >= 5000) this.verifiedEntries.clear()
    this.verifiedEntries.add(entryId)
    return true
  }

  /** 按知识库 + 标题 + 分组查找可复用的已有文档（供自动入库“更新优先”使用）。 */
  private async findReusableByTitle(baseId: string, title: string, group: string | undefined): Promise<KnowledgeEntry | undefined> {
    const index = await this.options.provider.listDocumentIndex({ knowledgeBaseIds: [baseId], query: title, limit: 20 })
    const wantedGroup = (group ?? '').trim()
    const match = index.items.find(item => item.title === title && (wantedGroup.length === 0 || (item.group ?? '').trim() === wantedGroup))
    if (match === undefined) return undefined
    const current = await this.options.provider.get(match.id)
    if (current === undefined || current.status !== 'active' || current.documentState !== 'open') return undefined
    return current
  }

  private async createOrRecover(draft: KnowledgeDraft): Promise<KnowledgeEntry> {
    try {
      return await this.options.provider.create(draft)
    } catch (error) {
      if (!/unique|constraint/iu.test(message(error))) throw error
      // A previous manifest was lost: adopt the byte-equivalent document.
      const result = await this.options.provider.listDocumentIndex({
        knowledgeBaseIds: [draft.knowledgeBaseId], query: draft.title, limit: 20,
      })
      const matches = result.items.filter(item => item.knowledgeBaseId === draft.knowledgeBaseId && item.title === draft.title)
      const match = matches.length === 1 ? matches[0] : undefined
      if (match === undefined) throw error
      const current = await this.options.provider.get(match.id)
      if (current === undefined) throw error
      return await this.options.provider.update(current.id, draft, undefined, current.version)
    }
  }

  /** Resolve a per-batch target base by name, creating it when it does not exist. */
  private async ensureNamedBase(name: string): Promise<string> {
    const bases = await this.options.provider.listKnowledgeBases()
    const active = bases.find(base => base.name === name && base.status === 'active')
    if (active !== undefined) return active.id
    if (bases.some(base => base.name === name)) throw new Error(`知识库「${name}」已归档，已停止自动归档`)
    const created = await this.options.provider.createKnowledgeBase({
      name,
      description: '网页抓取的原始 HTML 与正文快照，由 dsh-defuddle 自动归档。',
      defaultTags: ['web-clip', 'html'],
      extractionInstructions: '',
      writebackPolicy: 'conservative',
    })
    return created.id
  }

  private async ensureBase(paper = false): Promise<string> {
    const name = paper ? (this.options.paperBaseName ?? this.options.baseName) : this.options.baseName
    if (paper && name === this.options.baseName) return this.ensureBase(false)
    if (paper && this.paperBaseId !== undefined) {
      const current = await this.options.provider.getKnowledgeBase(this.paperBaseId).catch(() => undefined)
      if (current !== undefined && current.status === 'active') return this.paperBaseId
      this.paperBaseId = undefined
    }
    if (!paper && this.baseId !== undefined) {
      const current = await this.options.provider.getKnowledgeBase(this.baseId).catch(() => undefined)
      if (current !== undefined && current.status === 'active') return this.baseId
      this.baseId = undefined
    }
    const bases = await this.options.provider.listKnowledgeBases()
    const active = bases.find(base => base.name === name && base.status === 'active')
    if (active !== undefined) {
      if (paper) this.paperBaseId = active.id
      else this.baseId = active.id
      return active.id
    }
    if (bases.some(base => base.name === name)) {
      if (paper) {
        this.logger.warn(`dsh-knowledge: 论文知识库「${name}」已归档，论文继续归档到制品库`)
        return this.ensureBase(false)
      }
      throw new Error(`知识库「${name}」已归档，已停止自动归档`)
    }
    const created = await this.options.provider.createKnowledgeBase({
      name,
      description: paper
        ? '自动整理的学术论文：按论文类别分组，保存标题、摘要、关键词与年份，完整 PDF 保留在归档目录。'
        : '由 dsh-knowledge 自动归档的制品文件：交付文档、表格、演示文稿、图片与数据文件；每篇文档对应一个制品路径并保留完整版本历史。',
      defaultTags: paper ? ['论文', 'paper'] : ['制品', 'artifact'],
      extractionInstructions: '',
      writebackPolicy: 'conservative',
    })
    if (paper) this.paperBaseId = created.id
    else this.baseId = created.id
    this.logger.info(`dsh-knowledge: 已创建${paper ? '论文' : '制品'}知识库「${created.name}」`)
    return created.id
  }

  private async ensureMount(cwd: string | undefined, baseId: string): Promise<void> {
    if (!this.options.autoMount || cwd === undefined) return
    const mountKey = `${cwd}\u0000${baseId}`
    if (this.mountedProjects.has(mountKey)) return
    this.mountedProjects.add(mountKey)
    try {
      const mounts = await this.options.provider.listMounts('project', cwd)
      const existing = mounts.find(mount => mount.knowledgeBaseId === baseId)
      if (existing !== undefined) {
        if (!existing.recallEnabled || !existing.enabled) {
          this.logger.info('dsh-knowledge: 制品知识库挂载已存在但未开启召回，保留现有设置')
        }
        return
      }
      await this.options.provider.upsertMount({
        targetKind: 'project',
        targetId: cwd,
        knowledgeBaseId: baseId,
        enabled: true,
        recallEnabled: true,
        writeMode: 'none',
        includeTags: [],
        excludeTags: [],
        extractionInstructions: '',
      })
      this.logger.info(`dsh-knowledge: 已自动挂载制品知识库到项目 ${cwd}`)
    } catch (error) {
      this.mountedProjects.delete(mountKey)
      this.logger.warn(`dsh-knowledge: 自动挂载制品知识库失败: ${message(error)}`)
    }
  }

  private buildDraft(input: {
    baseId: string
    input: ArtifactInput
    sha256: string
    blob: string
    content: ArtifactContent
    paper?: PaperMetadata
    context: ArtifactIngestContext
    projectId: string | undefined
  }): KnowledgeDraft {
    const scope: KnowledgeScope = input.projectId === undefined ? { kind: 'global' } : { kind: 'project', id: input.projectId }
    const paper = input.paper
    const title = artifactTitle(input.input.display)
    const source = input.input.source
    const tags = [
      'artifact',
      'involved',
      ...(source === 'upload' ? ['upload'] : source === 'presented' ? ['deliverable'] : [source]),
      ...(input.input.extension.length > 0 ? [input.input.extension] : []),
      source,
      ...paper === undefined ? [] : ['论文', 'paper', ...paper.categories, ...paper.codes, ...(paper.year === undefined ? [] : [String(paper.year)])],
    ]
    return {
      knowledgeBaseId: input.baseId,
      group: input.context.group !== undefined && input.context.group.trim().length > 0
        ? input.context.group.trim()
        : artifactGroup(input.input.extension, input.input.source),
      title,
      body: artifactBody({
        title,
        display: input.input.display,
        blob: input.blob,
        sha256: input.sha256,
        size: input.input.bytes.length,
        mediaType: input.input.mediaType ?? artifactMediaType(input.input.extension),
        source,
        ...input.input.description === undefined ? {} : { description: input.input.description },
        extension: input.input.extension,
        content: input.content,
        ...paper === undefined ? {} : { paper },
        archivePath: join(this.root, input.blob),
        storeContent: this.storeContent,
        context: input.context,
      }),
      type: 'fact',
      tags,
      scope,
      confidence: 1,
      source: {
        sessionId: input.context.sessionId,
        turn: input.context.turn,
        origin: input.context.sessionId === 'manual-upload'
          ? 'manual-upload'
          : source === 'upload'
            ? 'session-attachment'
            : 'session-output',
        evidence: 'verified',
      },
    }
  }

  private displayPath(absolute: string, cwd: string | undefined): string {
    if (cwd !== undefined) {
      const rel = relative(cwd, absolute)
      if (rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)) return stripHashPrefixInPath(toPosix(rel))
    }
    return stripHashPrefix(basename(absolute))
  }

  private isExcluded(absolute: string, source?: ArtifactCandidate['source']): boolean {
    const root = pathKey(this.root)
    const key = pathKey(absolute)
    if (key === root) return true
    const prefix = root.endsWith(sep) ? root : `${root}${sep}`
    if (key.startsWith(prefix)) return true
    // 自动采集时排除 Agent 技能文件（SKILL.md）及 Ciri / DSH 内部状态目录，避免污染「会话文件」与「Ciri 知识库」
    if (source !== 'upload') {
      const posix = toPosix(absolute).toLowerCase()
      const base = basename(absolute).toLowerCase()
      if (base === 'skill.md') return true
      if (/\/(?:\.dsh-ciri|ciri-bridge|ciri-cache|\.dsh|\.agents\/skills|builtin-skills|capability-skills)\//u.test(posix)) {
        return true
      }
    }
    return false
  }

  private blobPath(sha256: string, extension: string): string {
    return `blobs/${sha256.slice(0, 2)}/${sha256}${extension.length > 0 ? `.${extension}` : ''}`
  }

  private async writeBlob(relativePath: string, bytes: Buffer): Promise<void> {
    const target = join(this.root, relativePath)
    await mkdir(dirname(target), { recursive: true })
    await atomicWriteFile(target, bytes, { mode: 0o600 })
  }

  private async load(): Promise<void> {
    if (this.loaded) return
    this.loading ??= this.readManifest()
    await this.loading
  }

  private async readManifest(): Promise<void> {
    this.loaded = true
    try {
      const parsed: unknown = JSON.parse(await readFile(join(this.root, MANIFEST_FILE), 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return
      const artifacts = (parsed as { artifacts?: unknown }).artifacts
      if (typeof artifacts !== 'object' || artifacts === null) return
      for (const [key, value] of Object.entries(artifacts as Record<string, unknown>)) {
        if (isRecord(value)) this.records.set(key, value)
      }
    } catch (error) {
      if (!isMissingFile(error)) this.logger.warn(`dsh-knowledge: 制品归档索引不可读，将从空索引开始: ${message(error)}`)
    }
  }

  private async persist(): Promise<void> {
    this.prune()
    const manifest: Manifest = { version: 1, artifacts: Object.fromEntries([...this.records.entries()].sort(([left], [right]) => left.localeCompare(right))) }
    await mkdir(this.root, { recursive: true })
    await atomicWriteFile(join(this.root, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 })
    this.dirty = false
  }

  private prune(): void {
    const limit = Math.max(1, Math.trunc(this.options.maxEntries))
    if (this.records.size <= limit) return
    const ordered = [...this.records.entries()].sort(([, left], [, right]) => left.updatedAt.localeCompare(right.updatedAt))
    for (const [key] of ordered.slice(0, this.records.size - limit)) this.records.delete(key)
  }
}

function resolveCandidate(value: string, baseDir: string | undefined): string | undefined {
  if (value.length === 0 || value.length > 1000) return undefined
  if (/^[a-z]+:/iu.test(value) && !/^[a-z]:[\\/]/iu.test(value)) return undefined
  try {
    return isAbsolute(value) ? resolve(value) : resolve(baseDir ?? process.cwd(), value)
  } catch {
    return undefined
  }
}

function pathKey(absolute: string): string {
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

function recordId(key: string): string {
  return createHash('sha256').update(`dsh-knowledge:artifact:${key}`).digest('hex').slice(0, 32)
}

/** 去除上传或缓存文件名自带的 16~64 位十六进制随机哈希前缀（例如 2e46d547b035d7a5b67f0c2d-文件名.pdf）。 */
export function stripHashPrefix(name: string): string {
  const trimmed = name.trim()
  const cleaned = trimmed.replace(/^[0-9a-f]{16,64}[-_]+/iu, '').trim()
  return cleaned.length > 0 ? cleaned : trimmed
}

function stripHashPrefixInPath(posixPath: string): string {
  const parts = posixPath.split('/')
  if (parts.length === 0) return posixPath
  parts[parts.length - 1] = stripHashPrefix(parts[parts.length - 1] ?? '')
  return parts.join('/')
}

function uploadDisplay(name: string): string {
  return stripHashPrefix(basename(name))
}

function artifactTitle(display: string): string {
  const clean = stripHashPrefix(basename(display))
  const max = 200
  return clean.length <= max ? clean : `…${clean.slice(-(max - 1))}`
}

/** 简化分组：上传 / 会话产出只保留来源这一层文件夹（不再多套一层「上传文件/文档」或「会话产出/文档」）。 */
export function artifactGroup(_extension: string, source?: string): string {
  // 知识文档的 group 必须是非空的有效分组；单层来源文件夹既避免嵌套，也满足创建校验。
  return source === 'upload' ? '上传文件' : '会话产出'
}

function paperTitle(title: string): string {
  const prefix = '论文 · '
  const max = 200 - prefix.length
  const value = title.replace(/\s+/gu, ' ').trim() || '未命名论文'
  return value.length <= max ? `${prefix}${value}` : `${prefix}${value.slice(0, max - 1)}…`
}

function artifactBody(input: {
  title: string
  display: string
  blob: string
  archivePath: string
  sha256: string
  size: number
  mediaType: string
  source: ArtifactCandidate['source']
  description?: string
  extension: string
  content: ArtifactContent
  paper?: PaperMetadata
  storeContent: boolean
  context: ArtifactIngestContext
}): string {
  const paper = input.paper
  const extracted = paper === undefined ? extractArtifactKeywords(`${input.display}\n${input.content.text}`, 12) : []
  const keywords = [...new Set([...(paper?.keywords ?? []), ...extracted])].slice(0, 20)
  const lines = [
    `# ${input.title}`,
    '',
    `- 源文件：\`${input.display}\``,
    `- 归档副本：\`${input.blob}\``,
    `- 文件路径：\`${input.archivePath}\``,
    `- 大小：${formatBytes(input.size)}`,
    `- 类型：${input.mediaType}`,
    `- SHA-256：\`${input.sha256}\``,
    `- 来源：${sourceLabel(input.source)}`,
    `- 会话：\`${input.context.sessionId}\` · 第 ${input.context.turn} 轮`,
    ...paper === undefined ? [] : [
      `- 论文分类：${paper.categories.join(' / ')}`,
      ...paper.year === undefined ? [] : [`- 年份：${paper.year}`],
      ...paper.arxivId === undefined ? [] : [`- arXiv：\`${paper.arxivId}\``],
      ...paper.doi === undefined ? [] : [`- DOI：\`${paper.doi}\``],
    ],
    `- 关键词：${keywords.length > 0 ? keywords.join('、') : '无'}`,
    ...input.description === undefined ? [] : [`- 说明：${oneLine(input.description)}`],
    ...input.storeContent
      ? []
      : [
          '',
          '> 数据库保存文件链接、元数据、摘要与关键词；完整内容保存在归档目录中的文件里。',
          '',
        ],
  ]
  if (paper?.abstract) {
    lines.push('## 摘要', '', paper.abstract, '')
  }
  if (!input.storeContent) {
    lines.push(
      '## 使用',
      '',
      `使用 read 工具读取 \`${input.archivePath}\` 获取完整内容。`,
    )
  }
  if (input.storeContent) {
    lines.push('', '## 内容')
    if (input.content.text.length > 0) {
      lines.push('', input.content.text)
      if (input.content.truncated) lines.push('', '> 内容超长已截断，完整内容见归档副本。')
    } else if (input.content.note !== undefined) {
      lines.push('', `> ${oneLine(input.content.note)}`)
    } else if (input.content.kind === 'image') {
      lines.push('', `> 图片制品已归档（${input.mediaType}）；知识库保留元数据，原始像素见归档副本。`)
    } else {
      lines.push('', '> 二进制制品已归档；知识库保留元数据，原始字节见归档副本。')
    }
  }
  const body = lines.join('\n')
  return body.length <= MAX_BODY_CHARS ? body : `${body.slice(0, MAX_BODY_CHARS)}\n\n…（已截断）`
}

const KEYWORD_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were', 'have', 'has', 'had',
  'not', 'you', 'your', 'can', 'will', 'would', 'should', 'could', 'but', 'all', 'any', 'our', 'their',
  'they', 'them', 'then', 'than', 'into', 'out', 'its', 'it', 'is', 'to', 'of', 'in', 'on', 'at', 'as', 'by',
  '我们', '你们', '他们', '这个', '那个', '这些', '那些', '可以', '需要', '进行', '以及', '或者', '如果',
  '因为', '所以', '但是', '并且', '通过', '对于', '关于', '一个', '没有', '已经', '还是', '就是', '不是',
  '文件', '内容', '数据', '文档', '相关', '使用', '支持', '自动',
])

/** Bounded term-frequency keywords used for indexing and cross-format links. */
export function extractArtifactKeywords(text: string, limit = 12): string[] {
  const counts = new Map<string, number>()
  const add = (term: string): void => {
    if (term.length < 2 || term.length > 40 || KEYWORD_STOPWORDS.has(term) || /^\d+$/u.test(term)) return
    counts.set(term, (counts.get(term) ?? 0) + 1)
  }
  const source = text.length > 200_000 ? text.slice(0, 200_000) : text
  for (const match of source.toLocaleLowerCase().matchAll(/[a-z][a-z0-9_+-]{2,}/gu)) add(match[0])
  for (const match of source.matchAll(/[\u4e00-\u9fff]{2,}/gu)) {
    const run = match[0]
    for (let index = 0; index + 1 < run.length; index += 1) add(run.slice(index, index + 2))
  }
  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || right[0].length - left[0].length || left[0].localeCompare(right[0]))
    .slice(0, limit)
    .map(([term]) => term)
}

function sourceLabel(source: ArtifactCandidate['source']): string {
  if (source === 'presented') return 'present（制品声明）'
  if (source === 'upload') return '用户上传附件'
  if (source === 'reference') return '任务中读取或引用的文件'
  if (source === 'workspace-change') return '任务中变更的文件'
  if (source === 'folder') return '用户选择文件夹中的文件'
  return '文件工具写入'
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / (1024 * 1024)).toFixed(2)} MB`
}

function oneLine(value: string): string {
  return value.replace(/\s+/gu, ' ').trim().slice(0, 300)
}

function toPosix(value: string): string {
  return value.replace(/\\/gu, '/')
}

function isRecord(value: unknown): value is ArtifactRecord {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.id === 'string'
    && typeof record.path === 'string'
    && typeof record.display === 'string'
    && typeof record.sha256 === 'string'
    && typeof record.blob === 'string'
    && typeof record.entryId === 'string'
    && typeof record.knowledgeBaseId === 'string'
    && typeof record.updatedAt === 'string'
    && typeof record.version === 'number'
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT'
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Convert the small glob dialect used by configuration into a RegExp. */
export function globToRegExp(pattern: string): RegExp {
  const normalized = toPosix(pattern.trim())
  let source = ''
  for (let index = 0; index < normalized.length; index += 1) {
    const character = normalized[index]!
    if (character === '*') {
      if (normalized[index + 1] === '*') {
        index += 1
        if (normalized[index + 1] === '/') {
          index += 1
          source += '(?:.*/)?'
        } else {
          source += '.*'
        }
      } else {
        source += '[^/]*'
      }
    } else if (character === '?') {
      source += '[^/]'
    } else {
      source += character.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&')
    }
  }
  return new RegExp(`^${source}$`, 'iu')
}
