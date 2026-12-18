import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { atomicWriteFile } from './atomic-file.js'
import { normalizeDraft, normalizeKnowledgeBaseDraft } from './domain.js'
import type { LocalKnowledgeProvider } from './local-provider.js'

/**
 * Ciri 个人助理桥接层（彻底解耦、优先 Ciri）：
 * 1. 零强依赖：仅在宿主存在 `ctx.ciri` 服务或用户手动指定 `brainDir` 时生效，不修改 `dsh-ciri` 源码。
 * 2. Ciri → Knowledge（只读镜像）：监听 `<brainDir>` 下的 `persona.md`、`profile.md`、`memory/**\/*.md`
 *    （跳过 `references/`、隐藏目录与本插件导出的摘要文件），幂等同步到专属知识库，自动参与 FTS5 与 Wiki 编译。
 * 3. Knowledge → Ciri（安全单向摘要）：绝不改动 `persona.md`、`profile.md` 或用户手写记忆；
 *    仅在开启 `exportDigestToCiri` 时，写入 `<brainDir>/memory/areas/knowledge-digest.md`（标准 Ciri frontmatter），
 *    供 Ciri 日常 `memory` 工具与每周「白日梦」按需查阅。
 * 4. 原生兼容 Ciri 的 `skillCapabilities`：自动生成 `<dataDir>/ciri-bridge/knowledge-base/SKILL.md`
 *    与可直接粘贴的 YAML 配置，支持 Ciri 按需加载知识库工具、平时零 Token 占用。
 */

export const DEFAULT_CIRI_BRAIN_DIR = '~/.dsh-ciri'
export const DEFAULT_CIRI_BASE_NAME = 'Ciri 知识库'
export const CIRI_DIGEST_REL_PATH = 'memory/areas/knowledge-digest.md'
export const CIRI_SOURCE_TAG_PREFIX = 'ciri-path:'
export const CIRI_HASH_TAG_PREFIX = 'ciri-sha:'

export interface CiriBridgeSettings {
  /** 是否启用桥接同步（默认开启；未检测到大脑目录时保持待机不报错） */
  enabled: boolean
  /** 手动覆盖的大脑目录；留空时优先取 ctx.ciri.brainDir()，否则回退 ~/.dsh-ciri */
  brainDir: string
  /** 同步到知识库中的目标库名 */
  baseName: string
  /** 文件变动时自动去抖同步 */
  autoSync: boolean
  /** 同步时把知识库近期高价值 Wiki 摘要导出到 <brainDir>/memory/areas/knowledge-digest.md */
  exportDigestToCiri: boolean
  /** Ciri 模式下优先 Ciri：精简 L0 提示并避免重复召回 Ciri 自身记忆 */
  preferCiriInCiriMode: boolean
}

export interface CiriServiceLike {
  brainDir?(): string
  dirRaw?(): string
  settings?(): { brainDir?: string; version?: string }
  isTopicSession?(session: unknown): boolean
}

export interface CiriSyncResult {
  ok: boolean
  skipped?: boolean
  reason?: string
  brainDir: string
  baseId?: string
  baseName: string
  scanned: number
  created: number
  updated: number
  unchanged: number
  archived: number
  digestExported: boolean
  digestPath?: string
  syncedAt: string
}

export interface CiriBridgeStatus {
  settings: CiriBridgeSettings
  ciriServiceDetected: boolean
  ciriVersion?: string
  resolvedBrainDir: string
  brainDirExists: boolean
  baseId?: string
  syncedCount: number
  syncing: boolean
  watching: boolean
  lastSync?: CiriSyncResult
  lastError?: string
  skillFilePath: string
  skillCapabilitiesYaml: string
}

const DEFAULT_SETTINGS: CiriBridgeSettings = {
  enabled: true,
  brainDir: '',
  baseName: DEFAULT_CIRI_BASE_NAME,
  autoSync: true,
  exportDigestToCiri: false,
  preferCiriInCiriMode: true,
}

