import { randomUUID } from 'node:crypto'
import { mkdtemp, open, readFile, writeFile } from 'node:fs/promises'
import { atomicWriteFile } from './atomic-file.js'
import { isRepositoryFile } from './repository-files.js'
import { extname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { renderOfficePdf } from './office-render.js'
import { HOST_PLUGIN_VERSION } from './host-version.js'
import { VERSION_HEADER } from './plugin-version.js'
import { normalizeWritebackFrequency } from './service-settings.js'
import {handleNoteWorkspace,type NoteWorkspace} from './notes/workspace-http.js'
import { handleWikiHttp } from './wiki/http.js'
import type { WikiBuildQueue } from './wiki/build-queue.js'
import { handleSkillsHttp } from './skills/http.js'
import { handleDocsHttp } from './documents/http.js'
import { ExternalConnectorNotReadyError, matchExternalDocUrl, type ExternalDocConnectorManager } from './connectors.js'
import { handleTrinityHttp } from './trinity/http.js'
import { listArtifacts, readArtifactBytes, replaceArtifactBytes } from './artifacts/http.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  DEFAULT_KNOWLEDGE_BASE_ID, isKnowledgeType, normalizeDraft, normalizeKnowledgeBaseDraft,
  normalizeKnowledgeMountDraft, type CandidateProposal, type KnowledgeBaseDraft, type KnowledgeDraft,
  type ApiTokenRecord, type CandidateChange, type ExtractionJobCompletion, type KnowledgeBasePatch, type KnowledgeMountDraft, type ReviewDecision, type TokenPermission,
} from './domain.js'
import { LocalKnowledgeProvider } from './local-provider.js'
import { normalizeFinalizationChange } from './document-lifecycle.js'
import { handleV14Http } from './v14-http.js'
import type { KnowledgeEventBus } from './realtime-events.js'
import { isV14SupportedFileName, mediaTypeForV14File, MAX_AV_BYTES } from './v14-store.js'
import { normalizeDocumentGroup } from './document-groups.js'
import type { RuntimeContextLike } from './runtime.js'
import { isNoteId, type NoteReference, type NoteListRequest } from './notes/domain.js'
import { renderNoteSharePage } from './notes/share-page.js'
import { createNoteShareManifest, importNoteShare, inspectNoteShareUrl, type NoteShareRequestPolicy } from './notes/share-import.js'
import { renderKnowledgeSharePage } from './knowledge-share-page.js'
import { renderKnowledgeBaseSharePage } from './knowledge-base-share-page.js'
import { renderWorklogSharePage } from './worklog-share-page.js'
import type { KnowledgeShareStore } from './knowledge-share.js'
import type { CloudSyncControl } from './cloud-sync.js'
import type { RecallUsage, RecallPreferencePatch, FrictionInput } from './recall-ranking.js'
import type { RetrievalIndexScope } from './retrieval-index.js'

const MAX_BODY_BYTES = 1_048_576
const MAX_NOTE_BODY_BYTES = 64 * 1024 * 1024
const MAX_SHARED_NOTE_PREVIEW_BYTES = 512 * 1024
export const LOCAL_MANAGEMENT_API_PREFIX = '/knowledge-local/v1'

export interface KnowledgeApiOptions {
  noteWorkspace?:NoteWorkspace

  worklog?: (method: string, path: string, data: Record<string, unknown>, query: URLSearchParams) => Promise<unknown>
  worklogBrowser?: (method: string, path: string, data: Record<string, unknown>, query: URLSearchParams) => Promise<unknown>
  shareRequestPolicy?: () => NoteShareRequestPolicy
  knowledgeShares?: KnowledgeShareStore
  cloudSync?: CloudSyncControl
  tencentDocs?: {
    status(signal?: AbortSignal): Promise<unknown>
    saveToken(token: string): Promise<unknown>
    clearToken(): Promise<unknown>
    importDocument(input: { url: string; knowledgeBaseId?: string; title?: string; group?: string }, signal?: AbortSignal): Promise<unknown>
    publish(documentId: string, signal?: AbortSignal): Promise<unknown>
  }
  authMode?: 'bearer' | 'same-origin'
  /** Wiki 编译需要模型：由 index 注入 ctx.llm（HTTP 请求里没有会话上下文） */
  wikiLlm?: RuntimeContextLike['llm']
  /** 持久化串行 Wiki 编译队列（崩溃续跑 + 3 次重试 + 同步到后台任务面板） */
  wikiBuildQueue?: WikiBuildQueue
  /** 默认 Wiki 模型路由解析（默认与 DSH 主会话配置一致） */
  resolveWikiDefaultRoute?: () => Promise<{ provider: string; model: string } | undefined>
  /** 制品根目录（预览用，只读） */
  artifactsRoot?: string
  ocrSettings?: { read(): Record<string, unknown>; write(patch: Record<string, unknown>): Promise<Record<string, unknown>> }
  localOcr?: {
    status(): Promise<unknown>
    install(presetId: string): unknown
  }
  ciriBridge?: {
    status(): unknown
    updateSettings(patch: Record<string, unknown>): unknown
    sync(options?: { forceExportDigest?: boolean }): Promise<unknown>
  }
  teamSync?: {
    status(): unknown
    updateSettings(patch: Record<string, unknown>): Promise<unknown>
    sync(direction?: 'both' | 'push' | 'pull'): Promise<unknown>
    digest(input: { mode: 'daily' | 'monthly' | 'range'; date?: string; month?: string; startDate?: string; endDate?: string; baseIds?: string[] }): Promise<unknown>
  }
  connectors?: ExternalDocConnectorManager
  storageStats?: () => Promise<{ totalBytes: number; totalDocs: number }>
  folderAsBase?: (input: { path: string }) => Promise<{ baseId: string; name: string; imported: number; skipped: number; truncated: boolean }>
  service?: {
    current(): { publicApiEnabled: boolean; publicApiPrefix: string; writebackProvider?: string; writebackModel?: string; extractionEveryTurns?:number; extractionIdleSeconds?:number }
    update(patch: { publicApiEnabled?: boolean; writebackProvider?: string | null; writebackModel?: string | null; extractionEveryTurns?:number; extractionIdleSeconds?:number }): Promise<{ publicApiEnabled: boolean; publicApiPrefix: string; writebackProvider?: string; writebackModel?: string; extractionEveryTurns?:number; extractionIdleSeconds?:number }>
  }
  config?: {
    current(): unknown
    update(patch: Record<string, unknown>): Promise<unknown>
  }
  /** 零拷贝外链文件登记（仅本地 Provider 支持）。 */
  docLink?: (input: { path: string; knowledgeBaseId?: string; title?: string; fuelRole?: string }) => Promise<unknown>
  docLinkScan?: (knowledgeBaseId: string) => Promise<unknown>
  uploadDocument?: (input: { name: string; bytes: Uint8Array; baseName?: string; group?: string; folderId?: string; conflictPolicy?: string }) => Promise<unknown>
  uploadJobStatus?: (jobId: string) => unknown
  cancelUploadJob?: (jobId: string) => boolean
  reparseDocument?: (entryId: string) => Promise<{ ok: boolean; status: string; message?: string }>
  eventBus?: KnowledgeEventBus
  archiveStatus?: () => unknown
  revealPath?: (input: { path: string }) => Promise<unknown>
  ocrArtifact?: (input: { artifactId: string; name: string; bytes: Buffer; entryId?: string }) => Promise<unknown>
  webClip?: (input: { url: string; knowledgeBaseId?: string; knowledgeBaseName?: string; group?: string; appendTo?: string }) => Promise<unknown>
  tasks?: () => unknown
  rulesSettings?: {
    read(): { rules: string; autoIngest: boolean; wikiSchema: string; wikiProvider?: string; wikiModel?: string; wikiConcurrency?: number; autoBuildWiki?: boolean; featureRoutes?: Record<string, { provider: string; model: string }>; forgetting?: { enabled: boolean; halfLifeDays: number; forgetThreshold: number }; allowAgentSave?: boolean; showAiKnowledgeBase?: boolean; archiveFinalOnly?: boolean; onboardingCompleted?: boolean; enableExternalConnectors?: boolean }
    write(patch: { rules?: string; autoIngest?: boolean; wikiSchema?: string; wikiProvider?: string; wikiModel?: string; wikiConcurrency?: number; autoBuildWiki?: boolean; featureRoutes?: Record<string, { provider: string; model: string }>; forgetting?: { enabled?: boolean; halfLifeDays?: number; forgetThreshold?: number }; allowAgentSave?: boolean; showAiKnowledgeBase?: boolean; archiveFinalOnly?: boolean; onboardingCompleted?: boolean; enableExternalConnectors?: boolean }): { rules: string; autoIngest: boolean; wikiSchema: string; wikiProvider?: string; wikiModel?: string; wikiConcurrency?: number; autoBuildWiki?: boolean; featureRoutes?: Record<string, { provider: string; model: string }>; forgetting?: { enabled: boolean; halfLifeDays: number; forgetThreshold: number }; allowAgentSave?: boolean; showAiKnowledgeBase?: boolean; archiveFinalOnly?: boolean; onboardingCompleted?: boolean; enableExternalConnectors?: boolean }
    preview(): { policy: string; system: string; rules: string; autoIngest: boolean; wikiSchema: string; wikiProvider?: string; wikiModel?: string; wikiConcurrency?: number; autoBuildWiki?: boolean; featureRoutes?: Record<string, { provider: string; model: string }>; forgetting?: { enabled: boolean; halfLifeDays: number; forgetThreshold: number }; allowAgentSave?: boolean; showAiKnowledgeBase?: boolean; archiveFinalOnly?: boolean; onboardingCompleted?: boolean; enableExternalConnectors?: boolean }
  }
  task?: (id: string) => unknown
  officePreviewDir?: string
  documentCleanup?: {
    preview(input: { groups: string[]; olderThanDays: number }): Promise<unknown>
    archive(input: { groups: string[]; olderThanDays: number; limit?: number }): Promise<unknown>
  }
  univerOpen?: (input: { documentId: string; name: string; source: string }) => Promise<unknown>
  univerOpenPath?: (input: { name: string; source: string }) => Promise<unknown>
  univerOfficeCopy?: (input: { sessionId: string; name: string; bytes: Uint8Array }) => Promise<{ url: string; handleId: string }>
  univerOfficeExport?: (input: { handleId: string }) => Promise<{ bytes: Uint8Array; name: string }>
  /** Save edited Office bytes through the archive owner (blob + knowledge entry text/version in sync). */
  saveOfficeArtifact?: (input: { artifactId: string; bytes: Uint8Array; name: string }) => Promise<{ status: number; body: Record<string, unknown> }>
  univerOfficeDiscard?: (input: { handleId: string }) => Promise<{ discarded: boolean }>
  univerExport?: (input: { documentId: string; source: string; file: string; worktreeId: string; unitId: string }) => Promise<unknown>
  gitSync?: {
    status(): Promise<unknown>
    push(message?: string): Promise<unknown>
    pull(): Promise<unknown>
  }
  getSessionRoute?: () => { provider: string; model: string } | undefined
}

