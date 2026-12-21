/**
 * BlockNote loaded from a public ESM CDN instead of the plugin bundle.
 *
 * The rich text editor is a self-contained React island: it mounts its own
 * React root from the CDN, so it never shares a React instance with the DSH
 * client bundle (bundling both produced a duplicate dispatcher). The CDN pins
 * React once for every BlockNote package so hooks stay on one copy.
 */
import { fallbackPlainTaskLists, prepareMarkdownForBlockNote } from './blocknote-markdown.js'

export interface BlockNoteCdnOptions {
  host: HTMLElement
  markdown: string
  label: string
  dark: boolean
  onChange(markdown: string): void
  onReady?(): void
  onError?(message: string): void
}

export interface BlockNoteCdnHandle {
  /** Serialized Markdown of the current document, or undefined while loading. */
  getMarkdown(): string | undefined
  focus(): void
  /** Replace the document without remounting the editor. */
  setMarkdown(markdown: string): Promise<void>
  /** True when the mounted canvas accepts keyboard input. */
  probeEditable(): boolean
  destroy(): void
}

const VERSION = '0.31.3'
const REACT = '18.3.1'
const DEPENDENCIES = `deps=react@${REACT},react-dom@${REACT}`
const BASE = 'https://esm.sh'
const STYLE_ID = 'dsh-knowledge-blocknote-cdn-style'

interface BlockNoteModules {
  React: typeof import('react')
  createRoot: typeof import('react-dom/client').createRoot
  useCreateBlockNote: (options?: Record<string, unknown>) => BlockNoteEditorLike
  BlockNoteView: (props: Record<string, unknown>) => React.ReactElement | null
}

interface BlockNoteEditorLike {
  document: unknown[]
  replaceBlocks: (remove: unknown[], insert: unknown[]) => unknown
  tryParseMarkdownToBlocks: (markdown: string) => Promise<unknown[]>
  blocksToMarkdownLossy: (blocks?: unknown[]) => Promise<string>
  onChange: (callback: () => void) => () => void
  focus: () => void
}

/** Focus the canvas and report whether the browser put the caret inside it. */
function probeEditable(host: HTMLElement): boolean {
  const surface = host.querySelector<HTMLElement>('[contenteditable="true"]')
  if (surface === null) return false
  surface.focus()
  const active = document.activeElement
  return active !== null && (active === surface || surface.contains(active))
}

let modulesPromise: Promise<BlockNoteModules> | undefined

function ensureStyles(): void {
  if (document.getElementById(STYLE_ID) !== null) return
  const link = document.createElement('link')
  link.id = STYLE_ID
  link.rel = 'stylesheet'
  link.href = `${BASE}/@blocknote/mantine@${VERSION}/style.css`
  document.head.append(link)
}

async function loadModules(): Promise<BlockNoteModules> {
  modulesPromise ??= (async () => {
    ensureStyles()
    // One shared pin for React and ReactDOM, so the esm.sh resolver hands
    // BlockNote, the view and our own root the exact same React instance
    // (`?deps=` alone still let the view resolve its own core copy).
    const pin = 'pin=v1'
    const reactUrl = `${BASE}/react@${REACT}?${pin}`
    const viewUrl = `${BASE}/@blocknote/mantine@${VERSION}?${DEPENDENCIES}&${pin}`
    const editorUrl = `${BASE}/@blocknote/react@${VERSION}?${DEPENDENCIES}&${pin}`
    const load = (specifier: string): Promise<Record<string, unknown>> =>
      import(/* keep the CDN request out of bundling */ specifier) as Promise<Record<string, unknown>>
    const [react, viewModule, editorModule, client] = await Promise.all([
      load(reactUrl),
      load(viewUrl),
      load(editorUrl),
      load(`${BASE}/react-dom@${REACT}/client?${DEPENDENCIES}&${pin}`),
    ])
    const view = viewModule.BlockNoteView === undefined ? editorModule : viewModule
    const useCreateBlockNote = editorModule.useCreateBlockNote
    const BlockNoteView = view.BlockNoteView
    const createRoot = client.createRoot
    if (typeof useCreateBlockNote !== 'function' || typeof BlockNoteView !== 'function' || typeof createRoot !== 'function') {
      throw new Error('BlockNote CDN 返回的模块缺少编辑器入口')
    }
    return {
      React: react as unknown as BlockNoteModules['React'],
      createRoot: createRoot as BlockNoteModules['createRoot'],
      useCreateBlockNote: useCreateBlockNote as BlockNoteModules['useCreateBlockNote'],
      BlockNoteView: BlockNoteView as BlockNoteModules['BlockNoteView'],
    }
  })()
  return modulesPromise
}

/** Mount BlockNote into `host`; resolves once the document is parsed. */
export async function mountBlockNoteCdn(options: BlockNoteCdnOptions): Promise<BlockNoteCdnHandle> {
  const modules = await loadModules()
  const { React } = modules
  const h = React.createElement
  let latest: string | undefined
  let serializing = false
  let pendingLoad: ((markdown: string) => Promise<void>) | undefined
  async function parseMarkdown(editor: BlockNoteEditorLike, markdown: string): Promise<unknown[]> {
    const prepared = prepareMarkdownForBlockNote(markdown)
    try {
      return await editor.tryParseMarkdownToBlocks(prepared)
    } catch (error) {
      try { return await editor.tryParseMarkdownToBlocks(fallbackPlainTaskLists(prepared)) } catch { throw error }
    }
  }

  function Island(): React.ReactElement {
    const editor = modules.useCreateBlockNote()
    React.useEffect(() => {
      let cancelled = false
      void (async () => {
        try {
          if (options.markdown.trim().length > 0) {
            const blocks = await parseMarkdown(editor, options.markdown)
            if (cancelled) return
            editor.replaceBlocks(editor.document, blocks)
          }
          latest = await editor.blocksToMarkdownLossy(editor.document)
          if (cancelled) return
          options.onReady?.()
        } catch (error) {
          if (!cancelled) options.onError?.(error instanceof Error ? error.message : String(error))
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
      pendingLoad = async (markdown: string) => {
        const blocks = markdown.trim().length === 0 ? [] : await parseMarkdown(editor, markdown)
        editor.replaceBlocks(editor.document, blocks)
        latest = markdown
      }
      return () => { cancelled = true; off() }
    }, [editor])
    return h(modules.BlockNoteView as unknown as React.FunctionComponent<Record<string, unknown>>, {
      editor,
      theme: options.dark ? 'dark' : 'light',
      'aria-label': options.label,
      className: 'dsh-knowledge-blocknote-surface',
    })
  }

  const root = modules.createRoot(options.host)
  root.render(h(Island as unknown as React.FunctionComponent<Record<string, never>>, {}))

  return {
    getMarkdown: () => latest,
    focus: () => { options.host.querySelector<HTMLElement>('[contenteditable="true"]')?.focus() },
    probeEditable: () => probeEditable(options.host),
    async setMarkdown(markdown: string) {
      latest = markdown
      await pendingLoad?.(markdown)
    },
    destroy: () => {
      try { root.unmount() } catch { /* already unmounted */ }
      options.host.replaceChildren()
    },
  }
}
