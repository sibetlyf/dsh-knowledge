import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import {
  classifyLlmError,
  estimateTokens,
  isRetryable,
  parameterRetryPlan,
  resolveFeatureRoute,
  truncateByTokens,
} from '../lib/models/route.js'
import { CapabilityCache } from '../lib/models/capability.js'
import {
  mergeWikiPages,
  parseWikiDraft,
  renderWikiMarkdown,
  validateWikiDraft,
  wikiIngestKey,
  wikiSlug,
} from '../lib/wiki/compile.js'
import { WikiStore } from '../lib/wiki/store.js'
import {
  applySkillEdits,
  matchesModelScope,
  parseSkillMarkdown,
  renderSkillMarkdown,
  skillSlug,
  validateSkill,
} from '../lib/skills/schema.js'
import { buildSkillProposalPrompt, materializeProposal, parseSkillProposal } from '../lib/skills/propose.js'
import { checkSkillSize, decideGate, proposalHash } from '../lib/skills/gate.js'
import { SkillStore } from '../lib/skills/store.js'

// ───────────────────────── 模型路由 ─────────────────────────

test('路由优先级：显式 > 挂载 > 会话 > 旧字段 > 默认', () => {
  const all = {
    feature: 'wiki',
    featureRoutes: { wiki: { provider: 'p1', model: 'm1' } },
    mountRoute: { provider: 'p2', model: 'm2' },
    sessionRoute: { provider: 'p3', model: 'm3' },
    fallbackRoute: { provider: 'p4', model: 'm4' },
    defaultRoute: { provider: 'p5', model: 'm5' },
  }
  assert.equal(resolveFeatureRoute(all).source, 'feature')
  assert.deepEqual(resolveFeatureRoute(all).route, { provider: 'p1', model: 'm1' })
  assert.equal(resolveFeatureRoute({ ...all, featureRoutes: {} }).source, 'mount')
  assert.equal(resolveFeatureRoute({ ...all, featureRoutes: {}, mountRoute: undefined }).source, 'session')
  assert.equal(
    resolveFeatureRoute({ ...all, featureRoutes: {}, mountRoute: undefined, sessionRoute: undefined }).source,
    'fallback',
  )
  assert.equal(
    resolveFeatureRoute({ ...all, featureRoutes: {}, mountRoute: undefined, sessionRoute: undefined, fallbackRoute: undefined }).source,
    'default',
  )
})

test('未配置任何模型时给出可展示的关闭原因', () => {
  const r = resolveFeatureRoute({ feature: 'embed' })
  assert.equal(r.route, undefined)
  assert.match(r.reason, /关闭/)
})

test('评判模型不继承抽取模型，未配置即关闭自动门控', () => {
  const r = resolveFeatureRoute({
    feature: 'skill-judge',
    featureRoutes: {},
    fallbackRoute: { provider: 'p', model: 'm' },
    defaultRoute: { provider: 'p', model: 'm' },
  })
  assert.equal(r.route, undefined)
  assert.match(r.reason, /人工审核/)
})

test('空白 provider/model 视为未配置', () => {
  const r = resolveFeatureRoute({ feature: 'wiki', featureRoutes: { wiki: { provider: '  ', model: 'x' } } })
  assert.equal(r.route, undefined)
})

test('参数降级序列按支持度排序：先去 reasoning，最后才砍 maxTokens', () => {
  const plan = parameterRetryPlan({
    provider: 'p',
    model: 'm',
    temperature: 0.2,
    maxTokens: 800,
    reasoningEffort: 'low',
    tools: [{ name: 't' }],
  })
  assert.ok(plan.length >= 4)
  assert.equal(plan[0].reasoningEffort, 'low')
  assert.equal(plan[1].reasoningEffort, undefined)
  assert.equal(plan[1].temperature, 0.2)

  const withoutTools = plan.find((draft) => draft.tools === undefined)
  assert.ok(withoutTools, '应有一档去掉 tools')
  assert.equal(withoutTools.maxTokens, 800, '去 tools 时仍应保留 maxTokens')

  const last = plan[plan.length - 1]
  assert.equal(last.maxTokens, undefined, '最后一档才砍 maxTokens')
  assert.equal(last.tools, undefined)
  // 每一档都不能丢 provider/model
  for (const draft of plan) {
    assert.equal(draft.provider, 'p')
    assert.equal(draft.model, 'm')
  }
})

