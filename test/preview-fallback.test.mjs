import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { LOCAL_MANAGEMENT_API_PREFIX, registerKnowledgeApi } from '../lib/api.js'

test('document file preview falls back to archived artifact by original path/title when entryId link is missing', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-preview-fallback-'))
  const artifactsRoot = join(root, 'artifacts')
  await mkdir(join(artifactsRoot, 'blobs', 'ab'), { recursive: true })
  const bytes = Buffer.from('%PDF-1.4 fallback preview bytes')
  await writeFile(join(artifactsRoot, 'blobs', 'ab', 'file.pdf'), bytes)
  const missingSource = join(root, 'uploads', 'deadbeef-年度报告.pdf')
  await writeFile(join(artifactsRoot, 'index.json'), JSON.stringify({
    version: 1,
    artifacts: {
      art1: {
        id: 'art1', display: '年度报告.pdf', path: missingSource, blob: 'blobs/ab/file.pdf',
        extension: 'pdf', mediaType: 'application/pdf', updatedAt: '2026-12-21T09:00:00Z',
        // Legacy record without entryId: preview must still find it by path/display.
      },
    },
  }))
  const provider = {
    async getDocument(id) {
      if (id === 'doc-1') return { id: 'doc-1', title: '年度报告.pdf', content: '' }
      if (id === 'doc-webclip') return { id: 'doc-webclip', title: '网页剪藏标题', content: '# 网页正文\n\n这是网页抓取保存的 Markdown 正文。' }
      return undefined
    },
    async linkedSourcePath(id) { return id === 'doc-1' ? missingSource : undefined },
  }
  let handler
  const ctx = { webServer: { register(route) { handler = route.handler; return () => {} } }, get() { return undefined } }
  registerKnowledgeApi(ctx, provider, LOCAL_MANAGEMENT_API_PREFIX, { authMode: 'same-origin', artifactsRoot })
  const server = createServer((req, res) => void handler(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise(resolve => { server.closeAllConnections(); server.close(resolve) })
    await rm(root, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${server.address().port}${LOCAL_MANAGEMENT_API_PREFIX}`
  const response = await fetch(`${base}/docs/doc-1/file`, { headers: { 'x-dsh-knowledge-client': 'management-web' } })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/pdf')
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes)

  const missing = await fetch(`${base}/docs/doc-missing/file`, { headers: { 'x-dsh-knowledge-client': 'management-web' } })
  assert.equal(missing.status, 404)

  // 网页抓取只有知识正文、没有原件/归档二进制时，预览回退为正文而不是 404。
  const webclip = await fetch(`${base}/docs/doc-webclip/file`, { headers: { 'x-dsh-knowledge-client': 'management-web' } })
  assert.equal(webclip.status, 200)
  assert.match(webclip.headers.get('content-type'), /text\/markdown/)
  assert.match(await webclip.text(), /网页抓取保存的 Markdown 正文/)
})

test('document preview retries the docs file route when a preserved artifact URL returns 404', async () => {
  const source = await readFile(new URL('../src/native-repo-app.tsx', import.meta.url), 'utf8')
  assert.match(source, /const candidateUrls = \[fileUrl\]/)
  assert.match(source, /docs\/\$\{encodeURIComponent\(selection\.id\)\}\/file/)
  assert.match(source, /current\.status !== 404/)
  assert.match(source, /\.\.\.\(next\.artifactId === undefined \? \{\} : \{ artifactId: next\.artifactId \}\)/)
  // Original file extension wins for Office/PDF; external URL rows fall back to title/relPath (.md).
  assert.match(source, /if \(sourceExt\.length > 0 && !sourceIsUrl\) return TEXT_EXTENSIONS\.has\(sourceExt\)/)
  assert.match(source, /const relExt = sourceExtension\(selection\.relPath\)/)
  // A markdown body returned by the preview fallback must be rendered, not shown raw in an iframe.
  assert.match(source, /previewMarkdown/)
  assert.match(source, /renderMarkdownSafe\(previewMarkdown\)/)
})
