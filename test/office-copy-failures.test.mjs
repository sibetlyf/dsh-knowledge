import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openUniverOfficeCopy } from '../lib/univer-bridge.js'

/** Start a fake Gateway that records the trunk exchange calls it receives. */
async function fakeGateway(handler) {
  const calls = []
  const server = createServer(async (request, response) => {
    const body = []
    for await (const chunk of request) body.push(chunk)
    calls.push({ url: request.url, headers: request.headers, body: Buffer.concat(body) })
    await handler(request, response, calls)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  return {
    origin: `http://127.0.0.1:${port}`,
    calls,
    async close() {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

function json(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(value))
}

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-office-copy-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('the Office copy leaves no directory behind and no viewer URL on failure', async t => {
  const root = await workspace(t)
  const gateway = await fakeGateway((request, response) => json(response, 500, { error: { message: 'import failed' } }))
  t.after(() => gateway.close())
  const service = {
    ensureGateway: async () => ({ ok: true, gateway: gateway.origin }),
    newFile: async ({ file }) => writeFile(file, ''),
    fileState: async () => ({ viewerUrl: '/univer-viewer/?file=office-key' }),
  }
  await assert.rejects(
    openUniverOfficeCopy(service, { workspace: root, sessionId: 's1', name: 'sample.pptx', bytes: new Uint8Array([0x50, 0x4b, 3, 4]) }),
    /HTTP 500/,
  )
  assert.deepEqual((await readdir(root)).filter(name => name.startsWith('.knowledge-office-')), [])
})

test('an unsupported format and an unavailable gateway are refused before any copy exists', async t => {
  const root = await workspace(t)
  const service = {
    ensureGateway: async () => ({ ok: false, reason: 'port in use' }),
    newFile: async () => { throw new Error('should not run') },
    fileState: async () => ({ viewerUrl: '/univer-viewer/?file=office-key' }),
  }
  await assert.rejects(
    openUniverOfficeCopy(service, { workspace: root, sessionId: 's1', name: 'readme.md', bytes: new Uint8Array([1]) }),
    /DOCX/,
  )
  await assert.rejects(
    openUniverOfficeCopy(service, { workspace: root, sessionId: 's1', name: 'sample.pptx', bytes: new Uint8Array([0x50, 0x4b, 3, 4]) }),
    /不可用/,
  )
  assert.deepEqual(await readdir(root), [])
})

test('the copy uploads the original bytes and waits for the import task to finish', async t => {
  const root = await workspace(t)
  let polls = 0
  const gateway = await fakeGateway((request, response) => {
    const url = request.url
    if (url.includes('/stream/file/upload')) return json(response, 201, { FileId: 'upload-9' })
    if (url.endsWith('/1/import')) return json(response, 200, { taskID: 'task-9', status: 'pending' })
    polls += 1
    return polls < 3
      ? json(response, 200, { taskID: 'task-9', status: 'pending' })
      : json(response, 200, { taskID: 'task-9', status: 'done', import: { unitID: 'doc-9' } })
  })
  t.after(() => gateway.close())
  const service = {
    ensureGateway: async () => ({ ok: true, gateway: gateway.origin }),
    newFile: async ({ file }) => writeFile(file, ''),
    fileState: async () => ({ viewerUrl: '/univer-viewer/?file=doc-key' }),
  }
  const copy = await openUniverOfficeCopy(service, {
    workspace: root, sessionId: 'session-9', name: 'report.docx', bytes: new Uint8Array([0x50, 0x4b, 3, 4]),
  })
  t.after(() => rm(copy.directory, { recursive: true, force: true }))
  assert.equal(polls, 3, 'the importer polled until the task reported done')
  assert.equal(copy.file.startsWith(copy.directory), true)
  assert.deepEqual(Object.fromEntries(new URL(copy.url, 'http://localhost').searchParams), {
    file: 'doc-key', sessionId: 'session-9', unit: 'doc-9', mode: 'embedded', scope: 'trunk', editable: 'true',
  })
  const upload = gateway.calls.find(call => call.url.includes('/stream/file/upload'))
  assert.match(upload.url, /source=1&flate=false&size=4/u)
  assert.equal(upload.headers['content-type']?.startsWith('multipart/form-data'), true)
  assert.equal(upload.body.includes('report.docx'), true)
  assert.equal((await readdir(root)).filter(name => name.startsWith('.knowledge-office-')).length, 1)
  assert.equal((await readFile(join(copy.directory, 'office.univer'), 'utf8')), '')
})
