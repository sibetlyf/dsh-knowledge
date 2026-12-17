import Schema from '@deepseek-ai/schemastery'
import { isIP } from 'node:net'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, parse } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeRemoteKnowledgeUrl } from './remote-url.js'

export interface Config {
  backend: 'local' | 'remote'
  databasePath?: string
  remoteUrl?: string
  remoteToken?: string
  remoteTimeoutMs: number
  connectionPath?: string
  writebackQueuePath?: string
  exposeApi: boolean
  apiToken?: string
  apiPrefix: string
  exposeWeb: boolean
  webPath: string
  extractionEnabled: boolean
  extractionProvider?: string
  extractionModel?: string
  extractionMaxTokens: number
  extractionTimeoutMs: number
  extractionMaxInputChars: number
  ocrEnabled: boolean
  ocrBaseUrl: string
  ocrApiKey?: string
  ocrModel: string
  ocrTimeoutMs: number
  autoArchiveEnabled: boolean
  autoArchiveAfterDays: number
  autoArchiveGroups: string[]
  gitSyncPath?: string
  gitRemoteUrl?: string
  gitBranch: string
  gitToken?: string
  gitAutoPush: boolean
  gitPushIntervalMinutes: number
  gitAuthorName: string
  gitAuthorEmail: string
  wikiProvider: string
  wikiModel: string
  skillProvider: string
  skillModel: string
  defaultScope: 'project' | 'global'
  autoRecallLimit: number
  autoRecallMinScore: number
  recallMaxChars: number
  trustedShareOrigins: string[]
  artifactArchiveEnabled: boolean
  artifactArchivePath?: string
  artifactArchiveBaseName: string
  artifactArchiveAutoMount: boolean
  artifactArchiveMaxFileBytes: number
  artifactArchiveMaxChars: number
  artifactArchiveExtensions: string[]
  artifactArchiveExclude: string[]
  autoWritableMountEnabled: boolean
  autoWritableMountWriteMode: 'direct' | 'audit'
  dreamEnabled: boolean
  wikiAutoEnabled: boolean
  dreamTime: string
  dreamTimeZone: string
  dreamBaseName: string
  dreamProvider: string
  dreamModel: string
  dreamMaxInputChars: number
  dreamRetentionDays: number
}

