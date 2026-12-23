import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { LocalKnowledgeProvider } from '../lib/local-provider.js'
import { WikiSkillService } from '../lib/wiki/service.js'
import { parseWikiDraft } from '../lib/wiki/compile.js'
import { handleWikiHttp } from '../lib/wiki/http.js'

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

function wikiReply(user) {
  const heading = /## 本节：(.+)/.exec(user)?.[1] ?? '正文'
  const title = /## 文档：(.+)/.exec(user)?.[1] ?? '文档'
  const chunk = /\[c:([^\]\s]+)\]/.exec(user)?.[1] ?? 's0c0'
  return `---
title: ${title} · ${heading}
summary: 关于${heading}的整理
links: []
---
## ${heading}
按流程执行（依据 ${chunk}）。[c:${chunk}]
`
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'kn-wiki-http-'))
  const provider = new LocalKnowledgeProvider(join(root, 'db.sqlite'))
  t.after(async () => { await provider.close(); await rm(root, { recursive: true, force: true }) })

  const bases = await provider.listKnowledgeBases()
  const kbId = bases[0].id
  const entry = await provider.create({
    knowledgeBaseId: kbId,
    group: '通用',
    title: '发布流程',
    body: '## 准备\n对齐版本号\n## 发布\n灰度 5%',
    type: 'procedure',
    tags: [],
    scope: { kind: 'global' },
    confidence: 0.9,
  })
  return { provider, kbId, entry }
}

test('GET wiki/pages：按知识库列页；空库为空数组', async (t) => {
  const f = await fixture(t)
  const deps = { provider: f.provider, llm: fakeLlm('') }

  const empty = await handleWikiHttp(deps, 'GET', ['wiki', 'pages'], new URLSearchParams({ knowledgeBaseId: f.kbId }), async () => ({}))
  assert.equal(empty.status, 200)
  assert.deepEqual(empty.body.pages, [])

  // 没有 knowledgeBaseId 时返回空（不做全库扫描）
  const noBase = await handleWikiHttp(deps, 'GET', ['wiki', 'pages'], new URLSearchParams(), async () => ({}))
  assert.deepEqual(noBase.body.pages, [])
})

test('POST wiki/build：没有模型路由返回 409；指定路由后成功建页并可查', async (t) => {
  const f = await fixture(t)
  const deps = { provider: f.provider, llm: fakeLlm(wikiReply('')) }

  // 未配置 writeback 路由 → 409
  const denied = await handleWikiHttp(deps, 'POST', ['wiki', 'build'], new URLSearchParams(), async () => ({ id: f.entry.id }))
  assert.equal(denied.status, 409)
  assert.match(String(denied.body.error), /模型路由|writeback/)

  // 显式指定 provider/model → 成功
  const built = await handleWikiHttp(
    deps,
    'POST',
    ['wiki', 'build'],
    new URLSearchParams(),
    async () => ({ id: f.entry.id, provider: 'deepseek', model: 'chat' }),
  )
  assert.equal(built.status, 200)
  assert.equal(built.body.provider, 'deepseek')
  assert.ok(built.body.pages >= 1, `应至少生成 1 页，实际 ${built.body.pages}`)

  const listed = await handleWikiHttp(deps, 'GET', ['wiki', 'pages'], new URLSearchParams({ knowledgeBaseId: f.kbId }), async () => ({}))
  assert.equal(listed.body.pages.length, built.body.pages)

  const slug = listed.body.pages[0].slug
  const page = await handleWikiHttp(deps, 'GET', ['wiki', 'pages', slug], new URLSearchParams(), async () => ({}))
  assert.equal(page.status, 200)
  assert.match(page.body.page.contentMd, /按流程执行/)

  const missing = await handleWikiHttp(deps, 'GET', ['wiki', 'pages', 'not-exist'], new URLSearchParams(), async () => ({}))
  assert.equal(missing.status, 404)
})

test('知识库 writeback 路由可作为默认构建模型', async (t) => {
  const f = await fixture(t)
  await f.provider.patchKnowledgeBase(f.kbId, { writebackProvider: 'kb-provider', writebackModel: 'kb-model' })
  const deps = { provider: f.provider, llm: fakeLlm(wikiReply('')) }
  const built = await handleWikiHttp(deps, 'POST', ['wiki', 'build'], new URLSearchParams(), async () => ({ id: f.entry.id }))
  assert.equal(built.status, 200)
  assert.equal(built.body.provider, 'kb-provider')
  assert.equal(built.body.model, 'kb-model')
})

test('POST wiki/build supports selecting explicit entryIds including top-level documents', async (t) => {
  const f = await fixture(t)
  const second = await f.provider.create({
    knowledgeBaseId: f.kbId, group: '上传文件', title: '根目录说明', body: '## 概述\n这是根目录文档。',
    type: 'procedure', tags: [], scope: { kind: 'global' }, confidence: 0.9,
  })
  const unselected = await f.provider.create({
    knowledgeBaseId: f.kbId, group: '上传文件', title: '不编译文档', body: '## 概述\n不应被编译。',
    type: 'procedure', tags: [], scope: { kind: 'global' }, confidence: 0.9,
  })
  const deps = { provider: f.provider, llm: fakeLlm(wikiReply('')) }
  const built = await handleWikiHttp(
    deps, 'POST', ['wiki', 'build'], new URLSearchParams(),
    async () => ({ knowledgeBaseId: f.kbId, entryIds: [f.entry.id, second.id], provider: 'deepseek', model: 'chat' }),
  )
  assert.equal(built.status, 200)
  assert.equal(built.body.status, 'batch')
  assert.deepEqual(built.body.runs.map(run => run.id).sort(), [f.entry.id, second.id].sort())
  assert.equal(built.body.runs.some(run => run.id === unselected.id), false, 'unselected document must not be built')
  const listed = await handleWikiHttp(deps, 'GET', ['wiki', 'pages'], new URLSearchParams({ knowledgeBaseId: f.kbId }), async () => ({}))
  assert.ok(listed.body.pages.length >= 1)
})
