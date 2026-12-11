/**
 * OCR fallback for uploaded images and scanned PDFs.
 *
 * Parsing always wins: this runs only when the normal extractor produced no
 * text. Office documents are never sent here.
 */
export interface OcrOptions {
  baseUrl: string
  apiKey: string
  model: string
  timeoutMs: number
}

const INSTRUCTION = '提取图片中的全部文字。保持原有阅读顺序与换行，公式用纯文本表示；不要解释、不要总结，只输出识别到的文字。'

export async function recognizeDocument(bytes: Buffer, mediaType: string, options: OcrOptions): Promise<string | undefined> {
  const dataUrl = 'data:' + mediaType + ';base64,' + bytes.toString('base64')
  const response = await fetch(options.baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + options.apiKey },
    body: JSON.stringify({
      model: options.model,
      temperature: 0,
      max_tokens: 4096,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: INSTRUCTION },
          { type: 'image_url', image_url: { url: dataUrl } },
        ],
      }],
    }),
    signal: AbortSignal.timeout(options.timeoutMs),
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error('OCR 失败（HTTP ' + response.status + '）' + detail.slice(0, 200))
  }
  const payload = await response.json() as { choices?: Array<{ message?: { content?: unknown } }> }
  const content = payload.choices?.[0]?.message?.content
  if (typeof content !== 'string') return undefined
  const trimmed = content.trim()
  return trimmed.length === 0 ? undefined : trimmed
}
