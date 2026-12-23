import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { LocalKnowledgeProvider } from '../lib/local-provider.js'

test('locked managed upload export falls back to a sibling file and relinks the source', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-kn-export-relink-'))
  const provider = new LocalKnowledgeProvider(join(root, 'knowledge.sqlite'))
  t.after(async () => {
    await provider.close()
    await rm(root, { recursive: true, force: true, force: true }).catch(() => {})
  })
  const uploads = join(root, 'uploads')
  await mkdir(uploads, { recursive: true })
  const original = join(uploads, 'test.docx')
  await writeFile(original, 'old-bytes')
  const entry = await provider.create({
    knowledgeBaseId: 'default', group: '上传文件', title: 'test.docx', body: '旧正文', type: 'fact', tags: [], scope: { kind: 'global' }, confidence: 0.9,
  })
  provider.db.prepare(`
    INSERT INTO knowledge_document_sources(entry_id,storage_mode,source_path,source_sha256,source_mtime_ms,source_size,extension,fuel_role,locator_map_json,table_schema_json,last_parsed_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)
  `).run(entry.id, 'managed', original, 'oldhash', 1, 9, 'docx', 'none', '[]', null, new Date().toISOString())

  const exported = new Uint8Array([80, 75, 3, 4, 1, 2, 3])
  const adopted = await provider.adoptManagedExportSource(entry.id, exported)
  assert.ok(adopted)
  assert.notEqual(adopted.path, original)
  assert.equal(adopted.path.endsWith('.docx'), true)
  assert.deepEqual(new Uint8Array(await readFile(adopted.path)), exported)
  assert.equal(await readFile(original, 'utf8'), 'old-bytes', 'the locked/original upload must remain untouched')
  assert.equal(await provider.linkedSourcePath(entry.id), adopted.path)
  const row = provider.db.prepare('SELECT source_path, source_size, source_sha256 FROM knowledge_document_sources WHERE entry_id=?').get(entry.id)
  assert.equal(row.source_path, adopted.path)
  assert.equal(row.source_size, exported.length)
  assert.equal(row.source_sha256.length, 64)
})
