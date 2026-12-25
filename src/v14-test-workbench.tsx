/**
 * 直接全屏挂载 interact.html 原型页面（100% 保留原型视觉、布局、图标、弹窗与交互流程，
 * 并通过 web/interact-bridge.js 无缝对接真实后端 REST API 与 SSE 实时推送）。
 */
import { useEffect, type ReactElement, type ReactNode } from 'react'
import { withBrowserBasePath } from './base-path.js'

export interface V14Doc {
  id: string
  title: string
  originalFilename: string
  format: string
  sourceSessionId?: string
}

export function V14TestWorkbench(props: {
  apiBase: string
  onExit: () => void
  onOpenWiki: () => void
  onOpenConfig?: (() => void) | undefined
  onOpenEditor?: ((doc: V14Doc) => void) | undefined
  renderChatPane?: ((doc: V14Doc | undefined, overrideSessionId?: string) => ReactNode) | undefined
}): ReactElement {
  const interactUrl = withBrowserBasePath('/knowledge/interact.html')

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data = event.data as {
        type?: string
        action?: string
        docId?: string
        title?: string
        originalFilename?: string
        format?: string
      } | null
      if (!data || data.type !== 'dsh-interact-action') return
      if (data.action === 'open-wiki') {
        props.onOpenWiki()
      } else if (data.action === 'open-settings') {
        props.onOpenConfig?.()
      } else if (data.action === 'exit-legacy') {
        props.onExit()
      } else if (data.action === 'open-editor' && data.docId && props.onOpenEditor) {
        props.onOpenEditor({
          id: data.docId,
          title: data.title || data.docId,
          originalFilename: data.originalFilename || data.title || data.docId,
          format: (data.format || 'md').toLowerCase(),
        })
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [props])

  return (
    <div style={{ width: '100%', height: '100%', position: 'relative', overflow: 'hidden', background: '#ffffff' }}>
      <iframe
        title="DSH 知识库 · 资料库"
        src={interactUrl}
        style={{ width: '100%', height: '100%', border: 0, display: 'block', background: '#ffffff' }}
      />
    </div>
  )
}
