import { discardUniverCopy, exportUniverSource, exportUniverTrunk, openUniverEditor, openUniverOfficeCopy } from './univer-bridge.js'
import { GitSyncService } from './git-sync.js'
import { normalizeWritebackFrequency } from './service-settings.js'
import { CloudSyncManager } from './cloud-sync.js'
import { NoteVault } from './notes/vault.js'
import type { Context } from '@deepseek-ai/cordis'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { apply as registerWorklog, type JournalRuntime } from './worklog-runtime.js'
import { ArtifactArchiver } from './artifacts/archive.js'
import { KnowledgeEventBus } from './realtime-events.js'
import { extractPdfDocument, pagesToMarkdown } from './artifacts/pdf-pages.js'
import { extractArtifactContent } from './artifacts/text.js'
import { countPdfPages } from './pdf-parser.js'
import { normalizeDraft } from './domain.js'
import { recognizeDocument, recognizePdf } from './artifacts/ocr.js'
import { structureOcrMarkdown } from './artifacts/ocr-structure.js'
import { createOcrSettingsStore } from './ocr-settings.js'
import { LocalOcrManager } from './local-ocr-manager.js'
import { CiriBridgeManager, type CiriServiceLike } from './ciri-bridge.js'
import { TeamSyncManager } from './team-sync.js'
import { ExternalDocConnectorManager } from './connectors.js'
import {
  BASE_AI_KNOWLEDGE,
  BASE_CIRI_KNOWLEDGE,
  BASE_MY_MATERIALS,
  BASE_SESSION_FILES,
  FOLDER_AI_DAILY,
  FOLDER_WEB_CLIP,
  isAiKnowledgeBaseName,
} from './default-bases.js'
import { scanFolder } from './artifacts/folder-import.js'
import { clipWebPage } from './web-clip.js'
import { TaskStore } from './tasks.js'
import { WikiBuildQueue } from './wiki/build-queue.js'
import { revealLocalPath } from './reveal.js'
import { collectTurnArtifacts, lastAssistantRoute, selectAutoArchiveCandidates } from './artifacts/collect.js'
import { cleanSessionText, collectTurnText, DreamStore, localClock, runDream, type DreamEntry } from './dream.js'
import { createDreamSettingsStore } from './dream-settings.js'
import { createRulesSettingsStore } from './rules-settings.js'
import { setWikiSchemaProvider } from './wiki/ingest.js'
import { assertKnowledgeBrowserRequest, LOCAL_MANAGEMENT_API_PREFIX, registerKnowledgeApi } from './api.js'
import { registerKnowledgeActivityControl } from './activity-control.js'
import { registerWritebackControl } from './writeback/control.js'
import {
  connectionSettingsBase,
  createConnectionProvider,
  loadStoredConnection,
  sameConnection,
  storeConnection,
  validateConnectionSettings,
  type KnowledgeConnectionSettings,
} from './connection.js'
import { Config as ConfigSchema, resolveConfig, type Config as KnowledgeConfig } from './config.js'
import { configOverridesPath, loadConfigOverrides, storeConfigOverrides, type ConfigOverrides } from './config-overrides.js'
import { registerKnowledgeControl, type KnowledgeConnectionUpdate } from './control.js'
import { ExtractionCoordinator , describeExtractionPrompt} from './extraction.js'
import type { ExtractionJobRecord } from './domain.js'
import { LocalKnowledgeProvider } from './local-provider.js'
import { HierarchyIndex } from './hierarchy-index.js'
import { registerRemoteManagementProxy } from './management-proxy.js'
import type { KnowledgeProvider } from './provider.js'
import { KnowledgeProviderRouter } from './provider-router.js'
import { registerKnowledgeCatalog, registerKnowledgeRecall } from './recall.js'
import { KnowledgeHandleCodec } from './retrieval.js'
import { KnowledgeNoteHandleCodec } from './note-reference-handle.js'
import { RemoteKnowledgeProvider, RemoteProviderError } from './remote-provider.js'
import type { RuntimeContextLike } from './runtime.js'
import { loadServiceSettings, serviceSettingsPath, storeServiceSettings, type KnowledgeServiceSettings } from './service-settings.js'
import { registerMinimalKbTools } from './kb-tools.js'
import { createTencentDocsBridge } from './tencent-docs.js'
import { KnowledgeShareStore } from './knowledge-share.js'
import { createKnowledgeTrackingService, KNOWLEDGE_TRACKING_SERVICE } from './tracking.js'
import { createKnowledgeMountManagement, KNOWLEDGE_MOUNT_MANAGEMENT_SERVICE } from './mount-management.js'
import { createNoteRecording } from './note-recording.js'
import { registerKnowledgeWeb } from './web.js'
import { WritebackQueue, WritebackDeferred, type WritebackStatus, type WritebackWork } from './writeback/queue.js'

export const Config = ConfigSchema
export type Config = KnowledgeConfig
export * from './domain.js'
export * from './provider.js'
export * from './notes/domain.js'
export { LocalKnowledgeProvider } from './local-provider.js'
export { RemoteKnowledgeProvider, RemoteProviderError } from './remote-provider.js'

/** Human-readable Cordis plugin name. */
export const name = 'dsh-knowledge'

/** Extraction and native retrieval tools require the corresponding DSH host services. */
export const inject = ['llm', 'tools', 'univer']

