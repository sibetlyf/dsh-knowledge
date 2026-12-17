import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { marked } from 'marked'
import { Icon } from './ui-icons.js'

/**
 * Read-only DSH session mirror for the native repository's right column.
 *
 * It never calls a plugin-owned model: the pane retains the real DSH session
 * (`sessions.retain`), subscribes to its event source, and sends through
 * `session.prompt`, so the conversation lives in the same session as the rest
 * of the UI (the same pattern work-desk uses).
 */

/** Minimal event shape: only the fields the mirror reads are declared. */
interface SessionEventLike {
  type?: string
  seq?: number
  data?: {
    content?: unknown
    message?: { content?: unknown }
    source?: { kind?: string }
    chunk?: { type?: string; text?: string }
    attemptId?: string
  }
}

/** One previewed file larger than this is not attached to the session. */
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024

interface SessionEntryLike {
  type?: string
  event?: SessionEventLike
}

interface SessionWindowLike {
  entries?: readonly SessionEntryLike[]
}

/** The subset of `eventSource` the mirror subscribes to. */
export interface NativeSessionEventSource {
  getSnapshot(): SessionWindowLike
  subscribe(listener: () => void): () => void
}

/** The lifecycle snapshot the mirror reads for the running indicator. */
export interface NativeSessionSnapshot {
  running?: boolean
  openState?: string
}

/** The subset of `SessionFace` the mirror uses. */
export interface NativeSessionFace {
  getSnapshot?(): NativeSessionSnapshot
  subscribe?(listener: () => void): () => void
  prompt(content: readonly ({ type: 'text'; text: string } | { type: 'file'; receiptId: string })[], mode: 'queue'): Promise<unknown>
}

/** The subset of `SessionBinding` the mirror reads after `ready` settles. */
export interface NativeSessionBinding {
  sessionId?: string
  eventSource?: NativeSessionEventSource
  session?: NativeSessionFace
}

/** The subset of `SessionReference` the mirror owns and releases. */
export interface NativeSessionReference {
  ready: Promise<NativeSessionBinding>
  release?(): void
}

/** The subset of the host `sessions` service the mirror needs. */
export interface NativeSessionsService {
  retain?(target: string, options: { source: string }): NativeSessionReference
  create?(opts?: { workspaceId?: string; cwd?: string }): Promise<string>
  fork?(opts: { sessionId: string; increaseTitle?: boolean; onCreated?: (id: string) => void }): Promise<string>
}

/** Browser file-upload service used to attach the previewed repository file. */
export interface NativeFileUploadService {
  upload(sessionId: string, data: Blob, name?: string): Promise<{ ok?: boolean; value?: { receiptId?: string }; error?: { message?: string } }>
}

/** The previewed file that should be attached to the right-hand session. */
export 
const MARKDOWN_TAGS = new Set(['P','BR','STRONG','EM','DEL','CODE','PRE','BLOCKQUOTE','UL','OL','LI','H1','H2','H3','H4','H5','H6','TABLE','THEAD','TBODY','TR','TH','TD','A','HR','SPAN'])

/** Model output is untrusted: keep structural Markdown only, no scripts, styles or handlers. */
function renderMarkdown(text: string): string {
  const html = marked.parse(text, { async: false, gfm: true, breaks: true }) as string
  const template = document.createElement('template')
  template.innerHTML = html
  const walk = (node: Node): void => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === Node.ELEMENT_NODE) {
        const element = child as HTMLElement
        if (!MARKDOWN_TAGS.has(element.tagName)) {
          element.replaceWith(...Array.from(element.childNodes))
          continue
        }
        for (const attribute of Array.from(element.attributes)) {
          const name = attribute.name.toLowerCase()
          const keep = (element.tagName === 'A' && name === 'href') || (element.tagName === 'CODE' && name === 'class')
          if (!keep) element.removeAttribute(attribute.name)
        }
        if (element.tagName === 'A') {
          const href = element.getAttribute('href') ?? ''
          if (/^\s*(?:javascript|data):/iu.test(href)) element.removeAttribute('href')
          element.setAttribute('rel', 'noopener noreferrer')
          element.setAttribute('target', '_blank')
        }
        walk(element)
      }
    }
  }
  walk(template.content)
  return template.innerHTML
}