export function registerKnowledgeApi(
  ctx: RuntimeContextLike,
  provider: LocalKnowledgeProvider,
  prefix: string,
  options: KnowledgeApiOptions = {},
): () => void {
  const webServer = ctx.webServer ?? ctx.get('webServer') as RuntimeContextLike['webServer']
  if (webServer === undefined) throw new Error('exposeApi requires the DSH webServer service')
  return webServer.register({
    kind: 'prefix',
    path: prefix,
    handler: async (req, res) => {
      if (!res.headersSent) res.setHeader(VERSION_HEADER, HOST_PLUGIN_VERSION)
      try {
        await dispatch(provider, prefix, options, req, res)
      } catch (error) {
        const status = statusOf(error)
        if (status >= 500) {
          ctx.logger.error(`dsh-knowledge API ${req.method ?? 'GET'} ${req.url ?? ''} failed (${status}): ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
        }
        sendError(res, error)
      }
    },
  })
}

async function dispatch(
  provider: LocalKnowledgeProvider,
  prefix: string,
  options: KnowledgeApiOptions,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://knowledge.local')
  const relative = url.pathname.slice(prefix.length).replace(/^\/+|\/+$/g, '')
  let segments: string[]
  try {
    segments = relative.length === 0 ? [] : relative.split('/').map(decodeURIComponent)
  } catch {
    throw httpError(400, 'knowledge API path contains invalid encoding')
  }
  const method = req.method ?? 'GET'

  if (method === 'GET' && segments[0] === 'health') {
    return sendJson(res, 200, { ok: true, service: 'dsh-knowledge', schemaVersion: 19, version: HOST_PLUGIN_VERSION })
  }

  if (segments[0] === 'shared') {
    if (method !== 'GET') throw httpError(405, 'shared notes are read-only')
    const token = segments[1]
    if (token === undefined) throw httpError(404, 'shared note was not found')
    const share = provider.notes.getShareByToken(token)
    if (share === undefined) throw httpError(404, 'shared note was not found or is no longer available')
    if (segments[2] === 'content' && segments.length === 3) {
      const requestedId = url.searchParams.get('noteId') ?? share.noteId
      if (!isNoteId(requestedId) || !provider.notes.isWithin(share.noteId, requestedId)) throw httpError(404, 'shared note content was not found')
      const note = await provider.notes.read(requestedId)
      return sendOpaqueFile(res, note.node.name, note.node.mediaType ?? 'application/octet-stream', note.content, url.searchParams.get('download') === '1')
    }
    if (segments[2] === 'manifest' && segments.length === 3) {
      const sharedNodes = share.node.kind === 'folder' ? provider.notes.listSharedSubtree(share.noteId, 501) : [share.node]
      const truncated = sharedNodes.length > 500
      return sendJson(res, 200, createNoteShareManifest(share, sharedNodes.slice(0, 500), truncated))
    }
    if (segments.length !== 2) throw httpError(404, 'shared note route was not found')
    const sharedNodes = share.node.kind === 'folder' ? provider.notes.listSharedSubtree(share.noteId, 501) : [share.node]
    const listTruncated = sharedNodes.length > 500
    const nodes = sharedNodes.slice(0, 500)
    const requestedId = url.searchParams.get('note')
    let selectedNode = share.node.kind === 'folder' ? undefined : share.node
    if (requestedId !== null) {
      if (!isNoteId(requestedId) || !provider.notes.isWithin(share.noteId, requestedId)) throw httpError(404, 'shared note content was not found')
      const requested = provider.notes.get(requestedId)
      if (requested === undefined || requested.kind === 'folder') throw httpError(404, 'shared note content was not found')
      selectedNode = requested
    }
    let selectedText: string | undefined
    let contentTruncated = false
    if (selectedNode?.editable) {
      const preview = await provider.notes.readPreview(selectedNode.id, MAX_SHARED_NOTE_PREVIEW_BYTES)
      selectedText = preview.content.toString('utf8')
      contentTruncated = preview.truncated
    }
    return sendHtml(res, 200, renderNoteSharePage({
      apiPrefix: prefix,
      share,
      nodes,
      ...selectedNode === undefined ? {} : { selectedNode },
      ...selectedText === undefined ? {} : { selectedText },
      contentTruncated,
      listTruncated,
    }))
  }

  if (segments[0] === 'shared-knowledge' && options.knowledgeShares !== undefined) {
    if (method !== 'GET') throw httpError(405, 'shared knowledge is read-only')
    const token = segments[1]
    if (token === undefined) throw httpError(404, 'shared knowledge was not found')
    const share = await options.knowledgeShares.get(token)
    if (share === undefined) throw httpError(404, 'shared knowledge was not found or is no longer available')
    const entry = await provider.get(share.id)
    if (entry === undefined || entry.status !== 'active') throw httpError(404, 'shared knowledge was not found or is no longer available')
    if (segments[2] === 'raw' && segments.length === 3) {
      return sendOpaqueFile(res, `${entry.title}.md`, 'text/markdown; charset=utf-8', Buffer.from(entry.body, 'utf8'), url.searchParams.get('download') === '1')
    }
    if (segments[2] === 'manifest' && segments.length === 3) {
      return sendJson(res, 200, {
        kind: 'knowledge-document',
        title: entry.title,
        createdAt: share.createdAt,
        updatedAt: entry.updatedAt,
        version: entry.version,
        bodyLength: entry.body.length,
      })
    }
    if (segments.length !== 2) throw httpError(404, 'shared knowledge route was not found')
    return sendHtml(res, 200, renderKnowledgeSharePage({
      apiPrefix: prefix,
      token,
      title: entry.title,
      body: entry.body,
    }))
  }

  if (segments[0] === 'shared-base' && options.knowledgeShares !== undefined) {
    if (method !== 'GET') throw httpError(405, 'shared knowledge base is read-only')
    const token = segments[1]
    if (token === undefined) throw httpError(404, 'shared knowledge base was not found')
    const share = await options.knowledgeShares.get(token)
    if (share === undefined || share.kind !== 'base') throw httpError(404, 'shared knowledge base was not found or is no longer available')
    const base = await provider.getKnowledgeBase(share.id)
    if (base === undefined || base.status !== 'active') throw httpError(404, 'shared knowledge base was not found or is no longer available')
    const allDocuments: Array<{ id: string; title: string; relPath: string }> = []
    let cursor: string | undefined
    let total = 0
    do {
      const page = await provider.listDocumentIndex({ knowledgeBaseIds: [share.id], limit: 100, ...(cursor === undefined ? {} : { cursor }) })
      allDocuments.push(...page.items.map(document => ({ id: document.id, title: document.title, relPath: document.relPath })))
      total = page.total
      cursor = page.nextCursor
    } while (cursor !== undefined && allDocuments.length < 2000)
    const requestedId = url.searchParams.get('doc')
    const selectedId = requestedId ?? allDocuments[0]?.id
    const selected = selectedId === undefined ? undefined : await provider.getDocument(selectedId)
    if (selected !== undefined && selected.knowledgeBaseId !== share.id) throw httpError(404, 'shared document was not found')
    if (segments[2] === 'raw' && segments.length === 3) {
      if (selected === undefined) throw httpError(404, 'shared document was not found')
      return sendOpaqueFile(res, `${selected.title}.md`, 'text/markdown; charset=utf-8', Buffer.from(selected.content, 'utf8'), url.searchParams.get('download') === '1')
    }
    if (segments.length !== 2) throw httpError(404, 'shared knowledge base route was not found')
    const documents = allDocuments.map(document => ({
      id: document.id,
      title: document.title,
      relPath: document.relPath,
      body: document.id === selected?.id ? selected.content : '',
    }))
    return sendHtml(res, 200, renderKnowledgeBaseSharePage({
      apiPrefix: prefix,
      token,
      baseName: base.name,
      documents,
      ...(selected === undefined ? {} : { selectedId: selected.id }),
      truncated: total > allDocuments.length,
    }))
  }

  const worklogRead = options.worklogBrowser ?? options.worklog
  if (segments[0] === 'shared-worklog' && worklogRead !== undefined) {
    if (method !== 'GET') throw httpError(405, 'shared worklog is read-only')
    const token = segments[1]
    if (token === undefined) throw httpError(404, 'shared worklog was not found')
    const share = await options.knowledgeShares?.get(token)
    if (share === undefined || share.kind !== 'worklog') throw httpError(404, 'shared worklog was not found or is no longer available')
    const requestedDay = url.searchParams.get('day')?.trim()
    if (requestedDay !== undefined && !/^\d{4}-\d{2}-\d{2}$/u.test(requestedDay)) throw httpError(400, 'day must be YYYY-MM-DD')
    type WorklogShareState = { today?: string; days?: Array<string | { day?: string }> }
    const state = await worklogRead('GET', '/state', {}, new URLSearchParams()) as WorklogShareState
    const days = (state.days ?? []).map(item => typeof item === 'string' ? item : typeof item?.day === 'string' ? item.day : '').filter(Boolean)
    const day = requestedDay ?? state.today ?? days[0] ?? ''
    if (!day) throw httpError(404, 'worklog has no report to share')
    const detail = await worklogRead('GET', '/day-summary', {}, new URLSearchParams({ day })) as {
      report?: { markdown?: unknown; updated?: unknown }
    }
    const markdown = typeof detail?.report?.markdown === 'string' ? detail.report.markdown : ''
    if (segments[2] === 'raw' && segments.length === 3) {
      return sendOpaqueFile(res, `工作日报-${day}.md`, 'text/markdown; charset=utf-8', Buffer.from(markdown, 'utf8'), url.searchParams.get('download') === '1')
    }
    if (segments.length !== 2) throw httpError(404, 'shared worklog route was not found')
    let todos: Array<{ text: string; cat?: string; done?: boolean; carriedFrom?: string }> = []
    try {
      const brief = await worklogRead('GET', '/brief', {}, new URLSearchParams({ day })) as { todos?: unknown }
      if (Array.isArray(brief?.todos)) todos = brief.todos.filter((item): item is { text: string; cat?: string; done?: boolean; carriedFrom?: string } => item !== null && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string')
    } catch { /* todo list is optional on the public page */ }
    return sendHtml(res, 200, renderWorklogSharePage({
      apiPrefix: prefix,
      token,
      day,
      days,
      markdown,
      ...(typeof detail?.report?.updated === 'number' ? { updated: detail.report.updated } : {}),
      todos,
    }))
  }

  const isBrowserMediaGet = isSameOriginBrowserMediaGet(method, segments)
  const actor = options.authMode === 'same-origin'
    ? authenticateSameOrigin(req, isBrowserMediaGet)
    : authenticateBearer(provider, req)

  // 对话沉淀提取的内嵌图片/附件永久访问路由（按 SHA-256 寻址，同源免自定义头）
  if (method === 'GET' && segments.length === 2 && segments[0] === 'chat-assets' && segments[1]) {
    requirePermission(actor.permissions, 'read')
    if (options.artifactsRoot === undefined) throw httpError(404, 'artifacts are not configured')
    const fileName = segments[1]
    if (!/^[a-f0-9]{64}\.[a-z0-9]{1,10}$/u.test(fileName)) throw httpError(400, 'invalid asset name')
    const blobPath = join(options.artifactsRoot, 'blobs', fileName.slice(0, 2), fileName)
    const bytes = await readFile(blobPath).catch(() => undefined)
    if (bytes === undefined) throw httpError(404, 'asset was not found')
    return sendOpaqueFile(res, fileName, mediaTypeForV14File(fileName), bytes, url.searchParams.get('download') === '1')
  }

  // 全局 SSE 实时事件流：推送上传解析进度、文档编辑/归档/引用变更与 Wiki 编译状态
  if (method === 'GET' && segments.length === 1 && segments[0] === 'events') {
    requirePermission(actor.permissions, 'read')
    if (options.eventBus === undefined) throw httpError(501, 'realtime events are not configured')
    options.eventBus.subscribe(res)
    return
  }

  // v1.4 资料库全量新增/扩展路由（文件夹树 / 标签 / 归档闭环 / 预检 / 对话沉淀 / 引用反查 / 审计日志 / OCR 更正 / 批量下载 / 清单导出）
  const v14Handled = await handleV14Http(
    {
      provider,
      ...(options.artifactsRoot ? { artifactsRoot: options.artifactsRoot } : {}),
      ...(options.storageStats ? { artifactsTotalBytes: async () => (await options.storageStats!()).totalBytes } : {}),
      ...(options.cancelUploadJob ? { cancelUploadJob: options.cancelUploadJob } : {}),
      ...(options.reparseDocument ? { reparseDocument: options.reparseDocument } : {}),
      ...(options.wikiLlm && options.resolveWikiDefaultRoute ? {
        generateChatNoteTitle: async ({ content, mode }: { content: string; mode: 'full_reply' | 'selection' }) => {
          const route = await options.resolveWikiDefaultRoute!().catch(() => undefined)
          if (!route) return undefined
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), 5000)
          try {
            let out = ''
            for await (const chunk of options.wikiLlm!.stream({
              provider: route.provider,
              model: route.model,
              system: '你是资料库命名助手。根据用户提供的对话内容，生成一个简明精准的中文资料标题（8~22字），不要加引号、书名号、序号或解释，只输出标题本身。',
              messages: [{
                id: randomUUID(),
                role: 'user',
                content: [{ type: 'text', text: `请为以下${mode === 'selection' ? '圈选片段' : '对话回答'}拟一个资料标题：\n\n${content.slice(0, 1200)}` }],
                source: { kind: 'plugin', plugin: 'dsh-knowledge:chat-note-title' },
              }],
              maxTokens: 48,
              temperature: 0.1,
              signal: controller.signal,
            })) {
              if (chunk.type === 'text-delta' && typeof (chunk as { text?: string }).text === 'string') {
                out += (chunk as { text: string }).text
              }
            }
            return out.trim().split(/\r?\n/u)[0]?.trim() || undefined
          } finally {
            clearTimeout(timer)
          }
        },
      } : {}),
      ...(options.eventBus ? { eventBus: options.eventBus } : {}),
    },
    method,
    segments,
    url.searchParams,
    () => readObject(req),
  )
  if (v14Handled !== undefined) {
    requirePermission(actor.permissions, method === 'GET' ? 'read' : 'write')
    if (v14Handled.binary !== undefined) {
      return sendOpaqueFile(res, v14Handled.binary.fileName, v14Handled.binary.contentType, Buffer.from(v14Handled.binary.data), true)
    }
    return sendJson(res, v14Handled.status, v14Handled.body)
  }

  if (segments[0] === 'trinity') {
    requirePermission(actor.permissions, method === 'GET' ? 'read' : 'write')
    const result = await handleTrinityHttp(provider, method, segments, url.searchParams, () => readObject(req))
    return sendJson(res, result.status, result.body)
  }

  if (segments[0] === 'cloud-sync' && options.cloudSync !== undefined) {
    requirePermission(actor.permissions, 'admin')
    if (method === 'GET' && segments.length === 1) return sendJson(res, 200, await options.cloudSync.status())
    if (method === 'PUT' && segments.length === 1) {
      const body = await readObject(req)
      return sendJson(res, 200, await options.cloudSync.configure({
        ...(typeof body.url === 'string' ? { url: body.url } : {}),
        ...(typeof body.token === 'string' ? { token: body.token } : {}),
        ...(typeof body.userName === 'string' ? { userName: body.userName } : {}),
        ...(typeof body.autoSync === 'boolean' ? { autoSync: body.autoSync } : {}),
        ...(typeof body.intervalMinutes === 'number' ? { intervalMinutes: body.intervalMinutes } : {}),
        ...(typeof body.filesDir === 'string' ? { filesDir: body.filesDir } : {}),
        ...(typeof body.filesOut === 'string' ? { filesOut: body.filesOut } : {}),
        ...(typeof body.base === 'string' ? { base: body.base } : {}),
      }))
    }
    if (method === 'POST' && segments.length === 2 && segments[1] === 'run') {
      const body = await readObject(req)
      const mode = body.mode
      if (mode !== 'push' && mode !== 'pull' && mode !== 'sync') throw httpError(400, 'sync mode must be push, pull or sync')
      return sendJson(res, 202, await options.cloudSync.run(mode))
    }
    throw httpError(404, 'cloud sync route was not found')
  }

  if(options.authMode==='same-origin' && options.noteWorkspace && await handleNoteWorkspace(options.noteWorkspace,relative,url,req,res))return

  if (segments[0] === 'note-sync') {
    if(method==='GET' && segments.length===1){requirePermission(actor.permissions,'read');return sendJson(res,200,provider.notes.syncManifest())}
    if(method==='POST' && segments.length===1){
      const body=JSON.parse((await readBinary(req,90*1024*1024)).toString('utf8')) as import('./notes/sync-protocol.js').NoteSyncChange
      requirePermission(actor.permissions,body?.value===null?'admin':'write')
      if(body?.value===null && provider.notes.get(body.id)){
        const refs=await noteReferencesForSubtree(provider,body.id)
        if(refs.length)throw httpError(409,'笔记仍被知识文档引用，不能同步删除')
      }
      return sendJson(res,200,provider.notes.applySyncChange(actor.id,body))
    }
    throw httpError(405,'unsupported note sync method')
  }

  if (segments[0] === 'artifacts') {
    requirePermission(actor.permissions, 'read')
    if (method === 'GET' && segments.length === 2 && segments[1] === 'status') {
      if (options.archiveStatus === undefined) throw httpError(501, 'archive status is not configured')
      return sendJson(res, 200, options.archiveStatus())
    }
    const artifactsRoot = options.artifactsRoot
    if (artifactsRoot === undefined) throw httpError(501, 'artifacts are not configured')
    if (method === 'GET' && segments.length === 1) {
      const result = await listArtifacts({ root: artifactsRoot }, url.searchParams)
      return sendJson(res, result.status, result.body)
    }
    if (method === 'PUT' && segments.length === 3 && segments[2] === 'raw') {
      requirePermission(actor.permissions, 'write')
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const bytes = new Uint8Array(Buffer.concat(chunks))
      if (bytes.byteLength === 0) throw httpError(400, 'empty body')
      if (bytes.byteLength > 64 * 1024 * 1024) throw httpError(413, 'artifact replacement is limited to 64 MiB')
      const expected = url.searchParams.get('expectedSha256') ?? undefined
      const result = await replaceArtifactBytes({ root: artifactsRoot }, segments[1] as string, bytes, expected === undefined ? {} : { expectedSha256: expected })
      if (result.status !== 200) throw httpError(result.status, typeof (result.body as { error?: string }).error === 'string' ? (result.body as { error: string }).error : 'artifact write failed')
      options.eventBus?.publish('doc.updated', { action: 'artifact_raw', entryId: segments[1] })
      return sendJson(res, 200, result.body)
    }
    if (method === 'GET' && segments.length === 3 && segments[2] === 'raw') {
      const result = await readArtifactBytes({ root: artifactsRoot }, segments[1] as string)
      if (result.status !== 200 || result.bytes === undefined) throw httpError(result.status, typeof (result.body as { error?: string }).error === 'string' ? (result.body as { error: string }).error : 'artifact read failed')
      res.writeHead(200, {
        'content-type': result.contentType ?? 'application/octet-stream',
        'content-length': String(result.bytes.byteLength),
        'content-disposition': `inline; filename*=UTF-8''` + encodeURIComponent(result.fileName ?? 'artifact'),
        'cache-control': 'private, max-age=60',
      })
      res.end(Buffer.from(result.bytes))
      return
    }
    if (method === 'POST' && segments.length === 3 && segments[2] === 'ocr') {
      requirePermission(actor.permissions, 'write')
      if (options.ocrArtifact === undefined) throw httpError(501, 'OCR is not configured')
      const result = await readArtifactBytes({ root: artifactsRoot }, segments[1] as string)
      if (result.status !== 200 || result.bytes === undefined) throw httpError(result.status, typeof (result.body as { error?: string }).error === 'string' ? (result.body as { error: string }).error : 'artifact read failed')
      const body = await readObject(req)
      return sendJson(res, 200, await options.ocrArtifact({
        artifactId: segments[1] as string,
        name: result.fileName ?? `${segments[1] as string}.bin`,
        bytes: Buffer.from(result.bytes),
        ...(typeof body.entryId === 'string' && body.entryId.trim() ? { entryId: body.entryId.trim() } : {}),
      }))
    }
    if (method === 'GET' && segments.length === 3 && segments[2] === 'office-preview') {
      if (options.officePreviewDir === undefined) throw httpError(501, 'Office preview is not configured')
      const result = await readArtifactBytes({ root: artifactsRoot }, segments[1] as string)
      if (result.status !== 200 || result.bytes === undefined) throw httpError(result.status, typeof (result.body as { error?: string }).error === 'string' ? (result.body as { error: string }).error : 'artifact read failed')
      const fileName = result.fileName ?? `${segments[1] as string}.bin`
      const extension = fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.')) : '.bin'
      const source = join(tmpdir(), `dsh-knowledge-artifact-${segments[1] as string}${extension}`)
      await writeFile(source, Buffer.from(result.bytes))
      const pdf = await renderOfficePdf(source, { cacheDir: options.officePreviewDir })
      return sendOpaqueFile(res, `${segments[1] as string}.pdf`, 'application/pdf', await readFile(pdf), false)
    }
    if (method === 'DELETE' && segments.length === 3 && segments[2] === 'univer') {
      requirePermission(actor.permissions, 'write')
      if (options.univerOfficeDiscard === undefined) throw httpError(501, 'Univer Office 释放未启用')
      const body = await readObject(req)
      return sendJson(res, 200, await options.univerOfficeDiscard({ handleId: requiredString(body.handleId, 'handleId') }))
    }
    if (method === 'POST' && segments.length === 3 && segments[2] === 'univer') {
      requirePermission(actor.permissions, 'write')
      if (options.univerOpenPath === undefined && options.univerOfficeCopy === undefined) throw httpError(501, 'Univer is not available')
      const result = await readArtifactBytes({ root: artifactsRoot }, segments[1] as string)
      if (result.status !== 200 || result.bytes === undefined) throw httpError(result.status, typeof (result.body as { error?: string }).error === 'string' ? (result.body as { error: string }).error : 'artifact read failed')
      const fileName = result.fileName ?? 'Office 文件'
      const extension = extname(fileName).toLowerCase()
      if (!['.docx', '.xlsx', '.pptx', '.csv', '.tsv'].includes(extension)) {
        throw httpError(415, 'Univer 导入支持 DOCX、XLSX、PPTX、CSV 和 TSV')
      }
      const request = await readObject(req)
      if (typeof request.sessionId === 'string' && options.authMode === 'same-origin' && options.univerOfficeCopy !== undefined) {
        return sendJson(res, 200, await options.univerOfficeCopy({ sessionId: request.sessionId, name: fileName, bytes: result.bytes }))
      }
      if (options.univerOpenPath === undefined) throw httpError(400, '需要当前 DSH 会话')
      const staging = await mkdtemp(join(tmpdir(), 'dsh-knowledge-univer-'))
      const source = join(staging, `source${extension}`)
      await writeFile(source, result.bytes, { flag: 'wx', mode: 0o600 })
      return sendJson(res, 200, await options.univerOpenPath({ name: fileName, source }))
    }
    if (method === 'POST' && segments.length === 3 && segments[2] === 'reveal') {
      requirePermission(actor.permissions, 'read')
      if (options.revealPath === undefined) throw httpError(501, '本机文件定位未启用')
      const blob = await artifactBlobPath(artifactsRoot, segments[1] as string)
      if (blob === undefined) throw httpError(404, `artifact ${segments[1] as string} was not found`)
      return sendJson(res, 200, await options.revealPath({ path: blob }))
    }
    if (method === 'POST' && segments.length === 3 && segments[2] === 'univer-export') {
      requirePermission(actor.permissions, 'write')
      if (options.univerOfficeExport === undefined) throw httpError(501, 'Univer Office 导出未启用')
      const body = await readObject(req)
      const exported = await options.univerOfficeExport({ handleId: requiredString(body.handleId, 'handleId') })
      const replaced = options.saveOfficeArtifact !== undefined
        ? await options.saveOfficeArtifact({ artifactId: segments[1] as string, bytes: exported.bytes, name: exported.name })
        : await replaceArtifactBytes({ root: artifactsRoot }, segments[1] as string, exported.bytes)
      if (replaced.status !== 200) {
        throw httpError(replaced.status, typeof (replaced.body as { error?: string }).error === 'string'
          ? (replaced.body as { error: string }).error
          : 'Office 文件写回失败')
      }
      return sendJson(res, 200, { ...(replaced.body as Record<string, unknown>), name: exported.name })
    }
    throw httpError(404, 'artifact route not found')
  }
  if (segments[0] === 'skills' && segments[1] === 'propose' && segments.length === 2 && method === 'POST') {
    requirePermission(actor.permissions, 'write')
    const body = await readObject(req)
    const service = options.service?.current()
    const providerName = typeof body.provider === 'string' && body.provider.trim() ? body.provider.trim() : service?.writebackProvider
    const modelName = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : service?.writebackModel
    if (providerName === undefined || modelName === undefined) throw httpError(409, '没有可用的模型路由：请先设置 writeback 模型，或在请求里显式指定 provider/model')
    if (options.wikiLlm === undefined) throw httpError(501, '当前会话没有可用的模型服务')
    const knowledgeBaseId = typeof body.knowledgeBaseId === 'string' && body.knowledgeBaseId.trim() ? body.knowledgeBaseId.trim() : undefined
    let entryIds = Array.isArray(body.entryIds) ? body.entryIds.filter((id): id is string => typeof id === 'string').slice(0, 10) : []
    if (entryIds.length === 0) {
      const latest = await provider.listDocumentIndex({ ...(knowledgeBaseId === undefined ? {} : { knowledgeBaseIds: [knowledgeBaseId] }), limit: 5 })
      entryIds = latest.items.map(item => item.id)
    }
    if (entryIds.length === 0) throw httpError(400, '没有可用于生成技能的知识文档')
    const fuel = (provider as unknown as { fuelSkillFromEntries?: (input: { entryIds: string[]; knowledgeBaseId?: string; callModel: (request: { system: string; user: string; maxTokens: number }) => Promise<string> }) => Promise<unknown> }).fuelSkillFromEntries
    if (fuel === undefined) throw httpError(501, '当前知识库不支持技能生成')
    const result = await fuel.call(provider, {
      entryIds,
      ...(knowledgeBaseId === undefined ? {} : { knowledgeBaseId }),
      callModel: async request => {
        let text = ''
        for await (const chunk of options.wikiLlm!.stream({
          provider: providerName,
          model: modelName,
          system: request.system,
          messages: [{ id: randomUUID(), role: 'user', content: [{ type: 'text', text: request.user }], source: { kind: 'plugin', plugin: 'dsh-knowledge:skill-propose' } }],
          temperature: 0.2,
          maxTokens: request.maxTokens,
        })) {
          if (chunk.type === 'text-delta' && typeof (chunk as { text?: string }).text === 'string') text += (chunk as { text: string }).text
        }
        return text
      },
    })
    return sendJson(res, 200, result)
  }
  if (segments[0] === 'skills') {
    requirePermission(actor.permissions, method === 'GET' ? 'read' : 'write')
    const result = await handleSkillsHttp({ provider }, method, segments, url.searchParams, () => readObject(req))
    if (result.status !== 200) throw httpError(result.status, typeof (result.body as { error?: string }).error === 'string' ? (result.body as { error: string }).error : 'skill request failed')
    return sendJson(res, 200, result.body)
  }
  if (segments[0] === 'notes' && segments[2] === 'office-preview' && segments.length === 3 && method === 'GET') {
    requirePermission(actor.permissions, 'read')
    if (options.officePreviewDir === undefined) throw httpError(501, 'Office preview is not configured')
    const id = segments[1] as string
    const note = provider.notes.get(id)
    if (note === undefined) throw httpError(404, `note node "${id}" was not found`)
    const extension = note.name.split('.').pop()?.toLowerCase() ?? ''
    if (!['pptx', 'ppt', 'docx', 'doc', 'xlsx', 'xls'].includes(extension)) throw httpError(415, 'this note is not an Office document')
    const content = await provider.notes.read(id)
    const temp = join(tmpdir(), `dsh-knowledge-note-${id}.${extension}`)
    await writeFile(temp, content.content, { mode: 0o600 })
    const pdf = await renderOfficePdf(temp, { cacheDir: options.officePreviewDir })
    return sendOpaqueFile(res, `${note.name}.pdf`, 'application/pdf', await readFile(pdf), false)
  }
  if (segments[0] === 'docs' && segments[2] === 'univer-export' && segments.length === 3 && method === 'POST' && (options.univerExport !== undefined || options.univerOfficeExport !== undefined)) {
    requirePermission(actor.permissions, 'write')
    const id = segments[1] as string
    const resolvedSource = await resolveDocumentOfficeSource(provider, options.artifactsRoot, id)
    if (resolvedSource === undefined) throw httpError(404, 'this document has no linked local source')
    const body = await readObject(req)
    if (typeof body.handleId === 'string' && body.handleId.length > 0 && options.univerOfficeExport !== undefined) {
      const exported = await options.univerOfficeExport({ handleId: body.handleId })
      if (resolvedSource.kind === 'artifact') {
        const replaced = options.saveOfficeArtifact !== undefined
          ? await options.saveOfficeArtifact({ artifactId: resolvedSource.artifactId, bytes: exported.bytes, name: exported.name })
          : options.artifactsRoot === undefined
            ? { status: 503, body: { error: 'artifacts root is not configured' } }
            : await replaceArtifactBytes({ root: options.artifactsRoot }, resolvedSource.artifactId, exported.bytes)
        if (replaced.status !== 200) {
          throw httpError(replaced.status, typeof (replaced.body as { error?: string }).error === 'string'
            ? (replaced.body as { error: string }).error
            : 'Office 文件写回失败')
        }
        return sendJson(res, 200, { exported: true, ...(replaced.body as Record<string, unknown>), name: exported.name })
      }
    try {
      await atomicWriteFile(resolvedSource.path, exported.bytes)
      return sendJson(res, 200, { exported: true, output: resolvedSource.path, name: exported.name })
    } catch (error) {
      const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined
      if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES') throw error
      const adopt = (provider as unknown as {
        adoptManagedExportSource?: (entryId: string, bytes: Uint8Array) => Promise<{ path: string; name?: string } | undefined>
      }).adoptManagedExportSource
      const adopted = adopt === undefined ? undefined : await adopt.call(provider, id, exported.bytes)
      if (adopted === undefined) throw error
      // 原件被 Office 等程序占用：改存同目录新文件并 relink，避免让用户丢失导出内容。
      return sendJson(res, 200, { exported: true, output: adopted.path, name: exported.name, relocated: true })
    }
    }
    if (options.univerExport === undefined) throw httpError(501, 'Univer Office 导出未启用')
    const file = requiredString(body.file, 'file')
    const worktreeId = requiredString(body.worktreeId, 'worktreeId')
    const unitId = requiredString(body.unitId, 'unitId')
    return sendJson(res, 200, await options.univerExport({ documentId: id, source: resolvedSource.path, file, worktreeId, unitId }))
  }
  if (segments[0] === 'docs' && segments[2] === 'univer' && segments.length === 3 && method === 'DELETE') {
    requirePermission(actor.permissions, 'write')
    if (options.univerOfficeDiscard === undefined) throw httpError(501, 'Univer Office 释放未启用')
    const body = await readObject(req)
    return sendJson(res, 200, await options.univerOfficeDiscard({ handleId: requiredString(body.handleId, 'handleId') }))
  }
  if (segments[0] === 'docs' && segments[2] === 'univer' && segments.length === 3 && method === 'POST' && (options.univerOpen !== undefined || options.univerOfficeCopy !== undefined || options.univerOpenPath !== undefined)) {
    requirePermission(actor.permissions, 'write')
    const id = segments[1] as string
    const resolvedSource = await resolveDocumentOfficeSource(provider, options.artifactsRoot, id)
    if (resolvedSource === undefined) throw httpError(404, 'this document has no linked local source')
    const source = resolvedSource.path
    const name = resolvedSource.name
    try {
      const request = await readObject(req)
      if (typeof request.sessionId === 'string' && options.authMode === 'same-origin' && options.univerOfficeCopy !== undefined) {
        const handle = await open(source, 'r')
        let bytes: Buffer
        try {
          const info = await handle.stat()
          if (!info.isFile()) throw httpError(415, 'Office 来源必须是文件')
          if (info.size > 50 * 1024 * 1024) throw httpError(413, 'Office 文件超过 50 MB')
          const buffer = Buffer.alloc(info.size + 1)
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
          if (bytesRead !== info.size) throw httpError(409, 'Office 文件正在变化，请重试')
          bytes = buffer.subarray(0, bytesRead)
        } finally {
          await handle.close()
        }
        return sendJson(res, 200, await options.univerOfficeCopy({ sessionId: request.sessionId, name, bytes }))
      }
      if (options.univerOpen !== undefined) {
        return sendJson(res, 200, await options.univerOpen({ documentId: id, name, source }))
      }
      if (options.univerOpenPath !== undefined) {
        return sendJson(res, 200, await options.univerOpenPath({ name, source }))
      }
      throw httpError(400, '需要当前 DSH 会话')
    } catch (error) {
      throw httpError(422, error instanceof Error ? error.message : 'Univer 编辑启动失败')
    }
  }
  if (segments[0] === 'docs' && segments[2] === 'file' && segments.length === 3 && method === 'GET') {
    requirePermission(actor.permissions, 'read')
    const id = segments[1] as string
    provider.v14?.touchAccess(id)
    const source = provider.linkedSourcePath === undefined ? undefined : await provider.linkedSourcePath(id)
    const sendWithRange = (fileName: string, data: Buffer): void => {
      const contentType = mediaTypeForV14File(fileName)
      const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined
      if (rangeHeader && rangeHeader.startsWith('bytes=')) {
        const [startStr, endStr] = rangeHeader.slice(6).split('-')
        const total = data.byteLength
        const start = Math.max(0, Math.min(total - 1, Number(startStr || 0) || 0))
        const end = endStr ? Math.max(start, Math.min(total - 1, Number(endStr) || total - 1)) : total - 1
        const chunk = data.subarray(start, end + 1)
        res.writeHead(206, {
          'content-type': contentType,
          'accept-ranges': 'bytes',
          'content-range': `bytes ${start}-${end}/${total}`,
          'content-length': String(chunk.byteLength),
          'cache-control': 'no-store',
        })
        res.end(chunk)
        return
      }
      sendOpaqueFile(res, fileName, contentType, data, url.searchParams.get('download') === '1')
    }
    if (source !== undefined) {
      const name = source.split(/[\\/]/u).pop() ?? id
      const direct = await readFile(source).catch(() => undefined)
      if (direct !== undefined) return sendWithRange(name, direct)
    }
    const document = await provider.getDocument(id).catch(() => undefined)
    const archived = await archivedArtifactBytes(options.artifactsRoot, id, {
      ...(source === undefined ? {} : { path: source }),
      ...(document?.title === undefined ? {} : { title: document.title }),
    })
    if (archived === undefined) {
      // 纯知识文档（典型是网页抓取/剪藏：只有 Markdown 正文，没有原件或归档二进制）
      // 没有可预览的原件时直接回退为正文，避免在原件预览里报 HTTP 404。
      if (document !== undefined && document.content.trim().length > 0) {
        return sendOpaqueFile(res, `${document.title || id}.md`, 'text/markdown; charset=utf-8', Buffer.from(document.content, 'utf8'), url.searchParams.get('download') === '1')
      }
      throw httpError(404, '源文件已不存在，归档副本也无法读取')
    }
    return sendWithRange(archived.name, archived.bytes)
  }
  if (segments[0] === 'docs' && segments[2] === 'office-preview' && segments.length === 3 && method === 'GET') {
    requirePermission(actor.permissions, 'read')
    if (options.officePreviewDir === undefined) throw httpError(501, 'Office preview is not configured')
    const id = segments[1] as string
    const resolvedSource = await resolveDocumentOfficeSource(provider, options.artifactsRoot, id)
    if (resolvedSource === undefined) throw httpError(404, '源文件已不存在，归档副本也无法读取')
    let target = resolvedSource.path
    if (resolvedSource.kind === 'artifact') {
      const extension = extname(resolvedSource.name) || '.bin'
      target = join(tmpdir(), `dsh-knowledge-archive-${id}${extension}`)
      await writeFile(target, await readFile(resolvedSource.path))
    }
    const pdf = await renderOfficePdf(target, { cacheDir: options.officePreviewDir })
    return sendOpaqueFile(res, `${id}.pdf`, 'application/pdf', await readFile(pdf), false)
  }
  if (segments[0] === 'git' && options.gitSync !== undefined) {
    if (method === 'GET' && segments[1] === 'status' && segments.length === 2) {
      requirePermission(actor.permissions, 'read')
      return sendJson(res, 200, await options.gitSync.status())
    }
    if (method === 'POST' && segments[1] === 'push' && segments.length === 2) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      return sendJson(res, 200, await options.gitSync.push(typeof body.message === 'string' ? body.message : undefined))
    }
    if (method === 'POST' && segments[1] === 'pull' && segments.length === 2) {
      requirePermission(actor.permissions, 'write')
      return sendJson(res, 200, await options.gitSync.pull())
    }
  }
  if (segments[0] === 'doc-link' && segments[1] === 'scan' && options.docLinkScan !== undefined) {
    if (method !== 'POST') throw httpError(405, 'method not allowed')
    requirePermission(actor.permissions, 'write')
    const body = await readObject(req)
    if (typeof body.knowledgeBaseId !== 'string' || body.knowledgeBaseId.trim().length === 0) throw httpError(400, 'knowledgeBaseId is required')
    return sendJson(res, 200, await options.docLinkScan(body.knowledgeBaseId.trim()))
  }
  if (segments[0] === 'doc-link' && segments.length === 1 && options.docLink !== undefined) {
    if (method !== 'POST') throw httpError(405, 'method not allowed')
    requirePermission(actor.permissions, 'write')
    const body = await readObject(req)
    if (typeof body.path !== 'string' || body.path.trim().length === 0) throw httpError(400, 'path is required')
    return sendJson(res, 200, await options.docLink({
      path: body.path.trim(),
      ...(typeof body.knowledgeBaseId === 'string' && body.knowledgeBaseId.trim() ? { knowledgeBaseId: body.knowledgeBaseId.trim() } : {}),
      ...(typeof body.title === 'string' && body.title.trim() ? { title: body.title.trim() } : {}),
      ...(typeof body.fuelRole === 'string' ? { fuelRole: body.fuelRole } : {}),
    }))
  }
  if (segments[0] === 'documents' && segments[1] === 'upload' && segments.length === 2 && method === 'POST') {
    requirePermission(actor.permissions, 'write')
    if (options.uploadDocument === undefined) throw httpError(501, 'document upload is not configured')
    const name = (url.searchParams.get('name') ?? '').trim().slice(0, 240)
    if (name.length === 0) throw httpError(400, 'name is required')
    if (!isRepositoryFile(name) && !isV14SupportedFileName(name)) {
      throw httpError(415, '暂不支持该格式')
    }
    const bytes = await readBinary(req, MAX_AV_BYTES)
    if (bytes.byteLength === 0) throw httpError(400, 'empty file')
    const baseName = url.searchParams.get('baseName')?.trim() || undefined
    const group = url.searchParams.get('group')?.trim() || undefined
    const folderId = url.searchParams.get('folderId')?.trim() || undefined
    const conflictPolicy = url.searchParams.get('conflictPolicy')?.trim() || undefined
    return sendJson(res, 201, await options.uploadDocument({
      name,
      bytes,
      ...(baseName ? { baseName } : {}),
      ...(group ? { group } : {}),
      ...(folderId ? { folderId } : {}),
      ...(conflictPolicy ? { conflictPolicy } : {}),
    }))
  }
  if (segments[0] === 'documents' && segments[1] === 'upload' && segments.length === 3 && segments[2] !== undefined && method === 'GET') {
    requirePermission(actor.permissions, 'read')
    if (options.uploadJobStatus === undefined) throw httpError(501, 'upload status is not configured')
    const job = options.uploadJobStatus(segments[2])
    if (job === undefined) throw httpError(404, 'upload job was not found')
    return sendJson(res, 200, job)
  }
  if (segments[0] === 'docs') {
    requirePermission(actor.permissions, method === 'GET' ? 'read' : 'write')
    const service = options.service?.current()
    const fallbackRoute = service?.writebackProvider !== undefined && service.writebackModel !== undefined
      ? { provider: service.writebackProvider, model: service.writebackModel }
      : undefined
    const docsDeps = {
      provider,
      llm: options.wikiLlm!,
      ...fallbackRoute === undefined ? {} : { fallbackRoute },
      ...options.connectors === undefined ? {} : { connectors: options.connectors },
    }
    if (method === 'POST' && segments[2] === 'ai-edit-stream') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      const emit = (event: unknown): void => {
        if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`)
      }
      try {
        const result = await handleDocsHttp(
          { ...docsDeps, onDelta: text => emit({ type: 'delta', text }) },
          method,
          segments,
          () => readObject(req),
        )
        if (result.status !== 200) {
          const message = typeof (result.body as { error?: string }).error === 'string' ? (result.body as { error: string }).error : 'AI 改写失败'
          emit({ type: 'error', error: message })
        } else {
          emit({ type: 'done', proposal: result.body })
        }
      } catch (error) {
        emit({ type: 'error', error: error instanceof Error ? error.message : String(error) })
      } finally {
        res.end()
      }
      return
    }
    const result = await handleDocsHttp(docsDeps, method, segments, () => readObject(req))
    if (result.status !== 200) {
      if (result.status === 422 && typeof result.body === 'object' && result.body !== null) {
        return sendJson(res, 422, result.body)
      }
      throw httpError(result.status, typeof (result.body as { error?: string }).error === 'string' ? (result.body as { error: string }).error : 'document request failed')
    }
    if (method !== 'GET') {
      options.eventBus?.publish('doc.updated', { action: segments[2] ?? 'edit', entryId: segments[1] })
    }
    return sendJson(res, 200, result.body)
  }
  if (segments[0] === 'wiki') {
    const isRead = method === 'GET'
    requirePermission(actor.permissions, isRead ? 'read' : 'write')
    const result = await handleWikiHttp(
      {
        provider,
        llm: options.wikiLlm!,
        ...(options.wikiBuildQueue === undefined ? {} : { buildQueue: options.wikiBuildQueue }),
        ...(options.resolveWikiDefaultRoute === undefined ? {} : { resolveDefaultRoute: options.resolveWikiDefaultRoute }),
        ...(options.rulesSettings === undefined ? {} : { getFeatureRoutes: () => (options.rulesSettings?.read().featureRoutes ?? {}) }),
        ...(options.getSessionRoute === undefined ? {} : { getSessionRoute: options.getSessionRoute }),
      },
      method,
      segments,
      url.searchParams,
      () => readObject(req),
    )
    if (result.status !== 200) throw httpError(result.status, typeof (result.body as { error?: string }).error === 'string' ? (result.body as { error: string }).error : 'wiki request failed')
    if (method !== 'GET') {
      options.eventBus?.publish('wiki.updated', { action: segments[1] ?? 'update' })
    }
    return sendJson(res, 200, result.body)
  }
  if (segments[0] === 'retrieval-index') {
    requirePermission(actor.permissions, 'read')
    let baseIds: string[] | undefined = url.searchParams.has('knowledgeBaseId') ? [...new Set(url.searchParams.getAll('knowledgeBaseId'))] : undefined
    if (baseIds && baseIds.length > 100) throw httpError(400, 'too many knowledge bases')
    const sessionId = url.searchParams.get('sessionId') || undefined
    const projectId = url.searchParams.get('projectId') || undefined
    let policies: RetrievalIndexScope['mounts']
    if (sessionId) {
      const mounts = await provider.resolveMounts(sessionId, projectId)
      const allowed = mounts.filter(m => m.enabled && m.recallEnabled && m.base.status === 'active')
      policies = allowed
      baseIds = allowed.map(m => m.knowledgeBaseId).filter(id => !baseIds || baseIds.includes(id))
    }
    const scope = { ...(baseIds ? { baseIds } : {}), ...(projectId ? { projectId } : {}), ...(policies ? { mounts: policies } : {}), scoped: Boolean(sessionId || projectId) }
    if (method === 'GET' && segments.length === 1) {
      return sendJson(res, 200, { ...provider.retrievalIndex.status(scope, {
        details: url.searchParams.get('details') === '1', state: url.searchParams.get('state') === 'pending' ? 'pending' : 'failed',
        offset: integerParam(url, 'offset', 0, 0, 1_000_000),
      }), canRetry: actor.permissions.includes('admin') })
    }
    if (method === 'POST' && segments.length === 2 && segments[1] === 'retry') {
      requirePermission(actor.permissions, 'admin')
      const body = await readObject(req)
      const documentId = body.documentId === undefined ? undefined : requiredString(body.documentId, 'documentId')
      return sendJson(res, 200, { queued: provider.retrievalIndex.retryFailed(scope, documentId) })
    }
    throw httpError(404, 'retrieval index route was not found')
  }

  if (segments[0] === 'recall') {
    requirePermission(actor.permissions, 'read')
    const id = segments[1]
    if (method === 'GET' && segments.length === 1) return sendJson(res, 200, { ...provider.recallRanking.list({ days: Number(url.searchParams.get('days') ?? 30), limit: Number(url.searchParams.get('limit') ?? 30), base: url.searchParams.get('base') || '', query: url.searchParams.get('q') || '', sort: url.searchParams.get('sort') || 'score', cursor: url.searchParams.get('cursor') || '' }), canManage: actor.permissions.includes('admin') })
    if (method === 'POST' && id === 'usage' && segments.length === 2) {
      await provider.recordRecallUsage(await readObject(req) as unknown as RecallUsage, undefined, actor.id)
      return sendJson(res, 200, { recorded: true })
    }
    if (id && method === 'GET' && segments.length === 2) return sendJson(res, 200, provider.recallRanking.detail(id, url.searchParams.get('kind') || 'incidents', Number(url.searchParams.get('before') ?? Number.MAX_SAFE_INTEGER)))
    if (id && method === 'POST' && segments[2] === 'feedback' && segments.length === 3) {
      requirePermission(actor.permissions, 'write')
      const value = await readObject(req) as unknown as FrictionInput
      return sendJson(res, 200, await provider.recordRecallIncident(id, value))
    }
    requirePermission(actor.permissions, 'admin')
    if (id === 'preferences' && method === 'POST' && segments.length === 2) {
      const data = await readObject(req)
      return sendJson(res, 200, provider.recallRanking.patchMany(data.items as { id: string; revision: number }[], data.priority as number))
    }
    if (id && method === 'PATCH' && segments.length === 2) return sendJson(res, 200, provider.recallRanking.patch(id, await readObject(req) as unknown as RecallPreferencePatch))
    if (id && method === 'POST' && segments[2] === 'incidents' && segments.length === 3) return sendJson(res, 200, provider.recallRanking.incident(id, await readObject(req) as unknown as FrictionInput))
    if (id && method === 'POST' && segments[2] === 'incidents' && segments[3] && segments[4] === 'retract' && segments.length === 5) {
      const data = await readObject(req)
      provider.recallRanking.retract(id, segments[3], data.reason as string)
      return sendJson(res, 200, { retracted: true })
    }
    throw httpError(404, '召回排行接口不存在')
  }

  if (segments[0] === 'worklog') {
    if (!['GET', 'POST'].includes(method) || segments.length !== 2) throw httpError(404, '日报接口不存在')
    const operation = segments[1]!
    const calendarSettings = ['calendar-settings', 'calendar-report-settings', 'calendar-report-recheck', 'calendar-workdays-settings'].includes(operation) || operation.startsWith('calendar-icloud-')
    requirePermission(actor.permissions, calendarSettings ? 'admin' : method === 'GET' ? 'read' : operation === 'settings' || operation === 'archive' ? 'admin' : 'write')
    if (!options.worklog) throw httpError(503, '中央日报服务尚未就绪')
    const result = await options.worklog(method, `/${segments[1]}`, method === 'POST' ? await readObject(req) : {}, url.searchParams)
    return sendJson(res, 200, segments[1] === 'state' && method === 'GET' ? { ...(result as Record<string, unknown>), canManage: actor.permissions.includes('admin') } : result)
  }

  if (segments[0] === 'notes') {
    if (method === 'GET' && segments.length === 1) {
      requirePermission(actor.permissions, 'read')
      const query = url.searchParams.get('q')
      const parentId = url.searchParams.get('parentId')
      const kind = url.searchParams.get('kind')
      if (kind !== null && kind !== 'document' && kind !== 'folder' && kind !== 'file') throw httpError(400, 'invalid note kind')
      const request: NoteListRequest = {
        ...query === null ? {} : { query },
        ...query === null ? { parentId } : {},
        limit: integerParam(url, 'limit', 200, 1, 500),
        ...kind === null ? {} : { kind },
        ...url.searchParams.get('recursive') === '1' ? { recursive: true } : {},
        ...url.searchParams.get('editableOnly') === '1' ? { editableOnly: true } : {},
      }
      return sendJson(res, 200, url.searchParams.get('paged') === '1'
        ? provider.notes.listPage(request, url.searchParams.get('cursor') || undefined)
        : provider.notes.list(request))
    }
    if (method === 'POST' && segments[1] === 'folders' && segments.length === 2) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      return sendJson(res, 201, await provider.notes.createFolder(requiredString(body.name, 'name'), nullableString(body.parentId, 'parentId')))
    }
    if (method === 'POST' && segments[1] === 'documents' && segments.length === 2) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      return sendJson(res, 201, await provider.notes.createDocument(
        requiredString(body.name, 'name'),
        nullableString(body.parentId, 'parentId'),
        typeof body.content === 'string' ? body.content : '',
      ))
    }
    if (method === 'POST' && segments[1] === 'files' && segments.length === 2) {
      requirePermission(actor.permissions, 'write')
      const name = url.searchParams.get('name') ?? ''
      const parentId = url.searchParams.get('parentId')
      const mediaType = firstHeader(req.headers['content-type']) ?? 'application/octet-stream'
      const content = await readBinary(req, MAX_NOTE_BODY_BYTES)
      return sendJson(res, 201, await provider.notes.upload({ name, parentId, mediaType, content }))
    }
    if (method === 'GET' && segments[1] === 'shares' && segments.length === 2) {
      requirePermission(actor.permissions, 'admin')
      return sendJson(res, 200, provider.notes.listShares())
    }
    if (method === 'POST' && segments[1] === 'import-share' && segments[2] === 'inspect' && segments.length === 3) {
      requirePermission(actor.permissions, 'read')
      const body = await readObject(req)
      const policy = { ...options.shareRequestPolicy?.() }
      if (body.confirmPrivateShare === true) {
        requirePermission(actor.permissions, 'admin')
        policy.confirmedPrivateShareUrl = requiredString(body.url, 'url')
      }
      return sendJson(res, 200, await inspectNoteShareUrl(requiredString(body.url, 'url'), provider.notes, policy))
    }
    if (method === 'POST' && segments[1] === 'import-share' && segments.length === 2) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      const policy = { ...options.shareRequestPolicy?.() }
      if (body.confirmPrivateShare === true) {
        requirePermission(actor.permissions, 'admin')
        policy.confirmedPrivateShareUrl = requiredString(body.url, 'url')
      }
      return sendJson(res, 201, await importNoteShare(
        provider.notes,
        requiredString(body.url, 'url'),
        nullableString(body.parentId, 'parentId'),
        policy,
      ))
    }
    if (method === 'GET' && segments[1] === 'revision' && segments.length === 2) {
      requirePermission(actor.permissions, 'read')
      return sendJson(res, 200, {version: provider.notes.syncManifest().revision, updatedAt: ''})
    }
    const id = segments[1]
    if (id !== undefined && method === 'GET' && segments.length === 2) {
      requirePermission(actor.permissions, 'read')
      const node = provider.notes.get(id)
      if (node === undefined) throw httpError(404, `note node "${id}" was not found`)
      return sendJson(res, 200, node)
    }
    if (id !== undefined && method === 'GET' && segments[2] === 'content' && segments.length === 3) {
      requirePermission(actor.permissions, 'read')
      const note = await provider.notes.read(id)
      return sendOpaqueFile(res, note.node.name, note.node.mediaType ?? 'application/octet-stream', note.content, url.searchParams.get('download') === '1')
    }
    if (id !== undefined && method === 'PUT' && segments[2] === 'content' && segments.length === 3) {
      requirePermission(actor.permissions, 'write')
      const expectedVersion = url.searchParams.has('expectedVersion') ? integerParam(url, 'expectedVersion', 1, 1, Number.MAX_SAFE_INTEGER) : undefined
      return sendJson(res, 200, await provider.notes.updateContent(id, await readBinary(req, MAX_NOTE_BODY_BYTES), expectedVersion, ['AI 修改', '应用修改'].includes(url.searchParams.get('origin') ?? '') ? url.searchParams.get('origin')! : req.headers['x-dsh-knowledge-client'] === 'management-web' ? '网页修改' : 'API 修改'))
    }
    if (id !== undefined && method === 'GET' && segments[2] === 'versions' && segments.length === 3) {
      requirePermission(actor.permissions, 'read')
      return sendJson(res, 200, provider.notes.listVersions(id, integerParam(url, 'limit', 100, 1, 200)))
    }
    if (id !== undefined && method === 'GET' && segments[2] === 'versions' && segments[3] !== undefined && segments[4] === 'content' && segments.length === 5) {
      requirePermission(actor.permissions, 'read')
      const historical = await provider.notes.readVersion(id, pathInteger(segments[3], 'version'))
      return sendOpaqueFile(res, historical.version.name, historical.version.mediaType ?? 'application/octet-stream', historical.content, false)
    }
    if (id !== undefined && method === 'POST' && segments[2] === 'versions' && segments[3] !== undefined && segments[4] === 'restore' && segments.length === 5) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      return sendJson(res, 200, await provider.notes.restoreVersion(
        id,
        pathInteger(segments[3], 'version'),
        Object.hasOwn(body, 'expectedVersion') ? boundedInteger(body.expectedVersion, 'expectedVersion', 1, 1, Number.MAX_SAFE_INTEGER) : undefined,
      ))
    }
    if (id !== undefined && method === 'GET' && segments[2] === 'references' && segments.length === 3) {
      requirePermission(actor.permissions, 'read')
      return sendJson(res, 200, await noteReferencesForSubtree(provider, id))
    }
    if (id !== undefined && method === 'POST' && segments[2] === 'share' && segments.length === 3) {
      requirePermission(actor.permissions, 'admin')
      return sendJson(res, 201, provider.notes.createShare(id))
    }
    if (id !== undefined && method === 'DELETE' && segments[2] === 'share' && segments.length === 3) {
      requirePermission(actor.permissions, 'admin')
      if (!provider.notes.deleteShare(id)) throw httpError(404, `note share for "${id}" was not found`)
      return sendJson(res, 204, undefined)
    }
    if (id !== undefined && method === 'PATCH' && segments.length === 2) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      let node = provider.notes.get(id)
      if (node === undefined) throw httpError(404, `note node "${id}" was not found`)
      if (body.expectedName !== undefined && requiredString(body.expectedName, 'expectedName') !== node.name) throw httpError(409, '笔记标题已被修改，请重新查看最新标题后再修改')
      if (Object.hasOwn(body, 'name')) node = provider.notes.rename(id, requiredString(body.name, 'name'))
      if (Object.hasOwn(body, 'parentId')) node = provider.notes.move(id, nullableString(body.parentId, 'parentId'))
      return sendJson(res, 200, node)
    }
    if (id !== undefined && method === 'POST' && segments[2] === 'copy' && segments.length === 3) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      return sendJson(res, 201, await provider.notes.copy(
        id,
        Object.hasOwn(body, 'parentId') ? nullableString(body.parentId, 'parentId') : undefined,
        Object.hasOwn(body, 'name') ? requiredString(body.name, 'name') : undefined,
      ))
    }
    if (id !== undefined && method === 'DELETE' && segments.length === 2) {
      requirePermission(actor.permissions, 'admin')
      const noteIds = provider.notes.subtree(id).filter(node => node.kind !== 'folder').map(node => node.id)
      const references = await noteReferencesForSubtree(provider, id)
      if (references.length > 0 && url.searchParams.get('force') !== 'true') {
        throw httpError(409, `note content is referenced by ${references.length} knowledge document(s)`)
      }
      await provider.notes.delete(id)
      provider.deleteNoteReferences(noteIds)
      return sendJson(res, 204, undefined)
    }
  }

  if (segments[0] === 'settings' && segments.length === 1) {
    requirePermission(actor.permissions, 'read')
    if (method === 'GET') return sendJson(res, 200, await provider.getSettings())
    if (method === 'PUT') {
      requirePermission(actor.permissions, 'admin')
      const body = await readObject(req)
      if (!isRecord(body.patch)) throw httpError(400, 'knowledge settings patch is invalid')
      const writebackPolicy = body.patch.writebackPolicy
      if (writebackPolicy !== undefined && writebackPolicy !== 'conservative' && writebackPolicy !== 'proactive') throw httpError(400, 'writebackPolicy must be conservative or proactive')
      return sendJson(res, 200, await provider.updateSettings({
        ...writebackPolicy === undefined ? {} : { writebackPolicy },
      }))
    }
  }

  if (segments[0] === 'config' && segments.length === 1 && options.config !== undefined) {
    requirePermission(actor.permissions, 'admin')
    if (method === 'GET') return sendJson(res, 200, options.config.current())
    if (method === 'PUT') {
      const body = await readObject(req)
      return sendJson(res, 200, await options.config.update(body))
    }
    throw httpError(405, 'method not allowed')
  }
  if (segments[0] === 'service' && segments.length === 1 && options.service !== undefined) {
    requirePermission(actor.permissions, 'admin')
    if (method === 'GET') return sendJson(res, 200, options.service.current())
    if (method === 'PUT') {
      const body = await readObject(req)
      if (body.publicApiEnabled !== undefined && typeof body.publicApiEnabled !== 'boolean') throw httpError(400, 'publicApiEnabled must be a boolean')
      const writebackProvider = body.writebackProvider
      const writebackModel = body.writebackModel
      if (writebackProvider !== undefined && writebackProvider !== null && typeof writebackProvider !== 'string') throw httpError(400, 'writebackProvider must be a string or null')
      if (writebackModel !== undefined && writebackModel !== null && typeof writebackModel !== 'string') throw httpError(400, 'writebackModel must be a string or null')
      return sendJson(res, 200, await options.service.update({
        ...body.publicApiEnabled === undefined ? {} : { publicApiEnabled: body.publicApiEnabled },
        ...writebackProvider === undefined ? {} : { writebackProvider },
        ...writebackModel === undefined ? {} : { writebackModel },
        ...normalizeWritebackFrequency(body),
      }))
    }
  }

  if ((method === 'GET' || method === 'POST') && segments[0] === 'search' && segments.length === 1) {
    requirePermission(actor.permissions, 'read')
    if (method === 'POST') {
      const body = await readObject(req)
      if (typeof body.text !== 'string') throw httpError(400, 'search text must be a string')
      if (body.projectId !== undefined && typeof body.projectId !== 'string') throw httpError(400, 'projectId must be a string')
      const types = stringArray(body.types, 'types', 100)
      if (!types.every(isKnowledgeType)) throw httpError(400, 'search types are invalid')
      const pinnedDocIds = new Set(stringArray(body.pinnedDocIds, 'pinnedDocIds', 20))
      const excludeDocIds = new Set(stringArray(body.excludeDocIds, 'excludeDocIds', 100))
      const rawHits = await provider.search({
        text: body.text,
        ...body.includePassage === true ? { includePassage: true } : {},
        ...body.projectId === undefined ? {} : { projectId: body.projectId },
        knowledgeBaseIds: stringArray(body.knowledgeBaseIds, 'knowledgeBaseIds', 100),
        includeTags: stringArray(body.includeTags, 'includeTags', 100),
        excludeTags: stringArray(body.excludeTags, 'excludeTags', 100),
        types,
        limit: boundedInteger(body.limit, 'limit', 10, 1, 100),
        ...(typeof body.offset === 'number' && Number.isInteger(body.offset) && body.offset > 0 ? { offset: Math.min(2000, body.offset) } : {}),
      })
      const filteredHits = rawHits.filter(hit => {
        if (excludeDocIds.has(hit.entry.id)) return false
        if (pinnedDocIds.size > 0 && !pinnedDocIds.has(hit.entry.id)) return false
        return true
      })
      return sendJson(res, 200, filteredHits)
    }
    const types = url.searchParams.getAll('type').filter(isKnowledgeType)
    const projectId = url.searchParams.get('projectId') ?? undefined
    const knowledgeBaseIds = url.searchParams.getAll('knowledgeBaseId').filter(Boolean)
    const includeTags = url.searchParams.getAll('includeTag').filter(Boolean)
    const excludeTags = url.searchParams.getAll('excludeTag').filter(Boolean)
    const result = await provider.search({
      text: url.searchParams.get('q') ?? '',
      ...url.searchParams.get('includePassage') === '1' ? { includePassage: true } : {},
      ...projectId === undefined ? {} : { projectId },
      ...knowledgeBaseIds.length === 0 ? {} : { knowledgeBaseIds },
      ...includeTags.length === 0 ? {} : { includeTags },
      ...excludeTags.length === 0 ? {} : { excludeTags },
      ...types.length === 0 ? {} : { types },
      limit: integerParam(url, 'limit', 10, 1, 100),
      ...(integerParam(url, 'offset', 0, 0, 2000) > 0 ? { offset: integerParam(url, 'offset', 0, 0, 2000) } : {}),
    })
    return sendJson(res, 200, result)
  }

  if (method === 'GET' && segments[0] === 'stats' && segments.length === 1) {
    requirePermission(actor.permissions, 'read')
    return sendJson(res, 200, await provider.stats())
  }

  if (method === 'GET' && segments[0] === 'document-index' && segments.length === 1) {
    requirePermission(actor.permissions, 'read')
    const query = url.searchParams.get('q') ?? undefined
    const cursor = url.searchParams.get('cursor') ?? undefined
    const requestedBaseIds = url.searchParams.getAll('knowledgeBaseId').map(id => id.trim()).filter(Boolean)
    const sessionId = url.searchParams.get('sessionId')?.trim()
    const knowledgeBaseIds = sessionId
      ? (await provider.resolveMounts(sessionId, url.searchParams.get('projectId') ?? undefined)).map(mount => mount.knowledgeBaseId)
      : requestedBaseIds.length > 0 ? requestedBaseIds : undefined
    const page = await provider.listDocumentIndex({
      ...knowledgeBaseIds === undefined ? {} : { knowledgeBaseIds },
      activeKnowledgeBasesOnly: url.searchParams.get('active') === '1',
      ...query === undefined ? {} : { query },
      ...cursor === undefined ? {} : { cursor },
      limit: integerParam(url, 'limit', 60, 1, 100),
    })
    return sendJson(res, 200, {
      ...page,
      items: await enrichDocumentsWithArchiveSource(options.artifactsRoot, page.items),
    })
  }

  if (segments[0] === 'knowledge-shares' && options.knowledgeShares !== undefined) {
    requirePermission(actor.permissions, 'admin')
    if (method === 'GET' && segments.length === 1) {
      const shares = await options.knowledgeShares.list()
      return sendJson(res, 200, { shares, pathPrefix: `${prefix}/shared-knowledge/` })
    }
    if (method === 'POST' && segments.length === 1) {
      const body = await readObject(req)
      if (body.kind === 'worklog') {
        const share = await options.knowledgeShares.create('worklog', '工作日报', 'worklog')
        return sendJson(res, 201, { ...share, path: `${prefix}/shared-worklog/${encodeURIComponent(share.token)}` })
      }
      if (body.kind === 'base') {
        const knowledgeBaseId = requiredString(body.knowledgeBaseId, 'knowledgeBaseId')
        const base = await provider.getKnowledgeBase(knowledgeBaseId)
        if (base === undefined || base.status !== 'active') throw httpError(404, '知识库不存在或已归档')
        const share = await options.knowledgeShares.create(knowledgeBaseId, base.name, 'base')
        return sendJson(res, 201, { ...share, path: `${prefix}/shared-base/${encodeURIComponent(share.token)}` })
      }
      if (body.kind !== undefined && body.kind !== 'document') throw httpError(400, 'unsupported share kind')
      const documentId = requiredString(body.documentId, 'documentId')
      const entry = await provider.get(documentId)
      if (entry === undefined || entry.status !== 'active') throw httpError(404, '知识文档不存在或已归档')
      const share = await options.knowledgeShares.create(documentId, entry.title)
      return sendJson(res, 201, { ...share, path: `${prefix}/shared-knowledge/${encodeURIComponent(share.token)}` })
    }
    if (method === 'DELETE' && segments.length === 2) {
      const removed = await options.knowledgeShares.revoke(segments[1] ?? '')
      if (!removed) throw httpError(404, '分享不存在')
      res.statusCode = 204
      res.end()
      return
    }
    throw httpError(404, 'knowledge share action was not found')
  }

  if (segments[0] === 'tencent-docs' && segments.length === 2 && options.tencentDocs !== undefined) {
    if (segments[1] === 'status' && method === 'GET') {
      requirePermission(actor.permissions, 'read')
      return sendJson(res, 200, await options.tencentDocs.status())
    }
    if (segments[1] === 'token' && method === 'POST') {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      const token = typeof body.token === 'string' ? body.token.trim() : ''
      if (token.length === 0) throw httpError(400, 'token is required')
      return sendJson(res, 200, await options.tencentDocs.saveToken(token))
    }
    if (segments[1] === 'token' && method === 'DELETE') {
      requirePermission(actor.permissions, 'write')
      return sendJson(res, 200, await options.tencentDocs.clearToken())
    }
    if (segments[1] === 'import' && method === 'POST') {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      const urlValue = typeof body.url === 'string' ? body.url.trim() : ''
      if (urlValue.length === 0) throw httpError(400, 'url is required')
      return sendJson(res, 200, await options.tencentDocs.importDocument({
        url: urlValue,
        ...typeof body.knowledgeBaseId === 'string' && body.knowledgeBaseId.trim() ? { knowledgeBaseId: body.knowledgeBaseId.trim() } : {},
        ...typeof body.title === 'string' && body.title.trim() ? { title: body.title.trim() } : {},
        ...typeof body.group === 'string' && body.group.trim() ? { group: body.group.trim() } : {},
      }))
    }
    if (segments[1] === 'publish' && method === 'POST') {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      const documentId = typeof body.documentId === 'string' ? body.documentId.trim() : ''
      if (documentId.length === 0) throw httpError(400, 'documentId is required')
      return sendJson(res, 200, await options.tencentDocs.publish(documentId))
    }
    throw httpError(404, 'tencent docs action was not found')
  }

  if (segments[0] === 'knowledge-bases') {
    if (method === 'POST' && segments[1] === 'group' && segments.length === 2) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      if (!Array.isArray(body.ids) || !body.ids.length || body.ids.length > 1000 || body.ids.some(id => typeof id !== 'string' || !id)) throw httpError(400, 'select 1-1000 knowledge bases')
      if (typeof body.group !== 'string' || body.group.trim().length > 64 || /[\u0000-\u001f\u007f]/u.test(body.group)) throw httpError(400, 'invalid knowledge base group')
      return sendJson(res, 200, await provider.assignKnowledgeBaseGroup(body.ids as string[], body.group))
    }
    if (method === 'GET' && segments.length === 1) {
      requirePermission(actor.permissions, 'read')
      return sendJson(res, 200, await provider.listKnowledgeBases())
    }
    if (method === 'POST' && segments.length === 1) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      return sendJson(res, 201, await provider.createKnowledgeBase(parseKnowledgeBaseDraft(body.draft)))
    }
    const id = segments[1]
    if (id !== undefined && method === 'GET' && segments.length === 2) {
      requirePermission(actor.permissions, 'read')
      const base = await provider.getKnowledgeBase(id)
      if (base === undefined) throw httpError(404, `knowledge base "${id}" was not found`)
      return sendJson(res, 200, base)
    }
    if (id !== undefined && method === 'PUT' && segments.length === 2) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      return sendJson(res, 200, await provider.updateKnowledgeBase(id, parseKnowledgeBaseDraft(body.draft)))
    }
    if (id !== undefined && method === 'PATCH' && segments.length === 2) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      return sendJson(res, 200, await provider.patchKnowledgeBase(id, parseKnowledgeBasePatch(body.patch)))
    }
    if (id !== undefined && method === 'POST' && segments[2] === 'archive' && segments.length === 3) {
      requirePermission(actor.permissions, 'admin')
      return sendJson(res, 200, await provider.archiveKnowledgeBase(id))
    }
    if (id !== undefined && method === 'POST' && segments[2] === 'restore' && segments.length === 3) {
      requirePermission(actor.permissions, 'admin')
      return sendJson(res, 200, await provider.restoreKnowledgeBase(id))
    }
    if (id !== undefined && method === 'DELETE' && segments.length === 2) {
      requirePermission(actor.permissions, 'admin')
      await provider.deleteKnowledgeBase(id)
      return sendJson(res, 204, undefined)
    }
  }

  if (segments[0] === 'mounts') {
    if (method === 'GET' && segments[1] === 'resolve' && segments.length === 2) {
      requirePermission(actor.permissions, 'read')
      const sessionId = url.searchParams.get('sessionId')?.trim()
      if (!sessionId) throw httpError(400, 'sessionId is required')
      return sendJson(res, 200, await provider.resolveMounts(sessionId, url.searchParams.get('projectId') ?? undefined))
    }
    if (method === 'GET' && segments.length === 1) {
      requirePermission(actor.permissions, 'read')
      const targetKind = url.searchParams.get('targetKind')
      if (targetKind !== null && targetKind !== 'project' && targetKind !== 'session') throw httpError(400, 'invalid mount targetKind')
      return sendJson(res, 200, await provider.listMounts(targetKind ?? undefined, url.searchParams.get('targetId') ?? undefined))
    }
    if (method === 'POST' && segments.length === 1) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      return sendJson(res, 200, await provider.upsertMount(parseMountDraft(body.draft)))
    }
    if (method === 'POST' && segments[1] === 'bulk' && segments.length === 2) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      const upserts = Array.isArray(body.upserts) ? body.upserts.map(parseMountDraft) : []
      const deleteIds = Array.isArray(body.deleteIds)
        ? body.deleteIds.map(id => typeof id === 'string' ? id.trim() : '').filter(Boolean)
        : []
      if (upserts.length + deleteIds.length === 0) throw httpError(400, 'mount batch must contain at least one operation')
      if (upserts.length + deleteIds.length > 500) throw httpError(400, 'mount batch must contain at most 500 operations')
      return sendJson(res, 200, await provider.applyMountBatch({ upserts, deleteIds }))
    }
    if (method === 'DELETE' && segments[1] !== undefined && segments.length === 2) {
      requirePermission(actor.permissions, 'write')
      await provider.deleteMount(segments[1])
      return sendJson(res, 204, undefined)
    }
  }

  if (segments[0] === 'note-excerpts' && segments.length === 1 && method === 'POST') {
    requirePermission(actor.permissions, 'read')
    requirePermission(actor.permissions, 'write')
    const body = await readObject(req)
    const documentId = optionalString(body.documentId)
    return sendJson(res, 200, await provider.excerptNote({
      requestId: requiredString(body.requestId, 'requestId'),
      noteId: requiredString(body.noteId, 'noteId'),
      text: requiredString(body.text, 'text'),
      knowledgeBaseId: requiredString(body.knowledgeBaseId, 'knowledgeBaseId'),
      ...(documentId ? { documentId, expectedVersion: boundedInteger(body.expectedVersion, 'expectedVersion', 0, 1, Number.MAX_SAFE_INTEGER) } : {}),
      ...(typeof body.title === 'string' ? { title: body.title } : {}),
      ...(typeof body.group === 'string' ? { group: body.group } : {}),
    }))
  }

  if (segments[0] === 'document-groups') {
    if (method === 'GET' && segments.length === 1) {
      requirePermission(actor.permissions, 'read')
      return sendJson(res, 200, await provider.listDocumentGroups(requiredString(url.searchParams.get('knowledgeBaseId'), 'knowledgeBaseId')))
    }
    if (method === 'POST' && segments.length === 1) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      if (!Array.isArray(body.ids) || body.ids.some(id => typeof id !== 'string') || typeof body.group !== 'string') throw httpError(400, '文档分组参数无效')
      return sendJson(res, 200, await provider.assignDocumentGroup(requiredString(body.knowledgeBaseId, 'knowledgeBaseId'), body.ids as string[], body.group))
    }
    if (method === 'POST' && segments[1] === 'move' && segments.length === 2) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      return sendJson(res, 200, await provider.moveDocumentGroup(
        requiredString(body.knowledgeBaseId, 'knowledgeBaseId'),
        requiredString(body.group, 'group'),
        requiredString(body.targetKnowledgeBaseId, 'targetKnowledgeBaseId'),
        typeof body.targetGroup === 'string' ? body.targetGroup : undefined,
      ))
    }
  }

  if (segments[0] === 'documents') {
    if (method === 'GET' && segments[1] === 'stats' && segments.length === 2) {
      requirePermission(actor.permissions, 'read')
      return sendJson(res, 200, await provider.documentStats())
    }
    if (method === 'GET' && segments[1] === 'overview' && segments.length === 2) {
      requirePermission(actor.permissions, 'read')
      return sendJson(res, 200, await provider.documentOverview())
    }
    if (method === 'POST' && segments[2] === 'rename' && segments.length === 3) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      const renamed = await provider.renameDocument(segments[1] as string, requiredString(body.title, 'title'))
      options.eventBus?.publish('doc.updated', { action: 'rename', entryId: segments[1], title: body.title })
      return sendJson(res, 200, renamed)
    }
    if (method === 'POST' && segments[2] === 'archive' && segments.length === 3) {
      requirePermission(actor.permissions, 'write')
      const archived = await provider.archiveDocument(segments[1] as string)
      options.eventBus?.publish('doc.updated', { action: 'archive', ids: [segments[1]] })
      return sendJson(res, 200, archived)
    }
    if (method === 'POST' && segments[1] === 'batch-delete' && segments.length === 2) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).slice(0, 200) : []
      if (ids.length === 0) throw httpError(400, 'ids is required')
      const cascadeWiki = body.cascadeWiki !== false
      const deleted = await provider.deleteEntriesBatch({ ids, cascadeWiki })
      options.eventBus?.publish('doc.deleted', { ids })
      if (cascadeWiki) {
        options.eventBus?.publish('wiki.updated', { action: 'cascade_delete', ids, deletedWikiPages: deleted.deletedWikiPages })
      }
      return sendJson(res, 200, deleted)
    }
    if (method === 'POST' && segments[1] === 'cleanup' && segments.length === 2 && options.documentCleanup !== undefined) {
      requirePermission(actor.permissions, 'admin')
      const body = await readObject(req)
      const groups = Array.isArray(body.groups) ? body.groups.filter((group): group is string => typeof group === 'string').slice(0, 100) : []
      const olderThanDays = typeof body.olderThanDays === 'number' ? body.olderThanDays : 30
      if (groups.length === 0) throw httpError(400, 'groups is required')
      if (body.apply === true) return sendJson(res, 200, await options.documentCleanup.archive({ groups, olderThanDays }))
      return sendJson(res, 200, await options.documentCleanup.preview({ groups, olderThanDays }))
    }
    if (method === 'GET' && segments.length === 1) {
      requirePermission(actor.permissions, 'read')
      const knowledgeBaseId = url.searchParams.get('knowledgeBaseId') ?? undefined
      // `q` is the documented parameter; `query` is accepted so an older client bundle
      // cannot silently list the whole index when the user searches.
      const query = url.searchParams.get('q') ?? url.searchParams.get('query') ?? undefined
      const group = url.searchParams.get('group') ?? undefined
      if (url.searchParams.get('index') === '1') {
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 1000) || 1000, 1), 2000)
        const items: Awaited<ReturnType<typeof provider.listDocumentIndex>>['items'] = []
        let cursor: string | undefined
        let total = 0
        do {
          const page = await provider.listDocumentIndex({
            ...(knowledgeBaseId === undefined ? {} : { knowledgeBaseIds: [knowledgeBaseId] }),
            ...(query === undefined || query === '' ? {} : { query }),
            ...(group === undefined || group === '' ? {} : { group }),
            limit: 100,
            ...(cursor === undefined ? {} : { cursor }),
          })
          items.push(...page.items)
          total = page.total
          cursor = page.nextCursor
        } while (cursor !== undefined && items.length < limit)
        return sendJson(res, 200, {
          items: await enrichDocumentsWithArchiveSource(options.artifactsRoot, items.slice(0, limit)),
          total,
          truncated: items.length < total,
        })
      }
      const listed = await provider.listDocuments(
        knowledgeBaseId,
        query,
      )
      return sendJson(res, 200, await enrichDocumentsWithArchiveSource(options.artifactsRoot, listed))
    }
    if (method === 'GET' && segments[1] !== undefined && segments.length === 2) {
      requirePermission(actor.permissions, 'read')
      const document = await provider.getDocument(segments[1])
      if (document === undefined) throw httpError(404, `knowledge document "${segments[1]}" was not found`)
      const enriched = await enrichDocumentsWithArchiveSource(options.artifactsRoot, [document])
      return sendJson(res, 200, enriched[0] ?? document)
    }
    if (method === 'POST' && segments[1] !== undefined && segments[2] === 'finalize' && segments.length === 3) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      if (body.state !== 'resolved' && body.state !== 'complete') {
        throw httpError(400, 'document finalization state must be resolved or complete')
      }
      const note = optionalString(body.note)
      return sendJson(res, 200, await provider.finalize(segments[1], body.state, note))
    }
    if (method === 'POST' && segments[1] !== undefined && segments[2] === 'reopen' && segments.length === 3) {
      requirePermission(actor.permissions, 'write')
      return sendJson(res, 200, await provider.reopen(segments[1]))
    }
    if (method === 'POST' && segments[1] !== undefined && segments[2] === 'reveal' && segments.length === 3) {
      requirePermission(actor.permissions, 'read')
      if (options.revealPath === undefined) throw httpError(501, '本机文件定位未启用')
      const id = segments[1]
      const source = provider.linkedSourcePath === undefined ? undefined : await provider.linkedSourcePath(id)
      if (source !== undefined) return sendJson(res, 200, await options.revealPath({ path: source }))
      // No linked original: fall back to the archived copy (uploaded/presented
      // files keep their bytes even after the source file disappears).
      const archived = await archivedArtifactPath(options.artifactsRoot, id)
      if (archived !== undefined) return sendJson(res, 200, await options.revealPath({ path: archived }))
      throw httpError(404, '这篇文档是纯知识文档，没有对应的本地文件。归档文件请到「资料库」或「网页抓取」中定位。')
    }
    if (method === 'POST' && segments[1] !== undefined && segments[2] === 'move' && segments.length === 3) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      return sendJson(res, 200, await provider.moveDocument(
        segments[1],
        requiredString(body.knowledgeBaseId, 'knowledgeBaseId'),
      ))
    }
  }

  if (segments[0] === 'rules-settings' && segments.length === 1) {
    if (options.rulesSettings === undefined) throw httpError(501, '自定义规则未启用')
    if (method === 'GET') {
      requirePermission(actor.permissions, 'read')
      const current = options.rulesSettings.read()
      return sendJson(res, 200, { ...current, preview: options.rulesSettings.preview() })
    }
    if (method === 'PUT') {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      return sendJson(res, 200, options.rulesSettings.write({
        ...typeof body.rules === 'string' ? { rules: body.rules } : {},
        ...typeof body.autoIngest === 'boolean' ? { autoIngest: body.autoIngest } : {},
        ...typeof body.wikiSchema === 'string' ? { wikiSchema: body.wikiSchema } : {},
        ...typeof body.wikiProvider === 'string' ? { wikiProvider: body.wikiProvider } : {},
        ...typeof body.wikiModel === 'string' ? { wikiModel: body.wikiModel } : {},
        ...typeof body.wikiConcurrency === 'number' ? { wikiConcurrency: body.wikiConcurrency } : {},
        ...typeof body.autoBuildWiki === 'boolean' ? { autoBuildWiki: body.autoBuildWiki } : {},
        ...typeof body.allowAgentSave === 'boolean' ? { allowAgentSave: body.allowAgentSave } : {},
        ...typeof body.showAiKnowledgeBase === 'boolean' ? { showAiKnowledgeBase: body.showAiKnowledgeBase } : {},
        ...typeof body.archiveFinalOnly === 'boolean' ? { archiveFinalOnly: body.archiveFinalOnly } : {},
        ...typeof body.onboardingCompleted === 'boolean' ? { onboardingCompleted: body.onboardingCompleted } : {},
        ...typeof body.enableExternalConnectors === 'boolean' ? { enableExternalConnectors: body.enableExternalConnectors } : {},
        ...(body.featureRoutes !== null && typeof body.featureRoutes === 'object' ? { featureRoutes: body.featureRoutes as Record<string, { provider: string; model: string }> } : {}),
        ...(body.forgetting !== null && typeof body.forgetting === 'object' ? { forgetting: body.forgetting as { enabled?: boolean; halfLifeDays?: number; forgetThreshold?: number } } : {}),
      }))
    }
  }
  if (segments[0] === 'tasks') {
    requirePermission(actor.permissions, 'read')
    if (options.tasks === undefined) throw httpError(501, '后台任务未启用')
    if (method === 'GET' && segments.length === 1) return sendJson(res, 200, { tasks: options.tasks() })
    if (method === 'GET' && segments.length === 2 && segments[1] !== undefined) {
      const task = options.task?.(segments[1])
      if (task === undefined) throw httpError(404, '任务不存在或已清理')
      return sendJson(res, 200, task)
    }
  }
  if (segments[0] === 'storage-stats' && segments.length === 1 && method === 'GET') {
    requirePermission(actor.permissions, 'read')
    const baseStats = options.storageStats !== undefined
      ? await options.storageStats()
      : { totalBytes: 0, totalDocs: (await provider.listDocumentIndex({ activeKnowledgeBasesOnly: true, limit: 1 })).total }
    const quota = provider.v14?.getQuotaStats(baseStats.totalBytes)
    return sendJson(res, 200, {
      ...baseStats,
      ...(quota ?? {}),
    })
  }
  if (segments[0] === 'connectors') {
    if (options.connectors === undefined) throw httpError(501, '外部文档连接器未启用')
    if (method === 'GET' && segments[1] === 'status' && segments.length === 2) {
      requirePermission(actor.permissions, 'read')
      return sendJson(res, 200, { connectors: await options.connectors.getStatuses() })
    }
    if (method === 'POST' && segments[1] === 'import' && segments.length === 2) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      const targetUrl = requiredString(body.url, 'url').trim()
      try {
        const result = await options.connectors.importFromUrl(targetUrl, {
          ...(typeof body.knowledgeBaseId === 'string' && body.knowledgeBaseId.trim() ? { knowledgeBaseId: body.knowledgeBaseId.trim() } : {}),
          ...(typeof body.title === 'string' && body.title.trim() ? { title: body.title.trim() } : {}),
        })
        return sendJson(res, 201, result)
      } catch (error) {
        if (error instanceof ExternalConnectorNotReadyError) {
          return sendJson(res, 422, { error: error.message, code: error.code, connector: error.connector })
        }
        throw error
      }
    }
    throw httpError(404, 'connector action was not found')
  }
  if (segments[0] === 'web-clip' && segments.length === 1 && method === 'POST') {
    requirePermission(actor.permissions, 'write')
    const body = await readObject(req)
    const clipUrl = requiredString(body.url, 'url').trim()
    const appendTo = typeof body.appendTo === 'string' && body.appendTo.trim() ? body.appendTo.trim() : undefined
    // 粘贴的是腾讯文档 / 飞书文档 / Notion / 金山文档链接时，自动路由到对应 DSH 连接器入库
    if (!appendTo && options.connectors !== undefined && matchExternalDocUrl(clipUrl) !== undefined) {
      try {
        const imported = await options.connectors.importFromUrl(clipUrl, {
          ...(typeof body.knowledgeBaseId === 'string' && body.knowledgeBaseId.trim() ? { knowledgeBaseId: body.knowledgeBaseId.trim() } : {}),
        })
        return sendJson(res, 201, {
          ...imported,
          id: imported.entryId,
          routedByConnector: true,
        })
      } catch (error) {
        if (error instanceof ExternalConnectorNotReadyError) {
          return sendJson(res, 422, { error: error.message, code: error.code, connector: error.connector })
        }
        throw error
      }
    }
    if (options.webClip === undefined) throw httpError(501, '网页抓取未启用')
    const clipped = await options.webClip({
      url: clipUrl,
      ...(typeof body.knowledgeBaseId === 'string' && body.knowledgeBaseId.trim() ? { knowledgeBaseId: body.knowledgeBaseId.trim() } : {}),
      ...(typeof body.knowledgeBaseName === 'string' && body.knowledgeBaseName.trim() ? { knowledgeBaseName: body.knowledgeBaseName.trim() } : {}),
      ...(typeof body.group === 'string' && body.group.trim() ? { group: body.group.trim() } : {}),
      ...(appendTo ? { appendTo } : {}),
    })
    const clipRecord = clipped && typeof clipped === 'object' ? clipped as Record<string, unknown> : undefined
    const clippedId = typeof clipRecord?.id === 'string'
      ? clipRecord.id
      : (typeof clipRecord?.entryId === 'string' ? clipRecord.entryId : '')
    if (clippedId) {
      const folderId = typeof body.folderId === 'string' ? body.folderId.trim() : ''
      provider.v14.upsertEntryMeta(clippedId, {
        ...(folderId ? { folderId } : {}),
        parseStatus: 'ready',
        parseStage: '已完成',
        parseProgress: 100,
        parseError: '',
        sourceKind: 'web_clip',
        sourceUrl: clipUrl,
        updatedBy: '当前账号',
      })
      provider.v14.appendAuditLog({
        entryId: clippedId,
        action: 'web_clip',
        after: { url: clipUrl },
      })
      options.eventBus?.publish('doc.created', { entryId: clippedId, sourceKind: 'web_clip', url: clipUrl })
    }
    return sendJson(res, 201, clipped)
  }
  if (segments[0] === 'folders' && segments[1] === 'import-as-base' && method === 'POST') {
    requirePermission(actor.permissions, 'write')
    if (options.folderAsBase === undefined) throw httpError(501, '文件夹导入未启用')
    const body = await readObject(req)
    const path = requiredString(body.path, 'path').trim()
    if (path.length === 0) throw httpError(400, '文件夹路径不能为空')
    return sendJson(res, 201, await options.folderAsBase({ path }))
  }
  if (segments[0] === 'ocr-local') {
    if (options.localOcr === undefined) throw httpError(501, '本地 OCR 管理未启用')
    if (method === 'GET' && segments[1] === 'status' && segments.length === 2) {
      requirePermission(actor.permissions, 'read')
      return sendJson(res, 200, await options.localOcr.status())
    }
    if (method === 'POST' && segments[1] === 'install' && segments.length === 2) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      const presetId = requiredString(body.presetId, 'presetId')
      return sendJson(res, 200, options.localOcr.install(presetId))
    }
  }
  if (segments[0] === 'ciri-bridge') {
    if (options.ciriBridge === undefined) throw httpError(501, 'Ciri 桥接未启用')
    if (method === 'GET' && segments[1] === 'status' && segments.length === 2) {
      requirePermission(actor.permissions, 'read')
      return sendJson(res, 200, options.ciriBridge.status())
    }
    if (method === 'PUT' && segments[1] === 'config' && segments.length === 2) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      const patch: Record<string, unknown> = {}
      if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
      if (typeof body.brainDir === 'string') patch.brainDir = body.brainDir
      if (typeof body.baseName === 'string') patch.baseName = body.baseName
      if (typeof body.autoSync === 'boolean') patch.autoSync = body.autoSync
      if (typeof body.exportDigestToCiri === 'boolean') patch.exportDigestToCiri = body.exportDigestToCiri
      if (typeof body.preferCiriInCiriMode === 'boolean') patch.preferCiriInCiriMode = body.preferCiriInCiriMode
      options.ciriBridge.updateSettings(patch)
      return sendJson(res, 200, options.ciriBridge.status())
    }
    if (method === 'POST' && segments[1] === 'sync' && segments.length === 2) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req).catch(() => ({} as Record<string, unknown>))
      const forceExportDigest = body.forceExportDigest === true
      const result = await options.ciriBridge.sync({ forceExportDigest })
      return sendJson(res, 200, { result, status: options.ciriBridge.status() })
    }
  }
  if (segments[0] === 'team-sync') {
    if (options.teamSync === undefined) throw httpError(501, '团队同步与整理未启用')
    if (method === 'GET' && segments[1] === 'status' && segments.length === 2) {
      requirePermission(actor.permissions, 'read')
      return sendJson(res, 200, options.teamSync.status())
    }
    if (method === 'PUT' && segments[1] === 'config' && segments.length === 2) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      return sendJson(res, 200, await options.teamSync.updateSettings(body))
    }
    if (method === 'POST' && segments[1] === 'sync' && segments.length === 2) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req).catch(() => ({} as Record<string, unknown>))
      const dir = body.direction === 'push' || body.direction === 'pull' ? body.direction : 'both'
      const result = await options.teamSync.sync(dir)
      return sendJson(res, 200, { result, status: options.teamSync.status() })
    }
    if (method === 'POST' && segments[1] === 'digest' && segments.length === 2) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req).catch(() => ({} as Record<string, unknown>))
      const mode = body.mode === 'monthly' ? 'monthly' : (body.mode === 'range' ? 'range' : 'daily')
      const result = await options.teamSync.digest({
        mode,
        ...(typeof body.date === 'string' ? { date: body.date } : {}),
        ...(typeof body.month === 'string' ? { month: body.month } : {}),
        ...(typeof body.startDate === 'string' ? { startDate: body.startDate } : {}),
        ...(typeof body.endDate === 'string' ? { endDate: body.endDate } : {}),
        ...(Array.isArray(body.baseIds) ? { baseIds: body.baseIds.filter((x): x is string => typeof x === 'string') } : {}),
      })
      return sendJson(res, 200, { result, status: options.teamSync.status() })
    }
  }
  if (segments[0] === 'ocr-settings') {
    if (options.ocrSettings === undefined) throw httpError(501, 'OCR 设置未启用')
    if (method === 'GET' && segments.length === 1) {
      requirePermission(actor.permissions, 'read')
      const current = options.ocrSettings.read()
      const { apiKey, ...rest } = current as { apiKey?: unknown }
      return sendJson(res, 200, { ...rest, apiKeySet: typeof apiKey === 'string' && apiKey.length > 0 })
    }
    if (method === 'PUT' && segments.length === 1) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      const patch: Record<string, unknown> = {}
      if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
      if (typeof body.baseUrl === 'string') patch.baseUrl = body.baseUrl
      if (typeof body.model === 'string') patch.model = body.model
      if (typeof body.apiKey === 'string') patch.apiKey = body.apiKey
      if (typeof body.timeoutMs === 'number' && body.timeoutMs > 0) patch.timeoutMs = body.timeoutMs
      if (typeof body.maxPages === 'number' && body.maxPages > 0) patch.maxPages = body.maxPages
      const saved = await options.ocrSettings.write(patch)
      const { apiKey, ...rest } = saved as { apiKey?: unknown }
      return sendJson(res, 200, { ...rest, apiKeySet: typeof apiKey === 'string' && apiKey.length > 0 })
    }
  }
  if (segments[0] === 'entries') {
    if (method === 'GET' && segments.length === 1) {
      requirePermission(actor.permissions, 'read')
      const status = url.searchParams.get('status')
      const type = url.searchParams.get('type')
      const projectId = url.searchParams.get('projectId') ?? undefined
      const knowledgeBaseId = url.searchParams.get('knowledgeBaseId') ?? undefined
      const cursor = url.searchParams.get('cursor') ?? undefined
      const result = await provider.list({
        ...status === 'active' || status === 'archived' ? { status } : {},
        ...type !== null && isKnowledgeType(type) ? { type } : {},
        ...projectId === undefined ? {} : { projectId },
        ...knowledgeBaseId === undefined ? {} : { knowledgeBaseId },
        ...cursor === undefined ? {} : { cursor },
        limit: integerParam(url, 'limit', 50, 1, 100),
      })
      return sendJson(res, 200, result)
    }
    if (method === 'POST' && segments.length === 1) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      return sendJson(res, 201, await provider.create(parseDraft(body.draft)))
    }
    const id = segments[1]
    if (id !== undefined && method === 'GET' && segments.length === 2) {
      requirePermission(actor.permissions, 'read')
      const entry = await provider.get(id)
      if (entry === undefined) throw httpError(404, `knowledge entry "${id}" was not found`)
      return sendJson(res, 200, entry)
    }
    if (id !== undefined && method === 'GET' && segments[2] === 'versions' && segments.length === 3) {
      requirePermission(actor.permissions, 'read')
      return sendJson(res, 200, await provider.versions(id))
    }
    if (id !== undefined && method === 'GET' && segments[2] === 'revision' && segments.length === 3) {
      requirePermission(actor.permissions, 'read')
      const entry = await provider.get(id)
      if (entry === undefined) throw httpError(404, '文档已删除或不可访问')
      return sendJson(res, 200, { id: entry.id, version: entry.version, updatedAt: entry.updatedAt, status: entry.status, documentState: entry.documentState })
    }
    if (id !== undefined && method === 'GET' && segments[2] === 'note-references' && segments.length === 3) {
      requirePermission(actor.permissions, 'read')
      return sendJson(res, 200, await provider.listKnowledgeNoteReferences(id))
    }
    if (id !== undefined && method === 'POST' && segments[2] === 'note-references' && segments.length === 3) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      const source = body.source === 'agent' ? 'agent' : 'user'
      const sourceSessionId = source === 'agent' ? optionalString(body.sourceSessionId) : undefined
      return sendJson(res, 201, await provider.addKnowledgeNoteReference(
        id,
        requiredString(body.noteId, 'noteId'),
        source,
        sourceSessionId,
      ))
    }
    if (id !== undefined && method === 'DELETE' && segments[2] === 'note-references' && segments[3] !== undefined && segments.length === 4) {
      requirePermission(actor.permissions, 'write')
      await provider.deleteKnowledgeNoteReference(id, segments[3])
      return sendJson(res, 204, undefined)
    }
    if (id !== undefined && method === 'PUT' && segments.length === 2) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      const expectedVersion = body.expectedVersion === undefined ? undefined : boundedInteger(body.expectedVersion, 'expectedVersion', 1, 1, Number.MAX_SAFE_INTEGER)
      return sendJson(res, 200, await provider.update(id, parseDraft(body.draft), undefined, expectedVersion))
    }
    if (id !== undefined && method === 'POST' && segments[2] === 'archive' && segments.length === 3) {
      requirePermission(actor.permissions, 'write')
      return sendJson(res, 200, await provider.archive(id))
    }
    if (id !== undefined && method === 'DELETE' && segments.length === 2) {
      requirePermission(actor.permissions, 'admin')
      await provider.delete(id)
      return sendJson(res, 204, undefined)
    }
  }

  if (segments[0] === 'candidates') {
    if (method === 'GET' && segments[1] === 'counts' && segments.length === 2) {
      requirePermission(actor.permissions, 'read')
      return sendJson(res, 200, provider.candidateCounts())
    }
    if (method === 'GET' && segments.length === 1) {
      requirePermission(actor.permissions, 'read')
      const status = url.searchParams.get('status')
      if (status !== 'pending' && status !== 'approved' && status !== 'rejected') throw httpError(400, 'invalid candidate status')
      const limit = integerParam(url, 'limit', 50, 1, 100)
      if (url.searchParams.get('paged') === '1') {
        const page = provider.candidatePage(status, limit, url.searchParams.get('cursor') || undefined)
        const targetIds = page.items.flatMap(candidate => candidate.targetId ? [candidate.targetId] : [])
        return sendJson(res, 200, { ...page, targets: url.searchParams.get('includeTargets') === '1' ? provider.entriesByIds(targetIds) : [] })
      }
      const candidates = await provider.listCandidates(status, limit)
      if (url.searchParams.get('includeTargets') !== '1') return sendJson(res, 200, candidates)
      const targetIds = candidates.flatMap(candidate => candidate.targetId === undefined ? [] : [candidate.targetId])
      return sendJson(res, 200, { items: candidates, targets: provider.entriesByIds(targetIds) })
    }
    if (method === 'POST' && segments.length === 1) {
      requirePermission(actor.permissions, 'propose')
      const body = await readObject(req)
      return sendJson(res, 201, await provider.propose(parseProposal(body.proposal), optionalString(body.sourceKey)))
    }
    if (method === 'POST' && segments[1] === 'direct' && segments.length === 2) {
      requirePermission(actor.permissions, 'propose')
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      return sendJson(res, 200, await provider.writeDirect(parseProposal(body.proposal), optionalString(body.sourceKey)))
    }
    if (method === 'POST' && segments[1] === 'bulk-review' && segments.length === 2) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      return sendJson(res, 200, await provider.approvePendingBatch(
        boundedInteger(body.limit, 'limit', 25, 1, 50),
        stringArray(body.excludeIds, 'excludeIds', 5000),
      ))
    }
    if (method === 'POST' && segments[1] !== undefined && segments[2] === 'review' && segments.length === 3) {
      requirePermission(actor.permissions, 'write')
      const body = await readObject(req)
      return sendJson(res, 200, await provider.review(segments[1], parseReview(body)))
    }
  }

  if (segments[0] === 'writeback-protocol' && segments.length === 1 && method === 'GET') {
    requirePermission(actor.permissions, 'read')
    return sendJson(res, 200, await provider.writebackProtocol?.() ?? { idempotentDirectWrites: false })
  }

  if (segments[0] === 'extraction-jobs' && segments[1] !== undefined) {
    const sourceKey = segments[1]
    if (method === 'GET' && segments.length === 2) {
      requirePermission(actor.permissions, 'read')
      const job = await provider.extractionJob(sourceKey)
      if (job === undefined) throw httpError(404, 'extraction job was not found')
      return sendJson(res, 200, job)
    }
    requirePermission(actor.permissions, 'propose')
    if (method === 'POST' && segments[2] === 'claim') {
      return sendJson(res, 200, { claimed: await provider.claimExtraction(sourceKey) })
    }
    if (method === 'POST' && segments[2] === 'complete') {
      const body = await readObject(req)
      const count = typeof body.candidateCount === 'number' && Number.isInteger(body.candidateCount) ? body.candidateCount : 0
      await provider.completeExtraction(sourceKey, body.completion === undefined
        ? Math.max(0, count)
        : parseExtractionCompletion(body.completion))
      return sendJson(res, 204, undefined)
    }
    if (method === 'POST' && segments[2] === 'fail') {
      const body = await readObject(req)
      await provider.failExtraction(sourceKey, typeof body.error === 'string' ? body.error : 'remote extraction failed')
      return sendJson(res, 204, undefined)
    }
    if (method === 'POST' && segments[2] === 'reset') {
      await provider.resetExtraction(sourceKey)
      return sendJson(res, 204, undefined)
    }
  }

  if (segments[0] === 'tokens') {
    requirePermission(actor.permissions, 'admin')
    if (method === 'GET' && segments.length === 1) return sendJson(res, 200, provider.listApiTokens())
    if (method === 'POST' && segments.length === 1) {
      const body = await readObject(req)
      const name = typeof body.name === 'string' ? body.name : ''
      const permissions = Array.isArray(body.permissions)
        ? body.permissions.filter((permission): permission is TokenPermission => permission === 'read' || permission === 'propose' || permission === 'write' || permission === 'admin')
        : []
      return sendJson(res, 201, provider.createApiToken(name, permissions))
    }
    if (method === 'DELETE' && segments[1] !== undefined && segments.length === 2) {
      if (segments[1] === actor.id) throw httpError(409, 'the current token cannot revoke itself')
      const token = provider.listApiTokens().find(item => item.id === segments[1])
      if (token === undefined) throw httpError(404, 'API token was not found')
      if (token.revokedAt === undefined) provider.revokeApiToken(segments[1])
      else provider.deleteApiToken(segments[1])
      return sendJson(res, 204, undefined)
    }
  }

  throw httpError(404, 'knowledge API route was not found')
}

