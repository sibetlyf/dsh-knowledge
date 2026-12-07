import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import { runWikiIngest } from '../lib/wiki/ingest.js'
import { WikiStore } from '../lib/wiki/store.js'
import { runSkillEvolution } from '../lib/skills/evolve.js'
import { SkillStore } from '../lib/skills/store.js'

const SKILL_MD = `---
name: release-checklist
description: 上线前按清单检查，避免漏项
when_to_apply: [发布, 上线]
when_not_to_apply: [纯文档修改]
model_scope: ["*"]
version: 1
---

## 步骤
1. 对齐版本号
2. 灰度 5%
`

function wikiReply(title, heading, chunkId) {
  return `---
title: ${title}
summary: 关于${title}的结论
links: []
---
## ${heading}
按清单执行，先对齐版本号再灰度。[c:${chunkId}]
`
}

function newWikiStore() {
  return new WikiStore(new DatabaseSync(':memory:'))
}

function sectionsFixture() {
  return [
    { heading: '准备', chunks: [{ id: 'chunk-1', text: '准备阶段：对齐版本号' }] },
    { heading: '发布', chunks: [{ id: 'chunk-2', text: '发布阶段：灰度 5%' }] },
  ]
}

function ingestInput(overrides = {}) {
  return {
    kbId: 'kb',
    documentId: 'doc-1',
    documentHash: 'hash-1',
    documentTitle: '发布流程',
    sections: sectionsFixture(),
    ...overrides,
  }
}

test('入库即 Wiki：未启用 → skipped，且不动文档', async () => {
  const store = newWikiStore()
  const result = await runWikiIngest(
    { store, callModel: async () => { throw new Error('不该被调用') } },
    ingestInput({ enabled: false }),
  )
  assert.equal(result.status, 'skipped')
  assert.equal(store.listPages('kb').length, 0)
})

test('入库即 Wiki：没有章节 → skipped', async () => {
  const store = newWikiStore()
  const result = await runWikiIngest({ store, callModel: async () => '' }, ingestInput({ sections: [] }))
  assert.equal(result.status, 'skipped')
  assert.match(result.reason, /章节/)
})

test('入库即 Wiki：两段都合法 → done，页面带引用', async () => {
  const store = newWikiStore()
  const replies = [wikiReply('准备', '准备', 'chunk-1'), wikiReply('发布', '发布', 'chunk-2')]
  let index = 0
  const result = await runWikiIngest(
    { store, callModel: async () => replies[index++] ?? '', runId: () => 'run-ok' },
    ingestInput(),
  )
  assert.equal(result.status, 'done')
  assert.equal(result.pages, 2)
  const pages = store.listPages('kb')
  assert.equal(pages.length, 2)
  for (const page of pages) {
    assert.equal(page.status, 'done')
    const citations = JSON.parse(page.citationsJson)
    assert.ok(citations.length >= 1)
  }
  assert.equal(store.findRun('kb', 'doc-1').status, 'done')
})

test('入库即 Wiki：重复入库幂等跳过', async () => {
  const store = newWikiStore()
  let calls = 0
  const run = () =>
    runWikiIngest(
      { store, callModel: async (req) => { calls += 1; return wikiReply('x', req.user.includes('准备') ? '准备' : '发布', req.user.includes('准备') ? 'chunk-1' : 'chunk-2') } },
      ingestInput(),
    )
  const first = await run()
  assert.equal(first.status, 'done')
  const callsAfterFirst = calls
  const second = await run()
  assert.equal(second.status, 'done')
  assert.match(second.reason, /幂等/)
  assert.equal(calls, callsAfterFirst, '第二次不应再调模型')
})

test('入库即 Wiki：缺引用 → partial（页面 needs_review），不冒充 done', async () => {
  const store = newWikiStore()
  const bad = `---
title: 准备
summary: 无引用
---
## 准备
这段话没有引用来源。
`
  let n = 0
  const result = await runWikiIngest(
    { store, callModel: async () => (n++ === 0 ? bad : wikiReply('发布', '发布', 'chunk-2')) },
    ingestInput(),
  )
  assert.equal(result.status, 'partial')
  const statuses = store.listPages('kb').map((p) => p.status)
  assert.ok(statuses.includes('needs_review'))
})

test('入库即 Wiki：单段模型失败 → partial；全失败 → failed', async () => {
  const store = newWikiStore()
  let n = 0
  const partial = await runWikiIngest(
    {
      store,
      callModel: async () => {
        n += 1
        if (n === 1) return wikiReply('准备', '准备', 'chunk-1')
        throw new Error('429 Too Many Requests')
      },
    },
    ingestInput({ documentId: 'doc-2' }),
  )
  assert.equal(partial.status, 'partial')
  assert.match(partial.reason, /失败/)

  const store2 = newWikiStore()
  const failed = await runWikiIngest(
    { store: store2, callModel: async () => { throw new Error('403 AccountOverdueError') } },
    ingestInput({ kbId: 'kb2', documentId: 'doc-3' }),
  )
  assert.equal(failed.status, 'failed')
  assert.equal(store2.listPages('kb2').length, 0)
})

