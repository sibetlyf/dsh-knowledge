import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import { BASE_TEAM_MATERIALS } from './default-bases.js'
import { normalizeDraft, normalizeKnowledgeBaseDraft } from './domain.js'
import type { LocalKnowledgeProvider } from './local-provider.js'

/**
 * 团队协同模块：Git / Gitee / 本地云盘自动同步 + 团队自动整理（日 / 月 / 自定义时间段 + 手动触发）。
 *
 * 设计要点：
 * 1. 配置并启用后自动建立「团队资料」知识库。
 * 2. 推送时仅同步用户勾选的知识库（syncBaseIds），写入 `<targetFolder>/<userName>/<知识库>/<分组>/<标题>.md`，多人零冲突。
 * 3. 拉取时扫描 `<targetFolder>/` 下团队成员的 Markdown 文件，增量同步进「团队资料 / 成员/<作者>/...」。
 * 4. 团队整理支持选择多个知识库，支持按日 / 按月自动定时整理，也支持手动指定日期、月份或任意起止时间段。
 */

export type TeamSyncProviderKind = 'git' | 'gitee' | 'cloud-drive'
export type TeamDigestMode = 'daily' | 'monthly' | 'range'

export interface TeamSyncSettings {
  enabled: boolean
  provider: TeamSyncProviderKind
  /** 当前同步用户名称（用于仓库/云盘下子目录隔离，如 liyafeng） */
  userName: string
  /** Git/Gitee 仓库地址（provider 为 git / gitee 时使用） */
  remoteUrl: string
  branch: string
  /** Git/Gitee 访问令牌（不写入 .git/config） */
  token: string
  /** 本地云盘同步目录（provider 为 cloud-drive 时使用，如 D:\OneDrive\团队知识库） */
  cloudDrivePath: string
  /** 仓库或云盘内目标子文件夹名（默认 team-knowledge） */
  targetFolder: string
  /** 选择自动同步上传的知识库 ID 列表 */
  syncBaseIds: string[]
  /** 是否开启定时自动同步 */
  autoSync: boolean
  /** 自动同步间隔（分钟，5..1440） */
  intervalMinutes: number
  /** 团队自动整理配置 */
  digestEnabled: boolean
  digestMode: 'daily' | 'monthly'
  digestTime: string
  digestBaseIds: string[]
}

export interface TeamSyncRunResult {
  ok: boolean
  provider: TeamSyncProviderKind
  direction: 'both' | 'push' | 'pull'
  pushedFiles: number
  pulledCreated: number
  pulledUpdated: number
  pulledUnchanged: number
  committed?: boolean
  pushed?: boolean
  targetPath: string
  syncedAt: string
}

export interface TeamDigestRunResult {
  ok: boolean
  mode: TeamDigestMode
  label: string
  periodStart: string
  periodEnd: string
  sourceDocs: number
  entryId?: string
  title: string
  skipped?: boolean
  reason?: string
  generatedAt: string
}

export interface TeamSyncStatus {
  settings: Omit<TeamSyncSettings, 'token'> & { tokenSet: boolean }
  teamBaseId?: string
  teamBaseName: string
  syncing: boolean
  digestRunning: boolean
  lastSync?: TeamSyncRunResult
  lastDigest?: TeamDigestRunResult
  lastError?: string
}

const TEAM_SRC_TAG_PREFIX = 'team-src:'
const TEAM_SHA_TAG_PREFIX = 'team-sha:'

const DEFAULT_SETTINGS: TeamSyncSettings = {
  enabled: false,
  provider: 'gitee',
  userName: '',
  remoteUrl: '',
  branch: 'main',
  token: '',
  cloudDrivePath: '',
  targetFolder: 'team-knowledge',
  syncBaseIds: [],
  autoSync: false,
  intervalMinutes: 15,
  digestEnabled: false,
  digestMode: 'daily',
  digestTime: '20:00',
  digestBaseIds: [],
}

