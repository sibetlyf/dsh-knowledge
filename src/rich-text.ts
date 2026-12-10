/**
 * One entry point for the rich text canvas.
 *
 * The CDN copy is tried first because it keeps `lib/client.js` small and lets
 * the upstream editor update independently. If the CDN cannot deliver a usable
 * editor (offline, blocked, or a blank mount), the bundled copy takes over; the
 * Tiptap editor in `web-note-editor.ts` remains the last resort so a document
 * is never uneditable.
 */
import { mountBlockNoteLocal } from './blocknote-local.js'
import { mountBlockNoteCdn } from './blocknote-cdn.js'

export interface RichTextMountOptions {
  host: HTMLElement
  markdown: string
  label: string
  dark: boolean
  onChange(markdown: string): void
  onReady(engine: 'blocknote-cdn' | 'blocknote'): void
  onNotice(message: string): void
}

export interface RichTextHandle {
  destroy(): void
}

/** A mount is only usable when the editor actually painted an editable body. */
async function cdnPainted(host: HTMLElement, signal: { cancelled: boolean }, timeoutMs: number): Promise<boolean> {
  const started = Date.now()
  while (!signal.cancelled && Date.now() - started < timeoutMs) {
    if (host.querySelector('[contenteditable="true"]') !== null) return true
    await new Promise(resolve => setTimeout(resolve, 120))
  }
  return false
}

export async function mountRichText(options: RichTextMountOptions): Promise<RichTextHandle> {
  const signal = { cancelled: false }
  let handle: { destroy(): void } | undefined

  const cdn = mountBlockNoteCdn({
    host: options.host,
    markdown: options.markdown,
    label: options.label,
    dark: options.dark,
    onChange: options.onChange,
    onError(message) { options.onNotice(`BlockNote CDN：${message}`) },
  })
  try {
    handle = await cdn
    if (await cdnPainted(options.host, signal, 6000)) {
      options.onReady('blocknote-cdn')
      return {
        destroy: () => { signal.cancelled = true; handle?.destroy() },
      }
    }
    handle.destroy()
    options.onNotice('BlockNote CDN 没有渲染出编辑区，已切换到插件内置的 BlockNote。')
  } catch (error) {
    handle?.destroy()
    options.onNotice(`BlockNote CDN 加载失败，已切换到插件内置的 BlockNote：${error instanceof Error ? error.message : String(error)}`)
  }

  if (signal.cancelled) return { destroy: () => {} }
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
    destroy: () => { signal.cancelled = true; handle?.destroy() },
  }
}
