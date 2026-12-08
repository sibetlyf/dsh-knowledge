import { Editor, isNodeSelection, type EditorOptions, type JSONContent } from '@tiptap/core'
import Document from '@tiptap/extension-document'
import Image from '@tiptap/extension-image'
import Paragraph from '@tiptap/extension-paragraph'
import { TableKit } from '@tiptap/extension-table'
import TaskItem from '@tiptap/extension-task-item'
import TaskList from '@tiptap/extension-task-list'
import Text from '@tiptap/extension-text'
import { Placeholder, UndoRedo } from '@tiptap/extensions'
import { Markdown } from '@tiptap/markdown'
import StarterKit from '@tiptap/starter-kit'
import { createNoteEditorChrome, type NoteEditorChrome } from './web-note-editor-chrome.js'
import { NoteSearch } from './web-note-editor-search.js'

/** Selecting text must never turn into an accidental move/copy gesture.
 * Clipboard input and incoming drops retain the editor's normal handling.
 * Shared by Markdown and plain-text documents, including knowledge documents.
 */
const bodyEditorEvents: NonNullable<EditorOptions['editorProps']['handleDOMEvents']> = {
  dragstart: (view, event) => {
    if (view.state.selection.empty || isNodeSelection(view.state.selection)) return false
    event.preventDefault()
    return true
  },
}

export interface MarkdownEditorOptions {
  host: HTMLElement
  frame?: HTMLElement
  scrollHost?: HTMLElement
  outlineHost?: HTMLElement
  findButton?: HTMLButtonElement | null
  outlineButton?: HTMLButtonElement | null
  markdown: string
  label: string
  onChange(markdown: string): void
  onSave(): void
  onExcerpt?(text: string): void
  onOpenNote?(id: string): void
}

export interface MarkdownEditorHandle {
  getMarkdown(): string
  focus(): void
  insertMarkdown(markdown: string): void
  openFind(): void
  toggleOutline(): void
  destroy(): void
}

export interface PlainTextEditorOptions {
  host: HTMLElement
  text: string
  label: string
  onChange(text: string): void
  onSave(): void
}

export interface PlainTextEditorHandle {
  focus(): void
  destroy(): void
}

/**
 * Mount a Markdown-native rich text editor into the notes workspace.
 *
 * The management application owns loading and persistence. This module owns
 * only Markdown parsing, editing and serialization so its lifecycle remains
 * independent from the surrounding vanilla DOM renderer.
 */
