/**
 * BlockNote bundled into the plugin client (no network at runtime).
 *
 * This is the deterministic path: the three BlockNote packages ship inside
 * `lib/client.js` and share the host's React, so no second dispatcher can
 * appear. React/ReactDOM resolve to the plugin's externals.
 */
import { createRoot } from 'react-dom/client'
import { useEffect } from 'react'
import { BlockNoteView } from '@blocknote/mantine'
import { useCreateBlockNote } from '@blocknote/react'
import mantineCss from '@blocknote/mantine/style.css'
import { createElement } from 'react'
import { fallbackPlainTaskLists, prepareMarkdownForBlockNote } from './blocknote-markdown.js'

export interface BlockNoteLocalOptions {
  host: HTMLElement
  markdown: string
  label: string
  dark: boolean
  onChange(markdown: string): void
  onReady?(): void
  onError?(message: string): void
}

export interface BlockNoteLocalHandle {
  getMarkdown(): string | undefined
  focus(): void
  /** Replace the document without remounting the editor. */
  setMarkdown(markdown: string): Promise<void>
  /** True when the mounted canvas accepts keyboard input. */
  probeEditable(): boolean
  destroy(): void
}

/** Focus the canvas and report whether the browser put the caret inside it. */
function probeEditable(host: HTMLElement): boolean {
  const surface = host.querySelector<HTMLElement>('[contenteditable="true"]')
  if (surface === null) return false
  surface.focus()
  const active = document.activeElement
  return active !== null && (active === surface || surface.contains(active))
}

const STYLE_ID = 'dsh-knowledge-blocknote-local-style'

function ensureStyles(): void {
  if (document.getElementById(STYLE_ID) !== null) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = mantineCss
  document.head.append(style)
}

async function parseMarkdownBlocks<T>(editor: { tryParseMarkdownToBlocks(markdown: string): Promise<T> }, markdown: string): Promise<T> {
  const prepared = prepareMarkdownForBlockNote(markdown)
  try {
    return await editor.tryParseMarkdownToBlocks(prepared)
  } catch (error) {
    // 兜底：如果仍有无法解析的任务列表结构，去掉复选框标记按普通列表导入，
    // 避免整个编辑器空白或报错。
    try { return await editor.tryParseMarkdownToBlocks(fallbackPlainTaskLists(prepared)) } catch { throw error }
  }
}

/** Mount the bundled BlockNote editor; resolves after the first parse. */
export async function mountBlockNoteLocal(options: BlockNoteLocalOptions): Promise<BlockNoteLocalHandle> {
  ensureStyles()
  let latest: string | undefined
  let serializing = false
  let pendingLoad: ((markdown: string) => Promise<void>) | undefined
  let openError: ((message: string) => void) | undefined

  function Island(): ReturnType<typeof createElement> {
    const editor = useCreateBlockNote()
    useEffect(() => {
      let cancelled = false
      void (async () => {
        try {
          if (options.markdown.trim().length > 0) {
            const blocks = await parseMarkdownBlocks(editor, options.markdown)
            if (cancelled) return
            editor.replaceBlocks(editor.document, blocks)
          }
          latest = await editor.blocksToMarkdownLossy(editor.document)
          if (!cancelled) options.onReady?.()
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (!cancelled) openError?.(message)
        }
      })()
      const off = editor.onChange(() => {
        if (serializing) return
        serializing = true
        void editor.blocksToMarkdownLossy(editor.document)
          .then(markdown => {
            serializing = false
            if (markdown === latest) return
            latest = markdown
            options.onChange(markdown)
          })
          .catch(() => { serializing = false })
      })
      return () => { cancelled = true; off?.() }
    }, [editor])
    pendingLoad = async (markdown: string) => {
      const blocks = markdown.trim().length === 0 ? [] : await parseMarkdownBlocks(editor, markdown)
      editor.replaceBlocks(editor.document, blocks)
      latest = markdown
    }
    const View = BlockNoteView as unknown as (props: Record<string, unknown>) => ReturnType<typeof createElement>
    return (createElement as (type: unknown, props: Record<string, unknown>) => ReturnType<typeof createElement>)(View, {
      editor,
      theme: options.dark ? 'dark' : 'light',
      'aria-label': options.label,
      className: 'dsh-knowledge-blocknote-surface',
    })
  }

  openError = options.onError
  const container = document.createElement('div')
  container.className = 'dsh-knowledge-blocknote-host'
  options.host.append(container)
  const root = createRoot(container)
  const Root = Island as unknown as (props: Record<string, never>) => ReturnType<typeof createElement>
  root.render((createElement as (type: unknown, props: Record<string, never>) => ReturnType<typeof createElement>)(Root, {}))

  return {
    getMarkdown: () => latest,
    focus: () => { container.querySelector<HTMLElement>('[contenteditable="true"]')?.focus() },
    probeEditable: () => probeEditable(container),
    async setMarkdown(markdown: string) {
      latest = markdown
      await pendingLoad?.(markdown)
    },
    destroy: () => {
      try { root.unmount() } catch { /* already unmounted */ }
      container.remove()
      options.host.replaceChildren()
    },
  }
}