function parseExtractionCompletion(value: unknown): ExtractionJobCompletion {
  if (!isRecord(value)) throw httpError(400, 'completion must be an object')
  const destinations = Array.isArray(value.destinations) ? value.destinations : []
  if (destinations.length > 100) throw httpError(400, 'completion has too many destinations')
  const integer = (input: unknown, field: string): number => {
    if (typeof input !== 'number' || !Number.isInteger(input) || input < 0 || input > 10_000) throw httpError(400, `${field} must be a non-negative integer`)
    return input
  }
  const string = (input: unknown, field: string, limit: number): string => {
    if (typeof input !== 'string' || input.trim().length === 0 || input.trim().length > limit) throw httpError(400, `${field} is invalid`)
    return input.trim()
  }
  if (value.outcome !== 'completed' && value.outcome !== 'skipped' && value.outcome !== 'unmounted') throw httpError(400, 'completion outcome is invalid')
  return {
    outcome: value.outcome,
    candidateCount: integer(value.candidateCount, 'candidateCount'),
    directCount: integer(value.directCount, 'directCount'),
    auditCount: integer(value.auditCount, 'auditCount'),
    destinations: destinations.map((destination, index) => {
      if (!isRecord(destination)) throw httpError(400, `destinations[${index}] must be an object`)
      if (destination.disposition !== 'written' && destination.disposition !== 'pending-review') throw httpError(400, `destinations[${index}].disposition is invalid`)
      return {
        knowledgeBaseId: string(destination.knowledgeBaseId, `destinations[${index}].knowledgeBaseId`, 200),
        knowledgeBaseName: string(destination.knowledgeBaseName, `destinations[${index}].knowledgeBaseName`, 200),
        ...destination.documentId === undefined ? {} : { documentId: string(destination.documentId, `destinations[${index}].documentId`, 200) },
        documentTitle: string(destination.documentTitle, `destinations[${index}].documentTitle`, 500),
        ...destination.documentPath === undefined ? {} : { documentPath: string(destination.documentPath, `destinations[${index}].documentPath`, 1000) },
        disposition: destination.disposition,
        ...destination.documentState === 'resolved' || destination.documentState === 'complete' ? { documentState: destination.documentState } : {},
      }
    }),
  }
}

