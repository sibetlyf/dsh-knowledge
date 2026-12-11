/**
 * One entry point for the rich text canvas.
 *
 * The CDN copy is tried first because it keeps `lib/client.js` small and lets
 * the upstream editor update independently. A CDN mount is only accepted when
 * it actually paints and takes the caret: a canvas that renders but cannot be
 * typed into is worse than a slower engine, so it falls through to the bundled
 * BlockNote. The Tiptap editor in `web-note-editor.ts` stays the last resort so
 * a document is never uneditable.
 */
import { mountBlockNoteLocal } from './blocknote-local.js'
import { mountBlockNoteCdn } from './blocknote-cdn.js'

export type RichTextEngine = 'blocknote-cdn' | 'blocknote' | 'tiptap'

export interface RichTextMountOptions {
  host: HTMLElement
  markdown: string
  label: string
  dark: boolean
  /** `cdn` prefers the remote copy; `bundled` skips it. */
  prefer: 'cdn' | 'bundled'
  onChange(markdown: string): void
  onReady(engine: RichTextEngine): void
  onNotice(message: string): void
}

export interface RichTextHandle {
  /** Swap the visible document without remounting the editor; no-op when unsupported. */
  setMarkdown(markdown: string): Promise<void>
  destroy(): void
}

/** Wait until the canvas both exists and keeps the caret after a focus attempt. */
async function readyForInput(
  host: HTMLElement,
  probe: (() => boolean) | undefined,
  signal: { cancelled: boolean },
  timeoutMs: number,
): Promise<boolean> {
  const started = Date.now()
  while (!signal.cancelled && Date.now() - started < timeoutMs) {
    if (host.querySelector('[contenteditable="true"]') !== null && (probe === undefined || probe())) return true
    await new Promise(resolve => setTimeout(resolve, 150))
  }
  return false
}

function hintCdn(): void {
  if (document.getElementById('dsh-knowledge-esm-preconnect') !== null) return
  const base = 'https://esm.sh'
  const pin = 'pin=v1'
  const deps = 'deps=react@18.3.1,react-dom@18.3.1'
  const urls = [
    `${base}/react@18.3.1?${pin}`,
    `${base}/react-dom@18.3.1?${pin}&${deps}`,
    `${base}/@blocknote/mantine@0.31.3?${pin}&${deps}`,
    `${base}/@blocknote/react@0.31.3?${pin}&${deps}`,
    `${base}/react-dom@18.3.1/client?${pin}&${deps}`,
  ]
  const preconnect = document.createElement('link')
  preconnect.id = 'dsh-knowledge-esm-preconnect'
  preconnect.rel = 'preconnect'
  preconnect.href = base
  preconnect.crossOrigin = 'anonymous'
  document.head.append(preconnect)
  for (const [index, href] of urls.entries()) {
    const preload = document.createElement('link')
    preload.id = `dsh-knowledge-esm-preload-${index}`
    preload.rel = 'modulepreload'
    preload.href = href
    preload.crossOrigin = 'anonymous'
    document.head.append(preload)
  }
  const style = document.createElement('link')
  style.id = 'dsh-knowledge-esm-style'
  style.rel = 'stylesheet'
  style.href = `${base}/@blocknote/mantine@0.31.3/style.css`
  document.head.append(style)
}

/** Warm the CDN cache before the user opens a document. */
export function prewarmRichText(): void {
  hintCdn()
}

export async function mountRichText(options: RichTextMountOptions): Promise<RichTextHandle> {
  hintCdn()
  const signal = { cancelled: false }
  let handle: { destroy(): void } | undefined

  if (options.prefer === 'cdn') {
    const cdn = mountBlockNoteCdn({
      host: options.host,
      markdown: options.markdown,
      label: options.label,
      dark: options.dark,
      onChange: options.onChange,
      onError(message) { options.onNotice(`BlockNote CDN：${message}`) },
    })
    try {
      const mounted = await cdn
      handle = mounted
      if (await readyForInput(options.host, () => mounted.probeEditable(), signal, 3500)) {
        options.onReady('blocknote-cdn')
        return {
          setMarkdown: markdown => mounted.setMarkdown(markdown),
          destroy: () => { signal.cancelled = true; handle?.destroy() },
        }
      }
      mounted.destroy()
      handle = undefined
      options.onNotice('BlockNote CDN 画布不能输入，已切换到插件内置的 BlockNote。')
    } catch (error) {
      handle?.destroy()
      handle = undefined
      options.onNotice(`BlockNote CDN 加载失败，已切换到插件内置的 BlockNote：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  if (signal.cancelled) return { setMarkdown: async () => {}, destroy: () => {} }
  options.host.replaceChildren()

  const local = await mountBlockNoteLocal({
    host: options.host,
    markdown: options.markdown,
    label: options.label,
    dark: options.dark,
    onChange: options.onChange,
    onReady() { options.onReady('blocknote') },
    onError(message) { options.onNotice(`BlockNote：${message}`) },
  })
  handle = local
  return {
    setMarkdown: markdown => local.setMarkdown(markdown),
    destroy: () => { signal.cancelled = true; handle?.destroy() },
  }
}
