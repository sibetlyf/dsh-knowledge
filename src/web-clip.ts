/**
 * Fetch one web page and turn it into clean Markdown with the Defuddle engine.
 *
 * Only http(s) is accepted, redirects are bounded, and the response is capped so
 * a hostile page cannot exhaust memory. The result keeps its source URL so the
 * stored document stays traceable.
 */
import { Defuddle } from 'defuddle/node'
import { parseHTML } from 'linkedom'

export interface WebClipInput {
  url: string
  maxBytes?: number
  timeoutMs?: number
}

export interface WebClipResult {
  url: string
  title: string
  markdown: string
  site?: string
  description?: string
  byline?: string
  published?: string
  wordCount: number
}

const MAX_BYTES = 5 * 1024 * 1024
const MAX_REDIRECTS = 4

function normalizeUrl(raw: string): URL {
  const trimmed = raw.trim()
  if (trimmed.length === 0) throw new Error('网址不能为空')
  const withScheme = /^[a-z][a-z0-9+.-]*:/iu.test(trimmed) ? trimmed : `https://${trimmed}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    throw new Error('网址格式无法识别')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('只支持 http/https 网址')
  if (url.username.length > 0 || url.password.length > 0) throw new Error('网址不能包含账号密码')
  return url
}

async function fetchHtml(url: URL, maxBytes: number, timeoutMs: number): Promise<string> {
  let current = url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetch(current, {
      redirect: 'manual',
      headers: {
        accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
        'user-agent': 'Mozilla/5.0 (compatible; dsh-knowledge web clip)',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      await response.body?.cancel()
      if (location === null || location.trim().length === 0) throw new Error(`重定向缺少目标（HTTP ${response.status}）`)
      current = normalizeUrl(new URL(location, current).toString())
      continue
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`抓取失败（HTTP ${response.status}）`)
    }
    const contentType = response.headers.get('content-type') ?? ''
    if (!/text\/html|application\/xhtml|text\/plain/iu.test(contentType)) {
      await response.body?.cancel()
      throw new Error(`目标不是网页（${contentType || '未知类型'}）`)
    }
    const declared = Number(response.headers.get('content-length') ?? 0)
    if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`页面超过 ${Math.round(maxBytes / 1024 / 1024)} MB 上限`)
    const reader = response.body?.getReader()
    if (reader === undefined) return await response.text()
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error(`页面超过 ${Math.round(maxBytes / 1024 / 1024)} MB 上限`)
      }
      chunks.push(value)
    }
    return new TextDecoder('utf-8').decode(Buffer.concat(chunks.map(chunk => Buffer.from(chunk))))
  }
  throw new Error('重定向次数过多')
}

export async function clipWebPage(input: WebClipInput): Promise<WebClipResult> {
  const url = normalizeUrl(input.url)
  const html = await fetchHtml(url, Math.max(64 * 1024, input.maxBytes ?? MAX_BYTES), Math.max(5_000, input.timeoutMs ?? 25_000))
  const { document } = parseHTML(html)
  const parsed = await Defuddle(document as unknown as Document, url.toString(), { markdown: true })
  const markdown = typeof parsed.content === 'string' ? parsed.content.trim() : ''
  if (markdown.length === 0) throw new Error('该页面没有可提取的正文')
  const title = (parsed.title ?? document.title ?? url.hostname).trim().slice(0, 200)
  return {
    url: url.toString(),
    title: title.length === 0 ? url.hostname : title,
    markdown,
    wordCount: typeof parsed.wordCount === 'number' ? parsed.wordCount : markdown.length,
    ...(typeof parsed.site === 'string' && parsed.site.length > 0 ? { site: parsed.site } : {}),
    ...(typeof parsed.description === 'string' && parsed.description.length > 0 ? { description: parsed.description } : {}),
    ...(typeof parsed.author === 'string' && parsed.author.length > 0 ? { byline: parsed.author } : {}),
    ...(typeof parsed.published === 'string' && parsed.published.length > 0 ? { published: parsed.published } : {}),
  }
}
