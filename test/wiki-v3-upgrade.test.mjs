import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { buildWikiKnowledgeGraph, expandWikiGraphFromSeeds } from '../lib/wiki/graph.js'
import { searchWikiPagesWithGraph } from '../lib/wiki/search.js'
import { parseWikiSchemaRouting, resolveWikiPageRoute } from '../lib/wiki/schema-routing.js'
import { mergeWikiPageContent } from '../lib/wiki/page-merge.js'
import { applyWikilinkSuggestions, parseWikilinkSuggestions } from '../lib/wiki/wikilink-enricher.js'
import {
  computeSeparatedTokenBudget,
  parseGeneratedFileBlocks,
  runTwoStepCotWikiIngest,
  splitSourceIntoSemanticChunks,
} from '../lib/wiki/cot-ingest.js'
import { detectDuplicateWikiPages, planCascadeSourceDelete } from '../lib/wiki/maintenance.js'
import { WikiStore } from '../lib/wiki/store.js'
import { fuseThreeWayCandidates, OpenVikingRetrievalAdapter } from '../lib/retrieval/openviking-adapter.js'
import { assembleTieredContext, SessionRecallLedger } from '../lib/retrieval/context-budget.js'
import { HierarchyIndex } from '../lib/hierarchy-index.js'
import { LocalKnowledgeProvider } from '../lib/local-provider.js'
import { handleWikiHttp } from '../lib/wiki/http.js'
import { WikiBuildQueue } from '../lib/wiki/build-queue.js'
import { TaskStore } from '../lib/tasks.js'
import { DreamStore, runDream } from '../lib/dream.js'
import { writeFile } from 'node:fs/promises'

function makePage(slug, title, contentMd, extra = {}) {
  return {
    slug,
    kbId: extra.kbId ?? 'kb-1',
    title,
    summary: extra.summary ?? `${title} 摘要`,
    contentMd,
    citationsJson: extra.citationsJson ?? '["doc1:c1"]',
    status: extra.status ?? 'done',
    reason: '',
    pipelineVersion: 2,
    promptHash: 'test',
    updatedAt: '2026-12-15T00:00:00.000Z',
  }
}

test('关系图自动抽取：三路边 + 4-信号权重 + Louvain 社区 + 2跳扩展 + 洞察', () => {
  const pages = [
    makePage('openviking', 'OpenViking', '---\ntype: entity\ntitle: OpenViking\nsources: [arch.pdf]\nrelated: [ragfs]\n---\n核心使用 [[ragfs]] 与 [[l0-l1-tiers]]。'),
    makePage('ragfs', 'RAGFS', '---\ntype: concept\ntitle: RAGFS\nsources: [arch.pdf]\n---\nRust 虚拟文件系统，支撑 [[openviking]]。'),
    makePage('l0-l1-tiers', 'L0/L1 分层', '---\ntype: concept\ntitle: L0/L1 分层\nsources: [arch.pdf]\n---\n配合 [[openviking]] 节省 Token。'),
    makePage('louvain', 'Louvain 社区', '---\ntype: concept\ntitle: Louvain 社区\nsources: [graph.pdf]\n---\n独立图谱聚类算法，链接 [[graph-insights]]。'),
    makePage('graph-insights', '图谱洞察', '---\ntype: synthesis\ntitle: 图谱洞察\nsources: [graph.pdf]\n---\n基于 [[louvain]] 发现跨社区连接，偶发引用 [[openviking]]。'),
    makePage('orphan-note', '孤立草稿', '---\ntype: concept\ntitle: 孤立草稿\nsources: [misc.md]\n---\n没有任何双向链接。', { citationsJson: '["doc9:c1"]' }),
  ]

  const graph = buildWikiKnowledgeGraph(pages)
  assert.equal(graph.nodes.length, 6)
  assert.ok(graph.edges.length >= 5)
  assert.ok(graph.communities.length >= 2)
  assert.ok(graph.knowledgeGaps.some((g) => g.type === 'isolated-node' && g.nodeIds.includes('orphan-note')))

  // 2 跳扩展：从 ragfs 出发应能触达 openviking (1跳) 和 l0-l1-tiers / graph-insights (2跳)
  const expanded = expandWikiGraphFromSeeds(graph, [{ slug: 'ragfs', score: 1.0 }], { limit: 5 })
  assert.ok(expanded.some((h) => h.slug === 'openviking' && h.hop === 1))
  assert.ok(expanded.some((h) => h.slug === 'graph-insights'))

  // 词法检索 + 图谱扩展：搜索 "虚拟文件系统" 命中 ragfs，自动扩展出 openviking
  const hits = searchWikiPagesWithGraph(pages, '虚拟文件系统', 4)
  assert.equal(hits[0]?.slug, 'ragfs')
  assert.ok(hits.some((h) => h.slug === 'openviking' && h.expandedFrom === 'ragfs'))
})

