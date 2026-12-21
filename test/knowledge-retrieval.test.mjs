import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  blendGraphNeighbors,
  buildSnippet,
  countOccurrences,
  rrfFuse,
  scoreKeywordFields,
  searchSourceKeyword,
  searchWikiGraph,
  searchWikiKeyword,
  tokenizeQuery,
  wikiReference,
  wikiReferenceId,
} from '../lib/knowledge-retrieval.js'
import { createKbSearchTools } from '../lib/kb-search-tools.js'
import { LocalKnowledgeProvider } from '../lib/local-provider.js'
import { registerKnowledgeActivityControl, KNOWLEDGE_ACTIVITY_PATH } from '../lib/activity-control.js'

const pages = [
  {
    slug: 'transformer', kbId: 'kb', title: 'Transformer 架构', summary: '自注意力模型架构',
    contentMd: '# Transformer 架构\n\nTransformer 使用自注意力，详见 [[Attention 注意力]]。', status: 'done',
  },
  {
    slug: 'attention', kbId: 'kb', title: 'Attention 注意力', summary: '注意力机制说明',
    contentMd: '# Attention 注意力\n\n注意力机制是序列建模的核心组件。', status: 'done',
  },
  {
    slug: 'cooking', kbId: 'kb', title: '红烧肉做法', summary: '烹饪笔记', contentMd: '# 红烧肉\n\n五花肉加冰糖。', status: 'done',
  },
]

const entries = [
  { id: 'doc-release', knowledgeBaseId: 'kb', title: 'release-plan.md', body: '# Release Plan\n\nTransformer 发布流程：先灰度再全量，验证指标后继续放量。' },
  { id: 'doc-cook', knowledgeBaseId: 'kb', title: 'food.md', body: '# 红烧肉\n\n五花肉加冰糖慢炖一小时。' },
]

test('tokenizeQuery mirrors llm_wiki: CJK bigrams + unigrams + whole token, stops removed', () => {
  const tokens = tokenizeQuery('Transformer 架构设计，什么是的 a')
  assert.ok(tokens.includes('transformer'))
  assert.ok(tokens.includes('架构设计'))
  assert.ok(tokens.includes('架构') && tokens.includes('构设') && tokens.includes('设计'))
  assert.ok(tokens.includes('架') && tokens.includes('构'))
  assert.equal(tokens.includes('的'), false, 'stop words are removed even from CJK unigrams')
  assert.equal(tokens.includes('a'), false, 'single-character ASCII tokens are dropped')
  assert.equal(new Set(tokens).size, tokens.length)
})

test('keyword scoring: filename exact > title phrase > body phrase/tokens', () => {
  const query = 'release-plan'
  const exact = scoreKeywordFields({ title: 'other', fileName: 'release-plan.md', content: 'nothing here' }, query)
  const titlePhrase = scoreKeywordFields({ title: 'release-plan notes', fileName: 'notes.md', content: 'nothing' }, query)
  const body = scoreKeywordFields({ title: 'notes', fileName: 'notes.md', content: 'the release-plan is simple' }, query)
  assert.ok(exact && titlePhrase && body)
  assert.ok(exact.score > titlePhrase.score)
  assert.ok(titlePhrase.score > body.score)
  assert.equal(body.score, 20 + 2, 'one body phrase (20) + two matched body tokens (2)')
  const twice = scoreKeywordFields({ title: 'x', fileName: 'x.md', content: 'abc abc abc' }, 'abc')
  const once = scoreKeywordFields({ title: 'x', fileName: 'x.md', content: 'abc def' }, 'abc')
  assert.equal(countOccurrences('abc abc abc', 'abc'), 3)
  assert.equal((twice?.score ?? 0) > (once?.score ?? 0), true)
  assert.deepEqual(scoreKeywordFields({ title: 'x', fileName: 'x.md', content: 'hello' }, 'completely-unrelated'), undefined)
})

