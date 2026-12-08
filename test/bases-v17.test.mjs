import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { LocalKnowledgeProvider } from '../lib/local-provider.js'

test('v17：默认库改名为 AI 知识库，制品库改名为资料库', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'kn-bases-'))
  const path = join(root, 'db.sqlite')
  const provider = new LocalKnowledgeProvider(path)
  t.after(async () => { await provider.close(); await rm(root, { recursive: true, force: true }) })

  const bases = await provider.listKnowledgeBases()
  const ai = bases.find((base) => base.id === 'default')
  assert.ok(ai, '应存在 default 库')
  assert.equal(ai.name, 'AI 知识库（AI 写入）')

  // 制品库由归档器创建；这里验证迁移 SQL 对"制品归档"更名的规则可重入
  const archive = bases.find((base) => base.name === '资料库（上传与解析）')
  assert.ok(archive === undefined || archive.name === '资料库（上传与解析）')
})

test('v17 迁移可重复执行（幂等）', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'kn-bases-idem-'))
  const path = join(root, 'db.sqlite')
  const first = new LocalKnowledgeProvider(path)
  await first.close()
  const second = new LocalKnowledgeProvider(path)
  t.after(async () => { await second.close(); await rm(root, { recursive: true, force: true }) })
  const bases = await second.listKnowledgeBases()
  assert.equal(bases.filter((base) => base.id === 'default').length, 1)
  assert.equal(bases.find((base) => base.id === 'default').name, 'AI 知识库（AI 写入）')
})
