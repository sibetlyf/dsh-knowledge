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
  provider.hierarchyIndexInstance = index
  provider.onDocumentsChanged = ids => index.enqueue(ids)
  t.after(async () => { await index.stop(); await provider.close(); await rm(root, { recursive: true, force: true }) })
  const base = await provider.createKnowledgeBase({
    name: '测试库', description: '验证分层索引', defaultTags: [], extractionInstructions: '', writebackPolicy: 'conservative',
  })
  const deploy = await provider.create({ knowledgeBaseId: base.id, group: '项目A', title: '部署手册', body: '# 部署手册\n\n首次部署需要先初始化数据库。\n更多内容。', type: 'procedure', tags: [], scope: { kind: 'global' }, confidence: 0.9 })
  const release = await provider.create({ knowledgeBaseId: base.id, group: '项目A', title: '发布清单', body: '发布前检查灰度开关。', type: 'procedure', tags: [], scope: { kind: 'global' }, confidence: 0.9 })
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
  assert.match(await index.baseOverview(base.id), /部署手册/)

  // 分组移动后，旧分组的 L0/L1 文件被清理，新分组生成索引。
  await provider.assignDocumentGroup(base.id, [deploy.id, release.id], '项目B')
  await index.flush()
  await assert.rejects(readFile(join(groupDir, '.abstract.md')))
  await assert.rejects(readFile(join(groupDir, '.overview.md')))
  const movedDir = join(baseDir, hierarchySegment('项目B'))
  assert.match(await readFile(join(movedDir, '.abstract.md'), 'utf8'), /部署手册/)
  assert.match(await readFile(join(movedDir, '.overview.md'), 'utf8'), /发布清单/)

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

test('optional semantic summaries are used and cached by input', async t => {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-hierarchy-semantic-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  let calls = 0
  const provider = {
    listKnowledgeBases: async () => [{ id: 'b1', name: '测试库', description: '测试描述' }],
    listDocuments: async () => [{
      id: 'd1', knowledgeBaseId: 'b1', group: '项目A', title: '部署手册', content: '首次部署需要初始化数据库。',
      relPath: 'a.md', entryCount: 1, contentHash: 'x', documentState: 'open', createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z',
    }],
  }
  const index = new HierarchyIndex({
    root, provider, debounceMs: 1,
    summarize: async ({ kind, title }) => { calls += 1; return `${kind === 'abstract' ? '摘要' : '概览'}：${title}` },
  })
  t.after(async () => { await index.stop() })
  await index.start()
  await index.flush()
  assert.ok(calls > 0)
  const overview = await readFile(join(root, 'hierarchy', hierarchySegment('b1'), hierarchySegment('项目A'), '.overview.md'), 'utf8')
  assert.match(overview, /概览：测试库 \/ 项目A/)
  assert.match(overview, /文档清单/)
  const before = calls
  index.enqueue(['b1'], 'again')
  await index.flush()
  assert.equal(calls, before, 'unchanged input should be served from semantic cache')
})