test('Schema 路由解析与纠偏 + 三层防线 page-merge（含 0.7 缩水熔断）', async () => {
  const schema = `# Schema\n## Page Types\n| type | dir |\n| --- | --- |\n| playbook | wiki/playbooks |\n`
  const routing = parseWikiSchemaRouting(schema)
  const route = resolveWikiPageRoute('deploy-guide', '---\ntype: playbook\ntitle: Deploy\n---\nbody', routing)
  assert.equal(route.relativePath, 'wiki/playbooks/deploy-guide.md')
  assert.equal(route.corrected, false)

  const existing = '---\ntype: entity\ntitle: Original Title\ncreated: 2026-01-01\nsources: [a.pdf]\ntags: [core]\n---\n' + '旧正文详细内容。'.repeat(30)
  const incoming = '---\ntype: concept\ntitle: Hijacked Title\ncreated: 2026-12-15\nsources: [b.pdf]\ntags: [new]\n---\n新来源补充内容。'
  let backedUp = false

  // 模拟 LLM 懒惰缩水（输出过短）→ 必须触发熔断回退 + 备份 + 保留原 title/type/created + union sources
  const shrunkRes = await mergeWikiPageContent(
    incoming,
    existing,
    async () => '---\ntype: concept\ntitle: Bad\n---\n太短了',
    { sourceLabel: 'b.pdf', slug: 'demo', backup: () => { backedUp = true }, today: () => '2026-12-15' },
  )
  assert.equal(shrunkRes.strategy, 'fallback_shrunk')
  assert.equal(backedUp, true)
  assert.match(shrunkRes.content, /title: Original Title/)
  assert.match(shrunkRes.content, /type: entity/)
  assert.match(shrunkRes.content, /created: 2026-01-01/)
  assert.match(shrunkRes.content, /a\.pdf/)
  assert.match(shrunkRes.content, /b\.pdf/)
})