function parseKnowledgeBaseDraft(value: unknown): KnowledgeBaseDraft {
  if (!isRecord(value)) throw httpError(400, 'knowledge base draft is invalid')
  try {
    const writebackProvider = optionalNullableStringProperty(value, 'writebackProvider')
    const writebackModel = optionalNullableStringProperty(value, 'writebackModel')
    const group = optionalNullableStringProperty(value, 'group')
    const draft = normalizeKnowledgeBaseDraft({
      ...(group == null ? {} : { group }),
      name: typeof value.name === 'string' ? value.name : '',
      description: typeof value.description === 'string' ? value.description : '',
      defaultTags: Array.isArray(value.defaultTags) ? value.defaultTags.filter((tag): tag is string => typeof tag === 'string') : [],
      extractionInstructions: typeof value.extractionInstructions === 'string' ? value.extractionInstructions : '',
      writebackPolicy: value.writebackPolicy === 'proactive' ? 'proactive' : 'conservative',
      ...writebackProvider === undefined || writebackProvider === null ? {} : { writebackProvider },
      ...writebackModel === undefined || writebackModel === null ? {} : { writebackModel },
    })
    return { ...draft, ...(group === undefined ? {} : { group: group?.trim() ?? '' }) }
  } catch (error) {
    throw httpError(400, error instanceof Error ? error.message : 'knowledge base draft is invalid')
  }
}

