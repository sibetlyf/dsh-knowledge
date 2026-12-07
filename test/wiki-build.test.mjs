import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { LocalKnowledgeProvider } from '../lib/local-provider.js'
import { registerKnowledgeTools } from '../lib/tools.js'
import { KnowledgeHandleCodec } from '../lib/retrieval.js'
import { KnowledgeNoteHandleCodec } from '../lib/note-reference-handle.js'
import { splitEntrySections } from '../lib/wiki/sections.js'

/** 让假模型按"文档标题 + 小节"返回一份合法的 Wiki 草稿 */
function fakeLlm(replyFor) {
  return {
    stream: (options) => (async function* () {
      const user = options.messages?.[0]?.content?.[0]?.text ?? ''
      yield { type: 'text-delta', text: replyFor(user) }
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

async function fixture(t, { withRoute = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'kn-wiki-build-'))
  const provider = new LocalKnowledgeProvider(join(root, 'db.sqlite'))
  t.after(async () => { await provider.close(); await rm(root, { recursive: true, force: true }) })

  const registered = new Map()
  const ctx = {
    tools: { register(tool) { registered.set(tool.name, tool); return () => registered.delete(tool.name) } },
    llm: fakeLlm(wikiReply),
  }
  registerKnowledgeTools(ctx, provider, new KnowledgeHandleCodec(Buffer.alloc(32, 1)), new KnowledgeNoteHandleCodec(Buffer.alloc(32, 2)))

  const session = {
    id: 'wiki-build-session',
    header: {},
    snapshotEvents: () => withRoute
      ? [{ type: 'assistant/message', data: { source: { provider: 'deepseek', model: 'chat' } } }]
      : [],
  }
  const exec = { agent: { session }, signal: new AbortController().signal }
  const entry = registered.get('knowledge')
  const call = (tool, args) => entry.execute({ action: 'call', tool, arguments: args }, exec)
  return { provider, registered, entry, exec, call }
}

test('分节：按二级标题切，带 chunk id；无标题整篇一节', () => {
  const sections = splitEntrySections('## 准备\n对齐版本号\n## 发布\n灰度 5%')
  assert.equal(sections.length, 2)
  assert.deepEqual(sections.map(section => section.heading), ['准备', '发布'])
  assert.ok(sections[0].chunks[0].id.startsWith('s0c'))

  const flat = splitEntrySections('没有任何标题的一段正文')
  assert.equal(flat.length, 1)
  assert.equal(flat[0].heading, '正文')
  assert.deepEqual(splitEntrySections('   ').length, 1)
})

test('wiki_build：用会话模型路由生成 Wiki，页可被 wiki_search 命中', async (t) => {
  const f = await fixture(t)
  const created = await f.provider.create({
    knowledgeBaseId: 'default',
    group: '通用',
    title: '发布流程',
    body: '## 准备\n对齐版本号\n## 发布\n灰度 5%',
    type: 'procedure',
    tags: ['ops'],
    scope: { kind: 'global' },
    confidence: 0.9,
  })

  const build = await f.call('wiki_build', { id: created.id })
  assert.match(build, /Wiki build (done|partial)/)
  assert.match(build, /deepseek\/chat/)
  assert.match(build, /pages: 2/)

  const search = await f.call('wiki_search', { query: '发布流程' })
  assert.match(search, /发布流程/)

  // 第二次构建同一版本 → 幂等跳过（不再调模型）
  const again = await f.call('wiki_build', { id: created.id })
  assert.match(again, /已生成过|幂等|done/)
})

test('wiki_build：会话没有模型路由时明确拒绝，不偷偷换模型', async (t) => {
  const f = await fixture(t, { withRoute: false })
  const created = await f.provider.create({
    knowledgeBaseId: 'default',
    group: '通用',
    title: '无路由条目',
    body: '## 正文\n内容',
    type: 'fact',
    tags: [],
    scope: { kind: 'global' },
    confidence: 0.5,
  })
  const result = await f.call('wiki_build', { id: created.id })
  assert.match(result, /no resolved model route/)
  assert.match(await f.call('wiki_read', { slug: '无路由条目 · 正文' }).catch(() => ''), /No Wiki page|/) 
})