export function expandUserPath(input: string): string {
  const value = input.trim() || DEFAULT_CIRI_BRAIN_DIR
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return resolve(value)
}

function sha256Short(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)
}

function validSegment(segment: string): boolean {
  return Boolean(segment) && !segment.startsWith('.') && !/[\\:\u0000-\u001f\u007f]|[. ]$/u.test(segment)
}

function parseSimpleFrontmatter(raw: string): { name?: string; description?: string; body: string } {
  const normalized = raw.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) return { body: normalized.trim() }
  const end = normalized.indexOf('\n---\n', 4)
  if (end === -1) return { body: normalized.trim() }
  const header = normalized.slice(4, end)
  const body = normalized.slice(end + 5).trim()
  let name: string | undefined
  let description: string | undefined
  for (const line of header.split('\n')) {
    const match = /^\s*([a-zA-Z0-9_-]+)\s*:\s*(.+?)\s*$/.exec(line)
    if (!match) continue
    const key = match[1]?.toLowerCase()
    const val = match[2]?.replace(/^['"]|['"]$/g, '').trim()
    if (!val) continue
    if (key === 'name') name = val
    else if (key === 'description') description = val
  }
  return { ...(name ? { name } : {}), ...(description ? { description } : {}), body }
}

function firstHeading(markdown: string): string | undefined {
  for (const line of markdown.split(/\r?\n/)) {
    const match = /^#\s+(.+?)\s*$/.exec(line)
    if (match?.[1]) return match[1].trim()
  }
  return undefined
}

function firstSummaryLine(markdown: string): string {
  for (const line of markdown.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('<!--') || trimmed === '---') continue
    return trimmed.replace(/^[-*]\s+/, '').slice(0, 160)
  }
  return ''
}

interface ScannedBrainFile {
  relPath: string
  absPath: string
  group: string
  title: string
  summary: string
  body: string
  sha: string
}

/** 扫描 Ciri 大脑目录（只读）：persona.md、profile.md、memory/**\/*.md，跳过 references/ 与本插件导出摘要。 */
export function scanCiriBrainFiles(brainDir: string): ScannedBrainFile[] {
  if (!existsSync(brainDir)) return []
  const files: ScannedBrainFile[] = []

  const addFile = (absPath: string, relPath: string, group: string, fallbackTitle: string): void => {
    try {
      if (!statSync(absPath).isFile()) return
      const raw = readFileSync(absPath, 'utf8')
      const trimmed = raw.trim()
      if (!trimmed) return
      const parsed = parseSimpleFrontmatter(raw)
      const title = parsed.name || firstHeading(parsed.body) || fallbackTitle
      const summary = parsed.description || firstSummaryLine(parsed.body) || `来自 Ciri 大脑 ${relPath}`
      files.push({
        relPath,
        absPath,
        group,
        title,
        summary,
        body: raw,
        sha: sha256Short(raw),
      })
    } catch {
      // 忽略单文件读取失败，保证其他文件正常同步
    }
  }

  const personaPath = join(brainDir, 'persona.md')
  if (existsSync(personaPath)) addFile(personaPath, 'persona.md', '核心人设', 'Ciri 人设 (persona)')

  const profilePath = join(brainDir, 'profile.md')
  if (existsSync(profilePath)) addFile(profilePath, 'profile.md', '核心人设', '用户画像 (profile)')

  const memoryRoot = join(brainDir, 'memory')
  const walkMemory = (dir: string, segments: string[]): void => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))
    } catch {
      return
    }
    for (const entry of entries) {
      if (!validSegment(entry.name)) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name.toLowerCase() === 'references') continue
        walkMemory(full, [...segments, entry.name])
        continue
      }
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue
      const rel = ['memory', ...segments, entry.name].join('/')
      if (rel === CIRI_DIGEST_REL_PATH) continue
      const group = segments.length > 0 ? segments.join('/') : '记忆条目'
      addFile(full, rel, group, basename(entry.name, '.md'))
    }
  }
  if (existsSync(memoryRoot)) walkMemory(memoryRoot, [])

  // 同步 Ciri 自主沉淀的自进化技能（skills/<name>/SKILL.md）到「Ciri 知识库 / 自进化技能」
  const skillsRoot = join(brainDir, 'skills')
  if (existsSync(skillsRoot)) {
    try {
      const dirs = readdirSync(skillsRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))
      for (const entry of dirs) {
        if (!entry.isDirectory() || !validSegment(entry.name)) continue
        const skillMd = join(skillsRoot, entry.name, 'SKILL.md')
        if (existsSync(skillMd)) {
          addFile(skillMd, `skills/${entry.name}/SKILL.md`, '自进化技能', `技能 · ${entry.name}`)
        }
      }
    } catch {
      // 忽略技能目录读取异常
    }
  }
  return files
}

