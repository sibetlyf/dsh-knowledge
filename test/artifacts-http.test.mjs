import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { listArtifacts, readArtifactBytes, replaceArtifactBytes } from '../lib/artifacts/http.js'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'kn-artifacts-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const bytes = Buffer.from('# hello\nartifact body\n', 'utf8')
  const sha = createHash('sha256').update(bytes).digest('hex')
  const blob = `blobs/${sha.slice(0, 2)}/${sha}.md`
  await mkdir(join(root, 'blobs', sha.slice(0, 2)), { recursive: true })
  await writeFile(join(root, blob), bytes)
  const index = {
    version: 1,
    artifacts: {
      '/abs/path/doc.md': {
        id: 'art-1',
        path: '/abs/path/doc.md',
        display: 'docs/doc.md',
        sha256: sha,
        size: bytes.byteLength,
        extension: 'md',
        mediaType: 'text/markdown',
        contentKind: 'text',
        version: 1,
        blob,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    },
  }
  await writeFile(join(root, 'index.json'), JSON.stringify(index, null, 2))
  return { root, bytes, sha }
}

test('列出与读取制品字节', async (t) => {
  const f = await fixture(t)
  const listed = await listArtifacts({ root: f.root }, new URLSearchParams({ limit: '10' }))
  assert.equal(listed.status, 200)
  assert.equal(listed.body.artifacts.length, 1)
  assert.equal(listed.body.artifacts[0].id, 'art-1')

  const read = await readArtifactBytes({ root: f.root }, 'art-1')
  assert.equal(read.status, 200)
  assert.equal(Buffer.from(read.bytes ?? new Uint8Array()).toString('utf8'), f.bytes.toString('utf8'))
  assert.equal(read.contentType, 'text/markdown')

  const missing = await readArtifactBytes({ root: f.root }, 'nope')
  assert.equal(missing.status, 404)
})

test('写回新版本：内容寻址、版本 +1、sha 更新、旧 blob 保留', async (t) => {
  const f = await fixture(t)
  const next = Buffer.from('edited\n', 'utf8')
  const written = await replaceArtifactBytes({ root: f.root }, 'art-1', new Uint8Array(next))
  assert.equal(written.status, 200)
  assert.equal(written.body.version, 2)
  assert.equal(written.body.size, next.byteLength)

  const index = JSON.parse(await readFile(join(f.root, 'index.json'), 'utf8'))
  const entry = Object.values(index.artifacts)[0]
  assert.equal(entry.version, 2)
  assert.equal(entry.sha256, createHash('sha256').update(next).digest('hex'))
  assert.notEqual(entry.blob, `blobs/${f.sha.slice(0, 2)}/${f.sha}.md`)
  // 旧 blob 仍在（可回滚）
  const oldBlob = await readFile(join(f.root, `blobs/${f.sha.slice(0, 2)}/${f.sha}.md`))
  assert.equal(oldBlob.toString('utf8'), f.bytes.toString('utf8'))
  // 新内容可读回
  const read = await readArtifactBytes({ root: f.root }, 'art-1')
  assert.equal(Buffer.from(read.bytes ?? new Uint8Array()).toString('utf8'), 'edited\n')
})

test('写回带 expectedSha256：不匹配时拒绝，防止覆盖他人版本', async (t) => {
  const f = await fixture(t)
  const conflict = await replaceArtifactBytes({ root: f.root }, 'art-1', new Uint8Array(Buffer.from('x')), { expectedSha256: 'deadbeef' })
  assert.equal(conflict.status, 409)

  const ok = await replaceArtifactBytes({ root: f.root }, 'art-1', new Uint8Array(Buffer.from('y')), { expectedSha256: f.sha })
  assert.equal(ok.status, 200)
})
