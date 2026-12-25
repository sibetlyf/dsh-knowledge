import { readFileSync } from 'node:fs'
import { createHash, timingSafeEqual } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { resolveHostBasePath, withBasePath } from './base-path.js'
import type { RuntimeContextLike } from './runtime.js'

interface Asset {
  body: Buffer
  contentType: string
  gzip?: Buffer
}

const STATIC_ASSETS = new Map<string, Asset>([
  ['retrieval-index-status.js', loadAsset('../web/retrieval-index-status.js', 'text/javascript; charset=utf-8')],
  ['citation-navigation.js', loadAsset('../web/citation-navigation.js', 'text/javascript; charset=utf-8')],
  ['recall-workspace.js', loadAsset('../web/recall-workspace.js', 'text/javascript; charset=utf-8')],
  ['obsidian-wiki.js', loadAsset('../web/obsidian-wiki.js', 'text/javascript; charset=utf-8')],
  ['session-dag.js', loadAsset('../web/session-dag.js', 'text/javascript; charset=utf-8')],
  ...['workspace-shell', 'infinite-scroll', 'lazy-resources', 'model-catalog', 'dialogs', 'dialog-steps', 'discard-confirmation', 'select-control', 'document-actions', 'document-sync', 'document-sync-ui', 'writeback-workspace', 'writeback-live', 'worklog-workspace', 'base-groups', 'document-groups'].map(name => [
    `${name}.js`, loadAsset(`../web/${name}.js`, 'text/javascript; charset=utf-8'),
  ] as [string, Asset]),
  ['app.js', loadAsset('../web/app.js', 'text/javascript; charset=utf-8')],
  ['api-client.js', loadAsset('../web/api-client.js', 'text/javascript; charset=utf-8')],
  ['change-review.js', loadAsset('../web/change-review.js', 'text/javascript; charset=utf-8')],
  ['host-theme.js', loadAsset('../web/host-theme.js', 'text/javascript; charset=utf-8')],
  ['markdown-preview.js', loadAsset('../web/markdown-preview.js', 'text/javascript; charset=utf-8')],
  ['note-editor.js', loadAsset('../web/note-editor.js', 'text/javascript; charset=utf-8')],
  ['open-file.js', loadAsset('../web/open-file.js', 'text/javascript; charset=utf-8')],
  ['open-file.css', loadAsset('../web/open-file.css', 'text/css; charset=utf-8')],
  ['open-file-worker.mjs', loadAsset('../web/open-file-worker.mjs', 'text/javascript; charset=utf-8')],
  ['blocknote.js', loadAsset('../web/blocknote.js', 'text/javascript; charset=utf-8')],
  ['blocknote.css', loadAsset('../web/blocknote.css', 'text/css; charset=utf-8')],
  ['note-history.js', loadAsset('../web/note-history.js', 'text/javascript; charset=utf-8')],
  ['note-excerpt.js', loadAsset('../web/note-excerpt.js', 'text/javascript; charset=utf-8')],
  ['ui-primitives.js', loadAsset('../web/ui-primitives.js', 'text/javascript; charset=utf-8')],
  ['design-tokens.css', loadAsset('../web/design-tokens.css', 'text/css; charset=utf-8')],
  ['styles.css', loadAsset('../web/styles.css', 'text/css; charset=utf-8')],
  ['interaction-theme.css', loadAsset('../web/interaction-theme.css', 'text/css; charset=utf-8')],
  ['discard-confirmation.css', loadAsset('../web/discard-confirmation.css', 'text/css; charset=utf-8')],
  ['interact-bridge.js', loadAsset('../web/interact-bridge.js', 'text/javascript; charset=utf-8')],
])
const ASSET_VERSION = assetVersion(STATIC_ASSETS.values())
const INDEX_TEMPLATE = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8')
const INTERACT_TEMPLATE = readFileSync(new URL('../web/interact.html', import.meta.url), 'utf8')

export function registerKnowledgeWeb(
  ctx: RuntimeContextLike,
  webPath: string,
  apiPrefix: string,
  authMode: 'bearer' | 'same-origin' = 'bearer',
  embedToken?: string,
): () => void {
  const webServer = ctx.webServer ?? ctx.get('webServer') as RuntimeContextLike['webServer']
  if (webServer === undefined) throw new Error('exposeWeb requires the DSH webServer service')
  let cachedPrefix: string | undefined
  let cachedStandalone: Buffer | undefined
  let cachedEmbedded: Buffer | undefined
  let cachedInteract: Buffer | undefined
  const renderIndexes = (): { standaloneIndex: Buffer; embeddedIndex: Buffer; interactHtml: Buffer } => {
    const publicBasePath = resolveHostBasePath(ctx)
    if (cachedPrefix === publicBasePath && cachedStandalone && cachedEmbedded && cachedInteract) {
      return { standaloneIndex: cachedStandalone, embeddedIndex: cachedEmbedded, interactHtml: cachedInteract }
    }
    const publicApiPrefix = withBasePath(apiPrefix, publicBasePath)
    const publicWebPath = withBasePath(webPath, publicBasePath)
    const indexTemplate = INDEX_TEMPLATE
      .replaceAll('__DSH_KNOWLEDGE_API_PREFIX__', escapeHtmlAttribute(publicApiPrefix))
      .replaceAll('__DSH_KNOWLEDGE_AUTH_MODE__', escapeHtmlAttribute(authMode))
      .replaceAll('__DSH_KNOWLEDGE_WEB_PATH__', escapeHtmlAttribute(publicWebPath))
      .replaceAll('__DSH_KNOWLEDGE_ASSET_VERSION__', ASSET_VERSION)
    const interactTemplate = INTERACT_TEMPLATE
      .replaceAll('__DSH_KNOWLEDGE_API_PREFIX__', escapeHtmlAttribute(publicApiPrefix))
      .replaceAll('__DSH_KNOWLEDGE_ASSET_VERSION__', ASSET_VERSION)
    cachedPrefix = publicBasePath
    cachedStandalone = Buffer.from(indexTemplate.replaceAll('__DSH_KNOWLEDGE_EMBED_MODE__', 'standalone'))
    cachedEmbedded = Buffer.from(indexTemplate.replaceAll('__DSH_KNOWLEDGE_EMBED_MODE__', 'embedded'))
    cachedInteract = Buffer.from(interactTemplate)
    return { standaloneIndex: cachedStandalone, embeddedIndex: cachedEmbedded, interactHtml: cachedInteract }
  }
  return webServer.register({
    kind: 'prefix',
    path: webPath,
    handler: (req, res) => {
      const { standaloneIndex, embeddedIndex, interactHtml } = renderIndexes()
      serveWeb(req, res, webPath, standaloneIndex, embeddedIndex, interactHtml, embedToken)
    },
  })
}