/** Mount storage, hybrid retrieval, extraction, and the optional authenticated HTTP API. */
const uploadJobs = new Map<string, { status: 'queued' | 'processing' | 'completed' | 'failed'; name: string; progress: number; result?: unknown; error?: string }>()
export function apply(ctx: Context, config: KnowledgeConfig): void {
  const runtime = ctx as unknown as RuntimeContextLike
  const overridesPath = configOverridesPath(config)
  let configOverrides: ConfigOverrides = {}
  try { configOverrides = loadConfigOverrides(overridesPath) } catch (error) {
    console.warn(`dsh-knowledge: ignored invalid config overrides: ${error instanceof Error ? error.message : String(error)}`)
  }
  const effectiveConfig = ConfigSchema({ ...config, ...configOverrides })
  const resolved = resolveConfig(effectiveConfig)
  /** Long-running, non-blocking work surfaced in the library progress panel (persisted next to the knowledge DB). */
  const taskStore = new TaskStore(
    resolved.databasePath === undefined || resolved.databasePath.trim() === '' || resolved.databasePath === ':memory:'
      ? undefined
      : join(dirname(resolved.databasePath), 'tasks.json'),
  )
  const trustedShareOrigins = [...resolved.trustedShareOrigins]
  const trust = runtime.get('remoteSettingsTrust') as { origins?: readonly string[]; subscribe?(listener: () => void): () => void } | undefined
  if (trust !== undefined) {
    const sync = (): void => {
      const merged = new Set([...resolved.trustedShareOrigins, ...(trust.origins ?? [])])
      trustedShareOrigins.splice(0, trustedShareOrigins.length, ...merged)
    }
    sync()
    if (typeof trust.subscribe === 'function') runtime.effect(() => trust.subscribe!(sync), 'dsh-knowledge: trusted share origin synchronization')
  }
  // rc.2 projects settings from Loader entries; no synthetic namespace is needed.
  // Keep the native generated form hidden because the plugin owns its connection UI.
  runtime.inject?.(['settings'], settingsRuntime => {
    settingsRuntime.effect(() => settingsRuntime.settings!.configure({ auto: false }, ctx.fiber))
  })
  const persistedServicePath = serviceSettingsPath(resolved.connectionPath)
  let publicApiEnabled = resolved.exposeApi
  let clientSettings: KnowledgeServiceSettings = { publicApiEnabled }
  try {
    const storedService = loadServiceSettings(persistedServicePath)
    if (storedService !== undefined) { clientSettings = storedService; publicApiEnabled = storedService.publicApiEnabled }
  } catch (error) {
    runtime.logger.warn(`dsh-knowledge: ignored invalid service settings: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (resolved.backend === 'remote') { publicApiEnabled = false; clientSettings = { ...clientSettings, publicApiEnabled: false } }
  const baseConnection = connectionSettingsBase(resolved)
  let initialConnection = baseConnection
  try {
    const stored = loadStoredConnection(resolved.connectionPath)
    if (stored !== undefined) {
      validateConnectionSettings(stored, publicApiEnabled, resolved.databasePath !== undefined && resolved.databasePath.trim().length > 0)
      initialConnection = stored
    }
  } catch (error) {
    runtime.logger.warn(`dsh-knowledge: ignored invalid stored connection: ${error instanceof Error ? error.message : String(error)}`)
  }
  const managementProvider = resolved.databasePath === undefined || resolved.databasePath.trim().length === 0
    ? undefined
    : new LocalKnowledgeProvider(resolved.databasePath, {
        ocr: {
          enabled: resolved.ocrEnabled,
          baseUrl: resolved.ocrBaseUrl,
          ...(resolved.ocrApiKey === undefined ? {} : { apiKey: resolved.ocrApiKey }),
          model: resolved.ocrModel,
          timeoutMs: resolved.ocrTimeoutMs,
        },
      })
  let boundUniver: Parameters<typeof openUniverEditor>[0] | undefined
  ctx.inject?.(['univer'], scoped => {
    const service = (scoped as unknown as { univer?: Parameters<typeof openUniverEditor>[0] }).univer
    if (service === undefined) return
    boundUniver = service
    ctx.effect(() => () => { if (boundUniver === service) boundUniver = undefined })
  })
  const resolveUniver = (): Parameters<typeof openUniverEditor>[0] | undefined => {
    if (boundUniver !== undefined) return boundUniver
    const context = ctx as unknown as { univer?: unknown; get?(name: string): unknown }
    // Cordis 的 ctx 属性访问必须先声明 inject；没有 inject univer 时直接读
    // ctx.univer 会抛 "cannot get property univer without inject"。这里的
    // 兼容探测必须包在 try/catch 里，服务未加载时按未就绪处理。
    try {
      const direct = context.univer
      if (direct !== undefined) return direct as Parameters<typeof openUniverEditor>[0]
    } catch { /* univer 服务不可用或当前插件未 inject */ }
    try {
      return context.get?.('univer') as Parameters<typeof openUniverEditor>[0] | undefined
    } catch {
      return undefined
    }
  }
  // Office editing copies live inside the session workspace (the Univer Host only
  // authorizes paths there) and are one-shot: exporting removes them again.
  interface OfficeCopy { directory: string; file: string; unitId: string; extension: string; name: string; url: string; sourceKey: string; expiresAt: number }
  const officeCopies = new Map<string, OfficeCopy>()
  // 同一个文件重复点「重试」时复用已有副本，避免每失败一次就泄漏一个句柄。
  const officeCopyBySource = new Map<string, string>()
  const forgetOfficeCopy = (id: string): void => {
    const copy = officeCopies.get(id)
    if (copy === undefined) return
    officeCopies.delete(id)
    if (officeCopyBySource.get(copy.sourceKey) === id) officeCopyBySource.delete(copy.sourceKey)
    void discardUniverCopy(copy.directory).catch(error => {
      runtime.logger.warn(`dsh-knowledge: 清理 Office 编辑副本失败: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
  const pruneOfficeCopies = (): void => {
    const now = Date.now()
    for (const [id, copy] of officeCopies) {
      if (copy.expiresAt <= now) forgetOfficeCopy(id)
    }
  }
  runtime.effect(() => () => {
    for (const id of [...officeCopies.keys()]) forgetOfficeCopy(id)
  }, 'dsh-knowledge.office-copies')
  const gitSync = resolved.databasePath === undefined || resolved.databasePath === ':memory:' || resolved.gitSyncPath === undefined
    ? undefined
    : new GitSyncService({
        root: resolved.gitSyncPath,
        documentsPath: join(dirname(resolved.databasePath), 'documents'),
        ...(resolved.gitRemoteUrl === undefined ? {} : { remoteUrl: resolved.gitRemoteUrl }),
        branch: resolved.gitBranch,
        ...(resolved.gitToken === undefined ? {} : { token: resolved.gitToken }),
        authorName: resolved.gitAuthorName,
        authorEmail: resolved.gitAuthorEmail,
      })
  if (gitSync !== undefined && resolved.gitAutoPush) {
    const timer = setInterval(() => {
      void gitSync.push(`knowledge auto sync ${new Date().toISOString()}`).catch(error => runtime.logger.warn(`dsh-knowledge: git auto push failed: ${error instanceof Error ? error.message : String(error)}`))
    }, resolved.gitPushIntervalMinutes * 60_000)
    timer.unref?.()
  }
  const importGitDocuments = async (): Promise<void> => {
    if (gitSync === undefined || managementProvider === undefined || resolved.gitSyncPath === undefined) return
    const files: string[] = []
    const walk = async (directory: string): Promise<void> => {
      let entries
      try { entries = await readdir(directory, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue
        const path = join(directory, entry.name)
        if (entry.isDirectory()) await walk(path)
        else if (/\.(md|markdown)$/iu.test(entry.name)) files.push(path)
      }
    }
    await walk(join(resolved.gitSyncPath, 'docs'))
    for (const path of files.slice(0, 500)) {
      try { await managementProvider.linkSource({ path, group: 'Git 同步' }) } catch {}
    }
  }
  if (managementProvider !== undefined && resolved.autoArchiveEnabled) {
    const timer = setInterval(() => {
      void managementProvider.archiveDocuments({
        groups: resolved.autoArchiveGroups,
        olderThanDays: resolved.autoArchiveAfterDays,
        limit: 500,
      }).catch(error => runtime.logger.warn(`dsh-knowledge: auto archive failed: ${error instanceof Error ? error.message : String(error)}`))
    }, 6 * 60 * 60 * 1000)
    timer.unref?.()
  }
  const localNoteVault=managementProvider&&resolved.databasePath&&resolved.databasePath!==':memory:' ? new NoteVault(resolved.databasePath+'.note-workspaces/local/vault',{
    all:()=>managementProvider.notes.syncManifest().nodes,
    read:id=>managementProvider.readNote(id),
    readVersion:(id,version)=>managementProvider.readNoteVersion(id,version),
    relocate:(id,name,parent,expected)=>managementProvider.notes.relocate(id,name,parent,expected),
    update:(id,bytes,version)=>managementProvider.updateNoteContent(id,bytes,undefined,version,'外部文件修改'),
    create:(kind,name,parentId,bytes)=>kind==='folder'?managementProvider.createNoteFolder(name,parentId):managementProvider.createNoteDocument(name,parentId,Buffer.from(bytes).toString('utf8')),
  },resolved.databasePath+'.note-workspaces/local/vault-index.json'):undefined
  const cloudSync = managementProvider !== undefined && resolved.databasePath !== undefined && resolved.databasePath !== ':memory:'
    ? new CloudSyncManager({ databasePath: resolved.databasePath, logger: runtime.logger })
    : undefined
  const connectionProvider = (settings: KnowledgeConnectionSettings): { provider: KnowledgeProvider; owned: boolean } => {
    if (settings.backend === 'local' && managementProvider !== undefined) {
      return { provider: managementProvider, owned: false }
    }
    return { provider: createConnectionProvider(resolved, settings, publicApiEnabled), owned: true }
  }
  const initial = connectionProvider(initialConnection)
  const providerRouter = new KnowledgeProviderRouter(initial.provider, { owned: initial.owned })
  const provider: KnowledgeProvider = providerRouter.provider
  // L0/L1 分层索引：文件/文档入库或修改后后台重建，失败按退避重试并持久化任务。
  const hierarchyIndex = managementProvider !== undefined && resolved.databasePath !== undefined && resolved.databasePath !== ':memory:'
    ? new HierarchyIndex({
        root: dirname(resolved.databasePath),
        provider: managementProvider,
        log: message => runtime.logger.info(message),
        // 语义摘要直接用 DSH 原生配置的模型（runtime.llm 的 provider/model 列表），不另配外部模型。
        summarize: async ({ kind, title, lines }) => {
          let route: { provider: string; model: string } | undefined
          try {
            for (const candidate of runtime.llm.listProviders()) {
              const models = await runtime.llm.listModels(candidate.id)
              const first = models[0]
              if (first !== undefined) { route = { provider: candidate.id, model: first.id }; break }
            }
          } catch { return undefined }
          if (route === undefined) return undefined
          const system = kind === 'abstract'
            ? '你是知识库索引编辑。根据给定条目写一句中文摘要（≤120 字），概括这个集合覆盖的主题与用途；只输出摘要正文，不要标题、列表或代码围栏。'
            : '你是知识库索引编辑。根据给定条目写结构化概览：先一句总体概括，再用无序列表逐条归纳（每条≤60字，合并相近主题，最多 10 条）；只输出正文，不要一级标题或代码围栏。'
          const user = `集合：${title}\n条目：\n${lines.slice(0, 40).map((line, index) => `${index + 1}. ${line.slice(0, 400)}`).join('\n')}`
          let text = ''
          try {
            for await (const chunk of runtime.llm.stream({
              provider: route.provider, model: route.model, system,
              messages: [{ id: randomBytes(8).toString('hex'), role: 'user', source: { kind: 'plugin', plugin: 'dsh-knowledge:hierarchy' }, content: [{ type: 'text', text: user }] }],
              temperature: 0.2, maxTokens: 500,
            })) {
              if (chunk.type === 'text-delta' && typeof (chunk as { text?: string }).text === 'string') text += (chunk as { text: string }).text
            }
          } catch { return undefined }
          const trimmed = text.trim()
          return trimmed.length === 0 ? undefined : trimmed.slice(0, 1500)
        },
      })
    : undefined
  if (hierarchyIndex !== undefined && managementProvider !== undefined) {
    managementProvider.hierarchyIndexInstance = hierarchyIndex
    managementProvider.onDocumentsChanged = ids => hierarchyIndex.enqueue(ids)
    void hierarchyIndex.start()
    runtime.effect(() => () => { void hierarchyIndex.stop() })
  }

  let activeConnection = initialConnection
  let connectionChanging = false
  let journalRuntime: JournalRuntime | undefined
  ctx.inject?.(['connection'], journal => {
    const connection = journal.get('connection') as { requestRejection?: unknown } | undefined
    if (typeof connection?.requestRejection !== 'function') return
    const base = resolved.databasePath || resolved.connectionPath
    if (!base) return
    const legacy = join(dirname(dirname(base)), 'worklog', 'worklog.sqlite')
    const databasePath = base === ':memory:' ? ':memory:' : existsSync(legacy) ? legacy : `${base}.worklog.sqlite`
    journalRuntime = registerWorklog(journal, { databasePath, current: () => ({ ...activeConnection, paused: connectionChanging }), onDispose: () => { journalRuntime = undefined } })
  })
  const journalDispatch = (method: string, path: string, data: Record<string, unknown>, query: URLSearchParams): Promise<unknown> => {
    if (!journalRuntime) throw connectionError(503, '中央日报服务尚未就绪')
    return journalRuntime.dispatch(method, path, data, query)
  }
  const journalBrowse = (method: string, path: string, data: Record<string, unknown>, query: URLSearchParams): Promise<unknown> => {
    if (!journalRuntime) throw connectionError(503, '工作日报服务尚未就绪')
    return journalRuntime.browser(method, path, data, query)
  }
  const attachments = runtime.get('attachments') as {
    readFileStream?: (ref: Record<string, unknown>) => AsyncIterable<Uint8Array>
    readImage?: (ref: Record<string, unknown>) => Promise<{ data: Uint8Array; ref?: { mediaType?: string } }>
  } | undefined
  const artifactsRoot = resolved.artifactArchivePath ?? (resolved.databasePath === undefined ? undefined : join(dirname(resolved.databasePath), 'artifacts'))
  const ocrSettings = createOcrSettingsStore(resolved.databasePath, {
    enabled: resolved.ocrEnabled,
    baseUrl: resolved.ocrBaseUrl,
    model: resolved.ocrModel,
    ...(resolved.ocrApiKey === undefined ? {} : { apiKey: resolved.ocrApiKey }),
    timeoutMs: resolved.ocrTimeoutMs,
    maxPages: 20,
  })
  const localOcrManager = new LocalOcrManager({
    dataDir: resolved.databasePath && resolved.databasePath !== ':memory:' ? dirname(resolved.databasePath) : join(process.cwd(), '.dsh-knowledge-ocr'),
    taskStore,
    onConfigured: async (patch) => {
      await ocrSettings.write(patch as never)
    },
    log: message => runtime.logger.info(message),
  })
  void localOcrManager.ensureRapidOcrIfConfigured(ocrSettings.read().model, ocrSettings.read().enabled)
  runtime.effect(() => () => localOcrManager.dispose(), 'dsh-knowledge.local-ocr')

  // Ciri 个人助理桥接（彻底解耦、零强依赖，仅在宿主存在 ciri 服务或配置目录时激活）
  const ciriBridge = managementProvider !== undefined && resolved.databasePath !== undefined && resolved.databasePath !== ':memory:'
    ? new CiriBridgeManager({
        dataDir: dirname(resolved.databasePath),
        provider: managementProvider,
        logger: runtime.logger,
      })
    : undefined
  if (ciriBridge !== undefined) {
    ciriBridge.start()
    runtime.effect(() => () => ciriBridge.dispose(), 'dsh-knowledge.ciri-bridge')
    ctx.inject?.(['ciri'], scoped => {
      const service = (scoped as unknown as { ciri?: CiriServiceLike }).ciri
      if (service === undefined) return
      ciriBridge.attachCiriService(service)
      scoped.effect(() => () => ciriBridge.attachCiriService(undefined))
    })
  }
  const ciriRecallPolicy = ciriBridge === undefined
    ? undefined
    : {
        preferCiri: () => ciriBridge.shouldPreferCiri(),
        ciriBaseName: () => ciriBridge.getSyncedBaseName(),
        ciriBaseId: () => ciriBridge.getSyncedBaseId(),
      }
  // 外链本地文件的 OCR 也遵循设置页（ocr-settings）的实时配置，而不是只认 YAML 默认。
  if (managementProvider !== undefined) {
    managementProvider.ocrConfigProvider = () => {
      const current = ocrSettings.read()
      if (!current.enabled || current.apiKey === undefined) return undefined
      return { enabled: true, baseUrl: current.baseUrl, apiKey: current.apiKey, model: current.model, timeoutMs: current.timeoutMs, maxPages: current.maxPages }
    }
    managementProvider.onDocumentsChanged = ids => hierarchyIndex?.enqueue(ids)
  }

  const eventBus = new KnowledgeEventBus()
  runtime.effect(() => () => eventBus.closeAll(), 'dsh-knowledge.event-bus')

  const artifactArchiver = resolved.artifactArchiveEnabled && resolved.databasePath !== undefined && resolved.databasePath !== ':memory:'
    ? new ArtifactArchiver({        root: resolved.artifactArchivePath ?? join(dirname(resolved.databasePath), 'artifacts'),
        provider,
        baseName: resolved.artifactArchiveBaseName,
        extensions: resolved.artifactArchiveExtensions,
        excludePatterns: resolved.artifactArchiveExclude,
        maxFileBytes: resolved.artifactArchiveMaxFileBytes,
        maxContentChars: resolved.artifactArchiveMaxChars,
        storeContent: true,
        maxEntries: 20_000,
        autoMount: resolved.artifactArchiveAutoMount,
        paperEnabled: false,
        paperBaseName: BASE_MY_MATERIALS,
        ...(attachments === undefined ? {} : {
          resolveUpload: async (upload) => {
            try {
              // Stop reading as soon as the file exceeds the archive limit: an
              // unbounded attachment stream must never be fully buffered.
              const limit = resolved.artifactArchiveMaxFileBytes
              if (upload.kind === 'image' && attachments.readImage !== undefined) {
                const image = await attachments.readImage(upload.ref)
                if (image.data.byteLength > limit) return undefined
                const mediaType = image.ref?.mediaType ?? upload.mediaType
                return { name: upload.name, bytes: Buffer.from(image.data), ...mediaType === undefined ? {} : { mediaType } }
              }
              if (attachments.readFileStream !== undefined) {
                const chunks: Buffer[] = []
                let size = 0
                for await (const chunk of attachments.readFileStream(upload.ref)) {
                  const buffer = Buffer.from(chunk)
                  size += buffer.byteLength
                  if (size > limit) return undefined
                  chunks.push(buffer)
                }
                return { name: upload.name, bytes: Buffer.concat(chunks), ...upload.mediaType === undefined ? {} : { mediaType: upload.mediaType } }
              }
            } catch (error) {
              runtime.logger.warn(`dsh-knowledge: 无法读取归档附件 ${upload.name}: ${error instanceof Error ? error.message : String(error)}`)
            }
            return undefined
          },
        }),
        ocrImage: async (bytes: Buffer, mediaType: string, signal?: AbortSignal, pages?: readonly number[]) => {
          const settings = ocrSettings.read()
          if (!settings.enabled || settings.apiKey === undefined) return undefined
          const options = {
            baseUrl: settings.baseUrl,
            apiKey: settings.apiKey,
            model: settings.model,
            timeoutMs: settings.timeoutMs,
            maxPages: settings.maxPages,
          }
          return mediaType === 'application/pdf'
            ? recognizePdf(bytes, options, signal, pages)
            : recognizeDocument(bytes, mediaType, options, signal)
        },
        structureOcr: async (input: { title: string; sourceFileName: string; rawText: string }) => {
          const route = await resolveWikiDefaultRoute().catch(() => undefined)
          const callModel = route
            ? async (request: { system: string; user: string; maxTokens: number }): Promise<string> => {
                let out = ''
                for await (const chunk of runtime.llm.stream({
                  provider: route.provider,
                  model: route.model,
                  system: request.system,
                  messages: [{ id: randomBytes(8).toString('hex'), role: 'user', content: [{ type: 'text', text: request.user }], source: { kind: 'plugin', plugin: 'dsh-knowledge:ocr-structure' } }],
                  maxTokens: request.maxTokens,
                  temperature: 0,
                })) {
                  if (chunk.type === 'text-delta' && typeof (chunk as { text?: string }).text === 'string') out += (chunk as { text: string }).text
                }
                return out
              }
            : undefined
          return structureOcrMarkdown({
            title: input.title,
            sourceFileName: input.sourceFileName,
            rawText: input.rawText,
            ...(callModel ? { callModel } : {}),
          })
        },
        onArchived: event => {
          eventBus.publish(event.action === 'updated' ? 'doc.updated' : 'doc.created', {
            entryId: event.documentId,
            title: event.title,
            action: event.action,
            sessionId: event.sessionId,
          })
        },
        logger: runtime.logger,
      })
    : undefined
  // Recognition jobs left by a previous process are resumed from the manifest
  // they were written to, so an upload never loses its text silently.
  if (artifactArchiver !== undefined) void artifactArchiver.resumeRecognition?.().catch(() => undefined)

  // 用户自定义抽取规则：写在设置页，注入抽取提示词。
  const rulesSettings = createRulesSettingsStore(resolved.databasePath)
  /** 把当前 Wiki Schema 落到 <knowledgeDir>/wiki/schema.md，便于直接查看与 git 管理。 */
  const writeWikiSchemaFile = (): void => {
    if (resolved.databasePath === undefined || resolved.databasePath === ':memory:') return
    try {
      const dir = join(dirname(resolved.databasePath), 'wiki')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'schema.md'), rulesSettings.read().wikiSchema, 'utf8')
    } catch { /* best effort */ }
  }
  setWikiSchemaProvider(() => rulesSettings.read().wikiSchema)
  writeWikiSchemaFile()

  const coordinator = new ExtractionCoordinator(runtime, provider, resolved, () => (
    clientSettings.writebackProvider && clientSettings.writebackModel
      ? { provider: clientSettings.writebackProvider, model: clientSettings.writebackModel }
      : undefined
  ), () => rulesSettings.read().rules)
  const writebackStatuses = new Map<string, WritebackStatus>()
  const writebackSources = new Map<string, WritebackWork>()
  const destination = (): string => activeConnection.backend === 'local' ? `local:${resolved.databasePath}` : `remote:${activeConnection.remoteUrl}`
  const writebackQueue = resolved.extractionEnabled ? new WritebackQueue(resolved.writebackQueuePath!, async (work, checkpoint, signal) => {
    if (connectionChanging) throw new WritebackDeferred('知识库连接正在切换，等待稳定后回写')
    if (work.destination !== destination()) throw new Error('知识库连接已切换，旧回写仍绑定原目标；请恢复原连接后重试')
    const existing = await provider.extractionJob(work.snapshot.sourceKey, signal)
    if (existing?.status === 'completed') return statusFromExtractionJob(existing, false)
    if (existing?.status === 'failed' && existing.attempts >= 3) await provider.resetExtraction(work.snapshot.sourceKey, signal)
    const result = await coordinator.runSnapshot(work.snapshot, signal, checkpoint)
    if (result.status !== 'duplicate') return statusFromExtractionResult(result)
    const job = await provider.extractionJob(work.snapshot.sourceKey, signal)
    if (job?.status === 'completed') return statusFromExtractionJob(job, false)
    if (job?.status === 'running') throw new WritebackDeferred('上一次远端回写租约尚未释放，等待恢复')
    throw new Error(job?.lastError ?? '未能确认远端回写状态，请重试')
  }, message => runtime.logger.warn(message), () => ({everyTurns:clientSettings.extractionEveryTurns??1,idleSeconds:clientSettings.extractionIdleSeconds??180,maxChars:resolved.extractionMaxInputChars})) : undefined
  // 每日整理（dream）：只收会话文本，晚间合并成一篇精简 Markdown。
  const dreamStore = resolved.databasePath === undefined || resolved.databasePath === ':memory:'
    ? undefined
    : new DreamStore(dirname(resolved.databasePath))
  const dreamSettingsStore = createDreamSettingsStore(resolved.databasePath, {
    enabled: resolved.dreamEnabled,
    time: resolved.dreamTime,
    timeZone: resolved.dreamTimeZone,
    baseName: resolved.dreamBaseName,
    maxInputChars: resolved.dreamMaxInputChars,
    retentionDays: resolved.dreamRetentionDays,
  })
  const dreamSettings = () => dreamSettingsStore.read()
  /** 实时读取 DSH 主会话默认模型（agentDefaultModel 服务），与你在 DSH 主界面的默认模型配置 100% 保持一致。 */
  const resolveHostDefaultModel = (): { provider: string; model: string } | undefined => {
    try {
      const svc = runtime.get('agentDefaultModel') as { currentSelection?(): { provider?: string; model?: string } } | undefined
      const sel = svc?.currentSelection?.()
      if (sel && typeof sel.provider === 'string' && sel.provider.trim() && typeof sel.model === 'string' && sel.model.trim()) {
        return { provider: sel.provider.trim(), model: sel.model.trim() }
      }
    } catch { /* ignore */ }
    return undefined
  }
  const dreamRoute = async (): Promise<{ provider: string; model: string } | undefined> => {
    const configuredProvider = resolved.dreamProvider || clientSettings.writebackProvider
    const configuredModel = resolved.dreamModel || clientSettings.writebackModel
    if (configuredProvider && configuredModel) return { provider: configuredProvider, model: configuredModel }
    const hostDefault = resolveHostDefaultModel()
    if (hostDefault !== undefined) return hostDefault
    if (lastMainSessionRoute !== undefined) return lastMainSessionRoute
    try {
      const providers = runtime.llm.listProviders()
      for (const candidate of providers) {
        const models = await runtime.llm.listModels(candidate.id)
        const first = models[0]
        if (first !== undefined) return { provider: candidate.id, model: first.id }
      }
    } catch (error) {
      runtime.logger.warn(`dsh-knowledge: 无法解析每日整理模型: ${error instanceof Error ? error.message : String(error)}`)
    }
    return undefined
  }
  // 默认精简为明确职责的知识库：
  // 1) 会话文件（DSH 会话中生成的制品）
  // 2) 我的资料（用户上传的文件 + 网页抓取 + 论文归档）
  // 注：AI 知识库仅在开启「自动入库」时使用；「我的收藏」在点击收藏按钮时按需创建。
  const ensureDefaultBases = async (): Promise<void> => {
    try {
      const existing = await provider.listKnowledgeBases()
      const defaults: Array<{ name: string; description: string }> = [
        { name: BASE_SESSION_FILES, description: '用户在 DSH 会话中生成与产出的文件（按 会话产出/<类型> 分层）' },
        { name: BASE_MY_MATERIALS, description: '用户上传的文档、论文与网页抓取资料（按 上传文件 / 网页抓取 分层）' },
      ]
      for (const item of defaults) {
        if (!existing.some(base => base.name === item.name)) {
          await provider.createKnowledgeBase({
            name: item.name,
            description: item.description,
            defaultTags: [],
            extractionInstructions: '',
            writebackPolicy: 'conservative',
          })
        }
      }
    } catch (error) { runtime.logger.warn(`dsh-knowledge: 创建默认知识库失败: ${error instanceof Error ? error.message : String(error)}`) }
  }
  // 三层结构示例：启动时把随包附带的示例写入 <knowledgeDir>/wiki/schema.example.md。
  try {
    if (resolved.databasePath !== undefined && resolved.databasePath !== ':memory:') {
      const wikiDir = join(dirname(resolved.databasePath), 'wiki')
      mkdirSync(wikiDir, { recursive: true })
      const example = readFileSync(new URL('../docs/three-layer-example.md', import.meta.url), 'utf8')
      writeFileSync(join(wikiDir, 'schema.example.md'), example, 'utf8')
    }
  } catch { /* example is optional */ }
  void ensureDefaultBases()

  // ---- 自动 Wiki：任何入库（上传、网页、AI 写入、每日整理）完成后，后台把新版本编译成 Wiki 页 ----
  const wikiAuto = new Map<string, { version: number; failedAt?: number }>()
  const wikiAutoFile = resolved.databasePath === undefined || resolved.databasePath === ':memory:' ? undefined : join(dirname(resolved.databasePath), 'wiki-auto.json')
  if (wikiAutoFile !== undefined) {
    try {
      const parsed = JSON.parse(readFileSync(wikiAutoFile, 'utf8')) as Record<string, { version?: unknown } | number>
      for (const [id, value] of Object.entries(parsed)) {
        const version = typeof value === 'number' ? value : (typeof value?.version === 'number' ? value.version : undefined)
        if (version !== undefined) wikiAuto.set(id, { version })
      }
    } catch { /* first run */ }
  }
  const saveWikiAuto = (): void => {
    if (wikiAutoFile === undefined) return
    try {
      writeFileSync(wikiAutoFile, JSON.stringify(Object.fromEntries([...wikiAuto].filter(([, v]) => v.failedAt === undefined).map(([id, v]) => [id, { version: v.version }])), null, 2))
    } catch { /* best effort */ }
  }
  let wikiCompiling = false
  const compilePendingWiki = async (): Promise<void> => {
    // 自动 Wiki 总开关：设置页关闭「自动 Wiki 编译」后，旧的后台补编译路径也必须停止。
    if (!rulesSettings.read().autoBuildWiki) return
    if (wikiCompiling || provider.buildWikiForEntry === undefined) return
    const route = await dreamRoute()
    if (route === undefined) return
    let entries: Array<{ id: string; version: number; body: string }> = []
    try { entries = (await provider.list({ status: 'active', limit: 200 })).items } catch { return }
    const now = Date.now()
    const pending = entries.filter(entry => {
      const record = wikiAuto.get(entry.id)
      if (record !== undefined && record.failedAt !== undefined && now - record.failedAt < 5 * 60_000) return false
      if (record !== undefined && record.version >= entry.version && record.failedAt === undefined) return false
      return entry.body.trim().length > 0
    })
    if (pending.length === 0) return
    wikiCompiling = true
    const callModel = async (request: { system: string; user: string; maxTokens: number }): Promise<string> => {
      let text = ''
      for await (const chunk of runtime.llm.stream({
        provider: route.provider, model: route.model, system: request.system,
        messages: [{ id: randomBytes(8).toString('hex'), role: 'user', source: { kind: 'plugin', plugin: 'dsh-knowledge:wiki-auto' }, content: [{ type: 'text', text: request.user }] }],
        maxTokens: request.maxTokens, temperature: 0,
      })) {
        if (chunk.type === 'text-delta' && typeof (chunk as { text?: string }).text === 'string') text += (chunk as { text: string }).text
      }
      return text
    }
    let compiledAny = false
    try {
      for (const entry of pending.slice(0, 3)) {
        try {
          const result = await provider.buildWikiForEntry(entry.id, { callModel, maxPages: 6, budgetTokens: 8000 })
          if (result.status === 'done' || result.status === 'partial') {
            wikiAuto.set(entry.id, { version: entry.version })
            compiledAny = true
            saveWikiAuto()
          } else {
            wikiAuto.set(entry.id, { version: wikiAuto.get(entry.id)?.version ?? 0, failedAt: Date.now() })
          }
        } catch (error) {
          wikiAuto.set(entry.id, { version: wikiAuto.get(entry.id)?.version ?? 0, failedAt: Date.now() })
          runtime.logger.warn(`dsh-knowledge: 自动 Wiki 编译失败（${entry.id}）: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (compiledAny && provider.buildWikiEntities !== undefined) {
        try {
          await provider.buildWikiEntities({ callModel, limit: 4 })
          runtime.logger.info('dsh-knowledge: 实体页编译完成')
        } catch (error) {
          runtime.logger.warn(`dsh-knowledge: 实体页编译失败: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } finally { wikiCompiling = false }
  }
  if (provider.buildWikiForEntry !== undefined && (resolved as unknown as { wikiAutoEnabled?: boolean }).wikiAutoEnabled === true) {
    const wikiTimer = setInterval(() => { void compilePendingWiki() }, 30_000)
    wikiTimer.unref?.()
    runtime.effect(() => () => clearInterval(wikiTimer))
    void compilePendingWiki()
  }

  const dreamPublish = async (input: { title: string; day: string; body: string }): Promise<string> => {
    const bases = await provider.listKnowledgeBases()
    const wantedName = dreamSettings().baseName.trim() || BASE_AI_KNOWLEDGE
    let base = bases.find(item => item.name === wantedName)
      ?? (isAiKnowledgeBaseName(wantedName) ? bases.find(item => isAiKnowledgeBaseName(item.name)) : undefined)
    base ??= await provider.createKnowledgeBase({
      name: wantedName,
      description: '自动抽取与每日整理沉淀给 AI 检索的知识（按 每日整理 / 会话抽取 分层）。',
      defaultTags: ['每日整理'],
      extractionInstructions: '合并同一天的多次会话；只保留事实、决定与未决问题。',
      writebackPolicy: 'conservative',
    })
    const index = await provider.listDocumentIndex({ knowledgeBaseIds: [base.id], query: input.title, limit: 20 })
    const existing = index.items.find(item => item.title === input.title)
    const draft = {
      knowledgeBaseId: base.id,
      group: FOLDER_AI_DAILY,
      title: input.title,
      body: input.body,
      type: 'fact' as const,
      tags: ['每日整理', input.day],
      scope: { kind: 'global' as const },
      confidence: 0.9,
    }
    if (existing === undefined) {
      const created = await provider.create(draft)
      return created.id
    }
    const current = await provider.get(existing.id)
    const updated = await provider.update(existing.id, draft, undefined, current?.version)
    return updated.id
  }
  let dreamRunning = false
  const runDreamNow = async (force = false, scope: { day?: string; all?: boolean } = {}): Promise<unknown> => {
    if (dreamStore === undefined) throw Object.assign(new Error('当前知识库没有可写的本地目录'), { status: 409 })
    if (dreamRunning) throw Object.assign(new Error('每日整理正在运行'), { status: 409 })
    dreamRunning = true
    try {
      const route = await dreamRoute()
      if (route === undefined) throw Object.assign(new Error('没有可用的模型路由，无法生成每日整理'), { status: 409 })
      return await runDream({
        store: dreamStore,
        settings: dreamSettings(),
        now: () => Date.now(),
        async complete({ system, user }) {
          let text = ''
          for await (const chunk of runtime.llm.stream({
            provider: route.provider,
            model: route.model,
            system,
            messages: [{ id: randomBytes(8).toString('hex'), role: 'user', source: { kind: 'plugin', plugin: 'dsh-knowledge:dream' }, content: [{ type: 'text', text: user }] }],
            temperature: 0.2,
            maxTokens: 4096,
          })) {
            if (chunk.type === 'text-delta' && typeof (chunk as { text?: string }).text === 'string') text += (chunk as { text: string }).text
          }
          return text
        },
        publish: dreamPublish,
        collectTodayKnowledge: async () => {
          const settings = dreamSettings()
          const day = localClock(Date.now(), settings.timeZone).day
          const bases = await provider.listKnowledgeBases()
          const aiBases = bases.filter(base => /AI\s*知识库/u.test(base.name))
          const merged = await dreamStore?.consolidated().catch(() => ({} as Record<string, string>)) ?? {}
          const items: Array<{ id: string; updatedAt: string; title: string; body: string; group?: string }> = []
          for (const base of aiBases) {
            const documents = await provider.listDocuments(base.id).catch(() => [])
            for (const document of documents) {
              const updated = new Date(document.updatedAt).getTime()
              if (!Number.isFinite(updated) || localClock(updated, settings.timeZone).day !== day) continue
              if (merged[document.id] === document.updatedAt) continue
              items.push({ id: document.id, updatedAt: document.updatedAt, title: document.title, body: document.content.slice(0, 800), ...document.group === undefined ? {} : { group: document.group } })
            }
          }
          return items.slice(0, 20)
        },
        markConsolidated: async (items: Array<{ id: string; updatedAt: string }>) => {
          if (dreamStore === undefined) return
          await dreamStore.recordConsolidated(items)
        },
        onConsolidated: async ({ day, summary }) => {
          const ov = managementProvider?.openVikingAdapter()
          if (ov === undefined || !ov.isEnabled()) return
          const committed = await ov.commitSessionMemory({
            sessionId: `dream:${day}`,
            messages: [
              { role: 'user', content: `请沉淀 ${day} 的工作与对话每日整理摘要为长期记忆。` },
              { role: 'assistant', content: summary.slice(0, 8000) },
            ],
          })
          if (committed) runtime.logger.info(`dsh-knowledge: 已将每日整理 ${day} 提交至 OpenViking Session Commit`)
        },
        log: message => runtime.logger.info(message),
      }, force, scope)
    } finally {
      dreamRunning = false
    }
  }
  if (dreamStore !== undefined) {
    const store = dreamStore
    const tick = (): void => {
      void (async () => {
        const settings = dreamSettings()
        if (!settings.enabled) return
        // 「AI 自动入库」关闭时不自动整理（包括漏日补整理）；手动「立即整理」不受影响。
        if (!rulesSettings.read().autoIngest) return
        const now = Date.now()
        const { day, minutes } = localClock(now, settings.timeZone)
        const state = await store.state()
        const done = new Set(state.doneDays ?? [])
        const [hour = '23', minute = '30'] = settings.time.split(':')
        const dueAt = Number(hour) * 60 + Number(minute)
        const today = state.lastRunDay !== day && !done.has(day) && minutes >= dueAt
        // 漏掉的日期（例如当晚 DSH 没开）在下次启动后补整理，一天一篇。
        // doneDays 是唯一权威的完成标记：即使旧状态里 lastRunDay 被误写（空运行/早期版本），
        // 只要当天没真正产出整理，也会在下次触发时补上。
        const days = await store.days()
        const missing = days.filter(d => d < day && !done.has(d)).sort().slice(-3)
        if (!today && missing.length === 0) return
        for (const missed of missing) {
          await runDreamNow(false, { day: missed }).catch(error => runtime.logger.warn(`dsh-knowledge: 补整理 ${missed} 失败: ${error instanceof Error ? error.message : String(error)}`))
        }
        if (today && rulesSettings.read().autoIngest) await runDreamNow().catch(error => runtime.logger.warn(`dsh-knowledge: 每日整理失败: ${error instanceof Error ? error.message : String(error)}`))
      })().catch(() => {})
    }

    const timer = setInterval(tick, 60_000)
    timer.unref?.()
    runtime.effect(() => () => clearInterval(timer))
    runtime.on('agent/turn-stopping', ({ agent, turn }) => {
      if (!dreamSettings().enabled) return
      try {
        const events = typeof agent.session.snapshotEvents === 'function' ? agent.session.snapshotEvents() : []
        const text = collectTurnText(events, turn)
        if (text.user.length === 0 && text.assistant.length === 0) return
        const at = Date.now()
        const entry: DreamEntry = {
          day: localClock(at, dreamSettings().timeZone).day,
          sessionId: String(agent.session.id),
          turn,
          user: cleanSessionText(text.user, 4000),
          assistant: cleanSessionText(text.assistant, 6000),
          at,
          ...(agent.session.header.cwd === undefined ? {} : { projectId: agent.session.header.cwd }),
        }
        void store.append(entry).catch(error => runtime.logger.warn(`dsh-knowledge: 记录每日整理条目失败: ${error instanceof Error ? error.message : String(error)}`))
      } catch (error) {
        runtime.logger.warn(`dsh-knowledge: 读取会话文本失败: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }
  // 记录 DSH 主会话最近使用的模型路由，供 Wiki 后台编译默认复用
  let lastMainSessionRoute: { provider: string; model: string } | undefined
  runtime.on('agent/turn-stopping', ({ agent }) => {
    try {
      const events = typeof agent.session.snapshotEvents === 'function' ? agent.session.snapshotEvents() : []
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i] as { type?: string; data?: { source?: { provider?: unknown; model?: unknown } } } | undefined
        if (ev?.type !== 'assistant/message') continue
        const p = ev.data?.source?.provider
        const m = ev.data?.source?.model
        if (typeof p === 'string' && p.length > 0 && typeof m === 'string' && m.length > 0) {
          lastMainSessionRoute = { provider: p, model: m }
          break
        }
      }
    } catch { /* ignore */ }
  })
  const resolveWikiDefaultRoute = async (): Promise<{ provider: string; model: string } | undefined> => {
    const saved = rulesSettings.read()
    const explicitWiki = saved.featureRoutes.wiki
    if (explicitWiki && explicitWiki.provider.length > 0 && explicitWiki.model.length > 0) {
      return explicitWiki
    }
    if (saved.wikiProvider.length > 0 && saved.wikiModel.length > 0) {
      return { provider: saved.wikiProvider, model: saved.wikiModel }
    }
    const hostDefault = resolveHostDefaultModel()
    if (hostDefault !== undefined) return hostDefault
    if (lastMainSessionRoute !== undefined) return lastMainSessionRoute
    return dreamRoute()
  }

  // 团队同步（Git / Gitee / 云盘）与团队自动整理（日/月/区间 + 手动触发）
  const teamSyncManager = managementProvider !== undefined && resolved.databasePath !== undefined && resolved.databasePath !== ':memory:'
    ? new TeamSyncManager({
        dataDir: dirname(resolved.databasePath),
        artifactsRoot: resolved.artifactArchivePath ?? join(dirname(resolved.databasePath), 'artifacts'),
        provider: managementProvider,
        completeModel: async ({ system, user }) => {
          const route = await resolveWikiDefaultRoute().catch(() => undefined)
          if (!route) return ''
          let text = ''
          for await (const chunk of runtime.llm.stream({
            provider: route.provider,
            model: route.model,
            system,
            messages: [{ id: randomBytes(8).toString('hex'), role: 'user', source: { kind: 'plugin', plugin: 'dsh-knowledge:team-digest' }, content: [{ type: 'text', text: user }] }],
            temperature: 0.2,
            maxTokens: 4096,
          })) {
            if (chunk.type === 'text-delta' && typeof (chunk as { text?: string }).text === 'string') text += (chunk as { text: string }).text
          }
          return text
        },
        logger: runtime.logger,
      })
    : undefined
  if (teamSyncManager !== undefined) {
    teamSyncManager.start()
    runtime.effect(() => () => teamSyncManager.dispose(), 'dsh-knowledge.team-sync')
  }

  // 统一外部文档连接器（腾讯文档 / 飞书文档 / Notion / 金山文档）
  const externalConnectors = managementProvider !== undefined
    ? new ExternalDocConnectorManager({
        runtime,
        provider: managementProvider,
        fetchPublicFallback: async (url, signal) => {
          const response = await fetch(url, {
            headers: { 'user-agent': 'Mozilla/5.0 (compatible; DSH-Knowledge/1.0)' },
            signal: signal ?? AbortSignal.timeout(15_000),
          })
          if (!response.ok) return undefined
          const html = await response.text()
          const title = (html.match(/<title[^>]*>([^<]+)<\/title>/iu)?.[1] ?? '').trim()
          const text = html
            .replace(/<script[\s\S]*?<\/script>/giu, ' ')
            .replace(/<style[\s\S]*?<\/style>/giu, ' ')
            .replace(/<[^>]+>/gu, ' ')
            .replace(/\s+/gu, ' ')
            .trim()
          return text.length > 80 ? { title, body: text } : undefined
        },
      })
    : undefined

  // OpenViking 轮次结束长期记忆自动沉淀（仅在 OPENVIKING_URL 启用时后台异步触发，100% fail-open）
  runtime.on('agent/turn-stopping', ({ agent, turn }) => {
    const ov = managementProvider?.openVikingAdapter()
    if (ov === undefined || !ov.isEnabled()) return
    try {
      const events = typeof agent.session.snapshotEvents === 'function' ? agent.session.snapshotEvents() : []
      const text = collectTurnText(events, turn)
      const userText = cleanSessionText(text.user, 4000)
      const assistantText = cleanSessionText(text.assistant, 6000)
      if (userText.length === 0 && assistantText.length === 0) return
      const messages = [
        ...(userText.length > 0 ? [{ role: 'user', content: userText }] : []),
        ...(assistantText.length > 0 ? [{ role: 'assistant', content: assistantText }] : []),
      ]
      void ov.commitSessionMemory({ sessionId: String(agent.session.id), messages }).catch(() => {})
    } catch {
      // 忽略异常，绝不阻塞 DSH 轮次结束
    }
  })

  // Wiki 持久化多并发编译队列（落盘防崩溃 + 默认 3 并发 + 3 次重试 + 实时同步到左侧「后台任务」面板）
  const wikiBuildQueue = managementProvider === undefined
    ? undefined
    : new WikiBuildQueue({
        ...(resolved.databasePath && resolved.databasePath !== ':memory:' ? { persistDir: dirname(resolved.databasePath) } : {}),
        taskStore,
        concurrency: rulesSettings.read().wikiConcurrency,
        log: message => runtime.logger.info(message),
        runner: async ({ item, signal, onProgress }) => {
          onProgress(0.2, `正在调用 ${item.provider}/${item.model} 编译「${item.title}」…`)
          const callModel = async (request: { system: string; user: string; maxTokens: number }): Promise<string> => {
            let text = ''
            for await (const chunk of runtime.llm.stream({
              provider: item.provider,
              model: item.model,
              system: request.system,
              messages: [{ id: randomBytes(8).toString('hex'), role: 'user', content: [{ type: 'text', text: request.user }], source: { kind: 'plugin', plugin: 'dsh-knowledge:wiki-queue' } }],
              maxTokens: request.maxTokens,
              temperature: 0,
              signal,
            })) {
              if (chunk.type === 'text-delta' && typeof (chunk as { text?: string }).text === 'string') text += (chunk as { text: string }).text
            }
            return text
          }
          const versionBefore = (await managementProvider.get(item.entryId).catch(() => undefined))?.version
          const res = await managementProvider.buildWikiForEntry(
            item.entryId,
            {
              callModel,
              mode: item.mode,
              ...(item.maxPages === undefined ? {} : { maxPages: item.maxPages }),
              ...(item.budgetTokens === undefined ? {} : { budgetTokens: item.budgetTokens }),
            },
            signal,
          )
          if ((res.status === 'done' || res.status === 'partial') && versionBefore !== undefined) {
            // 记录队列已经编译过的条目版本；自动补编译扫描据此避免重复烧 Token。
            wikiAuto.set(item.entryId, { version: versionBefore })
            saveWikiAuto()
          }
          onProgress(0.95, '已写入 Wiki 页面与索引')
          eventBus.publish('wiki.updated', { entryId: item.entryId, title: item.title, status: res.status })
          return res
        },
      })
  let reconcileAutoWiki: (() => Promise<void>) | undefined
  if (wikiBuildQueue !== undefined) {
    runtime.effect(() => () => wikiBuildQueue.stop(), 'dsh-knowledge.wiki-build-queue')
    // 文档增/删/改全链路自动同步 Wiki（新增/修改送入编译队列；删除/归档自动清理孤立 Wiki 页）
    if (managementProvider !== undefined) {
      managementProvider.onDocumentsChanged = ids => {
        hierarchyIndex?.enqueue(ids)
      }
      managementProvider.onEntryMutated = event => {
        if (!rulesSettings.read().autoBuildWiki) return
        if (event.kind === 'delete' || event.kind === 'archive') {
          void managementProvider.pruneWikiForRemovedEntry(event.entryId, event.knowledgeBaseId).catch(() => undefined)
          return
        }
        void (async () => {
          const route = await resolveWikiDefaultRoute().catch(() => undefined)
          if (!route) return
          const entry = await managementProvider.get(event.entryId).catch(() => undefined)
          if (!entry || entry.status !== 'active') return
          if (entry.body.trim().length < 60) return
          wikiBuildQueue.enqueue({
            entryId: entry.id,
            kbId: entry.knowledgeBaseId,
            title: entry.title,
            provider: route.provider,
            model: route.model,
            mode: 'cot',
          })
        })()
      }
    }
    // 事件回调可能因重启/切换连接丢失；周期对账 + 开启自动 Wiki 时立即补扫，
    // 把“已更新但未编译成功”的近期条目重新入队。队列的 pending/running 会去重。
    let reconcilingWiki = false
    reconcileAutoWiki = async (): Promise<void> => {
      if (managementProvider === undefined || reconcilingWiki) return
      if (!rulesSettings.read().autoBuildWiki) return
      reconcilingWiki = true
      try {
        const route = await resolveWikiDefaultRoute().catch(() => undefined)
        if (route === undefined) return
        const now = Date.now()
        const queueItems = wikiBuildQueue.list()
        const queuedOrActive = new Set(queueItems.filter(item => item.status === 'pending' || item.status === 'running').map(item => item.entryId))
        const recentlyFailed = new Set(queueItems.filter(item => item.status === 'failed' && now - item.updatedAt < 10 * 60_000).map(item => item.entryId))
        // 队列历史里已经成功编译过、且编译时间晚于条目最后更新时间：跳过，避免老条目被重复编译。
        const lastBuiltAt = new Map<string, number>()
        for (const item of queueItems) {
          if (item.status !== 'done') continue
          const previous = lastBuiltAt.get(item.entryId) ?? 0
          if (item.updatedAt > previous) lastBuiltAt.set(item.entryId, item.updatedAt)
        }
        // 定期全量扫描（分页，最多 500 条），不再只看最近 7 天；旧条目/换机后的条目也会自动补编。
        const entries: Array<{ id: string; version: number; title: string; body: string; knowledgeBaseId: string; updatedAt: string }> = []
        let cursor: string | undefined
        for (let page = 0; page < 5; page += 1) {
          const listed = await managementProvider.list({ status: 'active', limit: 100, ...(cursor === undefined ? {} : { cursor }) })
          entries.push(...listed.items as Array<{ id: string; version: number; title: string; body: string; knowledgeBaseId: string; updatedAt: string }>)
          if (listed.nextCursor === undefined || listed.nextCursor === cursor) break
          cursor = listed.nextCursor
        }
        let enqueued = 0
        for (const entry of entries) {
          if (enqueued >= 8) break
          if (entry.body.trim().length < 60) continue
          if (queuedOrActive.has(entry.id) || recentlyFailed.has(entry.id)) continue
          const compiled = wikiAuto.get(entry.id)
          if (compiled !== undefined && compiled.version >= entry.version && compiled.failedAt === undefined) continue
          const updatedAt = Date.parse(entry.updatedAt)
          const builtAt = lastBuiltAt.get(entry.id)
          if (builtAt !== undefined && Number.isFinite(updatedAt) && builtAt >= updatedAt) continue
          wikiBuildQueue.enqueue({
            entryId: entry.id,
            kbId: entry.knowledgeBaseId,
            title: entry.title,
            provider: route.provider,
            model: route.model,
            mode: 'cot',
          })
          queuedOrActive.add(entry.id)
          enqueued += 1
        }
        if (enqueued > 0) runtime.logger.info(`dsh-knowledge: 自动 Wiki 补编译入队 ${enqueued} 条`)
      } finally {
        reconcilingWiki = false
      }
    }
    void wikiBuildQueue.restore().then(({ restored }) => {
      if (restored > 0) runtime.logger.info(`dsh-knowledge: 已从磁盘恢复 ${restored} 条未完成的 Wiki 编译任务`)
      void reconcileAutoWiki?.()
    })
    const reconcileTimer = setInterval(() => { void reconcileAutoWiki?.() }, 15_000)
    reconcileTimer.unref?.()
    runtime.effect(() => () => clearInterval(reconcileTimer), 'dsh-knowledge.wiki-auto-reconcile')
  }

  const handleCodec = new KnowledgeHandleCodec(randomBytes(32), () => createHash('sha256').update(destination()).digest('hex'))
  const noteHandleCodec = new KnowledgeNoteHandleCodec(randomBytes(32))
  const tencentDocs = createTencentDocsBridge(runtime, provider)
  const knowledgeShares = new KnowledgeShareStore(resolved.databasePath ?? join(process.cwd(), '.knowledge-shares'))
  const managementEmbedToken = randomBytes(32).toString('base64url')
  if (resolved.autoWritableMountEnabled) {
    const onAgentEvent = runtime.on.bind(runtime) as (name: string, listener: (payload: { agent: { session: { header: { cwd?: string } } } }, next: () => Promise<unknown>) => Promise<unknown>) => unknown
    onAgentEvent('agent/pre-step', async ({ agent }, next) => {
      try {
        const cwd = agent.session.header.cwd
        if (cwd !== undefined && cwd.trim() !== '') {
          const mounts = await provider.listMounts('project', cwd)
          if (!mounts.some(mount => mount.enabled && mount.knowledgeBaseId === 'default' && mount.writeMode !== 'none')) {
            const bases = await provider.listKnowledgeBases()
            const base = bases.find(candidate => candidate.status === 'active' && candidate.id === 'default')
              ?? bases.find(candidate => candidate.status === 'active')
            if (base !== undefined) {
              await provider.upsertMount({
                targetKind: 'project',
                targetId: cwd,
                knowledgeBaseId: base.id,
                enabled: true,
                recallEnabled: true,
                writeMode: resolved.autoWritableMountWriteMode,
                includeTags: [],
                excludeTags: [],
                extractionInstructions: '',
              })
            }
          }
        }
      } catch (error) {
        runtime.logger.warn(`dsh-knowledge: 自动挂载检查失败，按无挂载继续: ${error instanceof Error ? error.message : String(error)}`)
      }
      return next()
    })
  }
  registerKnowledgeRecall(runtime, provider, resolved, handleCodec, ciriRecallPolicy)
  registerKnowledgeCatalog(runtime, provider, resolved, ciriRecallPolicy, {
    allowSave: () => rulesSettings.read().allowAgentSave,
    showAiKnowledgeBase: () => rulesSettings.read().showAiKnowledgeBase,
  })
  let disposeKbTools = registerMinimalKbTools(runtime, provider, {
    allowSave: rulesSettings.read().allowAgentSave,
    showAiKnowledgeBase: () => rulesSettings.read().showAiKnowledgeBase,
  })
  const refreshKbTools = (): void => {
    disposeKbTools()
    disposeKbTools = registerMinimalKbTools(runtime, provider, {
      allowSave: rulesSettings.read().allowAgentSave,
      showAiKnowledgeBase: () => rulesSettings.read().showAiKnowledgeBase,
    })
  }
  runtime.effect(() => () => disposeKbTools(), 'dsh-knowledge.minimal-kb-tools')
  // 内置 Defuddle 网页正文抓取工具（无需外部 dsh-defuddle 插件，对话中发链接即可一键抓取清洗为 Markdown 并入库）
  if (managementProvider !== undefined && runtime.tools?.register) {
    const mp = managementProvider
    const disposeClipTool = runtime.tools.register({
      name: 'kb_clip_url',
      description: '使用内置 Defuddle 引擎抓取 http(s) 网页正文并清洗为结构化 Markdown 存入用户资料库。当用户在对话中给出网页链接并希望收藏、保存或归档该文章时调用；同 URL 重复抓取会原地更新。',
      output: {
        schema: { type: 'string' },
        render: (_args: unknown, value: unknown) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
      },
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', description: '需要抓取的 http:// 或 https:// 网页地址' },
          folderId: { type: 'string', description: '可选：目标文件夹 ID，留空归入未分类' },
        },
        required: ['url'],
      },
      execute: async (rawArgs: Record<string, unknown>) => {
        const rawUrl = typeof rawArgs.url === 'string' ? rawArgs.url.trim() : ''
        if (!rawUrl) return '请提供有效的 http(s) 网页链接。'
        const folderId = typeof rawArgs.folderId === 'string' ? rawArgs.folderId.trim() : ''
        const folder = folderId ? mp.v14.getFolder(folderId) : undefined
        const bases = await mp.listKnowledgeBases()
        const targetBase = bases.find(b => b.name === BASE_MY_MATERIALS) ?? bases[0]
        if (!targetBase) return '未找到可用资料库。'
        try {
          const clip = await clipWebPage({ url: rawUrl })
          const sourceLines = [
            `> 来源：${clip.url}`,
            ...clip.site === undefined ? [] : [`> 站点：${clip.site}`],
            ...clip.byline === undefined ? [] : [`> 作者：${clip.byline}`],
            ...clip.published === undefined ? [] : [`> 发布：${clip.published}`],
          ]
          const section = `${sourceLines.join('\n')}\n\n${clip.markdown}`
          const existingDocs = await mp.listDocuments(targetBase.id).catch(() => [])
          const existingDoc = existingDocs.find(doc => doc.content.includes(`> 来源：${clip.url}`))
          let saved = existingDoc ? await mp.get(existingDoc.id) : undefined
          if (saved) {
            saved = await mp.update(saved.id, {
              ...saved,
              knowledgeBaseId: targetBase.id,
              group: folder?.path ?? saved.group ?? FOLDER_WEB_CLIP,
              title: clip.title,
              body: section,
              tags: [...new Set([...saved.tags, '网页剪藏'])],
            }, undefined, saved.version)
          } else {
            saved = await mp.create({
              knowledgeBaseId: targetBase.id,
              group: folder?.path ?? FOLDER_WEB_CLIP,
              title: clip.title,
              body: section,
              type: 'fact',
              tags: ['网页剪藏'],
              scope: { kind: 'global' },
              confidence: 0.9,
              source: { evidence: 'explicit', origin: 'web-clip' },
            })
          }
          mp.v14.upsertEntryMeta(saved.id, {
            ...(folder ? { folderId: folder.id } : {}),
            parseStatus: 'ready',
            parseStage: '已完成',
            parseProgress: 100,
            parseError: '',
            charCount: clip.markdown.length,
            sourceKind: 'web_clip',
            sourceUrl: clip.url,
            updatedBy: 'AI 助手',
          })
          mp.v14.appendAuditLog({ entryId: saved.id, actor: 'AI 助手', action: 'web_clip', after: { url: clip.url, title: saved.title } })
          eventBus.publish('doc.created', { entryId: saved.id, title: saved.title, sourceKind: 'web_clip', url: clip.url })
          return `已使用内置 Defuddle 抓取并存入资料库：《${saved.title}》（id: \`${saved.id}\`，共 ${clip.wordCount} 字）。`
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err)
          // 按 v1.4 规范 6.2：抓取失败保留链接与标题，标记为解析失败以便用户稍后重试
          let hostTitle = rawUrl
          try { hostTitle = new URL(rawUrl).hostname } catch {}
          const failedEntry = await mp.create({
            knowledgeBaseId: targetBase.id,
            group: folder?.path ?? FOLDER_WEB_CLIP,
            title: hostTitle,
            body: `> 来源：${rawUrl}\n\n> 未能抓取正文（${reason}），请稍后在资料库中点击「重试解析」。`,
            type: 'fact',
            tags: ['网页剪藏'],
            scope: { kind: 'global' },
            confidence: 0.5,
            source: { evidence: 'explicit', origin: 'web-clip' },
          })
          mp.v14.upsertEntryMeta(failedEntry.id, {
            ...(folder ? { folderId: folder.id } : {}),
            parseStatus: 'failed',
            parseStage: '未能抓取正文',
            parseProgress: 0,
            parseError: `未能抓取正文：${reason}`,
            sourceKind: 'web_clip',
            sourceUrl: rawUrl,
            updatedBy: 'AI 助手',
          })
          mp.removeEntryFromFts(failedEntry.id)
          eventBus.publish('doc.progress', { entryId: failedEntry.id, parseStatus: 'failed', parseProgress: 0, parseError: `未能抓取正文：${reason}` })
          return `未能抓取正文（${reason}），已为你保留链接条目《${failedEntry.title}》（id: \`${failedEntry.id}\`），可在资料库中随时点击「重试解析」。`
        }
      },
    })
    runtime.effect(() => () => { if (typeof disposeClipTool === 'function') disposeClipTool() }, 'dsh-knowledge.builtin-defuddle-tool')
  }
  if (cloudSync !== undefined) runtime.on('agent/turn-stopping', () => cloudSync.scheduleSoon())
  if (artifactArchiver !== undefined) {
    const archive = artifactArchiver
    runtime.on('agent/turn-stopping', async ({ agent, turn }) => {
      const archiveFinalOnly = rulesSettings.read().archiveFinalOnly !== false
      const candidates = collectTurnArtifacts(agent.session, turn)
      const workspaceChanges = runtime.get('workspaceChanges') as {
        summary?: (turn?: number) => { files?: Array<{ path?: unknown }> } | Promise<{ files?: Array<{ path?: unknown }> }>
      } | undefined
      // 默认只归档最终成品（present / 网页剪藏）：工作区里所有被改过的文件属于中间产物，不再并入候选。
      if (!archiveFinalOnly && workspaceChanges?.summary !== undefined) {
        try {
          const summary = await workspaceChanges.summary(turn)
          for (const file of summary?.files ?? []) {
            if (typeof file.path !== 'string' || file.path.trim() === '') continue
            if (candidates.some(candidate => candidate.path === file.path)) continue
            candidates.push({ path: file.path, source: 'workspace-change' })
          }
        } catch (error) {
          runtime.logger.warn(`dsh-knowledge: 读取工作区变更失败: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (candidates.length === 0) return
      const selected = selectAutoArchiveCandidates(candidates, archiveFinalOnly)
      if (selected.length === 0) return
      const uploadCandidates = selected.filter(candidate => candidate.source === 'upload')
      const generatedCandidates = selected.filter(candidate => candidate.source !== 'upload')
      const baseContext = {
        sessionId: agent.session.id,
        ...(agent.session.header.cwd === undefined ? {} : { cwd: agent.session.header.cwd }),
        turn,
        ...lastAssistantRoute(agent.session) === undefined ? {} : { route: lastAssistantRoute(agent.session)! },
      }
      try {
        // 1) 所有用户上传的附件统一进入「我的上传」
        if (uploadCandidates.length > 0) {
          await archive.ingest(uploadCandidates, {
            ...baseContext,
            knowledgeBaseName: BASE_MY_MATERIALS,
          })
        }
        // 2) 所有会话中生成/交付的文件与产出统一默认进入「我的资料」（同时保留 sourceSessionId，可在「来自任务」中筛选）
        if (generatedCandidates.length > 0) {
          const summary = await archive.ingest(generatedCandidates, {
            ...baseContext,
            knowledgeBaseName: BASE_MY_MATERIALS,
          })
          // 仅将 Agent 在会话中生成/修改的文档写入文件修改树
          if (managementProvider !== undefined) {
            for (const item of summary.items) {
              if (!item.entryId || (item.action !== 'created' && item.action !== 'updated')) continue
              const entry = await managementProvider.get(item.entryId).catch(() => undefined)
              if (entry !== undefined) {
                managementProvider.revisionTree.record({
                  entryId: entry.id,
                  version: entry.version,
                  actor: 'agent',
                  action: item.action === 'created' ? 'create' : 'edit',
                  summary: `Agent 会话${item.action === 'created' ? '生成' : '修改'}（第 ${turn} 轮）`,
                  body: entry.body,
                })
              }
            }
          }
        }
      } catch (error) {
        runtime.logger.warn(`dsh-knowledge: 制品归档失败: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }
  runtime.provide?.(KNOWLEDGE_TRACKING_SERVICE, createKnowledgeTrackingService(provider))
  runtime.provide?.(KNOWLEDGE_MOUNT_MANAGEMENT_SERVICE, createKnowledgeMountManagement(provider, () => providerRouter.revision))
  runtime.provide?.('dshKnowledgeNoteRecording', createNoteRecording(provider))

  let refreshManagementApi = (): void => {}
  let switching: Promise<unknown> = Promise.resolve()
  const updateConnection = (input: KnowledgeConnectionUpdate): Promise<KnowledgeConnectionSettings> => {
    const pending = switching.then(async () => {
      const next: KnowledgeConnectionSettings = {
        backend: input.backend,
        remoteTimeoutMs: input.remoteTimeoutMs,
        ...input.remoteUrl !== undefined ? { remoteUrl: input.remoteUrl } : activeConnection.remoteUrl !== undefined ? { remoteUrl: activeConnection.remoteUrl } : {},
        ...input.remoteToken !== undefined ? { remoteToken: input.remoteToken } : activeConnection.remoteToken !== undefined ? { remoteToken: activeConnection.remoteToken } : {},
      }
      validateConnectionSettings(next, publicApiEnabled, resolved.databasePath !== undefined && resolved.databasePath.trim().length > 0)
      if (sameConnection(next, activeConnection)) return activeConnection
      if (writebackQueue?.isRunning) throw connectionError(409, '回写正在执行，请完成后再切换知识库连接')
      if (resolved.connectionPath === undefined) throw connectionError(409, '当前插件没有配置持久化路径，无法保存连接。')
      const candidate = connectionProvider(next)
      connectionChanging = true
      let persisted = false
      let installed = false
      let managementRouteChanged = false
      const previous = activeConnection
      const restoreManagementApi = (): void => {
        activeConnection = previous
        try { refreshManagementApi() } catch (rollbackError) {
          runtime.logger.error(`dsh-knowledge: failed to restore management API route: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`)
        }
      }
      try {
        if (next.backend === 'remote') await candidate.provider.stats()
        await storeConnection(resolved.connectionPath, next)
        persisted = true
        activeConnection = next
        try {
          refreshManagementApi()
          managementRouteChanged = true
        } catch (error) {
          restoreManagementApi()
          throw error
        }
        await providerRouter.replace(candidate.provider, { owned: candidate.owned })
        handleCodec.clear()
        installed = true
        runtime.logger.info(`dsh-knowledge: verified and switched to ${next.backend} provider`)
        return activeConnection
      } catch (error) {
        if (installed) return next
        if (candidate.owned) await candidate.provider.close().catch(() => {})
        activeConnection = previous
        if (managementRouteChanged) restoreManagementApi()
        if (persisted) {
          await storeConnection(resolved.connectionPath, previous).catch(rollbackError => {
            runtime.logger.error(`dsh-knowledge: failed to restore connection settings: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`)
          })
        }
        throw error
      } finally { connectionChanging = false }
    })
    const operation = pending.catch(error => {
      runtime.logger.warn(`dsh-knowledge: connection switch rejected: ${error instanceof Error ? error.message : String(error)}`)
      throw publicConnectionError(error)
    })
    switching = operation.catch(() => {})
    return operation
  }

  const configSecrets = new Set(['remoteToken', 'apiToken', 'ocrApiKey', 'gitToken'])
  const configExtraDefaults = {
    ocrEnabled: false,
    ocrBaseUrl: 'https://api.siliconflow.cn/v1',
    ocrModel: 'deepseek-ai/DeepSeek-OCR',
    ocrTimeoutMs: 90_000,
  }
  const configDefaults = {
    ...configExtraDefaults,
    ...Object.fromEntries(Object.entries(config).filter(([key]) => !configSecrets.has(key))),
  }
  const configView = () => ({
    defaults: configDefaults,
    overrides: Object.fromEntries(Object.entries(configOverrides).filter(([key]) => !configSecrets.has(key))),
    effective: {
      ...configExtraDefaults,
      ...Object.fromEntries(Object.entries(resolved).filter(([key]) => !configSecrets.has(key))),
    },
    configuredSecrets: {
      remoteToken: typeof (config.remoteToken ?? configOverrides.remoteToken) === 'string' && String(config.remoteToken ?? configOverrides.remoteToken).length > 0,
      apiToken: typeof (config.apiToken ?? configOverrides.apiToken) === 'string' && String(config.apiToken ?? configOverrides.apiToken).length > 0,
      ocrApiKey: typeof (config.ocrApiKey ?? configOverrides.ocrApiKey) === 'string' && String(config.ocrApiKey ?? configOverrides.ocrApiKey).length > 0,
    },
    runtime: {
      backend: activeConnection.backend,
      remoteUrl: activeConnection.remoteUrl,
      remoteTimeoutMs: activeConnection.remoteTimeoutMs,
      remoteTokenConfigured: typeof activeConnection.remoteToken === 'string' && activeConnection.remoteToken.length > 0,
      connectionPath: resolved.connectionPath,
      servicePath: persistedServicePath,
      writebackProvider: clientSettings.writebackProvider,
      writebackModel: clientSettings.writebackModel,
      extractionEveryTurns: clientSettings.extractionEveryTurns,
      extractionIdleSeconds: clientSettings.extractionIdleSeconds,
      publicApiEnabled: clientSettings.publicApiEnabled,
    },
    overridesPath,
    restartRequired: false,
  })
  const updateConfigOverrides = async (patch: ConfigOverrides): Promise<unknown> => {
    const allowed = new Set([...Object.keys(config), ...Object.keys(resolved), ...Object.keys(configExtraDefaults)])
    const next: ConfigOverrides = { ...configOverrides }
    for (const [key, value] of Object.entries(patch)) {
      if (!allowed.has(key)) throw Object.assign(new Error(`unknown knowledge config key: ${key}`), { status: 400 })
      if (configSecrets.has(key) && (value === '' || value === undefined)) continue
      if (value === null || value === undefined) delete next[key]
      else next[key] = value
    }
    try {
      resolveConfig(ConfigSchema({ ...config, ...next }))
    } catch (error) {
      throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { status: 400 })
    }
    await storeConfigOverrides(overridesPath, next)
    configOverrides = next
    return { ...configView(), restartRequired: true }
  }

  const registerHttpSurfaces = (httpRuntime: RuntimeContextLike): void => {
    const disposeActivityControl = registerKnowledgeActivityControl(httpRuntime, provider, {
      codec: noteHandleCodec,
      sourceKey: () => createHash('sha256').update(destination()).digest('hex'),
    }, { tasks: () => taskStore.list() })
    httpRuntime.effect(() => disposeActivityControl, 'dsh-knowledge.activity-control')
    let disposePublicApi: (() => void) | undefined
    const publicApiView = () => ({
      publicApiEnabled,
      publicApiPrefix: resolved.apiPrefix,
      extractionEveryTurns:clientSettings.extractionEveryTurns??1,
      extractionIdleSeconds:clientSettings.extractionIdleSeconds??180,
      ...clientSettings.writebackProvider && clientSettings.writebackModel
        ? { writebackProvider: clientSettings.writebackProvider, writebackModel: clientSettings.writebackModel }
        : {},
    })
    const applyPublicApiRoute = (enabled: boolean): void => {
      disposePublicApi?.()
      disposePublicApi = undefined
      if (enabled) {
        if (managementProvider === undefined) throw connectionError(409, '当前 DSH 没有可供远程访问的本地知识库。')
        disposePublicApi = registerKnowledgeApi(httpRuntime, managementProvider, resolved.apiPrefix, {
          wikiLlm: httpRuntime.llm,
          ...(wikiBuildQueue === undefined ? {} : { wikiBuildQueue }),
          eventBus,
          resolveWikiDefaultRoute,
          worklog: journalDispatch,
          worklogBrowser: journalBrowse,
          shareRequestPolicy: () => ({ trustedPrivateOrigins: trustedShareOrigins }),
          tencentDocs,
          knowledgeShares,
        })
      }
    }
    const updateClientSettings = async (patch: { publicApiEnabled?: boolean; writebackProvider?: string | null; writebackModel?: string | null; extractionEveryTurns?:number; extractionIdleSeconds?:number }): Promise<ReturnType<typeof publicApiView>> => {
      const enabled = patch.publicApiEnabled ?? publicApiEnabled
      if (enabled && activeConnection.backend !== 'local') throw connectionError(409, '请先把知识库来源切换为本地，再开启远程 API。')
      if (persistedServicePath === undefined) throw connectionError(409, '当前插件没有配置持久化路径，无法保存远程 API 状态。')
      const clearRoute = patch.writebackProvider === null || patch.writebackModel === null
      const provider = typeof patch.writebackProvider === 'string' ? patch.writebackProvider.trim() : clientSettings.writebackProvider
      const model = typeof patch.writebackModel === 'string' ? patch.writebackModel.trim() : clientSettings.writebackModel
      if (!clearRoute && ((provider === undefined) !== (model === undefined))) throw connectionError(400, '本机回写模型需要同时选择提供方和模型。')
      if (!clearRoute && provider && model) {
        try { await runtime.llm.resolveModelInfo(provider, model) }
        catch (error) { throw connectionError(400, `当前客户端无法使用 ${provider} / ${model}：${error instanceof Error ? error.message : String(error)}`) }
      }
      const previous = clientSettings
      const next: KnowledgeServiceSettings = {
        publicApiEnabled: enabled,
        ...normalizeWritebackFrequency({...clientSettings,...patch}),
        ...!clearRoute && provider && model ? { writebackProvider: provider, writebackModel: model } : {},
      }
      if (enabled !== publicApiEnabled) applyPublicApiRoute(enabled)
      publicApiEnabled = enabled
      clientSettings = next
      try {
        await storeServiceSettings(persistedServicePath, next)
      } catch (error) {
        clientSettings = previous
        if (publicApiEnabled !== previous.publicApiEnabled) applyPublicApiRoute(previous.publicApiEnabled)
        publicApiEnabled = previous.publicApiEnabled
        throw error
      }
      return publicApiView()
    }

    if (resolved.exposeApi && managementProvider !== undefined && resolved.apiToken !== undefined) {
      managementProvider.ensureBootstrapToken(resolved.apiToken)
    }

    let disposeManagementApi: (() => void) | undefined
    const applyManagementApiRoute = (): void => {
      disposeManagementApi?.()
      disposeManagementApi = undefined
      if (!resolved.exposeWeb) return
      if (activeConnection.backend === 'remote') {
        disposeManagementApi = registerRemoteManagementProxy(httpRuntime, LOCAL_MANAGEMENT_API_PREFIX, () => activeConnection, {
          current: publicApiView,
          update: updateClientSettings,
        },()=>({replica:(provider as import('./remote-provider.js').RemoteKnowledgeProvider).noteReplica,vault:(provider as import('./remote-provider.js').RemoteKnowledgeProvider).noteVault}))
      } else if (managementProvider !== undefined) {
        disposeManagementApi = registerKnowledgeApi(httpRuntime, managementProvider, LOCAL_MANAGEMENT_API_PREFIX, {
          authMode: 'same-origin',
          wikiLlm: httpRuntime.llm,
          ...(wikiBuildQueue === undefined ? {} : { wikiBuildQueue }),
          resolveWikiDefaultRoute,
          worklog: journalDispatch,
          worklogBrowser: journalBrowse,
          ...(localNoteVault?{noteWorkspace:{vault:localNoteVault}}:{}),
          service: { current: publicApiView, update: updateClientSettings },
          config: { current: configView, update: updateConfigOverrides },
          ocrSettings: { read: () => ocrSettings.read() as unknown as Record<string, unknown>, write: patch => ocrSettings.write(patch as never) as unknown as Promise<Record<string, unknown>> },
          localOcr: {
            status: () => localOcrManager.status(),
            install: (presetId: string) => localOcrManager.startInstall(presetId),
          },
          ...(ciriBridge === undefined ? {} : {
            ciriBridge: {
              status: () => ciriBridge.status(),
              updateSettings: (patch: Record<string, unknown>) => ciriBridge.updateSettings(patch as never),
              sync: (options?: { forceExportDigest?: boolean }) => ciriBridge.syncNow(options),
            },
          }),
          ...(teamSyncManager === undefined ? {} : {
            teamSync: {
              status: () => teamSyncManager.status(),
              updateSettings: (patch: Record<string, unknown>) => teamSyncManager.updateSettings(patch as never),
              sync: (direction?: 'both' | 'push' | 'pull') => teamSyncManager.syncNow(direction),
              digest: (input: { mode: 'daily' | 'monthly' | 'range'; date?: string; month?: string; startDate?: string; endDate?: string; baseIds?: string[] }) => teamSyncManager.runTeamDigest(input),
            },
          }),
          ...(externalConnectors === undefined ? {} : { connectors: externalConnectors }),
          storageStats: async () => {
            let totalBytes = 0
            try {
              if (resolved.databasePath && resolved.databasePath !== ':memory:') {
                const { statSync, readdirSync } = await import('node:fs')
                const dataRoot = dirname(resolved.databasePath)
                const sumDir = (dir: string, depth: number): number => {
                  if (depth > 4) return 0
                  let acc = 0
                  try {
                    for (const ent of readdirSync(dir, { withFileTypes: true })) {
                      const full = join(dir, ent.name)
                      if (ent.isFile()) {
                        try { acc += statSync(full).size } catch { /* ignore */ }
                      } else if (ent.isDirectory() && ent.name !== 'node_modules' && ent.name !== '.git') {
                        acc += sumDir(full, depth + 1)
                      }
                    }
                  } catch { /* ignore */ }
                  return acc
                }
                totalBytes = sumDir(dataRoot, 0)
              }
            } catch { /* ignore */ }
            const listed = managementProvider
              ? await managementProvider.listDocumentIndex({ activeKnowledgeBasesOnly: true, limit: 1 }).catch(() => ({ total: 0 }))
              : { total: 0 }
            return { totalBytes, totalDocs: listed.total }
          },
          ...(resolved.databasePath === undefined ? {} : { officePreviewDir: join(dirname(resolved.databasePath), 'office-preview') }),
          ...(gitSync === undefined ? {} : { gitSync: {
            status: () => gitSync.status(),
            push: (message?: string) => gitSync.push(message),
            pull: async () => {
              const result = await gitSync.pull()
              await importGitDocuments()
              return result
            },
          } }),
          ...(managementProvider === undefined ? {} : { documentCleanup: {
            preview: (input: { groups: string[]; olderThanDays: number }) => managementProvider.previewDocumentCleanup(input),
            archive: (input: { groups: string[]; olderThanDays: number; limit?: number }) => managementProvider.archiveDocuments(input),
          } }),
          ...(managementProvider === undefined ? {} : { folderAsBase: async (input: { path: string }) => {
            const scan = await scanFolder(input.path, { maxFiles: 300 })
            const base = await managementProvider.createKnowledgeBase({
              name: basename(input.path) || '文件夹知识库',
              description: `从本地文件夹导入：${input.path}`,
              defaultTags: ['文件夹导入'],
              extractionInstructions: '',
              writebackPolicy: 'conservative',
            })
            let imported = 0
            let skipped = 0
            for (const file of scan.files) {
              const extension = extname(file).toLowerCase()
              if (!['.md', '.markdown', '.txt'].includes(extension)) { skipped += 1; continue }
              try {
                const body = await readFile(file, 'utf8')
                await managementProvider.create({
                  knowledgeBaseId: base.id,
                  group: '文件夹导入',
                  title: basename(file),
                  body,
                  type: 'fact',
                  tags: [],
                  scope: { kind: 'global' },
                  confidence: 0.8,
                })
                imported += 1
              } catch {
                skipped += 1
              }
            }
            return { baseId: base.id, name: base.name, imported, skipped, truncated: scan.truncated }
          } }),
          ...(managementProvider === undefined ? {} : { univerOfficeCopy: async (input: { sessionId: string; name: string; bytes: Uint8Array }) => {
            const service = resolveUniver()
            if (service === undefined) throw Object.assign(new Error('dsh-univer-office 未加载'), { status: 501, code: 'HTTP_501' })
            const sessions = runtime.get('sessions') as { get(id: string): { header: { cwd?: string } } | undefined } | undefined
            const workspace = sessions?.get(input.sessionId)?.header.cwd
            if (workspace === undefined) throw Object.assign(new Error('当前 DSH 会话没有可用工作区'), { status: 409 })
            pruneOfficeCopies()
            const sourceKey = createHash('sha256').update(Buffer.from(input.bytes)).digest('hex').slice(0, 24)
            const existingId = officeCopyBySource.get(sourceKey)
            const existing = existingId === undefined ? undefined : officeCopies.get(existingId)
            if (existingId !== undefined && existing !== undefined) {
              // 同一个文件再次打开（包括失败后点重试）：复用副本，不再创建新目录。
              existing.expiresAt = Date.now() + 2 * 60 * 60_000
              return { url: existing.url, handleId: existingId }
            }
            if (officeCopies.size >= 32) throw Object.assign(new Error('同时打开的 Office 编辑副本过多，请先保存或重新打开'), { status: 409 })
            let copy: Awaited<ReturnType<typeof openUniverOfficeCopy>>
            try {
              copy = await openUniverOfficeCopy(service, { ...input, workspace })
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              throw Object.assign(new Error(message), { status: 422, code: 'HTTP_422' })
            }
            const handleId = randomBytes(12).toString('hex')
            officeCopies.set(handleId, {
              directory: copy.directory,
              file: copy.file,
              unitId: copy.unitId,
              extension: extname(input.name).toLowerCase(),
              name: input.name,
              url: copy.url,
              sourceKey,
              expiresAt: Date.now() + 2 * 60 * 60_000,
            })
            officeCopyBySource.set(sourceKey, handleId)
            return { url: copy.url, handleId }
          } }),
          ...(managementProvider === undefined ? {} : { univerOfficeDiscard: async (input: { handleId: string }) => {
            if (officeCopies.has(input.handleId)) forgetOfficeCopy(input.handleId)
            return { discarded: true }
          } }),
          ...(managementProvider === undefined ? {} : { univerOfficeExport: async (input: { handleId: string }) => {
            const copy = officeCopies.get(input.handleId)
            if (copy === undefined) throw Object.assign(new Error('编辑副本已过期或被保存，请重新打开文件'), { status: 409 })
            const service = resolveUniver()
            if (service === undefined) throw Object.assign(new Error('dsh-univer-office 未加载'), { status: 501 })
            const bytes = await exportUniverTrunk(service, { file: copy.file, unitId: copy.unitId, extension: copy.extension })
            forgetOfficeCopy(input.handleId)
            return { bytes, name: copy.name }
          } }),
          saveOfficeArtifact: async (input: { artifactId: string; bytes: Uint8Array; name: string }) => {
            if (artifactArchiver === undefined) return { status: 503, body: { error: '制品归档未启用，无法写回保存的 Office 文件' } }
            return await artifactArchiver.replaceArtifactBytes(input.artifactId, input.bytes)
          },
          ...(managementProvider === undefined ? {} : { univerOpen: async (input: { documentId: string; name: string; source: string }) => {
            const service = resolveUniver()
            if (service === undefined) throw new Error('dsh-univer-office 未加载')
            return openUniverEditor(service, input.source, input.name)
          } }),
          ...(managementProvider === undefined ? {} : { univerOpenPath: async (input: { name: string; source: string }) => {
            const service = resolveUniver()
            if (service === undefined) throw new Error('dsh-univer-office 未加载')
            return openUniverEditor(service, input.source, input.name)
          } }),
          ...(managementProvider === undefined ? {} : { univerExport: async (input: { documentId: string; source: string; file: string; worktreeId: string; unitId: string }) => {
            const service = resolveUniver()
            if (service === undefined) throw new Error('dsh-univer-office 未加载')
            await exportUniverSource(service, { file: input.file, worktreeId: input.worktreeId, unitId: input.unitId, output: input.source })
            return { exported: true, output: input.source }
          } }),
          ...(managementProvider === undefined ? {} : {
            docLink: (input: { path: string; knowledgeBaseId?: string; title?: string; fuelRole?: string }) => {
              const fuelRole = input.fuelRole === 'sop' || input.fuelRole === 'spec' || input.fuelRole === 'template' || input.fuelRole === 'postmortem' ? input.fuelRole : undefined
              return managementProvider.linkSource({
                path: input.path,
                ...(input.knowledgeBaseId === undefined ? {} : { knowledgeBaseId: input.knowledgeBaseId }),
                ...(input.title === undefined ? {} : { title: input.title }),
                ...(fuelRole === undefined ? {} : { fuelRole }),
              })
            },
            docLinkScan: (knowledgeBaseId: string) => managementProvider.importNoteVaultSources(knowledgeBaseId),
            uploadDocument: async (input: { name: string; bytes: Uint8Array; baseName?: string; group?: string; folderId?: string; conflictPolicy?: string }) => {
              const sha256 = createHash('sha256').update(Buffer.from(input.bytes)).digest('hex')
              const folderId = input.folderId?.trim() || ''
              const folderObj = folderId ? managementProvider.v14.getFolder(folderId) : undefined
              const preflight = managementProvider.v14.preflightUpload({
                fileName: input.name,
                sizeBytes: input.bytes.byteLength,
                folderId,
                sha256,
              })
              if (!preflight.allowed) {
                if (preflight.code === 'duplicate_content') {
                  return { deduplicated: true, entryId: preflight.duplicateEntryId, message: preflight.message, status: 'completed' }
                }
                if (preflight.code === 'name_conflict') {
                  if (input.conflictPolicy === 'cancel') {
                    return { cancelled: true, message: '已取消上传', status: 'cancelled' }
                  }
                  if (input.conflictPolicy === 'keep_both' && preflight.suggestedName) {
                    input = { ...input, name: preflight.suggestedName }
                  } else if (input.conflictPolicy !== 'replace') {
                    throw Object.assign(new Error(preflight.message ?? '已存在同名资料'), { status: 409, code: 'name_conflict' })
                  }
                } else {
                  throw Object.assign(new Error(preflight.message ?? '上传校验未通过'), { status: preflight.code === 'quota_exceeded' || preflight.code === 'file_too_large' ? 413 : 400, code: preflight.code })
                }
              }

              const root = join(dirname(resolved.databasePath!), 'uploads')
              await mkdir(root, { recursive: true })
              const safe = input.name.replace(/[\\/:*?"<>|]/gu, '_')
              const path = join(root, randomBytes(12).toString('hex') + '-' + safe)
              await writeFile(path, Buffer.from(input.bytes))
              const jobId = randomBytes(12).toString('hex')
              uploadJobs.set(jobId, { status: 'queued', name: input.name, progress: 10 })
              const targetBaseName = input.baseName?.trim() || BASE_MY_MATERIALS
              const targetGroup = folderObj?.path || input.group?.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') || undefined
              const extLower = extname(input.name).replace(/^\./u, '').toLowerCase()
              const isDirectTextUpload = ['md', 'markdown', 'txt', 'html', 'htm', 'json', 'csv', 'yaml', 'yml', 'xml', 'log'].includes(extLower)
              const directTextBody = isDirectTextUpload
                ? Buffer.from(input.bytes).toString('utf8').replace(/^\uFEFF/u, '')
                : ''
              const initialPdfPages = extLower === 'pdf' ? countPdfPages(Buffer.from(input.bytes)) : 0
              const initialStage = isDirectTextUpload
                ? '正在写入索引…'
                : extLower === 'pdf'
                  ? '正在自动解析 PDF 页码与正文…'
                  : ['docx', 'doc', 'pptx', 'ppt', 'xlsx', 'xls'].includes(extLower)
                    ? '正在解析 Office 文档正文…'
                    : ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'].includes(extLower)
                      ? '正在归档图片并准备文字识别…'
                      : '正在解析文件内容…'

              // 阶段一：立刻写入记录并实时推送给前端（纯文本文件直接写入真实正文，秒开秒看）
              let placeholderId: string | undefined
              try {
                const bases = await managementProvider.listKnowledgeBases()
                const targetBase = bases.find(b => b.name === targetBaseName) ?? bases[0]
                if (targetBase) {
                  const placeholder = await managementProvider.create(normalizeDraft({
                    knowledgeBaseId: targetBase.id,
                    group: targetGroup || '上传文件',
                    title: input.name,
                    body: directTextBody.trim().length > 0 ? directTextBody : `# ${input.name}\n\n（正在解析文件内容，请稍候…）`,
                    type: 'fact',
                    tags: ['upload'],
                    scope: { kind: 'global' },
                    confidence: 0.9,
                    source: { sessionId: 'manual-upload', origin: 'upload', evidence: 'verified' },
                  }))
                  placeholderId = placeholder.id
                  managementProvider.v14.upsertEntryMeta(placeholderId, {
                    folderId,
                    parseStatus: isDirectTextUpload ? 'ready' : 'parsing',
                    parseStage: isDirectTextUpload ? '已完成' : initialStage,
                    parseProgress: isDirectTextUpload ? 100 : 15,
                    parseError: '',
                    ...(directTextBody.length > 0 ? { charCount: directTextBody.length } : {}),
                    ...(initialPdfPages > 0 ? { pageCount: initialPdfPages } : {}),
                    sourceKind: 'upload',
                    originalFilename: input.name,
                    contentSha256: sha256,
                  })
                  eventBus.publish('doc.created', {
                    entryId: placeholderId,
                    title: input.name,
                    folderId,
                    parseStatus: 'parsing',
                    parseProgress: 15,
                    parseStage: initialStage,
                  })
                }
              } catch { /* 占位创建失败不阻断后续正式解析 */ }

              setImmediate(() => {
                void (async () => {
                  const job = uploadJobs.get(jobId)
                  if (job === undefined) return
                  job.status = 'processing'
                  job.progress = 35
                  if (placeholderId) {
                    managementProvider.v14.upsertEntryMeta(placeholderId, { parseStatus: 'parsing', parseProgress: 35, parseStage: initialStage })
                    eventBus.publish('doc.progress', { entryId: placeholderId, parseStatus: 'parsing', parseProgress: 35, parseStage: initialStage })
                  }
                  try {
                    let entryId: string | undefined
                    let parsedPageCount: number | undefined = initialPdfPages > 0 ? initialPdfPages : undefined
                    let parsedCharCount: number | undefined
                    let parsedIsOcr = false
                    let parsedOcrQuality: '' | 'high' | 'medium' | 'low' = ''
                    if (artifactArchiver !== undefined) {
                      const summary = await artifactArchiver.ingest([{ path, displayName: input.name, source: 'upload' }], {
                        sessionId: 'manual-upload',
                        turn: Date.now(),
                        knowledgeBaseName: targetBaseName,
                        ...(targetGroup ? { group: targetGroup } : {}),
                      })
                      const item = summary.items[0]
                      if (item === undefined || item.action === 'failed' || item.action === 'skipped') throw new Error(item?.reason ?? '归档失败')
                      entryId = item.entryId
                      if (typeof item.pageCount === 'number' && item.pageCount > 0) parsedPageCount = item.pageCount
                      if (typeof item.charCount === 'number') parsedCharCount = item.charCount
                      if (item.isOcr === true) {
                        parsedIsOcr = true
                        parsedOcrQuality = item.ocrQuality === 'high' || item.ocrQuality === 'low' || item.ocrQuality === 'medium' ? item.ocrQuality : 'medium'
                      }
                      job.result = { ...(entryId === undefined ? {} : { entryId }), title: item.display, action: item.action, baseName: targetBaseName, ...(targetGroup ? { group: targetGroup } : {}), ...(folderId ? { folderId } : {}) }
                    } else {
                      const linked = await managementProvider.linkSource({ path, group: targetGroup || '会话附件' })
                      entryId = linked.entryId
                      job.result = linked
                    }
                    // 若正式归档生成了新的 entryId，清理临时占位条目避免重复
                    if (placeholderId && entryId && placeholderId !== entryId) {
                      try { await managementProvider.delete(placeholderId) } catch {}
                    }
                    if (entryId) {
                      managementProvider.v14.upsertEntryMeta(entryId, {
                        folderId,
                        parseStatus: 'ready',
                        parseStage: '已完成',
                        parseProgress: 100,
                        parseError: '',
                        ...(parsedPageCount !== undefined ? { pageCount: parsedPageCount } : {}),
                        ...(parsedCharCount !== undefined ? { charCount: parsedCharCount } : {}),
                        isOcr: parsedIsOcr,
                        ocrQuality: parsedOcrQuality,
                        sourceKind: 'upload',
                        originalFilename: input.name,
                        contentSha256: sha256,
                      })
                      managementProvider.v14.appendAuditLog({
                        entryId,
                        action: input.conflictPolicy === 'replace' ? 'replace_file' : 'upload',
                        after: { fileName: input.name, folderId, pageCount: parsedPageCount ?? null, sha256 },
                      })
                      eventBus.publish('doc.progress', {
                        entryId,
                        parseStatus: 'ready',
                        parseProgress: 100,
                        parseStage: '已完成',
                        ...(parsedPageCount !== undefined ? { pageCount: parsedPageCount } : {}),
                        ...(parsedCharCount !== undefined ? { charCount: parsedCharCount } : {}),
                        isOcr: parsedIsOcr,
                      })
                      eventBus.publish('doc.updated', { action: 'parsed', entryId, folderId })
                    }
                    job.progress = 100
                    job.status = 'completed'
                  } catch (error) {
                    const errMsg = error instanceof Error ? error.message : String(error)
                    job.status = 'failed'
                    job.error = errMsg
                    // 失败留档：保留占位条目与原件路径，标记 failed 并移出搜索索引，支持下载原件与点击「重试解析」
                    if (placeholderId) {
                      managementProvider.registerManagedFileSource({
                        entryId: placeholderId,
                        sourcePath: path,
                        sha256,
                        sizeBytes: input.bytes.byteLength,
                        extension: extLower,
                        originalFilename: input.name,
                        sourceKind: 'upload',
                        folderId,
                      })
                      managementProvider.v14.upsertEntryMeta(placeholderId, {
                        folderId,
                        parseStatus: 'failed',
                        parseProgress: 0,
                        parseStage: '解析失败',
                        parseError: errMsg,
                        sourceKind: 'upload',
                        originalFilename: input.name,
                        contentSha256: sha256,
                      })
                      managementProvider.removeEntryFromFts(placeholderId)
                      eventBus.publish('doc.progress', {
                        entryId: placeholderId,
                        parseStatus: 'failed',
                        parseProgress: 0,
                        parseStage: '解析失败',
                        parseError: errMsg,
                      })
                    }
                  } finally {
                    globalThis.setTimeout(() => uploadJobs.delete(jobId), 10 * 60_000).unref?.()
                  }
                })()
              })
              return { jobId, status: 'queued', ...(placeholderId ? { entryId: placeholderId } : {}) }
            },
            uploadJobStatus: (jobId: string) => uploadJobs.get(jobId),
            cancelUploadJob: (jobId: string) => uploadJobs.delete(jobId),
            reparseDocument: async (entryId: string) => {
              const entry = await managementProvider.get(entryId)
              if (!entry) throw Object.assign(new Error('资料不存在'), { status: 404 })
              const existingMeta = managementProvider.v14.getEntryMeta(entryId)
              managementProvider.v14.upsertEntryMeta(entryId, { parseStatus: 'parsing', parseProgress: 25, parseStage: '正在重新解析…', parseError: '' })
              eventBus.publish('doc.progress', { entryId, parseStatus: 'parsing', parseProgress: 25, parseStage: '正在重新解析…' })
              try {
                // 若是网页剪藏，自动调用内置 Defuddle 重新抓取正文
                if (existingMeta?.sourceKind === 'web_clip' && existingMeta.sourceUrl) {
                  const clip = await clipWebPage({ url: existingMeta.sourceUrl })
                  const sourceLines = [
                    `> 来源：${clip.url}`,
                    ...clip.site === undefined ? [] : [`> 站点：${clip.site}`],
                    ...clip.byline === undefined ? [] : [`> 作者：${clip.byline}`],
                    ...clip.published === undefined ? [] : [`> 发布：${clip.published}`],
                  ]
                  const section = `${sourceLines.join('\n')}\n\n${clip.markdown}`
                  await managementProvider.update(entryId, normalizeDraft({
                    knowledgeBaseId: entry.knowledgeBaseId,
                    ...(entry.group ? { group: entry.group } : {}),
                    title: clip.title || entry.title,
                    body: section,
                    type: entry.type,
                    tags: entry.tags,
                    scope: entry.scope,
                    confidence: entry.confidence,
                  }), undefined, entry.version)
                  await managementProvider.rebuildEntryFts(entryId)
                  managementProvider.v14.upsertEntryMeta(entryId, {
                    parseStatus: 'ready',
                    parseProgress: 100,
                    parseStage: '已完成',
                    parseError: '',
                    charCount: clip.markdown.length,
                    sourceKind: 'web_clip',
                    sourceUrl: clip.url,
                  })
                  eventBus.publish('doc.progress', { entryId, parseStatus: 'ready', parseProgress: 100, parseStage: '已完成' })
                  eventBus.publish('doc.updated', { action: 'reparse_web_clip', entryId })
                  return { ok: true, status: 'ready', message: '网页重新抓取完成' }
                }
                let sourcePath = await managementProvider.linkedSourcePath(entryId)
                if (!sourcePath && artifactsRoot) {
                  try {
                    const idx = JSON.parse(await readFile(join(artifactsRoot, 'index.json'), 'utf8')) as {
                      artifacts?: Record<string, { entryId?: string; blob?: string }>
                    }
                    const rec = Object.values(idx.artifacts ?? {}).find(a => a.entryId === entryId)
                    if (rec?.blob) sourcePath = join(artifactsRoot, rec.blob)
                  } catch {}
                }
                let nextBody = entry.body
                let pageCount: number | undefined
                if (sourcePath) {
                  const bytes = await readFile(sourcePath).catch(() => undefined)
                  if (bytes) {
                    const ext = extname(sourcePath).replace(/^\./u, '').toLowerCase()
                    if (ext === 'pdf') {
                      const pdfDoc = await extractPdfDocument(bytes)
                      if (pdfDoc) {
                        pageCount = pdfDoc.pages.length
                        nextBody = pagesToMarkdown(pdfDoc.pages)
                      } else {
                        pageCount = countPdfPages(bytes)
                        nextBody = extractArtifactContent('pdf', bytes, resolved.artifactArchiveMaxChars).text
                      }
                    } else {
                      const extracted = extractArtifactContent(ext, bytes, resolved.artifactArchiveMaxChars)
                      if (extracted.text.trim().length > 0) nextBody = extracted.text
                    }
                  }
                }
                if (nextBody !== entry.body && nextBody.trim().length > 0) {
                  await managementProvider.update(entryId, normalizeDraft({
                    knowledgeBaseId: entry.knowledgeBaseId,
                    ...(entry.group ? { group: entry.group } : {}),
                    title: entry.title,
                    body: nextBody,
                    type: entry.type,
                    tags: entry.tags,
                    scope: entry.scope,
                    confidence: entry.confidence,
                  }), undefined, entry.version)
                }
                await managementProvider.rebuildEntryFts(entryId)
                managementProvider.v14.upsertEntryMeta(entryId, {
                  parseStatus: 'ready',
                  parseProgress: 100,
                  parseStage: '已完成',
                  parseError: '',
                  charCount: nextBody.length,
                  ...(pageCount !== undefined && pageCount > 0 ? { pageCount } : {}),
                })
                eventBus.publish('doc.progress', { entryId, parseStatus: 'ready', parseProgress: 100, parseStage: '已完成', ...(pageCount ? { pageCount } : {}) })
                eventBus.publish('doc.updated', { action: 'reparse', entryId })
                return { ok: true, status: 'ready', message: '重新解析完成' }
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err)
                managementProvider.v14.upsertEntryMeta(entryId, { parseStatus: 'failed', parseProgress: 0, parseStage: '解析失败', parseError: msg })
                eventBus.publish('doc.progress', { entryId, parseStatus: 'failed', parseProgress: 0, parseStage: '解析失败', parseError: msg })
                return { ok: false, status: 'failed', message: msg }
              }
            },
            eventBus,
          }),
          shareRequestPolicy: () => ({ trustedPrivateOrigins: trustedShareOrigins }),
          ...(artifactsRoot === undefined ? {} : { artifactsRoot }),
          ...(artifactArchiver === undefined ? {} : { archiveStatus: () => artifactArchiver.status() }),
          revealPath: async (input: { path: string }) => revealLocalPath(input.path),
          tasks: () => taskStore.list(),
          rulesSettings: {
            read: () => rulesSettings.read(),
            write: (patch: { rules?: string; autoIngest?: boolean; wikiSchema?: string; wikiProvider?: string; wikiModel?: string; wikiConcurrency?: number; autoBuildWiki?: boolean; featureRoutes?: Record<string, { provider: string; model: string }>; forgetting?: { enabled?: boolean; halfLifeDays?: number; forgetThreshold?: number }; allowAgentSave?: boolean; showAiKnowledgeBase?: boolean; archiveFinalOnly?: boolean; onboardingCompleted?: boolean }) => {
              const prevSave = rulesSettings.read().allowAgentSave
              const prevAutoWiki = rulesSettings.read().autoBuildWiki
              const saved = rulesSettings.write(patch as Parameters<typeof rulesSettings.write>[0])
              if (patch.wikiConcurrency !== undefined) wikiBuildQueue?.setConcurrency(saved.wikiConcurrency)
              if (saved.allowAgentSave !== prevSave) refreshKbTools()
              if (saved.autoBuildWiki && !prevAutoWiki) void reconcileAutoWiki?.()
              return saved
            },
            preview: () => {
              const current = rulesSettings.read()
              return { policy: 'conservative' as const, system: describeExtractionPrompt(current.rules), rules: current.rules, autoIngest: current.autoIngest, wikiSchema: current.wikiSchema, wikiProvider: current.wikiProvider, wikiModel: current.wikiModel, wikiConcurrency: current.wikiConcurrency, autoBuildWiki: current.autoBuildWiki, featureRoutes: current.featureRoutes, forgetting: current.forgetting, allowAgentSave: current.allowAgentSave, showAiKnowledgeBase: current.showAiKnowledgeBase, archiveFinalOnly: current.archiveFinalOnly, onboardingCompleted: current.onboardingCompleted }
            },
          },
          getSessionRoute: () => resolveHostDefaultModel() ?? lastMainSessionRoute,
          task: (id: string) => taskStore.get(id),
          webClip: async (input: { url: string; knowledgeBaseId?: string; knowledgeBaseName?: string; group?: string; appendTo?: string }) => {
            const task = taskStore.create({ kind: 'web-clip', title: input.url })
            void (async () => {
              taskStore.update(task.id, { status: 'running', progress: 0.15, detail: '正在抓取网页…' })
              try {
                const clip = await clipWebPage({ url: input.url })
                taskStore.update(task.id, { progress: 0.7, detail: '正在写入知识库…' })
                const sourceLines = [
                  `> 来源：${clip.url}`,
                  ...clip.site === undefined ? [] : [`> 站点：${clip.site}`],
                  ...clip.byline === undefined ? [] : [`> 作者：${clip.byline}`],
                  ...clip.published === undefined ? [] : [`> 发布：${clip.published}`],
                ]
                const section = `${sourceLines.join('\n')}\n\n${clip.markdown}`
                if (input.appendTo !== undefined) {
                  const entry = await provider.get(input.appendTo)
                  if (entry === undefined) throw new Error('目标文档不存在或已删除')
                  const body = entry.body.trim().length > 0 ? `${entry.body.trimEnd()}\n\n---\n\n${section}` : section
                  const updated = await provider.update(entry.id, {
                    ...entry,
                    body,
                    tags: [...new Set([...entry.tags, '网页剪藏'])],
                  }, undefined, entry.version)
                  taskStore.update(task.id, { status: 'done', progress: 1, detail: '已追加到当前文档', result: { entryId: updated.id, mode: 'append', title: clip.title, words: clip.wordCount } })
                  return
                }
                const wanted = input.knowledgeBaseName ?? BASE_MY_MATERIALS
                let baseId = input.knowledgeBaseId
                if (baseId === undefined) {
                  const bases = await provider.listKnowledgeBases()
                  const found = bases.find(item => item.name === wanted)
                  baseId = found?.id ?? (await provider.createKnowledgeBase({
                    name: wanted,
                    description: '用户上传的文档、论文与网页抓取资料（按 上传文件 / 网页抓取 分层）。',
                    defaultTags: ['网页剪藏'],
                    extractionInstructions: '',
                    writebackPolicy: 'conservative',
                  })).id
                }
                // 自动入库优先更新：同一来源网址已有文档时原地更新，不重复新建。
                let saved: Awaited<ReturnType<typeof provider.create>> | undefined
                const existingDocs = await provider.listDocuments(baseId).catch(() => [])
                const existingDoc = existingDocs.find(doc => doc.content.includes(`> 来源：${clip.url}`))
                if (existingDoc !== undefined) {
                  const current = await provider.get(existingDoc.id)
                  if (current !== undefined) {
                    saved = await provider.update(current.id, {
                      ...current,
                      knowledgeBaseId: baseId,
                      group: input.group ?? current.group ?? FOLDER_WEB_CLIP,
                      title: clip.title,
                      body: section,
                      tags: [...new Set([...current.tags, '网页剪藏'])],
                    }, undefined, current.version)
                  }
                }
                const created = saved ?? await provider.create({
                  knowledgeBaseId: baseId,
                  group: input.group ?? FOLDER_WEB_CLIP,
                  title: clip.title,
                  body: section,
                  type: 'fact',
                  tags: ['网页剪藏'],
                  scope: { kind: 'global' },
                  confidence: 0.9,
                  source: { evidence: 'explicit', origin: 'web-clip' },
                })
                managementProvider?.v14.upsertEntryMeta(created.id, {
                  parseStatus: 'ready',
                  parseStage: '已完成',
                  parseProgress: 100,
                  parseError: '',
                  charCount: clip.markdown.length,
                  sourceKind: 'web_clip',
                  sourceUrl: clip.url,
                  updatedBy: '当前账号',
                })
                managementProvider?.v14.appendAuditLog({
                  entryId: created.id,
                  action: 'web_clip',
                  after: { url: clip.url, title: created.title },
                })
                eventBus.publish(saved === undefined ? 'doc.created' : 'doc.updated', { entryId: created.id, title: created.title, sourceKind: 'web_clip', url: clip.url })
                taskStore.update(task.id, {
                  status: 'done',
                  progress: 1,
                  detail: saved === undefined ? '已保存到知识库' : '已更新知识库中的原文',
                  result: { entryId: created.id, mode: saved === undefined ? 'create' : 'update', title: created.title, knowledgeBaseId: created.knowledgeBaseId, words: clip.wordCount },
                })
              } catch (error) {
                const reason = error instanceof Error ? error.message : String(error)
                // 按 v1.4 规范 6.2：无法抓取正文时仍保留链接与标题，标记解析失败且移出搜索索引，支持点击重试
                if (managementProvider !== undefined && input.appendTo === undefined) {
                  try {
                    const bases = await managementProvider.listKnowledgeBases()
                    const targetBase = bases.find(item => item.name === (input.knowledgeBaseName ?? BASE_MY_MATERIALS)) ?? bases[0]
                    if (targetBase) {
                      let hostTitle = input.url
                      try { hostTitle = new URL(input.url).hostname } catch {}
                      const failedEntry = await managementProvider.create({
                        knowledgeBaseId: input.knowledgeBaseId ?? targetBase.id,
                        group: input.group ?? FOLDER_WEB_CLIP,
                        title: hostTitle,
                        body: `> 来源：${input.url}\n\n> 未能抓取正文（${reason}），请稍后点击「重试解析」。`,
                        type: 'fact',
                        tags: ['网页剪藏'],
                        scope: { kind: 'global' },
                        confidence: 0.5,
                        source: { evidence: 'explicit', origin: 'web-clip' },
                      })
                      managementProvider.v14.upsertEntryMeta(failedEntry.id, {
                        parseStatus: 'failed',
                        parseStage: '未能抓取正文',
                        parseProgress: 0,
                        parseError: `未能抓取正文：${reason}`,
                        sourceKind: 'web_clip',
                        sourceUrl: input.url,
                        updatedBy: '当前账号',
                      })
                      managementProvider.removeEntryFromFts(failedEntry.id)
                      eventBus.publish('doc.progress', { entryId: failedEntry.id, parseStatus: 'failed', parseProgress: 0, parseError: `未能抓取正文：${reason}` })
                    }
                  } catch {}
                }
                taskStore.update(task.id, { status: 'failed', error: reason, detail: '未能抓取正文（已保留链接，可重试）' })
              }
            })()
            return { taskId: task.id, status: task.status }
          },
          ocrArtifact: async (input: { artifactId: string; name: string; bytes: Buffer; entryId?: string }) => {
            const settings = ocrSettings.read()
            if (!settings.enabled) throw Object.assign(new Error('OCR 未启用，请先在左侧「⚙ 配置」里开启'), { status: 409 })
            if (settings.apiKey === undefined) throw Object.assign(new Error('OCR 缺少 API Key，请先在「⚙ 配置」里填写'), { status: 409 })
            const options = {
              baseUrl: settings.baseUrl,
              apiKey: settings.apiKey,
              model: settings.model,
              timeoutMs: settings.timeoutMs,
              maxPages: settings.maxPages,
            }
            const extension = extname(input.name).replace(/^\./u, '').toLowerCase()
            const media = extension === 'pdf' ? 'application/pdf'
              : extension === 'png' ? 'image/png'
                : extension === 'jpg' || extension === 'jpeg' ? 'image/jpeg'
                  : extension === 'webp' ? 'image/webp'
                    : extension === 'gif' ? 'image/gif'
                      : undefined
            if (media === undefined) throw Object.assign(new Error('只有图片和 PDF 可以手动识别；Office 始终走解析'), { status: 415 })
            const text = media === 'application/pdf'
              ? await recognizePdf(input.bytes, options)
              : await recognizeDocument(input.bytes, media, options)
            if (text === undefined || text.trim().length === 0) throw Object.assign(new Error('没有识别到文字'), { status: 422 })
            let entryId = input.entryId
            if (entryId === undefined) {
              const index = JSON.parse(await readFile(join(artifactsRoot ?? '', 'index.json'), 'utf8')) as { artifacts?: Record<string, { id?: string; entryId?: string }> }
              entryId = Object.values(index.artifacts ?? {}).find(item => item.id === input.artifactId)?.entryId
            }
            let savedEntry: { id: string; title: string; knowledgeBaseId: string } | undefined
            let targetKbId = 'default'
            let targetGroup = 'OCR 识别'
            let baseName = input.name.replace(/\.[^.]+$/u, '').trim() || input.name
            if (entryId !== undefined) {
              const entry = await managementProvider.get(entryId)
              if (entry !== undefined) {
                targetKbId = entry.knowledgeBaseId
                targetGroup = entry.group || 'OCR 识别'
                baseName = entry.title.replace(/\.[^.]+$/u, '').trim() || baseName
                const ocrSection = `## OCR 识别文本\n\n${text.trim()}`
                const body = entry.body.trim().length > 0 ? `${entry.body.trim()}\n\n${ocrSection}` : ocrSection
                await managementProvider.update(entry.id, { ...entry, body: body.slice(0, 46_000), tags: [...new Set([...entry.tags, 'ocr'])] }, undefined, entry.version)
              }
            }
            // OCR 识别后自动做结构化整理（有模型优先 LLM 提炼摘要/要点/小节，无模型走确定性规则排版）
            const route = await resolveWikiDefaultRoute().catch(() => undefined)
            const callModel = route
              ? async (request: { system: string; user: string; maxTokens: number }): Promise<string> => {
                  let out = ''
                  for await (const chunk of runtime.llm.stream({
                    provider: route.provider,
                    model: route.model,
                    system: request.system,
                    messages: [{ id: randomBytes(8).toString('hex'), role: 'user', content: [{ type: 'text', text: request.user }], source: { kind: 'plugin', plugin: 'dsh-knowledge:ocr-structure' } }],
                    maxTokens: request.maxTokens,
                    temperature: 0,
                  })) {
                    if (chunk.type === 'text-delta' && typeof (chunk as { text?: string }).text === 'string') out += (chunk as { text: string }).text
                  }
                  return out
                }
              : undefined
            const structured = await structureOcrMarkdown({
              title: baseName,
              sourceFileName: input.name,
              rawText: text,
              ...(callModel ? { callModel } : {}),
            })
            const mdTitle = `${baseName} (OCR).md`
            const mdBody = structured.markdown.slice(0, 46_000)
            const listed = await managementProvider.list({ knowledgeBaseId: targetKbId, status: 'active', limit: 200 })
            const existingMd = listed.items.find(item => item.title === mdTitle)
            if (existingMd !== undefined) {
              const updated = await managementProvider.update(
                existingMd.id,
                { ...existingMd, body: mdBody, tags: [...new Set([...existingMd.tags, 'ocr', 'structured'])] },
                undefined,
                existingMd.version,
              )
              savedEntry = { id: updated.id, title: updated.title, knowledgeBaseId: updated.knowledgeBaseId }
            } else {
              const created = await managementProvider.create({
                knowledgeBaseId: targetKbId,
                group: targetGroup,
                title: mdTitle,
                body: mdBody,
                type: 'fact',
                tags: ['ocr', 'structured'],
                scope: { kind: 'global' },
                confidence: 0.9,
              })
              savedEntry = { id: created.id, title: created.title, knowledgeBaseId: created.knowledgeBaseId }
            }
            return {
              chars: text.length,
              entryId: savedEntry.id,
              title: savedEntry.title,
              knowledgeBaseId: savedEntry.knowledgeBaseId,
              structuredMode: structured.mode,
              preview: mdBody.slice(0, 300),
            }
          },
          tencentDocs,
          knowledgeShares,
          ...(cloudSync === undefined ? {} : { cloudSync }),
        })
      }
    }
    refreshManagementApi = applyManagementApiRoute
    applyManagementApiRoute()
    httpRuntime.effect(() => () => { disposeManagementApi?.() }, 'dsh-knowledge.management-api')

    if (resolved.exposeWeb) {
      const disposeWeb = registerKnowledgeWeb(
        httpRuntime,
        resolved.webPath,
        LOCAL_MANAGEMENT_API_PREFIX,
        'same-origin',
        managementEmbedToken,
      )
      httpRuntime.effect(() => disposeWeb, 'dsh-knowledge.web')
    }

    applyPublicApiRoute(publicApiEnabled)
    httpRuntime.effect(() => () => { disposePublicApi?.() }, 'dsh-knowledge.public-api')

    const disposeControl = registerKnowledgeControl(httpRuntime, {
      current: () => activeConnection,
      canSwitchRemote: () => !publicApiEnabled,
      writable: resolved.connectionPath !== undefined,
      managementAvailable: () => resolved.exposeWeb && (activeConnection.backend === 'remote' || managementProvider !== undefined),
      ...resolved.exposeWeb
        ? { managementPath: `${resolved.webPath}?embed=${encodeURIComponent(managementEmbedToken)}` }
        : {},
      update: updateConnection,
    })
    httpRuntime.effect(() => disposeControl, 'dsh-knowledge.connection-control')

    const disposeWritebackControl = registerWritebackControl(httpRuntime, writebackQueue)
    if (disposeWritebackControl) httpRuntime.effect(() => disposeWritebackControl, 'dsh-knowledge.writeback-control')
    const disposeWritebackStatus = httpRuntime.webServer?.register({
      kind: 'exact',
      path: '/knowledge-control/v1/writeback-status',
      async handler(req, res) {
        try {
          if (req.method !== 'GET' && req.method !== 'POST') {
            res.writeHead(405, { allow: 'GET, POST' }).end()
            return
          }
          assertKnowledgeBrowserRequest(req, 'conversation-web')
          const url = new URL(req.url ?? '/', 'http://localhost')
          const sessionId = url.searchParams.get('sessionId')?.trim()
          const turn = Number(url.searchParams.get('turn'))
          if (!sessionId || !Number.isInteger(turn) || turn < 0) throw connectionError(400, 'sessionId and a non-negative integer turn are required')
          const key = `${sessionId}:${turn}`
          let state = writebackQueue?.status(key) ?? writebackStatuses.get(key)
          if (state === undefined) {
            // Transport failure is not authoritative absence. Return an error so
            // clients retain their last known state with a disconnected warning.
            const job = await provider.extractionJob(key)
            state = job === undefined ? undefined : statusFromExtractionJob(job, false)
            if (state && job?.status !== 'completed') {
              state = { ...state, summary: `${state.summary}（历史服务端记录；本客户端无恢复快照，请到发起回写的客户端核对）` }
            }
          }
          if (req.method === 'POST') {
            if (!writebackQueue) throw connectionError(409, '知识库回写已停用')
            const source = writebackSources.get(key)
            state = source ? writebackQueue.enqueue(source) : writebackQueue.status(key)?.buffered ? writebackQueue.flush(key) : writebackQueue.retry(key)
            writebackSources.delete(key)
            writebackStatuses.delete(key)
          }
          // An absent record is a successful status lookup, not a missing route.
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          }).end(JSON.stringify(state === undefined ? { status: 'missing' } : state))
        } catch (error) {
          sendControlError(res, error)
        }
      },
    })
    if (disposeWritebackStatus !== undefined) httpRuntime.effect(() => disposeWritebackStatus, 'dsh-knowledge.writeback-status')
    const disposeDream = httpRuntime.webServer?.register({
      kind: 'exact', path: '/knowledge-control/v1/dream',
      async handler(req, res) {
        try {
          assertKnowledgeBrowserRequest(req, 'management-web')
          if (req.method === 'GET') {
            if (dreamStore === undefined) {
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify({ enabled: false, reason: '没有本地数据目录' }))
              return
            }
            const state = await dreamStore.state()
            const day = localClock(Date.now(), dreamSettings().timeZone).day
            const entries = await dreamStore.readDay(day)
            const current = dreamSettings()
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify({
              enabled: current.enabled,
              time: current.time,
              timeZone: current.timeZone,
              baseName: current.baseName,
              maxInputChars: current.maxInputChars,
              retentionDays: current.retentionDays,
              today: day,
              todayTurns: entries.length,
              state,
            }))
            return
          }
          if (req.method === 'PUT') {
            const chunks: Buffer[] = []
            for await (const chunk of req) chunks.push(Buffer.from(chunk))
            const body = chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
            const patch: Parameters<typeof dreamSettingsStore.write>[0] = {}
            if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
            if (typeof body.time === 'string') patch.time = body.time
            if (typeof body.timeZone === 'string') patch.timeZone = body.timeZone
            if (typeof body.baseName === 'string') patch.baseName = body.baseName
            if (typeof body.maxInputChars === 'number') patch.maxInputChars = body.maxInputChars
            if (typeof body.retentionDays === 'number') patch.retentionDays = body.retentionDays
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(dreamSettingsStore.write(patch)))
            return
          }
            if (req.method === 'POST') {
            const chunks: Buffer[] = []
            for await (const chunk of req) chunks.push(Buffer.from(chunk))
            let body: { day?: string; all?: boolean } = {}
            try { body = chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8')) as { day?: string; all?: boolean } } catch { body = {} }
            const day = typeof body.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.day) ? body.day : undefined
            const scope = { ...day === undefined ? {} : { day }, ...body.all === true ? { all: true } : {} }
            const result = await runDreamNow(true, scope)
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(result))
            return
          }
          res.writeHead(405, { allow: 'GET, POST, PUT' }).end()
        } catch (error) {
          sendControlError(res, error)
        }
      },
    })
    // 规则自编辑：AI 根据 lint 结果与现有规则提出修订，用户审批后才生效。
    interface RuleProposal { id: string; rules: string; wikiSchema: string; reason: string; createdAt: number }
    const ruleProposals = new Map<string, RuleProposal>()
    const disposeRuleProposals = httpRuntime.webServer?.register({
      kind: 'exact', path: '/knowledge-control/v1/rule-proposals',
      async handler(req, res) {
        try {
          assertKnowledgeBrowserRequest(req, 'management-web')
          const url = new URL(req.url ?? '/', 'http://localhost')
          const rest = url.pathname.split('/').filter(Boolean).slice(3).join('/')
          const send = (status: number, value: unknown): void => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(value)) }
          if (req.method === 'GET') return send(200, { proposals: [...ruleProposals.values()].sort((a, b) => b.createdAt - a.createdAt) })
          if (req.method === 'POST' && rest === 'generate') {
            const route = await dreamRoute()
            if (route === undefined) throw Object.assign(new Error('没有可用的模型路由，无法生成规则建议'), { status: 409 })
            const current = rulesSettings.read()
            const lint = (provider as unknown as { lintWikiPages?: () => { findings?: unknown[]; summary?: string } }).lintWikiPages?.()
            const source = [
              '你是知识库的规则维护者。根据现有规则、Wiki Schema 与最近 lint 健康检查结果，提出更完善的规则。',
              '要求：规则要具体、可执行、按行写；保留已有有效规则，只增删改需要调整的部分；不要把一次性内容写进规则。',
              '只输出严格 JSON：{"rules":"完整的新规则文本","wikiSchema":"完整的新 Wiki Schema 文本","reason":"一句话说明改了什么"}。',
              '', '## 现有规则', current.rules || '（空）',
              '', '## 现有 Wiki Schema', current.wikiSchema, '',
              '## 最近 Wiki lint 结果', JSON.stringify(lint?.findings?.slice(0, 20) ?? [], null, 1).slice(0, 4000),
            ].join('\n')
            let text = ''
            for await (const chunk of runtime.llm.stream({
              provider: route.provider, model: route.model,
              system: '你只输出 JSON，不输出解释或代码围栏。',
              messages: [{ id: randomBytes(8).toString('hex'), role: 'user', source: { kind: 'plugin', plugin: 'dsh-knowledge:rule-proposal' }, content: [{ type: 'text', text: source }] }],
              temperature: 0.2, maxTokens: 2048,
            })) {
              if (chunk.type === 'text-delta' && typeof (chunk as { text?: string }).text === 'string') text += (chunk as { text: string }).text
            }
            const cleaned = text.replace(/^```(?:json)?\s*/u, '').replace(/\s*```$/u, '').trim()
            let parsed: { rules?: unknown; wikiSchema?: unknown; reason?: unknown }
            try { parsed = JSON.parse(cleaned) as typeof parsed } catch { throw Object.assign(new Error('模型返回的不是合法 JSON，请重试'), { status: 502 }) }
            if (typeof parsed.rules !== 'string' || typeof parsed.wikiSchema !== 'string') throw Object.assign(new Error('模型返回缺少 rules 或 wikiSchema'), { status: 502 })
            const proposal: RuleProposal = { id: randomBytes(8).toString('hex'), rules: parsed.rules, wikiSchema: parsed.wikiSchema, reason: typeof parsed.reason === 'string' ? parsed.reason : '', createdAt: Date.now() }
            ruleProposals.set(proposal.id, proposal)
            return send(201, proposal)
          }
          if (req.method === 'POST' && rest === 'decide') {
            const chunks: Buffer[] = []
            for await (const chunk of req) chunks.push(Buffer.from(chunk))
            const body = chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: string; decision?: string }
            const proposal = typeof body.id === 'string' ? ruleProposals.get(body.id) : undefined
            if (proposal === undefined) throw Object.assign(new Error('规则建议不存在或已处理'), { status: 404 })
            if (body.decision === 'approve') {
              rulesSettings.write({ rules: proposal.rules, wikiSchema: proposal.wikiSchema })
              writeWikiSchemaFile()
              ruleProposals.delete(proposal.id)
              return send(200, { status: 'approved', rulesSettings: rulesSettings.read() })
            }
            ruleProposals.delete(proposal.id)
            return send(200, { status: 'rejected' })
          }
          res.writeHead(405, { allow: "GET, POST" }).end()
        } catch (error) {
          sendControlError(res, error)
        }
      },
    })
    if (disposeRuleProposals !== undefined) httpRuntime.effect(() => disposeRuleProposals, 'dsh-knowledge.rule-proposals')
    if (disposeDream !== undefined) httpRuntime.effect(() => disposeDream, 'dsh-knowledge.dream')
    const disposeModelCatalog = httpRuntime.webServer?.register({
      kind: 'exact', path: '/knowledge-control/v1/models',
      async handler(req, res) {
        try {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }).end(); return }
          assertKnowledgeBrowserRequest(req, 'management-web')
          const providers = await Promise.all(runtime.llm.listProviders().map(async provider => ({
            ...provider, models: await runtime.llm.listModels(provider.id).catch(() => []),
          })))
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify({ providers }))
        } catch (error) {
          sendControlError(res, error)
        }
      },
    })
    if (disposeModelCatalog !== undefined) httpRuntime.effect(() => disposeModelCatalog, 'dsh-knowledge.model-catalog')
  }

  if (runtime.inject !== undefined) {
    runtime.inject(['webServer'], registerHttpSurfaces)
  } else if (runtime.webServer !== undefined) {
    registerHttpSurfaces(runtime)
  } else {
    runtime.logger.warn('dsh-knowledge: webServer is unavailable; management and connection settings are disabled')
  }

  if (resolved.extractionEnabled) {
    runtime.on('agent/turn-stopping', ({ agent, turn }) => {
      // 「自动入库」关闭时，整轮不进入抽取，也不写回。
      if (!rulesSettings.read().autoIngest) return
      // 1) Trinity 轻量会话后记忆捕获（非阻塞、不影响当前会话冻结的 L0 快照）
      if (provider.trinity !== undefined) {
        try {
          const events = agent.session.snapshotEvents()
          const userTexts: string[] = []
          for (const ev of events) {
            if (ev.type === 'message' || ev.type === 'user_message') {
              const role = String(ev.data.role ?? '')
              if (role === 'user' || ev.type === 'user_message') {
                const rawText = typeof ev.data.text === 'string'
                  ? ev.data.text
                  : Array.isArray(ev.data.content)
                    ? (ev.data.content as Array<{ text?: string }>).map(b => b.text ?? '').join('\n')
                    : ''
                if (rawText.trim()) userTexts.push(rawText.trim())
              }
            }
          }
          const latestUser = userTexts[userTexts.length - 1] ?? ''
          if (latestUser.length >= 12) {
            const matched = provider.trinity.matchScenes(latestUser, agent.session.header?.cwd, 1)[0]
            const sceneId = matched?.id ?? 'scene:general'
            const isConstraint = /(以后|永远|不要|必须|偏好|习惯|默认|请用|一律|禁止)/u.test(latestUser)
            const summary = latestUser.replace(/\s+/gu, ' ').slice(0, 120)
            const saved = provider.trinity.saveMemory({
              sceneId,
              kind: isConstraint ? 'constraint' : 'episodic',
              summary,
              detail: latestUser.slice(0, 800),
              confidence: isConstraint ? 0.85 : 0.65,
              sourceSessionId: agent.session.id,
            })
            const writeNodeId = `writeback:memory:${saved.item.id}`
            provider.trinity.recordDagNode({
              sessionId: agent.session.id,
              nodeId: writeNodeId,
              nodeKind: 'writeback',
              label: `自动沉淀记忆: ${saved.item.summary.slice(0, 28)}`,
              refId: saved.item.id,
              meta: { kind: saved.item.kind, action: saved.action },
              turn,
            })
            provider.trinity.recordDagEdge({
              sessionId: agent.session.id,
              fromNodeId: `turn:${agent.session.id}:${turn}`,
              toNodeId: writeNodeId,
              relation: 'writes_back',
              turn,
            })
          }
        } catch (error) {
          runtime.logger.warn(`dsh-knowledge: post-turn memory capture failed open: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      const key = `${agent.session.id}:${turn}`
      let work: WritebackWork | undefined
      try {
        const snapshot = coordinator.capture(agent.session, turn)
        if (snapshot) work = { snapshot, destination: destination() }
        if (work) writebackQueue!.enqueue(work)
        else writebackQueue!.completeEmpty(key, agent.session.id)
        writebackStatuses.delete(key)
        writebackSources.delete(key)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        // Disk/queue failures are explicit; never pretend an unsaved job succeeded.
        rememberWritebackStatus(writebackStatuses, writebackSources, key, {
          status: 'failed', summary: '知识库回写 · 未能可靠入队', error: message, retryable: work !== undefined,
        })
        if (work) writebackSources.set(key, work)
        runtime.logger.warn(`dsh-knowledge: writeback enqueue failed: ${message}`)
      }
    })
    writebackQueue?.start()
  }

  if (managementProvider !== undefined) {
    const sleepTimer = setInterval(() => {
      try {
        managementProvider.trinity.runSleepConsolidation(rulesSettings.read().forgetting)
      } catch (error) {
        runtime.logger.warn(`dsh-knowledge: sleep consolidation failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }, 30 * 60 * 1000)
    sleepTimer.unref?.()
  }

  runtime.effect(() => async () => {
    await writebackQueue?.close()
    cloudSync?.dispose()
    await coordinator.close()
    await providerRouter.close()
    await localNoteVault?.close()
    await managementProvider?.close()
  }, 'dsh-knowledge.close')

  runtime.logger.info(`dsh-knowledge: ${provider.mode} provider ready`)
}

function statusFromExtractionResult(result: Awaited<ReturnType<ExtractionCoordinator['run']>>): WritebackStatus {
  if (result.status === 'unmounted') return { status: 'completed', summary: '知识库回写 · 未挂载可写知识库', retryable: false }
  if (result.status === 'skipped') return { status: 'completed', summary: '知识库回写 · 当前回答无可提取内容', retryable: false, empty: true }
  if (result.status === 'duplicate') return { status: 'completed', summary: '知识库回写 · 已处理', retryable: false }
  if (result.candidateCount === 0) return { status: 'completed', summary: '知识库回写 · 无需收录', retryable: false, empty: true }
  return {
    status: 'completed',
    summary: summarizeWritebackCounts(result.bases),
    retryable: false,
    destinations: result.destinations,
  }
}

function statusFromExtractionJob(job: ExtractionJobRecord, retryable: boolean): WritebackStatus {
  if (job.status === 'running') return { status: 'running', summary: '知识库回写 · 正在处理', retryable: false }
  if (job.status === 'failed') return {
    status: 'failed', summary: '知识库回写 · 失败', error: job.lastError ?? '知识库回写失败', retryable,
  }
  const completion = job.completion
  if (completion === undefined) return {
    status: 'completed', summary: job.candidateCount > 0 ? `知识库回写 · 已处理 ${job.candidateCount} 项` : '知识库回写 · 无需收录', retryable: false,
  }
  if (completion.outcome === 'unmounted') return { status: 'completed', summary: '知识库回写 · 未挂载可写知识库', retryable: false }
  if (completion.outcome === 'skipped') return { status: 'completed', summary: '知识库回写 · 当前回答无可提取内容', retryable: false, empty: true }
  if (completion.candidateCount === 0) return { status: 'completed', summary: '知识库回写 · 无需收录', retryable: false, empty: true }
  const grouped = new Map<string, { name: string; directCount: number; auditCount: number }>()
  for (const destination of completion.destinations) {
    const current = grouped.get(destination.knowledgeBaseId) ?? {
      name: destination.knowledgeBaseName, directCount: 0, auditCount: 0,
    }
    if (destination.disposition === 'written') current.directCount += 1
    else current.auditCount += 1
    grouped.set(destination.knowledgeBaseId, current)
  }
  return {
    status: 'completed',
    summary: grouped.size === 0
      ? `知识库回写 · 已处理 ${completion.candidateCount} 项`
      : summarizeWritebackCounts([...grouped.values()]),
    retryable: false,
    destinations: completion.destinations,
  }
}

function summarizeWritebackCounts(bases: Array<{ name: string; directCount: number; auditCount: number }>): string {
  return `知识库回写 · ${bases.map(base => {
    const parts = [base.directCount > 0 ? `直写 ${base.directCount}` : '', base.auditCount > 0 ? `待审 ${base.auditCount}` : ''].filter(Boolean)
    return `${base.name}：${parts.join('、')}`
  }).join('；')}`
}

function rememberWritebackStatus(
  statuses: Map<string, WritebackStatus>,
  sources: Map<string, WritebackWork>,
  key: string,
  state: WritebackStatus,
): void {
  statuses.set(key, state)
  while (statuses.size > 1000) {
    const oldest = statuses.keys().next().value as string | undefined
    if (oldest === undefined) break
    statuses.delete(oldest)
    sources.delete(oldest)
  }
}

function publicConnectionError(error: unknown): Error {
  if (error instanceof RemoteProviderError) {
    if (error.status === 401) return connectionError(400, '客户端令牌无效或已被撤销。')
    if (error.status === 403) return connectionError(400, '客户端令牌没有读取该知识库的权限。')
    if (error.status === 404) return connectionError(400, '服务器地址不是有效的知识库 API 地址。')
    if (error.status === 0) return connectionError(400, '无法连接远程知识库，请检查地址、网络和证书。')
    return connectionError(400, `远程知识库验证失败（HTTP ${error.status}）。`)
  }
  if (error instanceof Error && typeof (error as Error & { status?: unknown }).status === 'number') return error
  if (error instanceof Error) {
    if (/server URL and client token|24 characters/i.test(error.message)) return connectionError(400, '首次连接需要填写至少 24 个字符的客户端令牌。')
    if (/HTTPS/i.test(error.message)) return connectionError(400, '远程知识库必须使用 HTTPS。')
    if (/timeout/i.test(error.message)) return connectionError(400, '请求超时时间不正确。')
    if (/databasePath/i.test(error.message)) return connectionError(409, '当前 DSH 没有可用的本地知识库。')
  }
  return error instanceof Error ? error : new Error(String(error))
}

function connectionError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status })
}