/** 生成供 dsh-ciri `skillCapabilities` 使用的标准 SKILL.md 文本。 */
/** 生成供 dsh-ciri `skillCapabilities` 使用的标准 SKILL.md 文本（工具说明与 kb_search / kb_read 对齐）。 */
export function renderKnowledgeCapabilitySkill(): string {
  return `---
name: knowledge-base
description: 深度资料库检索：PDF/Office/OCR 文档、论文、会议纪要与结构化 Wiki。需要核对长文档、历史结论或引用原文时加载；个人画像、联系人与日常短记忆优先用 Ciri 的 memory。
---

# Knowledge Base（资料库检索）

本能力由 \`dsh-knowledge\` 插件提供，与 Ciri 的轻量大脑分工协作：

- **优先 Ciri**：称呼、偏好、联系人、日常短记忆与人生领域继续用 Ciri 的 \`memory\` 与大脑目录维护。
- **交给资料库**：上传文档、论文、会议纪要、网页收藏、多文档交叉核对与结构化 Wiki。

## 怎么查（渐进式披露）
1. 先用 \`kb_search\` 定位：同时检索结构化 Wiki 与原文，返回摘要和可读 \`id\`；不确定库里有什么时，传 \`query="目录"\` 看总览。
2. 摘要够用就直接回答，不必为了看全文而读库。
3. 需要核对或引用原文时，用 \`kb_read\` 原样传回 \`id\`；一次读够就停。
4. 找不到就说明资料库里没有，可换个关键词再试一次；引用时写明来源。

## 边界
- 用户上传的附件与本轮最终交付的成品（\`present\` 交付的文件、网页剪藏）会在本轮结束后自动归档、解析 / OCR 并编译 Wiki，中间文件不保存；用户要求「存入资料库」时，用 \`present\` 交付成品并直接确认本轮结束自动入库，不要翻插件源码、写导入脚本或直接改数据库。
- 只有用户明确要求长期保存结论且 \`kb_save\` 可用时，才写入「我的收藏」。
`
}

export function renderSkillCapabilitiesYaml(skillFilePath: string): string {
  const normalized = skillFilePath.replace(/\\/g, '/')
  return [
    'skillCapabilities:',
    '  - skill: agent-browser',
    '    toolPrefixes: [ego_]',
    '    suppressPromptSections: [plugin:ego-browser:rules]',
    '  - skill: knowledge-base',
    `    skillFile: "${normalized}"`,
    '    toolNames: [kb_search, kb_read]',
    '    toolPrefixes: [kb_]',
    '    suppressPromptSections: [dsh-knowledge:mounts]',
  ].join('\n')
}

