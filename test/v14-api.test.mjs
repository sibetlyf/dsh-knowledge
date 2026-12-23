import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import http from 'node:http'
import { unzipSync } from 'fflate'
import { LocalKnowledgeProvider } from '../lib/local-provider.js'
import { registerKnowledgeApi } from '../lib/api.js'

async function startTestApi() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-kn-v14-'))
  const provider = new LocalKnowledgeProvider(join(root, 'knowledge.sqlite'))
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
    provider,
    '/knowledge-api/v1',
    { authMode: 'same-origin' },
  )
  const server = http.createServer((req, res) => { void routeHandler(req, res) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const origin = `http://127.0.0.1:${port}`
  const base = `${origin}/knowledge-api/v1`

  const reqJson = async (path, init = {}) => {
    const res = await fetch(`${base}/${path}`, {
      ...init,
      headers: {
        'content-type': 'application/json',
        'x-dsh-knowledge-client': 'management-web',
        origin,
        ...(init.headers ?? {}),
      },
    })
    const body = await res.json().catch(() => ({}))
    return { status: res.status, body }
  }

  return {
    provider,
    base,
    origin,
    reqJson,
    async close() {
      server.close()
      await provider.close()
      await rm(root, { recursive: true, force: true })
    },
  }
}

test('v1.4 独立 3 级文件夹树：层级/重名校验、移动、删目录不删资料移至未分类', async () => {
  const ctx = await startTestApi()
  try {
    const f1 = await ctx.reqJson('folders', { method: 'POST', body: JSON.stringify({ name: '研发项目' }) })
    assert.equal(f1.status, 201)
    assert.equal(f1.body.depth, 1)

    // 同级重名拒绝
    const dup = await ctx.reqJson('folders', { method: 'POST', body: JSON.stringify({ name: '研发项目' }) })
    assert.equal(dup.status, 409)

    const f2 = await ctx.reqJson('folders', { method: 'POST', body: JSON.stringify({ name: '后端', parentId: f1.body.id }) })
    assert.equal(f2.status, 201)
    assert.equal(f2.body.depth, 2)

    const f3 = await ctx.reqJson('folders', { method: 'POST', body: JSON.stringify({ name: '接口文档', parentId: f2.body.id }) })
    assert.equal(f3.status, 201)
    assert.equal(f3.body.depth, 3)

    // 第 4 级拒绝
    const f4 = await ctx.reqJson('folders', { method: 'POST', body: JSON.stringify({ name: '超深层', parentId: f3.body.id }) })
    assert.equal(f4.status, 400)

    // 创建资料并移入 3 级文件夹
    const bases = await ctx.provider.listKnowledgeBases()
    const doc = await ctx.provider.create({
      knowledgeBaseId: bases[0].id,
      group: '上传文件',
      title: '设计规范.md',
      body: '# 设计规范',
      type: 'fact',
      tags: [],
      scope: { kind: 'global' },
      confidence: 0.9,
    })
    const mv = await ctx.reqJson('folders/move-docs', { method: 'POST', body: JSON.stringify({ ids: [doc.id], folderId: f3.body.id }) })
    assert.equal(mv.status, 200)
    assert.equal(mv.body.folderPath, '研发项目/后端/接口文档')

    // 不可将父目录移入自身子目录
    const badMove = await ctx.reqJson(`folders/${f1.body.id}`, { method: 'PATCH', body: JSON.stringify({ parentId: f2.body.id }) })
    assert.equal(badMove.status, 400)

    // 删除一级目录：子目录一并删除，但资料不删、移至「未分类」
    const del = await ctx.reqJson(`folders/${f1.body.id}`, { method: 'DELETE' })
    assert.equal(del.status, 200)
    assert.equal(del.body.movedDocsToUncategorized, 1)
    const stillThere = await ctx.provider.get(doc.id)
    assert.ok(stillThere)
    assert.equal(ctx.provider.v14.getEntryMeta(doc.id)?.folderId, '')
  } finally {
    await ctx.close()
  }
})

test('v1.4 归档闭环、自定义标签、对话沉淀、引用反查、OCR更正、批量下载与清单导出', async () => {
  const ctx = await startTestApi()
  try {
    // 1) 上传预检：压缩包 / 加密 / 不支持格式 / 放行音视频
    const zipPre = await ctx.reqJson('documents/upload/preflight', { method: 'POST', body: JSON.stringify({ fileName: 'a.zip', sizeBytes: 1000 }) })
    assert.equal(zipPre.body.allowed, false)
    assert.equal(zipPre.body.code, 'archive_not_supported')

    const encPre = await ctx.reqJson('documents/upload/preflight', { method: 'POST', body: JSON.stringify({ fileName: 'a.pdf', sizeBytes: 1000, encrypted: true }) })
    assert.equal(encPre.body.code, 'encrypted_file')

    const mp4Pre = await ctx.reqJson('documents/upload/preflight', { method: 'POST', body: JSON.stringify({ fileName: 'demo.mp4', sizeBytes: 10 * 1024 * 1024 }) })
    assert.equal(mp4Pre.body.allowed, true)

    // 2) 对话沉淀 + 同回答幂等防重
    const chat1 = await ctx.reqJson('documents/from-chat', {
      method: 'POST',
      body: JSON.stringify({
        mode: 'full_reply',
        chatMessageId: 'msg-001',
        sessionId: 'sess-001',
        title: '架构评审结论',
        content: '确认采用三栏布局与独立文件夹表。',
        linkedArtifactIds: ['art-100'],
      }),
    })
    assert.equal(chat1.status, 201)
    assert.equal(chat1.body.deduplicated, false)
    const docId = chat1.body.entryId

    const chatDup = await ctx.reqJson('documents/from-chat', {
      method: 'POST',
      body: JSON.stringify({ mode: 'full_reply', chatMessageId: 'msg-001', content: '重复提交' }),
    })
    assert.equal(chatDup.status, 200)
    assert.equal(chatDup.body.deduplicated, true)
    assert.equal(chatDup.body.entryId, docId)

    // 3) 自定义标签：创建、打标签、重命名同步、删标签不删资料
    const tagRes = await ctx.reqJson('tags', { method: 'POST', body: JSON.stringify({ name: '重要' }) })
    assert.equal(tagRes.status, 201)
    await ctx.reqJson('documents/batch-tags', { method: 'POST', body: JSON.stringify({ ids: [docId], mode: 'add', tags: ['重要'] }) })
    await ctx.reqJson(`tags/${tagRes.body.id}`, { method: 'PATCH', body: JSON.stringify({ name: '核心结论' }) })
    let listV14 = await ctx.reqJson('documents/v14?tag=核心结论')
    assert.equal(listV14.body.items.length, 1)
    await ctx.reqJson(`tags/${tagRes.body.id}`, { method: 'DELETE' })
    assert.ok(await ctx.provider.get(docId))

    // 4) 引用记录与反查 + OCR 更正后引用状态自动变为 updated + 审计日志
    const citePost = await ctx.reqJson(`docs/${docId}/citations`, {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'sess-002', messageId: 'm2', pageNumber: 1, paragraphIndex: 0, quoteSnapshot: '三栏布局' }),
    })
    assert.equal(citePost.status, 201)
    const ocrPut = await ctx.reqJson(`docs/${docId}/ocr-text`, { method: 'PUT', body: JSON.stringify({ text: '更正后的完整结论正文。' }) })
    assert.equal(ocrPut.status, 200)
    const citeList = await ctx.reqJson(`docs/${docId}/citations`)
    assert.equal(citeList.body.count, 1)
    assert.equal(citeList.body.items[0].status, 'updated')
    const logs = await ctx.reqJson(`docs/${docId}/audit-logs`)
    assert.ok(logs.body.items.some(l => l.action === 'ocr_correct'))

    // 5) 归档与取消归档（归档后从默认列表与默认搜索排除，可在 archived=1 查到）
    await ctx.reqJson('documents/batch-archive', { method: 'POST', body: JSON.stringify({ ids: [docId] }) })
    const archList = await ctx.reqJson('documents/v14?archived=1')
    assert.ok(archList.body.items.some(x => x.id === docId))
    const activeAfterArch = await ctx.reqJson('documents/v14')
    assert.ok(!activeAfterArch.body.items.some(x => x.id === docId))
    await ctx.reqJson(`documents/${docId}/unarchive`, { method: 'POST', body: JSON.stringify({}) })
    const activeRestored = await ctx.reqJson('documents/v14')
    assert.ok(activeRestored.body.items.some(x => x.id === docId))

    // 6) 批量打包下载 ZIP & 导出 CSV/XLSX & 20GB 容量统计
    const zipResp = await fetch(`${ctx.base}/documents/batch-download`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-knowledge-client': 'management-web', origin: ctx.origin },
      body: JSON.stringify({ ids: [docId] }),
    })
    assert.equal(zipResp.status, 200)
    const zipFiles = unzipSync(new Uint8Array(await zipResp.arrayBuffer()))
    assert.ok(Object.keys(zipFiles).length === 1)

    const xlsxResp = await fetch(`${ctx.base}/documents/export?format=xlsx`, {
      headers: { 'x-dsh-knowledge-client': 'management-web', origin: ctx.origin },
    })
    assert.equal(xlsxResp.status, 200)
    const xlsxFiles = unzipSync(new Uint8Array(await xlsxResp.arrayBuffer()))
    assert.ok(xlsxFiles['xl/worksheets/sheet1.xml'])

    const quota = await ctx.reqJson('storage-stats')
    assert.equal(quota.status, 200)
    assert.equal(quota.body.quotaBytes, 20 * 1024 * 1024 * 1024)
    assert.equal(quota.body.level, 'normal')
  } finally {
    await ctx.close()
  }
})