function parseKnowledgeBasePatch(value: unknown): KnowledgeBasePatch {
  if (!isRecord(value)) throw httpError(400, 'knowledge base patch is invalid')
  const patch: KnowledgeBasePatch = {}
  if (Object.hasOwn(value, 'group')) patch.group = optionalNullableStringProperty(value, 'group') as string | null
  if (Object.hasOwn(value, 'name')) {
    if (typeof value.name !== 'string') throw httpError(400, 'knowledge base patch name must be a string')
    patch.name = value.name
  }
  if (Object.hasOwn(value, 'description')) {
    if (typeof value.description !== 'string') throw httpError(400, 'knowledge base patch description must be a string')
    patch.description = value.description
  }
  if (Object.hasOwn(value, 'defaultTags')) {
    if (!Array.isArray(value.defaultTags) || value.defaultTags.some(tag => typeof tag !== 'string')) {
      throw httpError(400, 'knowledge base patch defaultTags must be a string array')
    }
    patch.defaultTags = value.defaultTags as string[]
  }
  if (Object.hasOwn(value, 'extractionInstructions')) {
    if (typeof value.extractionInstructions !== 'string') throw httpError(400, 'knowledge base patch extractionInstructions must be a string')
    patch.extractionInstructions = value.extractionInstructions
  }
  if (Object.hasOwn(value, 'writebackPolicy')) {
    if (value.writebackPolicy !== 'conservative' && value.writebackPolicy !== 'proactive') throw httpError(400, 'knowledge base patch writebackPolicy is invalid')
    patch.writebackPolicy = value.writebackPolicy
  }
  if (Object.hasOwn(value, 'writebackProvider')) {
    patch.writebackProvider = optionalNullableStringProperty(value, 'writebackProvider') as string | null
  }
  if (Object.hasOwn(value, 'writebackModel')) {
    patch.writebackModel = optionalNullableStringProperty(value, 'writebackModel') as string | null
  }
  if (Object.keys(patch).length === 0) throw httpError(400, 'knowledge base patch must contain at least one editable field')
  return patch
}