function safeSegment(input: string, fallback = 'untitled'): string {
  const cleaned = input.trim().replace(/[<>:"/\\|?*\u0000-\u001f]+/gu, '_').replace(/\.+$/u, '').trim()
  return cleaned.length > 0 ? cleaned.slice(0, 80) : fallback
}

function sha16(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)
}

function formatDay(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function formatMonth(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  return `${y}-${m}`
}

function parseRangeBounds(input: { mode: TeamDigestMode; date?: string; month?: string; startDate?: string; endDate?: string }): {
  startMs: number
  endMs: number
  periodStart: string
  periodEnd: string
  label: string
  folder: string
} {
  const now = new Date()
  if (input.mode === 'daily') {
    const day = /^\d{4}-\d{2}-\d{2}$/.test(input.date ?? '') ? input.date! : formatDay(now)
    const startMs = Date.parse(`${day}T00:00:00`)
    const endMs = Date.parse(`${day}T23:59:59.999`)
    return { startMs, endMs, periodStart: day, periodEnd: day, label: `日整理 · ${day}`, folder: '团队整理/日整理' }
  }
  if (input.mode === 'monthly') {
    const month = /^\d{4}-\d{2}$/.test(input.month ?? '') ? input.month! : formatMonth(now)
    const [yStr, mStr] = month.split('-')
    const year = Number(yStr)
    const mon = Number(mStr)
    const lastDay = new Date(year, mon, 0).getDate()
    const periodStart = `${month}-01`
    const periodEnd = `${month}-${String(lastDay).padStart(2, '0')}`
    return {
      startMs: Date.parse(`${periodStart}T00:00:00`),
      endMs: Date.parse(`${periodEnd}T23:59:59.999`),
      periodStart,
      periodEnd,
      label: `月整理 · ${month}`,
      folder: '团队整理/月整理',
    }
  }
  const start = /^\d{4}-\d{2}-\d{2}$/.test(input.startDate ?? '') ? input.startDate! : formatDay(new Date(Date.now() - 6 * 86_400_000))
  const end = /^\d{4}-\d{2}-\d{2}$/.test(input.endDate ?? '') ? input.endDate! : formatDay(now)
  const [periodStart, periodEnd] = start <= end ? [start, end] : [end, start]
  return {
    startMs: Date.parse(`${periodStart}T00:00:00`),
    endMs: Date.parse(`${periodEnd}T23:59:59.999`),
    periodStart,
    periodEnd,
    label: `区间整理 · ${periodStart} 至 ${periodEnd}`,
    folder: '团队整理/区间整理',
  }
}

export class TeamSyncManager {
  private readonly settingsPath: string
  private readonly repoDir: string
  private readonly artifactsRoot: string | undefined
  private readonly provider: LocalKnowledgeProvider
  private readonly completeModel?: (input: { system: string; user: string }) => Promise<string>
  private readonly logger: { info(msg: string): void; warn(msg: string): void }
  private settings: TeamSyncSettings
  private syncTimer: ReturnType<typeof setInterval> | undefined
  private digestTimer: ReturnType<typeof setInterval> | undefined
  private syncing = false
  private digestRunning = false
  private teamBaseId: string | undefined
  private lastSync: TeamSyncRunResult | undefined
  private lastDigest: TeamDigestRunResult | undefined
  private lastError: string | undefined
  private lastAutoDigestKey = ''

  constructor(options: {
    dataDir: string
    artifactsRoot?: string
    provider: LocalKnowledgeProvider
    completeModel?: (input: { system: string; user: string }) => Promise<string>
    logger: { info(msg: string): void; warn(msg: string): void }
  }) {
    this.provider = options.provider
    this.artifactsRoot = options.artifactsRoot
    if (options.completeModel !== undefined) this.completeModel = options.completeModel
    this.logger = options.logger
    this.settingsPath = join(options.dataDir, 'team-sync-settings.json')
    this.repoDir = join(options.dataDir, 'team-sync-repo')
    this.settings = this.loadSettings()
  }

  private loadSettings(): TeamSyncSettings {
    try {
      if (!existsSync(this.settingsPath)) return { ...DEFAULT_SETTINGS }
      const raw = JSON.parse(readFileSync(this.settingsPath, 'utf8')) as Partial<TeamSyncSettings>
      const provider: TeamSyncProviderKind = raw.provider === 'git' || raw.provider === 'gitee' || raw.provider === 'cloud-drive'
        ? raw.provider
        : DEFAULT_SETTINGS.provider
      return {
        enabled: raw.enabled === true,
        provider,
        userName: typeof raw.userName === 'string' ? raw.userName.trim() : '',
        remoteUrl: typeof raw.remoteUrl === 'string' ? raw.remoteUrl.trim() : '',
        branch: typeof raw.branch === 'string' && raw.branch.trim() ? raw.branch.trim() : 'main',
        token: typeof raw.token === 'string' ? raw.token.trim() : '',
        cloudDrivePath: typeof raw.cloudDrivePath === 'string' ? raw.cloudDrivePath.trim() : '',
        targetFolder: typeof raw.targetFolder === 'string' && raw.targetFolder.trim() ? raw.targetFolder.trim() : 'team-knowledge',
        syncBaseIds: Array.isArray(raw.syncBaseIds) ? raw.syncBaseIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : [],
        autoSync: raw.autoSync === true,
        intervalMinutes: typeof raw.intervalMinutes === 'number' && Number.isFinite(raw.intervalMinutes)
          ? Math.max(5, Math.min(1440, Math.round(raw.intervalMinutes)))
          : 15,
        digestEnabled: raw.digestEnabled === true,
        digestMode: raw.digestMode === 'monthly' ? 'monthly' : 'daily',
        digestTime: typeof raw.digestTime === 'string' && /^\d{2}:\d{2}$/.test(raw.digestTime) ? raw.digestTime : '20:00',
        digestBaseIds: Array.isArray(raw.digestBaseIds) ? raw.digestBaseIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : [],
      }
    } catch {
      return { ...DEFAULT_SETTINGS }
    }
  }

  private saveSettings(): void {
    mkdirSync(dirname(this.settingsPath), { recursive: true })
    writeFileSync(this.settingsPath, JSON.stringify(this.settings, null, 2), { mode: 0o600 })
  }

  isConfigured(): boolean {
    if (!this.settings.enabled || !this.settings.userName.trim()) return false
    if (this.settings.provider === 'cloud-drive') return this.settings.cloudDrivePath.trim().length > 0
    return this.settings.remoteUrl.trim().length > 0
  }

  /** 确保「团队资料」知识库存在（仅在完成团队同步配置后创建）。 */
  async ensureTeamBase(): Promise<{ id: string; name: string }> {
    const bases = await this.provider.listKnowledgeBases()
    let base = bases.find(b => b.name === BASE_TEAM_MATERIALS && b.status === 'active')
    if (base === undefined) {
      base = await this.provider.createKnowledgeBase(normalizeKnowledgeBaseDraft({
        name: BASE_TEAM_MATERIALS,
        description: '团队共享资料库：自动汇总 Git/Gitee/云盘同步的团队成员资料与团队定期整理报告。',
        defaultTags: ['团队资料'],
        extractionInstructions: '存放团队同步资料与团队整理报告。',
        writebackPolicy: 'conservative',
      }))
      this.logger.info(`dsh-knowledge: 已自动建立「${BASE_TEAM_MATERIALS}」知识库`)
    }
    this.teamBaseId = base.id
    return { id: base.id, name: base.name }
  }

  async updateSettings(patch: Partial<TeamSyncSettings>): Promise<TeamSyncStatus> {
    const nextToken = typeof patch.token === 'string'
      ? (patch.token.length > 0 ? patch.token.trim() : this.settings.token)
      : this.settings.token
    const clearToken = (patch as { clearToken?: unknown }).clearToken === true
    this.settings = {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : this.settings.enabled,
      provider: patch.provider === 'git' || patch.provider === 'gitee' || patch.provider === 'cloud-drive' ? patch.provider : this.settings.provider,
      userName: typeof patch.userName === 'string' ? patch.userName.trim() : this.settings.userName,
      remoteUrl: typeof patch.remoteUrl === 'string' ? patch.remoteUrl.trim() : this.settings.remoteUrl,
      branch: typeof patch.branch === 'string' && patch.branch.trim() ? patch.branch.trim() : this.settings.branch,
      token: clearToken ? '' : nextToken,
      cloudDrivePath: typeof patch.cloudDrivePath === 'string' ? patch.cloudDrivePath.trim() : this.settings.cloudDrivePath,
      targetFolder: typeof patch.targetFolder === 'string' && patch.targetFolder.trim() ? patch.targetFolder.trim() : this.settings.targetFolder,
      syncBaseIds: Array.isArray(patch.syncBaseIds)
        ? patch.syncBaseIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        : this.settings.syncBaseIds,
      autoSync: typeof patch.autoSync === 'boolean' ? patch.autoSync : this.settings.autoSync,
      intervalMinutes: typeof patch.intervalMinutes === 'number' && Number.isFinite(patch.intervalMinutes)
        ? Math.max(5, Math.min(1440, Math.round(patch.intervalMinutes)))
        : this.settings.intervalMinutes,
      digestEnabled: typeof patch.digestEnabled === 'boolean' ? patch.digestEnabled : this.settings.digestEnabled,
      digestMode: patch.digestMode === 'monthly' ? 'monthly' : (patch.digestMode === 'daily' ? 'daily' : this.settings.digestMode),
      digestTime: typeof patch.digestTime === 'string' && /^\d{2}:\d{2}$/.test(patch.digestTime) ? patch.digestTime : this.settings.digestTime,
      digestBaseIds: Array.isArray(patch.digestBaseIds)
        ? patch.digestBaseIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        : this.settings.digestBaseIds,
    }
    this.saveSettings()
    if (this.isConfigured()) {
      const teamBase = await this.ensureTeamBase()
      if (this.settings.digestBaseIds.length === 0) {
        this.settings.digestBaseIds = [teamBase.id]
        this.saveSettings()
      }
    }
    this.restartTimers()
    return this.status()
  }

  status(): TeamSyncStatus {
    const { token, ...rest } = this.settings
    return {
      settings: { ...rest, tokenSet: token.length > 0 },
      ...(this.teamBaseId ? { teamBaseId: this.teamBaseId } : {}),
      teamBaseName: BASE_TEAM_MATERIALS,
      syncing: this.syncing,
      digestRunning: this.digestRunning,
      ...(this.lastSync ? { lastSync: this.lastSync } : {}),
      ...(this.lastDigest ? { lastDigest: this.lastDigest } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    }
  }

  start(): void {
    if (this.isConfigured()) {
      void this.ensureTeamBase().catch(() => {})
    }
    this.restartTimers()
  }

  dispose(): void {
    if (this.syncTimer !== undefined) { clearInterval(this.syncTimer); this.syncTimer = undefined }
    if (this.digestTimer !== undefined) { clearInterval(this.digestTimer); this.digestTimer = undefined }
  }

  private restartTimers(): void {
    this.dispose()
    if (this.isConfigured() && this.settings.autoSync) {
      this.syncTimer = setInterval(() => {
        void this.syncNow('both').catch(err => {
          this.logger.warn(`dsh-knowledge: 团队定时同步失败: ${err instanceof Error ? err.message : String(err)}`)
        })
      }, this.settings.intervalMinutes * 60_000)
      this.syncTimer.unref?.()
    }
    if (this.settings.digestEnabled) {
      this.digestTimer = setInterval(() => {
        void this.checkScheduledDigest().catch(() => {})
      }, 60_000)
      this.digestTimer.unref?.()
    }
  }

  private async checkScheduledDigest(): Promise<void> {
    if (!this.settings.digestEnabled || this.digestRunning) return
    const now = new Date()
    const [hStr = '20', mStr = '00'] = this.settings.digestTime.split(':')
    const dueMin = Number(hStr) * 60 + Number(mStr)
    const curMin = now.getHours() * 60 + now.getMinutes()
    if (curMin < dueMin) return
    if (this.settings.digestMode === 'daily') {
      const key = `daily:${formatDay(now)}`
      if (this.lastAutoDigestKey === key) return
      this.lastAutoDigestKey = key
      await this.runTeamDigest({ mode: 'daily', date: formatDay(now) })
    } else {
      // 按月整理：每月最后一天或 1 号触发一次当月汇总
      const key = `monthly:${formatMonth(now)}`
      if (this.lastAutoDigestKey === key) return
      if (now.getDate() !== 1) return
      this.lastAutoDigestKey = key
      const prevMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1)
      await this.runTeamDigest({ mode: 'monthly', month: formatMonth(prevMonth) })
    }
  }

  private remoteWithToken(): string {
    const remote = this.settings.remoteUrl
    const token = this.settings.token
    if (!token || !remote.startsWith('https://')) return remote
    try {
      const u = new URL(remote)
      u.username = 'oauth2'
      u.password = token
      return u.toString()
    } catch {
      return remote
    }
  }

  private runGit(args: string[], allowFailure = false): Promise<string> {
    return new Promise((res, rej) => {
      const child = spawn('git', args, {
        cwd: this.repoDir,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo' },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      let err = ''
      child.stdout?.on('data', chunk => { out += String(chunk) })
      child.stderr?.on('data', chunk => { err += String(chunk) })
      child.on('error', rej)
      child.on('close', code => {
        if (code === 0 || allowFailure) res(out.trim())
        else {
          const redacted = err.trim().replace(/https:\/\/[^@\s]+@/gu, 'https://***@')
          rej(new Error(`git ${args[0] ?? ''} 失败：${redacted || `exit ${code}`}`))
        }
      })
    })
  }

  private async ensureGitRepo(): Promise<void> {
    await mkdir(this.repoDir, { recursive: true })
    if (!existsSync(join(this.repoDir, '.git'))) {
      await this.runGit(['init', '-b', this.settings.branch])
    }
    const author = this.settings.userName || 'dsh-user'
    await this.runGit(['config', 'user.name', author])
    await this.runGit(['config', 'user.email', `${safeSegment(author, 'user')}@dsh-team.local`])
    if (this.settings.remoteUrl) {
      const cur = await this.runGit(['remote', 'get-url', 'origin'], true)
      if (!cur) await this.runGit(['remote', 'add', 'origin', this.settings.remoteUrl])
      else if (cur !== this.settings.remoteUrl) await this.runGit(['remote', 'set-url', 'origin', this.settings.remoteUrl])
    }
  }

  /** 执行团队同步（推送本人勾选库 → `<targetFolder>/<userName>/`，并拉取团队成员文件 →「团队资料」）。 */
  async syncNow(direction: 'both' | 'push' | 'pull' = 'both'): Promise<TeamSyncRunResult> {
    if (!this.isConfigured()) {
      throw new Error('请先启用团队同步并填写用户名与 Git/Gitee 仓库地址或本地云盘目录')
    }
    if (this.syncing) throw new Error('团队同步正在进行中，请稍候')
    this.syncing = true
    this.lastError = undefined
    try {
      const teamBase = await this.ensureTeamBase()
      const userFolder = safeSegment(this.settings.userName, 'member')
      const folderSeg = safeSegment(this.settings.targetFolder, 'team-knowledge')
      const baseRoot = this.settings.provider === 'cloud-drive'
        ? resolve(this.settings.cloudDrivePath)
        : this.repoDir
      const syncRoot = join(baseRoot, folderSeg)
      const myDir = join(syncRoot, userFolder)

      let committed = false
      let pushed = false
      let pushedFiles = 0
      let pulledCreated = 0
      let pulledUpdated = 0
      let pulledUnchanged = 0

      if (this.settings.provider !== 'cloud-drive') {
        await this.ensureGitRepo()
        if (direction === 'both' || direction === 'pull') {
          await this.runGit(['pull', '--rebase', '--autostash', this.remoteWithToken(), this.settings.branch], true)
        }
      } else {
        await mkdir(syncRoot, { recursive: true })
      }

      // 1) Push：将用户勾选的知识库导出到 `<syncRoot>/<userName>/`
      if (direction === 'both' || direction === 'push') {
        pushedFiles = await this.exportSelectedBases(myDir)
        if (this.settings.provider !== 'cloud-drive') {
          await this.runGit(['add', '-A'])
          const dirty = (await this.runGit(['status', '--porcelain'])).length > 0
          if (dirty) {
            await this.runGit(['commit', '-m', `team-sync(${this.settings.userName}): ${pushedFiles} docs`])
            committed = true
          }
          if (this.settings.remoteUrl) {
            await this.runGit(['push', '-u', this.remoteWithToken(), `HEAD:${this.settings.branch}`])
            pushed = true
          }
        } else {
          pushed = true
        }
      }

      // 2) Pull：扫描 `<syncRoot>/` 下所有团队文件并增量同步到「团队资料」知识库
      if (direction === 'both' || direction === 'pull') {
        const pulled = await this.importTeamFolderIntoBase(syncRoot, teamBase.id, userFolder)
        pulledCreated = pulled.created
        pulledUpdated = pulled.updated
        pulledUnchanged = pulled.unchanged
      }

      const result: TeamSyncRunResult = {
        ok: true,
        provider: this.settings.provider,
        direction,
        pushedFiles,
        pulledCreated,
        pulledUpdated,
        pulledUnchanged,
        committed,
        pushed,
        targetPath: myDir,
        syncedAt: new Date().toISOString(),
      }
      this.lastSync = result
      return result
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      this.lastError = msg
      throw error
    } finally {
      this.syncing = false
    }
  }

  /** 若条目对应外链源文档或归档原件，返回其物理路径与原始文件名（同步时直接上传源文档，而非知识库包装文本）。 */
  private async resolveSourceFileForEntry(
    entryId: string,
    artifactByEntryId: Map<string, { path?: string; blob?: string; display?: string }>,
  ): Promise<{ filePath: string; fileName: string } | undefined> {
    const cleanName = (raw: string) =>
      basename(raw).replace(/^[0-9a-f]{16,64}[-_]+/iu, '').trim() || basename(raw)

    // 1) 优先查外链源文档路径（linkedSourcePath）
    try {
      const linked = await this.provider.linkedSourcePath?.(entryId)
      if (linked && existsSync(linked)) {
        const info = await stat(linked).catch(() => undefined)
        if (info?.isFile()) {
          return { filePath: linked, fileName: cleanName(linked) }
        }
      }
    } catch { /* ignore */ }

    // 2) 其次查归档原件（artifacts/index.json 中的原始路径或 blob 副本）
    const art = artifactByEntryId.get(entryId)
    if (art !== undefined) {
      if (art.path && existsSync(art.path)) {
        const info = await stat(art.path).catch(() => undefined)
        if (info?.isFile()) {
          return { filePath: art.path, fileName: cleanName(art.display || art.path) }
        }
      }
      if (art.blob && this.artifactsRoot) {
        const blobPath = join(this.artifactsRoot, art.blob)
        if (existsSync(blobPath)) {
          const info = await stat(blobPath).catch(() => undefined)
          if (info?.isFile()) {
            return { filePath: blobPath, fileName: cleanName(art.display || blobPath) }
          }
        }
      }
    }
    return undefined
  }

  private loadArtifactEntryMap(): Map<string, { path?: string; blob?: string; display?: string }> {
    const map = new Map<string, { path?: string; blob?: string; display?: string }>()
    if (!this.artifactsRoot) return map
    try {
      const raw = readFileSync(join(this.artifactsRoot, 'index.json'), 'utf8')
      const parsed = JSON.parse(raw) as { artifacts?: Record<string, { entryId?: string; path?: string; blob?: string; display?: string }> }
      for (const rec of Object.values(parsed.artifacts ?? {})) {
        if (typeof rec?.entryId === 'string' && rec.entryId.length > 0) {
          map.set(rec.entryId, rec)
        }
      }
    } catch { /* ignore */ }
    return map
  }

  private async exportSelectedBases(userDir: string): Promise<number> {
    await rm(userDir, { recursive: true, force: true })
    await mkdir(userDir, { recursive: true })
    if (this.settings.syncBaseIds.length === 0) return 0
    const allBases = await this.provider.listKnowledgeBases()
    const baseById = new Map(allBases.map(b => [b.id, b]))
    const artifactByEntryId = this.loadArtifactEntryMap()
    let count = 0
    for (const baseId of this.settings.syncBaseIds) {
      const base = baseById.get(baseId)
      if (!base || base.status !== 'active') continue
      const listed = await this.provider.list({ knowledgeBaseId: base.id, status: 'active', limit: 500 })
      const baseFolder = safeSegment(base.name, base.id)
      for (const entry of listed.items) {
        const groupParts = (entry.group ?? '')
          .split(/\s*(?:\/|·)\s*/u)
          .map(s => s.trim())
          .filter(Boolean)
          .map(s => safeSegment(s))
        const dir = join(userDir, baseFolder, ...groupParts)
        await mkdir(dir, { recursive: true })

        // 若是源文档链接或归档原件，直接上传源文档本身（保留原格式与原内容），不上传知识库里的链接包装页
        const sourceFile = await this.resolveSourceFileForEntry(entry.id, artifactByEntryId)
        if (sourceFile !== undefined) {
          const ext = extname(sourceFile.fileName)
          const stem = safeSegment(basename(sourceFile.fileName, ext), entry.id)
          const destName = `${stem}${ext}`
          await copyFile(sourceFile.filePath, join(dir, destName))
          count++
          continue
        }

        const fileName = `${safeSegment(entry.title, entry.id)}.md`
        const header = [
          '---',
          `title: "${entry.title.replace(/"/g, '\\"')}"`,
          `author: "${this.settings.userName.replace(/"/g, '\\"')}"`,
          `sourceBase: "${base.name.replace(/"/g, '\\"')}"`,
          `group: "${(entry.group ?? '').replace(/"/g, '\\"')}"`,
          `updatedAt: "${entry.updatedAt}"`,
          '---',
          '',
        ].join('\n')
        await writeFile(join(dir, fileName), `${header}${entry.body}`, 'utf8')
        count++
      }
    }
    return count
  }

  private async importTeamFolderIntoBase(
    syncRoot: string,
    teamBaseId: string,
    myUserFolder: string,
  ): Promise<{ created: number; updated: number; unchanged: number }> {
    if (!existsSync(syncRoot)) return { created: 0, updated: 0, unchanged: 0 }
    const files: Array<{ abs: string; rel: string; member: string; group: string; title: string }> = []
    const walk = async (dir: string): Promise<void> => {
      let entries
      try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          await walk(full)
          continue
        }
        const ext = extname(entry.name).toLowerCase()
        if (ext !== '.md' && ext !== '.markdown' && ext !== '.txt') continue
        const rel = relative(syncRoot, full).replace(/\\/g, '/')
        const parts = rel.split('/')
        const member = parts[0] || '公共'
        // 跳过自己刚刚导出的目录，避免在「团队资料」里重复复制自己的本地库
        if (member === myUserFolder) continue
        const subDirs = parts.slice(1, -1)
        const group = ['成员', member, ...subDirs].join('/').slice(0, 64)
        const title = basename(entry.name, ext)
        files.push({ abs: full, rel, member, group, title })
      }
    }
    await walk(syncRoot)

    const existing = await this.provider.list({ knowledgeBaseId: teamBaseId, status: 'active', limit: 500 })
    const byRel = new Map<string, { id: string; sha?: string; version: number }>()
    for (const item of existing.items) {
      const srcTag = item.tags.find(t => t.startsWith(TEAM_SRC_TAG_PREFIX))
      if (!srcTag) continue
      const shaTag = item.tags.find(t => t.startsWith(TEAM_SHA_TAG_PREFIX))
      byRel.set(srcTag.slice(TEAM_SRC_TAG_PREFIX.length), {
        id: item.id,
        ...(shaTag ? { sha: shaTag.slice(TEAM_SHA_TAG_PREFIX.length) } : {}),
        version: item.version,
      })
    }

    let created = 0
    let updated = 0
    let unchanged = 0
    for (const file of files.slice(0, 500)) {
      const raw = await readFile(file.abs, 'utf8').catch(() => '')
      if (!raw.trim()) continue
      const sha = sha16(raw)
      const prev = byRel.get(file.rel)
      if (prev && prev.sha === sha) {
        unchanged++
        continue
      }
      const draft = normalizeDraft({
        knowledgeBaseId: teamBaseId,
        title: file.title,
        body: raw,
        group: file.group,
        type: 'fact',
        tags: ['团队资料', `成员:${file.member}`, `${TEAM_SRC_TAG_PREFIX}${file.rel}`, `${TEAM_SHA_TAG_PREFIX}${sha}`],
        scope: { kind: 'global' },
        confidence: 0.9,
      })
      if (prev) {
        await this.provider.update(prev.id, draft, undefined, prev.version)
        updated++
      } else {
        await this.provider.create(draft)
        created++
      }
    }
    return { created, updated, unchanged }
  }

  /**
   * 团队自动/手动整理：
   * 支持选择任意知识库，支持日 / 月 / 自定义时间段，生成结构化团队整理报告存入「团队资料 / 团队整理/...」。
   */
  async runTeamDigest(input: {
    mode: TeamDigestMode
    date?: string
    month?: string
    startDate?: string
    endDate?: string
    baseIds?: string[]
  }): Promise<TeamDigestRunResult> {
    if (this.digestRunning) throw new Error('团队整理正在运行中，请稍候')
    this.digestRunning = true
    this.lastError = undefined
    try {
      const teamBase = await this.ensureTeamBase()
      const bounds = parseRangeBounds(input)
      const targetBaseIds = (input.baseIds && input.baseIds.length > 0)
        ? input.baseIds
        : (this.settings.digestBaseIds.length > 0 ? this.settings.digestBaseIds : [teamBase.id, ...this.settings.syncBaseIds])
      const uniqueBaseIds = [...new Set(targetBaseIds)]
      const allBases = await this.provider.listKnowledgeBases()
      const baseNameMap = new Map(allBases.map(b => [b.id, b.name]))

      const collected: Array<{ baseName: string; title: string; group: string; updatedAt: string; body: string }> = []
      for (const baseId of uniqueBaseIds) {
        const listed = await this.provider.list({ knowledgeBaseId: baseId, status: 'active', limit: 300 })
        for (const item of listed.items) {
          // 跳过已生成的团队整理本身，防止循环总结
          if (item.group?.startsWith('团队整理')) continue
          const ts = Date.parse(item.updatedAt)
          if (!Number.isFinite(ts) || ts < bounds.startMs || ts > bounds.endMs) continue
          collected.push({
            baseName: baseNameMap.get(baseId) ?? baseId,
            title: item.title,
            group: item.group ?? '',
            updatedAt: item.updatedAt,
            body: item.body.slice(0, 1200),
          })
        }
      }

      const title = `团队整理 · ${bounds.label}`
      if (collected.length === 0) {
        const skippedResult: TeamDigestRunResult = {
          ok: true,
          mode: input.mode,
          label: bounds.label,
          periodStart: bounds.periodStart,
          periodEnd: bounds.periodEnd,
          sourceDocs: 0,
          title,
          skipped: true,
          reason: `在 ${bounds.periodStart} 至 ${bounds.periodEnd} 期间所选知识库暂无更新文档`,
          generatedAt: new Date().toISOString(),
        }
        this.lastDigest = skippedResult
        return skippedResult
      }

      const snippets = collected.slice(0, 35).map((doc, idx) =>
        `### ${idx + 1}. [${doc.baseName}${doc.group ? ` / ${doc.group}` : ''}] ${doc.title}\n更新时间：${doc.updatedAt}\n${doc.body}`,
      ).join('\n\n')

      let summaryBody = ''
      if (this.completeModel !== undefined) {
        const system = [
          '你是团队知识库整理助手，负责将指定时间段内多个知识库的更新提纯为一份结构化中文团队报告。',
          '只基于提供的真实文档内容整理，严禁编造。',
          `结构固定为：\`# ${title}\`，随后是 \`## 团队核心进展\`、\`## 共享经验与决策\`、\`## 成员与来源索引\`、\`## 待协同事项\`。`,
          '要点清晰精炼，总字数控制在 1500 字以内。',
        ].join('\n')
        const user = `时间范围：${bounds.periodStart} 至 ${bounds.periodEnd}（共 ${collected.length} 篇文档）\n\n${snippets.slice(0, 28_000)}`
        summaryBody = (await this.completeModel({ system, user }).catch(() => '')).trim()
      }

      // 若未配置模型或模型不可用，降级为确定性结构化汇总，确保整理绝不失败
      if (!summaryBody) {
        const byBase = new Map<string, typeof collected>()
        for (const doc of collected) {
          const list = byBase.get(doc.baseName) ?? []
          list.push(doc)
          byBase.set(doc.baseName, list)
        }
        const lines = [
          `# ${title}`,
          '',
          `> 统计周期：${bounds.periodStart} 至 ${bounds.periodEnd} · 共收录 ${collected.length} 篇更新文档`,
          '',
          '## 团队核心进展与来源索引',
        ]
        for (const [bName, docs] of byBase) {
          lines.push(`### ${bName}（${docs.length} 篇）`)
          for (const d of docs.slice(0, 20)) {
            const firstLine = d.body.split(/\r?\n/).map(s => s.trim()).find(s => s && !s.startsWith('#') && !s.startsWith('---')) ?? ''
            lines.push(`- **${d.title}**${d.group ? `（${d.group}）` : ''}${firstLine ? `：${firstLine.slice(0, 100)}` : ''}`)
          }
          lines.push('')
        }
        summaryBody = lines.join('\n')
      }

      const existing = await this.provider.listDocumentIndex({ knowledgeBaseIds: [teamBase.id], query: title, limit: 20 })
      const hit = existing.items.find(item => item.title === title)
      const draft = normalizeDraft({
        knowledgeBaseId: teamBase.id,
        title,
        body: summaryBody,
        group: bounds.folder,
        type: 'fact',
        tags: ['团队整理', input.mode, bounds.periodStart, bounds.periodEnd],
        scope: { kind: 'global' },
        confidence: 0.9,
      })
      let savedId: string
      if (hit !== undefined) {
        const current = await this.provider.get(hit.id)
        const updated = await this.provider.update(hit.id, draft, undefined, current?.version)
        savedId = updated.id
      } else {
        const created = await this.provider.create(draft)
        savedId = created.id
      }

      const result: TeamDigestRunResult = {
        ok: true,
        mode: input.mode,
        label: bounds.label,
        periodStart: bounds.periodStart,
        periodEnd: bounds.periodEnd,
        sourceDocs: collected.length,
        entryId: savedId,
        title,
        generatedAt: new Date().toISOString(),
      }
      this.lastDigest = result
      return result
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      this.lastError = msg
      throw error
    } finally {
      this.digestRunning = false
    }
  }
}