export function createMarkdownEditor(options: MarkdownEditorOptions): MarkdownEditorHandle {
  let chrome: NoteEditorChrome | undefined
  const editor = new Editor({
    element: options.host,
    content: options.markdown,
    contentType: 'markdown',
    extensions: [
      StarterKit.configure({
        link: {
          autolink: true,
          openOnClick: false,
          protocols: ['note'],
          isAllowedUri: (url, context) => /^note:\/\/note_[a-f0-9]{32}$/.test(url) || (!/^note:/i.test(url) && context.defaultValidate(url)),
          HTMLAttributes: { rel: 'noopener noreferrer' },
        },
      }),
      Markdown,
      NoteSearch,
      Placeholder.configure({ placeholder: '输入正文，或使用 Markdown 快捷语法…' }),
      Image.configure({ allowBase64: false, inline: false }),
      TableKit.configure({ table: { resizable: false } }),
      TaskList,
      TaskItem.configure({ nested: true }),
    ],
    editorProps: {
      handleClick: (_view, _pos, event) => {
        const link = event.target instanceof Element ? event.target.closest('a[href]') : null
        const id = /^note:\/\/(note_[a-f0-9]{32})$/.exec(link?.getAttribute('href') ?? '')?.[1]
        if (!id || !options.onOpenNote) return false
        event.preventDefault()
        options.onOpenNote(id)
        return true
      },
      handleDOMEvents: bodyEditorEvents,
      attributes: {
        class: 'notes-live-editor-surface',
        role: 'textbox',
        'aria-label': options.label,
        'aria-multiline': 'true',
        spellcheck: 'false',
      },
      handleKeyDown: (_view, event) => {
        if (slashKeyDown(event)) return true
        if (!(event.metaKey || event.ctrlKey)) return false
        const key = event.key.toLocaleLowerCase()
        if (key === 's') {
          event.preventDefault()
          options.onSave()
          return true
        }
        if (key === 'f') {
          event.preventDefault()
          chrome?.openFind()
          return true
        }
        return false
      },
    },
    onUpdate: ({ editor: current }) => options.onChange(current.getMarkdown()),
  })

  if (options.frame && options.scrollHost && options.outlineHost) {
    chrome = createNoteEditorChrome({
      editor,
      frame: options.frame,
      scrollHost: options.scrollHost,
      outlineHost: options.outlineHost,
      ...(options.onExcerpt ? { onExcerpt: options.onExcerpt } : {}),
      ...(options.findButton !== undefined ? { findButton: options.findButton } : {}),
      ...(options.outlineButton !== undefined ? { outlineButton: options.outlineButton } : {}),
    })
  }

  // ── 斜杠菜单（参考 BlockNote）：输入 / 弹出块与格式命令 ─────────────
  const slashItems: Array<{ label: string; hint: string; run: () => boolean }> = [
    { label: '标题 1', hint: '大标题', run: () => editor.chain().focus().toggleHeading({ level: 1 }).run() },
    { label: '标题 2', hint: '中标题', run: () => editor.chain().focus().toggleHeading({ level: 2 }).run() },
    { label: '标题 3', hint: '小标题', run: () => editor.chain().focus().toggleHeading({ level: 3 }).run() },
    { label: '正文', hint: '普通段落', run: () => editor.chain().focus().setParagraph().run() },
    { label: '项目符号列表', hint: '无序列表', run: () => editor.chain().focus().toggleBulletList().run() },
    { label: '编号列表', hint: '有序列表', run: () => editor.chain().focus().toggleOrderedList().run() },
    { label: '待办清单', hint: '任务列表', run: () => editor.chain().focus().toggleTaskList().run() },
    { label: '引用', hint: '引用块', run: () => editor.chain().focus().toggleBlockquote().run() },
    { label: '代码块', hint: '多行代码', run: () => editor.chain().focus().toggleCodeBlock().run() },
    { label: '表格', hint: '3×3 表格', run: () => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run() },
    { label: '分割线', hint: '水平线', run: () => editor.chain().focus().setHorizontalRule().run() },
    { label: '加粗', hint: '粗体强调', run: () => editor.chain().focus().toggleBold().run() },
    { label: '斜体', hint: '斜体强调', run: () => editor.chain().focus().toggleItalic().run() },
  ]

  let slashEl: HTMLElement | undefined
  let slashIndex = 0

  const closeSlash = (): void => {
    if (slashEl === undefined) return
    slashEl.remove()
    slashEl = undefined
    options.host.classList.remove("slash-host-open")
  }

  const runSlash = (index: number): void => {
    const item = slashItems[index]
    closeSlash()
    item?.run()
    editor.commands.focus()
  }

  const paintSlash = (): void => {
    if (slashEl === undefined) return
    const node = slashEl
    node.replaceChildren()
    slashItems.forEach((item, index) => {
      const button = document.createElement("button")
      button.type = "button"
      button.className = index === slashIndex ? "slash-item is-active" : "slash-item"
      button.textContent = item.label
      const hint = document.createElement("span")
      hint.className = "slash-hint"
      hint.textContent = item.hint
      button.append(hint)
      button.addEventListener("mousedown", (event) => { event.preventDefault(); runSlash(index) })
      node.append(button)
    })
  }

  const openSlash = (coords: { left: number; bottom: number }): void => {
    closeSlash()
    const node = document.createElement("div")
    node.className = "slash-menu"
    node.setAttribute("role", "menu")
    node.style.position = "fixed"
    node.style.left = `${Math.max(8, coords.left)}px`
    node.style.top = `${Math.min(window.innerHeight - 320, coords.bottom + 6)}px`
    slashIndex = 0
    slashEl = node
    options.host.classList.add("slash-host-open")
    options.host.append(node)
    paintSlash()
  }

  const slashKeyDown = (event: KeyboardEvent): boolean => {
    if (slashEl === undefined) {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return false
      event.preventDefault()
      const coords = editor.view.coordsAtPos(editor.state.selection.from)
      openSlash({ left: coords.left, bottom: coords.bottom })
      return true
    }
    if (event.key === "Escape") { event.preventDefault(); closeSlash(); return true }
    if (event.key === "ArrowDown") { event.preventDefault(); slashIndex = (slashIndex + 1) % slashItems.length; paintSlash(); return true }
    if (event.key === "ArrowUp") { event.preventDefault(); slashIndex = (slashIndex - 1 + slashItems.length) % slashItems.length; paintSlash(); return true }
    if (event.key === "Enter") { event.preventDefault(); runSlash(slashIndex); return true }
    return false
  }

  const onDocPointerDown = (event: Event): void => {
    if (slashEl === undefined) return
    if (event.target instanceof Node && slashEl.contains(event.target)) return
    closeSlash()
  }
  document.addEventListener("pointerdown", onDocPointerDown, true)

  return {
    getMarkdown: () => editor.getMarkdown(),
    focus: () => editor.commands.focus(),
    insertMarkdown: markdown => {
      editor.commands.insertContent(markdown, { contentType: 'markdown' })
      editor.commands.focus()
    },
    openFind: () => chrome?.openFind(),
    toggleOutline: () => chrome?.toggleOutline(),
    destroy: () => {
      closeSlash()
      document.removeEventListener("pointerdown", onDocPointerDown, true)
      chrome?.destroy()
      chrome = undefined
      editor.destroy()
    },
  }
}