function AssistantMarkdown({ text }: { text: string }) {
  const html = useMemo(() => {
    try { return renderMarkdown(text) } catch { return '' }
  }, [text])
  if (html.length === 0) return <p>{text}</p>
  return <div className="dsh-knowledge-repo-markdown" dangerouslySetInnerHTML={{ __html: html }} />
}

interface NativeSessionFile {
  id: string
  name: string
  url: string
  /** Text documents return JSON from docs/:id/text; binaries return raw bytes. */
  kind?: 'text' | 'binary'
}

/** One flattened conversation row. */
interface SessionMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  tools: string[]
}

const EMPTY_SNAPSHOT: NativeSessionSnapshot = {}
const EMPTY_ENTRIES: readonly SessionEntryLike[] = []
/** The mirror only shows the tail of a long session instead of growing without bound. */
const MESSAGE_LIMIT = 40
const LIVE_TEXT_LIMIT = 120_000
const SOURCE = 'dsh-knowledge'

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message.trim() : ''
  return message.length === 0 ? '会话读取失败' : message
}

function textOfBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks)) return ''
  const parts: string[] = []
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue
    const record = block as Record<string, unknown>
    if (record.type === 'text' && typeof record.text === 'string') parts.push(record.text)
  }
  return parts.join('')
}

function toolNamesOf(blocks: unknown): string[] {
  if (!Array.isArray(blocks)) return []
  const names: string[] = []
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue
    const record = block as Record<string, unknown>
    if (record.type === 'tool-call' && typeof record.name === 'string' && record.name.length > 0) names.push(record.name)
  }
  return names
}

/**
 * Flatten session events into display rows. Only human-authored user messages
 * are shown, so synthetic reminders and skill injections never appear as chat.
 */
export function sessionMessages(entries: readonly SessionEntryLike[] | undefined): SessionMessage[] {
  const messages: SessionMessage[] = []
  for (const entry of entries ?? EMPTY_ENTRIES) {
    if (entry?.type !== 'event') continue
    const event = entry.event
    const seq = typeof event?.seq === 'number' ? event.seq : 0
    if (event?.type === 'user/message') {
      const kind = event.data?.source?.kind
      if (kind !== undefined && kind !== 'user') continue
      const text = textOfBlocks(event.data?.content).trim()
      if (text.length > 0) messages.push({ id: `u${seq}`, role: 'user', text, tools: [] })
    } else if (event?.type === 'assistant/message') {
      const text = textOfBlocks(event.data?.message?.content).trim()
      const tools = toolNamesOf(event.data?.message?.content)
      if (text.length > 0 || tools.length > 0) messages.push({ id: `a${seq}`, role: 'assistant', text, tools })
    }
  }
  return messages.slice(-MESSAGE_LIMIT)
}

/** Concatenate the live streaming deltas of the newest assistant attempt. */
export function sessionLiveText(entries: readonly SessionEntryLike[] | undefined): string {
  let text = ''
  let attempt: string | undefined
  for (const entry of entries ?? EMPTY_ENTRIES) {
    const event = entry?.event
    if (event?.type === 'assistant/message') { text = ''; attempt = undefined }
    if (entry?.type !== 'transient' || event?.type !== 'assistant/live-chunk') continue
    const chunk = event.data?.chunk
    if (chunk?.type !== 'text-delta') continue
    const id = event.data?.attemptId
    if (attempt !== id) { text = ''; attempt = id }
    text += chunk.text ?? ''
  }
  return text.slice(-LIVE_TEXT_LIMIT)
}

/** `prompt` resolves with the host result; a rejected admission is reported, not thrown. */
function promptFailure(result: unknown): string | undefined {
  if (result === null || typeof result !== 'object') return undefined
  const record = result as { ok?: unknown; error?: { message?: unknown }; message?: unknown }
  if (record.ok !== false) return undefined
  if (typeof record.error?.message === 'string' && record.error.message.length > 0) return record.error.message
  if (typeof record.message === 'string' && record.message.length > 0) return record.message
  return '发送失败'
}

