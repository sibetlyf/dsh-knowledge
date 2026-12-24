/**
 * DSH 资料库 v1.4 全量新增/扩展 REST API 处理器（除语义向量外）：
 * - 文件夹树 CRUD：GET/POST/PATCH/DELETE /folders，POST /folders/move-docs
 * - 自定义标签 CRUD：GET/POST/PATCH/DELETE /tags，POST /documents/batch-tags
 * - 归档闭环：POST /documents/:id/unarchive、POST /documents/batch-archive、POST /documents/batch-unarchive
 * - 上传前置校验与任务取消/重试：POST /documents/upload/preflight、DELETE /documents/upload/:jobId、POST /docs/:id/reparse
 * - 对话沉淀：POST /documents/from-chat（整条回答 / 圈选文字、幂等防重、生成产物关联不重复计容量）
 * - 引用溯源与反查：GET/POST /docs/:id/citations
 * - OCR 更正：PUT /docs/:id/ocr-text
 * - 操作记录（180 天）：GET /docs/:id/audit-logs
 * - 批量打包下载与导出清单：POST /documents/batch-download、GET /documents/export?format=csv|xlsx
 * - 列表组合筛选与分页排序：GET /documents/v14（含已归档视图、多维筛选、4 档状态与 180 天可归档提示）
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import type { LocalKnowledgeProvider } from './local-provider.js'
import { extOfFileName, mediaTypeForV14File, type V14SourceKind } from './v14-store.js'
import type { KnowledgeEventBus } from './realtime-events.js'
import { BASE_MY_MATERIALS } from './default-bases.js'
import { normalizeDraft } from './domain.js'

export interface V14HttpResult {
  status: number
  body?: unknown
  binary?: { data: Uint8Array; contentType: string; fileName: string }
}

function ok(body: unknown, status = 200): V14HttpResult {
  return { status, body }
}

function fail(status: number, error: string, extra?: Record<string, unknown>): V14HttpResult {
  return { status, body: { error, ...extra } }
}

function formatBytesLabel(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function inferSourceKind(origin: string | undefined, metaKind: V14SourceKind | undefined): V14SourceKind {
  if (metaKind) return metaKind
  if (origin === 'session-output') return 'generated'
  if (origin === 'web-clip') return 'web_clip'
  if (origin === 'chat-note' || origin === 'favorite') return 'chat_note'
  return 'upload'
}

const SOURCE_LABELS: Record<V14SourceKind, string> = {
  upload: '本地上传',
  generated: '生成产物',
  web_clip: '网页剪藏',
  chat_note: '对话沉淀',
}

async function loadArtifactsMap(artifactsRoot: string | undefined): Promise<Map<string, { blobPath: string; display: string; size: number }>> {
  const map = new Map<string, { blobPath: string; display: string; size: number }>()
  if (!artifactsRoot) return map
  try {
    const raw = JSON.parse(await readFile(join(artifactsRoot, 'index.json'), 'utf8')) as {
      artifacts?: Record<string, { entryId?: string; blob?: string; display?: string; path?: string; size?: number }>
    }
    for (const rec of Object.values(raw.artifacts ?? {})) {
      if (typeof rec.entryId !== 'string' || !rec.entryId) continue
      const blobPath = typeof rec.blob === 'string' && rec.blob ? join(artifactsRoot, rec.blob) : ''
      const display = (rec.path ?? rec.display ?? rec.blob ?? '').split(/[\\/]/u).pop() ?? ''
      const size = typeof rec.size === 'number' && Number.isFinite(rec.size) ? rec.size : 0
      map.set(rec.entryId, { blobPath, display, size })
    }
  } catch {}
  return map
}

export interface V14HttpDeps {
  provider: LocalKnowledgeProvider
  artifactsRoot?: string
  artifactsTotalBytes?: () => Promise<number>
  cancelUploadJob?: (jobId: string) => boolean
  reparseDocument?: (entryId: string) => Promise<{ ok: boolean; status: string; message?: string }>
  generateChatNoteTitle?: (input: { content: string; mode: 'full_reply' | 'selection' }) => Promise<string | undefined>
  eventBus?: KnowledgeEventBus
}

/** 处理所有 v1.4 新增/扩展端点；未命中返回 undefined 交给主路由继续分发。 */
export async function handleV14Http(
  deps: V14HttpDeps,
  method: string,
  segments: readonly string[],
  searchParams: URLSearchParams,
  readBody: () => Promise<Record<string, unknown>>,
): Promise<V14HttpResult | undefined> {
  const { provider } = deps
  const v14 = provider.v14

  try {
    // ==================== 1. 独立 3 级文件夹树 ====================
    if (segments[0] === 'folders' && segments[1] !== 'import-as-base') {
      if (method === 'GET' && segments.length === 1) {
        const folders = v14.listFolders()
        const activeEntries = provider.listEntriesByStatus('active')
        const metaMap = v14.listEntryMetaMap()
        let uncategorizedCount = 0
        for (const e of activeEntries) {
          const fid = metaMap.get(e.id)?.folderId ?? ''
          if (!fid) uncategorizedCount += 1
        }
        const archivedCount = provider.listEntriesByStatus('archived').length
        return ok({
          folders,
          summary: {
            allCount: activeEntries.length,
            uncategorizedCount,
            archivedCount,
          },
        })
      }
      if (method === 'POST' && segments.length === 1) {
        const body = await readBody()
        const name = typeof body.name === 'string' ? body.name : ''
        const parentId = typeof body.parentId === 'string' ? body.parentId : ''
        const created = v14.createFolder({ name, parentId })
        deps.eventBus?.publish('folder.updated', { action: 'create', folderId: created.id })
        return ok(created, 201)
      }
      if (method === 'POST' && segments.length === 2 && segments[1] === 'move-docs') {
        const body = await readBody()
        const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === 'string' && x.length > 0) : []
        const folderId = typeof body.folderId === 'string' ? body.folderId : ''
        if (ids.length === 0) return fail(400, 'ids 不能为空')
        const result = v14.moveEntriesToFolder(ids, folderId)
        deps.eventBus?.publish('doc.updated', { action: 'move', ids, folderId })
        deps.eventBus?.publish('folder.updated', { action: 'move_docs', folderId })
        return ok(result)
      }
      if (method === 'PATCH' && segments.length === 2 && segments[1]) {
        const body = await readBody()
        const updated = v14.updateFolder(segments[1], {
          ...(typeof body.name === 'string' ? { name: body.name } : {}),
          ...(typeof body.parentId === 'string' ? { parentId: body.parentId } : {}),
        })
        deps.eventBus?.publish('folder.updated', { action: 'update', folderId: updated.id })
        return ok(updated)
      }
      if (method === 'DELETE' && segments.length === 2 && segments[1]) {
        const result = v14.deleteFolder(segments[1])
        deps.eventBus?.publish('folder.updated', { action: 'delete', folderId: segments[1] })
        deps.eventBus?.publish('doc.updated', { action: 'folder_deleted', folderId: segments[1] })
        return ok(result)
      }
    }

    // ==================== 2. 自定义标签管理 ====================
    if (segments[0] === 'tags') {
      if (method === 'GET' && segments.length === 1) {
        return ok({ tags: v14.listTags() })
      }
      if (method === 'POST' && segments.length === 1) {
        const body = await readBody()
        const created = v14.createTag(typeof body.name === 'string' ? body.name : '')
        deps.eventBus?.publish('tag.updated', { action: 'create', tagId: created.id })
        return ok(created, 201)
      }
      if (method === 'PATCH' && segments.length === 2 && segments[1]) {
        const body = await readBody()
        const updated = v14.renameTag(segments[1], typeof body.name === 'string' ? body.name : '')
        deps.eventBus?.publish('tag.updated', { action: 'rename', tagId: updated.id })
        deps.eventBus?.publish('doc.updated', { action: 'tag_renamed', tag: updated.name })
        return ok(updated)
      }
      if (method === 'DELETE' && segments.length === 2 && segments[1]) {
        const result = v14.deleteTag(segments[1])
        deps.eventBus?.publish('tag.updated', { action: 'delete', tagId: segments[1] })
        deps.eventBus?.publish('doc.updated', { action: 'tag_deleted', tagId: segments[1] })
        return ok(result)
      }
    }

    // ==================== 3. 文档扩展端点 ====================
    if (segments[0] === 'documents') {
      // 上传前预检（格式/加密/压缩包/大小/页数/20GB 配额/SHA-256 去重/同名冲突）
      if (method === 'POST' && segments[1] === 'upload' && segments[2] === 'preflight' && segments.length === 3) {
        const body = await readBody()
        const fileName = typeof body.fileName === 'string' ? body.fileName.trim() : ''
        const sizeBytes = typeof body.sizeBytes === 'number' && Number.isFinite(body.sizeBytes) ? body.sizeBytes : 0
        if (!fileName) return fail(400, 'fileName 不能为空')
        const artifactsBytes = deps.artifactsTotalBytes ? await deps.artifactsTotalBytes() : 0
        const result = v14.preflightUpload({
          fileName,
          sizeBytes,
          ...(typeof body.folderId === 'string' ? { folderId: body.folderId } : {}),
          ...(typeof body.sha256 === 'string' ? { sha256: body.sha256 } : {}),
          ...(typeof body.encrypted === 'boolean' ? { encrypted: body.encrypted } : {}),
          ...(typeof body.pageCount === 'number' ? { pageCount: body.pageCount } : {}),
          artifactsTotalBytes: artifactsBytes,
        })
        return ok(result)
      }

      // 取消上传任务
      if (method === 'DELETE' && segments[1] === 'upload' && segments.length === 3 && segments[2]) {
        const cancelled = deps.cancelUploadJob ? deps.cancelUploadJob(segments[2]) : false
        return ok({ cancelled, jobId: segments[2] })
      }

      // 批量打标签
      if (method === 'POST' && segments[1] === 'batch-tags' && segments.length === 2) {
        const body = await readBody()
        const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === 'string') : []
        const tags = Array.isArray(body.tags) ? body.tags.filter((x): x is string => typeof x === 'string') : []
        const mode = body.mode === 'remove' || body.mode === 'set' ? body.mode : 'add'
        if (ids.length === 0) return fail(400, 'ids 不能为空')
        const result = v14.batchUpdateEntryTags({ entryIds: ids, mode, tags })
        deps.eventBus?.publish('tag.updated', { action: 'batch', ids })
        deps.eventBus?.publish('doc.updated', { action: 'batch_tags', ids })
        return ok(result)
      }

      // 批量归档 / 取消归档
      if (method === 'POST' && segments[1] === 'batch-archive' && segments.length === 2) {
        const body = await readBody()
        const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === 'string') : []
        if (ids.length === 0) return fail(400, 'ids 不能为空')
        const result = v14.archiveEntries(ids)
        deps.eventBus?.publish('doc.updated', { action: 'archive', ids })
        return ok(result)
      }
      if (method === 'POST' && segments[1] === 'batch-unarchive' && segments.length === 2) {
        const body = await readBody()
        const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === 'string') : []
        if (ids.length === 0) return fail(400, 'ids 不能为空')
        const res = v14.unarchiveEntries(ids)
        for (const eid of res.restoredIds) await provider.rebuildEntryFts(eid)
        deps.eventBus?.publish('doc.updated', { action: 'unarchive', ids: res.restoredIds })
        return ok(res)
      }
      // 单条取消归档
      if (method === 'POST' && segments.length === 3 && segments[1] && segments[2] === 'unarchive') {
        const res = v14.unarchiveEntries([segments[1]])
        for (const eid of res.restoredIds) await provider.rebuildEntryFts(eid)
        deps.eventBus?.publish('doc.updated', { action: 'unarchive', ids: res.restoredIds })
        return ok(res)
      }

      // 对话沉淀（整条回答含非文字资源 / 圈选文字）
      if (method === 'POST' && segments[1] === 'from-chat' && segments.length === 2) {
        const body = await readBody()
        const mode = body.mode === 'selection' ? 'selection' : 'full_reply'
        const content = typeof body.content === 'string' ? body.content.trim() : ''
        if (!content) return fail(400, '沉淀内容不能为空')
        const chatMessageId = typeof body.chatMessageId === 'string' ? body.chatMessageId.trim() : ''
        // 整条回答幂等防重：同一回答不重复创建
        if (mode === 'full_reply' && chatMessageId) {
          const dup = v14.findByChatMessageId(chatMessageId)
          if (dup) {
            return ok({ deduplicated: true, entryId: dup.entryId, title: dup.title, message: '已加入资料库' })
          }
        }
        // 校验容量配额
        const artifactsBytes = deps.artifactsTotalBytes ? await deps.artifactsTotalBytes() : 0
        const quota = v14.getQuotaStats(artifactsBytes)
        if (quota.level === 'full') {
          return fail(413, '账号存储空间已满（上限 20 GB），请清理空间后再沉淀')
        }
        const folderId = typeof body.folderId === 'string' ? body.folderId.trim() : ''
        const folder = folderId ? v14.getFolder(folderId) : undefined
        let rawTitle = typeof body.title === 'string' && body.title.trim().length > 0
          ? body.title.trim().slice(0, 80)
          : ''
        if (!rawTitle && deps.generateChatNoteTitle) {
          try {
            const generated = await deps.generateChatNoteTitle({ content, mode })
            if (generated && generated.trim().length > 0) {
              rawTitle = generated.trim().replace(/^["'《「【]+|["'》」】]+$/gu, '').slice(0, 40)
            }
          } catch { /* 模型命名失败时静默回退到正文截取 */ }
        }
        if (!rawTitle) {
          rawTitle = content.replace(/^#+\s*/u, '').replace(/\s+/gu, ' ').slice(0, 36) || '对话沉淀'
        }
        const uniqueTitle = v14.resolveAutoUniqueTitle(rawTitle, folder?.id ?? '')
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
        const linkedArtifactIds = Array.isArray(body.linkedArtifactIds)
          ? body.linkedArtifactIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          : []
        // 自动提取回答中的内嵌 base64 图片（data:image/...）与额外 attachments，按 SHA-256 去重落盘到 artifacts/blobs/
        let processedContent = content
        const storedAssets: Array<{ name: string; file: string; sha256: string; isImage: boolean }> = []
        const storeBlobAsset = async (bytes: Buffer, extRaw: string, displayName: string, isImage: boolean): Promise<string> => {
          const sha = createHash('sha256').update(bytes).digest('hex')
          const ext = extRaw.replace(/^\./u, '').toLowerCase().replace(/[^a-z0-9]/gu, '') || (isImage ? 'png' : 'bin')
          const fileName = `${sha}.${ext}`
          if (deps.artifactsRoot) {
            const dir = join(deps.artifactsRoot, 'blobs', sha.slice(0, 2))
            const dest = join(dir, fileName)
            const exists = await stat(dest).then(() => true, () => false)
            if (!exists) {
              await mkdir(dir, { recursive: true })
              await writeFile(dest, bytes)
            }
          }
          if (!storedAssets.some(a => a.sha256 === sha)) {
            storedAssets.push({ name: displayName, file: fileName, sha256: sha, isImage })
          }
          return `chat-assets/${fileName}`
        }

        if (mode === 'full_reply') {
          // 1) 扫描 Markdown 内嵌 data:image/...;base64,... 图片并替换为永久同源地址
          const dataImgRe = /!\[([^\]]*)\]\(data:image\/([a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)\)/gu
          const matches = [...processedContent.matchAll(dataImgRe)]
          for (const m of matches) {
            const alt = m[1] || '图片'
            const mimeSub = (m[2] ?? 'png').toLowerCase()
            const ext = mimeSub === 'jpeg' ? 'jpg' : mimeSub.includes('svg') ? 'svg' : mimeSub
            const b64 = (m[3] ?? '').replace(/\s+/gu, '')
            try {
              const bytes = Buffer.from(b64, 'base64')
              if (bytes.byteLength > 0 && bytes.byteLength <= 50 * 1024 * 1024) {
                const assetRel = await storeBlobAsset(bytes, ext, `${alt}.${ext}`, true)
                processedContent = processedContent.replace(m[0], `![${alt}](${assetRel})`)
              }
            } catch { /* 忽略非法 base64 片段 */ }
          }

          // 2) 处理随回答一起传入的多张图片/附件（dataUrl / base64 / localPath）
          const rawAttachments = Array.isArray(body.attachments) ? body.attachments : []
          const extraLines: string[] = []
          for (const rawAtt of rawAttachments) {
            if (!rawAtt || typeof rawAtt !== 'object') continue
            const att = rawAtt as { name?: unknown; dataUrl?: unknown; base64?: unknown; mediaType?: unknown; localPath?: unknown }
            const attName = typeof att.name === 'string' && att.name.trim() ? att.name.trim() : '附件'
            let bytes: Buffer | undefined
            let ext = extname(attName).replace(/^\./u, '').toLowerCase()
            const mediaType = typeof att.mediaType === 'string' ? att.mediaType.toLowerCase() : ''
            if (typeof att.dataUrl === 'string' && att.dataUrl.startsWith('data:')) {
              const dm = att.dataUrl.match(/^data:([^;]+);base64,(.+)$/su)
              if (dm) {
                bytes = Buffer.from(dm[2]!.replace(/\s+/gu, ''), 'base64')
                if (!ext) ext = dm[1]!.split('/')[1]?.replace('jpeg', 'jpg') ?? 'bin'
              }
            } else if (typeof att.base64 === 'string' && att.base64.trim()) {
              bytes = Buffer.from(att.base64.replace(/\s+/gu, ''), 'base64')
            } else if (typeof att.localPath === 'string' && att.localPath.trim()) {
              bytes = await readFile(att.localPath.trim()).catch(() => undefined)
              if (!ext) ext = extname(att.localPath.trim()).replace(/^\./u, '').toLowerCase()
            }
            if (!bytes || bytes.byteLength === 0 || bytes.byteLength > 50 * 1024 * 1024) continue
            const isImg = mediaType.startsWith('image/') || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'].includes(ext)
            const assetRel = await storeBlobAsset(bytes, ext || (isImg ? 'png' : 'bin'), attName, isImg)
            extraLines.push(isImg ? `![${attName}](${assetRel})` : `- 📎 [${attName}](${assetRel}?download=1)`)
          }
          if (extraLines.length > 0) {
            processedContent = `${processedContent}\n\n### 随附图片与文件\n\n${extraLines.join('\n\n')}`
          }
        }

        const bases = await provider.listKnowledgeBases()
        const targetBase = bases.find(b => b.name === BASE_MY_MATERIALS) ?? bases[0]
        if (!targetBase) return fail(500, '未找到可用资料库')

        const headerLines: string[] = []
        if (sessionId) headerLines.push(`> 来源对话：\`${sessionId}\`（${mode === 'selection' ? '圈选文字沉淀' : '整条回答沉淀'}）`)
        if (linkedArtifactIds.length > 0) {
          const linkedLabels: string[] = []
          for (const lid of linkedArtifactIds) {
            const linkedEntry = await provider.get(lid).catch(() => undefined)
            linkedLabels.push(linkedEntry ? `《${linkedEntry.title}》（\`${lid}\`）` : `\`${lid}\``)
          }
          headerLines.push(`> 关联生成产物（不重复占容量）：${linkedLabels.join('、')}`)
        }
        const fullBody = headerLines.length > 0 ? `${headerLines.join('\n')}\n\n${processedContent}` : processedContent

        const created = await provider.create(normalizeDraft({
          knowledgeBaseId: targetBase.id,
          group: folder?.path || '对话沉淀',
          title: uniqueTitle,
          body: fullBody,
          type: 'fact',
          tags: ['对话沉淀'],
          scope: { kind: 'global' },
          confidence: 0.95,
          ...(sessionId ? { source: { sessionId, origin: 'chat-note', evidence: 'verified' } } : {}),
        }))
        v14.upsertEntryMeta(created.id, {
          folderId: folder?.id ?? '',
          parseStatus: 'ready',
          parseProgress: 100,
          charCount: content.length,
          sourceKind: 'chat_note',
          chatMessageId: mode === 'full_reply' ? chatMessageId : '',
          linkedArtifactIds,
          updatedBy: '当前账号',
        })
        v14.appendAuditLog({
          entryId: created.id,
          action: 'create_from_chat',
          after: { title: uniqueTitle, mode, sessionId, linkedArtifactIds },
        })
        deps.eventBus?.publish('doc.created', { entryId: created.id, title: uniqueTitle, folderId: folder?.id ?? '', sourceKind: 'chat_note' })
        return ok({
          deduplicated: false,
          entryId: created.id,
          title: uniqueTitle,
          savedAssets: storedAssets.length,
          linkedArtifacts: linkedArtifactIds.length,
          message: '已加入资料库',
        }, 201)
      }

      // 批量打包下载 ZIP（不写回资料库）
      if (method === 'POST' && segments[1] === 'batch-download' && segments.length === 2) {
        const body = await readBody()
        const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === 'string').slice(0, 100) : []
        if (ids.length === 0) return fail(400, 'ids 不能为空')
        const artifactsMap = await loadArtifactsMap(deps.artifactsRoot)
        const zipEntries: Record<string, Uint8Array> = {}
        const usedNames = new Set<string>()
        for (const eid of ids) {
          const entry = await provider.get(eid)
          if (!entry) continue
          const art = artifactsMap.get(eid)
          const linked = await provider.linkedSourcePath(eid)
          let bytes: Uint8Array | undefined
          let name = art?.display || entry.title || `${eid}.md`
          if (linked) {
            bytes = await readFile(linked).catch(() => undefined)
            if (bytes) name = linked.split(/[\\/]/u).pop() ?? name
          }
          if (!bytes && art?.blobPath) {
            bytes = await readFile(art.blobPath).catch(() => undefined)
          }
          if (!bytes) {
            bytes = strToU8(entry.body)
            if (!name.includes('.')) name = `${name}.md`
          }
          const safe = name.replace(/[\\/:*?"<>|]/gu, '_')
          let finalName = safe
          let seq = 1
          while (usedNames.has(finalName.toLowerCase())) {
            const dot = safe.lastIndexOf('.')
            finalName = dot > 0 ? `${safe.slice(0, dot)}(${seq})${safe.slice(dot)}` : `${safe}(${seq})`
            seq += 1
          }
          usedNames.add(finalName.toLowerCase())
          zipEntries[finalName] = new Uint8Array(bytes)
        }
        const zipped = zipSync(zipEntries)
        return {
          status: 200,
          binary: {
            data: zipped,
            contentType: 'application/zip',
            fileName: `dsh-materials-${new Date().toISOString().slice(0, 10)}.zip`,
          },
        }
      }

      // 导出资料清单（CSV / XLSX）
      if (method === 'GET' && segments[1] === 'export' && segments.length === 2) {
        const format = searchParams.get('format') === 'xlsx' ? 'xlsx' : 'csv'
        const archived = searchParams.get('archived') === '1'
        const rows = await queryFilteredV14Docs(deps, searchParams, archived)
        const exportRows = rows.items.map(item => ({
          title: item.title,
          sourceLabel: SOURCE_LABELS[item.sourceKind],
          format: (item.format || 'MD').toUpperCase(),
          sizeLabel: formatBytesLabel(item.sizeBytes),
          folder: item.folderPath || '未分类',
          tags: item.tags.join('、'),
          updatedAt: item.updatedAt.slice(0, 19).replace('T', ' '),
          updatedBy: item.updatedBy,
        }))
        const data = format === 'xlsx' ? v14.buildCatalogXlsx(exportRows) : v14.buildCatalogCsv(exportRows)
        return {
          status: 200,
          binary: {
            data,
            contentType: format === 'xlsx'
              ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
              : 'text/csv; charset=utf-8',
            fileName: `dsh-catalog-${new Date().toISOString().slice(0, 10)}.${format}`,
          },
        }
      }

      // v1.4 增强组合筛选/排序/分页列表接口
      if (method === 'GET' && segments[1] === 'v14' && segments.length === 2) {
        const archived = searchParams.get('archived') === '1'
        return ok(await queryFilteredV14Docs(deps, searchParams, archived))
      }
    }

    // ==================== 4. 单文档扩展端点（引用反查 / 审计日志 / OCR 更正 / 重试解析） ====================
    if (segments[0] === 'docs' && segments[1] && segments.length === 3) {
      const entryId = segments[1]
      const action = segments[2]

      if (action === 'citations' && method === 'GET') {
        return ok(v14.listCitationsForEntry(entryId))
      }
      if (action === 'citations' && method === 'POST') {
        const body = await readBody()
        const rec = v14.recordCitation({
          entryId,
          ...(typeof body.sessionId === 'string' ? { sessionId: body.sessionId } : {}),
          ...(typeof body.messageId === 'string' ? { messageId: body.messageId } : {}),
          ...(typeof body.actor === 'string' ? { actor: body.actor } : {}),
          ...(typeof body.pageNumber === 'number' ? { pageNumber: body.pageNumber } : {}),
          ...(typeof body.paragraphIndex === 'number' ? { paragraphIndex: body.paragraphIndex } : {}),
          ...(typeof body.charStart === 'number' ? { charStart: body.charStart } : {}),
          ...(typeof body.charEnd === 'number' ? { charEnd: body.charEnd } : {}),
          quoteSnapshot: typeof body.quoteSnapshot === 'string' ? body.quoteSnapshot : '',
        })
        deps.eventBus?.publish('doc.cited', { entryId, citationId: rec.id, sessionId: rec.sessionId })
        return ok(rec, 201)
      }
      if (action === 'audit-logs' && method === 'GET') {
        const limit = Number(searchParams.get('limit') ?? 100) || 100
        return ok({ items: v14.listAuditLogs(entryId, limit) })
      }
      if (action === 'ocr-text' && method === 'PUT') {
        const body = await readBody()
        const text = typeof body.text === 'string' ? body.text : ''
        if (!text.trim()) return fail(400, '更正文字不能为空')
        const updated = await provider.updateOcrText(entryId, text)
        deps.eventBus?.publish('doc.updated', { action: 'ocr_correct', entryId: updated.id, version: updated.version })
        return ok({ id: updated.id, version: updated.version, charCount: text.length, updatedAt: updated.updatedAt })
      }
      if (action === 'reparse' && method === 'POST') {
        if (deps.reparseDocument) {
          return ok(await deps.reparseDocument(entryId))
        }
        v14.upsertEntryMeta(entryId, { parseStatus: 'ready', parseProgress: 100, parseError: '', parseStage: '已完成' })
        await provider.rebuildEntryFts(entryId)
        deps.eventBus?.publish('doc.progress', { entryId, parseStatus: 'ready', parseProgress: 100, parseStage: '已完成' })
        return ok({ ok: true, status: 'ready' })
      }
    }
  } catch (err) {
    const status = typeof (err as { status?: unknown })?.status === 'number' ? (err as { status: number }).status : 500
    const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : undefined
    return fail(status, err instanceof Error ? err.message : String(err), code ? { code } : undefined)
  }

  return undefined
}

async function queryFilteredV14Docs(
  deps: V14HttpDeps,
  params: URLSearchParams,
  archived: boolean,
): Promise<{
  items: Array<{
    id: string
    knowledgeBaseId: string
    title: string
    originalFilename: string
    folderId: string
    folderPath: string
    sourceKind: V14SourceKind
    sourceLabel: string
    format: string
    mediaType: string
    sizeBytes: number
    pageCount: number | null
    charCount: number | null
    parseStatus: string
    parseStage: string
    parseProgress: number
    parseError: string
    isOcr: boolean
    ocrQuality: string
    tags: string[]
    citationCount: number
    suggestArchive: boolean
    archived: boolean
    filePath: string
    sourceUrl: string
    sourcePath?: string
    sourceSessionId?: string
    createdAt: string
    updatedAt: string
    updatedBy: string
  }>
  total: number
  page: number
  pageSize: number
}> {
  const { provider } = deps
  const v14 = provider.v14
  const query = params.get('query')?.trim() || undefined
  const folderIdParam = params.get('folderId')?.trim() || ''
  const sourceParam = params.get('source')?.trim() || ''
  const formatParam = params.get('format')?.trim().toLowerCase() || ''
  const tagParam = params.get('tag')?.trim() || ''
  const statusParam = params.get('parseStatus')?.trim() || ''
  const updatedAfter = params.get('updatedAfter')?.trim() || ''
  const updatedBefore = params.get('updatedBefore')?.trim() || ''
  const sortBy = params.get('sortBy')?.trim() || 'updatedAt'
  const sortOrder = params.get('sortOrder') === 'asc' ? 1 : -1
  const page = Math.max(1, Number(params.get('page') ?? 1) || 1)
  const pageSize = Math.max(1, Math.min(200, Number(params.get('pageSize') ?? 50) || 50))

  const rawEntries = provider.listEntriesByStatus(archived ? 'archived' : 'active', query)
  const metaMap = v14.listEntryMetaMap()
  const foldersMap = new Map(v14.listFolders().map(f => [f.id, f]))
  const artifactsMap = await loadArtifactsMap(deps.artifactsRoot)

  const allowedFolderIds = folderIdParam && folderIdParam !== 'uncategorized'
    ? new Set(v14.getFolderDescendantIds(folderIdParam))
    : undefined

  const enriched = rawEntries.map(e => {
    const meta = metaMap.get(e.id)
    const art = artifactsMap.get(e.id)
    const folderId = meta?.folderId ?? ''
    const folder = folderId ? foldersMap.get(folderId) : undefined
    const sourcePath = e.sourcePath || art?.display || undefined
    const format = extOfFileName(sourcePath || e.title) || 'md'
    const sourceKind = inferSourceKind(e.sourceOrigin, meta?.sourceKind)
    const sizeBytes = art && art.size > 0 ? art.size : e.sizeBytes
    const citationCount = v14.listCitationsForEntry(e.id).count
    return {
      id: e.id,
      knowledgeBaseId: e.knowledgeBaseId,
      title: e.title,
      originalFilename: meta?.originalFilename || art?.display || e.title,
      folderId,
      folderPath: folder?.path || (e.group && !['上传文件', '会话产出', '外链文档', '未分组', '默认'].includes(e.group) ? e.group : ''),
      sourceKind,
      sourceLabel: SOURCE_LABELS[sourceKind],
      format,
      mediaType: mediaTypeForV14File(sourcePath || `${e.title}.${format}`),
      sizeBytes,
      pageCount: meta?.pageCount ?? null,
      charCount: meta?.charCount ?? e.body.length,
      parseStatus: meta?.parseStatus ?? 'ready',
      parseStage: meta?.parseStage ?? '',
      parseProgress: meta?.parseProgress ?? 100,
      parseError: meta?.parseError ?? '',
      isOcr: meta?.isOcr ?? false,
      ocrQuality: meta?.ocrQuality ?? '',
      tags: e.tags.filter(t => !['artifact', 'involved', 'upload', 'deliverable', 'reference', 'linked-source'].includes(t)),
      citationCount,
      suggestArchive: !archived && (meta?.suggestArchive ?? false),
      archived,
      filePath: e.sourcePath || art?.blobPath || '',
      sourceUrl: meta?.sourceUrl ?? '',
      ...(sourcePath ? { sourcePath } : {}),
      ...(e.sourceSessionId ? { sourceSessionId: e.sourceSessionId } : {}),
      createdAt: e.createdAt,
      updatedAt: e.updatedAt,
      updatedBy: meta?.updatedBy || (sourceKind === 'generated' ? 'AI 助手' : '当前账号'),
    }
  })

  const filtered = enriched.filter(item => {
    if (folderIdParam === 'uncategorized' && item.folderId !== '') return false
    if (allowedFolderIds && !allowedFolderIds.has(item.folderId)) return false
    if (sourceParam && item.sourceKind !== sourceParam) return false
    if (formatParam && item.format !== formatParam) return false
    if (tagParam && !item.tags.includes(tagParam)) return false
    if (statusParam && item.parseStatus !== statusParam) return false
    if (updatedAfter && item.updatedAt < updatedAfter) return false
    if (updatedBefore && item.updatedAt > updatedBefore) return false
    return true
  })

  filtered.sort((a, b) => {
    let cmp = 0
    if (sortBy === 'title') cmp = a.title.localeCompare(b.title, 'zh-CN')
    else if (sortBy === 'sizeBytes') cmp = a.sizeBytes - b.sizeBytes
    else if (sortBy === 'createdAt') cmp = a.createdAt.localeCompare(b.createdAt)
    else cmp = a.updatedAt.localeCompare(b.updatedAt)
    return cmp !== 0 ? cmp * sortOrder : a.id.localeCompare(b.id)
  })

  const start = (page - 1) * pageSize
  return {
    items: filtered.slice(start, start + pageSize),
    total: filtered.length,
    page,
    pageSize,
  }
}
