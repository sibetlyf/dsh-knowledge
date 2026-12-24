import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { createKbSearchTools } from '../lib/kb-search-tools.js'
import { registerMinimalKbTools } from '../lib/kb-tools.js'
import { KNOWLEDGE_ACTIVITY_PATH, registerKnowledgeActivityControl } from '../lib/activity-control.js'
import { hybridConfidence, MAX_RRF_SCORE, searchWikiKeyword } from '../lib/knowledge-retrieval.js'

function makePages(count) {
  return Array.from({ length: count }, (_, index) => {
    const n = String(index + 1).padStart(2, '0')
    return {
      slug: `ppt-template-${n}`,
      kbId: 'kb-ppt',
      title: `PPT 模板 ${n}.pptx`,
      summary: `PPT 模板说明 ${n}`,
      contentMd: `---\nsources: [PPT 模板 ${n}.pptx]\n---\n模板正文 ${n}，包含版式和配色说明。`,
      status: 'done',
    }
  })
}

function makeTools(pages, entries = [], options = {}) {
  const recorded = []
  const provider = {
    trinity: { recordRetrievalSnapshot: (sessionId, snapshot) => recorded.push({ sessionId, snapshot }) },
    listKnowledgeBases: async () => [{ id: 'kb-ppt', name: '模板库', status: 'active', description: '' }],
    listWikiPages: () => pages,
    search: async () => entries.map(entry => ({ entry, score: 1 })),
  }
  const tools = createKbSearchTools({}, provider, options)
  const tool = new Map(tools.map(item => [item.name, item])).get('kb_search')
  const exec = {
    callId: 'call-page',
    signal: new AbortController().signal,
    agent: { session: { id: 'sess-page', header: { cwd: 'G:/work' }, snapshotEvents: () => [] } },
  }
  return { tool, exec, recorded }
}

test('optional diagnostics keep candidates and empty searches without changing retrieval snapshots', async () => {
  const traces = []
  const { tool, exec, recorded } = makeTools(makePages(12), [], { onSearchTrace: trace => traces.push(trace) })
  await tool.execute({ query: 'PPT 模板', limit: 2 }, exec)
  assert.equal(traces[0].ranked.length, 12)
  assert.equal(traces[0].direct.length, 2)
  assert.deepEqual(traces[0].snapshot, recorded[0].snapshot)
  await tool.execute({ query: '不存在的项目名称' }, exec)
  assert.equal(traces[1].snapshot.counts.returned, 0)
  assert.equal(traces[1].cutoff.cutoffReason, 'empty')
  assert.equal(recorded.length, 1)
})

