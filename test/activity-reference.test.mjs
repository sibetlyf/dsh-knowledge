import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { KNOWLEDGE_ACTIVITY_PATH, registerKnowledgeActivityControl } from '../lib/activity-control.js'

test('activity reference endpoint returns a wiki page or knowledge document for sidebar preview', async t => {
  const provider = {
    getWikiPage: async (slug) => slug === 'transformer'
      ? { slug: 'transformer', kbId: 'kb-1', title: 'Transformer 架构', summary: '摘要', contentMd: '# Transformer 架构\n\n自注意力 [[attention]]', status: 'done', updatedAt: '2026-12-21T09:00:00Z' }
      : undefined,
    getDocument: async (id) => id === 'doc-1'
      ? { id: 'doc-1', knowledgeBaseId: 'kb-1', title: '部署规范', content: '# 部署规范\n\n先灰度 5%。', relPath: '项目/部署规范.md', group: '项目', updatedAt: '2026-12-21T09:00:00Z' }
      : undefined,
  }
  const tasks = [{ id: 'wiki-build-1', kind: 'wiki-build', title: '编译 Wiki：部署规范', progress: 0.45, status: 'running', detail: '正在编译 Wiki…' }, { id: 'other', kind: 'web-clip', title: 'x', progress: 1, status: 'done' }]
  let handler
  registerKnowledgeActivityControl({
    webServer: { register(route) { handler = route.handler; return () => {} } },
    get() { return undefined },
  }, provider, undefined, { tasks: () => tasks })
  const server = createServer((req, res) => void handler(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const base = `http://127.0.0.1:${server.address().port}${KNOWLEDGE_ACTIVITY_PATH}`
  const headers = { 'x-dsh-knowledge-client': 'conversation-web' }

  const wiki = await fetch(`${base}/reference?sessionId=s1&kind=wiki&id=${encodeURIComponent('wiki:transformer')}`, { headers })
  assert.equal(wiki.status, 200)
  const wikiBody = await wiki.json()
  assert.equal(wikiBody.kind, 'wiki')
  assert.equal(wikiBody.title, 'Transformer 架构')
  assert.match(wikiBody.content, /自注意力/)
  assert.equal(wikiBody.kbId, undefined)
  assert.equal(wikiBody.knowledgeBaseId, 'kb-1')

  const doc = await fetch(`${base}/reference?sessionId=s1&kind=document&id=doc-1`, { headers })
  assert.equal(doc.status, 200)
  const docBody = await doc.json()
  assert.equal(docBody.kind, 'document')
  assert.equal(docBody.title, '部署规范')
  assert.match(docBody.content, /先灰度 5%/)
  assert.equal(docBody.relPath, '项目/部署规范.md')

  assert.equal((await fetch(`${base}/reference?sessionId=s1&kind=wiki&id=missing`, { headers })).status, 404)
  assert.equal((await fetch(`${base}/reference?sessionId=s1&kind=document&id=missing`, { headers })).status, 404)
  assert.equal((await fetch(`${base}/reference?sessionId=s1&kind=bogus&id=x`, { headers })).status, 400)
  assert.equal((await fetch(`${base}/reference?sessionId=s1&kind=wiki&id=transformer`)).status, 401)

  const list = await fetch(`${base}/tasks?sessionId=s1`, { headers })
  assert.equal(list.status, 200)
  const { tasks: listed } = await list.json()
  assert.equal(listed.length, 2)
  assert.equal(listed[0].kind, 'wiki-build')
  assert.equal(listed[0].progress, 0.45)
})

test('clicking citation cards opens the knowledge activity sidebar preview and wiki task progress is wired', async () => {
  const client = await readFile(new URL('../src/client.tsx', import.meta.url), 'utf8')
  assert.match(client, /activity\.open\(props\.sessionId, \{ mode: 'reference', referenceKind: reference\.kind, referenceId: reference\.readId \}\)/)
  assert.match(client, /activity\.open\(currentSessionId, \{ mode: 'reference', referenceKind: reference\.kind, referenceId: reference\.readId \}\)/)
  assert.match(client, /<SessionWikiTasks sessionId=\{currentSessionId\} \/>/)
  const panel = await readFile(new URL('../src/knowledge-activity-panel.tsx', import.meta.url), 'utf8')
  assert.match(panel, /loadActivityReference/)
  assert.match(panel, /data-knowledge-reference-reader="1"/)
  assert.match(panel, /showingReference/)
  const sidebar = await readFile(new URL('../src/session-retrieval-view.tsx', import.meta.url), 'utf8')
  assert.match(sidebar, /data-knowledge-wiki-tasks="1"/)
  assert.match(sidebar, /loadActivityWikiTasks/)
  const index = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8')
  assert.match(index, /reconcileAutoWiki/)
  assert.match(index, /tasks: \(\) => taskStore\.list\(\)/)
})
