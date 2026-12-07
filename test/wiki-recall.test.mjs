import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { formatWikiHits, searchWikiPages, wikiTokens, scoreWikiPage } from '../lib/wiki/search.js'
import { applyDocEdits, summarizeDiff } from '../lib/documents/anchored-edit.js'

const pages = [
  {
    slug: 'release',
    kbId: 'kb',
    title: '发布流程',
    summary: '上线前的检查清单',
    contentMd: '## 准备\n对齐版本号\n## 发布\n灰度 5% 观察 10 分钟',
    status: 'done',
  },
  {
    slug: 'rollback',
    kbId: 'kb',
    title: '回滚流程',
    summary: '出问题怎么退',
    contentMd: '## 回滚\n切回上一个版本并通知',
    status: 'partial',
  },
  {
    slug: 'meeting',
    kbId: 'kb',
    title: '周会纪要',
    summary: '每周同步',
    contentMd: '## 议题\n进度与风险',
    status: 'needs_review',
  },
]

test('token 切分：中文二元组 + 英文词', () => {
  const tokens = wikiTokens('灰度 release-流程 v2')
  assert.ok(tokens.includes('灰度'))
  assert.ok(tokens.includes('release'))
  assert.ok(tokens.includes('流程'))
  assert.ok(tokens.includes('v2'))
  assert.deepEqual(wikiTokens(''), [])
})

test('打分：标题命中权重高于正文，非 done 页降权', () => {
  const titleHit = scoreWikiPage(pages[0], wikiTokens('发布流程'))
  const bodyHit = scoreWikiPage(pages[0], wikiTokens('灰度'))
  assert.ok(titleHit > bodyHit, `标题命中应更高：${titleHit} vs ${bodyHit}`)
  assert.equal(scoreWikiPage(pages[0], wikiTokens('完全不相关的内容')), 0)
  const done = scoreWikiPage({ ...pages[0], status: 'done' }, wikiTokens('发布'))
  const partial = scoreWikiPage({ ...pages[0], status: 'partial' }, wikiTokens('发布'))
  assert.ok(done > partial)
})

test('检索：返回命中、按分数降序、遵守 limit', () => {
  const hits = searchWikiPages(pages, '发布流程', 5)
  assert.equal(hits[0].slug, 'release', '标题命中的页面应排第一')
  assert.ok(hits.length >= 1)
  // 同分时按 slug 稳定排序
  const tied = searchWikiPages(pages, '流程', 5).map(hit => hit.slug)
  assert.deepEqual([...tied].sort(), tied, '同分应按 slug 稳定排序')

  const rollback = searchWikiPages(pages, '回滚', 5)
  assert.equal(rollback[0].slug, 'rollback')
  assert.match(rollback[0].snippet, /回滚/)

  assert.deepEqual(searchWikiPages(pages, '发布', 1).length, 1)
  assert.deepEqual(searchWikiPages(pages, '', 5), [])
})

test('检索：无命中时不返回低分噪声', () => {
  assert.deepEqual(searchWikiPages(pages, '量子计算'), [])
})

test('召回文本：带 slug/状态/分数，并受字符预算约束', () => {
  const hits = searchWikiPages(pages, '流程', 5)
  const text = formatWikiHits(hits, 2000)
  assert.match(text, /Wiki 页面/)
  assert.match(text, /slug|release/)
  const tiny = formatWikiHits(hits, 40)
  assert.ok(tiny.length <= 2000)
  assert.equal(formatWikiHits([], 100), '')
  assert.equal(formatWikiHits(hits, 0), '')
})

test('锚点补丁：唯一命中才应用，重复/缺失/空串都整份拒绝', () => {
  const body = '第一步：对齐版本号\n第二步：灰度 5%'
  const ok = applyDocEdits(body, [{ target: '灰度 5%', content: '灰度 10%' }])
  assert.equal(ok.ok, true)
  assert.match(ok.text, /灰度 10%/)
  assert.equal(ok.applied, 1)

  const missing = applyDocEdits(body, [{ target: '不存在', content: 'x' }])
  assert.equal(missing.ok, false)
  assert.equal(missing.failed.reason, 'missing')

  const dup = applyDocEdits('A A', [{ target: 'A', content: 'B' }])
  assert.equal(dup.ok, false)
  assert.equal(dup.failed.reason, 'ambiguous')

  const empty = applyDocEdits(body, [{ target: '', content: 'x' }])
  assert.equal(empty.ok, false)
  assert.equal(empty.failed.reason, 'empty_target')

  const deleteOk = applyDocEdits(body, [{ target: '\n第二步：灰度 5%', content: '' }])
  assert.equal(deleteOk.ok, true)
  assert.equal(deleteOk.text, '第一步：对齐版本号')
})

test('diff 摘要可读', () => {
  const summary = summarizeDiff('a\nb', 'a\nc\nd')
  assert.match(summary, /^\+\d+\/-\d+（2→3 行）$/)
})

test('provider 集成：本地库写入 wiki 页后可检索、可读取', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kn-wiki-recall-'))
  const dbPath = join(root, 'knowledge.sqlite')
  const { LocalKnowledgeProvider } = await import('../lib/local-provider.js')
  const { WikiSkillService } = await import('../lib/wiki/service.js')
  const { parseWikiDraft } = await import('../lib/wiki/compile.js')
  const { DatabaseSync } = await import('node:sqlite')

  // 第一次打开：跑迁移建表，并拿到默认知识库 id
  let kbId = ''
  {
    const provider = new LocalKnowledgeProvider(dbPath)
    const bases = await provider.listKnowledgeBases()
    kbId = bases[0].id
    await provider.close()
  }

  // 直接往同一库写一页 Wiki（模拟"入库即 Wiki"已经跑过）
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
    service.wiki.upsertPage({
      draft,
      kbId,
      status: 'done',
      issues: [],
      pipelineVersion: 1,
      promptHash: 'p',
    })
    db.close()
  }

  // 重新打开 provider：自动召回与工具走的就是这两个方法
  const provider = new LocalKnowledgeProvider(dbPath)
  try {
    const hits = await provider.searchWiki('发布流程', { limit: 5 })
    assert.equal(hits.length, 1)
    assert.equal(hits[0].slug, '发布流程')
    assert.equal(hits[0].status, 'done')

    const page = await provider.getWikiPage(hits[0].slug)
    assert.ok(page)
    assert.match(page.contentMd, /灰度 5%/)
    assert.equal(await provider.getWikiPage('不存在的页'), undefined)

    // 无关查询不应命中
    assert.deepEqual(await provider.searchWiki('量子计算', { limit: 5 }), [])
  } finally {
    await provider.close()
    await rm(root, { recursive: true, force: true })
  }
})