test('错误分类把欠费/限流/参数区分开', () => {
  assert.equal(classifyLlmError(new Error('429 Too Many Requests')), 'rate_limit')
  assert.equal(classifyLlmError(new Error('403 AccountOverdueError')), 'account')
  assert.equal(classifyLlmError(new Error('unsupported parameter: reasoningEffort')), 'unsupported_param')
  assert.equal(classifyLlmError(new Error('request timed out')), 'timeout')
  assert.equal(classifyLlmError(new Error('maximum context length exceeded')), 'context_overflow')
  assert.equal(classifyLlmError(new Error('boom')), 'unknown')
  assert.equal(isRetryable('rate_limit'), true)
  assert.equal(isRetryable('account'), false)
})

test('token 估算与截断', () => {
  assert.ok(estimateTokens('中文中文') > 0)
  assert.equal(estimateTokens(''), 0)
  const long = 'a'.repeat(4000)
  const out = truncateByTokens(long, 100)
  assert.equal(out.truncated, true)
  assert.ok(out.text.length < long.length)
  assert.equal(truncateByTokens('短', 100).truncated, false)
})

// ───────────────────────── 能力缓存 ─────────────────────────

test('能力位图：未知 → 记录 → 过期回未知', () => {
  const db = new DatabaseSync(':memory:')
  let now = 1_000_000
  const cache = new CapabilityCache(db, () => now)
  const route = { provider: 'p', model: 'm' }
  assert.equal(cache.get(route, 'reasoning'), 'unknown')
  cache.set(route, 'reasoning', 'unsupported', 'first call failed')
  assert.equal(cache.get(route, 'reasoning'), 'unsupported')
  now += 8 * 24 * 60 * 60 * 1000
  assert.equal(cache.get(route, 'reasoning'), 'unknown')
  cache.recordCall(route, ['text'], true)
  assert.equal(cache.get(route, 'text'), 'supported')
  cache.recordCall(route, ['image'], false, 'unsupported_param')
  assert.equal(cache.get(route, 'image'), 'unsupported')
  assert.equal(cache.list(route).length, 3)
})

// ───────────────────────── Wiki 编译/校验 ─────────────────────────

const goodDraft = `---
title: 发布流程
summary: 上线前的检查清单
links: [回滚流程]
---
## 准备
先确认版本号。[c:chunk-1]
## 发布
执行灰度。[c:chunk-2]
`

test('Wiki 草稿解析出 frontmatter、小节与引用', () => {
  const { draft, issues } = parseWikiDraft(goodDraft)
  assert.ok(draft)
  assert.equal(draft.title, '发布流程')
  assert.equal(draft.slug, wikiSlug('发布流程'))
  assert.deepEqual(draft.links, ['回滚流程'])
  assert.equal(draft.sections.length, 2)
  assert.deepEqual(draft.sections[0].citations, ['chunk-1'])
  assert.equal(issues.length, 0)
})

test('Wiki 缺 frontmatter/空内容会被记为结构问题', () => {
  assert.ok(parseWikiDraft('## 只有正文\n[c:c1]').issues.some((i) => i.code === 'structure_invalid'))
  assert.equal(parseWikiDraft('').issues[0].code, 'empty_page')
  assert.ok(parseWikiDraft('---\ntitle: x\n---\n\n没有小节').issues.some((i) => i.code === 'empty_page'))
})

test('五道门：全部通过才是 done', () => {
  const { draft } = parseWikiDraft(goodDraft)
  const result = validateWikiDraft(draft, {
    knownChunkIds: new Set(['chunk-1', 'chunk-2']),
    documentSections: ['准备', '发布'],
    existingSlugs: new Set(),
  })
  assert.equal(result.status, 'done')
  assert.deepEqual(result.uncoveredSections, [])
})

test('缺引用 → needs_review；引用不存在的 chunk → needs_review', () => {
  const noCite = parseWikiDraft('---\ntitle: t\n---\n## 准备\n没有引用。').draft
  const r1 = validateWikiDraft(noCite, { knownChunkIds: new Set(), documentSections: ['准备'], existingSlugs: new Set() })
  assert.equal(r1.status, 'needs_review')
  assert.ok(r1.issues.some((i) => i.code === 'missing_citation'))

  const { draft } = parseWikiDraft(goodDraft)
  const r2 = validateWikiDraft(draft, { knownChunkIds: new Set(['chunk-1']), documentSections: ['准备', '发布'], existingSlugs: new Set() })
  assert.equal(r2.status, 'needs_review')
  assert.ok(r2.issues.some((i) => i.code === 'unknown_citation'))
})

