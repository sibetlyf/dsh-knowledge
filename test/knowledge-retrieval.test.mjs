import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  RetrievalDocumentCache,
  WikiGraphCache,
  blendGraphNeighbors,
  buildSnippet,
  countOccurrences,
  indexKeywordFields,
  planKeywordQuery,
  rrfFuse,
  sourceCopyFusionKeys,
  scoreIndexedKeywordFields,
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

test('RRF merges a proven full-source Wiki copy but preserves a different or ambiguous source', () => {
  const summary = 'This document explains a complete retrieval experiment with an explicit source.'
  const finalParagraph = 'The last paragraph records the final observations and the evidence needed to reproduce the test.'
  const entry = { id: 'source-id', knowledgeBaseId: 'kb', title: 'Retrieval, revised', body: `${summary}\n\n${finalParagraph}` }
  const page = { kbId: 'kb', slug: 'wiki-copy', title: entry.title, summary, contentMd: `---\nsources: [${entry.title}]\n---\n## Content\n${entry.body}` }
  const keys = sourceCopyFusionKeys([page], [entry])
  const wiki = searchWikiKeyword([page], 'retrieval', 5)
  const source = searchSourceKeyword([entry], 'retrieval', 5)
  const fused = rrfFuse([{ channel: 'wiki', refs: wiki }, { channel: 'source', refs: source }], undefined, keys)
  assert.equal(fused.length, 1)
  assert.deepEqual(fused[0].channels, ['wiki', 'source'])
  assert.equal(fused[0].sourceReadId, entry.id)
  assert.equal(sourceCopyFusionKeys([page], [entry, { ...entry, id: 'other' }]).size, 0)
  assert.equal(sourceCopyFusionKeys([{ ...page, contentMd: page.contentMd.replace(finalParagraph, 'Unrelated text') }], [entry]).size, 0)
  const proofCache = new Map()
  assert.equal(sourceCopyFusionKeys([page], [entry], proofCache).size, 1)
  assert.equal(sourceCopyFusionKeys([{ ...page, contentMd: page.contentMd.replace(finalParagraph, 'Unrelated text') }], [entry], proofCache).size, 0)
})

test('English informational queries admit inflections and partial coverage while preferring all terms', () => {
  const entries = [
    { id: 'full', title: 'Study', body: 'A dataset for evaluating the system metrics.', knowledgeBaseId: 'kb' },
    { id: 'partial', title: 'Study', body: 'A dataset of conversations.', knowledgeBaseId: 'kb' },
    { id: 'none', title: 'Study', body: 'A discussion of unrelated methods.', knowledgeBaseId: 'kb' },
  ]
  const hits = searchSourceKeyword(entries, 'datasets metrics', 10)
  assert.deepEqual(hits.map(hit => hit.readId), ['full', 'partial'])
  assert.ok(hits[0].keywordScore > hits[1].keywordScore)
  assert.equal(searchSourceKeyword(entries, 'datasets', 10).length, 2)
})

test('source reranking uses measured BM25 to distinguish identical lexical scores', () => {
  const same = { title: 'Study', body: 'These metrics describe the evaluation.', knowledgeBaseId: 'kb', providerScore: 0.8 }
  const hits = searchSourceKeyword([{ ...same, id: 'a', bm25Score: 1 }, { ...same, id: 'b', bm25Score: 4 }], 'metrics', 10)
  assert.deepEqual(hits.map(hit => hit.readId), ['b', 'a'])
  assert.equal(hits[0].keywordScore, hits[1].keywordScore)
})