function serveWeb(
  req: IncomingMessage,
  res: ServerResponse,
  webPath: string,
  standaloneIndex: Buffer,
  embeddedIndex: Buffer,
  interactHtml: Buffer,
  embedToken?: string,
): void {
  const method = req.method ?? 'GET'
  if (method !== 'GET' && method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD', ...securityHeaders() })
    res.end()
    return
  }
  const pathname = new URL(req.url ?? '/', 'http://knowledge.local').pathname
  const relative = pathname.slice(webPath.length).replace(/^\/+|\/+$/g, '')
  if (relative === 'interact' || relative === 'interact.html') {
    const policy = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; style-src-attr 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob:; frame-src 'self' blob: data:; connect-src 'self' blob:; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'"
    res.writeHead(200, {
      'content-security-policy': policy,
      'x-frame-options': 'SAMEORIGIN',
      'x-content-type-options': 'nosniff',
      'content-type': 'text/html; charset=utf-8',
      'content-length': interactHtml.byteLength,
      'cache-control': 'no-store',
    })
    res.end(method === 'HEAD' ? undefined : interactHtml)
    return
  }
  if (relative.length === 0 || relative.startsWith('cite/')) {
    const embedded = embedToken !== undefined && hasValidEmbedToken(req.url, embedToken)
    sendAsset(res, method, { body: embedded ? embeddedIndex : standaloneIndex, contentType: 'text/html; charset=utf-8' }, embedded)
    return
  }
  const asset = STATIC_ASSETS.get(relative)
  if (asset === undefined) {
    res.writeHead(404, securityHeaders())
    res.end()
    return
  }
  sendAsset(res, method, asset, false, req.headers['accept-encoding'])
}

function sendAsset(res: ServerResponse, method: string, asset: Asset, embedded = false, acceptEncoding = ''): void {
  const gzipAllowed = acceptEncoding.split(',').some(part => /^gzip\s*(?:;\s*q\s*=\s*(?:1(?:\.0*)?|0\.\d*[1-9]\d*))?\s*$/i.test(part.trim()))
  const compressed = gzipAllowed && asset.gzip !== undefined
  const body = compressed ? asset.gzip! : asset.body
  res.writeHead(200, {
    ...securityHeaders(embedded),
    'content-type': asset.contentType,
    'content-length': body.byteLength,
    vary: 'Accept-Encoding',
    ...(compressed ? { 'content-encoding': 'gzip' } : {}),
    'cache-control': asset.contentType.startsWith('text/html') ? 'no-store' : 'public, max-age=31536000, immutable',
  })
  res.end(method === 'HEAD' ? undefined : body)
}

function securityHeaders(embedded = false): Record<string, string> {
  // BlockNote and its Mantine controls set inline style properties while
  // mounting; without style-src 'unsafe-inline' the editor renders unstyled.
  const policy = "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline'; style-src-attr 'unsafe-inline'; img-src 'self' data: blob:; frame-src blob:; connect-src 'self' blob:; worker-src 'self' blob:; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'"
  return {
    'content-security-policy': embedded ? policy : `${policy}; frame-ancestors 'self'`,
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    ...embedded ? {} : { 'x-frame-options': 'SAMEORIGIN' },
    'cross-origin-opener-policy': 'same-origin',
  }
}

function hasValidEmbedToken(rawUrl: string | undefined, expected: string): boolean {
  const supplied = new URL(rawUrl ?? '/', 'http://knowledge.local').searchParams.get('embed')
  if (supplied === null) return false
  const suppliedBytes = Buffer.from(supplied)
  const expectedBytes = Buffer.from(expected)
  return suppliedBytes.byteLength === expectedBytes.byteLength && timingSafeEqual(suppliedBytes, expectedBytes)
}

function loadAsset(path: string, contentType: string): Asset {
  const body = readFileSync(new URL(path, import.meta.url))
  const gzip = body.length >= 1024 ? gzipSync(body) : undefined
  return { body, contentType, ...(gzip && gzip.length < body.length ? { gzip } : {}) }
}

function assetVersion(assets: Iterable<Asset>): string {
  const hash = createHash('sha256')
  for (const asset of assets) hash.update(asset.body)
  return hash.digest('hex').slice(0, 12)
}

function escapeHtmlAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}
