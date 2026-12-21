import test from 'node:test'
import assert from 'node:assert/strict'
import { strFromU8, unzipSync } from 'fflate'
import { NEW_FILE_KINDS, buildOfficeTemplateFile, buildTextTemplate } from '../lib/new-file-templates.js'

test('NEW_FILE_KINDS 包含 6 种常用文件类型', () => {
  const kinds = NEW_FILE_KINDS.map(item => item.kind)
  assert.deepEqual(kinds, ['md', 'html', 'docx', 'xlsx', 'pptx', 'txt'])
})

test('buildTextTemplate 正确生成 md / html / txt 模板并转义 HTML 特殊字符', () => {
  const md = buildTextTemplate('md', '项目计划.md')
  assert.equal(md.fileTitle, '项目计划')
  assert.ok(md.body.startsWith('# 项目计划'))

  const html = buildTextTemplate('html', 'Q1 <看板> & 汇总')
  assert.equal(html.fileTitle, 'Q1 <看板> & 汇总.html')
  assert.ok(html.body.includes('<title>Q1 &lt;看板&gt; &amp; 汇总</title>'))
  assert.ok(html.body.includes('<h1>Q1 &lt;看板&gt; &amp; 汇总</h1>'))

  const txt = buildTextTemplate('txt', '备忘录')
  assert.equal(txt.fileTitle, '备忘录.txt')
  assert.ok(txt.body.startsWith('备忘录'))
})

test('buildOfficeTemplateFile 生成可解压的合法 docx / xlsx / pptx 包并转义标题', () => {
  const title = '周报 <A&B>'

  const docx = buildOfficeTemplateFile('docx', title)
  assert.equal(docx.fileName, '周报 <A&B>.docx')
  const docxFiles = unzipSync(docx.bytes)
  assert.ok(docxFiles['[Content_Types].xml'])
  assert.ok(docxFiles['_rels/.rels'])
  assert.ok(strFromU8(docxFiles['word/document.xml']).includes('周报 &lt;A&amp;B&gt;'))

  const xlsx = buildOfficeTemplateFile('xlsx', '预算表.xlsx')
  assert.equal(xlsx.fileName, '预算表.xlsx')
  const xlsxFiles = unzipSync(xlsx.bytes)
  assert.ok(xlsxFiles['[Content_Types].xml'])
  assert.ok(xlsxFiles['xl/workbook.xml'])
  assert.ok(strFromU8(xlsxFiles['xl/worksheets/sheet1.xml']).includes('预算表'))

  const pptx = buildOfficeTemplateFile('pptx', '季度汇报')
  assert.equal(pptx.fileName, '季度汇报.pptx')
  const pptxFiles = unzipSync(pptx.bytes)
  assert.ok(pptxFiles['[Content_Types].xml'])
  assert.ok(pptxFiles['ppt/presentation.xml'])
  assert.ok(strFromU8(pptxFiles['ppt/slides/slide1.xml']).includes('季度汇报'))
})

