import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalKnowledgeProvider } from '../lib/local-provider.js'

const base = { knowledgeBaseId: 'default', group: 'ops', title: 'doc', body: 'body text', type: 'procedure', tags: [], scope: { kind: 'global' }, confidence: 0.9 }

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-group-move-'))
  const provider = new LocalKnowledgeProvider(join(root, 'knowledge.sqlite'))
  t.after(async () => { await provider.close(); await rm(root, { recursive: true, force: true }) })
  return provider
}

test('moving a group carries every document and can rename it', async t => {
  const provider = await fixture(t)
  const first = await provider.create({ ...base, title: 'first' })
  const second = await provider.create({ ...base, title: 'second' })
  await provider.create({ ...base, title: 'other', group: 'misc' })
  const target = await provider.createKnowledgeBase({
    name: 'Archive', description: 'archive base', defaultTags: [], extractionInstructions: '', writebackPolicy: 'conservative',
  })

  const result = await provider.moveDocumentGroup('default', 'ops', target.id, 'done')
  assert.equal(result.moved, 2)

  const moved = await provider.listDocuments(target.id)
  assert.deepEqual(moved.map(item => item.title).sort(), ['first', 'second'])
  for (const item of moved) assert.equal(item.group, 'done')
  const stillDefault = await provider.listDocuments('default')
  assert.deepEqual(stillDefault.map(item => item.title), ['other'])
  assert.equal((await provider.get(first.id))?.knowledgeBaseId, target.id)
  assert.equal((await provider.get(second.id))?.group, 'done')
})

test('moving a missing group reports zero without touching other groups', async t => {
  const provider = await fixture(t)
  await provider.create(base)
  const target = await provider.createKnowledgeBase({
    name: 'Empty target', description: '', defaultTags: [], extractionInstructions: '', writebackPolicy: 'conservative',
  })
  const result = await provider.moveDocumentGroup('default', 'nope', target.id)
  assert.equal(result.moved, 0)
  assert.equal((await provider.listDocuments('default')).length, 1)
})
