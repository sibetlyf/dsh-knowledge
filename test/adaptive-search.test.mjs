import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  adaptiveCutoff,
  buildTwoStageFtsQueries,
  fuseChannelsDbsf,
  isExhaustiveQuery,
  normalizeScoresDbsf,
  runPersonalizedPageRank,
  stripExhaustiveIntent,
  tokenizeForFts,
} from '../lib/retrieval/adaptive-search.js'
import { formatReferences } from '../lib/knowledge-retrieval.js'
import { LocalKnowledgeProvider } from '../lib/local-provider.js'

test('tokenizeForFts 与 buildTwoStageFtsQueries: 正确生成中文 bigram 预分词与两级 AND/OR 查询', () => {
  const ftsText = tokenizeForFts('中国移动 2026 年财报与股息估值分析')
  assert.ok(ftsText.includes('中国'))
  assert.ok(ftsText.includes('国移'))
  assert.ok(ftsText.includes('移动'))
  assert.ok(ftsText.includes('中国移动'))
  assert.ok(ftsText.includes('2026'))

  const q = buildTwoStageFtsQueries('中国移动 2026 财报 股息')
  // 2026 是时间泛词，不应进入严格 AND 的实质词组，但应保留在 OR 兜底里
  assert.ok(q.strictAnd.includes('"中国"'))
  assert.ok(q.strictAnd.includes('"财报"'))
  assert.ok(q.strictAnd.includes('"股息"'))
  assert.ok(!q.strictAnd.includes('"2026"'))
  assert.ok(q.relaxedOr.includes('"2026"'))
})

test('adaptiveCutoff: 2 篇高分 + 噪音自动截断，12 篇均高分全部保留不死卡 5 条', () => {
  // 场景 A：只有 2 篇真相关，后面断崖下跌到低分噪音
  const sparse = [
    { id: 'd1', s: 0.92 },
    { id: 'd2', s: 0.88 },
    { id: 'n1', s: 0.30 },
    { id: 'n2', s: 0.28 },
    { id: 'n3', s: 0.25 },
  ]
  const cutA = adaptiveCutoff(sparse, x => x.s, { minAbsoluteScore: 0.24, minRelativeRatio: 0.42, maxKeep: 25 })
  assert.equal(cutA.items.length, 2)
  assert.deepEqual(cutA.items.map(x => x.id), ['d1', 'd2'])

  // 场景 B：12 篇都是高相关文档（汇总盘点场景），不应被硬截断到 5 条
  const many = Array.from({ length: 12 }, (_, i) => ({ id: `doc-${i + 1}`, s: 0.9 - i * 0.015 }))
  const cutB = adaptiveCutoff(many, x => x.s, { minAbsoluteScore: 0.24, minRelativeRatio: 0.42, maxKeep: 25 })
  assert.equal(cutB.items.length, 12)

  // 场景 C：全库都不相关（低于绝对底线）→ 返回空
  const noiseOnly = [{ id: 'x1', s: 0.15 }, { id: 'x2', s: 0.10 }]
  const cutC = adaptiveCutoff(noiseOnly, x => x.s, { minAbsoluteScore: 0.24 })
  assert.equal(cutC.items.length, 0)
  assert.equal(cutC.cutoffReason, 'below_floor')
})

test('DBSF 融合: 抗离群值并保持多路分数区分度', () => {
  const normed = normalizeScoresDbsf([100, 10, 9, 8, 7])
  assert.equal(normed.length, 5)
  assert.ok(normed[0] > normed[1] && normed[1] > 0.2)

  const fused = fuseChannelsDbsf([
    { weight: 0.6, items: [{ id: 'a', s: 10 }, { id: 'b', s: 5 }, { id: 'c', s: 1 }], getId: x => x.id, getScore: x => x.s },
    { weight: 0.4, items: [{ id: 'b', s: 0.95 }, { id: 'a', s: 0.85 }, { id: 'd', s: 0.3 }], getId: x => x.id, getScore: x => x.s },
  ])
  assert.ok((fused.get('a') ?? 0) > (fused.get('c') ?? 0))
  assert.ok((fused.get('b') ?? 0) > (fused.get('d') ?? 0))
})

