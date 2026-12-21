/**
 * BlockNote 编辑器挂载层（浏览器 IIFE，全局 `DshKnowledgeBlockNote`）。
 *
 * 为什么用 BlockNote：块编辑器的一整套交互（拖拽手柄、块菜单、斜杠菜单、
 * 嵌套块、格式工具栏）是它的原生能力，比在 Tiptap 上手搓更完整。
 *
 * 与插件其余部分的契约：
 *  · 对外只暴露 markdown 字符串（读 `getMarkdown()`，写 `mount({markdown})`），
 *    存储层仍然是一文档一 `.md`，不做块 JSON 迁移；
 *  · 使用 `tryParseMarkdownToBlocks` / `blocksToMarkdownLossy` 做双向转换；
 *  · 主题跟随宿主：`theme` 传入 'light' | 'dark'。
 */
import React, { useEffect, useRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useCreateBlockNote } from '@blocknote/react'
import { BlockNoteView } from '@blocknote/mantine'
import type { BlockNoteEditor } from '@blocknote/core'
import { fallbackPlainTaskLists, prepareMarkdownForBlockNote } from './blocknote-markdown.js'

/** BlockNote 的泛型 schema 很难在跨包边界精确书写；这一层只做透传，用宽松别名。 */
type AnyBlockNoteEditor = BlockNoteEditor<any, any, any>

export interface MountOptions {
  container: HTMLElement
  markdown: string
  readOnly?: boolean
  theme?: 'light' | 'dark'
  onChange?: (markdown: string) => void
  onSave?: () => void
}

export interface MountHandle {
  getMarkdown(): Promise<string>
  destroy(): void
  focus(): void
}

interface SurfaceProps {
  initialMarkdown: string
  readOnly: boolean
  theme: 'light' | 'dark'
  onChange?: (markdown: string) => void
  onSave?: () => void
  onReady: (editor: AnyBlockNoteEditor) => void
}

function Surface({ initialMarkdown, readOnly, theme, onChange, onSave, onReady }: SurfaceProps): React.ReactElement {
  const editor = useCreateBlockNote() as unknown as AnyBlockNoteEditor
  const [loaded, setLoaded] = useState(initialMarkdown.trim().length === 0)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const onSaveRef = useRef(onSave)
  onSaveRef.current = onSave

  useEffect(() => {
    let cancelled = false
    const load = async (): Promise<void> => {
      if (initialMarkdown.trim().length === 0) {
        onReady(editor)
        return
      }
      try {
        const parse = (editor as unknown as { tryParseMarkdownToBlocks?: (markdown: string) => Promise<unknown[]> }).tryParseMarkdownToBlocks
        let blocks: unknown[] | undefined
        if (typeof parse === 'function') {
          const prepared = prepareMarkdownForBlockNote(initialMarkdown)
          try {
            blocks = await parse.call(editor, prepared)
          } catch (error) {
            try { blocks = await parse.call(editor, fallbackPlainTaskLists(prepared)) } catch { throw error }
          }
        }
        if (!cancelled && Array.isArray(blocks) && blocks.length > 0) {
          editor.replaceBlocks(editor.document, blocks as never[])
        }
      } catch {
        // 解析失败就保持空文档，避免把用户内容渲染成乱码；外层会提示"建议用源码模式"
      }
      if (!cancelled) {
        setLoaded(true)
        onReady(editor)
      }
    }
    void load()
    return () => { cancelled = true }
    // 只在挂载时解析一次；后续更新由用户编辑驱动
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor])

  useEffect(() => {
    if (!loaded || readOnly) return
    const handler = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey)) return
      if (event.key.toLocaleLowerCase() !== 's') return
      event.preventDefault()
      onSaveRef.current?.()
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [loaded, readOnly])

  const handleChange = (): void => {
    const callback = onChangeRef.current
    if (callback === undefined) return
    void editor.blocksToMarkdownLossy(editor.document).then((markdown) => { callback(markdown) }).catch(() => {})
  }

  return React.createElement(BlockNoteView, {
    editor,
    editable: !readOnly,
    theme,
    onChange: handleChange,
  })
}

export function mount(options: MountOptions): MountHandle {
  const root: Root = createRoot(options.container)
  let editorRef: AnyBlockNoteEditor | undefined
  const theme = options.theme ?? (window.matchMedia?.('(prefers-color-scheme: dark)').matches === true ? 'dark' : 'light')

  root.render(React.createElement(Surface, {
    initialMarkdown: options.markdown ?? '',
    readOnly: options.readOnly === true,
    theme,
    ...(options.onChange === undefined ? {} : { onChange: options.onChange }),
    ...(options.onSave === undefined ? {} : { onSave: options.onSave }),
    onReady: (editor: AnyBlockNoteEditor) => { editorRef = editor },
  }))

  return {
    async getMarkdown(): Promise<string> {
      if (editorRef === undefined) return options.markdown ?? ''
      return editorRef.blocksToMarkdownLossy(editorRef.document)
    },
    focus(): void { editorRef?.focus() },
    destroy(): void { root.unmount() },
  }
}

/** 供调用方判断运行时是否可用（打包失败时页面会降级到 Tiptap 编辑器）。 */
export const version = '0.31'
