/**
 * 制品（artifact）读取接口：列表 + 原始字节。
 *
 * 数据来源是 dsh-knowledge 自己的制品索引（`<knowledgeDir>/artifacts/index.json`）与
 * 内容寻址 blob（`artifacts/blobs/<xx>/<sha256>.<ext>`）。这里只做**只读**暴露：
 *  · 路径必须落在 artifacts 目录内（resolve 后前缀校验），不接受任意 path 参数；
 *  · 列表默认按更新时间倒序，可按显示名/扩展名过滤。
 */
import { readFile, realpath, stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'

export interface ArtifactIndexEntry {
  sha256: string
  id: string
  display: string
  extension: string
  mediaType?: string
  contentKind?: string
  size: number
  blob: string
  path?: string
  source?: string
  entryId?: string
  knowledgeBaseId?: string
  sessionId?: string
  version?: number
  archivedAt?: string
  updatedAt?: string
}

export interface ArtifactsHttpDeps {
  /** artifacts 根目录，例如 C:\Users\<user>\.dsh\knowledge\artifacts */
  root: string
}

export interface ArtifactsHttpResult {
  status: number
  body?: unknown
  bytes?: Uint8Array
  contentType?: string
  fileName?: string
}

type IndexFile = { version?: number; artifacts?: Record<string, ArtifactIndexEntry> }

// The cache belongs to one archive root: two roots in one process must never
// serve each other's manifest.
let cached: { root: string; at: number; entries: ArtifactIndexEntry[] } | undefined

export async function listArtifacts(deps: ArtifactsHttpDeps, query: URLSearchParams): Promise<ArtifactsHttpResult> {
  const text = query.get('query')?.trim().toLowerCase() ?? ''
  const limit = Math.max(1, Math.min(Number(query.get('limit') ?? 60) || 60, 200))
  const now = Date.now()
  const root = resolve(deps.root)
  if (cached === undefined || cached.root !== root || now - cached.at > 5_000) {
    try {
      const raw = await readFile(join(root, 'index.json'), 'utf8')
      const index = JSON.parse(raw) as IndexFile
      cached = { root, at: now, entries: Object.values(index.artifacts ?? {}) }
    } catch {
      cached = { root, at: now, entries: [] }
    }
  }
  const entries = cached.entries
    .filter((item) => typeof item?.id === 'string' && typeof item?.blob === 'string')
    .filter((item) => text.length === 0 || item.display.toLowerCase().includes(text) || item.extension.toLowerCase() === text)
    .sort((a, b) => String(b.updatedAt ?? b.archivedAt ?? '').localeCompare(String(a.updatedAt ?? a.archivedAt ?? '')))
    .slice(0, limit)
    .map((item) => ({
      id: item.id,
      display: item.display,
      extension: item.extension,
      mediaType: item.mediaType ?? 'application/octet-stream',
      contentKind: item.contentKind ?? 'binary',
      size: item.size,
      updatedAt: item.updatedAt ?? item.archivedAt ?? '',
      path: item.path,
      source: item.source,
      ...(item.entryId === undefined ? {} : { entryId: item.entryId }),
      knowledgeBaseId: item.knowledgeBaseId,
      ...(item.sessionId === undefined ? {} : { sessionId: item.sessionId }),
    }))
  return { status: 200, body: { artifacts: entries } }
}

export async function readArtifactBytes(deps: ArtifactsHttpDeps, id: string): Promise<ArtifactsHttpResult> {
  // Windows 并发上传写 index.json 瞬间可能短暂 EBUSY/半写，做 3 次轻量重试避免其他会话读 PDF 404
  let indexRaw = ''
  let blob = ''
  for (let attempt = 0; attempt < 3; attempt += 1) {
    indexRaw = await readFile(join(deps.root, 'index.json'), 'utf8').catch(() => '')
    try {
      const parsed = JSON.parse(indexRaw) as IndexFile
      const hit = Object.values(parsed.artifacts ?? {}).find((item) => item.id === id)
      blob = hit?.blob ?? ''
      if (blob.length > 0) break
    } catch {
      blob = ''
    }
    if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 60))
  }
  if (blob.length === 0) return { status: 404, body: { error: `artifact ${id} was not found` } }

  const rootResolved = resolve(deps.root)
  const target = resolve(rootResolved, blob)
  if (target !== rootResolved && !target.startsWith(rootResolved + sep)) {
    return { status: 400, body: { error: 'artifact path is outside the artifacts directory' } }
  }
  try {
    const info = await stat(target)
    if (!info.isFile()) return { status: 404, body: { error: 'artifact blob is not a file' } }
    // Re-check containment on the real path so a symlink inside the archive
    // cannot redirect a read outside it.
    const realRoot = await realpath(rootResolved).catch(() => rootResolved)
    const realTarget = await realpath(target).catch(() => target)
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
      return { status: 400, body: { error: 'artifact path is outside the artifacts directory' } }
    }
    const bytes = new Uint8Array(await readFile(realTarget))
    const parsed = JSON.parse(await readFile(join(deps.root, 'index.json'), 'utf8')) as IndexFile
    const allEntries = Object.values(parsed.artifacts ?? {})
    const entry = allEntries.find((item) => item.id === id)
    const isPdf = (entry?.extension ?? '').toLowerCase() === 'pdf' || (entry?.mediaType ?? '').toLowerCase() === 'application/pdf'
    const hasPdfMagic = (buf: Uint8Array) => buf.length >= 4 && buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46
    if (isPdf && !hasPdfMagic(bytes)) {
      // 历史损坏假 PDF 自愈兜底：尝试从同归档中按同文件名查找完好的 %PDF 副本
      const cleanBase = (name: string) => name.split(/[\\/]/u).pop()?.replace(/^[0-9a-f]{16,64}[-_]+/iu, '').toLowerCase() ?? ''
      const wanted = cleanBase(entry?.display ?? '')
      if (wanted.length > 0) {
        for (const alt of allEntries) {
          if (alt.id === id || !alt.blob) continue
          if (cleanBase(alt.display ?? '') !== wanted) continue
          const altTarget = resolve(rootResolved, alt.blob)
          if (altTarget !== rootResolved && !altTarget.startsWith(rootResolved + sep)) continue
          const altBytes = await readFile(altTarget).then(b => new Uint8Array(b)).catch(() => undefined)
          if (altBytes && hasPdfMagic(altBytes)) {
            return {
              status: 200,
              bytes: altBytes,
              contentType: 'application/pdf',
              fileName: entry?.display.split(/[\\/]/u).pop() ?? `${id}.pdf`,
            }
          }
        }
      }
      return { status: 422, body: { error: '该归档文件不是有效的 PDF 二进制内容（疑似历史文本误存为 .pdf），请切换「OCR / 解析文本」查看' } }
    }
    return {
      status: 200,
      bytes,
      contentType: entry?.mediaType ?? 'application/octet-stream',
      fileName: entry?.display.split(/[\\/]/u).pop() ?? `${id}.bin`,
    }
  } catch {
    return { status: 404, body: { error: 'artifact blob is missing' } }
  }
}