/**
 * Mount a document-shaped plain-text editor.
 *
 * Each stored line is represented by one paragraph node. Visual wrapping stays
 * inside that paragraph, so the UI can number logical lines without measuring
 * rendered text or interfering with the browser selection.
 */
export function createPlainTextEditor(options: PlainTextEditorOptions): PlainTextEditorHandle {
  const editor = new Editor({
    element: options.host,
    content: plainTextToDocument(options.text),
    extensions: [
      Document.extend({ content: 'paragraph*' }),
      Paragraph,
      Text,
      UndoRedo,
    ],
    editorProps: {
      handleDOMEvents: bodyEditorEvents,
      attributes: {
        class: 'notes-plain-editor-surface',
        role: 'textbox',
        'aria-label': options.label,
        'aria-multiline': 'true',
        spellcheck: 'false',
      },
      handleKeyDown: (_view, event) => {
        if (!(event.metaKey || event.ctrlKey) || event.key.toLocaleLowerCase() !== 's') return false
        event.preventDefault()
        options.onSave()
        return true
      },
    },
    onUpdate: ({ editor: current }) => options.onChange(plainTextFromDocument(current.getJSON())),
  })

  return {
    focus: () => editor.commands.focus(),
    destroy: () => editor.destroy(),
  }
}

export function plainTextToDocument(text: string): JSONContent {
  return {
    type: 'doc',
    content: text.replace(/\r\n?/g, '\n').split('\n').map(line => ({
      type: 'paragraph',
      ...line ? { content: [{ type: 'text', text: line }] } : {},
    })),
  }
}

export function plainTextFromDocument(document: JSONContent): string {
  return (document.content ?? []).map(paragraph =>
    (paragraph.content ?? []).map(node => node.text ?? '').join(''),
  ).join('\n')
}