test('kb_search compact mode pages through 40+ precise results with stable numbering', async () => {
  const { tool, exec, recorded } = makeTools(makePages(60))
  const first = await tool.execute({ query: 'PPT 模板', limit: 40, mode: 'compact' }, exec)
  const firstLines = first.split('\n').filter(line => /^\[\d+\] /.test(line))
  assert.equal(firstLines.length, 40)
  assert.match(firstLines[0], /^\[1\] PPT 模板 01\.pptx/)
  assert.match(firstLines[39], /^\[40\] PPT 模板 40\.pptx/)
  assert.match(first, /返回 40/)
  assert.match(first, /还有更多/)
  // compact mode omits snippets and graph neighbors.
  assert.equal(first.includes('模板正文 01'), false)
  assert.equal(/图谱/.test(first.split('\n')[0]), true) // header still reports 图谱 0
  assert.match(first.split('\n')[0], /图谱 0/)

  const second = await tool.execute({ query: 'PPT 模板', limit: 30, offset: 40, mode: 'compact' }, exec)
  const secondLines = second.split('\n').filter(line => /^\[\d+\] /.test(line))
  assert.equal(secondLines.length, 20)
  assert.match(secondLines[0], /^\[41\] PPT 模板 41\.pptx/)
  assert.match(secondLines[19], /^\[60\] PPT 模板 60\.pptx/)
  assert.doesNotMatch(second, /还有更多/)
  // No duplicates between pages.
  const ids = [...firstLines, ...secondLines].map(line => line.match(/id: `([^`]+)`/)?.[1])
  assert.equal(new Set(ids).size, 60)

  assert.equal(recorded.at(-1).snapshot.references.length, 20)
  assert.equal(recorded.at(-1).snapshot.offset, 40)
  assert.equal(recorded.at(-1).snapshot.searchMode, 'compact')
})

test('full mode stays capped at 10 while compact allows larger batches; minConfidence filters weak hits', async () => {
  const { tool, exec } = makeTools(makePages(20))
  const full = await tool.execute({ query: 'PPT 模板', limit: 50 }, exec)
  assert.equal(full.split('\n').filter(line => /^\[\d+\] /.test(line)).length, 10)
  assert.match(full, /置信度: 0\./)

  const strict = await tool.execute({ query: 'PPT 模板', limit: 20, mode: 'compact', minConfidence: 0.99 }, exec)
  assert.match(strict, /未在知识库中找到相关内容/)
  const lenient = await tool.execute({ query: 'PPT 模板', limit: 5, mode: 'compact', minConfidence: 0.4 }, exec)
  assert.match(lenient, /置信度门槛 0\.4/)
  assert.ok(lenient.split('\n').filter(line => /^\[\d+\] /.test(line)).length > 0)
})

test('source document search uses offset paging when requested depth exceeds one page', async () => {
  const calls = []
  const entries = Array.from({ length: 150 }, (_, index) => ({ id: `doc-${index}`, knowledgeBaseId: 'kb-ppt', title: `PPT 模板 ${index}.pptx`, body: `模板正文 ${index}` }))
  const recorded = []
  const provider = {
    trinity: { recordRetrievalSnapshot: (sessionId, snapshot) => recorded.push(snapshot) },
    listKnowledgeBases: async () => [{ id: 'kb-ppt', name: '模板库', status: 'active', description: '' }],
    listWikiPages: () => [],
    search: async (request) => {
      calls.push({ limit: request.limit, offset: request.offset })
      return entries.slice(request.offset ?? 0, (request.offset ?? 0) + request.limit).map(entry => ({ entry, score: 1 }))
    },
  }
  const tool = createKbSearchTools({}, provider).find(item => item.name === 'kb_search')
  const exec = { callId: 'call-src', signal: new AbortController().signal, agent: { session: { id: 's', header: { cwd: 'G:/work' }, snapshotEvents: () => [] } } }
  const out = await tool.execute({ query: 'PPT 模板', limit: 40, mode: 'compact' }, exec)
  assert.ok(calls.some(call => call.offset === 100), 'second source page was requested')
  assert.equal(out.split('\n').filter(line => /^\[\d+\] /.test(line)).length, 40)
})

test('paginated compact snapshots in one turn merge for the turn citation cards', async t => {
  const ref = id => ({ id, readId: id, kind: 'wiki', title: id, source: 'Wiki', channels: ['wiki'], snippet: '', score: 1, confidence: 0.8 })
  const base = { sessionId: 's', tool: 'kb_search', query: 'PPT 模板', createdAt: '2026-12-22T00:00:00Z', turn: 2, mode: 'keyword', searchMode: 'compact', counts: { tokenHits: 3, sourceHits: 0, graphHits: 0, returned: 2 } }
  const snapshots = [
    { ...base, callId: 'page-2', offset: 2, hasMore: false, references: [ref('c')] },
    { ...base, callId: 'page-1', offset: 0, hasMore: true, references: [ref('a'), ref('b')] },
  ]
  let handler
  registerKnowledgeActivityControl({
    webServer: { register(route) { handler = route.handler; return () => {} } },
    get() { return undefined },
  }, { trinity: { listRetrievalSnapshots: () => snapshots } })
  const server = createServer((req, res) => void handler(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const url = `http://127.0.0.1:${server.address().port}${KNOWLEDGE_ACTIVITY_PATH}/retrieval?sessionId=s&turn=2`
  const response = await fetch(url, { headers: { 'x-dsh-knowledge-client': 'conversation-web' } })
  const body = await response.json()
  assert.deepEqual(body.snapshot.references.map(item => item.id), ['a', 'b', 'c'])
  assert.equal(body.snapshot.offset, 0)
  assert.equal(body.snapshot.counts.returned, 3)
})

test('minConfidence without limit returns every qualifying result up to safety cap, not default 5', async () => {
  const { tool, exec } = makeTools(makePages(60))
  const compact = await tool.execute({ query: 'PPT 模板', mode: 'compact', minConfidence: 0.4 }, exec)
  assert.equal(compact.split('\n').filter(line => /^\[\d+\] /.test(line)).length, 60)
  assert.match(compact, /按阈值取全部合格结果/)
  assert.match(compact, /安全上限 100 条/)
  assert.match(compact, /置信度门槛 0\.4/)

  const full = await tool.execute({ query: 'PPT 模板', minConfidence: 0.4 }, exec)
  assert.equal(full.split('\n').filter(line => /^\[\d+\] /.test(line)).length, 50)
  assert.match(full, /安全上限 50 条/)

  const explicit = await tool.execute({ query: 'PPT 模板', mode: 'compact', limit: 5, minConfidence: 0.4 }, exec)
  assert.equal(explicit.split('\n').filter(line => /^\[\d+\] /.test(line)).length, 5)
})