function parseMountDraft(value: unknown): KnowledgeMountDraft {
  if (!isRecord(value)) throw httpError(400, 'knowledge mount draft is invalid')
  if (value.targetKind !== 'project' && value.targetKind !== 'session') {
    throw httpError(400, 'knowledge mount targetKind must be project or session')
  }
  try {
    return normalizeKnowledgeMountDraft({
      targetKind: value.targetKind,
      targetId: typeof value.targetId === 'string' ? value.targetId : '',
      knowledgeBaseId: typeof value.knowledgeBaseId === 'string' ? value.knowledgeBaseId : '',
      enabled: value.enabled !== false,
      recallEnabled: value.recallEnabled !== false,
      writeMode: value.writeMode === 'direct' || value.writeMode === 'none' ? value.writeMode : 'audit',
      includeTags: Array.isArray(value.includeTags) ? value.includeTags.filter((tag): tag is string => typeof tag === 'string') : [],
      excludeTags: Array.isArray(value.excludeTags) ? value.excludeTags.filter((tag): tag is string => typeof tag === 'string') : [],
      extractionInstructions: typeof value.extractionInstructions === 'string' ? value.extractionInstructions : '',
    })
  } catch (error) {
    throw httpError(400, error instanceof Error ? error.message : 'knowledge mount draft is invalid')
  }
}

