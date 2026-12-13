import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { apply } from '../lib/index.js'
import { ArtifactArchiver } from '../lib/artifacts/archive.js'
import { LocalKnowledgeProvider } from '../lib/local-provider.js'

const HEADERS = { 'x-dsh-knowledge-client': 'management-web', 'content-type': 'application/json' }
const SESSION = 'session-office-route'

async function listen(handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server
}

async function close(server) {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
}

/** Minimal Gateway that answers the trunk exchange protocol used by the Office copy. */
function gatewayMock() {
  return listen(async (request, response) => {
    for await (const _ of request) { /* drain */ }
    const body = request.url.includes('/upload?') ? { FileId: 'upload-1' }
      : request.url.endsWith('/3/import') ? { taskID: 'task-1' }
      : { status: 'done', import: { unitID: 'slide-1' } }
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify(body))
  })
}

test('Office 编辑副本经资料库路由导入、导出并写回新版本', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kn-office-route-'))
  const workspace = join(root, 'workspace')
  await mkdir(workspace, { recursive: true })
  const databasePath = join(root, 'knowledge.sqlite')
  const archives = join(root, 'archives')

  const source = join(workspace, '演示.pptx')
  await writeFile(source, Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('original-bytes')]))

  const observer = new LocalKnowledgeProvider(databasePath)
  const archiver = new ArtifactArchiver({
    root: archives, provider: observer, baseName: '资料库', extensions: ['pptx'],
    excludePatterns: [], maxFileBytes: 1024 * 1024, maxContentChars: 1000,
    maxEntries: 10, autoMount: false, logger: { info() {}, warn() {} },
  })
  await archiver.ingest([{ path: '演示.pptx', source: 'presented' }], { sessionId: SESSION, cwd: workspace, turn: 1 })
  const [artifact] = await archiver.list()
  assert.ok(artifact, 'fixture artifact was archived')
  await archiver.close()

  const gateway = await gatewayMock()
  t.after(async () => { await close(gateway) })

  const univer = {
    ensureGateway: async () => ({ ok: true, gateway: `http://127.0.0.1:${gateway.address().port}` }),
    newFile: async ({ file }) => writeFile(file, 'univer'),
    worktree: async () => ({ result: { worktreeId: 'wt-legacy' } }),
    importUnitContent: async () => ({ result: { unitId: 'slide-legacy' } }),
    fileState: async () => ({ viewerUrl: '/univer-viewer/?file=office-key' }),
    exportUnitContent: async ({ output }) => writeFile(output, 'exported-bytes'),
  }

  const routes = []
  const disposers = []
  const ctx = {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    llm: {
      async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } },
      async listProviders() { return [] },
      async listModels() { return [] },
      async resolveModelInfo(provider, model) { return { provider, id: model, name: model } },
    },
    tools: { register() { return () => {} } },
    on() { return () => {} },
    effect(factory) { disposers.push(factory()) },
    inject(names, callback) {
      if (names.includes('univer')) {
        this.univer = univer
        callback(this)
        return
      }
      if (names.includes('webServer')) callback(this)
    },
    get(name) {
      if (name === 'sessions') return { get: id => id === SESSION ? { header: { cwd: workspace } } : undefined }
      return undefined
    },
    webServer: { register(route) { routes.push(route); return () => {} } },
  }
  apply(ctx, {
    backend: 'local', databasePath, remoteTimeoutMs: 5000, exposeApi: false, exposeWeb: true,
    apiPrefix: '/knowledge-api/v1', webPath: '/knowledge', extractionEnabled: false,
    defaultScope: 'global', artifactArchivePath: archives, artifactArchiveEnabled: true,
    artifactArchiveBaseName: '资料库',
  })
  t.after(async () => {
    for (const dispose of disposers.reverse()) await dispose()
    await observer.close()
    await rm(root, { recursive: true, force: true })
  })

  const prefix = routes.find(route => route.kind === 'prefix' && route.path === '/knowledge-local/v1')
  assert.ok(prefix, 'management API prefix was registered')
  const server = await listen((request, response) => prefix.handler(request, response))
  t.after(async () => { await close(server) })
  const base = `http://127.0.0.1:${server.address().port}/knowledge-local/v1`

  const opened = await fetch(`${base}/artifacts/${artifact.id}/univer`, {
    method: 'POST', headers: HEADERS, body: JSON.stringify({ sessionId: SESSION }),
  })
  assert.equal(opened.status, 200)
  const copy = await opened.json()
  assert.match(copy.handleId, /^[a-f0-9]{24}$/u)
  const viewer = new URL(copy.url, 'http://localhost')
  assert.equal(viewer.pathname, '/univer-viewer/')
  assert.deepEqual(Object.fromEntries(viewer.searchParams), {
    file: 'office-key', sessionId: SESSION, unit: 'slide-1', mode: 'embedded', scope: 'trunk', editable: 'true',
  })
  const copies = (await readdir(workspace)).filter(name => name.startsWith('.knowledge-office-'))
  assert.equal(copies.length, 1, 'the editing copy lives inside the session workspace')

  const exported = await fetch(`${base}/artifacts/${artifact.id}/univer-export`, {
    method: 'POST', headers: HEADERS, body: JSON.stringify({ handleId: copy.handleId }),
  })
  assert.equal(exported.status, 200)
  const raw = await fetch(`${base}/artifacts/${artifact.id}/raw`, { headers: HEADERS })
  assert.equal(raw.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.presentationml.presentation')
  assert.equal(Buffer.from(await raw.arrayBuffer()).toString('utf8'), 'exported-bytes')
  assert.equal((await readdir(workspace)).filter(name => name.startsWith('.knowledge-office-')).length, 0, 'export removes the copy')
  assert.equal((await stat(join(root, 'archives', 'index.json'))).isFile(), true)

  const reused = await fetch(`${base}/artifacts/${artifact.id}/univer-export`, {
    method: 'POST', headers: HEADERS, body: JSON.stringify({ handleId: copy.handleId }),
  })
  assert.equal(reused.status, 409)

  // A browser without a DSH session keeps the historical worktree preview.
  const missingSession = await fetch(`${base}/artifacts/${artifact.id}/univer`, {
    method: 'POST', headers: HEADERS, body: '{}',
  })
  assert.equal(missingSession.status, 200)
  assert.equal((await missingSession.json()).worktreeId, 'wt-legacy')

  const unknown = await fetch(`${base}/artifacts/does-not-exist/univer`, {
    method: 'POST', headers: HEADERS, body: JSON.stringify({ sessionId: SESSION }),
  })
  assert.equal(unknown.status, 404)
  assert.match(await readFile(join(workspace, '演示.pptx'), 'utf8'), /original-bytes/u)
})
