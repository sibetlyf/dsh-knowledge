import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalKnowledgeProvider } from '../lib/local-provider.js'
import { KnowledgeHandleCodec, searchMountedKnowledge, assembleSearchContext } from '../lib/retrieval.js'
import { RecallLedger, recallHitKey } from '../lib/recall-ledger.js'

test('context assembly honours the budget and the ledger dedupes across turns', async t => {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-context-'))
  const provider = new LocalKnowledgeProvider(join(root, 'knowledge.sqlite'))
  t.after(async () => { await provider.close(); await rm(root, { recursive: true, force: true }) })
  const base = await provider.createKnowledgeBase({
    name: '部署库', description: '部署资料', defaultTags: [], extractionInstructions: '', writebackPolicy: 'conservative',
  })
  for (let index = 0; index < 4; index += 1) {
    await provider.create({
      knowledgeBaseId: base.id, group: 'G', title: `部署指南 ${index}`,
      body: `# 部署指南 ${index}\n\n部署流程第 ${index} 步需要先检查配置，再执行发布。\n`.repeat(6),
      type: 'procedure', tags: ['ops'], scope: { kind: 'global' }, confidence: 0.9,
    })
  }
  const session = { id: 'context-session', header: {} }
  await provider.upsertMount({
    targetKind: 'session', targetId: session.id, knowledgeBaseId: base.id, enabled: true, recallEnabled: true,
    writeMode: 'none', includeTags: [], excludeTags: [], extractionInstructions: '',
  })
  const agent = { session }
  const mounts = await provider.resolveMounts(session.id, undefined)
  const codec = new KnowledgeHandleCodec(Buffer.alloc(32, 1))
  const hits = await searchMountedKnowledge(provider, agent, mounts, '部署流程 发布', 8, codec)
  assert.ok(hits.length >= 2)
  const keys = hits.map(recallHitKey)

  const ledger = new RecallLedger()
  assert.equal(ledger.partition(session.id, keys).fresh.length, keys.length)
  const first = assembleSearchContext({
    query: '部署流程 发布', hits, budgetChars: 2000, overviews: [{ base: '部署库', text: '# 概览\n\n4 篇文档，1 个分组。' }],
  })
  assert.ok(first.included >= 1)
  assert.ok(first.text.length <= 2600, `context too long: ${first.text.length}`)
  assert.match(first.text, /L1 概览/)
  assert.match(first.text, /mode=read/)
  ledger.mark(session.id, first.freshKeys)
  assert.ok(ledger.size(session.id) >= 1)

  const { duplicates } = ledger.partition(session.id, keys)
  assert.ok(duplicates.length >= 1)
  const second = assembleSearchContext({
    query: '部署流程 发布', hits, budgetChars: 2000, duplicateKeys: new Set(duplicates),
  })
  assert.match(second.text, /本会话已读过/)
  assert.equal(second.duplicates, duplicates.length)
})