test('Wiki confidence combines lexical relevance with page status and citation/source grounding', () => {
  const make = (slug, status, citationsJson) => ({
    slug, kbId: 'kb', title: '模板页面', summary: '模板内容说明', contentMd: '模板正文内容。',
    status, citationsJson,
  })
  const pages = [
    make('cited-done', 'done', '[{"chunk":"c1"}]'),
    make('partial', 'partial', '[{"chunk":"c1"}]'),
    make('uncited-done', 'done', '[]'),
    make('review', 'needs_review', '[{"chunk":"c1"}]'),
  ]
  const hits = new Map(searchWikiKeyword(pages, '页面', 10).map(hit => [hit.wikiSlug, hit.confidence]))
  assert.ok(hits.get('cited-done') > hits.get('partial'))
  assert.ok(hits.get('partial') > hits.get('review'))
  assert.ok(hits.get('cited-done') > hits.get('uncited-done'))
  assert.ok((hits.get('uncited-done') ?? 0) > 0)
})

test('threshold confidence combines lexical/wiki confidence with final RRF score', () => {
  assert.equal(hybridConfidence({ score: MAX_RRF_SCORE, confidence: 1 }), 1)
  assert.equal(hybridConfidence({ score: MAX_RRF_SCORE / 2, confidence: 1 }), 0.8)
  assert.equal(hybridConfidence({ score: MAX_RRF_SCORE / 2, confidence: 0.2 }), 0.32)
  // 同样的关键词置信度，最终混合得分更高的结果置信度更高。
  const top = hybridConfidence({ score: MAX_RRF_SCORE, confidence: 0.5 })
  const lower = hybridConfidence({ score: MAX_RRF_SCORE / 4, confidence: 0.5 })
  assert.ok(top > lower)
  assert.ok(hybridConfidence({ score: MAX_RRF_SCORE / 2, keywordScore: 3, channels: ['source'] }) > 0.24)
  assert.equal(hybridConfidence({ score: MAX_RRF_SCORE, confidence: 0.2, channels: ['source', 'wiki'] }), 0.52)
})

test('natural exhaustive query strips intent words before strict keyword matching', async () => {
  const { tool, exec } = makeTools(makePages(12))
  const out = await tool.execute({ query: '列出所有 PPT 模板', mode: 'compact', limit: 10 }, exec)
  assert.equal(out.split('\n').filter(line => /^\[\d+\] /.test(line)).length, 10)
  assert.match(out, /PPT 模板 01\.pptx/)
  const ownership = await tool.execute({ query: '列出所有 所有权', mode: 'compact', limit: 10 }, exec)
  assert.match(ownership, /未在知识库中找到相关内容/)
})

test('adaptive broad queries stay bounded while explicit pagination remains available', async () => {
  const pages = makePages(40).map((page, index) => ({ ...page, title: `Retrieval study ${index}`, summary: 'Retrieval evidence', contentMd: 'Retrieval experiment and evaluation results' }))
  const { tool, exec } = makeTools(pages)
  const adaptive = await tool.execute({ query: 'retrieval' }, exec)
  assert.equal(adaptive.split('\n').filter(line => /^\[\d+\] /.test(line)).length, 6)
  const compact = await tool.execute({ query: 'retrieval', mode: 'compact', limit: 30 }, exec)
  assert.equal(compact.split('\n').filter(line => /^\[\d+\] /.test(line)).length, 30)
})

test('kb_read can follow a Unicode evidence offset', async () => {
  const registered = new Map()
  const body = '😀'.repeat(120) + 'Evidence starts here. ' + 'filler '.repeat(100)
  const provider = { get: async id => id === 'doc1' ? { id, title: 'Document', body, updatedAt: 'today' } : undefined, getWikiPage: async () => undefined }
  const dispose = registerMinimalKbTools({ tools: { register(tool) { registered.set(tool.name, tool); return () => registered.delete(tool.name) } } }, provider)
  try {
    const result = await registered.get('kb_read').execute({ id: 'doc1', offset: 120, maxChars: 500 }, { signal: new AbortController().signal })
    assert.match(result, /正文范围 120–620/)
    assert.match(result, /Evidence starts here/)
    assert.doesNotMatch(result, /😀/)
  } finally { dispose() }
})
