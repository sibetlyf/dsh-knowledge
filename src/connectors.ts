import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { BASE_MY_MATERIALS } from './default-bases.js'
import { normalizeDraft, nowIso } from './domain.js'
import type { LocalKnowledgeProvider } from './local-provider.js'
import type { RuntimeContextLike } from './runtime.js'

const execFileAsync = promisify(execFile)

export type ExternalDocProviderId = 'tencent-docs' | 'feishu' | 'notion' | 'wps'

export interface RemoteSourceRecord {
  entryId: string
  provider: ExternalDocProviderId
  providerLabel: string
  remoteUrl: string
  remoteId: string
  remoteUpdatedAt: string
  lastSyncedAt: string
}

export interface ConnectorStatusItem {
  id: ExternalDocProviderId
  label: string
  domains: string[]
  mode: 'mcp' | 'cli' | 'custom_mcp'
  status: 'ready' | 'needs_auth' | 'not_installed'
  packageName?: string
  installCmd: string
  hint: string
  matchedTools: string[]
}

export interface MatchedExternalDoc {
  provider: ExternalDocProviderId
  providerLabel: string
  remoteUrl: string
  remoteId: string
  targetGroup: string
}

export interface ExternalDocImportResult {
  ok: true
  action: 'created' | 'updated' | 'unchanged'
  entryId: string
  knowledgeBaseId: string
  title: string
  group: string
  remoteSource: RemoteSourceRecord
}

interface ToolSchemaLike {
  name: string
  parameters?: { properties?: Record<string, unknown>; required?: string[] }
}

interface ToolServiceLike {
  schemas?(scope?: unknown): ToolSchemaLike[]
  execute?(input: {
    name: string
    arguments: unknown
    signal: AbortSignal
    callId: never
  }): Promise<{ isError?: boolean; value?: unknown; content?: unknown }>
}