export class CiriBridgeManager {
  private readonly settingsPath: string
  private readonly skillFilePath: string
  private readonly provider: LocalKnowledgeProvider
  private readonly logger: { info(msg: string): void; warn(msg: string): void }
  private settings: CiriBridgeSettings
  private ciriService: CiriServiceLike | undefined
  private watcher: FSWatcher | undefined
  private watchDir: string | undefined
  private debounceTimer: ReturnType<typeof setTimeout> | undefined
  private syncing = false
  private lastSync: CiriSyncResult | undefined
  private lastError: string | undefined
  private baseId: string | undefined
  private syncedCount = 0

  constructor(options: {
    dataDir: string
    provider: LocalKnowledgeProvider
    logger: { info(msg: string): void; warn(msg: string): void }
  }) {
    this.provider = options.provider
    this.logger = options.logger
    this.settingsPath = join(options.dataDir, 'ciri-bridge-settings.json')
    this.skillFilePath = join(options.dataDir, 'ciri-bridge', 'knowledge-base', 'SKILL.md')
    this.settings = this.loadSettings()
    this.ensureCapabilitySkillFile()
  }

  private loadSettings(): CiriBridgeSettings {
    try {
      if (!existsSync(this.settingsPath)) return { ...DEFAULT_SETTINGS }
      const raw = JSON.parse(readFileSync(this.settingsPath, 'utf8')) as Partial<CiriBridgeSettings>
      return {
        enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_SETTINGS.enabled,
        brainDir: typeof raw.brainDir === 'string' ? raw.brainDir.trim() : DEFAULT_SETTINGS.brainDir,
        baseName: typeof raw.baseName === 'string' && raw.baseName.trim() ? raw.baseName.trim() : DEFAULT_SETTINGS.baseName,
        autoSync: typeof raw.autoSync === 'boolean' ? raw.autoSync : DEFAULT_SETTINGS.autoSync,
        exportDigestToCiri: typeof raw.exportDigestToCiri === 'boolean' ? raw.exportDigestToCiri : DEFAULT_SETTINGS.exportDigestToCiri,
        preferCiriInCiriMode: typeof raw.preferCiriInCiriMode === 'boolean' ? raw.preferCiriInCiriMode : DEFAULT_SETTINGS.preferCiriInCiriMode,
      }
    } catch {
      return { ...DEFAULT_SETTINGS }
    }
  }

