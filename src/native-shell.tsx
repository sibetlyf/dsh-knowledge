import type { ReactNode } from 'react'

/**
 * Panel state mirror of the knowledge workspace connection probe. The native
 * shell only renders chrome; the iframe keeps owning the actual management UI.
 */
export type KnowledgeNativeShellState = 'loading' | 'ready' | 'unavailable' | 'error'

const STATE_LABEL: Record<KnowledgeNativeShellState, string> = {
  loading: '正在连接…',
  ready: '已连接',
  unavailable: '管理台未启用',
  error: '连接失败',
}

export interface KnowledgeNativeShellProps {
  /** Current workspace panel state, kept in sync with the connection probe. */
  state: KnowledgeNativeShellState
  /** Title of the document currently open inside the iframe, when it is known. */
  documentTitle?: string | undefined
  /** Latest connection error, exposed as a title tooltip rather than a duplicate alert. */
  error?: string | undefined
  /** Re-check the connection and reload the embedded management page. */
  onRefresh?: (() => void) | undefined
  /** Busy flag used to keep the refresh button disabled while a probe is in flight. */
  busy?: boolean | undefined
  children: ReactNode
}

/**
 * Thin native DSH strip around the existing management iframe.
 *
 * It deliberately owns no knowledge data: the iframe remains the source of
 * truth for documents, editing and navigation, so loading/error/unavailable
 * branches and the theme bridge keep working unchanged.
 */
export function KnowledgeNativeShell({ state, documentTitle, error, onRefresh, busy, children }: KnowledgeNativeShellProps) {
  const title = documentTitle === undefined ? undefined : documentTitle.trim()
  const hasTitle = title !== undefined && title.length > 0
  const refreshDisabled = busy === true || onRefresh === undefined
  return (
    <div className="dsh-knowledge-native-shell" data-native-shell="true" data-native-shell-state={state}>
      <header className="dsh-knowledge-native-shell-bar" aria-label="知识库状态">
        <strong className="dsh-knowledge-native-shell-title">知识库</strong>
        {hasTitle && <span className="dsh-knowledge-native-shell-document" title={title}>{title}</span>}
        <span
          className="dsh-knowledge-native-shell-status"
          role="status"
          aria-live="polite"
          title={error === undefined || error.length === 0 ? STATE_LABEL[state] : `${STATE_LABEL[state]}：${error}`}
        >
          <i aria-hidden="true" />
          {STATE_LABEL[state]}
        </span>
        {onRefresh !== undefined && <button
          type="button"
          className="dsh-knowledge-native-shell-refresh"
          disabled={refreshDisabled}
          onClick={onRefresh}
          title="刷新知识库页面并复查连接"
        >刷新</button>}
      </header>
      <div className="dsh-knowledge-native-shell-body">{children}</div>
    </div>
  )
}
