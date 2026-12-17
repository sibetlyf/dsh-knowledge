import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

import { registerKnowledgeTools } from '../lib/tools.js'
import { LocalKnowledgeProvider } from '../lib/local-provider.js'
import { KnowledgeHandleCodec } from '../lib/retrieval.js'
import { KnowledgeNoteHandleCodec } from '../lib/note-reference-handle.js'
import { WikiSkillService } from '../lib/wiki/service.js'
import { parseWikiDraft } from '../lib/wiki/compile.js'

/** 与 tool-entry.test.mjs 同构的最小宿主桩：只提供 tools.register 与执行上下文 */
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'kn-wiki-tools-'))

  // 先建库并写入一页 Wiki（模拟"入库即 Wiki"已跑过）
  const dbPath = join(root, 'db.sqlite')
  {
    const db = new DatabaseSync(dbPath)
    const service = new WikiSkillService(db)
    const draft = parseWikiDraft(`---
title: 发布流程
summary: 上线前检查清单
links: []
---
## 准备
对齐版本号。[c:chunk-1]
## 发布
灰度 5%。[c:chunk-2]
`).draft
    service.wiki.upsertPage({ draft, kbId: 'default', status: 'done', issues: [], pipelineVersion: 1, promptHash: 'p' })
    db.close()
  }

  const provider = new LocalKnowledgeProvider(dbPath)
  const registered = new Map()
  const codec = new KnowledgeHandleCodec(Buffer.alloc(32, 1))
  const noteCodec = new KnowledgeNoteHandleCodec(Buffer.alloc(32, 2))
  registerKnowledgeTools(
    { tools: { register(tool) { registered.set(tool.name, tool); return () => registered.delete(tool.name) } } },
    provider,
    codec,
    noteCodec,
  )
  t.after(async () => { await provider.close(); await rm(root, { recursive: true, force: true }) })

  const session = { id: 'wiki-tools-session', header: {}, snapshotEvents: () => [] }
  const exec = { agent: { session }, signal: new AbortController().signal }
  const entry = registered.get('knowledge')
  const call = (tool, args) => entry.execute({ action: 'call', tool, arguments: args }, exec)
  return { provider, registered, entry, exec, call }
}

test('目录里出现 wiki 与文档编辑操作', async t => {
  const f = await fixture(t)
  const listed = JSON.parse(await f.entry.execute({ action: 'list', category: 'all' }, f.exec))
  const names = listed.operations.map(item => item.name)
  for (const name of ['wiki_search', 'wiki_read', 'doc_read', 'doc_apply_edit']) {
    assert.ok(names.includes(name), `缺少操作 ${name}`)
  }
  const described = JSON.parse(await f.entry.execute({ action: 'describe', tool: 'doc_apply_edit' }, f.exec))
  assert.match(JSON.stringify(described.parameters), /expectedVersion/)
})

test('wiki_search 命中页面，wiki_read 取到正文', async t => {
  const f = await fixture(t)
  const searchText = await f.call('wiki_search', { query: '发布流程' })
  assert.match(searchText, /发布流程/)
  assert.match(searchText, /slug|score/)

  const pageText = await f.call('wiki_read', { slug: '发布流程' })
  assert.match(pageText, /灰度 5%/)
  assert.match(pageText, /status: done/)

  assert.match(await f.call('wiki_read', { slug: '不存在的页' }), /No Wiki page/)
  assert.match(await f.call('wiki_search', { query: '量子计算' }), /No Wiki page matched/)
})

test('doc_read 给出正文与版本；doc_apply_edit 正常改写并递增版本', async t => {
  const f = await fixture(t)
  const created = await f.provider.create({
    knowledgeBaseId: 'default',
    group: '通用',
    title: '发布清单',
    body: '第一步：对齐版本号\n第二步：灰度 5%',
    type: 'procedure',
    tags: ['ops'],
    scope: { kind: 'global' },
    confidence: 0.9,
  })

  const readText = await f.call('doc_read', { id: created.id })
  assert.match(readText, /第一步：对齐版本号/)
  assert.match(readText, new RegExp(`version: ${created.version}`))

  const applied = await f.call('doc_apply_edit', {
    id: created.id,
    expectedVersion: created.version,
    edits: [{ target: '灰度 5%', content: '灰度 10%，观察 10 分钟' }],
  })
  assert.match(applied, /version 2/)
  assert.match(applied, /anchors applied: 1/)

  const after = await f.provider.get(created.id)
  assert.match(after.body, /灰度 10%/)
  assert.equal(after.version, 2)
})