function authenticateBearer(provider: LocalKnowledgeProvider, req: IncomingMessage): ApiTokenRecord {
  const authorization = req.headers.authorization
  if (authorization === undefined || !authorization.startsWith('Bearer ')) throw httpError(401, 'bearer token is required')
  const actor = provider.authenticate(authorization.slice(7).trim())
  if (actor === undefined) throw httpError(401, 'bearer token is invalid or revoked')
  return actor
}

function isSameOriginBrowserMediaGet(method: string, segments: readonly string[]): boolean {
  if (method !== 'GET') return false
  if (segments.length === 1 && segments[0] === 'events') return true
  if (segments.length === 2 && segments[0] === 'chat-assets') return true
  if (segments[0] === 'docs' && segments.length === 3 && (segments[2] === 'file' || segments[2] === 'office-preview')) return true
  if (segments[0] === 'documents' && segments.length === 2 && segments[1] === 'export') return true
  if (segments[0] === 'artifacts' && segments.length === 3 && (segments[2] === 'raw' || segments[2] === 'office-preview')) return true
  if (segments[0] === 'notes' && segments.length === 3 && segments[2] === 'office-preview') return true
  return false
}

function authenticateSameOrigin(req: IncomingMessage, allowSameOriginResource = false): ApiTokenRecord {
  assertKnowledgeBrowserRequest(req, 'management-web', { allowSameOriginResource })
  return {
    id: 'same-origin-management',
    name: 'DSH management console',
    permissions: ['admin'],
    createdAt: new Date(0).toISOString(),
  }
}

export function assertKnowledgeBrowserRequest(
  req: IncomingMessage,
  client: 'management-web' | 'conversation-web',
  options: { allowSameOriginResource?: boolean } = {},
): void {
  const fetchSite = req.headers['sec-fetch-site']
  if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    throw httpError(403, 'cross-site knowledge request was rejected')
  }
  const expectedHost = firstHeader(req.headers['x-forwarded-host']) ?? req.headers.host
  const origin = req.headers.origin
  if (origin !== undefined) {
    let originHost: string
    try { originHost = new URL(origin).host } catch { throw httpError(403, 'knowledge request origin is invalid') }
    if (expectedHost === undefined || originHost.toLowerCase() !== expectedHost.toLowerCase()) {
      throw httpError(403, 'cross-origin knowledge request was rejected')
    }
  }
  if (req.headers['x-dsh-knowledge-client'] !== client) {
    // 浏览器原生 <iframe/img/audio/video/a download> 无法携带自定义 Header，仅对只读预览/导出放行同源导航请求
    const referer = req.headers.referer
    let sameOriginReferer = false
    if (typeof referer === 'string' && expectedHost !== undefined) {
      try {
        sameOriginReferer = new URL(referer).host.toLowerCase() === expectedHost.toLowerCase()
      } catch {
        sameOriginReferer = false
      }
    }
    const isVerifiedSameOriginNav = fetchSite === 'same-origin' || sameOriginReferer
    if (!(options.allowSameOriginResource === true && isVerifiedSameOriginNav)) {
      throw httpError(401, 'knowledge client header is required')
    }
  }
}


/** 为归档文档补全原始归档文件名与真实二进制大小，确保前端按真实文件类型与大小展示。 */
async function enrichDocumentsWithArchiveSource<T extends { id: string; sourcePath?: string; sizeBytes?: number }>(
  root: string | undefined,
  items: readonly T[],
): Promise<T[]> {
  if (root === undefined || items.length === 0) {
    return [...items]
  }
  try {
    const index = JSON.parse(await readFile(join(root, 'index.json'), 'utf8')) as {
      artifacts?: Record<string, { entryId?: string; blob?: string; display?: string; path?: string; size?: number }>
    }
    const hasBinaryExt = (value: string | undefined): boolean =>
      typeof value === 'string' && /\.(pdf|docx?|xlsx?|pptx?|csv|tsv|png|jpe?g|webp|gif|bmp|svg|zip|tar|gz)$/iu.test(value.trim())
    const byEntryId = new Map<string, { sourcePath?: string; sizeBytes?: number }>()
    for (const record of Object.values(index.artifacts ?? {})) {
      if (typeof record.entryId !== 'string' || record.entryId.length === 0) continue
      const candidate = (
        hasBinaryExt(record.path) ? record.path!
          : hasBinaryExt(record.blob) ? record.blob!
            : (record.display ?? record.path ?? record.blob ?? '')
      ).trim()
      const size = typeof record.size === 'number' && Number.isFinite(record.size) && record.size > 0 ? record.size : undefined
      if (candidate.length > 0 || size !== undefined) {
        byEntryId.set(record.entryId, {
          ...(candidate.length > 0 ? { sourcePath: candidate } : {}),
          ...(size !== undefined ? { sizeBytes: size } : {}),
        })
      }
    }
    if (byEntryId.size === 0) return [...items]
    return items.map(item => {
      const resolved = byEntryId.get(item.id)
      if (resolved === undefined) return item
      const nextSourcePath = typeof item.sourcePath === 'string' && item.sourcePath.length > 0
        ? item.sourcePath
        : resolved.sourcePath
      const nextSizeBytes = resolved.sizeBytes ?? item.sizeBytes
      return {
        ...item,
        ...(nextSourcePath !== undefined ? { sourcePath: nextSourcePath } : {}),
        ...(nextSizeBytes !== undefined ? { sizeBytes: nextSizeBytes } : {}),
      }
    })
  } catch {
    return [...items]
  }
}

