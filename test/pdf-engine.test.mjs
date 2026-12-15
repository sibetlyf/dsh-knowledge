import assert from 'node:assert/strict'
import test from 'node:test'
import { extractPdfWithPdfjs } from '../lib/artifacts/pdf-engine.js'
import { extractPdfDocument } from '../lib/artifacts/pdf-pages.js'

/** 生成一个最小的 2 页 PDF（Helvetica 文本 + 标题），用于验证解析链。 */
function makePdf() {
  const streams = [
    'BT /F1 12 Tf 72 720 Td (Hello first page) Tj ET',
    'BT /F1 12 Tf 72 720 Td (Second page content) Tj ET',
  ]
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    `<< /Length ${streams[0].length} >>\nstream\n${streams[0]}\nendstream`,
    `<< /Length ${streams[1].length} >>\nstream\n${streams[1]}\nendstream`,
    '<< /Title (Sample Report) >>',
  ]
  let out = '%PDF-1.4\n'
  const offsets = [0]
  objects.forEach((body, index) => {
    offsets.push(out.length)
    out += `${index + 1} 0 obj\n${body}\nendobj\n`
  })
  const xrefOffset = out.length
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let index = 1; index <= objects.length; index += 1) out += `${String(offsets[index]).padStart(10, '0')} 00000 n \n`
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 8 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

test('pdfjs engine extracts per-page text, page count, metadata and page selection', async () => {
  const pdf = makePdf()
  const result = await extractPdfWithPdfjs(pdf)
  assert.equal(result.totalPages, 2)
  assert.equal(result.title, 'Sample Report')
  assert.equal(result.pages.length, 2)
  assert.match(result.pages[0].text, /Hello first page/)
  assert.match(result.pages[1].text, /Second page content/)
  const onlySecond = await extractPdfWithPdfjs(pdf, { pages: [2] })
  assert.equal(onlySecond.pages.length, 1)
  assert.equal(onlySecond.pages[0].page, 2)
  assert.doesNotMatch(onlySecond.pages[0].text, /Hello first page/)
})

test('extractPdfDocument merges PDF.js with poppler when available', async () => {
  const pdf = makePdf()
  const document = await extractPdfDocument(pdf)
  assert.ok(document !== undefined)
  assert.equal(document.totalPages, 2)
  assert.equal(document.pages.length, 2)
  assert.match(document.pages[0].text, /Hello first page/)
  assert.match(document.pages[1].text, /Second page content/)
  assert.ok(['pdfjs', 'pdfjs+poppler', 'poppler'].includes(document.engine))
})
