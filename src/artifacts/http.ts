/**
 * 制品（artifact）读取接口：列表 + 原始字节。
 *
 * 数据来源是 dsh-knowledge 自己的制品索引（`<knowledgeDir>/artifacts/index.json`）与
 * 内容寻址 blob（`artifacts/blobs/<xx>/<sha256>.<ext>`）。这里只做**只读**暴露：
 *  · 路径必须落在 artifacts 目录内（resolve 后前缀校验），不接受任意 path 参数；
 *  · 列表默认按更新时间倒序，可按显示名/扩展名过滤。
 */
import { readFile, stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'

export interface ArtifactIndexEntry {
  id: string
  display: string
  extension: string
  mediaType?: string
  contentKind?: string
  size: number
  blob: string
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

let cached: { at: number; entries: ArtifactIndexEntry[] } | undefined

export async function listArtifacts(deps: ArtifactsHttpDeps, query: URLSearchParams): Promise<ArtifactsHttpResult> {
  const text = query.get('query')?.trim().toLowerCase() ?? ''
  const limit = Math.max(1, Math.min(Number(query.get('limit') ?? 60) || 60, 200))
  const now = Date.now()
  if (cached === undefined || now - cached.at > 5_000) {
    try {
      const raw = await readFile(join(deps.root, 'index.json'), 'utf8')
      const index = JSON.parse(raw) as IndexFile
      cached = { at: now, entries: Object.values(index.artifacts ?? {}) }
    } catch {
      cached = { at: now, entries: [] }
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
    }))
  return { status: 200, body: { artifacts: entries } }
}

export async function readArtifactBytes(deps: ArtifactsHttpDeps, id: string): Promise<ArtifactsHttpResult> {
  const result = await listArtifacts(deps, new URLSearchParams({ limit: '200' }))
  const entries = (result.body as { artifacts?: { id: string; blob?: string }[] } | undefined)?.artifacts
  if (!Array.isArray(entries)) return { status: 500, body: { error: 'artifact index is unreadable' } }
  const indexRaw = await readFile(join(deps.root, 'index.json'), 'utf8').catch(() => '')
  let blob = ''
  try {
    const parsed = JSON.parse(indexRaw) as IndexFile
    const hit = Object.values(parsed.artifacts ?? {}).find((item) => item.id === id)
    blob = hit?.blob ?? ''
  } catch {
    blob = ''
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
    const bytes = new Uint8Array(await readFile(target))
    const parsed = JSON.parse(await readFile(join(deps.root, 'index.json'), 'utf8')) as IndexFile
    const entry = Object.values(parsed.artifacts ?? {}).find((item) => item.id === id)
    return {
      status: 200,
      bytes,
      contentType: entry?.mediaType ?? 'application/octet-stream',
      fileName: entry?.display.split('/').pop() ?? `${id}.bin`,
    }
  } catch {
    return { status: 404, body: { error: 'artifact blob is missing' } }
  }
}