/** 用新字节替换某个制品的版本：内容寻址写 blob + 更新索引（保留旧 blob 以便回滚）。 */
export async function replaceArtifactBytes(
  deps: ArtifactsHttpDeps,
  id: string,
  bytes: Uint8Array,
  options: { expectedSha256?: string } = {},
): Promise<ArtifactsHttpResult> {
  const { createHash } = await import('node:crypto')
  const { mkdir, writeFile } = await import('node:fs/promises')
  const { dirname } = await import('node:path')
  const indexPath = join(deps.root, 'index.json')
  let parsed: IndexFile
  try {
    parsed = JSON.parse(await readFile(indexPath, 'utf8')) as IndexFile
  } catch {
    return { status: 500, body: { error: 'artifact index is unreadable' } }
  }
  const artifacts = parsed.artifacts ?? {}
  const key = Object.keys(artifacts).find((item) => artifacts[item]?.id === id)
  const entry = key === undefined ? undefined : artifacts[key]
  if (key === undefined || entry === undefined) return { status: 404, body: { error: `artifact ${id} was not found` } }
  if (options.expectedSha256 !== undefined && options.expectedSha256 !== entry.sha256) {
    return { status: 409, body: { error: 'artifact 已被替换，请刷新后重试（不会覆盖他人的新版本）' } }
  }

  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const extension = entry.extension || 'bin'
  const blob = `blobs/${sha256.slice(0, 2)}/${sha256}.${extension}`
  const target = resolve(resolve(deps.root), blob)
  const rootResolved = resolve(deps.root)
  if (!target.startsWith(rootResolved + sep)) return { status: 400, body: { error: 'blob path escaped the artifacts directory' } }
  await mkdir(dirname(target), { recursive: true })
  // Content-addressed blobs are immutable: an existing file already holds the
  // same bytes, so re-writing it only adds a torn-write window.
  const existing = await readFile(target).catch(() => undefined)
  if (existing === undefined) await writeFile(target, bytes)

  artifacts[key] = {
    ...entry,
    blob,
    sha256,
    size: bytes.byteLength,
    version: (entry.version ?? 1) + 1,
    updatedAt: new Date().toISOString(),
  }
  // Unique temporary name + rename: concurrent replacements never share a file.
  const tmp = `${indexPath}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`
  await writeFile(tmp, JSON.stringify({ ...parsed, artifacts }, null, 2))
  const { rename, unlink } = await import('node:fs/promises')
  try {
    await rename(tmp, indexPath)
  } catch (error) {
    await unlink(tmp).catch(() => undefined)
    throw error
  }
  cached = undefined
  return { status: 200, body: { id, version: artifacts[key]?.version ?? 1, sha256, size: bytes.byteLength } }
}
