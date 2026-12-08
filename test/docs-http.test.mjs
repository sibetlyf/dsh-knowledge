import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { LocalKnowledgeProvider } from '../lib/local-provider.js'
import { handleDocsHttp } from '../lib/documents/http.js'

function fakeLlm(text) {
  return {
    stream: () => (async function* () {
      yield { type: 'text-delta', text }
    })(),
    listProviders: () => [],
    listModels: async () => [],
    resolveModelInfo: async () => ({ provider: 'p', id: 'm', name: 'm' }),
  }
}

async function fixture(t, llmText = '改写后的片段') {
  const root = await mkdtemp(join(tmpdir(), 'kn-docs-http-'))
  const provider = new LocalKnowledgeProvider(join(root, 'db.sqlite'))
  t.after(async () => { await provider.close(); await rm(root, { recursive: true, force: true }) })

  const bases = await provider.listKnowledgeBases()
  const kbId = bases[0].id
  const entry = await provider.create({
    knowledgeBaseId: kbId,
    group: '通用',
    title: '发布清单',
    body: '第一步：对齐版本号\n第二步：灰度 5%',
    type: 'procedure',
    tags: [],
    scope: { kind: 'global' },
    confidence: 0.9,
  })
  await provider.patchKnowledgeBase(kbId, { writebackProvider: 'deepseek', writebackModel: 'chat' })
  return { provider, kbId, entry, deps: { provider, llm: fakeLlm(llmText) } }
}

test('GET docs/:id/text 返回正文与版本', async (t) => {
  const f = await fixture(t)
  const res = await handleDocsHttp(f.deps, 'GET', ['docs', f.entry.id, 'text'], async () => ({}))
  assert.equal(res.status, 200)
  assert.equal(res.body.version, f.entry.version)
  assert.match(res.body.body, /灰度 5%/)
  assert.equal(res.body.editable, true)

  const missing = await handleDocsHttp(f.deps, 'GET', ['docs', 'nope', 'text'], async () => ({}))
  assert.equal(missing.status, 404)
})

test('PUT docs/:id/text 带版本写入；旧版本被拒绝', async (t) => {
  const f = await fixture(t)
  const saved = await handleDocsHttp(f.deps, 'PUT', ['docs', f.entry.id, 'text'], async () => ({
    body: '第一步：对齐版本号\n第二步：灰度 10%',
    expectedVersion: f.entry.version,
  }))
  assert.equal(saved.status, 200)
  assert.equal(saved.body.version, f.entry.version + 1)
  assert.match(saved.body.body, /灰度 10%/)

  // 用旧版本再写 → 冲突
  const conflict = await handleDocsHttp(f.deps, 'PUT', ['docs', f.entry.id, 'text'], async () => ({
    body: '第三步：无关内容',
    expectedVersion: f.entry.version,
  }))
  assert.equal(conflict.status, 409)

  // 缺 expectedVersion → 400
  const bad = await handleDocsHttp(f.deps, 'PUT', ['docs', f.entry.id, 'text'], async () => ({ body: 'x' }))
  assert.equal(bad.status, 400)
})

test('POST ai-edit：出提案不改盘；应用由 PUT 完成', async (t) => {
  const f = await fixture(t, '第二步：灰度 10%，观察 10 分钟')
  const res = await handleDocsHttp(f.deps, 'POST', ['docs', f.entry.id, 'ai-edit'], async () => ({
    instruction: '把灰度比例改成 10% 并补观察时间',
    selection: '第二步：灰度 5%',
  }))
  assert.equal(res.status, 200)
  assert.equal(res.body.after, '第二步：灰度 10%，观察 10 分钟')
  assert.match(res.body.preview, /观察 10 分钟/)
  assert.equal(res.body.baseVersion, f.entry.version)
  assert.equal(res.body.provider, 'deepseek')

  // 提案不落盘
  const current = await f.provider.get(f.entry.id)
  assert.match(current.body, /灰度 5%/)
  assert.equal(current.version, f.entry.version)

  // 应用走 PUT
  const applied = await handleDocsHttp(f.deps, 'PUT', ['docs', f.entry.id, 'text'], async () => ({
    body: res.body.preview,
    expectedVersion: res.body.baseVersion,
  }))
  assert.equal(applied.status, 200)
  assert.match((await f.provider.get(f.entry.id)).body, /灰度 10%/)
})

test('POST ai-edit：缺选区/选区不唯一/无模型路由都明确拒绝', async (t) => {
  const f = await fixture(t)
  const noSelection = await handleDocsHttp(f.deps, 'POST', ['docs', f.entry.id, 'ai-edit'], async () => ({ instruction: '改一下' }))
  assert.equal(noSelection.status, 400)

  const stale = await handleDocsHttp(f.deps, 'POST', ['docs', f.entry.id, 'ai-edit'], async () => ({
    instruction: '改一下',
    selection: '不存在的片段',
  }))
  assert.equal(stale.status, 409)

  // 去掉知识库路由 → 409 提示配置
  const bases = await f.provider.listKnowledgeBases()
  await f.provider.patchKnowledgeBase(bases[0].id, { writebackProvider: null, writebackModel: null })
  const noRoute = await handleDocsHttp(f.deps, 'POST', ['docs', f.entry.id, 'ai-edit'], async () => ({
    instruction: '改一下',
    selection: '第一步：对齐版本号',
  }))
  assert.equal(noRoute.status, 409)
  assert.match(String(noRoute.body.error), /模型路由/)
})