test('无损双链补全：跳过 frontmatter 与代码块，过滤模型编造的虚假 slug', () => {
  const md = [
    '---',
    'title: OpenViking 架构',
    '---',
    '',
    '核心依赖 RAGFS 与 `RAGFS` 内嵌代码。',
    '```ts',
    'const x = "RAGFS"',
    '```',
    '另外提到一个不存在的 FakeThing。',
  ].join('\n')

  const parsed = parseWikilinkSuggestions('```json\n{"links":[{"term":"RAGFS","target":"ragfs"},{"term":"FakeThing","target":"fake-slug"}]}\n```')
  const enriched = applyWikilinkSuggestions(md, parsed, new Set(['ragfs', 'openviking']), 'openviking')
  assert.equal(enriched.added.length, 1)
  assert.equal(enriched.added[0]?.target, 'ragfs')
  assert.match(enriched.content, /核心依赖 \[\[ragfs\]\] 与 `RAGFS`/)
  assert.doesNotMatch(enriched.content, /\[\[fake-slug/)
})

test('两阶段 CoT Wiki 引擎：分块断点续传 + 截断修复 + 兜底摘要 + 五道质量门', async () => {
  const budget = computeSeparatedTokenBudget({ maxContextTokens: 256_000, stage: 'generation', reasoningBudgetTokens: 4096 })
  assert.equal(budget.totalMaxTokens, 16_384 + 4096)

  const longDoc = `# 第一章\n${'内容A。'.repeat(2000)}\n# 第二章\n${'内容B。'.repeat(2000)}`
  const chunks = splitSourceIntoSemanticChunks(longDoc, 5000, 100)
  assert.ok(chunks.length >= 2)

  const blocks = parseGeneratedFileBlocks('=== FILE: wiki/entities/foo.md ===\n---\ntitle: Foo\n---\n半截内容')
  assert.equal(blocks.files.length, 1)
  assert.equal(blocks.files[0]?.truncated, true)

  const db = new DatabaseSync(':memory:')
  const store = new WikiStore(db)
  let calls = 0
  const result = await runTwoStepCotWikiIngest(
    {
      store,
      callModel: async (req) => {
        calls += 1
        if (calls === 1) return '## Key Entities\n- Foo (Page-worthy)\n## Recommendations\n创建 Foo 实体页'
        if (calls === 2) {
          // 故意截断且省略 sources 摘要页，验证截断修复与兜底源摘要
          return [
            '=== FILE: wiki/entities/foo.md ===',
            '---',
            'type: entity',
            'title: Foo',
            'summary: Foo 实体',
            'sources: ["demo.md"]',
            'links: []',
            '---',
            '## 当前状态',
            '半截未闭合',
          ].join('\n')
        }
        // 第 3 次调用为截断续写修复
        return [
          '---',
          'type: entity',
          'title: Foo',
          'summary: Foo 实体',
          'sources: ["demo.md"]',
          'links: []',
          '---',
          '## 当前状态',
          'Foo 已完成首轮整理 [c:c1]',
          '## 已定决策',
          '采用统一方案 [c:c1]',
          '## 未决问题',
          '无 [c:c1]',
        ].join('\n')
      },
    },
    {
      kbId: 'kb-cot',
      documentId: 'doc-1',
      documentTitle: '测试文档',
      sourceFileName: 'demo.md',
      content: '关于 Foo 的简短文档。',
      knownChunkIds: ['c1'],
    },
  )
  assert.equal(result.repairedSlugs.length, 1)
  assert.ok(result.writtenSlugs.includes('foo'))
  assert.ok(result.writtenSlugs.includes('测试文档')) // 兜底源摘要自动生成
  assert.equal(store.getPage('foo')?.status, 'done')
  db.close()
})

test('3 重匹配级联删除（共享实体保护）+ 跨页重复检测', () => {
  const pages = [
    makePage('src-a', '来源A', '---\ntype: source\nsources: [a.pdf]\n---\n摘要', { citationsJson: '["docA:1"]' }),
    makePage('shared-ent', '共享实体', '---\ntype: entity\nsources: [a.pdf, b.pdf]\n---\n参考 [[src-a]] 与其他内容。', { citationsJson: '["docA:1","docB:1"]' }),
    makePage('only-a', '独占概念', '---\ntype: concept\nsources: [a.pdf]\n---\n仅来自 A。', { citationsJson: '["docA:2"]' }),
    makePage('shared-ent-dup', '共享 实体', '---\ntype: entity\nsources: [c.pdf]\n---\n重复实体。', { citationsJson: '["docC:1"]' }),
  ]

  const plan = planCascadeSourceDelete(pages, { sourceFileName: 'a.pdf', documentId: 'docA', sourceSummarySlug: 'src-a' })
  assert.deepEqual(plan.deleteSlugs.sort(), ['only-a', 'src-a'])
  assert.equal(plan.stripSourceUpdates.length, 1)
  assert.equal(plan.stripSourceUpdates[0]?.slug, 'shared-ent')
  assert.deepEqual(plan.stripSourceUpdates[0]?.remainingSources, ['b.pdf'])
  assert.ok(plan.deadLinkCleanups.some((c) => c.slug === 'shared-ent' && c.removedLinks.includes('src-a')))

  const dups = detectDuplicateWikiPages(pages)
  assert.ok(dups.some((d) => d.slugA === 'shared-ent' && d.slugB === 'shared-ent-dup' && d.similarity === 1))
})

test('OpenViking 适配器权限过滤、fail-open 降级、RRF 三路融合与 L0/L1/L2 预算去重', async () => {
  let capturedBody = null
  const mockFetch = async (url, init) => {
    if (String(url).endsWith('/api/v1/search/find')) {
      capturedBody = JSON.parse(init.body)
      return new Response(JSON.stringify({
        matched_contexts: [
          { uri: 'viking://resources/base-kb1/wiki/ragfs.md', level: 2, abstract: 'Rust VFS', score: 0.92, context_type: 'resource' },
        ],
      }), { status: 200 })
    }
    if (String(url).includes('/api/v1/fs/read')) {
      return new Response(JSON.stringify({ content: 'OV 生成的高质量 L0 摘要' }), { status: 200 })
    }
    return new Response('{}', { status: 200 })
  }

  const ov = new OpenVikingRetrievalAdapter({ enabled: true, baseUrl: 'http://127.0.0.1:1933' }, mockFetch)
  const hits = await ov.searchMounted({ query: '文件系统', mountedBaseIds: ['kb1'], limit: 5 })
  assert.deepEqual(capturedBody.target_directories, ['viking://resources/base-kb1'])
  assert.equal(hits[0]?.slugOrId, 'ragfs')

  // 断连 fail-open
  const downOv = new OpenVikingRetrievalAdapter({ enabled: true, baseUrl: 'http://127.0.0.1:19999', timeoutMs: 200 }, async () => {
    throw new Error('ECONNREFUSED')
  })
  assert.deepEqual(await downOv.searchMounted({ query: 'x', mountedBaseIds: ['kb1'] }), [])

  // RRF 三路融合
  const fused = fuseThreeWayCandidates({
    fts: [{ id: 'a', title: 'A', score: 1, source: 'fts' }],
    openviking: [{ id: 'b', title: 'B', score: 0.9, source: 'openviking' }, { id: 'a', title: 'A', score: 0.8, source: 'openviking' }],
    graph: [{ id: 'c', title: 'C', score: 0.6, source: 'graph' }],
  })
  assert.equal(fused[0]?.id, 'a')
  assert.deepEqual(fused[0]?.sources.sort(), ['fts', 'openviking'])

  // HierarchyIndex 优先消费 OpenViking L0
  const root = await mkdtemp(join(tmpdir(), 'ov-hier-'))
  try {
    const hi = new HierarchyIndex({ root, provider: {}, openViking: ov })
    assert.equal(await hi.baseAbstract('kb1'), 'OV 生成的高质量 L0 摘要')
  } finally {
    await rm(root, { recursive: true, force: true })
  }

  // L0/L1/L2 阶梯预算装填 + 跨轮去重
  const ledger = new SessionRecallLedger(3)
  const entries = [
    { id: 'p1', title: '核心页', score: 1, abstract: '核心摘要', overview: '核心概览', body: '完整正文内容。'.repeat(15) },
    { id: 'p2', title: '次要页', score: 0.8, abstract: '次要摘要', overview: '次要概览很简短', body: '很长的次要正文。'.repeat(40) },
  ]
  const turn1 = assembleTieredContext(entries, { maxChars: 220, sessionId: 's1', turn: 1, ledger })
  assert.equal(turn1.items[0]?.tier, 'L2')
  assert.ok(turn1.items.some((i) => i.id === 'p2' && (i.tier === 'L1' || i.tier === 'L0')))

  // 第 2 轮：p1 自动降级为极简 ref，避免重复全量注入
  const turn2 = assembleTieredContext(entries, { maxChars: 220, sessionId: 's1', turn: 2, ledger })
  assert.equal(turn2.items[0]?.tier, 'ref')
  assert.ok(turn2.dedupedIds.includes('p1'))
})

test('HTTP 接口：/wiki/graph、/wiki/insights、/wiki/models、/wiki/openviking/health', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wiki-http-v3-'))
  const provider = new LocalKnowledgeProvider(join(root, 'db.sqlite'))
  t.after(async () => { await provider.close(); await rm(root, { recursive: true, force: true }) })

  const gRes = await handleWikiHttp({ provider, llm: {} }, 'GET', ['wiki', 'graph'], new URLSearchParams(), async () => ({}))
  assert.equal(gRes.status, 200)
  assert.ok(Array.isArray(gRes.body.nodes))
  assert.ok(Array.isArray(gRes.body.communities))

  const iRes = await handleWikiHttp({ provider, llm: {} }, 'GET', ['wiki', 'insights'], new URLSearchParams(), async () => ({}))
  assert.equal(iRes.status, 200)
  assert.ok(Array.isArray(iRes.body.knowledgeGaps))

  const mRes = await handleWikiHttp({ provider, llm: {} }, 'GET', ['wiki', 'models'], new URLSearchParams(), async () => ({}))
  assert.equal(mRes.status, 200)
  assert.ok(Array.isArray(mRes.body.features))

  const ovRes = await handleWikiHttp({ provider, llm: {} }, 'GET', ['wiki', 'openviking', 'health'], new URLSearchParams(), async () => ({}))
  assert.equal(ovRes.status, 200)
  assert.equal(ovRes.body.status, 'disabled')
})

test('Wiki 持久化串行编译队列：自动重试 + TaskStore 进度联动 + 崩溃重启续跑 + HTTP 队列控制', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wiki-queue-'))
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 5 }) })

  const taskStore = new TaskStore()
  let attempts = 0
  const queue = new WikiBuildQueue({
    persistDir: dir,
    taskStore,
    maxRetries: 3,
    retryBaseDelayMs: 50,
    runner: async ({ item, onProgress }) => {
      attempts += 1
      onProgress(0.5, '编译中')
      if (item.entryId === 'doc-flaky' && attempts < 3) {
        throw new Error('临时限流 429')
      }
      return { status: 'done', pages: 2, tokensEst: 300 }
    },
  })

  // 入队去重验证
  const first = queue.enqueue({ entryId: 'doc-flaky', kbId: 'kb1', title: '易失败文档', provider: 'p', model: 'm' })
  const dup = queue.enqueue({ entryId: 'doc-flaky', kbId: 'kb1', title: '易失败文档', provider: 'p', model: 'm' })
  assert.equal(first.id, dup.id)

  await queue.drain(5000)
  assert.equal(attempts, 3)
  const doneItem = queue.list().find((i) => i.id === first.id)
  assert.equal(doneItem?.status, 'done')
  assert.equal(doneItem?.pages, 2)

  // TaskStore 左侧后台任务进度同步验证
  const taskList = taskStore.list()
  assert.equal(taskList.length, 1)
  assert.equal(taskList[0]?.kind, 'wiki-build')
  assert.equal(taskList[0]?.status, 'done')
  assert.equal(taskList[0]?.progress, 1)

  // 模拟进程崩溃：向磁盘写入一条中断的 running 任务，新建队列调用 restore() 自动续跑
  const crashed = [{
    id: 'wb-crashed',
    entryId: 'doc-recover',
    kbId: 'kb1',
    title: '崩溃恢复文档',
    provider: 'p',
    model: 'm',
    mode: 'section',
    status: 'running',
    retryCount: 0,
    maxRetries: 3,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }]
  await writeFile(join(dir, 'wiki-build-queue.json'), JSON.stringify(crashed), 'utf8')

  const recoveredIds = []
  const queue2 = new WikiBuildQueue({
    persistDir: dir,
    taskStore,
    runner: async ({ item }) => {
      recoveredIds.push(item.entryId)
      return { status: 'done', pages: 1, tokensEst: 100 }
    },
  })
  const restored = await queue2.restore()
  assert.equal(restored.restored, 1)
  await queue2.drain(3000)
  assert.deepEqual(recoveredIds, ['doc-recover'])
  assert.equal(queue2.list()[0]?.status, 'done')

  // HTTP POST /wiki/build 批量异步入队 + GET /wiki/queue 查询
  const provider = new LocalKnowledgeProvider(join(dir, 'db.sqlite'))
  try {
    await provider.create({ knowledgeBaseId: 'default', group: '测试分组', title: '测试条目', body: '## 章节\n内容', type: 'fact', tags: [], scope: { kind: 'global' }, confidence: 0.9 })
    queue2.pause()
    const buildRes = await handleWikiHttp(
      { provider, llm: {}, buildQueue: queue2 },
      'POST',
      ['wiki', 'build'],
      new URLSearchParams(),
      async () => ({ knowledgeBaseId: 'default', provider: 'p', model: 'm' }),
    )
    assert.equal(buildRes.status, 200)
    assert.equal(buildRes.body.status, 'queued')
    assert.equal(buildRes.body.queued, 1)

    const qRes = await handleWikiHttp({ provider, llm: {}, buildQueue: queue2 }, 'GET', ['wiki', 'queue'], new URLSearchParams(), async () => ({}))
    assert.equal(qRes.status, 200)
    assert.equal(qRes.body.stats.pending, 1)

    const cancelId = buildRes.body.tasks[0].id
    const cRes = await handleWikiHttp({ provider, llm: {}, buildQueue: queue2 }, 'POST', ['wiki', 'queue', cancelId, 'cancel'], new URLSearchParams(), async () => ({}))
    assert.equal(cRes.status, 200)
    assert.equal(cRes.body.stats.cancelled, 1)
  } finally {
    queue2.stop()
    await provider.close()
  }
})