export interface NativeSessionPaneProps {
  /** Host `sessions` service, or undefined when the host does not expose it. */
  sessions: NativeSessionsService | undefined
  /** Base session used only when the host cannot create a fresh session. */
  sessionId: string | undefined
  /** Workspace cwd inherited by the fresh session so project knowledge mounts still apply. */
  cwd?: string | undefined
  /** Upload service used to put the previewed file into the fresh session. */
  fileUpload?: NativeFileUploadService | undefined
  /** Management API prefix, used for knowledge search from the rail. */
  apiBase?: string | undefined
  /** File currently previewed in the center column. */
  file?: NativeSessionFile | undefined
  /** Optional heading override. */
  title?: string | undefined
}

export function NativeSessionPane({ sessions, sessionId, cwd, fileUpload, file, title, apiBase }: NativeSessionPaneProps) {
  const [binding, setBinding] = useState<NativeSessionBinding | undefined>()
  const [entries, setEntries] = useState<readonly SessionEntryLike[]>(EMPTY_ENTRIES)
  const [activeSessionId, setActiveSessionId] = useState<string | undefined>()
  const [creating, setCreating] = useState(false)
  const attemptedFileRef = useRef<string | undefined>(undefined)
  const [error, setError] = useState('')
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [pendingAttachment, setPendingAttachment] = useState<{ id: string; sessionId: string; name: string; receiptId: string }>()
  const [knowledgeOpen, setKnowledgeOpen] = useState(false)
  const [knowledgeQuery, setKnowledgeQuery] = useState('')
  const [knowledgeBusy, setKnowledgeBusy] = useState(false)
  const [knowledgeHits, setKnowledgeHits] = useState<Array<{ id: string; title: string; passage: string }>>([])
  const [knowledgeError, setKnowledgeError] = useState('')

  const searchKnowledge = async (): Promise<void> => {
    const query = knowledgeQuery.trim()
    if (apiBase === undefined || query.length === 0 || knowledgeBusy) return
    setKnowledgeBusy(true)
    setKnowledgeError('')
    try {
      const response = await fetch(`${apiBase}/search`, {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers: { 'x-dsh-knowledge-client': 'management-web', 'content-type': 'application/json' },
        body: JSON.stringify({ text: query, includePassage: true, limit: 6 }),
      })
      if (!response.ok) throw new Error(`检索失败（HTTP ${response.status}）`)
      const payload = await response.json() as { items?: Array<Record<string, unknown>> }
      const items = Array.isArray(payload.items) ? payload.items : []
      setKnowledgeHits(items.map(item => ({
        id: String(item.id ?? ''),
        title: String(item.title ?? '未命名'),
        passage: String(item.passage ?? item.excerpt ?? '').slice(0, 600),
      })).filter(item => item.id.length > 0))
    } catch (failure) {
      setKnowledgeError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setKnowledgeBusy(false)
    }
  }

  const insertHit = (hit: { title: string; passage: string }): void => {
    const quoted = hit.passage.trim().length > 0 ? hit.passage.trim() : '（无摘要）'
    setText(current => (`${current}${current.trim().length > 0 ? '\n\n' : ''}参考资料《${hit.title}》：\n${quoted}`).trim())
    setKnowledgeOpen(false)
    setKnowledgeHits([])
    setKnowledgeQuery('')
  }
  const currentAttachment = pendingAttachment?.id === file?.id && pendingAttachment?.sessionId === activeSessionId ? pendingAttachment : undefined
  const scroller = useRef<HTMLDivElement | null>(null)
  const fileRef = useRef<NativeSessionFile | undefined>(file)
  fileRef.current = file

  // The right column is a fresh DSH session, not the host conversation. Its id
  // is remembered per workspace so leaving the knowledge workspace and coming
  // back resumes the same conversation instead of starting over.
  const sideSessionKey = `dsh-knowledge.side-session.${cwd ?? 'global'}`
  useEffect(() => {
    if (sessions === undefined) return undefined
    if (typeof sessions.create !== 'function') {
      setActiveSessionId(sessionId)
      return undefined
    }
    let cancelled = false
    setCreating(true)
    setBinding(undefined)
    setEntries(EMPTY_ENTRIES)
    setError('')
    const remembered = (() => {
      try { return globalThis.localStorage?.getItem(sideSessionKey) ?? undefined } catch { return undefined }
    })()
    const remember = (id: string): void => {
      try { globalThis.localStorage?.setItem(sideSessionKey, id) } catch { /* private mode */ }
    }
    const resume = (): boolean => {
      if (remembered === undefined || remembered.length === 0) return false
      // A remembered session that no longer resolves falls back to a new one.
      try {
        sessions.retain?.(remembered, { source: SOURCE })
      } catch { return false }
      setActiveSessionId(remembered)
      setCreating(false)
      return true
    }
    if (resume()) return () => { cancelled = true }
    void sessions.create(cwd === undefined ? undefined : { cwd }).then(id => {
      if (cancelled) return
      remember(id)
      setActiveSessionId(id)
      setCreating(false)
    }).catch(failure => {
      if (cancelled) return
      setError(errorMessage(failure))
      setCreating(false)
      setActiveSessionId(sessionId)
    })
    return () => { cancelled = true }
  }, [cwd, sessions, sessionId, sideSessionKey])

  useEffect(() => {
    setBinding(undefined)
    setEntries(EMPTY_ENTRIES)
    setError('')
    setText('')
    if (sessions === undefined || typeof sessions.retain !== 'function') {
      setError(sessionId === undefined ? '' : '当前宿主没有会话服务，无法镜像 DSH 会话。')
      return undefined
    }
    if (activeSessionId === undefined || activeSessionId.length === 0) return undefined
    let cancelled = false
    let off: (() => void) | undefined
    let reference: NativeSessionReference | undefined
    try {
      reference = sessions.retain(activeSessionId, { source: SOURCE })
    } catch (failure) {
      setError(errorMessage(failure))
      return undefined
    }
    void reference.ready.then(bound => {
      if (cancelled) return
      setBinding(bound)
      const source = bound.eventSource
      if (source === undefined) return
      const read = (): void => { setEntries(source.getSnapshot().entries ?? EMPTY_ENTRIES) }
      read()
      off = source.subscribe(read)
    }).catch(failure => {
      if (!cancelled) setError(errorMessage(failure))
    })
    return () => {
      cancelled = true
      if (off !== undefined) off()
      try { reference?.release?.() } catch { /* a released reference must not break unmount */ }
    }
  }, [sessions, activeSessionId])

  const subscribeSnapshot = useCallback(
    (listener: () => void) => binding?.session?.subscribe?.(listener) ?? (() => {}),
    [binding],
  )
  const readSnapshot = useCallback(() => binding?.session?.getSnapshot?.() ?? EMPTY_SNAPSHOT, [binding])
  const snapshot = useSyncExternalStore(subscribeSnapshot, readSnapshot)

  const messages = useMemo(() => sessionMessages(entries), [entries])
  const liveText = useMemo(() => sessionLiveText(entries), [entries])
  const running = snapshot.running === true

  useEffect(() => {
    const element = scroller.current
    if (element === null) return
    element.scrollTop = element.scrollHeight
  }, [messages.length, liveText, running])

  const send = async (): Promise<void> => {
    const value = text.trim()
    const face = binding?.session
    if (value.length === 0 || face === undefined || sending) return
    setSending(true)
    setError('')
    try {
      const parts: ({ type: 'text'; text: string } | { type: 'file'; receiptId: string })[] = [
        { type: 'text', text: value },
      ]
      if (currentAttachment !== undefined) parts.unshift({ type: 'file', receiptId: currentAttachment.receiptId })
      const result = await face.prompt(parts, 'queue')
      const failure = promptFailure(result)
      if (failure === undefined) {
        setText('')
        setPendingAttachment(undefined)
      } else setError(failure)
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setSending(false)
    }
  }

  useEffect(() => {
    const current = file
    const face = binding?.session
    if (current === undefined || face === undefined || fileUpload === undefined || activeSessionId === undefined) return undefined
    const requestKey = JSON.stringify([activeSessionId, current.id, current.url])
    if (attemptedFileRef.current === requestKey) return undefined
    attemptedFileRef.current = requestKey
    setPendingAttachment(undefined)
    const controller = new AbortController()
    void (async () => {
      try {
        const response = await fetch(current.url, { credentials: 'include', cache: 'no-store', signal: controller.signal, headers: { 'x-dsh-knowledge-client': 'management-web', accept: '*/*' } })
        if (!response.ok) throw new Error(`读取文件失败（HTTP ${response.status}）`)
        const declared = Number(response.headers.get('content-length') ?? 0)
        if (Number.isFinite(declared) && declared > MAX_ATTACHMENT_BYTES) {
          throw new Error(`文件超过 ${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)} MB，未附加到会话`)
        }
        const blob = current.kind === 'text'
          ? new Blob([await response.text().then(raw => {
              try {
                const parsed = JSON.parse(raw) as { body?: unknown }
                return typeof parsed.body === 'string' ? parsed.body : raw
              } catch { return raw }
            })], { type: 'text/markdown;charset=utf-8' })
          : await response.blob()
        if (controller.signal.aborted) return
        if (blob.size > MAX_ATTACHMENT_BYTES) throw new Error(`文件超过 ${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)} MB，未附加到会话`)
        const rawName = current.name
        const name = current.kind === 'text'
          ? (/\.pdf$/iu.test(rawName) ? rawName.replace(/\.pdf$/iu, '.md') : !/\.[a-z0-9]+$/iu.test(rawName) ? `${rawName}.md` : rawName)
          : rawName
        const uploaded = await fileUpload.upload(activeSessionId, blob, name)
        if (uploaded.ok === false) throw new Error(uploaded.error?.message ?? '上传附件失败')
        const receiptId = uploaded.value?.receiptId
        if (receiptId === undefined) throw new Error('上传成功但没有拿到附件回执')
        if (controller.signal.aborted) return
        setPendingAttachment({ id: current.id, sessionId: activeSessionId, name, receiptId })
      } catch (failure) {
        if (!controller.signal.aborted) setError(errorMessage(failure))
      }
    })()
    return () => {
      controller.abort()
      if (attemptedFileRef.current === requestKey) attemptedFileRef.current = undefined
    }
  }, [activeSessionId, binding?.session, file, fileUpload])

  const startNewSession = async (): Promise<void> => {
    if (sessions === undefined || typeof sessions.create !== 'function' || creating) return
    setCreating(true)
    setError('')
    try {
      const id = await sessions.create(cwd === undefined ? undefined : { cwd })
      try { globalThis.localStorage?.setItem(sideSessionKey, id) } catch { /* private mode */ }
      setActiveSessionId(id)
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setCreating(false)
    }
  }

  const disabled = binding?.session === undefined || sending || creating
  const shortId = activeSessionId === undefined ? '' : activeSessionId.length > 12 ? `${activeSessionId.slice(0, 12)}…` : activeSessionId

  return (
    <aside className="dsh-knowledge-repo-session" aria-label="DSH 新会话" data-native-session-pane="true" data-session-id={activeSessionId ?? ''}>
      <header className="dsh-knowledge-repo-session-head">
        <strong className="dsh-knowledge-repo-session-title">{title ?? '会话'}</strong>
        <span className="dsh-knowledge-repo-session-engine" data-running={running ? 'true' : 'false'} title={running ? '这条会话正在运行' : '这条就是 DSH 的会话，不是插件自己的模型调用'}>
          <i aria-hidden="true" />
          {running ? '运行中' : binding === undefined ? '未连接' : '已连接'}
        </span>
        {shortId.length > 0 && <span className="dsh-knowledge-repo-session-id" title={activeSessionId}>{shortId}</span>}
        <button
          type="button"
          className="dsh-knowledge-repo-session-knowledge"
          aria-expanded={knowledgeOpen}
          title="检索知识库并把内容带进这条会话"
          onClick={() => setKnowledgeOpen(value => !value)}
        >知识库</button>
        <button
          type="button"
          className="dsh-knowledge-repo-session-new"
          title="开始一条新的会话"
          disabled={creating || sessions === undefined || typeof sessions.create !== 'function'}
          onClick={() => { void startNewSession() }}
        >新会话</button>
      </header>
      <div className="dsh-knowledge-repo-session-body" ref={scroller} aria-live="polite">
        {error.length > 0 && <p className="dsh-knowledge-repo-session-error" role="alert">{error}</p>}
        {binding === undefined && error.length === 0 && (
          <p className="dsh-knowledge-repo-session-hint" role="status">
            {sessions !== undefined && typeof sessions.retain === 'function' && activeSessionId !== undefined
              ? '正在接上会话…'
              : sessions === undefined
                ? '这个宿主没有会话服务，会话镜像不可用。'
                : '进入一条会话后，这里会镜像它的消息。'}
          </p>
        )}
        {binding !== undefined && messages.length === 0 && liveText.length === 0 && (
          <p className="dsh-knowledge-repo-session-hint">这里就是 DSH 的会话；消息会实时出现在这里。</p>
        )}
        {messages.map(message => (
          <div key={message.id} className={`dsh-knowledge-repo-message is-${message.role}${message.tools.length > 0 ? ' has-changes' : ''}`}>
            <span className="dsh-knowledge-repo-message-role" aria-hidden="true">{message.role === 'user' ? '你' : 'AI'}</span>
            <div className="dsh-knowledge-repo-message-main">
              {message.tools.length > 0 && (
                <div className="dsh-knowledge-repo-message-tools">
                  {message.tools.map(tool => <span key={tool} title={`调用了 ${tool}`}>{tool}</span>)}
                </div>
              )}
              {message.text.length > 0 && (message.role === 'assistant' ? <AssistantMarkdown text={message.text} /> : <p>{message.text}</p>)}
            </div>
          </div>
        ))}
        {liveText.length > 0 && (
          <div className="dsh-knowledge-repo-message is-assistant is-streaming">
            <span className="dsh-knowledge-repo-message-role" aria-hidden="true">AI</span>
            <div className="dsh-knowledge-repo-message-main"><AssistantMarkdown text={liveText} /></div>
          </div>
        )}
        {running && liveText.length === 0 && <p className="dsh-knowledge-repo-session-hint">正在处理……</p>}
      </div>
      {knowledgeOpen && (
        <div className="dsh-knowledge-repo-knowledge">
          <div className="dsh-knowledge-repo-knowledge-search">
            <input
              type="search"
              aria-label="检索知识库"
              placeholder="检索知识库，回车搜索"
              value={knowledgeQuery}
              disabled={knowledgeBusy}
              onChange={event => setKnowledgeQuery(event.target.value)}
              onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void searchKnowledge() } }}
            />
            <button type="button" disabled={knowledgeBusy || knowledgeQuery.trim().length === 0} onClick={() => { void searchKnowledge() }}>{knowledgeBusy ? '检索中…' : '搜索'}</button>
          </div>
          {knowledgeError.length > 0 && <p className="dsh-knowledge-repo-session-error" role="alert">{knowledgeError}</p>}
          {knowledgeHits.length > 0 && (
            <ul>
              {knowledgeHits.map(hit => (
                <li key={hit.id}>
                  <button type="button" onClick={() => insertHit(hit)} title="插入到输入框">
                    <strong>{hit.title}</strong>
                    <span>{hit.passage.slice(0, 90)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {currentAttachment !== undefined && (
        <div className="dsh-knowledge-repo-attachment">
          <span>附件：{currentAttachment.name}</span>
          <button type="button" aria-label={`移除附件 ${currentAttachment.name}`} title="不随这条消息发送" onClick={() => setPendingAttachment(undefined)}>×</button>
        </div>
      )}
      <form
        className="dsh-knowledge-repo-session-composer"
        onSubmit={event => { event.preventDefault(); void send() }}
      >
        <textarea
          rows={1}
          aria-label="给当前 DSH 会话发消息"
          value={text}
          placeholder={binding === undefined ? '接上会话后可在这里说话' : '说一句话，进的是同一条 DSH 会话'}
          disabled={disabled}
          onChange={event => setText(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              void send()
            }
          }}
        />
        <button type="submit" disabled={disabled || text.trim().length === 0} aria-label="发送" title="发送（Enter）">
          <span className="dsh-knowledge-repo-send-glyph" aria-hidden="true"><Icon.send size={15} strokeWidth={2} /></span>
          <span className="dsh-knowledge-visually-hidden">发送</span>
        </button>
      </form>
    </aside>
  )
}