test('wiki keyword search and raw source search use the same scoring fields', () => {
  const wiki = searchWikiKeyword(pages, 'Transformer 架构', 10)
  assert.equal(wiki[0].title, 'Transformer 架构')
  assert.equal(wiki[0].knowledgeBaseId, 'kb')
  assert.ok(wiki[0].keywordScore > 50)
  assert.equal(wiki.some(item => item.title === '红烧肉做法'), false)
  assert.equal(searchWikiKeyword(pages, '完全无关 不存在的xyz', 5).length, 0)

  const source = searchSourceKeyword(entries, 'Transformer 发布流程', 10)
  assert.equal(source[0].readId, 'doc-release')
  assert.match(source[0].snippet, /发布流程/)
  assert.equal(source.every(item => item.kind === 'document'), true)
  const exactName = searchSourceKeyword(entries, 'release-plan', 10)
  assert.equal(exactName[0].readId, 'doc-release')
  assert.ok(exactName[0].keywordScore >= 200)
})

test('RRF only uses ranks and adds shared-channel contributions', () => {
  const makeRef = (id, channel) => ({
    id, readId: id, kind: 'document', title: id,
    source: channel === 'wiki' ? 'Wiki' : 'Source', channels: [channel],
    snippet: '', score: 1, keywordScore: 1,
  })
  const w1 = makeRef('w1', 'wiki')
  const w2 = makeRef('w2', 'wiki')
  const shared = makeRef('shared', 'wiki')
  const s1 = makeRef('s1', 'source')
  const fused = rrfFuse([
    { channel: 'wiki', refs: [w1, shared, w2, shared] },
    { channel: 'source', refs: [shared, s1] },
  ])
  const byId = new Map(fused.map(item => [item.id, item]))
  // duplicate ids inside one channel only get their first rank counted
  assert.ok(Math.abs((byId.get('w1').score) - 1 / 61) < 1e-12)
  assert.equal(byId.get('w1').channels.join(','), 'wiki')
  // ranked #2 in wiki and #1 in source: 1/62 + 1/61; also beats the wiki-only #1
  assert.ok(Math.abs((byId.get('shared').score) - (1 / 62 + 1 / 61)) < 1e-12)
  assert.deepEqual(byId.get('shared').channels, ['wiki', 'source'])
  assert.ok(byId.get('shared').score > byId.get('w1').score, 'item ranked in both lists rises')
  assert.equal(byId.get('s1').score, 1 / 62)
})

test('graph search: matched page first, one-hop neighbor with related_to seed', () => {
  const hits = searchWikiGraph(pages, 'Transformer', 10)
  assert.equal(hits[0].title, 'Transformer 架构')
  assert.equal(hits[0].relation, 'matched')
  const neighbor = hits.find(item => item.title === 'Attention 注意力')
  assert.ok(neighbor)
  assert.equal(neighbor.relation, 'neighbor')
  assert.deepEqual(neighbor.graphRelations, ['Transformer 架构'])
  assert.ok(hits[0].score >= 10_000)
  assert.ok(neighbor.score >= 5_000)
  assert.equal(hits.some(item => item.title === '红烧肉做法'), false)
})

test('blendGraphNeighbors reserves adaptive quota after RRF and returns unused slots', () => {
  const ranked = [wikiReference(pages[0], { score: 0.03, keywordScore: 50 }), wikiReference(pages[2], { score: 0.01, keywordScore: 5 })]
  const blended = blendGraphNeighbors(pages, ranked, 5)
  assert.ok(blended.graphHits >= 1)
  assert.equal(blended.references.length, 3)
  const neighbor = blended.references.find(item => item.title === 'Attention 注意力')
  assert.ok(neighbor)
  assert.deepEqual(neighbor.graphRelations, ['Transformer 架构'])
  assert.equal(blended.references.at(-1).title, 'Attention 注意力')
  // no candidates → no quota loss
  const none = blendGraphNeighbors([], ranked, 5)
  assert.equal(none.graphHits, 0)
  assert.equal(none.references.length, 2)
})

