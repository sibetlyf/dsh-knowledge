import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from 'react'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// DSH 0.1.7 renamed size-suffixed icon exports to weight-suffixed ones;
// aliases keep every call site (and the contract tests) on legacy names.
import {
  IconChevronLeftOutlineRegular as IconChevronLeftOutline14,
  IconChevronDownOutlineRegular as IconChevronDownOutline14,
  IconCloseOutlineRegular as IconCloseOutline16,
  IconDatabaseOutlineRegular as IconDatabaseOutline16,
  IconDataOutlineRegular as IconDataOutline16,
  IconRefreshOutlineRegular as IconRefreshOutline14,
  IconSearchOutlineRegular as IconSearchOutline16,
  IconFullscreenOutlineRegular as IconFullscreenOutline16,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { KnowledgeDocument, KnowledgeDocumentSummary, ResolvedKnowledgeMount } from './domain.js'
import {
  loadActivityReference,
  loadActivityVersion,
  loadKnowledgeDocument,
  loadKnowledgeDocumentIndex,
  loadMountedKnowledge,
  type ActivityReferenceContent,
} from './knowledge-activity-api.js'
import { PLUGIN_VERSION, restartHostHint } from './plugin-version.js'
import type { KnowledgeActivityController } from './knowledge-activity-controller.js'
import { KnowledgeActivityNotes } from './knowledge-activity-notes.js'
import { KnowledgeActivityMarkdown } from './knowledge-activity-markdown.js'
import { KnowledgeActivityScope } from './knowledge-activity-scope.js'
import { KnowledgeActivityDag } from './knowledge-activity-dag.js'
import { LatestRequest } from './latest-request.js'
import { renderMarkdown } from './web-markdown-preview.js'
import { compareNames } from './collation.js'
import { HighlightText } from './search-highlight.js'

type DetailsProps = PropsRuntime<'details'>

export function KnowledgeActivityPanel(
  props: DetailsProps & { controller: KnowledgeActivityController },
): JSX.Element {
  const sessionId = String(props.sessionId)
  const projectId = props.useSessions((state: SessionListState) => state.byId[props.sessionId]?.cwd)
  const initial = props.controller.selection(sessionId)
  const [mode, setMode] = useState<'knowledge' | 'notes' | 'dag'>(
    initial.mode === 'notes' || initial.mode === 'dag' ? initial.mode : 'knowledge',
  )
  const [mounts, setMounts] = useState<ResolvedKnowledgeMount[]>([])
  const [selectedBaseId, setSelectedBaseId] = useState(initial.knowledgeBaseId)
  const [selectedDocumentId, setSelectedDocumentId] = useState(initial.documentId)
  // 引用卡片可以从外部打开会话侧栏里的只读预览；通过 controller 订阅同步选择。
  const selectionSnapshot = useSyncExternalStore(
    props.controller.subscribe,
    () => JSON.stringify(props.controller.selection(sessionId)),
  )
  const externalSelection = useMemo(() => {
    try { return JSON.parse(selectionSnapshot) as ReturnType<typeof props.controller.selection> } catch { return {} }
  }, [selectionSnapshot])
  const referenceKind = externalSelection.mode === 'reference' ? externalSelection.referenceKind : undefined
  const referenceId = externalSelection.mode === 'reference' ? externalSelection.referenceId : undefined
  const [referenceValue, setReferenceValue] = useState<ActivityReferenceContent>()
  const [referenceState, setReferenceState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const [referenceError, setReferenceError] = useState('')
  const [referenceRefresh, setReferenceRefresh] = useState(0)
  const [documents, setDocuments] = useState<KnowledgeDocumentSummary[]>([])
  const [documentValue, setDocumentValue] = useState<KnowledgeDocument>()
  const [queryInput, setQueryInput] = useState('')
  const [query, setQuery] = useState('')
  const [mountState, setMountState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [listState, setListState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const [documentState, setDocumentState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const [documentRefresh, setDocumentRefresh] = useState(0)
  const [error, setError] = useState('')
  const [versionNotice, setVersionNotice] = useState('')
  const [nextCursor, setNextCursor] = useState<string>()
  const indexRequest = useRef(new LatestRequest())
  const mountRequest = useRef(new LatestRequest())

  useEffect(() => {
    const controller = new AbortController()
    void loadActivityVersion(controller.signal).then(info => {
      if (controller.signal.aborted) return
      setVersionNotice(info !== undefined && info.mismatch ? restartHostHint(PLUGIN_VERSION, info.version) : '')
    })
    return () => { controller.abort() }
  }, [])

  const refreshMounts = useCallback(async (): Promise<void> => {
    const signal = mountRequest.current.start()
    setMountState('loading')
    setError('')
    try {
      const next = await loadMountedKnowledge(sessionId, projectId, signal)
      if (signal.aborted) return
      setMounts(next)
      const current = props.controller.selection(sessionId)
      const selected = next.some(item => item.knowledgeBaseId === current.knowledgeBaseId)
        ? current.knowledgeBaseId
        : next[0]?.knowledgeBaseId
      props.controller.select(sessionId, {
        knowledgeBaseId: selected,
        documentId: selected === current.knowledgeBaseId ? current.documentId : undefined,
      })
      setSelectedBaseId(selected)
      if (selected !== current.knowledgeBaseId) {
        setSelectedDocumentId(undefined)
        setDocumentValue(undefined)
      }
      setMountState('ready')
    } catch (reason) {
      if (signal?.aborted) return
      setMountState('error')
      setError(message(reason))
    }
  }, [projectId, props.controller, sessionId])

  useEffect(() => {
    void refreshMounts()
    return () => { mountRequest.current.cancel() }
  }, [refreshMounts])

  const loadIndex = useCallback(async (cursor?: string, append = false): Promise<void> => {
    const signal = indexRequest.current.start()
    if (mounts.length === 0 || (query.length === 0 && selectedBaseId === undefined)) {
      setDocuments([])
      setNextCursor(undefined)
      setListState('ready')
      return
    }
    setListState('loading')
    setError('')
    try {
      const result = await loadKnowledgeDocumentIndex({
        sessionId,
        ...projectId === undefined ? {} : { projectId },
        knowledgeBaseIds: query ? mounts.map(item => item.knowledgeBaseId) : [selectedBaseId!],
        ...query ? { query } : {},
        ...cursor === undefined ? {} : { cursor },
        ...signal === undefined ? {} : { signal },
      })
      if (signal.aborted) return
      setDocuments(current => append ? [...current, ...result.items] : result.items)
      setNextCursor(result.nextCursor)
      setListState('ready')
    } catch (reason) {
      if (signal?.aborted) return
      setListState('error')
      setError(message(reason))
    }
  }, [mounts, projectId, query, selectedBaseId, sessionId])

  useEffect(() => {
    void loadIndex()
    return () => { indexRequest.current.cancel() }
  }, [loadIndex])

  useEffect(() => {
    if (selectedDocumentId === undefined) {
      setDocumentValue(undefined)
      setDocumentState('idle')
      return
    }
    const controller = new AbortController()
    setDocumentState('loading')
    setError('')
    void loadKnowledgeDocument({
      id: selectedDocumentId,
      sessionId,
      ...projectId === undefined ? {} : { projectId },
      signal: controller.signal,
    }).then(value => {
      if (controller.signal.aborted) return
      setDocumentValue(value)
      setDocumentState('ready')
    }).catch(reason => {
      if (controller.signal.aborted) return
      setDocumentState('error')
      setError(message(reason))
    })
    return () => { controller.abort() }
  }, [documentRefresh, projectId, selectedDocumentId, sessionId])

  useEffect(() => {
    if (referenceKind === undefined || referenceId === undefined) {
      setReferenceValue(undefined)
      setReferenceState('idle')
      return undefined
    }
    const controller = new AbortController()
    setReferenceState('loading')
    setReferenceError('')
    void loadActivityReference(sessionId, referenceKind, referenceId, controller.signal).then(value => {
      if (controller.signal.aborted) return
      setReferenceValue(value)
      setReferenceState('ready')
    }).catch(reason => {
      if (controller.signal.aborted) return
      setReferenceValue(undefined)
      setReferenceState('error')
      setReferenceError(message(reason))
    })
    return () => { controller.abort() }
  }, [referenceKind, referenceId, referenceRefresh, sessionId])

  const selectBase = (knowledgeBaseId: string): void => {
    setSelectedBaseId(knowledgeBaseId)
    setSelectedDocumentId(undefined)
    setDocumentValue(undefined)
    setQueryInput('')
    setQuery('')
    props.controller.select(sessionId, { mode: 'knowledge', knowledgeBaseId, documentId: undefined })
  }
  const selectDocument = (document: KnowledgeDocumentSummary): void => {
    setSelectedBaseId(document.knowledgeBaseId)
    setSelectedDocumentId(document.id)
    props.controller.select(sessionId, {
      mode: 'knowledge',
      knowledgeBaseId: document.knowledgeBaseId,
      documentId: document.id,
    })
  }
  const closeDocument = (): void => {
    setSelectedDocumentId(undefined)
    setDocumentValue(undefined)
    props.controller.select(sessionId, {
      mode: 'knowledge',
      documentId: undefined,
      ...selectedBaseId === undefined ? {} : { knowledgeBaseId: selectedBaseId },
    })
  }
  const submitSearch = (event: FormEvent): void => {
    event.preventDefault()
    setSelectedDocumentId(undefined)
    setDocumentValue(undefined)
    props.controller.select(sessionId, { documentId: undefined })
    setQuery(queryInput.trim())
  }
  const clearSearch = (): void => {
    setQueryInput('')
    setQuery('')
  }

  const openWorkspace = (): void => {
    const noteId = props.controller.selection(sessionId).noteDocumentId
    props.controller.openWorkspace(mode === 'notes'
      ? { view: 'notes', ...(noteId === undefined ? {} : { noteId }) }
      : documentValue === undefined ? undefined : {
        knowledgeBaseId: documentValue.knowledgeBaseId,
        documentId: documentValue.id,
      })
  }

  const selectMode = (nextMode: 'knowledge' | 'notes' | 'dag'): void => {
    setMode(nextMode)
    props.controller.select(sessionId, {
      ...props.controller.selection(sessionId), mode: nextMode, referenceKind: undefined, referenceId: undefined,
    })
  }
  const showingReference = referenceKind !== undefined && referenceId !== undefined
  const closeReference = (): void => {
    setMode('knowledge')
    props.controller.select(sessionId, {
      ...props.controller.selection(sessionId), mode: 'knowledge', referenceKind: undefined, referenceId: undefined,
    })
  }

  return <section className="dsh-knowledge-activity-panel" data-knowledge-surface="activity" aria-label="会话知识库">
    <header className="dsh-knowledge-activity-header">
      <div className="dsh-knowledge-activity-title">
        <span className="dsh-knowledge-activity-mark"><IconDatabaseOutline16 size={17} /></span>
        <span><strong>知识库</strong><small>当前会话 · {shortId(sessionId)}</small></span>
      </div>
      <div className="dsh-knowledge-activity-header-actions">
        <button type="button" className="dsh-knowledge-activity-icon-button" aria-label="在完整工作区中打开" title="完整工作区" onClick={openWorkspace}><IconFullscreenOutline16 size={16} /></button>
        <button type="button" className="dsh-knowledge-activity-icon-button" aria-label="关闭会话知识库" title="关闭" onClick={() => props.controller.close(sessionId)}><IconCloseOutline16 size={16} /></button>
      </div>
    </header>
    {versionNotice.length > 0 && (
      <p className="dsh-knowledge-activity-version-warning" role="alert" style={{ margin: '8px 12px 0', padding: '7px 10px', borderRadius: 8, border: '1px solid #f59e0b', background: 'rgba(245,158,11,0.1)', fontSize: 12 }}>
        {versionNotice}
      </p>
    )}

    {showingReference ? (
      <ActivityReferenceReader
        value={referenceValue}
        state={referenceState}
        error={referenceError}
        kind={referenceKind}
        onBack={closeReference}
        onRetry={() => setReferenceRefresh(value => value + 1)}
      />
    ) : (
      <>
    <nav className="dsh-knowledge-activity-tabs" aria-label="知识库内容类型">
      <button type="button" className={mode === 'knowledge' ? 'is-active' : ''} aria-pressed={mode === 'knowledge'} onClick={() => selectMode('knowledge')}><IconDatabaseOutline16 size={15} />知识文档</button>
      <button type="button" className={mode === 'notes' ? 'is-active' : ''} aria-pressed={mode === 'notes'} onClick={() => selectMode('notes')}><IconDataOutline16 size={15} />笔记文档</button>
      <button type="button" className={mode === 'dag' ? 'is-active' : ''} aria-pressed={mode === 'dag'} onClick={() => selectMode('dag')}>调用链 DAG</button>
    </nav>

    {mode === 'dag'
      ? <KnowledgeActivityDag sessionId={sessionId} />
      : mode === 'notes'
      ? <KnowledgeActivityNotes sessionId={sessionId} projectId={projectId} controller={props.controller} />
      : selectedDocumentId === undefined
      ? <div className="dsh-knowledge-activity-browser">
        <form className="dsh-knowledge-activity-search" role="search" onSubmit={submitSearch}>
          <IconSearchOutline16 size={16} aria-hidden="true" />
          <input aria-label="搜索当前会话知识文档" value={queryInput} placeholder="搜索已挂载知识…" onChange={event => setQueryInput(event.target.value)} />
          {queryInput && <button type="button" onClick={clearSearch} aria-label="清除搜索"><IconCloseOutline16 size={14} /></button>}
        </form>

        {mountState === 'loading' ? <ActivityState label="正在读取会话挂载…" />
          : mountState === 'error' ? <ActivityError message={error} onRetry={() => { void refreshMounts() }} />
            : mounts.length === 0 ? <ActivityEmpty title="当前会话没有挂载知识库" description="在完整工作区中挂载后，就能在这里随手查阅文档。" />
              : <>
                <KnowledgeActivityScope mounts={mounts} selectedId={selectedBaseId} onSelect={selectBase} />
                <div className="dsh-knowledge-activity-list-heading">
                  <span><strong>{query ? `“${query}” 的结果` : '知识文档'}</strong><small>{query ? '搜索全部已挂载知识库' : `当前显示 ${documents.length} 项`}</small></span>
                  <button type="button" className="dsh-knowledge-activity-icon-button" aria-label="刷新文档" title="刷新" onClick={() => { void loadIndex() }}><IconRefreshOutline14 size={14} /></button>
                </div>
                <div className="dsh-knowledge-activity-list" aria-busy={listState === 'loading'}>
                  {listState === 'loading' && documents.length === 0 ? <ActivityState label="正在读取文档…" />
                    : listState === 'error' ? <ActivityError message={error} onRetry={() => { void loadIndex() }} />
                      : documents.length === 0 ? <ActivityEmpty title={query ? '没有找到相关文档' : '这里还没有知识文档'} description={query ? '换个关键词，或清除搜索后浏览目录。' : '审核通过或直接回写的知识会出现在这里。'} />
                        : <><GroupedDocuments documents={documents} mounts={mounts} searching={Boolean(query)} query={query} onSelect={selectDocument} />
                        {nextCursor && <button type="button" className="dsh-knowledge-activity-load-more" disabled={listState === 'loading'} onClick={() => { void loadIndex(nextCursor, true) }}>{listState === 'loading' ? '正在加载…' : '加载更多'}</button>}</>}
                </div>
              </>}
      </div>
      : <DocumentReader
        value={documentValue}
        state={documentState}
        error={error}
        onBack={closeDocument}
        onRetry={() => setDocumentRefresh(value => value + 1)}
      />}
      </>
    )}
  </section>
}

function ActivityReferenceReader({ value, state, error, kind, onBack, onRetry }: {
  value: ActivityReferenceContent | undefined
  state: 'idle' | 'loading' | 'ready' | 'error'
  error: string
  kind: 'wiki' | 'document'
  onBack(): void
  onRetry(): void
}): JSX.Element {
  const html = useMemo(() => value === undefined ? '' : renderMarkdown(readableMarkdown(value.content || value.summary || '')), [value])
  return <div className="dsh-knowledge-activity-reader" data-knowledge-reference-reader="1" data-reference-kind={kind}>
    <div className="dsh-knowledge-activity-reader-bar">
      <button type="button" className="dsh-knowledge-activity-back" onClick={onBack}><IconChevronLeftOutline14 size={14} />返回知识库</button>
      {value && <span>{kind === 'wiki' ? 'Wiki 页面' : '知识文档'}</span>}
    </div>
    {state === 'loading' ? <ActivityState label="正在打开引用…" />
      : state === 'error' ? <ActivityError message={error} onRetry={onRetry} />
        : value === undefined ? <ActivityState label="正在准备引用…" />
          : <><div className="dsh-knowledge-activity-document-heading">
            <span className="dsh-knowledge-activity-document-icon"><IconDataOutline16 size={18} /></span>
            <div>
              <h2 title={value.title}>{value.title}</h2>
              <p title={value.relPath ?? value.slug ?? value.id}>{value.relPath ?? (value.kind === 'wiki' ? `Wiki · ${value.slug ?? ''}` : '')}</p>
            </div>
          </div>
          <KnowledgeActivityMarkdown html={html} /></>}
  </div>
}

function GroupedDocuments({ documents, mounts, searching, query, onSelect }: { documents: KnowledgeDocumentSummary[]; mounts: ResolvedKnowledgeMount[]; searching: boolean; query?: string | undefined; onSelect(value: KnowledgeDocumentSummary): void }): JSX.Element {
  const [opened, setOpened] = useState<Set<string>>(() => new Set())
  const groups = useMemo(() => {
    const result = new Map<string, KnowledgeDocumentSummary[]>()
    for (const doc of documents) { const key = JSON.stringify([doc.knowledgeBaseId, doc.group || '']); const list = result.get(key) ?? []; list.push(doc); result.set(key, list) }
    return [...result].sort((a, b) => {
      const left = a[1][0]?.group || '', right = b[1][0]?.group || ''
      return Number(!left) - Number(!right) || compareNames(left, right)
    })
  }, [documents])
  return <>{groups.map(([key, members]) => {
    const first = members[0]!
    const name = first.group || '未分组'
    const expanded = searching || opened.has(key)
  return <section key={key} className="dsh-knowledge-activity-document-group"><button type="button" className="dsh-knowledge-activity-group-toggle" aria-expanded={expanded} onClick={() => setOpened(previous => { const next = new Set(previous); if (expanded) next.delete(key); else next.add(key); return next })}><IconChevronDownOutline14 size={14} /><strong>{name}</strong><small>{members.length}</small></button>{expanded && members.map(document => <DocumentRow key={document.id} document={document} baseName={searching ? mounts.find(item => item.knowledgeBaseId === document.knowledgeBaseId)?.base.name : undefined} query={query} onClick={() => onSelect(document)} />)}</section>
  })}</>
}

function DocumentRow({ document, baseName, query, onClick }: { document: KnowledgeDocumentSummary; baseName: string | undefined; query?: string | undefined; onClick(): void }): JSX.Element {
  const stateLabel = document.documentState === 'resolved' ? '已解决' : document.documentState === 'complete' ? '已完成' : undefined
  return <button type="button" className="dsh-knowledge-activity-row" title={`${document.title}\n${document.relPath}`} onClick={onClick}>
    <span className="dsh-knowledge-activity-row-icon"><IconDataOutline16 size={16} /></span>
  <span className="dsh-knowledge-activity-row-copy"><strong><HighlightText text={document.title} query={query} /></strong><small>{baseName ? `${baseName} · ${document.relPath}` : document.relPath}</small></span>
    <span className="dsh-knowledge-activity-row-meta">{stateLabel && <em>{stateLabel}</em>}<time dateTime={document.updatedAt}>{formatDate(document.updatedAt)}</time></span>
  </button>
}

function DocumentReader({ value, state, error, onBack, onRetry }: {
  value: KnowledgeDocument | undefined
  state: 'idle' | 'loading' | 'ready' | 'error'
  error: string
  onBack(): void
  onRetry(): void
}): JSX.Element {
  const html = useMemo(() => value === undefined ? '' : renderMarkdown(readableMarkdown(value.content)), [value])
  return <div className="dsh-knowledge-activity-reader">
    <div className="dsh-knowledge-activity-reader-bar">
      <button type="button" className="dsh-knowledge-activity-back" onClick={onBack}><IconChevronLeftOutline14 size={14} />文档目录</button>
      {value && <span>{formatDate(value.updatedAt)} 更新</span>}
    </div>
    {state === 'loading' ? <ActivityState label="正在打开文档…" />
      : state === 'error' ? <ActivityError message={error} onRetry={onRetry} />
        : value === undefined ? <ActivityState label="正在准备文档…" />
          : <><div className="dsh-knowledge-activity-document-heading">
            <span className="dsh-knowledge-activity-document-icon"><IconDataOutline16 size={18} /></span>
            <div><h2 title={value.title}>{value.title}</h2><p title={value.relPath}>{value.relPath}</p></div>
          </div>
          <KnowledgeActivityMarkdown html={html} /></>}
  </div>
}

function ActivityState({ label }: { label: string }): JSX.Element {
  return <p className="dsh-knowledge-activity-state" role="status"><span aria-hidden="true" />{label}</p>
}

function ActivityError({ message, onRetry }: { message: string; onRetry(): void }): JSX.Element {
  return <div className="dsh-knowledge-activity-error" role="alert"><strong>暂时无法读取</strong><p>{message}</p><button type="button" onClick={onRetry}>重试</button></div>
}

function ActivityEmpty({ title, description }: { title: string; description: string }): JSX.Element {
  return <div className="dsh-knowledge-activity-empty"><span><IconDatabaseOutline16 size={20} /></span><strong>{title}</strong><p>{description}</p></div>
}

function readableMarkdown(value: string): string {
  return value.replace(/^---\s*\n[\s\S]*?\n---\s*\n*/u, '').replace(/^#\s+[^\n]+\n*/u, '')
}

function shortId(value: string): string {
  return value.length <= 12 ? value : `${value.slice(0, 7)}…${value.slice(-5)}`
}

function formatDate(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '未知时间'
  return new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit' }).format(date)
}

function message(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}
