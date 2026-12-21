/**
 * DSH 子路径（publicUrl）前缀工具：
 * 当 DSH 通过反向代理子路径（如 https://host/moma-3/，nginx 剥离 /moma-3 后转发给 DSH）对外暴露时：
 *  - 服务端向 webServer 注册路由仍使用去前缀的内部路径（如 /knowledge-control/v1/connection）；
 *  - 服务端返回给浏览器的路径（managementPath、管理页 HTML 中的 meta 与静态资源路径）需补上子路径前缀；
 *  - 浏览器端发起的所有 /knowledge* 请求统一通过 withBrowserBasePath 自动补上前缀（根路径部署时为 ''，完全无感）。
 */

/** 将完整 URL 或路径规范化为子路径前缀：根路径返回 ''，非根路径返回 '/moma-3'（有前导 /、无尾随 /）。 */
export function normalizeBasePath(raw?: string | null): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed === '/') return ''
  let pathname = trimmed
  if (/^https?:\/\//iu.test(trimmed)) {
    try {
      pathname = new URL(trimmed).pathname
    } catch {
      return ''
    }
  }
  const cleaned = `/${pathname.replace(/^\/+|\/+$/gu, '')}`
  return cleaned === '/' ? '' : cleaned
}

/** 幂等地为绝对站内路径补上子路径前缀（已带相同前缀、协议相对 // 或外部 URL 均原样返回）。 */
export function withBasePath(path: string, basePath: string): string {
  const prefix = normalizeBasePath(basePath)
  if (prefix.length === 0) return path
  if (!path.startsWith('/') || path.startsWith('//')) return path
  if (path === prefix || path.startsWith(`${prefix}/`) || path.startsWith(`${prefix}?`) || path.startsWith(`${prefix}#`)) {
    return path
  }
  return `${prefix}${path}`
}

/** 服务端从 DSH 运行时（webApp.getAdvertisedUrl / 环境变量）解析对外暴露的子路径前缀。 */
export function resolveHostBasePath(ctx?: { get?(name: string): unknown }): string {
  try {
    const webApp = ctx?.get?.('webApp') as { getAdvertisedUrl?: () => string; publicUrl?: string } | undefined
    const advertised = typeof webApp?.getAdvertisedUrl === 'function'
      ? webApp.getAdvertisedUrl()
      : webApp?.publicUrl
    const fromWebApp = normalizeBasePath(advertised)
    if (fromWebApp.length > 0) return fromWebApp
  } catch { /* ignore */ }
  const envUrl = process.env.DSH_PUBLIC_URL ?? process.env.DSH_WEB_PUBLIC_URL ?? process.env.PUBLIC_URL
  return normalizeBasePath(envUrl)
}

/** 浏览器端自动探测当前 DSH 站点子路径前缀（支持 meta、__DSH_BOOT__、document.baseURI、<base>、相对脚本路径与 location.pathname）。 */
export function detectBrowserBasePath(): string {
  if (typeof globalThis === 'undefined' || typeof (globalThis as { document?: unknown }).document === 'undefined') {
    return ''
  }
  const doc = (globalThis as unknown as { document: Document }).document
  const win = globalThis as unknown as {
    __DSH_BOOT__?: { publicUrl?: string; basePath?: string; baseUrl?: string; rootPath?: string }
    DSH_BOOT?: { publicUrl?: string; basePath?: string; baseUrl?: string; rootPath?: string }
    location?: { pathname?: string; origin?: string; href?: string }
  }

  // 1) 管理页自身注入的 meta[name="dsh-knowledge-web"]（如 /moma-3/knowledge -> /moma-3）
  const webMeta = doc.querySelector?.('meta[name="dsh-knowledge-web"]')?.getAttribute('content')
  if (typeof webMeta === 'string' && webMeta.trim().length > 0) {
    const idx = webMeta.lastIndexOf('/knowledge')
    if (idx > 0) return normalizeBasePath(webMeta.slice(0, idx))
  }

  // 2) DSH 主壳注入的 window.__DSH_BOOT__（兼容 window.DSH_BOOT）
  for (const boot of [win.__DSH_BOOT__, win.DSH_BOOT]) {
    if (boot && typeof boot === 'object') {
      for (const candidate of [boot.basePath, boot.rootPath, boot.baseUrl, boot.publicUrl]) {
        const p = normalizeBasePath(candidate)
        if (p.length > 0) return p
      }
    }
  }

  // 3) <base href="...">
  const baseRef = doc.baseURI || win.location?.href || win.location?.origin || 'http://localhost/'
  const baseHref = doc.querySelector?.('base[href]')?.getAttribute('href')
  if (typeof baseHref === 'string' && baseHref.trim().length > 0) {
    try {
      const resolved = new URL(baseHref, baseRef)
      const p = normalizeBasePath(resolved.pathname)
      if (p.length > 0) return p
    } catch { /* ignore */ }
  }

  // 4) 从已加载脚本 URL 提取子路径（使用 document.baseURI 解析相对路径，保留 /moma-3/ 前缀）
  const scripts = doc.querySelectorAll?.('script[src]')
  if (scripts) {
    for (const node of Array.from(scripts)) {
      const src = node.getAttribute('src')
      if (!src) continue
      try {
        const u = new URL(src, baseRef)
        const marker = u.pathname.match(/^(.*?)\/(?:plugins|assets)\//u)
        if (marker?.[1]) {
          const p = normalizeBasePath(marker[1])
          if (p.length > 0) return p
        }
      } catch { /* ignore */ }
    }
  }

  // 5) 兜底：若当前地址在 <prefix>/knowledge... 下
  const pathname = win.location?.pathname ?? ''
  const kbMatch = pathname.match(/^(.*?)\/knowledge(?:\/|$)/u)
  if (kbMatch?.[1]) return normalizeBasePath(kbMatch[1])

  // 6) 最后兜底：从 document.baseURI 的目录部分识别子路径（如 https://host/moma-3/ -> /moma-3）
  try {
    const dirPath = new URL('./', baseRef).pathname
    const p = normalizeBasePath(dirPath)
    if (p.length > 0 && !p.startsWith('/sessions') && !p.startsWith('/settings') && !p.startsWith('/plugins')) {
      return p
    }
  } catch { /* ignore */ }

  return ''
}

/** 浏览器端便捷封装：为任意 /knowledge* 路径自动补上当前 DSH 子路径前缀。 */
export function withBrowserBasePath(path: string): string {
  return withBasePath(path, detectBrowserBasePath())
}