interface ArchivedArtifactIndexRecord {
  id?: string
  entryId?: string
  blob?: string
  display?: string
  path?: string
  updatedAt?: string
  archivedAt?: string
}

function pathKey(value: string): string {
  return value.replace(/\//gu, '\\').toLowerCase()
}

/**
 * Locate the artifact backing a document. Prefer the exact entryId link; for
 * legacy/broken links fall back to the recorded original path or exact display
 * title (most recent matching artifact wins). This prevents preview 404s when
 * an uploaded document's `source_path` has disappeared or older archive
 * records were written without `entryId`.
 */
function findArchivedArtifactRecord(
  index: { artifacts?: Record<string, ArchivedArtifactIndexRecord> },
  entryId: string,
  hints: { path?: string | undefined; title?: string | undefined } = {},
): [string, ArchivedArtifactIndexRecord] | undefined {
  const entries = Object.entries(index.artifacts ?? {}).filter(([, item]) => typeof item.blob === 'string')
  const byEntry = entries.find(([, item]) => item.entryId === entryId)
  if (byEntry !== undefined) return byEntry
  const hintPath = hints.path === undefined ? '' : pathKey(hints.path)
  const hintBase = hintPath.split('\\').pop() ?? ''
  const hintTitle = (hints.title ?? '').trim().toLowerCase()
  const matches = entries.filter(([, item]) => {
    if (hintPath.length > 0 && typeof item.path === 'string') {
      const recorded = pathKey(item.path)
      if (recorded === hintPath || (hintBase.length > 0 && (recorded.split('\\').pop() ?? '') === hintBase)) return true
    }
    if (hintTitle.length > 0 && typeof item.display === 'string') {
      const display = item.display.trim().toLowerCase()
      if (display === hintTitle || display === (hintTitle.split(/[\\/]/u).pop() ?? '')) return true
    }
    return false
  }).sort((left, right) => String(right[1].updatedAt ?? right[1].archivedAt ?? '').localeCompare(String(left[1].updatedAt ?? left[1].archivedAt ?? '')))
  return matches[0]
}

/** Archived artifact metadata and blob path for a knowledge document. */
async function archivedArtifactRecord(
  root: string | undefined,
  entryId: string,
  hints: { path?: string | undefined; title?: string | undefined } = {},
): Promise<{ artifactId: string; blobPath: string; name: string } | undefined> {
  if (root === undefined) return undefined
  try {
    const index = JSON.parse(await readFile(join(root, 'index.json'), 'utf8')) as { artifacts?: Record<string, ArchivedArtifactIndexRecord> }
    const hit = findArchivedArtifactRecord(index, entryId, hints)
    if (hit === undefined) return undefined
    const [key, record] = hit
    const artifactId = typeof record.id === 'string' && record.id.length > 0 ? record.id : key
    const blobPath = join(root, record.blob!)
    const exists = await readFile(blobPath).then(() => true, () => false)
    if (!exists) return undefined
    const name = (record.display ?? record.path ?? entryId).split(/[\\/]/u).pop() ?? entryId
    return { artifactId, blobPath, name }
  } catch {
    return undefined
  }
}

/** 优先解析外链本机源文件，不存在时回退到资料库归档的二进制原件（支持新建/上传的 Office 文件）。 */
async function resolveDocumentOfficeSource(
  provider: { linkedSourcePath?: (id: string) => Promise<string | undefined>; getDocument?: (id: string) => Promise<{ title?: string } | undefined> },
  artifactsRoot: string | undefined,
  entryId: string,
): Promise<{ kind: 'linked'; path: string; name: string } | { kind: 'artifact'; artifactId: string; path: string; name: string } | undefined> {
  const linked = provider.linkedSourcePath === undefined ? undefined : await provider.linkedSourcePath(entryId)
  if (linked !== undefined) {
    const exists = await readFile(linked).then(() => true, () => false)
    if (exists) {
      return { kind: 'linked', path: linked, name: linked.split(/[\\/]/u).pop() ?? entryId }
    }
  }
  let title: string | undefined
  if (linked === undefined && provider.getDocument !== undefined) {
    title = await provider.getDocument(entryId).then(document => document?.title, () => undefined)
  }
  const archived = await archivedArtifactRecord(artifactsRoot, entryId, { ...(linked === undefined ? {} : { path: linked }), ...(title === undefined ? {} : { title }) })
  if (archived !== undefined) {
    return { kind: 'artifact', artifactId: archived.artifactId, path: archived.blobPath, name: archived.name }
  }
  return undefined
}

/** Archived bytes for a document whose original path no longer exists. */
async function archivedArtifactBytes(
  root: string | undefined,
  entryId: string,
  hints: { path?: string | undefined; title?: string | undefined } = {},
): Promise<{ bytes: Buffer; name: string } | undefined> {
  if (root === undefined) return undefined
  try {
    const index = JSON.parse(await readFile(join(root, 'index.json'), 'utf8')) as { artifacts?: Record<string, ArchivedArtifactIndexRecord> }
    const hit = findArchivedArtifactRecord(index, entryId, hints)
    const record = hit?.[1]
    if (record?.blob === undefined) return undefined
    const name = (record.display ?? record.path ?? entryId).split(/[\\/]/u).pop() ?? entryId
    return { bytes: await readFile(join(root, record.blob)), name }
  } catch {
    return undefined
  }
}

/** Absolute blob path of one archived artifact, for local reveal. */
async function artifactBlobPath(root: string | undefined, artifactId: string): Promise<string | undefined> {
  if (root === undefined) return undefined
  try {
    const index = JSON.parse(await readFile(join(root, 'index.json'), 'utf8')) as { artifacts?: Record<string, { id?: string; blob?: string }> }
    const record = Object.values(index.artifacts ?? {}).find(item => item.id === artifactId && typeof item.blob === 'string')
    return record?.blob === undefined ? undefined : join(root, record.blob)
  } catch {
    return undefined
  }
}

/** Absolute blob path of the artifact archived for one knowledge document. */
async function archivedArtifactPath(root: string | undefined, entryId: string): Promise<string | undefined> {
  if (root === undefined) return undefined
  try {
    const index = JSON.parse(await readFile(join(root, 'index.json'), 'utf8')) as { artifacts?: Record<string, { entryId?: string; blob?: string }> }
    const record = Object.values(index.artifacts ?? {}).find(item => item.entryId === entryId && typeof item.blob === 'string')
    return record?.blob === undefined ? undefined : join(root, record.blob)
  } catch {
    return undefined
  }
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value
  return raw?.split(',')[0]?.trim()
}

function requirePermission(permissions: TokenPermission[], required: TokenPermission): void {
  if (permissions.includes('admin')) return
  if (required === 'read' && (permissions.includes('write') || permissions.includes('propose'))) return
  if (required === 'propose' && permissions.includes('write')) return
  if (!permissions.includes(required)) throw httpError(403, `token lacks ${required} permission`)
}

async function readObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const declared = Number(req.headers['content-length'] ?? 0)
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw httpError(413, 'request body is too large')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw httpError(413, 'request body is too large')
    chunks.push(buffer)
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
    if (!isRecord(value)) throw new Error()
    return value
  } catch {
    throw httpError(400, 'request body must be a JSON object')
  }
}

async function readBinary(req: IncomingMessage, maximumBytes: number): Promise<Buffer> {
  const declared = Number(req.headers['content-length'] ?? 0)
  if (Number.isFinite(declared) && declared > maximumBytes) throw httpError(413, 'request body is too large')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.byteLength
    if (size > maximumBytes) throw httpError(413, 'request body is too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

async function noteReferences(provider: LocalKnowledgeProvider, noteId: string): Promise<NoteReference[]> {
  const node = provider.notes.get(noteId)
  if (node === undefined) throw httpError(404, `note node "${noteId}" was not found`)
  if (node.kind === 'folder') return []
  const structured = provider.noteReferencesForNotes([noteId])
  const legacy = provider.legacyNoteReferencesForNotes([noteId])
  return deduplicateNoteReferences([...structured, ...legacy])
}

async function noteReferencesForSubtree(provider: LocalKnowledgeProvider, noteId: string): Promise<NoteReference[]> {
  const noteIds = provider.notes.subtree(noteId).filter(node => node.kind !== 'folder').map(node => node.id)
  if (noteIds.length === 0) return []
  const structured = provider.noteReferencesForNotes(noteIds)
  const legacy = provider.legacyNoteReferencesForNotes(noteIds)
  return deduplicateNoteReferences([...structured, ...legacy])
}

function deduplicateNoteReferences(references: NoteReference[]): NoteReference[] {
  return [...new Map(references.map(reference => [`${reference.documentId}\u0000${reference.noteId}`, reference])).values()]
}

function parseDraft(value: unknown): KnowledgeDraft {
  if (!isRecord(value) || !isRecord(value.scope)) throw httpError(400, 'draft is invalid')
  if (!isKnowledgeType(value.type)) throw httpError(400, 'draft type is invalid')
  const scope = value.scope.kind === 'global'
    ? { kind: 'global' as const }
    : { kind: 'project' as const, id: typeof value.scope.id === 'string' ? value.scope.id : '' }
  try {
    const source = isRecord(value.source) ? parseSource(value.source) : undefined
    return normalizeDraft({
      knowledgeBaseId: optionalString(value.knowledgeBaseId) ?? DEFAULT_KNOWLEDGE_BASE_ID,
      ...(value.group === undefined ? {} : { group: value.group as string }),
      title: typeof value.title === 'string' ? value.title : '',
      body: typeof value.body === 'string' ? value.body : '',
      type: value.type,
      tags: Array.isArray(value.tags) ? value.tags.filter((tag): tag is string => typeof tag === 'string') : [],
      scope,
      confidence: typeof value.confidence === 'number' ? value.confidence : 0.5,
      ...source === undefined ? {} : { source },
    })
  } catch (error) {
    throw httpError(400, error instanceof Error ? error.message : 'draft is invalid')
  }
}

function parseProposal(value: unknown): CandidateProposal {
  if (!isRecord(value) || (value.action !== 'create' && value.action !== 'update' && value.action !== 'conflict')) {
    throw httpError(400, 'proposal is invalid')
  }
  const targetId = optionalString(value.targetId)
  if (value.action !== 'create' && targetId === undefined) throw httpError(400, `${value.action} proposal requires targetId`)
  if (value.action === 'create' && value.change !== undefined) throw httpError(400, 'create proposal cannot contain a document change')
  return {
    action: value.action,
    ...targetId === undefined ? {} : { targetId },
    ...value.change === undefined ? {} : { change: parseCandidateChange(value.change) },
    draft: parseDraft(value.draft),
    reason: typeof value.reason === 'string' ? value.reason : '',
  }
}

function parseReview(value: Record<string, unknown>): ReviewDecision {
  if (value.decision !== 'approve' && value.decision !== 'reject') throw httpError(400, 'review decision is invalid')
  if (value.resolution !== undefined && value.resolution !== 'merge') throw httpError(400, 'review resolution is invalid')
  const note = optionalString(value.note)
  const expectedVersion = value.expectedVersion === undefined ? undefined : Number(value.expectedVersion)
  if (expectedVersion !== undefined && (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)) {
    throw httpError(400, 'review expectedVersion must be a positive integer')
  }
  return {
    decision: value.decision,
    ...value.resolution === 'merge' ? { resolution: value.resolution } : {},
    ...note === undefined ? {} : { note },
    ...value.draft === undefined ? {} : { draft: parseDraft(value.draft) },
    ...expectedVersion === undefined ? {} : { expectedVersion },
  }
}

function parseCandidateChange(value: unknown): CandidateChange {
  if (!isRecord(value)) throw httpError(400, 'proposal change is invalid')
  if (value.kind === 'append') return { kind: 'append' }
  if (value.kind === 'group') {
    if (!Number.isSafeInteger(value.baseVersion) || Number(value.baseVersion) < 1) throw httpError(400, '分组 baseVersion 必须为正整数')
    return { kind: 'group', baseVersion: Number(value.baseVersion), group: normalizeDocumentGroup(value.group, true) }
  }
  if (value.kind === 'finalize') return normalizeFinalizationChange(value)
  if (value.kind !== 'revise' || !Array.isArray(value.edits)) throw httpError(400, 'proposal change is invalid')
  const baseVersion = Number(value.baseVersion)
  const baseHash = typeof value.baseHash === 'string' ? value.baseHash.trim().toLocaleLowerCase() : ''
  if (!Number.isSafeInteger(baseVersion) || baseVersion < 1 || !/^[a-f0-9]{64}$/u.test(baseHash)) {
    throw httpError(400, 'proposal revision base is invalid')
  }
  if (value.edits.length < 1 || value.edits.length > 20) throw httpError(400, 'proposal revision must contain 1-20 edits')
  const edits = value.edits.map((edit): { oldText: string; newText: string } => {
    if (!isRecord(edit) || typeof edit.oldText !== 'string' || typeof edit.newText !== 'string') {
      throw httpError(400, 'proposal revision edit is invalid')
    }
    if (edit.oldText.length < 1 || edit.oldText.length > 12_000 || edit.newText.length > 12_000) {
      throw httpError(400, 'proposal revision edit is too large or has an empty anchor')
    }
    return { oldText: edit.oldText, newText: edit.newText }
  })
  if (typeof value.append === 'string' && value.append.length > 12_000) throw httpError(400, 'proposal revision append is too large')
  return {
    kind: 'revise',
    baseVersion,
    baseHash,
    edits,
    ...typeof value.append === 'string' ? { append: value.append } : {},
  }
}

function parseSource(value: Record<string, unknown>): NonNullable<KnowledgeDraft['source']> {
  const sessionId = optionalString(value.sessionId)
  const messageId = optionalString(value.messageId)
  const clientId = optionalString(value.clientId)
  const evidence = value.evidence === 'explicit' || value.evidence === 'verified' || value.evidence === 'inferred'
    ? value.evidence
    : undefined
  return {
    ...sessionId === undefined ? {} : { sessionId },
    ...messageId === undefined ? {} : { messageId },
    ...typeof value.turn === 'number' && Number.isInteger(value.turn) ? { turn: value.turn } : {},
    ...clientId === undefined ? {} : { clientId },
    ...evidence === undefined ? {} : { evidence },
  }
}

function integerParam(url: URL, name: string, fallback: number, min: number, max: number): number {
  const raw = url.searchParams.get(name)
  if (raw === null) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) throw httpError(400, `${name} must be an integer from ${min} to ${max}`)
  return value
}

function pathInteger(value: string, name: string): number {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw httpError(400, `${name} must be a positive integer`)
  return parsed
}

function boundedInteger(value: unknown, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw httpError(400, `${name} must be an integer between ${min} and ${max}`)
  }
  return parsed
}

function stringArray(value: unknown, name: string, maximumItems: number): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > maximumItems || value.some(item => typeof item !== 'string' || item.length === 0 || item.length > 200)) {
    throw httpError(400, `${name} must be an array of at most ${maximumItems} non-empty strings`)
  }
  return [...new Set(value)]
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (status === 204) {
    res.writeHead(status, { 'cache-control': 'no-store' })
    res.end()
    return
  }
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(payload)
}

function sendHtml(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'cache-control': 'private, no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
  })
  res.end(body)
}

function sendOpaqueFile(
  res: ServerResponse,
  originalName: string,
  mediaType: string,
  content: Buffer,
  download: boolean,
): void {
  const asciiName = originalName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'document'
  const encodedName = encodeURIComponent(originalName).replaceAll("'", '%27')
  res.writeHead(200, {
    'content-type': mediaType,
    'content-length': content.byteLength,
    'content-disposition': `${download ? 'attachment' : 'inline'}; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
    'content-security-policy': "sandbox; default-src 'none'",
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(content)
}

function sendError(res: ServerResponse, error: unknown): void {
  const status = statusOf(error)
  const code = codeOf(error)
  const message = error instanceof Error ? error.message : 'internal knowledge API error'
  if (status >= 500) console.error('[dsh-knowledge] internal API failure:', error)
  const exposeMessage = status < 500 || (status >= 501 && status <= 503 && code.startsWith('HTTP_'))
  sendJson(res, status, { error: exposeMessage ? message : 'internal knowledge API error', code,
    ...(isRecord(error) && error.code === 'PRIVATE_SHARE_CONFIRMATION_REQUIRED' && typeof error.origin === 'string' ? { origin: error.origin } : {}),
  })
}

function statusOf(error: unknown): number {
  if (isRecord(error) && typeof error.status === 'number') return error.status
  if (isRecord(error) && error.code === 'NOT_FOUND') return 404
  if (isRecord(error) && error.code === 'CONFLICT') return 409
  if (error instanceof Error && /UNIQUE constraint failed/.test(error.message)) return 409
  return 500
}

function codeOf(error: unknown): string {
  if (isRecord(error) && typeof error.code === 'string') return error.code
  return 'INTERNAL'
}

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status, code: status === 400 ? 'BAD_REQUEST' : `HTTP_${status}` })
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw httpError(400, `${name} must be a non-empty string`)
  return value
}

function nullableString(value: unknown, name: string): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') throw httpError(400, `${name} must be a string or null`)
  return value
}

function optionalNullableStringProperty(
  value: Record<string, unknown>,
  key: string,
): string | null | undefined {
  if (!Object.hasOwn(value, key)) return undefined
  const member = value[key]
  if (member === null) return null
  if (typeof member !== 'string') throw httpError(400, `${key} must be a string or null`)
  return member
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