test('doc_apply_edit：锚点缺失时不写盘；版本过期则拒绝', async t => {
  const f = await fixture(t)
  const created = await f.provider.create({
    knowledgeBaseId: 'default',
    group: '通用',
    title: '流程',
    body: '第一步：对齐版本号',
    type: 'procedure',
    tags: [],
    scope: { kind: 'global' },
    confidence: 0.8,
  })

  const rejected = await f.call('doc_apply_edit', {
    id: created.id,
    expectedVersion: created.version,
    edits: [{ target: '不存在的锚点', content: 'x' }],
  })
  assert.match(rejected, /Edit rejected/)
  assert.match(rejected, /Nothing was written/)
  assert.equal((await f.provider.get(created.id)).version, created.version)

  // 先正常改一次，再用旧版本号提交 → 必须被拒
  await f.call('doc_apply_edit', {
    id: created.id,
    expectedVersion: created.version,
    edits: [{ target: '第一步', content: '1.' }],
  })
  await assert.rejects(
    f.call('doc_apply_edit', {
      id: created.id,
      expectedVersion: created.version,
      edits: [{ target: '1.', content: '2.' }],
    }),
    /version|conflict|Conflict|stale|已被修改/i,
  )
})

test('合并后的 Wiki 工具：wiki_search(mode=index)、wiki_graph 及旧名向后兼容', async t => {
  const f = await fixture(t)
  const wikiCatalog = JSON.parse(await f.entry.execute({ action: 'list', category: 'wiki' }, f.exec))
  const wikiNames = wikiCatalog.operations.map(item => item.name).sort()
  assert.deepEqual(wikiNames, ['wiki_build', 'wiki_graph', 'wiki_read', 'wiki_save_answer', 'wiki_search'])

  // wiki_search 支持 mode=index 返回目录
  const indexText = await f.call('wiki_search', { mode: 'index' })
  assert.match(indexText, /发布流程/)

  // wiki_graph 支持 insights 与 neighbors
  const insights = await f.call('wiki_graph', { action: 'insights' })
  assert.match(insights, /Wiki 关系图洞察/)
  const neighbors = await f.call('wiki_graph', { action: 'neighbors', slug: '发布流程' })
  assert.match(neighbors, /发布流程/)

  // 旧工具名不再出现在 list 中，但 call 仍可向后兼容转发
  const legacyIndex = await f.call('knowledge_wiki_index', {})
  assert.match(legacyIndex, /发布流程/)
  const legacyInsights = await f.call('wiki_graph_insights', {})
  assert.match(legacyInsights, /Wiki 关系图洞察/)
  const legacyNeighbors = await f.call('wiki_graph_neighbors', { slug: '发布流程' })
  assert.match(legacyNeighbors, /发布流程/)
  const legacyArchive = await f.call('knowledge_wiki_archive_answer', {
    title: '归档测试结论',
    contentMd: '这是通过旧工具名归档的综合结论。',
  })
  assert.match(legacyArchive, /Archived Wiki answer/)
})

test('knowledge_search 自动联动 Wiki 且写前实体消歧防止重复页分裂', async t => {
  const f = await fixture(t)
  // 即使当前会话未挂载原始文档库，knowledge_search 也应直接命中 Wiki
  const searchOut = await f.call('knowledge_search', { query: '发布流程' })
  assert.match(searchOut, /Wiki 结构化命中/)
  assert.match(searchOut, /发布流程/)

  // knowledge_search(mode="wiki") 直查 Wiki
  const wikiModeOut = await f.call('knowledge_search', { mode: 'wiki', query: '发布流程' })
  assert.match(wikiModeOut, /发布流程/)

  // 写前实体消歧：别名/括号变体自动归并到规范 slug
  const { resolveCanonicalWikiSlug } = await import('../lib/wiki/cot-ingest.js')
  const existing = [{
    slug: 'classifier-free-guidance',
    kbId: 'default',
    title: 'Classifier-Free Guidance',
    summary: '无分类器引导技术',
    contentMd: '---\ntitle: Classifier-Free Guidance\ntype: concept\naliases: [CFG, 无分类器引导]\n---\n正文',
    citationsJson: '[]',
    status: 'done',
    reason: '',
    pipelineVersion: 2,
    promptHash: 'cot-v2:concept',
    updatedAt: new Date().toISOString(),
  }]
  const byAlias = resolveCanonicalWikiSlug('cfg', '---\ntitle: CFG\ntype: concept\n---\n', existing)
  assert.equal(byAlias.slug, 'classifier-free-guidance')
  const byVariant = resolveCanonicalWikiSlug('classifier-free-guidance-cfg', '---\ntitle: Classifier-Free Guidance (CFG)\ntype: concept\n---\n', existing)
  assert.equal(byVariant.slug, 'classifier-free-guidance')
})