test('kb_search fuses wiki + raw sources with RRF, blends graph and records a sidebar snapshot', async () => {
  const recorded = []
  const provider = {
    trinity: { recordRetrievalSnapshot: (sessionId, snapshot) => recorded.push({ sessionId, snapshot }) },
    listKnowledgeBases: async () => [{ id: 'kb', name: '资料', status: 'active', description: '' }],
    listWikiPages: () => pages,
    search: async () => entries.map(entry => ({ entry, score: 1 })),
  }
  const tools = createKbSearchTools({}, provider)
  const byName = new Map(tools.map(tool => [tool.name, tool]))
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['kb_search']); assert.equal(tools.length, 1, '原始资料与关系图扩展是 kb_search 内部通道，不单独暴露给 agent')
  const exec = {
    callId: 'call-1',
    signal: new AbortController().signal,
    agent: {
      session: {
        id: 'sess-1', header: { cwd: 'G:/work' },
        snapshotEvents: () => [{ type: 'user/message', seq: 1, data: { turn: 3, message: { content: [{ type: 'text', text: 'Transformer 架构' }] } } }],
      },
    },
  }
  const output = await byName.get('kb_search').execute({ query: 'Transformer 架构', limit: 5 }, exec)
  assert.match(output, /检索结果（模式 hybrid/)
  assert.match(output, /\[1\] Transformer 架构/)
  assert.match(output, /Attention 注意力/)
  assert.match(output, /图谱/)
  assert.match(output, /引用时请在对应结论后用 \[1\]、\[2\] 标注/)
  assert.equal(recorded.length, 1)
  const snap = recorded[0]
  assert.equal(snap.sessionId, 'sess-1')
  assert.equal(snap.snapshot.tool, 'kb_search')
  assert.equal(snap.snapshot.callId, 'call-1')
  assert.equal(snap.snapshot.mode, 'hybrid')
  assert.equal(snap.snapshot.turn, 3)
  assert.ok(snap.snapshot.relations.nodes.some(node => node.title === 'Transformer 架构' && node.kind === 'reference'))
  assert.ok(snap.snapshot.relations.nodes.some(node => node.title === 'Attention 注意力'))
  assert.ok(snap.snapshot.relations.edges.some(edge => edge.relation === 'wikilink' || edge.relation === 'related'))
  assert.ok(snap.snapshot.counts.graphHits >= 1)
  assert.ok(snap.snapshot.references.some(ref => ref.title === 'Attention 注意力' && ref.graphRelations?.includes('Transformer 架构')))

  // empty result does not overwrite the sidebar snapshot
  const before = recorded.length
  const none = await byName.get('kb_search').execute({ query: 'zzzz-no-such-topic', limit: 5 }, { ...exec, callId: 'call-4' })
  assert.match(none, /未在知识库中找到/)
  assert.equal(recorded.length, before)
})

test('TrinityStore stores retrieval snapshots per turn; activity endpoint exposes latest or an explicit turn', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-kn-retrieval-'))
  const provider = new LocalKnowledgeProvider(join(dir, 'knowledge.sqlite'))
  t.after(async () => { await provider.close(); await rm(dir, { recursive: true, force: true }) })
  const snapshot = {
    callId: 'call-store-1', tool: 'kb_search', query: 'Transformer', createdAt: new Date().toISOString(), turn: 1,
    mode: 'hybrid', counts: { tokenHits: 2, sourceHits: 1, graphHits: 1, returned: 2 },
    references: [{ id: 'wiki:kb:transformer', readId: 'wiki:transformer', kind: 'wiki', title: 'Transformer 架构', source: 'Graph', channels: ['wiki', 'graph'], snippet: '...', score: 0.03, graphRelations: ['Transformer 架构'] }],
  }
  provider.trinity.recordRetrievalSnapshot('sess-store', snapshot)
  provider.trinity.recordRetrievalSnapshot('sess-store', { ...snapshot, callId: 'call-store-2', turn: 2, query: 'second' })
  const listed = provider.trinity.listRetrievalSnapshots('sess-store', 5)
  assert.equal(listed.length, 2)
  assert.equal(listed[0].callId, 'call-store-2')
  assert.equal(listed[1].references[0].title, 'Transformer 架构')
  // also available through the conversation-sidebar activity API
  let handler
  registerKnowledgeActivityControl({
    webServer: { register(route) { handler = route.handler; return () => {} } },
    get() { return undefined },
  }, provider)
  const server = createServer((req, res) => void handler(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const origin = `http://127.0.0.1:${server.address().port}`
  const response = await fetch(`${origin}${KNOWLEDGE_ACTIVITY_PATH}/retrieval?sessionId=sess-store`, { headers: { 'x-dsh-knowledge-client': 'conversation-web', origin } })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.snapshot.callId, 'call-store-2')
  const turn1 = await (await fetch(`${origin}${KNOWLEDGE_ACTIVITY_PATH}/retrieval?sessionId=sess-store&turn=1`, { headers: { 'x-dsh-knowledge-client': 'conversation-web', origin } })).json()
  assert.equal(turn1.snapshot.callId, 'call-store-1')
  const missing = await fetch(`${origin}${KNOWLEDGE_ACTIVITY_PATH}/retrieval?sessionId=sess-none`, { headers: { 'x-dsh-knowledge-client': 'conversation-web', origin } })
  assert.equal((await missing.json()).snapshot, null)
})

