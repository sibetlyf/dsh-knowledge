/**
 * 浏览器侧文件预览入口（打包为 IIFE，全局 `DshKnowledgeOpenFile`）。
 *
 * 参考 dsh-open-file-viewer：核心是 `@open-file-viewer/core`（内含 pdfjs、office、
 * 图片、音视频、压缩包等插件）。这里只做一层薄包装：
 *  · 传入 Blob/ArrayBuffer + 文件名，自动选插件渲染；
 *  · **PDF worker 打进来**（构建时注入源码，运行时用 Blob URL），离线可用；
 *  · 主题跟随宿主（浅/深）；
 *  · 失败时给一句人话，而不是白屏。
 */
import {
  archivePlugin,
  audioPlugin,
  createViewer,
  drawingPlugin,
  emailPlugin,
  epubPlugin,
  fallbackPlugin,
  imagePlugin,
  officePlugin,
  pdfPlugin,
  textPlugin,
  videoPlugin,
  xmindPlugin,
  type FileViewer,
  type PreviewPlugin,
} from '@open-file-viewer/core'

declare const __PDF_WORKER_FILE__: string | undefined

export interface RenderInput {
  container: HTMLElement
  data: Blob | ArrayBuffer
  name: string
}

let active: FileViewer | undefined
let workerUrl: string | undefined

/** PDF worker 作为独立文件随插件下发（构建时拷贝），离线可用、不进主 bundle。 */
function pdfWorkerSrc(): string | undefined {
  if (workerUrl !== undefined) return workerUrl
  const fileName = typeof __PDF_WORKER_FILE__ === 'string' ? __PDF_WORKER_FILE__ : ''
  if (fileName.length === 0) return undefined
  const base = new URL(window.location.href)
  base.search = ''
  base.hash = ''
  if (!base.pathname.endsWith('/')) base.pathname += '/'
  workerUrl = new URL(fileName, base).href
  return workerUrl
}

function plugins(): PreviewPlugin[] {
  const worker = pdfWorkerSrc()
  return [
    imagePlugin(),
    videoPlugin(),
    audioPlugin(),
    ...(worker === undefined ? [pdfPlugin()] : [pdfPlugin({ workerSrc: worker })]),
    officePlugin(),
    textPlugin(),
    archivePlugin(),
    epubPlugin(),
    emailPlugin(),
    xmindPlugin(),
    drawingPlugin(),
    fallbackPlugin(),
  ]
}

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
    plugins: plugins(),
  })
  active = viewer
  return { destroy: () => { viewer.destroy(); if (active === viewer) active = undefined } }
}

export function destroy(): void {
  active?.destroy()
  active = undefined
}

/** 供排查用：PDF worker 是否已内置 */
export function pdfWorkerEmbedded(): boolean {
  return typeof __PDF_WORKER_FILE__ === 'string' && __PDF_WORKER_FILE__.length > 0
}