test('Wiki graph cache reuses identical pages and invalidates on a same-timestamp link edit', () => {
  const first = { ...pages[0], contentMd: 'plain' }
  const second = { ...pages[1], contentMd: 'plain' }
  const cache = new WikiGraphCache()
  const before = cache.get([first, second])
  assert.equal(cache.get([{ ...first }, { ...second }]), before)
  const edited = cache.get([{ ...first, contentMd: `[[${second.slug}]]` }, second])
  assert.notEqual(edited, before)
  assert.ok(edited.adjacency.get(wikiReferenceId(first))?.has(wikiReferenceId(second)))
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
      summary: '可复用的 PPT 模板', contentMd: '这里是一套蓝色商务 PPT 模板，包含封面与目录。', status: 'done', tags: ['模板'],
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

test('type filter terms gate on metadata before scoring (PPT/PDF/表格/幻灯片…)', () => {
  const noTemplatePpt = {
    slug: 'weather-pptx', kbId: 'kb', title: '南方雨雪情况调研.pptx', summary: '一份 PPT 汇报',
    contentMd: '南方低温雨雪天气过程的汇报，正文只提到一次 PPT。', status: 'done',
  }
  const odpTemplate = {
    slug: 'moban-odp', kbId: 'kb', title: '汇报模板合集.odp', summary: '可复用的模板',
    contentMd: '蓝色商务模板，含封面、目录与结束页。', status: 'done', tags: ['模板'],
  }
  const mdTemplate = {
    slug: 'moban-md', kbId: 'kb', title: '方案模板.md', summary: 'Markdown 模板',
    contentMd: '通用的方案模板写法。', status: 'done',
  }
  const untypedTemplate = {
    slug: 'moban-free', kbId: 'kb', title: '商务模板', summary: '没有扩展名的页面',
    contentMd: '---\nsources: [商务模板.pptx]\n---\n这一套模板适合直接用于 PPT 展示。', status: 'done',
  }
  const pdfTemplate = {
    slug: 'moban-pdf', kbId: 'kb', title: '模板手册.pdf', summary: '模板手册', contentMd: '完整模板合集。', status: 'done', tags: ['模板'],
  }
  const all = [noTemplatePpt, odpTemplate, mdTemplate, untypedTemplate, pdfTemplate]
  for (const query of ['PPT 模板', 'PPT模板', 'PowerPoint 模板', '幻灯片 模板']) {
    const hits = searchWikiKeyword(all, query, 10)
    assert.deepEqual(
      hits.map(hit => hit.title).sort(),
      ['商务模板', '汇报模板合集.odp'].sort(),
      `${query}: only PPT pages that really talk about 模板 (incl. no-extension lexical fallback)`,
    )
    const odp = hits.find(hit => hit.title === '汇报模板合集.odp')
    assert.equal(odp.matchedTerms, undefined)
    assert.deepEqual(odp.matchedTypes, ['ppt', 'template'])
    const free = hits.find(hit => hit.title === '商务模板')
    assert.deepEqual(free.matchedTypes, ['ppt', 'template'], 'template source metadata also gives the PPT type')
  }
  const pdfHits = searchWikiKeyword(all, 'PDF 模板', 10)
  assert.deepEqual(pdfHits.map(hit => hit.title), ['模板手册.pdf'])
  assert.deepEqual(searchWikiKeyword(all, '表格 模板', 10), [], 'no spreadsheet template exists -> do not pad with plain templates')
  assert.deepEqual(searchWikiKeyword(all, 'PPT 模板', 10).some(hit => hit.title === '方案模板.md'), false, '.md template is filtered out')
  assert.deepEqual(searchWikiKeyword([noTemplatePpt], 'PPT 模板', 5), [])
  // filter-only query: every page whose metadata/fallback says PPT, no substantive term needed
  const onlyPpt = searchWikiKeyword(all, 'PPT', 10)
  assert.deepEqual(onlyPpt.map(hit => hit.title).sort(), ['南方雨雪情况调研.pptx', '汇报模板合集.odp', '商务模板'].sort())

  const pptDoc = { id: 'ppt-only', knowledgeBaseId: 'kb', title: '工作汇报.md', body: '这是一份普通的 PPT 汇报内容。' }
  const titleDoc = { id: 'ppt-title', knowledgeBaseId: 'kb', title: 'PPT 模板合集.md', body: '可复用的 PPT 模板，含封面与目录。' }
  const odpDoc = { id: 'ppt-odp', knowledgeBaseId: 'kb', title: '路演模板.odp', body: '可复用的路演模板，含结束页。' }
  const untypedDoc = { id: 'ppt-untyped', knowledgeBaseId: 'kb', title: '商务模板', body: '这套模板可以直接用 PPT 打开。' }
  const pdfDoc = { id: 'pdf-doc', knowledgeBaseId: 'kb', title: '模板手册.pdf', body: '一套完整的模板。' }
  const docs = [pptDoc, titleDoc, odpDoc, untypedDoc, pdfDoc]
  for (const query of ['PPT 模板', 'PPT模板']) {
    const hits = searchSourceKeyword(docs, query, 10)
    assert.deepEqual(
      hits.map(hit => hit.readId).sort(),
      ['ppt-odp', 'ppt-title'].sort(),
      `${query}: source docs are filtered by PPT metadata too`,
    )
  }
  assert.deepEqual(searchSourceKeyword(docs, 'PDF 模板', 10).map(hit => hit.readId), ['pdf-doc'])
})

test('multi-term query with type filter: subject term still required, metadata-only PPT matches', () => {
  const chinaMobileOdp = {
    slug: 'cm-odp', kbId: 'kb', title: '中国移动年度汇报.odp', summary: '中国移动年度经营数据',
    contentMd: '中国移动 2026 年经营数据与网络建设进展。', status: 'done',
  }
  const weather = {
    slug: 'weather', kbId: 'kb', title: '南方雨雪情况调研.pptx', summary: '一份 PPT', contentMd: '南方低温雨雪天气过程汇报。', status: 'done',
  }
  const chinaMobileMd = {
    slug: 'cm-md', kbId: 'kb', title: '中国移动笔记.md', summary: '中国移动', contentMd: '中国移动相关的记录。', status: 'done',
  }
  const hits = searchWikiKeyword([weather, chinaMobileMd, chinaMobileOdp], '中国移动 PPT', 10)
  assert.deepEqual(hits.map(hit => hit.title), ['中国移动年度汇报.odp'])
  assert.deepEqual(hits[0].matchedTerms, ['中国移动'])
  assert.deepEqual(hits[0].matchedTypes, ['ppt'])
  const plain = searchWikiKeyword([weather, chinaMobileMd, chinaMobileOdp], '中国移动', 10)
  assert.deepEqual(plain.map(hit => hit.title).sort(), ['中国移动年度汇报.odp', '中国移动笔记.md'].sort())

  const docs = [
    { id: 'weather', knowledgeBaseId: 'kb', title: '南方雨雪情况调研.pptx', body: '南方低温雨雪天气过程汇报。' },
    { id: 'cm-odp', knowledgeBaseId: 'kb', title: '中国移动年度汇报.odp', body: '中国移动年度经营数据。' },
    { id: 'cm-md', knowledgeBaseId: 'kb', title: '中国移动笔记.md', body: '中国移动相关的记录。' },
  ]
  assert.deepEqual(searchSourceKeyword(docs, '中国移动 PPT', 10).map(hit => hit.readId), ['cm-odp'])
})

test('RetrievalDocumentCache reuses indexed docs but refreshes when content changes or TTL expires', () => {
  const v1 = {
    slug: 'transformer', kbId: 'kb', title: 'Transformer 架构', summary: '自注意力',
    contentMd: 'Transformer 使用自注意力机制。', status: 'done',
  }
  const v2 = { ...v1, summary: '卷积网络', contentMd: 'Transformer 也可以堆叠卷积网络。' }
  const q1 = '注意力'
  const q2 = '卷积'
  const uncached = searchWikiKeyword([v1], q1, 5)
  let clock = 1000
  const cache = new RetrievalDocumentCache({ now: () => clock, ttlMs: 5000 })
  const first = searchWikiKeyword([v1], q1, 5, { cache })
  const second = searchWikiKeyword([v1], q1, 5, { cache })
  assert.equal(first.length, 1)
  assert.deepEqual(
    first.map(r => [r.id, r.keywordScore, r.snippet, r.matchedTerms]),
    uncached.map(r => [r.id, r.keywordScore, r.snippet, r.matchedTerms]),
    'cached result must equal uncached result',
  )
  assert.deepEqual(second, first)
  assert.deepEqual(cache.stats(), { size: 1, hits: 1, misses: 1, evictions: 0 })
  // updated page invalidates by content fingerprint immediately
  assert.deepEqual(searchWikiKeyword([v2], q1, 5, { cache }), [], 'old content must not be served from cache after update')
  const conv = searchWikiKeyword([v2], q2, 5, { cache })
  assert.equal(conv.length, 1)
  assert.match(conv[0].snippet, /卷积/)
  assert.deepEqual(conv.map(r => r.id), searchWikiKeyword([v2], q2, 5).map(r => r.id))
  assert.equal(cache.stats().misses, 2, 'v2 was re-indexed once on update, then reused')
  assert.equal(cache.stats().hits, 2)
  // TTL expiry
  const before = cache.stats().misses
  clock += 5001
  searchWikiKeyword([v2], q2, 5, { cache })
  assert.equal(cache.stats().misses, before + 1, 'TTL expiry forces re-index')
  // LRU cap
  const small = new RetrievalDocumentCache({ maxDocuments: 1 })
  const other = { ...v1, slug: 'other', title: '另一页' }
  searchWikiKeyword([v1, other], q1, 5, { cache: small })
  assert.equal(small.size, 1)
  assert.equal(small.stats().evictions, 1)
  // pure indexed helpers are equivalent to scoreKeywordFields
  const fields = { title: '汇报 PPT 模板', fileName: '汇报模板.md', content: '可复用的模板' }
  const indexed = indexKeywordFields(fields)
  assert.deepEqual(scoreIndexedKeywordFields(indexed, planKeywordQuery('模板')), scoreKeywordFields(fields, '模板'))
  assert.notEqual(indexKeywordFields(fields).fingerprint, indexKeywordFields({ ...fields, content: '改过的模板' }).fingerprint)
})

test('kb_search lazily learns and persists corpus filter types, then refreshes after TTL', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-kn-lexicon-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const lexiconPath = join(dir, 'retrieval-filter-lexicon.json')
  const baseEntry = {
    knowledgeBaseId: 'kb', type: 'fact', status: 'active', scope: { kind: 'global' }, confidence: 0.9,
    documentState: 'open', version: 1, createdAt: '', updatedAt: '',
  }
  let docs = [
    { ...baseEntry, id: 'key-a', title: '课件.key', body: '一套可复用的模板。', tags: ['slides'], group: '上传文件' },
    { ...baseEntry, id: 'key-b', title: '路演.key', body: '路演模板，含结束页。', tags: ['slides'], group: '上传文件' },
  ]
  const provider = {
    listKnowledgeBases: async () => [{ id: 'kb', name: '资料', status: 'active', description: '' }],
    listWikiPages: () => [],
    list: async () => ({ items: docs }),
    search: async () => docs.map(entry => ({ entry, score: 1 })),
  }
  let clock = Date.UTC(2026, 0, 1)
  const tools = createKbSearchTools({}, provider, { lexiconPath, now: () => clock })
  const tool = tools.find(item => item.name === 'kb_search')
  const exec = { callId: 'lex-1', signal: new AbortController().signal }
  const out = await tool.execute({ query: 'slides', limit: 5 }, exec)
  assert.match(out, /课件\.key/)
  assert.match(out, /路演\.key/)
  const saved = JSON.parse(await readFile(lexiconPath, 'utf8'))
  assert.ok(saved.learnedTypes.some(type => type.id === 'ext:key'), 'lexicon JSON records the learned .key type')
  assert.deepEqual(saved.learnedAliases['ext:key'], ['slides'])

  // A new document needs a TTL-triggered lazy refresh; pages are unchanged so the lexicon is not re-read on every search.
  clock += 6 * 60 * 60 * 1000 + 1
  docs = [
    ...docs,
    { ...baseEntry, id: 'epub-a', title: '手册.epub', body: '一本手册。', tags: ['book'], group: '电子书' },
    { ...baseEntry, id: 'epub-b', title: '指南.epub', body: '另一本手册。', tags: ['book'], group: '电子书' },
  ]
  const out2 = await tool.execute({ query: 'book 手册', limit: 5 }, exec)
  assert.match(out2, /手册\.epub/)
  assert.doesNotMatch(out2, /课件\.key/)
  const saved2 = JSON.parse(await readFile(lexiconPath, 'utf8'))
  assert.ok(saved2.learnedTypes.some(type => type.id === 'ext:epub'))
  assert.deepEqual(saved2.learnedAliases['ext:epub'], ['book'])
})