test('章节未覆盖 → partial，并列出缺失章节', () => {
  const { draft } = parseWikiDraft(goodDraft)
  const r = validateWikiDraft(draft, {
    knownChunkIds: new Set(['chunk-1', 'chunk-2']),
    documentSections: ['准备', '发布', '常见故障'],
    existingSlugs: new Set(),
  })
  assert.equal(r.status, 'partial')
  assert.deepEqual(r.uncoveredSections, ['常见故障'])
})

test('同 slug 已存在且不允许更新 → duplicate_page', () => {
  const { draft } = parseWikiDraft(goodDraft)
  const r = validateWikiDraft(draft, {
    knownChunkIds: new Set(['chunk-1', 'chunk-2']),
    documentSections: ['准备', '发布'],
    existingSlugs: new Set([draft.slug]),
  })
  assert.equal(r.status, 'partial')
  assert.ok(r.issues.some((i) => i.code === 'duplicate_page'))
})

test('合并页面：小节去重、引用取并集、正文取更长', () => {
  const a = parseWikiDraft('---\ntitle: t\n---\n## 准备\n短。[c:1]').draft
  const b = parseWikiDraft('---\ntitle: t\nsummary: s\n---\n## 准备\n更长的一段正文。[c:2]\n## 发布\n新小节。[c:3]').draft
  const merged = mergeWikiPages(a, b)
  assert.equal(merged.sections.length, 2)
  const prep = merged.sections.find((s) => s.heading === '准备')
  assert.deepEqual(prep.citations.sort(), ['1', '2'])
  assert.match(prep.body, /更长/)
  assert.equal(merged.summary, 's')
})

test('渲染结果能再次解析（round-trip 稳定）', () => {
  const { draft } = parseWikiDraft(goodDraft)
  const again = parseWikiDraft(renderWikiMarkdown(draft)).draft
  assert.equal(again.sections.length, draft.sections.length)
  assert.equal(again.title, draft.title)
})

test('slug 归一化与幂等键', () => {
  assert.equal(wikiSlug(' Release  流程 '), 'release-流程')
  assert.equal(wikiSlug('!!!'), 'untitled')
  assert.equal(wikiIngestKey({ documentHash: 'h', pipelineVersion: 1, promptHash: 'p' }), 'h:1:p')
})

// ───────────────────────── Wiki 存储 ─────────────────────────

test('Wiki 存储：入库幂等、页面版本、回滚', () => {
  const db = new DatabaseSync(':memory:')
  const store = new WikiStore(db)
  assert.equal(store.findRun('kb', 'doc'), undefined)
  store.beginRun({ id: 'run-1', kbId: 'kb', documentId: 'doc' })
  store.finishRun({ id: 'run-1', status: 'done', pages: 2, tokensEst: 900 })
  assert.equal(store.findRun('kb', 'doc').status, 'done')

  const { draft } = parseWikiDraft(goodDraft)
  const first = store.upsertPage({
    draft,
    kbId: 'kb',
    status: 'done',
    issues: [],
    pipelineVersion: 1,
    promptHash: 'p1',
  })
  assert.equal(first.version, 1)
  assert.equal(store.listPages('kb').length, 1)
  assert.deepEqual(store.listSlugs('kb'), [draft.slug])

  const updated = store.upsertPage({
    draft: mergeWikiPages(draft, parseWikiDraft('---\ntitle: 发布流程\n---\n## 准备\n补充。[c:chunk-1]').draft),
    kbId: 'kb',
    status: 'partial',
    issues: [{ code: 'uncovered_section', detail: '缺章节' }],
    pipelineVersion: 1,
    promptHash: 'p1',
  })
  assert.equal(updated.version, 2)
  assert.equal(store.getPage(draft.slug).status, 'partial')

  assert.equal(store.rollback(draft.slug, 1), true)
  assert.equal(store.revisions(draft.slug).length, 3)
  assert.equal(store.rollback('不存在', 1), false)
  assert.equal(store.listRuns('kb').length, 1)
})

// ───────────────────────── 技能：schema ─────────────────────────

const skillMd = `---
name: release-checklist
description: 上线前按清单检查，避免漏项
when_to_apply: [发布, 上线, 灰度]
when_not_to_apply: [纯文档修改]
model_scope: [deepseek/*, *]
version: 1
---

## 步骤
1. 对齐版本号
2. 灰度 5%
3. 观察 10 分钟
`

