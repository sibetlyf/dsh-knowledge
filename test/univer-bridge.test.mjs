import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { exportUniverSource, openUniverEditor, openUniverOfficeCopy } from '../lib/univer-bridge.js'

test('Office import scopes source and opens the exact worktree and unit in Univer', async () => {
  const source = resolve('fixtures', 'slides.pptx')
  const calls = []
  const service = {
    async newFile() {},
    async worktree() { return { result: { worktreeId: 'draft-1' } } },
    async importUnitContent(request) {
      calls.push(request)
      return { result: { unitId: 'slide-1' } }
    },
    async fileState() { return { viewerUrl: '/univer-viewer/?file=authorized-key' } },
  }
  const result = await openUniverEditor(service, source, 'slides.pptx')
  assert.equal(calls[0].sourceWorkspace, dirname(source))
  const viewer = new URL(result.url, 'http://localhost')
  assert.deepEqual(Object.fromEntries(viewer.searchParams), {
    file: 'authorized-key', worktree: 'draft-1', unit: 'slide-1', mode: 'embedded', scope: 'worktree',
  })
})

test('Office copy imports to trunk and opens the session-scoped editable Unit', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'knowledge-office-test-'))
  const requests = []
  const gateway = createServer(async (request, response) => {
    requests.push(request.url)
    for await (const _ of request) { /* drain request */ }
    const payload = request.url.includes('/upload?') ? { FileId: 'upload-1' }
      : request.url.endsWith('/3/import') ? { taskID: 'task-1' }
      : { status: 'done', import: { unitID: 'slide-1' } }
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify(payload))
  })
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  t.after(async () => {
    gateway.closeAllConnections()
    await new Promise(resolve => gateway.close(resolve))
    await rm(workspace, { recursive: true, force: true })
  })
  const result = await openUniverOfficeCopy({
    ensureGateway: async () => ({ ok: true, gateway: `http://127.0.0.1:${gateway.address().port}` }),
    newFile: async ({ file }) => writeFile(file, ''),
    fileState: async () => ({ viewerUrl: '/univer-viewer/?file=authorized-key' }),
  }, { workspace, sessionId: 'session-1', name: 'sample.pptx', bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04]) })
  assert.deepEqual(requests, [
    '/uf/authorized-key/universer-api/stream/file/upload?source=1&flate=false&size=4',
    '/uf/authorized-key/universer-api/exchange/3/import',
    '/uf/authorized-key/universer-api/exchange/task/task-1',
  ])
  assert.deepEqual(Object.fromEntries(new URL(result.url, 'http://localhost').searchParams), {
    file: 'authorized-key', sessionId: 'session-1', unit: 'slide-1', mode: 'embedded', scope: 'trunk', editable: 'true',
  })
})

test('Office export scopes the destination separately from the Univer file', async () => {
  const file = resolve('drafts', 'slides.univer')
  const output = resolve('exports', 'slides.pptx')
  await exportUniverSource({
    async exportUnitContent(request) {
      assert.equal(request.workspace, dirname(file))
      assert.equal(request.outputWorkspace, dirname(output))
      assert.equal(request.worktreeId, 'draft-1')
      assert.equal(request.unitId, 'slide-1')
    },
  }, { file, output, worktreeId: 'draft-1', unitId: 'slide-1' })
})
