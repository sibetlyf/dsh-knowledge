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

export async function mountRichText(options: RichTextMountOptions): Promise<RichTextHandle> {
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
      if (await readyForInput(options.host, () => mounted.probeEditable(), signal, 6000)) {
        options.onReady('blocknote-cdn')
        return { destroy: () => { signal.cancelled = true; handle?.destroy() } }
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
  return { destroy: () => { signal.cancelled = true; handle?.destroy() } }
}