export const Config: Schema<Config> = Schema.object({
  backend: Schema.union(['local', 'remote']).default('local'),
  databasePath: Schema.string(),
  remoteUrl: Schema.string(),
  remoteToken: Schema.string().role('secret'),
  remoteTimeoutMs: Schema.number().min(100).max(120_000).default(10_000),
  connectionPath: Schema.string(),
  writebackQueuePath: Schema.string().description('本机持久化回写队列；默认与知识库数据库或连接配置相邻。'),
  exposeApi: Schema.boolean().default(false),
  apiToken: Schema.string().role('secret'),
  apiPrefix: Schema.string().default('/knowledge-api/v1'),
  exposeWeb: Schema.boolean().default(true),
  webPath: Schema.string().default('/knowledge'),
  extractionEnabled: Schema.boolean().default(false),
  extractionProvider: Schema.string(),
  extractionModel: Schema.string(),
  extractionMaxTokens: Schema.number().min(128).max(8192).default(4096),
  extractionTimeoutMs: Schema.number().min(1000).max(300_000).default(90_000),
  extractionMaxInputChars: Schema.number().min(1000).max(200_000).default(30_000),
  ocrEnabled: Schema.boolean().default(false),
  ocrBaseUrl: Schema.string().default('https://api.siliconflow.cn/v1'),
  ocrApiKey: Schema.string().role('secret'),
  ocrModel: Schema.string().default('deepseek-ai/DeepSeek-OCR'),
  ocrTimeoutMs: Schema.number().min(1000).max(300_000).default(90_000),
  autoArchiveEnabled: Schema.boolean().default(false),
  autoArchiveAfterDays: Schema.number().min(1).max(3650).default(30),
  autoArchiveGroups: Schema.array(Schema.string()).default(['制品 · 代码', '制品 · 图片', '制品 · 音视频', '制品 · 其他', '制品 · 压缩包']),
  gitSyncPath: Schema.string(),
  gitRemoteUrl: Schema.string(),
  gitBranch: Schema.string().default('main'),
  gitToken: Schema.string().role('secret'),
  gitAutoPush: Schema.boolean().default(false),
  gitPushIntervalMinutes: Schema.number().min(5).max(1440).default(30),
  gitAuthorName: Schema.string().default('dsh-knowledge'),
  gitAuthorEmail: Schema.string().default('dsh-knowledge@localhost'),
  wikiProvider: Schema.string().default(''),
  wikiModel: Schema.string().default(''),
  skillProvider: Schema.string().default(''),
  skillModel: Schema.string().default(''),
  defaultScope: Schema.union(['project', 'global']).default('project'),
  autoRecallLimit: Schema.number().min(0).max(10).default(3),
  autoRecallMinScore: Schema.number().min(0).max(1).default(0.2),
  recallMaxChars: Schema.number().min(500).max(20_000).default(5000),
  trustedShareOrigins: Schema.array(Schema.string()).default([]).description('允许分享导入在指定的精确 Origin 上使用内网 DNS 回流。不支持通配符；已安装远程访问插件时会自动合并其可信 Origin。'),
  artifactArchiveEnabled: Schema.boolean().default(true),
  artifactArchivePath: Schema.string(),
  artifactArchiveBaseName: Schema.string().default('我的资料'),
  artifactArchiveAutoMount: Schema.boolean().default(true),
  artifactArchiveMaxFileBytes: Schema.number().min(1024).max(1024 * 1024 * 1024).default(32 * 1024 * 1024),
  artifactArchiveMaxChars: Schema.number().min(1000).max(2_000_000).default(46_000),
  artifactArchiveExtensions: Schema.array(Schema.string()).default(['md', 'markdown', 'pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'odt', 'ods', 'odp', 'html', 'htm']),
  artifactArchiveExclude: Schema.array(Schema.string()).default(['**/.env', '**/.git/**']),
  autoWritableMountEnabled: Schema.boolean().default(true),
  autoWritableMountWriteMode: Schema.union(['direct', 'audit']).default('direct'),
  /** Nightly consolidation of the day's conversations into one Markdown note. */
  dreamEnabled: Schema.boolean().default(false),
  wikiAutoEnabled: Schema.boolean().default(false),
  dreamTime: Schema.string().default('23:30'),
  dreamTimeZone: Schema.string().default('Asia/Shanghai'),
  dreamBaseName: Schema.string().default('AI 知识库'),
  dreamProvider: Schema.string().default(''),
  dreamModel: Schema.string().default(''),
  dreamMaxInputChars: Schema.number().min(2000).max(200_000).default(40_000),
  dreamRetentionDays: Schema.number().min(1).max(90).default(14),
})

export interface ResolvedConfig extends Config {
  remoteTimeoutMs: number
  apiPrefix: string
  exposeWeb: boolean
  webPath: string
  extractionMaxTokens: number
  extractionTimeoutMs: number
  extractionMaxInputChars: number
  ocrEnabled: boolean
  ocrBaseUrl: string
  ocrApiKey?: string
  ocrModel: string
  ocrTimeoutMs: number
  autoArchiveEnabled: boolean
  autoArchiveAfterDays: number
  autoArchiveGroups: string[]
  gitSyncPath?: string
  gitRemoteUrl?: string
  gitBranch: string
  gitToken?: string
  gitAutoPush: boolean
  gitPushIntervalMinutes: number
  gitAuthorName: string
  gitAuthorEmail: string
  wikiProvider: string
  wikiModel: string
  skillProvider: string
  skillModel: string
  defaultScope: 'project' | 'global'
  autoRecallLimit: number
  autoRecallMinScore: number
  recallMaxChars: number
  dreamEnabled: boolean
  dreamTime: string
  dreamTimeZone: string
  dreamBaseName: string
  dreamProvider: string
  dreamModel: string
  dreamMaxInputChars: number
  dreamRetentionDays: number
}

export function resolveConfig(config: Config): ResolvedConfig {
  const preferred = defaultKnowledgeDirectory()
  const databasePath = config.databasePath ?? (config.backend === 'local' ? join(preferred, 'knowledge.sqlite') : undefined)
  const connectionPath = config.connectionPath ?? deriveConnectionPath(databasePath) ?? join(preferred, 'connection.json')
  const { ocrApiKey: configuredOcrApiKey, ...configBase } = config
  const ocrApiKey = configuredOcrApiKey ?? process.env.SILICONFLOW_API_KEY
  const resolved: ResolvedConfig = {
    ...configBase,
    ...databasePath === undefined ? {} : { databasePath },
    remoteTimeoutMs: config.remoteTimeoutMs ?? 10_000,
    ...connectionPath === undefined ? {} : { connectionPath },
    writebackQueuePath: config.writebackQueuePath ?? (databasePath === ':memory:' ? ':memory:' : databasePath
      ? `${databasePath}.writeback.sqlite` : connectionPath ? `${connectionPath}.writeback.sqlite` : join(preferred, 'writeback.sqlite')),
    apiPrefix: normalizePrefix(config.apiPrefix ?? '/knowledge-api/v1'),
    exposeWeb: config.exposeWeb ?? true,
    webPath: normalizePrefix(config.webPath ?? '/knowledge'),
    extractionMaxTokens: config.extractionMaxTokens ?? 4096,
    extractionTimeoutMs: config.extractionTimeoutMs ?? 90_000,
    extractionMaxInputChars: config.extractionMaxInputChars ?? 30_000,
    ocrEnabled: config.ocrEnabled ?? false,
    ocrBaseUrl: (config.ocrBaseUrl ?? 'https://api.siliconflow.cn/v1').replace(/\/+$/u, ''),
    ...(ocrApiKey === undefined ? {} : { ocrApiKey }),
    ocrModel: config.ocrModel ?? 'deepseek-ai/DeepSeek-OCR',
    ocrTimeoutMs: config.ocrTimeoutMs ?? 90_000,
    autoArchiveEnabled: config.autoArchiveEnabled ?? false,
    autoArchiveAfterDays: config.autoArchiveAfterDays ?? 30,
    autoArchiveGroups: config.autoArchiveGroups ?? ['制品 · 代码', '制品 · 图片', '制品 · 音视频', '制品 · 其他', '制品 · 压缩包'],
    gitSyncPath: config.gitSyncPath ?? (databasePath === undefined || databasePath === ':memory:' ? join(preferred, 'git-sync') : join(dirname(databasePath), 'git-sync')),
    ...(config.gitRemoteUrl === undefined ? {} : { gitRemoteUrl: config.gitRemoteUrl }),
    gitBranch: config.gitBranch ?? 'main',
    ...(config.gitToken === undefined ? {} : { gitToken: config.gitToken }),
    gitAutoPush: config.gitAutoPush ?? false,
    gitPushIntervalMinutes: config.gitPushIntervalMinutes ?? 30,
    gitAuthorName: config.gitAuthorName ?? 'dsh-knowledge',
    gitAuthorEmail: config.gitAuthorEmail ?? 'dsh-knowledge@localhost',
    wikiProvider: config.wikiProvider ?? '',
    wikiModel: config.wikiModel ?? '',
    skillProvider: config.skillProvider ?? '',
    skillModel: config.skillModel ?? '',
    defaultScope: config.defaultScope ?? 'project',
    autoRecallLimit: config.autoRecallLimit ?? 3,
    autoRecallMinScore: config.autoRecallMinScore ?? 0.2,
    recallMaxChars: config.recallMaxChars ?? 5000,
    trustedShareOrigins: normalizeTrustedShareOrigins(config.trustedShareOrigins ?? []),
    artifactArchiveEnabled: config.artifactArchiveEnabled ?? true,
    artifactArchiveBaseName: config.artifactArchiveBaseName ?? '我的资料',
    artifactArchiveAutoMount: config.artifactArchiveAutoMount ?? true,
    artifactArchiveMaxFileBytes: config.artifactArchiveMaxFileBytes ?? 32 * 1024 * 1024,
    artifactArchiveMaxChars: config.artifactArchiveMaxChars ?? 46_000,
    artifactArchiveExtensions: config.artifactArchiveExtensions ?? ['md', 'markdown', 'pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'odt', 'ods', 'odp'],
    artifactArchiveExclude: config.artifactArchiveExclude ?? ['**/.env', '**/.git/**'],
    autoWritableMountEnabled: config.autoWritableMountEnabled ?? true,
    autoWritableMountWriteMode: config.autoWritableMountWriteMode ?? 'direct',
    dreamEnabled: config.dreamEnabled ?? false,
  wikiAutoEnabled: config.wikiAutoEnabled ?? false,
    dreamTime: normalizeDreamTime(config.dreamTime ?? '23:30'),
    dreamTimeZone: config.dreamTimeZone ?? 'Asia/Shanghai',
    dreamBaseName: (config.dreamBaseName ?? 'AI 知识库').trim() || 'AI 知识库',
    dreamProvider: config.dreamProvider ?? '',
    dreamModel: config.dreamModel ?? '',
    dreamMaxInputChars: config.dreamMaxInputChars ?? 40_000,
    dreamRetentionDays: config.dreamRetentionDays ?? 14,
    ...config.artifactArchivePath === undefined ? {} : { artifactArchivePath: config.artifactArchivePath },
  }
  if (resolved.backend === 'local' && (resolved.databasePath === undefined || resolved.databasePath.trim().length === 0)) {
    throw new Error('local knowledge backend requires databasePath')
  }
  if (resolved.backend === 'remote') {
    if (resolved.remoteUrl === undefined || resolved.remoteToken === undefined) {
      throw new Error('remote knowledge backend requires remoteUrl and remoteToken')
    }
    normalizeRemoteKnowledgeUrl(resolved.remoteUrl)
    if (resolved.remoteToken.trim().length < 24) throw new Error('remoteToken must contain at least 24 characters')
    if (resolved.exposeApi) throw new Error('remote knowledge backend cannot expose the local API')
  }
  const hasExtractionProvider = resolved.extractionProvider !== undefined
  const hasExtractionModel = resolved.extractionModel !== undefined
  if (hasExtractionProvider !== hasExtractionModel) {
    throw new Error('extractionProvider and extractionModel must be configured together')
  }
  if (resolved.exposeApi && (resolved.apiToken === undefined || resolved.apiToken.trim().length < 24)) {
    throw new Error('exposeApi requires apiToken with at least 24 characters')
  }
  if (resolved.webPath === resolved.apiPrefix || resolved.webPath.startsWith(`${resolved.apiPrefix}/`) || resolved.apiPrefix.startsWith(`${resolved.webPath}/`)) {
    throw new Error('webPath and apiPrefix must not overlap')
  }
  return resolved
}

/** Accept HH:mm, falling back to a late-evening default instead of failing startup. */
export function normalizeDreamTime(value: string): string {
  return /^([01][0-9]|2[0-3]):[0-5][0-9]$/u.test(value.trim()) ? value.trim() : '23:30'
}

export function normalizeTrustedShareOrigins(values: readonly string[]): string[] {
  const normalized = new Set<string>()
  for (const raw of values) {
    const value = raw.trim()
    if (value === '') continue
    let url: URL
    try { url = new URL(value) } catch { throw new Error(`invalid trusted share origin: ${value}`) }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new Error(`trusted share origin must be an exact HTTP(S) origin: ${value}`)
    }
    if (url.hostname === 'localhost' || url.hostname.endsWith('.localhost') || isIP(url.hostname.replace(/^\[|\]$/gu, '')) !== 0) {
      throw new Error(`trusted share origin must use a DNS hostname: ${value}`)
    }
    normalized.add(url.origin)
  }
  return [...normalized]
}

function deriveConnectionPath(databasePath: string | undefined): string | undefined {
  return databasePath === undefined || databasePath.trim().length === 0 ? undefined : `${databasePath}.connection.json`
}

/**
 * Prefer the data directory that the pre-2.22 installation used.
 *
 * On Windows, resolve the plugin's real location so a plugin installed on a
 * non-system drive keeps its database there; existing `dsh-knowledge`
 * directories are also discovered. `DSH_KNOWLEDGE_HOME` overrides all.
 */
export function defaultKnowledgeDirectory(): string {
  const override = process.env.DSH_KNOWLEDGE_HOME?.trim()
  if (override !== undefined && override.length > 0) return override
  if (process.platform === 'win32') {
    try {
      const root = parse(realpathSync.native(fileURLToPath(import.meta.url))).root
      if (/^[A-Za-z]:[\\/]$/u.test(root) && !/^[cC]:[\\/]$/u.test(root)) return join(root, 'dsh-knowledge')
    } catch {
      // fall through to a drive scan or the DSH home
    }
    for (const letter of 'DEFGHIJKLMNOPQRSTUVWXYZ') {
      const candidate = `${letter}:\\dsh-knowledge`
      if (existsSync(candidate)) return candidate
    }
  }
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return join(home, 'knowledge')
}

function normalizePrefix(value: string): string {
  const trimmed = value.trim()
  const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  const prefix = withSlash.endsWith('/') ? withSlash.slice(0, -1) : withSlash
  if (!/^\/[a-zA-Z0-9/_-]+$/.test(prefix)) throw new Error('apiPrefix must be an absolute URL path')
  return prefix
}