test('技能解析与校验：合法技能无 issue', () => {
  const { doc, issues } = parseSkillMarkdown(skillMd)
  assert.ok(doc)
  assert.deepEqual(issues, [])
  assert.equal(doc.frontmatter.name, 'release-checklist')
  assert.deepEqual(doc.frontmatter.whenToApply, ['发布', '上线', '灰度'])
  assert.equal(doc.frontmatter.version, 1)
})

test('技能校验：非 kebab、空描述、空正文都拦', () => {
  const { issues } = parseSkillMarkdown('---\nname: Release Checklist\ndescription:\n---\n')
  const codes = issues.map((i) => i.code)
  assert.ok(codes.includes('bad_name'))
  assert.ok(codes.includes('empty_description'))
  assert.ok(codes.includes('empty_body'))
  assert.ok(parseSkillMarkdown('没有 frontmatter').issues.some((i) => i.code === 'missing_frontmatter'))
})

test('技能渲染 round-trip 稳定', () => {
  const doc = parseSkillMarkdown(skillMd).doc
  const again = parseSkillMarkdown(renderSkillMarkdown(doc)).doc
  assert.equal(again.frontmatter.name, doc.frontmatter.name)
  assert.deepEqual(again.frontmatter.modelScope, doc.frontmatter.modelScope)
  assert.deepEqual(validateSkill(again), [])
  assert.equal(skillSlug('Release  Checklist!!'), 'release-checklist')
})

test('model_scope 过滤（负迁移防线）', () => {
  assert.equal(matchesModelScope(['*'], { provider: 'p', model: 'm' }), true)
  assert.equal(matchesModelScope(['deepseek/*'], { provider: 'deepseek', model: 'x' }), true)
  assert.equal(matchesModelScope(['deepseek/*'], { provider: 'other', model: 'x' }), false)
  assert.equal(matchesModelScope(['*&#47;x'], { provider: 'other', model: 'x' }), false)
  assert.equal(matchesModelScope(['p/m'], { provider: 'p', model: 'm' }), true)
  assert.equal(matchesModelScope(['p/m'], { provider: 'p', model: 'n' }), false)
})

test('打补丁：锚点必须唯一且存在', () => {
  const text = 'A 步骤一 B 步骤二'
  assert.equal(applySkillEdits(text, [{ target: '步骤一', content: '步骤1' }]).ok, true)
  const dup = applySkillEdits('A A', [{ target: 'A', content: 'B' }])
  assert.equal(dup.ok, false)
  assert.equal(applySkillEdits(text, [{ target: '不存在', content: 'x' }]).ok, false)
  assert.equal(applySkillEdits(text, []).text, text)
})

// ───────────────────────── 技能：提案与门控 ─────────────────────────

test('提示词包含必须的约束（JSON / 锚点 / model_scope）', () => {
  const { system, user } = buildSkillProposalPrompt({
    wikiPages: [{ slug: 'release', title: '发布流程', summary: '', contentMd: '# 发布流程', status: 'done' }],
    existingSkillMd: skillMd,
    rejectedSummary: ['旧方案 A'],
  })
  assert.match(system, /JSON/)
  assert.match(system, /target/)
  assert.match(system, /model_scope/)
  assert.match(user, /发布流程/)
  assert.match(user, /旧方案 A/)
})

test('提案解析：create 合法即通过', () => {
  const raw = JSON.stringify({ action: 'create', name: 'release-checklist', skill_md: skillMd, motivating_patterns: ['p'], linked_doc_ids: ['d1'], reason: 'r' })
  const { proposal, issues } = parseSkillProposal(raw)
  assert.equal(proposal.action, 'create')
  assert.deepEqual(issues, [])
  assert.equal(proposal.name, 'release-checklist')
  assert.equal(materializeProposal(proposal).ok, true)
})

test('提案解析：坏 JSON / 非法草稿 / update 缺基线都收敛为 no_action', () => {
  assert.equal(parseSkillProposal('这不是 json').proposal.action, 'no_action')
  const bad = JSON.stringify({ action: 'create', skill_md: '---\nname: Bad Name\n---\n' })
  assert.equal(parseSkillProposal(bad).proposal.action, 'no_action')
  const upd = JSON.stringify({ action: 'update', name: 'x', edits: [{ target: 'a', content: 'b' }] })
  assert.equal(parseSkillProposal(upd).proposal.action, 'no_action')
})