test('OpenViking Session Commit 挂钩每日整理 (runDream onConsolidated)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dream-ov-'))
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 5 }) })

  const dreamStore = new DreamStore(dir)
  await dreamStore.append({
    day: '2026-12-15',
    sessionId: 'sess-1',
    turn: 1,
    user: '记住我偏好 TypeScript 零依赖实现',
    assistant: '好的，后续优先采用纯 TS 零依赖方案。',
    at: Date.now(),
  })

  const commits = []
  const ov = new OpenVikingRetrievalAdapter({ enabled: true, baseUrl: 'http://127.0.0.1:1933' }, async (url, init) => {
    commits.push({ url: String(url), body: JSON.parse(init.body) })
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  })

  const res = await runDream({
    store: dreamStore,
    settings: { enabled: true, time: '23:30', timeZone: 'Asia/Shanghai', baseName: '每日整理', maxInputChars: 8000, retentionDays: 14 },
    now: () => Date.parse('2026-12-15T16:00:00.000Z'),
    complete: async () => '## 今日偏好总结\n用户偏好纯 TS 零依赖实现。',
    publish: async () => 'doc-dream-1',
    onConsolidated: async ({ day, summary }) => {
      await ov.commitSessionMemory({
        sessionId: `dream:${day}`,
        messages: [{ role: 'assistant', content: summary }],
      })
    },
    log: () => {},
  }, true, { day: '2026-12-15' })

  assert.equal(res.status, 'written')
  assert.equal(commits.length, 1)
  assert.match(commits[0].url, /\/api\/v1\/sessions\/dream%3A2026-12-15\/commit$/)
  assert.match(commits[0].body.messages[0].content, /零依赖/)
})