test('入库即 Wiki：预算不足 → partial 并说明跳过哪章', async () => {
  const store = newWikiStore()
  const result = await runWikiIngest(
    {
      store,
      callModel: async (req) => wikiReply('x', req.user.includes('准备') ? '准备' : '发布', 'chunk-1'),
      budgetTokens: 10,
    },
    ingestInput({ documentId: 'doc-4' }),
  )
  assert.equal(result.status, 'failed')
  assert.ok(result.issues.some((i) => i.code === 'uncovered_section'))
})

// ───────────────────────── 技能自进化 ─────────────────────────

function evolutionDeps(overrides = {}) {
  const db = new DatabaseSync(':memory:')
  const skills = new SkillStore(db)
  const deps = {
    skills,
    callModel: async () =>
      JSON.stringify({ action: 'create', name: 'release-checklist', skill_md: SKILL_MD, motivating_patterns: ['发布流程'], linked_doc_ids: ['doc-1'], reason: '已稳定出现三次' }),
    evaluate: async () => ({ rBest: 0.5, rVal: 0.75, caseCount: 12, protectedRegressions: 0 }),
    ...overrides,
  }
  return { deps, skills }
}

const pages = [{ slug: 'release', title: '发布流程', summary: 's', contentMd: '# 发布流程\n步骤', status: 'done' }]

test('技能进化：显著提升 → accept 并激活（candidate → active）', async () => {
  const { deps, skills } = evolutionDeps()
  const result = await runSkillEvolution(deps, { wikiPages: pages })
  assert.equal(result.decision, 'accept')
  assert.equal(result.activate, true)
  assert.equal(result.name, 'release-checklist')
  assert.equal(skills.get('release-checklist').status, 'active')
  assert.equal(skills.proposals('release-checklist').length, 1)
  assert.equal(skills.get('release-checklist').usageCount, 0)
})

test('技能进化：同一提案第二次被指纹去重', async () => {
  const { deps } = evolutionDeps()
  const first = await runSkillEvolution(deps, { wikiPages: pages })
  assert.equal(first.decision, 'accept')
  const second = await runSkillEvolution(deps, { wikiPages: pages })
  assert.equal(second.decision, 'reject')
  assert.match(second.reason, /去重/)
})

test('技能进化：样本不足 → pending_review，落 candidate 不激活', async () => {
  const { deps, skills } = evolutionDeps({
    evaluate: async () => ({ rBest: 0.5, rVal: 0.9, caseCount: 3, protectedRegressions: 0 }),
  })
  const result = await runSkillEvolution(deps, { wikiPages: pages })
  assert.equal(result.decision, 'pending_review')
  assert.equal(result.activate, false)
  assert.equal(skills.get('release-checklist').status, 'candidate')
})

test('技能进化：保护集回归 → reject，不落技能', async () => {
  const { deps, skills } = evolutionDeps({
    evaluate: async () => ({ rBest: 0.5, rVal: 0.99, caseCount: 20, protectedRegressions: 1 }),
  })
  const result = await runSkillEvolution(deps, { wikiPages: pages })
  assert.equal(result.decision, 'reject')
  assert.equal(skills.get('release-checklist'), undefined)
  assert.equal(skills.proposals('release-checklist').length, 1)
})

test('技能进化：模型说 no_action / 坏 JSON / 无 Wiki 页 都不写库', async () => {
  const noAction = evolutionDeps({ callModel: async () => JSON.stringify({ action: 'no_action', reason: '证据不足' }) })
  assert.equal((await runSkillEvolution(noAction.deps, { wikiPages: pages })).decision, 'no_action')
  assert.equal(noAction.skills.list().length, 0)

  const broken = evolutionDeps({ callModel: async () => '不是 JSON' })
  assert.equal((await runSkillEvolution(broken.deps, { wikiPages: pages })).decision, 'no_action')

  const empty = evolutionDeps()
  assert.equal((await runSkillEvolution(empty.deps, { wikiPages: [] })).decision, 'no_action')
  assert.equal(empty.skills.list().length, 0)
})

test('技能进化：模型调用失败不抛错，收敛为 no_action', async () => {
  const { deps } = evolutionDeps({ callModel: async () => { throw new Error('403 AccountOverdueError') } })
  const result = await runSkillEvolution(deps, { wikiPages: pages })
  assert.equal(result.decision, 'no_action')
  assert.match(result.reason, /失败/)
})

// ───────────────────────── 类型垫片边界 ─────────────────────────

test('GenerateOptionsLike 必须透传 DSH 的关键字段（tools/stop/toolHistory/模态）', () => {
  const dts = readFileSync(new URL('../lib/runtime.d.ts', import.meta.url), 'utf8')
  for (const field of ['tools?:', 'toolHistory?:', 'stop?:']) {
    assert.ok(dts.includes(field), `垫片缺少 ${field}`)
  }
  assert.ok(dts.includes('inputModalities'), '模型信息缺少 inputModalities（多模态可选能力依赖它）')
})
