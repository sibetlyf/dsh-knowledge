export interface OcrConfig {
  enabled: boolean
  baseUrl: string
  apiKey?: string
  model: string
  timeoutMs: number
}

export interface OcrImageInput {
  bytes: Buffer
  mimeType: string
  fileName?: string
}

const MAX_OCR_BYTES = 20 * 1024 * 1024

/** SiliconFlow OpenAI-compatible vision OCR. Never logs the API key. */
export async function ocrImage(input: OcrImageInput, config: OcrConfig, signal?: AbortSignal): Promise<string> {
  if (!config.enabled) throw new Error('OCR 未启用')
  if (config.apiKey === undefined || config.apiKey.trim().length === 0) throw new Error('OCR 未配置 API Key')
  if (input.bytes.length > MAX_OCR_BYTES) throw new Error(`OCR 图片超过 ${MAX_OCR_BYTES / 1024 / 1024} MiB 上限`)
  const base = config.baseUrl.replace(/\/+$/u, '')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), config.timeoutMs)
  signal?.addEventListener('abort', () => controller.abort(), { once: true })
  try {
    const response = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey.trim()}` },
      body: JSON.stringify({
        model: config.model,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: '请逐字识别图片中的所有文字，保留标题、表格、列表与阅读顺序。只输出识别结果，不要解释。' },
            { type: 'image_url', image_url: { url: `data:${input.mimeType};base64,${input.bytes.toString('base64')}` } },
          ],
        }],
        max_tokens: 8192,
        temperature: 0,
      }),
      signal: controller.signal,
    })
    if (!response.ok) {
      const body = await response.text().catch(() => '')
      throw new Error(`OCR HTTP ${response.status}: ${body.slice(0, 300)}`)
    }
    const payload = await response.json() as { choices?: Array<{ message?: { content?: unknown } }> }
    const content = payload.choices?.[0]?.message?.content
    if (typeof content === 'string') return content.trim()
    if (Array.isArray(content)) {
      return content.map(part => typeof part === 'object' && part !== null && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : '').join('').trim()
    }
    return ''
  } finally {
    clearTimeout(timer)
  }
}

export function imageMimeType(extension: string): string | undefined {
  switch (extension.toLowerCase()) {
    case 'png': return 'image/png'
    case 'jpg':
    case 'jpeg': return 'image/jpeg'
    case 'webp': return 'image/webp'
    case 'gif': return 'image/gif'
    case 'bmp': return 'image/bmp'
    default: return undefined
  }
}
