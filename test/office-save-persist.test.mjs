import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ArtifactArchiver } from '../lib/artifacts/archive.js'
import { LocalKnowledgeProvider } from '../lib/local-provider.js'
import { buildOfficeTemplateFile } from '../lib/new-file-templates.js'

test('saving edited Office bytes through the archiver refreshes the knowledge entry and persists the new blob', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-kn-office-save-'))
  const workspace = join(root, 'workspace')
  await mkdir(workspace, { recursive: true })
  const first = buildOfficeTemplateFile('xlsx', 'first-title').bytes
  const second = buildOfficeTemplateFile('xlsx', 'second-title').bytes
  const file = join(workspace, 'edited.xlsx')
  await writeFile(file, first)
  const provider = new LocalKnowledgeProvider(join(root, 'knowledge.sqlite'))
  const archiver = new ArtifactArchiver({
    root: join(root, 'artifacts'),
    provider,
    baseName: '我的上传',
    extensions: ['xlsx'],
    excludePatterns: [],
    maxFileBytes: 1024 * 1024,
    maxContentChars: 4000,
    maxEntries: 100,
    autoMount: false,
    storeContent: true,
    logger: { info() {}, warn() {} },
  })
  t.after(async () => {
    await archiver.close()
    await provider.close()
    await rm(root, { recursive: true, force: true })
  })
  const summary = await archiver.ingest([{ path: 'edited.xlsx', source: 'upload' }], {
    sessionId: 'manual-upload', cwd: workspace, turn: 1, knowledgeBaseName: '我的上传', group: '产品/周报',
  })
  assert.equal(summary.captured, 1)
  const entryId = summary.items[0].entryId
  const before = await provider.get(entryId)
  assert.ok(before.body.includes('first-title'))
  assert.equal(before.group, '产品/周报')
  const artifactId = (await archiver.list())[0].id

  // Simulate the bytes exported by the Office editor after the user saved a change.
  await writeFile(file, second)
  const saved = await archiver.replaceArtifactBytes(artifactId, second)
  assert.equal(saved.status, 200)

  const after = await provider.get(entryId)
  assert.equal(after.id, before.id)
  assert.ok(after.version > before.version, 'knowledge document version should increase')
  assert.ok(after.body.includes('second-title'), 'knowledge text should be re-extracted from the saved bytes')
  assert.ok(!after.body.includes('first-title'), 'old extracted text should be replaced')
  assert.equal(after.group, '产品/周报', 'chosen folder must be preserved')

  // The next manifest write (any ingest) must keep the saved bytes and bumped version.
  const again = await archiver.ingest([{ path: 'edited.xlsx', source: 'upload' }], {
    sessionId: 'manual-upload', cwd: workspace, turn: 2, knowledgeBaseName: '我的上传', group: '产品/周报',
  })
  assert.equal(again.captured + again.updated, 0)
  assert.equal(again.unchanged, 1)
  const manifest = JSON.parse(await readFile(join(root, 'artifacts', 'index.json'), 'utf8'))
  const record = Object.values(manifest.artifacts).find(item => item.entryId === entryId)
  assert.equal(record.version, 2)
  const final = await provider.get(entryId)
  assert.ok(final.body.includes('second-title'))
})