test('multi-term query requires its subject term: 中国移动 PPT must not match a page that only has pptx', () => {
  const weather = {
    slug: '南方雨雪情况调研pptx', kbId: 'kb', title: '南方雨雪情况调研.pptx',
    summary: '一份 PowerPoint 演示文稿', contentMd: '南方低温雨雪天气过程汇报，含 pptx 文件。', status: 'done',
  }
  const mobile = {
    slug: '中国移动年度汇报ppt', kbId: 'kb', title: '中国移动 2026 年度工作 PPT',
    summary: '中国移动汇报材料', contentMd: '中国移动 2026 年工作汇报，PPT 全文内容。', status: 'done',
  }
  assert.deepEqual(searchWikiKeyword([weather], '中国移动 PPT', 5), [], '只匹配文件类型 ppt 不应召回无关主题页')
  const wikiHits = searchWikiKeyword([weather, mobile], '中国移动 PPT', 5)
  assert.equal(wikiHits.length, 1)
  assert.equal(wikiHits[0].title, '中国移动 2026 年度工作 PPT')

  const weatherDoc = { id: 'doc-weather', knowledgeBaseId: 'kb', title: '南方雨雪情况调研.pptx', body: '南方低温雨雪天气过程汇报，含 PPT 文件。' }
  const mobileDoc = { id: 'doc-mobile', knowledgeBaseId: 'kb', title: '中国移动 PPT 汇报.md', body: '中国移动 2026 年工作汇报 PPT 全文。' }
  assert.deepEqual(searchSourceKeyword([weatherDoc], '中国移动 PPT', 5), [])
  const sourceHits = searchSourceKeyword([weatherDoc, mobileDoc], '中国移动 PPT', 5)
  assert.equal(sourceHits[0].readId, 'doc-mobile')

  // 既有正常的两词查询不受影响
  const normal = searchWikiKeyword(pages, 'Transformer 架构', 5)
  assert.equal(normal[0].title, 'Transformer 架构')
})

test('PPT模板 / PPT 模板 only matches PPT templates, never every PPT', () => {
  const pptOnly = {
    slug: '雨雪汇报pptx', kbId: 'kb', title: '南方雨雪情况调研.pptx',
    summary: '一份 PPT 汇报', contentMd: '南方低温雨雪天气过程的 PPT 汇报内容。', status: 'done',
  }
  const template = {
    slug: '汇报ppt模板', kbId: 'kb', title: '汇报 PPT 模板',
    summary: '可复用的 PPT 模板', contentMd: '这里是一套蓝色商务 PPT 模板，包含封面与目录。', status: 'done',
  }
  for (const query of ['PPT 模板', 'PPT模板']) {
    assert.deepEqual(searchWikiKeyword([pptOnly], query, 5), [], `${query}: 普通 PPT 不应命中`)
    const hits = searchWikiKeyword([pptOnly, template], query, 5)
    assert.equal(hits.length, 1, `${query}: 只应命中模板页`)
    assert.equal(hits[0].title, '汇报 PPT 模板')
  }
  const pptDoc = { id: 'ppt-only', knowledgeBaseId: 'kb', title: '工作汇报.md', body: '这是一份普通的 PPT 汇报内容。' }
  const templateDoc = { id: 'ppt-template', knowledgeBaseId: 'kb', title: 'PPT 模板合集.md', body: '可复用的 PPT 模板，含封面、目录与结束页。' }
  assert.deepEqual(searchSourceKeyword([pptDoc], 'PPT 模板', 5), [])
  const docs = searchSourceKeyword([pptDoc, templateDoc], 'PPT 模板', 5)
  assert.equal(docs.length, 1)
  assert.equal(docs[0].readId, 'ppt-template')
})
