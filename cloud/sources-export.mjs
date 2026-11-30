// GitHub/Gitee 反向同步：把云端知识文档、Wiki、团队日报和文件库导出到仓库。
// 只写显式开启导出的数据源；默认跳过远端手工修改，避免静默覆盖。
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const MAX_ITEMS = 800
const MAX_FILE_BYTES = 30 * 1024 * 1024

function text(value, fallback = '') {
  return String(value ?? '').trim() || fallback
}

function safeSegment(value, fallback = 'item') {
  const normalized = String(value ?? '').trim().replace(/[\\/:*?"<>|\u0000-\u001f]/gu, '-').replace(/\s+/gu, '-').replace(/-+/gu, '-').replace(/^-|-$/gu, '')
  return (normalized || fallback).slice(0, 120)
}

function baseSlug(base) {
  return `${safeSegment(base.name || base.id)}-${String(base.id).slice(0, 8)}`
}

function encodePath(path) {
  return path.split('/').map(segment => encodeURIComponent(segment)).join('/')
}

function apiBase(source) {
  return source.provider === 'gitee' ? 'https://gitee.com/api/v5' : 'https://api.github.com'
}

function authHeaders(source) {
  const headers = { accept: 'application/json', 'user-agent': 'dsh-knowledge-export', 'content-type': 'application/json' }
  if (source.token) headers.authorization = source.provider === 'gitee' ? `token ${source.token}` : `Bearer ${source.token}`
  return headers
}

function withGiteeToken(url, source) {
  const target = new URL(url)
  if (source.provider === 'gitee' && source.token) target.searchParams.set('access_token', source.token)
  return target
}

async function requestJson(source, method, path, body, { allow404 = false } = {}) {
  const response = await fetch(withGiteeToken(`${apiBase(source)}${path}`, source), {
    method,
    headers: authHeaders(source),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
  })
  if (response.status === 404 && allow404) return undefined
  const raw = await response.text()
  if (!response.ok) throw new Error(`${source.provider} API ${response.status}: ${raw.slice(0, 180)}`)
  return raw === '' ? undefined : JSON.parse(raw)
}

async function repository(source) {
  return await requestJson(source, 'GET', `/repos/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}`)
}

async function remoteFile(source, branch, path) {
  return await requestJson(source, 'GET', `/repos/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}/contents/${encodePath(path)}?ref=${encodeURIComponent(branch)}`, undefined, { allow404: true })
}

async function putFile(source, branch, path, bytes, message, sha) {
  const body = {
    message,
    content: Buffer.from(bytes).toString('base64'),
    branch,
    ...(sha === undefined ? {} : { sha }),
  }
  const method = source.provider === 'gitee' && sha === undefined ? 'POST' : 'PUT'
  return await requestJson(source, method, `/repos/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}/contents/${encodePath(path)}`, body)
}

function frontMatter(fields) {
  const lines = ['---']
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === '') continue
    if (Array.isArray(value)) lines.push(`${key}: [${value.map(item => JSON.stringify(String(item))).join(', ')}]`)
    else lines.push(`${key}: ${JSON.stringify(String(value))}`)
  }
  lines.push('---', '')
  return lines.join('\n')
}

function markdownDoc({ title, group, tags, base, version, updatedAt, body }) {
  return `${frontMatter({ title, group, tags, base, version, updatedAt })}\n${body ?? ''}\n`
}

