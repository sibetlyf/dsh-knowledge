/**
 * 浏览器侧文件预览入口（打包为 IIFE，全局 `DshKnowledgeOpenFile`）。
 *
 * 参考 dsh-open-file-viewer：核心是 `@open-file-viewer/core`（内含 pdfjs、office、
 * 图片、音视频、压缩包等插件）。这里只做一层薄包装：
 *  · 传入 Blob/ArrayBuffer + 文件名，自动选插件渲染；
 *  · 主题跟随宿主（浅/深）；
 *  · 失败时给一句人话，而不是白屏。
 */
import { createViewer, type FileViewer } from '@open-file-viewer/core'

export interface RenderInput {
  container: HTMLElement
  data: Blob | ArrayBuffer
  name: string
}

let active: FileViewer | undefined

export function render(input: RenderInput): { destroy(): void } {
  active?.destroy()
  const dark = typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches === true
  const viewer = createViewer({
    container: input.container,
    file: input.data,
    fileName: input.name,
    theme: dark ? 'dark' : 'light',
    locale: 'zh-CN',
    toolbar: true,
    fallback: 'download',
  })
  active = viewer
  return { destroy: () => { viewer.destroy(); if (active === viewer) active = undefined } }
}

export function destroy(): void {
  active?.destroy()
  active = undefined
}
