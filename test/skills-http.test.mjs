import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { LocalKnowledgeProvider } from '../lib/local-provider.js'
import { handleSkillsHttp } from '../lib/skills/http.js'
import { SkillStore } from '../lib/skills/store.js'
import { parseSkillMarkdown } from '../lib/skills/schema.js'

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

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'kn-skills-http-'))
  const provider = new LocalKnowledgeProvider(join(root, 'db.sqlite'))
  t.after(async () => { await provider.close(); await rm(root, { recursive: true, force: true }) })
  return { root, provider, deps: { provider } }
}

test('空技能库：列表与提案都是空数组', async (t) => {
  const f = await fixture(t)
  const list = await handleSkillsHttp(f.deps, 'GET', ['skills'], new URLSearchParams(), async () => ({}))
  assert.equal(list.status, 200)
  assert.deepEqual(list.body.skills, [])
  const proposals = await handleSkillsHttp(f.deps, 'GET', ['skills', 'proposals'], new URLSearchParams(), async () => ({}))
  assert.deepEqual(proposals.body.proposals, [])
})

test('apply：接受提案 → active + 投影到 <knowledgeDir>/skills/<name>/SKILL.md', async (t) => {
  const f = await fixture(t)
  const applied = await handleSkillsHttp(
    f.deps,
    'POST',
    ['skills', 'release-checklist', 'apply'],
    new URLSearchParams(),
    async () => ({ action: 'create', contentMd: SKILL_MD }),
  )
  assert.equal(applied.status, 200)
  assert.equal(applied.body.name, 'release-checklist')
  assert.equal(applied.body.version, 1)
  assert.match(String(applied.body.path), /skills[\\/]release-checklist[\\/]SKILL\.md$/)

  const written = await readFile(String(applied.body.path), 'utf8')
  assert.match(written, /name: release-checklist/)
  assert.match(written, /灰度 5%/)

  const list = await handleSkillsHttp(f.deps, 'GET', ['skills'], new URLSearchParams({ status: 'active' }), async () => ({}))
  assert.equal(list.body.skills.length, 1)
  assert.equal(list.body.skills[0].status, 'active')
})

test('apply：内容不合法拒绝且不落库', async (t) => {
  const f = await fixture(t)
  const bad = await handleSkillsHttp(
    f.deps,
    'POST',
    ['skills', 'bad', 'apply'],
    new URLSearchParams(),
    async () => ({ action: 'create', contentMd: '---\nname: Bad Name\n---\n' }),
  )
  assert.equal(bad.status, 400)
  const list = await handleSkillsHttp(f.deps, 'GET', ['skills'], new URLSearchParams(), async () => ({}))
  assert.deepEqual(list.body.skills, [])
})

test('promote / deprecate / rollback 走同一份存储', async (t) => {
  const f = await fixture(t)
  // 先塞一条 candidate（模拟 skill_propose 的产物）
  // 用 provider 的 db 建一个 store，塞一条 candidate（模拟 skill_propose 产物）
  const doc = parseSkillMarkdown(SKILL_MD).doc
  await f.provider.applySkillProposal({ name: 'release-checklist', action: 'create', contentMd: SKILL_MD })
  // apply 后是 active；为了让回滚断言可预测，这里直接继续用接口操作

  const promoted = await handleSkillsHttp(f.deps, 'POST', ['skills', 'release-checklist', 'promote'], new URLSearchParams(), async () => ({}))
  assert.equal(promoted.status, 200)
  assert.equal(promoted.body.version, 2)

  // 再做一次变更，然后回滚到 v2
  const updated = SKILL_MD.replace('灰度 5%', '灰度 10%')
  await handleSkillsHttp(f.deps, 'POST', ['skills', 'release-checklist', 'apply'], new URLSearchParams(), async () => ({ action: 'update', contentMd: updated }))
  const rolled = await handleSkillsHttp(f.deps, 'POST', ['skills', 'release-checklist', 'rollback'], new URLSearchParams(), async () => ({ version: 2 }))
  assert.equal(rolled.status, 200)

  const deprecated = await handleSkillsHttp(f.deps, 'POST', ['skills', 'release-checklist', 'deprecate'], new URLSearchParams(), async () => ({}))
  assert.equal(deprecated.status, 200)
  const active = await handleSkillsHttp(f.deps, 'GET', ['skills'], new URLSearchParams({ status: 'active' }), async () => ({}))
  assert.equal(active.body.skills.length, 0)
  const gone = await handleSkillsHttp(f.deps, 'POST', ['skills', 'nope', 'deprecate'], new URLSearchParams(), async () => ({}))
  assert.equal(gone.status, 404)
})