function fileHash(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function collectItems({ source, provider, team, dataDir }) {
  const bases = (await provider.listKnowledgeBases()).filter(base => base.status === 'active')
  const selected = source.export_scope === 'all'
    ? bases
    : bases.filter(base => base.id === source.base_id)
  const prefix = text(source.export_prefix, 'dsh-knowledge').replace(/^\/+|\/+$/gu, '')
  const items = []
  for (const base of selected) {
    const basePath = baseSlug(base)
    for (const document of await provider.listDocuments(base.id)) {
      const entry = await provider.get(document.id)
      if (entry === undefined || entry.status !== 'active') continue
      items.push({
        path: `${prefix}/knowledge/${basePath}/${safeSegment(entry.group, '未分组')}/${safeSegment(entry.title, document.id)}.md`,
        bytes: Buffer.from(markdownDoc({ title: entry.title, group: entry.group, tags: entry.tags, base: base.name, version: entry.version, updatedAt: entry.updatedAt, body: entry.body })),
      })
      if (items.length >= MAX_ITEMS) break
    }
    if (source.export_files === 1) {
      for (const file of team.listFiles(base.id)) {
        const absolute = join(dataDir, file.storage_path)
        let bytes
        try { bytes = await readFile(absolute) } catch { continue }
        if (bytes.length > MAX_FILE_BYTES) continue
        items.push({
          path: `${prefix}/files/${basePath}/${safeSegment(file.user_name, '未署名')}/${safeSegment(file.name, file.id)}`,
          bytes,
        })
        if (items.length >= MAX_ITEMS) break
      }
    }
    for (const page of team.listWikiPages(base.id)) {
      const current = team.getWikiPage(page.id)
      if (current === undefined) continue
      items.push({
        path: `${prefix}/wiki/${basePath}/${safeSegment(current.slug, page.id)}.md`,
        bytes: Buffer.from(markdownDoc({ title: current.title, group: 'Wiki', tags: ['wiki', current.status], base: base.name, version: current.version, updatedAt: current.updated_at, body: current.content })),
      })
      if (items.length >= MAX_ITEMS) break
    }
    for (const summary of team.listWorklogSummaries(base.id, 100)) {
      items.push({
        path: `${prefix}/worklogs/${basePath}/${summary.from_day}_${summary.to_day}.md`,
        bytes: Buffer.from(markdownDoc({ title: `团队日报汇总 ${summary.from_day}${summary.from_day === summary.to_day ? '' : ` ~ ${summary.to_day}`}`, group: '团队日报', tags: ['worklog', summary.status], base: base.name, version: 1, updatedAt: summary.updated_at, body: summary.markdown })),
      })
      if (items.length >= MAX_ITEMS) break
    }
    for (const log of team.listWorklogs(base.id)) {
      items.push({
        path: `${prefix}/worklogs/${basePath}/members/${safeSegment(log.user_name, '未署名')}/${safeSegment(log.day, 'unknown')}.md`,
        bytes: Buffer.from(markdownDoc({ title: `${log.user_name} · ${log.day}`, group: '成员日报', tags: ['worklog', log.user_name, log.day], base: base.name, version: log.revision, updatedAt: log.updated_at, body: log.markdown })),
      })
      if (items.length >= MAX_ITEMS) break
    }
  }
  return items
}

export async function exportRepositorySource({ source, provider, team, dataDir }) {
  if (source === undefined) throw new Error('数据源不存在')
  if (!['github', 'gitee'].includes(source.provider)) throw new Error('暂不支持这个数据源类型')
  if (!source.token) throw new Error('导出到仓库需要数据源 Token')
  team.updateDataSource(source.id, { exportStatus: 'exporting', exportError: null })
  const result = { created: 0, updated: 0, skipped: 0, conflicts: 0, failed: 0, total: 0, errors: [] }
  try {
    const meta = await repository(source)
    const branch = text(source.ref, text(meta?.default_branch, 'main'))
    const items = await collectItems({ source, provider, team, dataDir })
    result.total = items.length
    for (const item of items) {
      try {
        const target = await remoteFile(source, branch, item.path)
        const localHash = fileHash(item.bytes)
        const known = team.getSourceExport(source.id, item.path)
        const remoteHash = target?.content === undefined ? undefined : fileHash(Buffer.from(String(target.content).replaceAll('\n', ''), 'base64'))
        if (target !== undefined && remoteHash === localHash) {
          team.setSourceExport({ sourceId: source.id, path: item.path, sha: target.sha, contentHash: localHash })
          result.skipped += 1
          continue
        }
        if (target !== undefined && known?.sha !== undefined && target.sha !== known.sha) {
          result.conflicts += 1
          result.errors.push(`${item.path}: 仓库文件已变化，保留远端`)
          continue
        }
        if (target !== undefined && known === undefined) {
          result.conflicts += 1
          result.errors.push(`${item.path}: 仓库已有同名文件，未覆盖`)
          continue
        }
        const saved = await putFile(source, branch, item.path, item.bytes, `chore(knowledge): update ${item.path} [skip ci]`, target?.sha)
        let savedSha = saved?.content?.sha ?? saved?.sha
        if (savedSha === undefined) {
          const current = await remoteFile(source, branch, item.path)
          savedSha = current?.sha
        }
        team.setSourceExport({ sourceId: source.id, path: item.path, sha: savedSha ?? null, contentHash: localHash })
        if (target === undefined) result.created += 1
        else result.updated += 1
      } catch (error) {
        result.failed += 1
        result.errors.push(`${item.path}: ${error.message}`)
      }
    }
    team.updateDataSource(source.id, {
      exportStatus: result.conflicts > 0 || result.failed > 0 ? 'partial' : 'exported',
      exportError: result.errors.length > 0 ? result.errors.slice(0, 3).join('；') : null,
      lastExportAt: new Date().toISOString(),
    })
    return result
  } catch (error) {
    team.updateDataSource(source.id, { exportStatus: 'error', exportError: error.message.slice(0, 500) })
    throw error
  }
}