function sendControlError(res: { writeHead(status: number, headers?: Record<string, string>): { end(body?: string): void } }, error: unknown): void {
  const status = error instanceof Error && typeof (error as Error & { status?: unknown }).status === 'number'
    ? (error as Error & { status: number }).status
    : 500
  const message = status >= 500 ? 'internal knowledge control error' : error instanceof Error ? error.message : String(error)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  }).end(JSON.stringify({ error: message }))
}

function describeMeeting(value: unknown): string {
  if (typeof value === 'string') return value.trim().slice(0, 120) || '会议助手已就绪'
  if (Array.isArray(value)) {
    for (const item of value) {
      const text = describeMeeting(item)
      if (text.length > 0 && text !== '会议助手已就绪') return text
    }
    return '会议助手已就绪'
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    if (record.listening === true || record.running === true || record.active === true || record.inMeeting === true) return '会议助手正在听'
    const meeting = record.meeting
    const title = typeof record.title === 'string' ? record.title
      : meeting !== null && typeof meeting === 'object' && typeof (meeting as Record<string, unknown>).title === 'string'
        ? String((meeting as Record<string, unknown>).title)
        : undefined
    if (title) return `会议助手 · ${title.slice(0, 80)}`
    if (typeof record.state === 'string' && record.state.trim().length > 0) return `会议助手 · ${record.state.trim().slice(0, 80)}`
    if (typeof record.summary === 'string' && record.summary.trim().length > 0) return record.summary.trim().slice(0, 120)
  }
  return '会议助手已就绪'
}
