import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { KNOWLEDGE_ACTIVITY_PATH, registerKnowledgeActivityControl } from '../lib/activity-control.js'
import { TaskStore } from '../lib/tasks.js'
import { diffLines } from '../lib/text-diff.js'
import { highlightTerms } from '../lib/search-highlight.js'

test('TaskStore persists history across restarts and recovers unfinished tasks sensibly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-tasks-'))
  try {
    const file = join(root, 'tasks.json')
    const first = new TaskStore(file)
    const wiki = first.create({ kind: 'wiki-build', title: '编译 Wiki：A' })
    first.update(wiki.id, { status: 'running', progress: 0.4, detail: '编译中', refId: 'wb-1' })
    const clip = first.create({ kind: 'web-clip', title: '网页' })
    first.update(clip.id, { status: 'running', progress: 0.2 })
    const done = first.create({ kind: 'ocr', title: '识别' })
    first.update(done.id, { status: 'done', progress: 1, detail: '完成' })
    const second = new TaskStore(file)
    const loaded = second.list()
    assert.equal(loaded.length, 3)
    const restoredWiki = second.get(wiki.id)
    assert.equal(restoredWiki?.status, 'queued')
    assert.equal(restoredWiki?.refId, 'wb-1')
    assert.equal(second.get(clip.id)?.status, 'failed')
    assert.match(second.get(clip.id)?.error ?? '', /Host 重启/)
    assert.equal(second.get(done.id)?.status, 'done')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('diffLines uses real LCS order: duplicates preserved and moved lines are not reported as unchanged', () => {
  const ops = diffLines('a\nsame\nb\nb\nmoved', 'same\nb\nmoved\nb\nnew')
  assert.ok(ops.every(row => row.type === 'add' || row.type === 'remove'))
  assert.equal(ops.filter(row => row.type === 'add').length, 2) // one moved b + new
  assert.equal(ops.filter(row => row.type === 'remove').length, 2) // a + the other b
  assert.equal(ops.filter(row => row.type === 'add').some(row => row.text === 'new'), true)
  assert.equal(ops.some(row => row.text === 'same'), false)
  assert.deepEqual(diffLines('same', 'same'), [])
})

test('activity version handshake reports package version and sets server header', async t => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  let handler
  registerKnowledgeActivityControl({
    webServer: { register(route) { handler = route.handler; return () => {} } },
    get() { return undefined },
  }, {})
  const server = createServer((req, res) => void handler(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const base = `http://127.0.0.1:${server.address().port}${KNOWLEDGE_ACTIVITY_PATH}`
  const res = await fetch(`${base}/version`, { headers: { 'x-dsh-knowledge-client': 'conversation-web' } })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('x-dsh-knowledge-version'), pkg.version)
  assert.equal((await res.json()).version, pkg.version)
  const missing = await fetch(`${base}/reference?sessionId=s1&kind=bogus&id=x`, { headers: { 'x-dsh-knowledge-client': 'conversation-web' } })
  assert.equal(missing.status, 400)
  assert.equal(missing.headers.get('x-dsh-knowledge-version'), pkg.version)
})

test('search highlight terms prefer longer matches and deduplicate', () => {
  assert.deepEqual(highlightTerms(' 中国移动 PPT ppt '), ['中国移动', 'ppt'])
})

test('optimization wiring: unified markdown, collapsed wiki tree, stats card, diff-based review', async () => {
  const home = await readFile(new URL('../src/knowledge-home-view.tsx', import.meta.url), 'utf8')
  assert.match(home, /data-knowledge-overview="1"/)
  assert.match(home, /documentOverview\.byExtension\.slice\(0, 6\)/)
  const wiki = await readFile(new URL('../src/native-wiki-view.tsx', import.meta.url), 'utf8')
  assert.match(wiki, /const \[expandedDirs, setExpandedDirs\] = useState<Set<string>>\(new Set\(\)\)/)
  assert.match(wiki, /const \[expandedTypes, setExpandedTypes\] = useState<Set<string>>\(new Set\(\)\)/)
  assert.match(wiki, /const isCollapsed = dir\.path !== '' && search\.trim\(\)\.length === 0 && !expandedDirs\.has\(dir\.path\)/)
  assert.match(wiki, /const isCollapsed = search\.trim\(\)\.length === 0 && !expandedTypes\.has\(g\.key\)/)
  assert.match(wiki, /import \{ renderWikiMarkdown \} from '\.\/web-markdown-preview\.js'/)
  const md = await readFile(new URL('../src/web-markdown-preview.ts', import.meta.url), 'utf8')
  assert.match(md, /export function renderWikiMarkdown/)
  assert.match(md, /export function renderMarkdown/)
  const session = await readFile(new URL('../src/native-session-pane.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(session, /const MARKDOWN_TAGS/)
  assert.match(session, /import \{ renderMarkdown \} from '\.\/web-markdown-preview\.js'/)
  const repo = await readFile(new URL('../src/native-repo-app.tsx', import.meta.url), 'utf8')
  assert.match(repo, /import \{ renderMarkdown \} from '\.\/web-markdown-preview\.js'/)
  assert.match(repo, /import \{ diffLines \} from '\.\/text-diff\.js'/)
  assert.match(repo, /HighlightText text=\{document\.title\} query=\{query\}/)
  // Office/PDF documents must be classified from the original file extension,
  // not from the Markdown projection stored in knowledge_documents.rel_path.
  assert.match(repo, /if \(sourceExt\.length > 0 && !sourceIsUrl\) return TEXT_EXTENSIONS\.has\(sourceExt\)/)
  assert.match(repo, /不能.*relPath.*误判成文本|不能被.*\.md.*误判/s)
  const provider = await readFile(new URL('../src/local-provider.ts', import.meta.url), 'utf8')
  assert.match(provider, /async documentOverview\(/)
  const api = await readFile(new URL('../src/api.ts', import.meta.url), 'utf8')
  assert.match(api, /segments\[1\] === 'overview'/)
})
