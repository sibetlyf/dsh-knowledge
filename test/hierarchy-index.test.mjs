import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalKnowledgeProvider } from '../lib/local-provider.js'
import { HierarchyIndex, hierarchySegment } from '../lib/hierarchy-index.js'

test('hierarchy index builds L0/L1 files and retries failed jobs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-hierarchy-'))
  const provider = new LocalKnowledgeProvider(join(root, 'knowledge.sqlite'))
  const index = new HierarchyIndex({ root, provider, debounceMs: 10 })
  t.after(async () => { await index.stop(); await provider.close(); await rm(root, { recursive: true, force: true }) })
  const base = await provider.createKnowledgeBase({
    name: '测试库', description: '验证分层索引', defaultTags: [], extractionInstructions: '', writebackPolicy: 'conservative',
  })
  await provider.create({ knowledgeBaseId: base.id, group: '项目A', title: '部署手册', body: '# 部署手册\n\n首次部署需要先初始化数据库。\n更多内容。', type: 'procedure', tags: [], scope: { kind: 'global' }, confidence: 0.9 })
  await provider.create({ knowledgeBaseId: base.id, group: '项目A', title: '发布清单', body: '发布前检查灰度开关。', type: 'procedure', tags: [], scope: { kind: 'global' }, confidence: 0.9 })
  await index.start()
  await index.flush()
  const baseDir = join(root, 'hierarchy', hierarchySegment(base.id))
  const groupDir = join(baseDir, hierarchySegment('项目A'))
  const abstract = await readFile(join(groupDir, '.abstract.md'), 'utf8')
  assert.match(abstract, /部署手册/)
  assert.match(abstract, /发布清单/)
  const overview = await readFile(join(groupDir, '.overview.md'), 'utf8')
  assert.match(overview, /首次部署需要先初始化数据库/)
  const baseAbstract = await readFile(join(baseDir, '.abstract.md'), 'utf8')
  assert.match(baseAbstract, /2 篇文档/)
  const top = await index.topAbstract()
  assert.match(top, /测试库/)
  assert.match(await readFile(join(root, 'hierarchy', 'jobs.json'), 'utf8'), /pending/)

  const brokenRoot = join(root, 'broken')
  const broken = new HierarchyIndex({
    root: brokenRoot,
    provider: {
      listKnowledgeBases: async () => [{ id: 'b1', name: 'X', description: '' }],
      listDocuments: async () => { throw new Error('boom') },
    },
    debounceMs: 1,
  })
  await broken.start()
  await broken.flush()
  const state = await broken.overview()
  assert.equal(state.pending.b1.attempts, 1)
  assert.equal(state.last.ok, false)
  assert.match(state.last.error, /boom/)
  await broken.stop()
})
