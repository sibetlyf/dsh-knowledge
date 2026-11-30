import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { TeamStore } from '../cloud/team-store.mjs'
import { exportRepositorySource } from '../cloud/sources-export.mjs'

test('exportRepositorySource writes cloud documents with conflict-safe manifest', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-source-export-'))
  const team = new TeamStore(join(root, 'team.sqlite'))
  const remote = new Map()
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, options = {}) => {
    const target = new URL(url)
    const path = decodeURIComponent(target.pathname)
    calls.push({ method: options.method ?? 'GET', path, body: options.body })
    if (path.endsWith('/repos/acme/knowledge') && (options.method ?? 'GET') === 'GET') {
      return new Response(JSON.stringify({ default_branch: 'main' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const marker = '/contents/'
    const index = path.indexOf(marker)
    if (index < 0) return new Response('{}', { status: 404 })
    const filePath = path.slice(index + marker.length)
    if ((options.method ?? 'GET') === 'GET') {
      const value = remote.get(filePath)
      if (value === undefined) return new Response('{}', { status: 404 })
      return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const body = JSON.parse(String(options.body))
    const sha = `sha-${remote.size + 1}`
    remote.set(filePath, { sha, content: body.content, path: filePath })
    return new Response(JSON.stringify({ content: { sha } }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  t.after(async () => {
    globalThis.fetch = originalFetch
    team.close()
    await rm(root, { recursive: true, force: true })
  })
  const provider = {
    async listKnowledgeBases() { return [{ id: 'default', name: '默认库', status: 'active' }] },
    async listDocuments() { return [{ id: 'doc-1' }] },
    async get() {
      return {
        id: 'doc-1', status: 'active', title: '发布流程', group: '产品', tags: ['流程'],
        version: 2, updatedAt: '2026-11-30T00:00:00.000Z', body: '# 发布流程\n\n先审批再发布。',
      }
    },
  }
  const source = team.createDataSource({
    baseId: 'default', provider: 'github', name: '仓库', owner: 'acme', repo: 'knowledge',
    token: 'write-token', syncMode: 'export', exportPrefix: 'dsh-knowledge', exportScope: 'base', exportFiles: false,
  })
  const result = await exportRepositorySource({ source: team.getDataSource(source.id), provider, team, dataDir: root })
  assert.equal(result.created, 1)
  assert.equal(result.failed, 0)
  const exported = [...remote.entries()].find(([path]) => path.endsWith('/发布流程.md'))
  assert.ok(exported, 'expected a Markdown document in the repository')
  const bytes = Buffer.from(exported[1].content, 'base64').toString('utf8')
  assert.match(bytes, /发布流程/u)
  assert.match(bytes, /先审批再发布/u)
  assert.ok(calls.some(call => call.method === 'PUT' && call.path.includes('/contents/')), 'expected a PUT content request')

  const second = await exportRepositorySource({ source: team.getDataSource(source.id), provider, team, dataDir: root })
  assert.equal(second.created, 0)
  assert.equal(second.skipped, 1)
})