/** 远端外部文档元数据表：记录每条外部文档的来源平台、原链接、远端 ID 与更新时间。 */
export class RemoteSourceStore {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS knowledge_remote_sources (
        entry_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        provider_label TEXT NOT NULL,
        remote_url TEXT NOT NULL,
        remote_id TEXT NOT NULL,
        remote_updated_at TEXT NOT NULL,
        last_synced_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_knowledge_remote_provider_id
        ON knowledge_remote_sources(provider, remote_id);
    `)
  }

  upsert(record: RemoteSourceRecord): RemoteSourceRecord {
    this.db.prepare(`
      INSERT INTO knowledge_remote_sources (
        entry_id, provider, provider_label, remote_url, remote_id, remote_updated_at, last_synced_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(entry_id) DO UPDATE SET
        provider = excluded.provider,
        provider_label = excluded.provider_label,
        remote_url = excluded.remote_url,
        remote_id = excluded.remote_id,
        remote_updated_at = excluded.remote_updated_at,
        last_synced_at = excluded.last_synced_at
    `).run(
      record.entryId,
      record.provider,
      record.providerLabel,
      record.remoteUrl,
      record.remoteId,
      record.remoteUpdatedAt,
      record.lastSyncedAt,
    )
    return record
  }

  getByEntry(entryId: string): RemoteSourceRecord | undefined {
    const row = this.db.prepare(
      'SELECT entry_id, provider, provider_label, remote_url, remote_id, remote_updated_at, last_synced_at FROM knowledge_remote_sources WHERE entry_id = ?',
    ).get(entryId) as Record<string, unknown> | undefined
    return row ? this.mapRow(row) : undefined
  }

  findByRemote(provider: ExternalDocProviderId, remoteId: string): RemoteSourceRecord | undefined {
    const row = this.db.prepare(
      'SELECT entry_id, provider, provider_label, remote_url, remote_id, remote_updated_at, last_synced_at FROM knowledge_remote_sources WHERE provider = ? AND remote_id = ? LIMIT 1',
    ).get(provider, remoteId) as Record<string, unknown> | undefined
    return row ? this.mapRow(row) : undefined
  }

  deleteByEntry(entryId: string): void {
    this.db.prepare('DELETE FROM knowledge_remote_sources WHERE entry_id = ?').run(entryId)
  }

  private mapRow(row: Record<string, unknown>): RemoteSourceRecord {
    return {
      entryId: String(row.entry_id),
      provider: String(row.provider) as ExternalDocProviderId,
      providerLabel: String(row.provider_label),
      remoteUrl: String(row.remote_url),
      remoteId: String(row.remote_id),
      remoteUpdatedAt: String(row.remote_updated_at),
      lastSyncedAt: String(row.last_synced_at),
    }
  }
}

interface ProviderMeta {
  id: ExternalDocProviderId
  label: string
  domains: string[]
  mode: 'mcp' | 'cli' | 'custom_mcp'
  packageName?: string
  installCmd: string
  hint: string
  toolPattern: RegExp
}

const PROVIDERS: readonly ProviderMeta[] = [
  {
    id: 'tencent-docs',
    label: '腾讯文档',
    domains: ['docs.qq.com'],
    mode: 'mcp',
    packageName: '@deepseek-ai/dsh-tencent-docs',
    installCmd: 'dsh plugin add @deepseek-ai/dsh-tencent-docs',
    hint: '在 DSH 插件页「连接器」安装腾讯文档并完成 OAuth 授权',
    toolPattern: /tencent.?doc|docs.?qq|smartsheet/iu,
  },
  {
    id: 'feishu',
    label: '飞书文档',
    domains: ['feishu.cn', 'larkoffice.com', 'larksuite.com'],
    mode: 'cli',
    packageName: '@deepseek-ai/dsh-feishu',
    installCmd: 'dsh plugin add @deepseek-ai/dsh-feishu',
    hint: '在 DSH 插件页「连接器」安装飞书并完成 lark-cli 登录授权',
    toolPattern: /feishu|lark/iu,
  },
  {
    id: 'notion',
    label: 'Notion',
    domains: ['notion.so', 'notion.site'],
    mode: 'mcp',
    packageName: '@deepseek-ai/dsh-notion',
    installCmd: 'dsh plugin add @deepseek-ai/dsh-notion',
    hint: '在 DSH 插件页「连接器」安装 Notion 并完成 OAuth 授权',
    toolPattern: /notion/iu,
  },
  {
    id: 'wps',
    label: '金山文档',
    domains: ['kdocs.cn', 'wps.cn'],
    mode: 'custom_mcp',
    installCmd: '在 DSH 插件页 → 连接器 → 添加自定义 MCP 服务器（WPS / 金山文档）',
    hint: '配置自定义 WPS / 金山文档 MCP；公开分享链接也可尝试直接抓取',
    toolPattern: /\bwps\b|kdocs|kingsoft/iu,
  },
]

const PROVIDER_BY_ID = new Map(PROVIDERS.map(p => [p.id, p]))

/** 按域名识别外部文档链接，返回归属平台、远端 ID 与标准归档分组。 */
export function matchExternalDocUrl(rawUrl: string): MatchedExternalDoc | undefined {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
  const host = parsed.hostname.toLowerCase()
  const pathParts = parsed.pathname.split('/').filter(Boolean)

  // 1) 腾讯文档 docs.qq.com/<type>/<docId>
  if (host === 'docs.qq.com' || host.endsWith('.docs.qq.com')) {
    const docId = pathParts[pathParts.length - 1] || parsed.pathname
    return {
      provider: 'tencent-docs',
      providerLabel: '腾讯文档',
      remoteUrl: parsed.toString(),
      remoteId: docId,
      targetGroup: '外部文档/腾讯文档',
    }
  }

  // 2) 飞书文档 *.feishu.cn / *.larkoffice.com / *.larksuite.com
  if (
    host === 'feishu.cn' || host.endsWith('.feishu.cn')
    || host === 'larkoffice.com' || host.endsWith('.larkoffice.com')
    || host === 'larksuite.com' || host.endsWith('.larksuite.com')
  ) {
    const docId = pathParts[pathParts.length - 1] || parsed.pathname
    return {
      provider: 'feishu',
      providerLabel: '飞书文档',
      remoteUrl: parsed.toString(),
      remoteId: docId,
      targetGroup: '外部文档/飞书文档',
    }
  }

  // 3) Notion notion.so / *.notion.site
  if (host === 'notion.so' || host.endsWith('.notion.so') || host === 'notion.site' || host.endsWith('.notion.site')) {
    const lastSeg = pathParts[pathParts.length - 1] ?? ''
    const hexMatch = lastSeg.match(/([0-9a-f]{32})$/iu) ?? parsed.pathname.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/iu)
    const remoteId = hexMatch ? hexMatch[1]!.replace(/-/g, '') : (lastSeg || parsed.pathname)
    return {
      provider: 'notion',
      providerLabel: 'Notion',
      remoteUrl: parsed.toString(),
      remoteId,
      targetGroup: '外部文档/Notion',
    }
  }

  // 4) 金山文档 / WPS kdocs.cn / wps.cn
  if (
    host === 'kdocs.cn' || host.endsWith('.kdocs.cn')
    || host === 'wps.cn' || host.endsWith('.wps.cn')
  ) {
    const docId = pathParts[pathParts.length - 1] || parsed.pathname
    return {
      provider: 'wps',
      providerLabel: '金山文档',
      remoteUrl: parsed.toString(),
      remoteId: docId,
      targetGroup: '外部文档/金山文档',
    }
  }

  return undefined
}

export class ExternalConnectorNotReadyError extends Error {
  readonly code = 'CONNECTOR_NOT_READY'
  constructor(
    readonly connector: ConnectorStatusItem,
    message?: string,
  ) {
    super(message ?? `${connector.label}连接器尚未就绪：${connector.hint}`)
    this.name = 'ExternalConnectorNotReadyError'
  }
}

export interface ExternalDocConnectorDeps {
  runtime: RuntimeContextLike
  provider: LocalKnowledgeProvider
  /** 可选：读取普通网页公开链接的兜底函数（主要用于未配 MCP 时的金山文档公开分享页）。 */
  fetchPublicFallback?: (url: string, signal?: AbortSignal) => Promise<{ title: string; body: string } | undefined>
  /** 可选：测试注入的 CLI 执行器（飞书 lark-cli）。 */
  execCli?: (bin: string, args: string[], signal?: AbortSignal) => Promise<{ stdout: string; stderr: string }>
  /** 可选：DSH profile 目录（默认 ~/.dsh/profiles/web），用于检测包是否已安装。 */
  profileDir?: string
}

export class ExternalDocConnectorManager {
  private readonly runtime: RuntimeContextLike
  private readonly provider: LocalKnowledgeProvider
  private readonly fetchPublicFallback?: (url: string, signal?: AbortSignal) => Promise<{ title: string; body: string } | undefined>
  private readonly execCli: (bin: string, args: string[], signal?: AbortSignal) => Promise<{ stdout: string; stderr: string }>
  private readonly profileDir: string
  private cliCheckCache?: { at: number; larkAvailable: boolean }

  constructor(deps: ExternalDocConnectorDeps) {
    this.runtime = deps.runtime
    this.provider = deps.provider
    if (deps.fetchPublicFallback !== undefined) this.fetchPublicFallback = deps.fetchPublicFallback
    this.execCli = deps.execCli ?? (async (bin, args, signal) => {
      const res = await execFileAsync(bin, args, {
        timeout: 25_000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      })
      return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') }
    })
    this.profileDir = deps.profileDir ?? join(homedir(), '.dsh', 'profiles', 'web')
  }

  private getToolService(): ToolServiceLike | undefined {
    return (this.runtime.get('tools') ?? this.runtime.tools) as ToolServiceLike | undefined
  }

  private listInstalledPackages(): Set<string> {
    const installed = new Set<string>()
    try {
      const pkgPath = join(this.profileDir, 'package.json')
      if (!existsSync(pkgPath)) return installed
      const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        dependencies?: Record<string, string>
        dsh?: { profile?: { bundles?: string[] } }
      }
      for (const name of Object.keys(parsed.dependencies ?? {})) installed.add(name)
      for (const name of parsed.dsh?.profile?.bundles ?? []) installed.add(name)
    } catch { /* ignore */ }
    return installed
  }

  private async isLarkCliReady(signal?: AbortSignal): Promise<boolean> {
    const now = Date.now()
    if (this.cliCheckCache && now - this.cliCheckCache.at < 30_000) {
      return this.cliCheckCache.larkAvailable
    }
    try {
      await this.execCli('lark-cli', ['--version'], signal)
      this.cliCheckCache = { at: now, larkAvailable: true }
      return true
    } catch {
      this.cliCheckCache = { at: now, larkAvailable: false }
      return false
    }
  }

  /** 检测 4 大文档平台连接器的当前状态（已就绪 / 未授权 / 未安装）。 */
  async getStatuses(signal?: AbortSignal): Promise<ConnectorStatusItem[]> {
    const tools = this.getToolService()
    const schemas = tools?.schemas?.() ?? []
    const installed = this.listInstalledPackages()
    const larkReady = await this.isLarkCliReady(signal)

    return PROVIDERS.map(meta => {
      const matched = schemas.filter(s => meta.toolPattern.test(s.name)).map(s => s.name)
      const pkgInstalled = meta.packageName ? installed.has(meta.packageName) : false
      let status: ConnectorStatusItem['status'] = 'not_installed'
      if (matched.length > 0) {
        status = 'ready'
      } else if (meta.id === 'feishu' && larkReady) {
        status = 'ready'
      } else if (pkgInstalled) {
        status = 'needs_auth'
      }
      return {
        id: meta.id,
        label: meta.label,
        domains: [...meta.domains],
        mode: meta.mode,
        status,
        ...(meta.packageName ? { packageName: meta.packageName } : {}),
        installCmd: meta.installCmd,
        hint: meta.hint,
        matchedTools: matched,
      }
    })
  }

  /** 粘贴外部文档链接导入到「我的上传 / 外部文档 / <平台名>」，按 remoteId 自动去重更新。 */
  async importFromUrl(
    rawUrl: string,
    options?: { knowledgeBaseId?: string; title?: string; signal?: AbortSignal },
  ): Promise<ExternalDocImportResult> {
    const matched = matchExternalDocUrl(rawUrl)
    if (!matched) {
      throw new Error('该链接不属于腾讯文档、飞书文档、Notion 或金山文档')
    }
    const fetched = await this.fetchRemoteDocument(matched, options?.signal)
    const now = nowIso()
    const title = options?.title?.trim() || fetched.title || `${matched.providerLabel} · ${matched.remoteId.slice(0, 12)}`
    const remoteUpdatedAt = fetched.remoteUpdatedAt || now

    // 确定目标知识库：默认「我的上传」
    const kbId = await this.resolveTargetBaseId(options?.knowledgeBaseId)
    const existingRemote = this.provider.remoteSources.findByRemote(matched.provider, matched.remoteId)
    const existingEntry = existingRemote ? await this.provider.get(existingRemote.entryId).catch(() => undefined) : undefined

    const tags = ['外部文档', matched.providerLabel, `remote:${matched.provider}`]

    if (existingEntry && existingEntry.status === 'active') {
      const unchanged = existingEntry.body.trim() === fetched.body.trim() && existingEntry.title === title
      const nextEntry = unchanged
        ? existingEntry
        : await this.provider.update(
            existingEntry.id,
            normalizeDraft({
              knowledgeBaseId: existingEntry.knowledgeBaseId,
              title,
              body: fetched.body,
              group: existingEntry.group || matched.targetGroup,
              type: existingEntry.type,
              tags: [...new Set([...existingEntry.tags, ...tags])],
              scope: existingEntry.scope,
              confidence: existingEntry.confidence,
            }),
            options?.signal,
            existingEntry.version,
          )
      const remoteSource = this.provider.remoteSources.upsert({
        entryId: nextEntry.id,
        provider: matched.provider,
        providerLabel: matched.providerLabel,
        remoteUrl: matched.remoteUrl,
        remoteId: matched.remoteId,
        remoteUpdatedAt,
        lastSyncedAt: now,
      })
      return {
        ok: true,
        action: unchanged ? 'unchanged' : 'updated',
        entryId: nextEntry.id,
        knowledgeBaseId: nextEntry.knowledgeBaseId,
        title: nextEntry.title,
        group: nextEntry.group ?? matched.targetGroup,
        remoteSource,
      }
    }

    const created = await this.provider.create(normalizeDraft({
      knowledgeBaseId: kbId,
      title,
      body: fetched.body,
      group: matched.targetGroup,
      type: 'fact',
      tags,
      scope: { kind: 'global' },
      confidence: 0.9,
    }))
    const remoteSource = this.provider.remoteSources.upsert({
      entryId: created.id,
      provider: matched.provider,
      providerLabel: matched.providerLabel,
      remoteUrl: matched.remoteUrl,
      remoteId: matched.remoteId,
      remoteUpdatedAt,
      lastSyncedAt: now,
    })
    return {
      ok: true,
      action: 'created',
      entryId: created.id,
      knowledgeBaseId: created.knowledgeBaseId,
      title: created.title,
      group: created.group ?? matched.targetGroup,
      remoteSource,
    }
  }

  /** 对已导入的外部文档条目执行「立即拉取更新」。 */
  async syncEntry(entryId: string, signal?: AbortSignal): Promise<ExternalDocImportResult> {
    const remote = this.provider.remoteSources.getByEntry(entryId)
    if (!remote) {
      throw new Error('该文档未关联外部文档来源，无法拉取远端更新')
    }
    const entry = await this.provider.get(entryId)
    if (!entry) throw new Error('文档不存在')
    return this.importFromUrl(remote.remoteUrl, {
      knowledgeBaseId: entry.knowledgeBaseId,
      ...(signal ? { signal } : {}),
    })
  }

  private async resolveTargetBaseId(explicitId?: string): Promise<string> {
    if (explicitId) {
      const base = await this.provider.getKnowledgeBase(explicitId)
      if (base && base.status === 'active') return base.id
    }
    const bases = await this.provider.listKnowledgeBases()
    const uploadBase = bases.find(b => b.status === 'active' && b.name === BASE_MY_MATERIALS)
    if (uploadBase) return uploadBase.id
    const created = await this.provider.createKnowledgeBase({
      name: BASE_MY_MATERIALS,
      description: '用户上传的文档、论文、网页抓取与外部连接器文档',
      defaultTags: [],
      extractionInstructions: '',
      writebackPolicy: 'conservative',
    })
    return created.id
  }

  private async fetchRemoteDocument(
    matched: MatchedExternalDoc,
    signal?: AbortSignal,
  ): Promise<{ title: string; body: string; remoteUpdatedAt?: string }> {
    const meta = PROVIDER_BY_ID.get(matched.provider)!
    const tools = this.getToolService()
    const schemas = tools?.schemas?.() ?? []
    const matchedSchemas = schemas.filter(s => meta.toolPattern.test(s.name))

    // 1) 优先通过已连接的 MCP 工具拉取正文（腾讯文档 / Notion / 自定义 WPS MCP / 飞书 MCP）
    if (tools?.execute && matchedSchemas.length > 0) {
      const readTool = pickReadTool(matchedSchemas, matched.provider)
      if (readTool) {
        const args = buildReadArgs(readTool, matched)
        const res = await tools.execute({
          name: readTool.name,
          arguments: args,
          signal: signal ?? AbortSignal.timeout(30_000),
          callId: `knowledge-connector:${matched.provider}:${Date.now()}` as never,
        })
        if (res.isError) {
          throw new Error(`连接器工具 ${readTool.name} 返回错误：${extractText(res.value ?? res.content).slice(0, 300)}`)
        }
        const parsed = parseToolPayload(res.value ?? res.content, matched)
        if (parsed.body.trim().length > 0) return parsed
      }
    }

    // 2) 飞书文档：通过 DSH 官方 @deepseek-ai/dsh-feishu 托管的 lark-cli 拉取正文
    if (matched.provider === 'feishu' && await this.isLarkCliReady(signal)) {
      const cliResult = await this.fetchFeishuViaCli(matched, signal)
      if (cliResult && cliResult.body.trim().length > 0) return cliResult
    }

    // 3) 金山文档等未配 MCP 时，允许尝试公开分享链接抓取兜底
    if (matched.provider === 'wps' && this.fetchPublicFallback) {
      const fallback = await this.fetchPublicFallback(matched.remoteUrl, signal).catch(() => undefined)
      if (fallback && fallback.body.trim().length > 80) {
        return { title: fallback.title, body: fallback.body }
      }
    }

    const statuses = await this.getStatuses(signal)
    const status = statuses.find(s => s.id === matched.provider)!
    throw new ExternalConnectorNotReadyError(status)
  }

  private async fetchFeishuViaCli(
    matched: MatchedExternalDoc,
    signal?: AbortSignal,
  ): Promise<{ title: string; body: string; remoteUpdatedAt?: string } | undefined> {
    // 兼容常见 lark-cli 文档读取子命令
    const attempts: string[][] = [
      ['docs', 'read', matched.remoteUrl],
      ['doc', 'read', matched.remoteUrl],
      ['docx', 'get', matched.remoteId],
    ]
    for (const args of attempts) {
      try {
        const { stdout } = await this.execCli('lark-cli', args, signal)
        if (stdout.trim().length > 0) {
          return parseToolPayload(stdout, matched)
        }
      } catch { /* try next */ }
    }
    return undefined
  }
}

function pickReadTool(schemas: ToolSchemaLike[], provider: ExternalDocProviderId): ToolSchemaLike | undefined {
  const rank = (name: string): number => {
    const n = name.toLowerCase()
    if (provider === 'notion') {
      if (n.includes('fetch') || n.includes('get_page') || n.includes('retrieve_page') || n.includes('read')) return 100
      if (n.includes('block') && n.includes('get')) return 80
    }
    if (n.includes('read') || n.includes('fetch') || n.includes('get_doc') || n.includes('get_content') || n.includes('export')) return 95
    if (n.includes('get') || n.includes('detail') || n.includes('info')) return 70
    return 10
  }
  return [...schemas].sort((a, b) => rank(b.name) - rank(a.name))[0]
}

function buildReadArgs(tool: ToolSchemaLike, matched: MatchedExternalDoc): Record<string, unknown> {
  const props = tool.parameters?.properties ?? {}
  const keys = Object.keys(props)
  const args: Record<string, unknown> = {}
  if (keys.includes('url')) args.url = matched.remoteUrl
  else if (keys.includes('doc_url')) args.doc_url = matched.remoteUrl
  else if (keys.includes('link')) args.link = matched.remoteUrl
  else if (keys.includes('id')) args.id = matched.remoteId
  else if (keys.includes('page_id')) args.page_id = matched.remoteId
  else if (keys.includes('doc_id')) args.doc_id = matched.remoteId
  else if (keys.includes('document_id')) args.document_id = matched.remoteId
  else if (keys.includes('file_id')) args.file_id = matched.remoteId
  else args.url = matched.remoteUrl
  return args
}

function extractText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value.map(item => {
      if (typeof item === 'string') return item
      if (item && typeof item === 'object' && 'text' in item && typeof (item as { text?: unknown }).text === 'string') {
        return (item as { text: string }).text
      }
      return JSON.stringify(item)
    }).join('\n')
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>
    for (const key of ['markdown', 'content', 'body', 'text']) {
      if (typeof rec[key] === 'string' && rec[key].trim().length > 0) return rec[key] as string
    }
    return JSON.stringify(value, null, 2)
  }
  return ''
}

function parseToolPayload(
  raw: unknown,
  matched: MatchedExternalDoc,
): { title: string; body: string; remoteUpdatedAt?: string } {
  let obj: Record<string, unknown> | undefined
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try { obj = JSON.parse(trimmed) as Record<string, unknown> } catch { /* plain text */ }
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>
  }

  const body = extractText(obj ?? raw).trim()
  let title = ''
  let remoteUpdatedAt: string | undefined
  if (obj) {
    for (const k of ['title', 'name', 'doc_title', 'page_title']) {
      if (typeof obj[k] === 'string' && (obj[k] as string).trim().length > 0) {
        title = (obj[k] as string).trim()
        break
      }
    }
    for (const k of ['updatedAt', 'updated_at', 'last_edited_time', 'modify_time', 'mtime']) {
      if (typeof obj[k] === 'string' && (obj[k] as string).trim().length > 0) {
        remoteUpdatedAt = (obj[k] as string).trim()
        break
      }
    }
  }
  if (!title) {
    const h1 = body.match(/^#\s+(.+)$/mu)
    if (h1?.[1]) title = h1[1].trim()
  }
  if (!title) title = `${matched.providerLabel} · ${matched.remoteId.slice(0, 12)}`
  return {
    title,
    body,
    ...(remoteUpdatedAt ? { remoteUpdatedAt } : {}),
  }
}