test('提案解析：update 用唯一锚点改成合法技能', () => {
  const raw = JSON.stringify({
    action: 'update',
    name: 'release-checklist',
    edits: [{ target: '## 步骤', content: '## 步骤（新版）' }],
    reason: '补步骤',
  })
  const { proposal } = parseSkillProposal(raw, skillMd)
  assert.equal(proposal.action, 'update')
  const materialized = materializeProposal(proposal, skillMd)
  assert.equal(materialized.ok, true)
  assert.match(materialized.contentMd, /步骤（新版）/)
})

test('门控：小样本提升 → 人工复核；显著提升 → 接受；回归 → 拒绝', () => {
  assert.equal(decideGate({ rBest: 0.6, rVal: 0.8, caseCount: 4, protectedRegressions: 0 }).decision, 'pending_review')
  assert.equal(decideGate({ rBest: 0.6, rVal: 0.8, caseCount: 12, protectedRegressions: 0 }).decision, 'accept')
  assert.equal(decideGate({ rBest: 0.6, rVal: 0.62, caseCount: 12, protectedRegressions: 0 }).decision, 'pending_review')
  assert.equal(decideGate({ rBest: 0.6, rVal: 0.9, caseCount: 12, protectedRegressions: 2 }).decision, 'reject')
  assert.equal(decideGate({ rBest: 0.6, rVal: 0.6, caseCount: 12, protectedRegressions: 0 }).decision, 'reject')
  assert.equal(decideGate({ rBest: 0.6, rVal: 0.9, caseCount: 12, protectedRegressions: 0 }).delta, 0.3)
})

test('提案指纹稳定且随内容变化；技能大小上限', () => {
  const a = proposalHash({ skillName: 's', baseVersion: 1, action: 'update', content: 'x' })
  const b = proposalHash({ skillName: 's', baseVersion: 1, action: 'update', content: 'x' })
  const c = proposalHash({ skillName: 's', baseVersion: 1, action: 'update', content: 'y' })
  assert.equal(a, b)
  assert.notEqual(a, c)
  assert.equal(checkSkillSize('短').ok, true)
  assert.equal(checkSkillSize('x'.repeat(30 * 1024)).ok, false)
})

// ───────────────────────── 技能：存储 ─────────────────────────

test('技能存储：候选/激活/按模型过滤/提案去重/回滚', () => {
  const db = new DatabaseSync(':memory:')
  const store = new SkillStore(db)
  const doc = parseSkillMarkdown(skillMd).doc

  const saved = store.save({ doc, status: 'candidate', source: 'wiki:release', changeKind: 'create' })
  assert.equal(saved.name, 'release-checklist')
  assert.equal(saved.version, 1)
  assert.equal(store.list('candidate').length, 1)
  assert.equal(store.list('active').length, 0)

  store.save({ doc, status: 'active', source: 'wiki:release', changeKind: 'update' })
  assert.equal(store.get('release-checklist').version, 2)
  assert.equal(store.listForModel({ provider: 'deepseek', model: 'x' }).length, 1)
  assert.equal(store.listForModel({ provider: 'other', model: 'y' }).length, 1)

  const restricted = parseSkillMarkdown(skillMd).doc
  restricted.frontmatter.modelScope = ['deepseek/*']
  store.save({ doc: restricted, status: 'active', source: 'manual', changeKind: 'update' })
  assert.equal(store.listForModel({ provider: 'other', model: 'y' }).length, 0)
  assert.equal(store.listForModel({ provider: 'deepseek', model: 'y' }).length, 1)

  const hash = proposalHash({ skillName: 'release-checklist', baseVersion: 2, action: 'update', content: 'x' })
  assert.equal(store.hasProposal(hash), false)
  store.recordProposal({ hash, name: 'release-checklist', action: 'update', baseVersion: 2, decision: 'reject', delta: -0.1, reason: '没有提升', contentMd: 'x' })
  assert.equal(store.hasProposal(hash), true)
  assert.equal(store.proposals('release-checklist').length, 1)

  store.recordUse('release-checklist')
  assert.equal(store.get('release-checklist').usageCount, 1)

  assert.equal(store.rollback('release-checklist', 1), true)
  assert.ok(store.revisions('release-checklist').length >= 4)
  assert.equal(store.deprecate('release-checklist'), true)
  assert.equal(store.get('release-checklist').status, 'deprecated')
  assert.equal(store.rollback('nope', 1), false)
})