  private saveSettings(): void {
    try {
      mkdirSync(dirname(this.settingsPath), { recursive: true })
      writeFileSync(this.settingsPath, JSON.stringify(this.settings, null, 2), 'utf8')
    } catch (error) {
      this.logger.warn(`dsh-knowledge: 保存 Ciri 桥接配置失败: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  ensureCapabilitySkillFile(): void {
    try {
      mkdirSync(dirname(this.skillFilePath), { recursive: true })
      const content = renderKnowledgeCapabilitySkill()
      if (!existsSync(this.skillFilePath) || readFileSync(this.skillFilePath, 'utf8') !== content) {
        writeFileSync(this.skillFilePath, content, 'utf8')
      }
    } catch (error) {
      this.logger.warn(`dsh-knowledge: 写入 Ciri Capability Skill 失败: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** 绑定可选的 dsh-ciri 宿主服务（未安装时传 undefined，完全解耦）。 */
  attachCiriService(service: CiriServiceLike | undefined): void {
    this.ciriService = service
    this.refreshWatcher()
    if (service !== undefined && this.settings.enabled && this.settings.autoSync) {
      this.scheduleSync(800)
    }
  }

  getSettings(): CiriBridgeSettings {
    return { ...this.settings }
  }

  updateSettings(patch: Partial<CiriBridgeSettings>): CiriBridgeSettings {
    this.settings = {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : this.settings.enabled,
      brainDir: typeof patch.brainDir === 'string' ? patch.brainDir.trim() : this.settings.brainDir,
      baseName: typeof patch.baseName === 'string' && patch.baseName.trim() ? patch.baseName.trim() : this.settings.baseName,
      autoSync: typeof patch.autoSync === 'boolean' ? patch.autoSync : this.settings.autoSync,
      exportDigestToCiri: typeof patch.exportDigestToCiri === 'boolean' ? patch.exportDigestToCiri : this.settings.exportDigestToCiri,
      preferCiriInCiriMode: typeof patch.preferCiriInCiriMode === 'boolean' ? patch.preferCiriInCiriMode : this.settings.preferCiriInCiriMode,
    }
    this.saveSettings()
    this.refreshWatcher()
    if (this.settings.enabled && this.settings.autoSync) {
      this.scheduleSync(500)
    }
    return this.getSettings()
  }

  /** 解析最终的大脑目录：用户配置优先 → 其次 Ciri 宿主服务实时目录 → 最后回退 ~/.dsh-ciri。 */
  resolveBrainDir(): string {
    if (this.settings.brainDir) return expandUserPath(this.settings.brainDir)
    try {
      const fromService = this.ciriService?.dirRaw?.() ?? this.ciriService?.brainDir?.() ?? this.ciriService?.settings?.()?.brainDir
      if (typeof fromService === 'string' && fromService.trim()) return expandUserPath(fromService)
    } catch {
      // Ciri 服务可能正处于重载过渡期
    }
    return expandUserPath(DEFAULT_CIRI_BRAIN_DIR)
  }

  getSyncedBaseName(): string {
    return this.settings.baseName
  }

  getSyncedBaseId(): string | undefined {
    return this.baseId
  }

  shouldPreferCiri(): boolean {
    return this.settings.preferCiriInCiriMode
  }

  status(): CiriBridgeStatus {
    const resolvedBrainDir = this.resolveBrainDir()
    const ciriVersion = (() => {
      try { return this.ciriService?.settings?.()?.version } catch { return undefined }
    })()
    return {
      settings: this.getSettings(),
      ciriServiceDetected: this.ciriService !== undefined,
      ...(ciriVersion ? { ciriVersion } : {}),
      resolvedBrainDir,
      brainDirExists: existsSync(resolvedBrainDir),
      ...(this.baseId ? { baseId: this.baseId } : {}),
      syncedCount: this.syncedCount,
      syncing: this.syncing,
      watching: this.watcher !== undefined,
      ...(this.lastSync ? { lastSync: this.lastSync } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      skillFilePath: this.skillFilePath,
      skillCapabilitiesYaml: renderSkillCapabilitiesYaml(this.skillFilePath),
    }
  }

  start(): void {
    this.refreshWatcher()
    if (this.settings.enabled && this.settings.autoSync && existsSync(this.resolveBrainDir())) {
      this.scheduleSync(1500)
    }
  }

  dispose(): void {
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = undefined
    }
    this.stopWatcher()
  }

  private stopWatcher(): void {
    if (this.watcher !== undefined) {
      try { this.watcher.close() } catch { /* ignore */ }
      this.watcher = undefined
      this.watchDir = undefined
    }
  }

  private refreshWatcher(): void {
    if (!this.settings.enabled || !this.settings.autoSync) {
      this.stopWatcher()
      return
    }
    const dir = this.resolveBrainDir()
    if (!existsSync(dir)) {
      this.stopWatcher()
      return
    }
    if (this.watcher !== undefined && this.watchDir === dir) return
    this.stopWatcher()
    try {
      this.watcher = watch(dir, { recursive: true }, (_eventType, filename) => {
        if (!filename) return
        const normalized = String(filename).replace(/\\/g, '/')
        if (!normalized.endsWith('.md')) return
        if (normalized === CIRI_DIGEST_REL_PATH || normalized.includes('/references/') || normalized.startsWith('.')) return
        this.scheduleSync(1200)
      })
      this.watcher.on('error', () => this.stopWatcher())
      this.watchDir = dir
    } catch {
      this.stopWatcher()
    }
  }

  private scheduleSync(delayMs: number): void {
    if (this.debounceTimer !== undefined) clearTimeout(this.debounceTimer)
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined
      void this.syncNow().catch(error => {
        this.lastError = error instanceof Error ? error.message : String(error)
      })
    }, delayMs)
  }

  /** 执行一次同步：Ciri 大脑 → 知识库（只读镜像），并按配置可选导出 Wiki 摘要 → Ciri。 */
  async syncNow(options: { forceExportDigest?: boolean } = {}): Promise<CiriSyncResult> {
    if (this.syncing) {
      return this.lastSync ?? {
        ok: true,
        skipped: true,
        reason: '同步正在进行中',
        brainDir: this.resolveBrainDir(),
        baseName: this.settings.baseName,
        scanned: 0,
        created: 0,
        updated: 0,
        unchanged: 0,
        archived: 0,
        digestExported: false,
        syncedAt: new Date().toISOString(),
      }
    }
    this.syncing = true
    this.lastError = undefined
    const brainDir = this.resolveBrainDir()
    try {
      if (!existsSync(brainDir)) {
        const result: CiriSyncResult = {
          ok: true,
          skipped: true,
          reason: `未检测到 Ciri 大脑目录：${brainDir}`,
          brainDir,
          baseName: this.settings.baseName,
          scanned: 0,
          created: 0,
          updated: 0,
          unchanged: 0,
          archived: 0,
          digestExported: false,
          syncedAt: new Date().toISOString(),
        }
        this.lastSync = result
        return result
      }

      const scanned = scanCiriBrainFiles(brainDir)
      const bases = await this.provider.listKnowledgeBases()
      let base = bases.find(item => item.name === this.settings.baseName)
      if (base === undefined) {
        base = await this.provider.createKnowledgeBase(normalizeKnowledgeBaseDraft({
          name: this.settings.baseName,
          description: `从 Ciri 大脑目录（${brainDir}）只读镜像同步的个人记忆与人设，自动参与全文检索与 Wiki 图谱编译。`,
          defaultTags: ['ciri-brain'],
          extractionInstructions: '本库为 Ciri 大脑只读镜像，请勿由知识库自动写回，修改请直接在 Ciri 中维护。',
          writebackPolicy: 'conservative',
        }))
      }
      this.baseId = base.id

      const existingPage = await this.provider.list({
        knowledgeBaseId: base.id,
        status: 'active',
        limit: 500,
      })
      const existingByRel = new Map<string, { id: string; sha?: string; version: number }>()
      for (const entry of existingPage.items) {
        const pathTag = entry.tags.find(tag => tag.startsWith(CIRI_SOURCE_TAG_PREFIX))
        if (!pathTag) continue
        const rel = pathTag.slice(CIRI_SOURCE_TAG_PREFIX.length)
        const shaTag = entry.tags.find(tag => tag.startsWith(CIRI_HASH_TAG_PREFIX))
        existingByRel.set(rel, {
          id: entry.id,
          ...(shaTag ? { sha: shaTag.slice(CIRI_HASH_TAG_PREFIX.length) } : {}),
          version: entry.version,
        })
      }

      let created = 0
      let updated = 0
      let unchanged = 0
      let archived = 0
      const activeRels = new Set<string>()

      for (const file of scanned) {
        activeRels.add(file.relPath)
        const prev = existingByRel.get(file.relPath)
        if (prev && prev.sha === file.sha) {
          unchanged++
          continue
        }
        const tags = [
          'ciri-brain',
          `${CIRI_SOURCE_TAG_PREFIX}${file.relPath}`,
          `${CIRI_HASH_TAG_PREFIX}${file.sha}`,
        ]
        const draft = normalizeDraft({
          knowledgeBaseId: base.id,
          title: file.title,
          type: 'fact',
          body: file.body,
          group: file.group,
          tags,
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

      // 原目录已删除的记忆条目，在镜像库中自动归档（遵循 Ciri「删除即忘」原则）
      for (const [rel, prev] of existingByRel) {
        if (!activeRels.has(rel)) {
          await this.provider.archive(prev.id)
          archived++
        }
      }

      this.syncedCount = activeRels.size

      let digestExported = false
      let digestPath: string | undefined
      if (options.forceExportDigest || this.settings.exportDigestToCiri) {
        digestPath = await this.exportWikiDigestToCiri(brainDir, base.id)
        digestExported = digestPath !== undefined
      }

      const result: CiriSyncResult = {
        ok: true,
        brainDir,
        baseId: base.id,
        baseName: base.name,
        scanned: scanned.length,
        created,
        updated,
        unchanged,
        archived,
        digestExported,
        ...(digestPath ? { digestPath } : {}),
        syncedAt: new Date().toISOString(),
      }
      this.lastSync = result
      if (created > 0 || updated > 0 || archived > 0) {
        this.logger.info(`dsh-knowledge: Ciri 大脑同步完成（新增 ${created} / 更新 ${updated} / 归档 ${archived} / 未变 ${unchanged}）`)
      }
      return result
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      this.lastError = msg
      this.logger.warn(`dsh-knowledge: Ciri 大脑同步失败: ${msg}`)
      throw error
    } finally {
      this.syncing = false
    }
  }

  /**
   * 安全单向导出：把 dsh-knowledge 中非「Ciri 大脑」库的高价值 Wiki 页面摘要
   * 写入 `<brainDir>/memory/areas/knowledge-digest.md`（带标准 Ciri frontmatter），
   * 绝不触碰 persona.md、profile.md 或用户手写的其他记忆文件。
   */
  async exportWikiDigestToCiri(brainDir: string, ciriBaseId?: string): Promise<string | undefined> {
    const bases = (await this.provider.listKnowledgeBases())
      .filter(b => b.status === 'active' && b.id !== ciriBaseId && b.name !== this.settings.baseName)
    const lines: string[] = [
      '---',
      'name: 深度知识库与 Wiki 摘要',
      'description: dsh-knowledge 沉淀的近期 Wiki 结论、知识库目录与文档概览（自动生成，只读）',
      'whenToUse: 需要了解知识库里已有哪类长文档、论文、会议纪要或 Wiki 概念，或在白日梦整理时核对长期知识资产时查阅',
      '---',
      '',
      '# 深度知识库与 Wiki 摘要',
      '',
      `> 由 \`dsh-knowledge\` 自动同步于 ${new Date().toISOString().slice(0, 16).replace('T', ' ')}。此文件为只读摘要，深入查询请加载 \`knowledge-base\` 技能并调用 \`knowledge\` 工具。`,
      '',
    ]

    let totalWiki = 0
    for (const base of bases) {
      const pages = (this.provider.listWikiPages?.(base.id) ?? [])
        .filter(p => p.slug !== 'index' && p.slug !== 'log')
        .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
      const recent = pages.slice(0, 8)
      totalWiki += pages.length
      lines.push(`## ${base.name}（${pages.length} 页 Wiki）`)
      if (base.description) lines.push(`- 说明：${base.description.replace(/\s+/g, ' ').slice(0, 120)}`)
      if (recent.length > 0) {
        lines.push('- 近期 Wiki 重点：')
        for (const page of recent) {
          const summary = (page.summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 100)
          lines.push(`  - **${page.title}** (\`${page.slug}\`)${summary ? `：${summary}` : ''}`)
        }
      }
      lines.push('')
    }

    if (bases.length === 0 && totalWiki === 0) {
      lines.push('当前尚无其他活跃知识库。')
    }

    const target = join(brainDir, ...CIRI_DIGEST_REL_PATH.split('/'))
    // 路径安全护栏：确认目标仍在 brainDir 内
    const rel = relative(resolve(brainDir), resolve(target)).replace(/\\/g, '/')
    if (rel !== CIRI_DIGEST_REL_PATH) return undefined
    mkdirSync(dirname(target), { recursive: true })
    await atomicWriteFile(target, lines.join('\n'))
    return target
  }
}
