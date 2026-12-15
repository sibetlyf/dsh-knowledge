/**
 * Trinity（先场景后专家 × 长期记忆 × Obsidian Wiki × 会话调用链 DAG × KV Cache 冻结）单元测试。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { LocalKnowledgeProvider } from '../lib/local-provider.js'

test('L0 会话级字节冻结：中途新增场景不扰动已有会话的 System Prompt', async () => {
  const provider = new LocalKnowledgeProvider(':memory:')
  try {
    const first = provider.trinity.getOrFreezeSessionL0('sess-freeze-1', 'base-catalog')
    assert.match(first, /scene:general/)

    // 会话进行中新增场景与记忆
    provider.trinity.upsertScene({
      id: 'scene:ppt',
      name: 'PPT 设计',
      triggerSummary: '仿照风格制作演示文稿与配色排版',
      aliases: ['幻灯片', 'ppt'],
    })
    provider.trinity.saveMemory({
      sceneId: 'scene:general',
      kind: 'constraint',
      summary: '所有输出必须使用中文',
    })

    // 同一会话必须拿到字节完全一致的 L0（零 KV Cache 失效）
    const second = provider.trinity.getOrFreezeSessionL0('sess-freeze-1', 'changed-catalog')
    assert.equal(second, first)

    // 新会话则能看到新场景与新记忆
    const nextSession = provider.trinity.getOrFreezeSessionL0('sess-freeze-2', 'base-catalog')
    assert.match(nextSession, /scene:ppt/)
    assert.match(nextSession, /所有输出必须使用中文/)
  } finally {
    await provider.close()
  }
})

test('场景激活、记忆去重/取代、以及会话调用链 DAG 完整记录', async () => {
  const provider = new LocalKnowledgeProvider(':memory:')
  try {
    provider.trinity.upsertScene({
      id: 'scene:ppt',
      name: 'PPT 设计',
      triggerSummary: '仿照参考 PPT 风格生成幻灯片',
      aliases: ['演示文稿', 'pptx'],
    })
    const m1 = provider.trinity.saveMemory({
      sceneId: 'scene:ppt',
      kind: 'preference',
      summary: '封面采用深蓝底色搭配白色大标题',
    })
    assert.equal(m1.action, 'added')

    // 同义去重
    const m2 = provider.trinity.saveMemory({
      sceneId: 'scene:ppt',
      kind: 'preference',
      summary: '封面采用深蓝底色搭配白色大标题',
    })
    assert.equal(m2.action, 'updated')
    assert.equal(m2.item.id, m1.item.id)

    // 时序替代（Graphiti superseded_by）
    const m3 = provider.trinity.saveMemory({
      sceneId: 'scene:ppt',
      kind: 'preference',
      summary: '封面改为浅灰极简风格配靛蓝标题',
      supersedeId: m1.item.id,
    })
    assert.equal(m3.action, 'superseded')

    // 激活专家并写入 DAG
    const activated = await provider.activateExpert({
      sceneIdOrAlias: 'pptx',
      sessionId: 'sess-dag-1',
      turn: 1,
    })
    assert.equal(activated.sceneId, 'scene:ppt')
    assert.match(activated.brief, /封面改为浅灰极简风格/)

    const dag = provider.trinity.getSessionDag('sess-dag-1')
    assert.ok(dag.nodes.some(n => n.nodeKind === 'session'))
    assert.ok(dag.nodes.some(n => n.nodeKind === 'scene' && n.refId === 'scene:ppt'))
    assert.ok(dag.nodes.some(n => n.nodeKind === 'expert' && n.refId === activated.expertId))
    assert.ok(dag.nodes.some(n => n.nodeKind === 'memory' && n.refId === m3.item.id))
    assert.ok(dag.edges.some(e => e.relation === 'routes_to'))
    assert.ok(dag.edges.some(e => e.relation === 'activates'))
    assert.ok(dag.edges.some(e => e.relation === 'recalls'))

    const sessions = provider.trinity.listDagSessions(10)
    assert.ok(sessions.some(s => s.sessionId === 'sess-dag-1'))
  } finally {
    await provider.close()
  }
})

test('渐进式探索账本防重复读折叠与未读优先排序', async () => {
  const provider = new LocalKnowledgeProvider(':memory:')
  try {
    const r1 = provider.ledger.checkOrRecordRead({
      sessionId: 'sess-ledger',
      resourceId: 'wiki:arch',
      version: 1,
      turn: 1,
      digest: '系统架构总览',
    })
    assert.equal(r1.alreadyRead, false)

    const r2 = provider.ledger.checkOrRecordRead({
      sessionId: 'sess-ledger',
      resourceId: 'wiki:arch',
      version: 1,
      turn: 2,
      digest: '系统架构总览',
    })
    assert.equal(r2.alreadyRead, true)
    assert.equal(r2.readAtTurn, 1)

    const annotated = provider.ledger.annotateSearchHits('sess-ledger', '架构', 2, [
      { id: 'wiki:arch', score: 0.9 },
      { id: 'wiki:new-doc', score: 0.8 },
    ])
    assert.equal(annotated[0].id, 'wiki:new-doc')
    assert.equal(annotated[0].explorationState, 'unread')
    assert.equal(annotated[1].id, 'wiki:arch')
    assert.equal(annotated[1].explorationState, 'fully_read')
  } finally {
    await provider.close()
  }
})

test('Sleep-Dream 反熵增治理：活跃场景上限 <= 10 与高重合场景自动合并', async () => {
  const provider = new LocalKnowledgeProvider(':memory:')
  try {
    const distinctTopics = [
      ['scene:alpha', '前端构建', 'webpack vite bundler rollup'],
      ['scene:beta', '数据库调优', 'postgres index vacuum explain'],
      ['scene:gamma', '容器编排', 'kubernetes helm ingress pod'],
      ['scene:delta', '金融风控', 'credit scoring fraud detection'],
      ['scene:epsilon', '生物信息', 'genomics sequencing alignment'],
      ['scene:zeta', '图形渲染', 'vulkan shader raytracing mesh'],
      ['scene:eta', '语音识别', 'whisper acoustic phoneme asr'],
      ['scene:theta', '机器人控制', 'kinematics pid slam lidar'],
      ['scene:iota', '税务法务', 'compliance contract audit tax'],
      ['scene:kappa', '市场增长', 'funnel retention cohort seo'],
      ['scene:lambda', '供应链物流', 'inventory warehouse routing freight'],
    ]
    for (const [id, name, triggerSummary] of distinctTopics) {
      provider.trinity.upsertScene({ id, name, triggerSummary })
    }
    // 再添加 2 个高度重合的场景用于验证自动合并
    provider.trinity.upsertScene({ id: 'scene:ppt-a', name: '演示文稿制作', triggerSummary: 'pptx slide deck layout theme' })
    provider.trinity.upsertScene({ id: 'scene:ppt-b', name: '演示文稿制作', triggerSummary: 'pptx slide deck layout theme' })

    const report = provider.trinity.runSleepConsolidation()
    assert.ok(report.mergedScenes.length >= 1)
    const active = provider.trinity.listScenes({ includeDormant: false })
    const all = provider.trinity.listScenes({ includeDormant: true })
    assert.ok(active.length <= 10)
    assert.ok(all.filter(s => s.status === 'dormant').length >= 2)
  } finally {
    await provider.close()
  }
})

test('Obsidian Wiki 归档与双向链接 / 反链 / 孤立页图谱计算', async () => {
  const provider = new LocalKnowledgeProvider(':memory:')
  try {
    const p1 = await provider.archiveWikiAnswer({
      title: '架构总览',
      summary: '三位一体知识库架构总览',
      contentMd: '本文总结了核心架构，详见 [[answer-kv-cache优化]] 以及未创建的 [[待补充页面]]。\n\n#架构 #核心',
      sessionId: 'sess-wiki-1',
    })
    const p2 = await provider.archiveWikiAnswer({
      title: 'KV Cache优化',
      summary: '零缓存破坏设计',
      contentMd: '回链到 [[架构总览]]，通过 L0 冻结与 Append-Only 实现高命中率。',
    })
    const p3 = await provider.archiveWikiAnswer({
      title: '孤立笔记',
      summary: '没有任何双链的页面',
      contentMd: '这是一篇独立页面。',
    })

    const graph = await provider.buildObsidianWikiGraph()
    const n1 = graph.nodes.find(n => n.slug === p1.slug)
    const n2 = graph.nodes.find(n => n.slug === p2.slug)
    assert.ok(n1 && n2)
    assert.ok(n1.outLinks.includes(p2.slug))
    assert.ok(n1.inLinks.includes(p2.slug))
    assert.ok(n2.outLinks.includes(p1.slug))
    assert.ok(n2.inLinks.includes(p1.slug))
    assert.ok(graph.orphans.includes(p3.slug))
    assert.ok(graph.unresolved.some(u => u.target === '待补充页面'))
    assert.ok(n1.tags.includes('架构'))
  } finally {
    await provider.close()
  }
})

test('时间衰减动态置信度：随时间衰减、命中续命、红线永不遗忘与自动归档', async () => {
  const { computeTimeConfidence } = await import('../lib/memory/forgetting.js')
  const now = Date.now()
  const day = 86_400_000

  // 1) 新鲜 vs 60天老记忆
  const fresh = computeTimeConfidence({ baseConfidence: 0.8, lastUsedAt: now - 1 * day, hitCount: 1, kind: 'episodic', now })
  const old = computeTimeConfidence({ baseConfidence: 0.8, lastUsedAt: now - 90 * day, hitCount: 1, kind: 'episodic', now })
  assert.ok(fresh.effectiveConfidence > 0.75 && fresh.freshness === 'fresh')
  assert.ok(old.effectiveConfidence < 0.25 && old.shouldForget === true)

  // 2) 高命中强化续命：同样 90 天，命中 10 次后半衰期拉长、不轻易遗忘
  const reinforced = computeTimeConfidence({ baseConfidence: 0.8, lastUsedAt: now - 90 * day, hitCount: 10, kind: 'episodic', now })
  assert.ok(reinforced.effectiveConfidence > old.effectiveConfidence)

  // 3) 红线 constraint 永不衰减、永不遗忘
  const pinned = computeTimeConfidence({ baseConfidence: 0.9, lastUsedAt: now - 365 * day, hitCount: 1, kind: 'constraint', now })
  assert.equal(pinned.effectiveConfidence, 0.9)
  assert.equal(pinned.freshness, 'pinned')
  assert.equal(pinned.shouldForget, false)

  // 4) Sleep-Dream 依据时间置信度自动归档过旧 episodic，保留红线
  const provider = new LocalKnowledgeProvider(':memory:')
  try {
    const mOld = provider.trinity.saveMemory({ kind: 'episodic', summary: '临时排查日志', confidence: 0.7 }).item
    const mRule = provider.trinity.saveMemory({ kind: 'constraint', summary: '红线：禁止硬编码密钥', confidence: 0.9 }).item
    const oldIso = new Date(now - 120 * day).toISOString()
    provider.db.prepare('UPDATE memory_items SET last_used_at = ?, updated_at = ? WHERE id IN (?, ?)').run(oldIso, oldIso, mOld.id, mRule.id)

    const report = provider.trinity.runSleepConsolidation({ enabled: true, halfLifeDays: 30, forgetThreshold: 0.25 })
    assert.ok(report.archivedMemories >= 1)
    assert.equal(provider.trinity.getMemory(mOld.id)?.status, 'archived')
    assert.equal(provider.trinity.getMemory(mRule.id)?.status, 'active')
  } finally {
    await provider.close()
  }
})
