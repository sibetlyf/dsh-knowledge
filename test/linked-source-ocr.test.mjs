import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalKnowledgeProvider } from '../lib/local-provider.js'
import { readLinkedSource } from '../lib/linked-source.js'

/** 生成一页无文字层的 PDF（扫描件模拟）。 */
function makeBlankPdf() {
  const stream = 'BT ET'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ]
  let out = '%PDF-1.4\n'
  const offsets = [0]
  objects.forEach((body, index) => { offsets.push(out.length); out += `${index + 1} 0 obj\n${body}\nendobj\n` })
  const xref = out.length
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let index = 1; index <= objects.length; index += 1) out += `${String(offsets[index]).padStart(10, '0')} 00000 n \n`
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

test('scanned linked PDF is accepted with missing pages instead of throwing', async t => {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-linked-ocr-'))
  const pdfPath = join(root, 'scan.pdf')
  await writeFile(pdfPath, makeBlankPdf())
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const file = await readLinkedSource({ path: pdfPath })
  assert.deepEqual(file.pdfMissingPages, [1])
  assert.match(file.text, /后台 OCR/)
})

test('linkSource stores the scanned PDF and queues linked OCR jobs durably', async t => {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-linked-ocr-'))
  const dbPath = join(root, 'knowledge.sqlite')
  const pdfPath = join(root, 'scan.pdf')
  await writeFile(pdfPath, makeBlankPdf())
  const provider = new LocalKnowledgeProvider(dbPath)
  t.after(async () => { await provider.close(); await rm(root, { recursive: true, force: true }) })
  const base = await provider.createKnowledgeBase({
    name: '我的上传', description: '', defaultTags: [], extractionInstructions: '', writebackPolicy: 'conservative',
  })
  // OCR 配置存在时才会排入后台队列（真正的 OCR 由后台 HTTP 调用）。
  provider.ocrConfigProvider = () => ({ enabled: true, baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'test-key', model: 'test', timeoutMs: 1000 })
  const linked = await provider.linkSource({ path: pdfPath, knowledgeBaseId: base.id })
  const entry = await provider.get(linked.entryId)
  assert.ok(entry !== undefined)
  assert.match(entry.body, /后台 OCR/)
  const state = JSON.parse(await readFile(dbPath + '.linked-ocr.json', 'utf8'))
  assert.ok(state.jobs[linked.entryId] !== undefined, 'OCR job should be persisted')
  assert.deepEqual(state.jobs[linked.entryId].pages, [1])
})