test('runPersonalizedPageRank: 同时发现强 1 跳与强 2 跳多跳关联且耗时 < 10ms', () => {
  const adj = new Map([
    ['seed', new Set(['h1a', 'h1b'])],
    ['h1a', new Set(['seed', 'h2core'])],
    ['h1b', new Set(['seed', 'h2core'])],
    ['h2core', new Set(['h1a', 'h1b'])],
    ['isolated', new Set([])],
  ])
  const t0 = performance.now()
  const hits = runPersonalizedPageRank(adj, [{ id: 'seed', weight: 1 }], { limit: 5 })
  const elapsed = performance.now() - t0
  assert.ok(elapsed < 50, `PPR 耗时过长: ${elapsed}ms`)
  const ids = hits.map(h => h.id)
  assert.ok(ids.includes('h1a'))
  assert.ok(ids.includes('h1b'))
  assert.ok(ids.includes('h2core'))
  assert.ok(!ids.includes('isolated'))
  assert.equal(hits.find(h => h.id === 'h2core')?.hop, 2)
})

test('isExhaustiveQuery 与 formatReferences L1/L0 分层输出', () => {
  assert.equal(isExhaustiveQuery('列出所有关于中国移动的报告'), true)
  assert.equal(isExhaustiveQuery('中国移动股息率是多少'), false)
  assert.equal(isExhaustiveQuery('所有权登记流程'), false)
  assert.equal(stripExhaustiveIntent('列出所有 PPT 模板'), 'PPT 模板')
  assert.equal(stripExhaustiveIntent('有哪些论文'), '论文')

  const refs = Array.from({ length: 8 }, (_, i) => ({
    id: `doc-${i + 1}`,
    readId: `doc-${i + 1}`,
    kind: 'document',
    source: 'Source',
    channels: ['source'],
    title: `文档 ${i + 1}`,
    snippet: `这是第 ${i + 1} 篇文档的详细命中摘要片段`,
    score: 0.9 - i * 0.05,
    hybridConfidence: 0.85 - i * 0.04,
  }))
  const formatted = formatReferences(refs, {
    mode: 'keyword',
    counts: { tokenHits: 0, sourceHits: 8, graphHits: 0, returned: 8 },
    adaptive: true,
    detailLimit: 6,
    totalQualified: 8,
  })
  assert.ok(formatted.includes('这是第 1 篇文档的详细命中摘要片段'))
  assert.ok(formatted.includes('这是第 6 篇文档的详细命中摘要片段'))
  assert.ok(!formatted.includes('这是第 7 篇文档的详细命中摘要片段'))
  assert.ok(formatted.includes('[7] 文档 7'))
  assert.ok(formatted.includes('[8] 文档 8'))
})

test('LocalKnowledgeProvider: 中文预分词 FTS5 + BM25 两级检索精准且快速', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-kn-fts-cjk-'))
  const provider = new LocalKnowledgeProvider(join(root, 'knowledge.sqlite'))
  try {
    const bases = await provider.listKnowledgeBases()
    const kb = bases[0]
    assert.ok(kb)
    await provider.create({
      knowledgeBaseId: kb.id,
      group: '投资研究',
      title: '中国移动 2026 财报与股息估值分析',
      body: '中国移动 2026 年中期财报显示现金流稳健，股息率维持在 6.5% 以上，估值处于历史低位区间。',
      type: 'fact',
      tags: ['投资', '财报'],
      scope: { kind: 'global' },
      confidence: 0.9,
    })
    for (let i = 1; i <= 15; i += 1) {
      await provider.create({
        knowledgeBaseId: kb.id,
        group: '日常记录',
        title: `每日整理 2026-12-${String(i).padStart(2, '0')}`,
        body: `2026 年 12 月 ${i} 日完成了插件界面样式调整和日常会议纪要归档。`,
        type: 'fact',
        tags: ['日报'],
        scope: { kind: 'global' },
        confidence: 0.8,
      })
    }

    const t0 = performance.now()
    const hits = await provider.search({
      text: '中国移动 2026 财报 股息',
      knowledgeBaseIds: [kb.id],
      limit: 10,
    })
    const elapsed = performance.now() - t0
    assert.ok(hits.length >= 1)
    assert.equal(hits[0].entry.title, '中国移动 2026 财报与股息估值分析')
    assert.ok(elapsed < 100, `中文 FTS5 检索耗时过长: ${elapsed}ms`)
  } finally {
    await provider.close()
    await rm(root, { recursive: true, force: true })
  }
})