test('归档的 Office 文档无 linkedSourcePath 时仍可通过 /docs/:id/univer 打开并写回', async () => {
  const { mkdtemp, mkdir, writeFile, readFile, rm } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const http = await import('node:http')
  const { registerKnowledgeApi } = await import('../lib/api.js')

  const root = await mkdtemp(join(tmpdir(), 'dsh-kn-univer-'))
  try {
    const artifactsRoot = join(root, 'artifacts')
    await mkdir(join(artifactsRoot, 'blobs'), { recursive: true })
    const pptx = buildOfficeTemplateFile('pptx', 'test')
    const blobRel = 'blobs/test.pptx'
    await writeFile(join(artifactsRoot, blobRel), pptx.bytes)
    await writeFile(join(artifactsRoot, 'index.json'), JSON.stringify({
      version: 1,
      artifacts: {
        'art-1': {
          id: 'art-1',
          entryId: 'entry-pptx-1',
          blob: blobRel,
          display: 'test.pptx',
          path: 'uploads/test.pptx',
          size: pptx.bytes.byteLength,
          sha256: 'initial',
        },
      },
    }))

    let openedName = ''
    let openedBytesLen = 0
    const updatedBytes = buildOfficeTemplateFile('pptx', 'test-updated').bytes
    let routeHandler = null

    registerKnowledgeApi(
      {
        logger: { info() {}, warn() {}, error() {} },
        webServer: {
          register(entry) {
            routeHandler = entry.handler
            return () => {}
          },
        },
        get() { return undefined },
      },
      {
        linkedSourcePath: async () => undefined,
      },
      '/knowledge-api/v1',
      {
        authMode: 'same-origin',
        artifactsRoot,
        univerOfficeCopy: async ({ name, bytes }) => {
          openedName = name
          openedBytesLen = bytes.byteLength
          return { url: '/univer-viewer/mock-handle', handleId: 'handle-1' }
        },
        univerOfficeExport: async ({ handleId }) => {
          assert.equal(handleId, 'handle-1')
          return { name: 'test.pptx', bytes: updatedBytes }
        },
      },
    )

    const server = http.createServer((req, res) => { void routeHandler(req, res) })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    const base = `http://127.0.0.1:${addr.port}/knowledge-api/v1`
    const sameOrigin = `http://127.0.0.1:${addr.port}`

    try {
      const openResp = await fetch(`${base}/docs/entry-pptx-1/univer`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-dsh-knowledge-client': 'management-web',
          origin: sameOrigin,
        },
        body: JSON.stringify({ sessionId: 'sess-1' }),
      })
      assert.equal(openResp.status, 200)
      const openJson = await openResp.json()
      assert.equal(openJson.url, '/univer-viewer/mock-handle')
      assert.equal(openedName, 'test.pptx')
      assert.equal(openedBytesLen, pptx.bytes.byteLength)

      const exportResp = await fetch(`${base}/docs/entry-pptx-1/univer-export`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-dsh-knowledge-client': 'management-web',
          origin: sameOrigin,
        },
        body: JSON.stringify({ handleId: 'handle-1' }),
      })
      assert.equal(exportResp.status, 200)
      const updatedIndex = JSON.parse(await readFile(join(artifactsRoot, 'index.json'), 'utf8'))
      const updatedBlob = updatedIndex.artifacts['art-1'].blob
      const savedBytes = await readFile(join(artifactsRoot, updatedBlob))
      assert.equal(savedBytes.byteLength, updatedBytes.byteLength)
    } finally {
      server.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('buildObsidianWikiGraph 返回资料库自定义文件夹并与 Wiki 页 folderPath 联动', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const { LocalKnowledgeProvider } = await import('../lib/local-provider.js')

  const root = await mkdtemp(join(tmpdir(), 'dsh-kn-wiki-folder-'))
  const provider = new LocalKnowledgeProvider(join(root, 'knowledge.sqlite'))
  try {
    const bases = await provider.listKnowledgeBases()
    const kb = bases[0]
    assert.ok(kb)
    const entry = await provider.create({
      knowledgeBaseId: kb.id,
      group: '产品设计/Q1规划',
      title: '需求文档',
      body: '# 需求文档\n\n核心内容',
      type: 'fact',
      tags: [],
      scope: { kind: 'global' },
      confidence: 0.9,
    })
    const wiki = provider.wikiServiceInstance().wiki
    wiki.upsertPage({
      kbId: kb.id,
      draft: {
        slug: 'q1-plan',
        title: 'Q1 规划',
        summary: '总结 Q1 目标',
        sections: [{ heading: '概览', body: '核心内容', citations: [entry.id] }],
        links: [],
      },
      meta: { type: 'concept', sources: [entry.id] },
      issues: [],
      status: 'done',
      pipelineVersion: 'test',
      promptHash: 'test',
    })

    const docs = await provider.listDocuments(kb.id)
    const docRow = docs.find(d => d.id === entry.id)
    assert.ok(docRow)
    assert.ok(typeof docRow.sizeBytes === 'number' && docRow.sizeBytes > 0)

    const graph = await provider.buildObsidianWikiGraph(kb.id)
    assert.ok(Array.isArray(graph.entryFolders))
    const expectedFolder = `${kb.name}/产品设计/Q1规划`
    assert.ok(graph.entryFolders.includes(expectedFolder))
    const node = graph.nodes.find(n => n.slug === 'q1-plan')
    assert.ok(node)
    assert.equal(node.folderPath, expectedFolder)
  } finally {
    await provider.close()
    await rm(root, { recursive: true, force: true })
  }
})
