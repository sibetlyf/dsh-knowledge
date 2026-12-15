import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

import { WikiSkillService } from '../lib/wiki/service.js'
import { parseWikiDraft } from '../lib/wiki/compile.js'
import {
  appendLog,
  formatLogLine,
  lintWiki,
  pageLinks,
  renderLintMarkdown,
  renderWikiIndex,
} from '../lib/wiki/maintenance.js'

function page(overrides = {}) {
  return {
    slug: 'release',
    kbId: 'kb-ai',
    title: '发布流程',
    summary: '灰度 5% 观察 10 分钟',
    contentMd: '## 准备\n对齐版本号 [c:1]\n\n见 [回滚流程](rollback)',
    citationsJson: '["chunk-1"]',
    status: 'done',
    reason: '',
    pipelineVersion: 1,
    promptHash: 'p',
    updatedAt: new Date().toISOString(),
    ...overrides,
  }
}

test('链接解析：markdown 链接与 wiki 双链，忽略外链', () => {
  const links = pageLinks('见 [A](a) 和 [[b|别名]] 以及 [外链](https://x.y)')
  assert.deepEqual(links.sort(), ['a', 'b'])
  assert.deepEqual(pageLinks(''), [])
})

test('index.md：按知识库分组、含链接摘要与引用数', () => {
  const markdown = renderWikiIndex([
    page(),
    page({ slug: 'rollback', title: '回滚流程', summary: '出问题怎么退', contentMd: '见 [发布流程](release)' }),
    page({ slug: 'draft', kbId: 'kb-data', title: '草稿页', status: 'partial' }),
  ], new Date('2026-01-01T00:00:00.000Z'))
  assert.match(markdown, /# Wiki 索引/)
  assert.match(markdown, /## kb-ai/)
  assert.match(markdown, /## kb-data/)
  assert.match(markdown, /\[发布流程\]\(release\)/)
  assert.match(markdown, /1 条引用/)
  assert.match(markdown, /⚠️partial/)
})

test('log.md：固定前缀格式，可 grep；追加不覆盖', () => {
  const line = formatLogLine('ingest', '发布流程', new Date('2026-04-02T03:00:00.000Z'))
  assert.equal(line, '## [2026-04-02T03:00:00.000Z] ingest | 发布流程')
  const withDetail = formatLogLine('lint', '健康检查', new Date('2026-04-02T03:00:00.000Z'), '发现 2 个问题')
  assert.match(withDetail, /^## \[2026-04-02T03:00:00.000Z\] lint \| 健康检查\n发现 2 个问题$/)
  const log = appendLog('', line)
  const log2 = appendLog(log, line)
  assert.equal(log2.split('## [').length - 1, 2)
})

test('lint：孤立页 / 死链 / 缺引用 / 过时 / 矛盾', () => {
  const stale = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000).toISOString()
  const report = lintWiki([
    page({ slug: 'orphan', title: '孤立页', contentMd: '没有链接也没有人引用', citationsJson: '[]' }),
    page({ slug: 'dead', title: '死链页', contentMd: '见 [不存在](nope)' }),
    page({ slug: 'old', title: '老页', contentMd: '见 [发布流程](release)', updatedAt: stale }),
    page({ slug: 'dup-a', title: '同名页', summary: '灰度 5%', contentMd: '见 [发布流程](release)' }),
    page({ slug: 'dup-b', title: '同名页', summary: '灰度 10%', contentMd: '见 [发布流程](release)' }),
    page(),
  ])
  const kinds = report.findings.map((finding) => finding.kind)
  for (const kind of ['orphan', 'dead_link', 'missing_citation', 'stale', 'contradiction']) {
    assert.ok(kinds.includes(kind), `缺少 ${kind}：${kinds.join(',')}`)
  }
  assert.match(report.summary, /发现 \d+ 个问题/)
  assert.match(renderLintMarkdown(report), /\| 类型 \| 页面 \| 说明 \|/)
})

test('lint：干净 wiki 报通过', () => {
  const report = lintWiki([
    page({ slug: 'a', title: 'A', contentMd: '见 [B](b)', summary: 'x' }),
    page({ slug: 'b', title: 'B', contentMd: '见 [A](a)', summary: 'y' }),
  ])
  assert.equal(report.findings.length, 0)
  assert.match(report.summary, /健康检查通过/)
})

test('provider 集成：index/log/lint 走同一份 wiki 数据', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kn-wiki-maint-'))
  const dbPath = join(root, 'db.sqlite')
  const { LocalKnowledgeProvider } = await import('../lib/local-provider.js')
  let kbId = ''
  {
    const db = new DatabaseSync(dbPath)
    const service = new WikiSkillService(db)
    const bases = await (async () => {
      const p = new LocalKnowledgeProvider(dbPath)
      const list = await p.listKnowledgeBases()
      await p.close()
      return list
    })()
    kbId = bases[0].id
    service.wiki.upsertPage({
      draft: parseWikiDraft('---\ntitle: 发布流程\nsummary: 灰度 5%\nlinks: []\n---\n## 准备\n对齐版本号。[c:1]').draft,
      kbId,
      status: 'done',
      issues: [],
      pipelineVersion: 1,
      promptHash: 'p',
    })
    db.close()
  }
  const provider = new LocalKnowledgeProvider(dbPath)
  try {
    const index = provider.wikiIndexMarkdown()
    assert.match(index, /# Wiki 索引/)
    assert.match(index, /发布流程/)
    const log = provider.appendWikiLog('ingest', '发布流程')
    assert.match(log, /## \[.*\] ingest \| 发布流程/)
    const report = provider.lintWikiPages()
    assert.ok(report.totalPages >= 1)
  } finally {
    await provider.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('一键修复：自动重映射/降级死链并为孤立页建立双链', async () => {
  const { LocalKnowledgeProvider } = await import('../lib/local-provider.js')
  const { parseWikiDraft } = await import('../lib/wiki/compile.js')
  const root = await mkdtemp(join(tmpdir(), 'kn-wiki-fix-'))
  const provider = new LocalKnowledgeProvider(join(root, 'db.sqlite'))
  try {
    const store = provider.wikiServiceInstance().wiki
    store.upsertPage({
      draft: parseWikiDraft(`---
title: 发布流程
summary: 上线灰度发布步骤
links: []
---
## 说明
参考 [[不存在的页面]] 以及 [[灰度监控]]。[c:c1]`).draft,
      kbId: 'default', status: 'done', issues: [], pipelineVersion: 1, promptHash: 'p',
    })
    store.upsertPage({
      draft: parseWikiDraft(`---
title: 灰度监控
summary: 上线灰度指标告警规则
links: []
---
## 指标
错误率低于 0.1%。[c:c2]`).draft,
      kbId: 'default', status: 'done', issues: [], pipelineVersion: 1, promptHash: 'p',
    })

    const before = provider.lintWikiPages()
    assert.ok(before.findings.some(f => f.kind === 'dead_link'))

    const fixed = await provider.repairWikiPages()
    assert.ok(fixed.repairedPages >= 1)
    assert.ok(fixed.fixedDeadLinks >= 1)
    assert.ok(!fixed.report.findings.some(f => f.kind === 'dead_link'))
    assert.ok(!fixed.report.findings.some(f => f.kind === 'orphan'))
  } finally {
    await provider.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
})
