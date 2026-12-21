import test from 'node:test'
import assert from 'node:assert/strict'
import { detectBrowserBasePath, normalizeBasePath, resolveHostBasePath, withBasePath } from '../lib/base-path.js'
import { registerKnowledgeControl } from '../lib/control.js'
import { registerKnowledgeWeb } from '../lib/web.js'

test('detectBrowserBasePath: 在 DSH 主页面 /moma-3/ 下通过 __DSH_BOOT__、相对脚本路径与 document.baseURI 正确识别子路径', () => {
  const prevDoc = globalThis.document
  const prevLoc = globalThis.location
  const prevBoot = globalThis.__DSH_BOOT__
  try {
    // 1) 通过相对脚本路径 ./assets/index.js + document.baseURI = https://proxy.example.com/moma-3/
    globalThis.__DSH_BOOT__ = undefined
    globalThis.location = { origin: 'https://proxy.example.com', pathname: '/moma-3/', href: 'https://proxy.example.com/moma-3/' }
    globalThis.document = {
      baseURI: 'https://proxy.example.com/moma-3/',
      querySelector: () => null,
      querySelectorAll: () => [{ getAttribute: () => './assets/app.js' }],
    }
    assert.equal(detectBrowserBasePath(), '/moma-3')

    // 2) 通过 window.__DSH_BOOT__.publicUrl
    globalThis.__DSH_BOOT__ = { publicUrl: 'https://proxy.example.com/moma-3/' }
    globalThis.document = {
      baseURI: 'https://proxy.example.com/',
      querySelector: () => null,
      querySelectorAll: () => [],
    }
    assert.equal(detectBrowserBasePath(), '/moma-3')

    // 3) 根路径部署返回 ''
    globalThis.__DSH_BOOT__ = undefined
    globalThis.location = { origin: 'http://127.0.0.1:3080', pathname: '/', href: 'http://127.0.0.1:3080/' }
    globalThis.document = {
      baseURI: 'http://127.0.0.1:3080/',
      querySelector: () => null,
      querySelectorAll: () => [{ getAttribute: () => './assets/app.js' }],
    }
    assert.equal(detectBrowserBasePath(), '')
  } finally {
    globalThis.document = prevDoc
    globalThis.location = prevLoc
    globalThis.__DSH_BOOT__ = prevBoot
  }
})

test('normalizeBasePath 与 withBasePath: 正确处理子路径、完整 URL 与幂等防重', () => {
  assert.equal(normalizeBasePath(''), '')
  assert.equal(normalizeBasePath('/'), '')
  assert.equal(normalizeBasePath('https://example.com/'), '')
  assert.equal(normalizeBasePath('/moma-3/'), '/moma-3')
  assert.equal(normalizeBasePath('https://example.com/moma-3/'), '/moma-3')
  assert.equal(normalizeBasePath('https://example.com/a/b/'), '/a/b')

  assert.equal(withBasePath('/knowledge-control/v1/connection', '/moma-3'), '/moma-3/knowledge-control/v1/connection')
  assert.equal(withBasePath('/moma-3/knowledge-control/v1/connection', '/moma-3'), '/moma-3/knowledge-control/v1/connection')
  assert.equal(withBasePath('/knowledge-control/v1/connection', ''), '/knowledge-control/v1/connection')
  assert.equal(withBasePath('//cdn.example.com/a.js', '/moma-3'), '//cdn.example.com/a.js')
  assert.equal(withBasePath('https://other.com/x', '/moma-3'), 'https://other.com/x')
})

test('resolveHostBasePath + registerKnowledgeControl + registerKnowledgeWeb: publicUrl 子路径全链路注入', async () => {
  const registered = []
  const ctx = {
    get(name) {
      if (name === 'webApp') return { getAdvertisedUrl: () => 'https://proxy.example.com/moma-3/' }
      if (name === 'webServer') return this.webServer
      return undefined
    },
    webServer: {
      register(route) {
        registered.push(route)
        return () => {}
      },
    },
  }

  assert.equal(resolveHostBasePath(ctx), '/moma-3')

  registerKnowledgeControl(ctx, {
    current: () => ({ backend: 'local', remoteTimeoutMs: 10_000 }),
    canSwitchRemote: true,
    writable: true,
    managementAvailable: true,
    managementPath: '/knowledge?embed=tok123',
    update: async () => ({ backend: 'local', remoteTimeoutMs: 10_000 }),
  })
  const controlRoute = registered.find(r => r.path === '/knowledge-control/v1/connection')
  assert.ok(controlRoute, '服务端应仍注册剥离前缀后的内部路径')

  let statusCode = 0
  let rawBody = ''
  await controlRoute.handler(
    { method: 'GET', headers: {}, url: '/knowledge-control/v1/connection' },
    {
      writeHead(code) { statusCode = code },
      end(chunk) { rawBody = String(chunk ?? '') },
    },
  )
  assert.equal(statusCode, 200)
  const payload = JSON.parse(rawBody)
  assert.equal(payload.managementPath, '/moma-3/knowledge?embed=tok123')

  registerKnowledgeWeb(ctx, '/knowledge', '/knowledge-local/v1', 'same-origin', 'tok123')
  const webRoute = registered.find(r => r.path === '/knowledge')
  assert.ok(webRoute, '管理页应仍注册剥离前缀后的 /knowledge')

  let html = ''
  webRoute.handler(
    { method: 'GET', headers: {}, url: '/knowledge?embed=tok123' },
    {
      writeHead() {},
      end(chunk) { html = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? '') },
    },
  )
  assert.match(html, /<meta name="dsh-knowledge-api" content="\/moma-3\/knowledge-local\/v1">/)
  assert.match(html, /<meta name="dsh-knowledge-web" content="\/moma-3\/knowledge">/)
  assert.match(html, /src="\/moma-3\/knowledge\/app\.js\?v=/)
})
