import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { createMarkdownEditor } from './web-note-editor.js'
import { renderMarkdown } from './web-markdown-preview.js'
import { HighlightText } from './search-highlight.js'
import { diffLines } from './text-diff.js'
import { mountRichText, prewarmRichText } from './rich-text.js'
import { isRepositoryFile as isAllowedRepoFile } from './repository-files.js'
import { withBrowserBasePath } from './base-path.js'
import { CLIENT_VERSION_HEADER, PLUGIN_VERSION, VERSION_HEADER, isVersionMismatch, restartHostHint } from './plugin-version.js'

function isAiKnowledgeBaseDisplayName(name: string): boolean {
  const trimmed = name.trim()
  return trimmed === 'AI 知识库' || trimmed === 'AI 知识库（AI 写入）' || trimmed === '默认知识库'
}
import { Icon } from './ui-icons.js'
import { NativeWikiSidebar, NativeWikiView, type WikiGraphNodeItem } from './native-wiki-view.js'
import { KnowledgeHomeView, type HomeConnectorItem, type HomeDocItem, type HomeNavKey } from './knowledge-home-view.js'
import { V14TestWorkbench } from './v14-test-workbench.js'
import { buildOfficeTemplateFile, buildTextTemplate, NEW_FILE_KINDS, type NewFileKind } from './new-file-templates.js'

/**
 * Experimental native three-column knowledge repository.
 *
 * Left   — flat file list of the first knowledge base, with search / refresh /
 *          a "new Markdown" action; every row is a knowledge document.
 * Center — Markdown/text editor backed by `GET/PUT docs/:id/text`; binary
 *          sources (PDF / Office / image) render through `docs/:id/file` in an
 *          iframe instead of pretending to be text.
 * Right  — the DSH session mirror owned by its own component.
 *
 * It never talks to a plugin-owned model panel: the only APIs used are the
 * existing same-origin management API and, in the right column, the real DSH
 * session service. Loading / error states stay explicit so the workspace can
 * fall back to the legacy management iframe when the probe fails.
 */

/** Matches config.apiPrefix's default; refined from the management page's meta. */
const DEFAULT_MANAGEMENT_API_BASE = '/knowledge-api/v1'
const CLIENT_HEADERS = { accept: 'application/json', 'x-dsh-knowledge-client': 'management-web' } as const
/** Small LRU of preview Blob URLs so switching files does not refetch/redecode large PDFs. */
const previewBlobCache = new Map<string, string>()
function rememberPreviewBlob(key: string, url: string): void {
  const previous = previewBlobCache.get(key)
  if (previous !== undefined) URL.revokeObjectURL(previous)
  previewBlobCache.set(key, url)
  while (previewBlobCache.size > 8) {
    const oldest = previewBlobCache.keys().next().value as string | undefined
    if (oldest === undefined) break
    const stale = previewBlobCache.get(oldest)
    previewBlobCache.delete(oldest)
    if (stale !== undefined) URL.revokeObjectURL(stale)
  }
}
const DOCUMENT_PAGE_LIMIT = 200
const TITLE_LIMIT = 200
/** Extensions served as editable text; everything else is a source file preview. */
const TEXT_EXTENSIONS = new Set([  'md', 'markdown', 'mdx', 'txt', 'text', 'csv', 'tsv', 'json', 'jsonl',
  'yaml', 'yml', 'toml', 'ini', 'log', 'xml', 'html', 'htm', 'css',
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'sql', 'rs', 'go', 'py', 'sh',
])

interface KnowledgeBaseEntry {
  id: string
  name: string
  count: number
}

/** One flat file-list row: a knowledge document, never a folder. */
interface RepoDocument {
  id: string
  title: string
  knowledgeBaseId: string
  relPath: string
  group: string
  updatedAt: string
  sourcePath?: string
  sourceSessionId?: string
  sourceOrigin?: string
  sourceTurn?: number
  remoteProvider?: string
  remoteProviderLabel?: string
  sizeBytes?: number
  artifactUrl?: string
  artifactId?: string
}

interface RepoArtifact {
  id: string
  display: string
  extension: string
  size: number
  updatedAt?: string
  path?: string
  sessionId?: string
  knowledgeBaseId?: string
  entryId?: string
}

interface DocumentPage {
  items: RepoDocument[]
  total: number
}

interface DocumentText {
  id: string
  title: string
  version: number
  body: string
}

interface DocumentTextState extends DocumentText {
  editable: boolean
}

interface Selection {
  id: string
  /** Empty until the document text (or the list row) supplies a title. */
  title: string
  relPath: string
  updatedAt?: string
  knowledgeBaseId?: string
  sourcePath?: string
  sourceSessionId?: string
  sourceOrigin?: string
  sourceTurn?: number
  remoteProvider?: string
  remoteProviderLabel?: string
  sizeBytes?: number
  artifactUrl?: string
  artifactId?: string
}

class RepoRequestError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message.trim() : ''
  return message.length === 0 ? '请求失败' : message
}

async function requestJson(
  apiBase: string,
  path: string,
  signal: AbortSignal | undefined,
  init: { method?: 'GET' | 'POST' | 'PUT' | 'DELETE'; body?: unknown } = {},
): Promise<unknown> {
  const headers: Record<string, string> = { ...CLIENT_HEADERS }
  headers[CLIENT_VERSION_HEADER] = PLUGIN_VERSION
  if (init.body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(`${apiBase}/${path}`, {
    method: init.method ?? 'GET',
    credentials: 'include',
    cache: 'no-store',
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    ...(signal === undefined ? {} : { signal }),
  })
  if (!response.ok) {
    let message = `请求失败（HTTP ${response.status}）`
    try {
      const payload = await response.json() as { error?: unknown }
      if (typeof payload.error === 'string' && payload.error.trim().length > 0) message = payload.error.trim()
    } catch { /* keep the status based message */ }
    const serverVersion = response.headers.get(VERSION_HEADER)
    if (response.status === 404 && (message.includes('接口不存在') || isVersionMismatch(serverVersion))) {
      throw new RepoRequestError(restartHostHint(PLUGIN_VERSION, serverVersion), response.status)
    }
    throw new RepoRequestError(message, response.status)
  }
  // DELETE 等接口可能返回 204 / 空响应体：不能直接 response.json()（会抛 Unexpected end of JSON input）。
  if (response.status === 204) return undefined
  const text = await response.text()
  if (text.trim().length === 0) return undefined
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text as unknown
  }
}

function asArray(value: unknown, keys: readonly string[] = ['items']): unknown[] {
  if (Array.isArray(value)) return value
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    for (const key of keys) {
      const candidate = record[key]
      if (Array.isArray(candidate)) return candidate
    }
  }
  return []
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function asCount(value: unknown): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function normalizeBases(value: unknown): KnowledgeBaseEntry[] {
  const entries: KnowledgeBaseEntry[] = []
  for (const item of asArray(value, ['knowledgeBases'])) {
    if (item === null || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const id = asText(record.id).trim()
    if (id.length === 0) continue
    entries.push({ id, name: asText(record.name).trim() || id, count: 0 })
  }
  return entries
}

function normalizeStats(value: unknown): Map<string, number> {
  const counts = new Map<string, number>()
  for (const item of asArray(value)) {
    if (item === null || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const id = asText(record.knowledgeBaseId).trim()
    if (id.length === 0) continue
    counts.set(id, (counts.get(id) ?? 0) + asCount(record.count))
  }
  return counts
}

function isOfficeFile(path: string | undefined): boolean {
  if (path === undefined) return false
  const extension = path.toLowerCase().split('.').pop() ?? ''
  return ['pptx', 'ppt', 'docx', 'doc', 'xlsx', 'xls', 'odp', 'odt', 'ods'].includes(extension)
}

function normalizeArtifacts(value: unknown): RepoArtifact[] {
  const items: RepoArtifact[] = []
  for (const item of asArray(value, ['artifacts'])) {
    if (item === null || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const id = asText(record.id).trim()
    if (id.length === 0) continue
    const display = asText(record.display).trim()
    items.push({
      id,
      display: display.length > 0 ? display : id,
      extension: asText(record.extension).trim(),
      size: asCount(record.size),
      ...(asText(record.updatedAt).trim() === '' ? {} : { updatedAt: asText(record.updatedAt).trim() }),
      ...(asText(record.path).trim() === '' ? {} : { path: asText(record.path).trim() }),
      ...(asText(record.sessionId).trim() === '' ? {} : { sessionId: asText(record.sessionId).trim() }),
      ...(asText(record.knowledgeBaseId).trim() === '' ? {} : { knowledgeBaseId: asText(record.knowledgeBaseId).trim() }),
  ...(asText(record.entryId).trim() === '' ? {} : { entryId: asText(record.entryId).trim() }),
    })
  }
  return items
}


/** Render stored Markdown for read-only surfaces through the single shared safe renderer. */
function renderMarkdownSafe(markdown: string): string {
  try { return renderMarkdown(markdown) } catch { return '' }
}

function readStoredWidth(key: string, fallback: number): number {
  try {
    const raw = globalThis.localStorage?.getItem(key)
    const value = raw === null || raw === undefined ? Number.NaN : Number(raw)
    return Number.isFinite(value) && value >= 160 && value <= 640 ? value : fallback
  } catch { return fallback }
}

function storeWidth(key: string, value: number): void {
  try { globalThis.localStorage?.setItem(key, String(Math.round(value))) } catch { /* private mode */ }
}

/** Editor type scale: percentage of the responsive base size, kept per machine. */
const EDITOR_FONT_KEY = 'dsh-knowledge.editor-font'
const EDITOR_FONT_STEPS = [90, 100, 110, 125, 140] as const
function readEditorFont(): number {
  try {
    const raw = globalThis.localStorage?.getItem(EDITOR_FONT_KEY)
    const value = raw === null || raw === undefined ? Number.NaN : Number(raw)
    return (EDITOR_FONT_STEPS as readonly number[]).includes(value) ? value : 100
  } catch { return 100 }
}
function storeEditorFont(value: number): void {
  try { globalThis.localStorage?.setItem(EDITOR_FONT_KEY, String(value)) } catch { /* private mode */ }
}

/** Drag a column boundary; the document column keeps the remaining space. */
function startColumnDrag(event: { clientX: number; preventDefault(): void }, start: number, apply: (width: number) => void, side: 'files' | 'rail'): void {
  event.preventDefault()
  const origin = event.clientX
  const move = (moveEvent: PointerEvent): void => {
    const delta = moveEvent.clientX - origin
    const next = side === 'files' ? start + delta : start - delta
    apply(Math.max(170, Math.min(620, next)))
  }
  const up = (): void => {
    globalThis.removeEventListener('pointermove', move)
    globalThis.removeEventListener('pointerup', up)
    document.body.classList.remove('dsh-knowledge-column-dragging')
  }
  document.body.classList.add('dsh-knowledge-column-dragging')
  globalThis.addEventListener('pointermove', move)
  globalThis.addEventListener('pointerup', up)
}


/** Read an archived text artifact's real content for in-place editing. */
async function fetchArtifactText(apiBase: string, artifactId: string, signal: AbortSignal): Promise<DocumentTextState> {
  const response = await fetch(`${apiBase}/artifacts/${encodeURIComponent(artifactId)}/raw`, {
    credentials: 'include',
    cache: 'no-store',
    headers: { ...CLIENT_HEADERS, accept: 'text/*, */*' },
    signal,
  })
  if (!response.ok) throw new RepoRequestError(`读取失败（HTTP ${response.status}）`, response.status)
  return { id: artifactId, title: '', version: 0, body: await response.text(), editable: true }
}
function fileNameOfPath(path: string): string {
  const parts = path.split(/[\\/]/u)
  return parts[parts.length - 1] ?? path
}

function toSelection(document: RepoDocument): Selection {
  return {
    id: document.id,
    title: document.title,
    relPath: document.relPath,
    ...(document.knowledgeBaseId.length === 0 ? {} : { knowledgeBaseId: document.knowledgeBaseId }),
    ...(document.sourcePath === undefined ? {} : { sourcePath: document.sourcePath }),
    ...(document.sourceSessionId === undefined ? {} : { sourceSessionId: document.sourceSessionId }),
    ...(document.sourceOrigin === undefined ? {} : { sourceOrigin: document.sourceOrigin }),
    ...(document.sourceTurn === undefined ? {} : { sourceTurn: document.sourceTurn }),
    ...(document.artifactUrl === undefined ? {} : { artifactUrl: document.artifactUrl }),
    ...(document.artifactId === undefined ? {} : { artifactId: document.artifactId }),
    ...(document.updatedAt.length === 0 ? {} : { updatedAt: document.updatedAt }),
  }
}

/** Poll one background upload job; OCR runs after it and never fails the job. */
async function waitForUpload(
  apiBase: string,
  jobId: string,
  fileName: string,
  report: (message: string) => void,
): Promise<void> {
  const deadline = Date.now() + 10 * 60_000
  while (Date.now() < deadline) {
    await new Promise(resolve => globalThis.setTimeout(resolve, 900))
    const state = await requestJson(apiBase, `documents/upload/${encodeURIComponent(jobId)}`, undefined)
      .catch(() => undefined) as { status?: string; error?: string } | undefined
    if (state === undefined) continue
    if (state.status === 'completed') return
    if (state.status === 'failed') {
      throw new Error(`${fileName} 已上传，但解析失败：${state.error ?? '未知原因'}`)
    }
    report(`${fileName} · ${state.status === 'processing' ? '解析中…' : '排队中…'}`)
  }
  throw new Error(`${fileName} 解析超时，文件已保存，稍后可在列表里查看`)
}

function matchesQuery(document: RepoDocument, query: string): boolean {
  if (query.length === 0) return true
  return `${document.title}\n${document.relPath}`.toLowerCase().includes(query)
}

/** File rows shared by every folder, so a row looks the same wherever it appears. */
function FileRows({ items, selectedId, onOpen, onMenu, selectMode, checkedIds, onToggleCheck, query }: {
  items: readonly RepoDocument[]
  selectedId: string | undefined
  onOpen: (document: RepoDocument) => void
  onMenu?: (document: RepoDocument, event: React.MouseEvent) => void
  onMenuBase?: (event: React.MouseEvent) => void
  selectMode?: boolean
  checkedIds?: ReadonlySet<string>
  onToggleCheck?: (id: string) => void
  query?: string | undefined
}) {
  return (
    <ul className="dsh-knowledge-repo-file-list">
      {items.map(document => {
        const isChecked = Boolean(selectMode && checkedIds?.has(document.id))
        return (
          <li key={document.id}>
            <button
              type="button"
              className={`dsh-knowledge-repo-file${selectedId === document.id ? ' is-active' : ''}`}
              aria-current={selectedId === document.id ? 'page' : undefined}
              title={document.sourcePath ?? document.relPath}
              style={isChecked ? { background: 'rgba(239,68,68,0.1)' } : undefined}
              onClick={() => selectMode && onToggleCheck ? onToggleCheck(document.id) : onOpen(document)}
              onContextMenu={event => { if (onMenu !== undefined) { event.preventDefault(); onMenu(document, event) } }}
            >
              {selectMode && (
                <input type="checkbox" readOnly checked={isChecked} style={{ margin: '0 4px 0 0', flexShrink: 0 }} />
              )}
              <span className="dsh-knowledge-repo-file-icon" data-ext={(document.relPath || document.title).split('.').pop()?.toLowerCase()}>
                {(document.relPath || document.title).split('.').pop()?.slice(0, 3).toUpperCase() || 'FILE'}
              </span>
              <span className="dsh-knowledge-repo-file-text">
                <span className="dsh-knowledge-repo-file-name"><HighlightText text={document.title} query={query} /></span>
              </span>
            </button>
          </li>
        )
      })}
    </ul>
  )
}

interface RepoFolderNode {
  name: string
  path: string
  folders: Map<string, RepoFolderNode>
  items: RepoDocument[]
  totalCount: number
}

function splitGroupSegments(group: string): string[] {
  const trimmed = group.trim()
  if (trimmed.length === 0) return []
  return trimmed
    .split(/\s*(?:\/|·)\s*/u)
    .map(part => part.trim())
    .filter(part => part.length > 0)
}

function buildRepoFolderTree(items: readonly RepoDocument[]): RepoFolderNode {
  const root: RepoFolderNode = { name: '', path: '', folders: new Map(), items: [], totalCount: 0 }
  for (const row of items) {
    const segments = splitGroupSegments(row.group)
    let cursor = root
    cursor.totalCount += 1
    for (const seg of segments) {
      let child = cursor.folders.get(seg)
      if (child === undefined) {
        child = {
          name: seg,
          path: cursor.path.length > 0 ? `${cursor.path}/${seg}` : seg,
          folders: new Map(),
          items: [],
          totalCount: 0,
        }
        cursor.folders.set(seg, child)
      }
      child.totalCount += 1
      cursor = child
    }
    cursor.items.push(row)
  }
  return root
}

function FolderTreeRows({
  items,
  selectedId,
  forceExpand,
  onOpen,
  onMenu,
  selectMode,
  checkedIds,
  onToggleCheck,
  query,
}: {
  items: readonly RepoDocument[]
  selectedId: string | undefined
  forceExpand: boolean
  onOpen: (row: RepoDocument) => void
  onMenu?: (document: RepoDocument, event: React.MouseEvent) => void
  selectMode?: boolean
  checkedIds?: ReadonlySet<string>
  onToggleCheck?: (id: string) => void
  query?: string | undefined
}) {
  const tree = useMemo(() => buildRepoFolderTree(items), [items])
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set())
  const toggleFolder = (folderPath: string) => {
    setCollapsed(prev => {
      const next = new Set(prev)
      if (next.has(folderPath)) next.delete(folderPath)
      else next.add(folderPath)
      return next
    })
  }
  if (tree.folders.size === 0) {
    return (
      <FileRows
        items={items}
        selectedId={selectedId}
        onOpen={onOpen}
        {...onMenu === undefined ? {} : { onMenu }}
        {...selectMode === undefined ? {} : { selectMode }}
        {...checkedIds === undefined ? {} : { checkedIds }}
        {...onToggleCheck === undefined ? {} : { onToggleCheck }}
        query={query}
      />
    )
  }
  const renderNode = (node: RepoFolderNode, depth: number): React.ReactNode => {
    const children = [...node.folders.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    return (
      <>
        {children.map(folder => {
          const isOpen = forceExpand || !collapsed.has(folder.path)
          return (
            <div key={folder.path} style={{ marginLeft: depth > 0 ? 10 : 0 }}>
              <button
                type="button"
                className="dsh-knowledge-repo-base"
                style={{ padding: '4px 6px', fontSize: 12, opacity: 0.92 }}
                aria-expanded={isOpen}
                onClick={() => toggleFolder(folder.path)}
              >
                <span className="dsh-knowledge-repo-base-chevron" aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
                <span className="dsh-knowledge-repo-base-name" style={{ fontWeight: 500 }}>{`📁 ${folder.name}`}</span>
                <small>{folder.totalCount}</small>
              </button>
              {isOpen && (
                <div style={{ marginLeft: 10, borderLeft: '1px solid rgba(148,163,184,0.22)', paddingLeft: 4 }}>
                  {renderNode(folder, depth + 1)}
                </div>
              )}
            </div>
          )
        })}
        {node.items.length > 0 && (
          <FileRows
            items={node.items}
            selectedId={selectedId}
            onOpen={onOpen}
            {...onMenu === undefined ? {} : { onMenu }}
            {...selectMode === undefined ? {} : { selectMode }}
            {...checkedIds === undefined ? {} : { checkedIds }}
            {...onToggleCheck === undefined ? {} : { onToggleCheck }}
            query={query}
          />
        )}
      </>
    )
  }
  return <>{renderNode(tree, 0)}</>
}

interface TeamBaseGroupProps {
  apiBase: string
  base: KnowledgeBaseEntry
  expanded: boolean
  selectedId: string | undefined
  query: string
  reloadToken: number
  /** Present when the base archives bytes: its manifest replaces the document page. */
  artifacts?: readonly RepoDocument[]
  onMenu?: (document: RepoDocument, event: React.MouseEvent) => void
  onMenuBase?: (event: React.MouseEvent) => void
  onToggle: () => void
  onOpen: (document: RepoDocument) => void
  onLoaded: (rows: readonly RepoDocument[]) => void
  selectMode?: boolean
  checkedIds?: ReadonlySet<string>
  onToggleCheck?: (id: string) => void
}

/**
 * One collapsible team folder. Documents load the first time it expands and stay
 * cached while it stays mounted, so collapsing never costs another request.
 */
function TeamBaseGroup({ apiBase, base, expanded, selectedId, query, reloadToken, artifacts, onToggle, onOpen, onLoaded, onMenu, onMenuBase, selectMode, checkedIds, onToggleCheck }: TeamBaseGroupProps) {
  const [state, setState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const [rows, setRows] = useState<readonly RepoDocument[]>([])
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const fetched = useRef<string>()

  useEffect(() => {
    if (!expanded) return undefined
    const token = `${reloadToken}:${attempt}`
    if (fetched.current === token) return undefined
    const controller = new AbortController()
    fetched.current = token
    setState('loading')
    setError('')
    void requestJson(apiBase, `documents?index=1&knowledgeBaseId=${encodeURIComponent(base.id)}&limit=${DOCUMENT_PAGE_LIMIT}`, controller.signal)
      .then(value => {
        if (controller.signal.aborted) {
          // 请求被取消（例如列表提前折叠/父组件重渲染）时不能把 token 留成“已加载”，
          // 否则下次展开会直接跳过请求并显示空列表。
          if (fetched.current === token) fetched.current = undefined
          return
        }
        const next = normalizeDocumentPage(value).items
          .filter(row => isAllowedRepoFile(row.sourcePath ?? row.relPath ?? row.title))
          .sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')))
        setRows(next)
        setState('ready')
        onLoaded(next)
      })
      .catch(failure => {
        if (controller.signal.aborted) {
          if (fetched.current === token) fetched.current = undefined
          return
        }
        setError(errorMessage(failure))
        setState('error')
      })
    return () => { controller.abort() }
    // artifacts 只参与渲染层合并，不触发请求；把它放进依赖会让父组件每次重渲染都
    // 取消正在进行的加载并永久停在旧状态。
  }, [apiBase, attempt, base.id, expanded, reloadToken])

  // Archived rows and knowledge documents are merged: a base can hold both, and
  // the artifact manifest alone is not a complete listing.
  const source = useMemo(() => {
    const seen = new Set<string>()
    const merged: RepoDocument[] = []
    for (const row of [...(artifacts ?? []), ...rows]) {
      if (seen.has(row.id)) continue
      seen.add(row.id)
      merged.push(row)
    }
    return merged
  }, [artifacts, rows])
  const visible = useMemo(() => source.filter(row => matchesQuery(row, query)), [source, query])
  return (
    <section className="dsh-knowledge-repo-group dsh-knowledge-repo-base-group">
      <button
        type="button"
        className={`dsh-knowledge-repo-base${expanded ? ' is-open' : ''}`}
        aria-expanded={expanded}
        onClick={onToggle}
        onContextMenu={event => { if (onMenuBase !== undefined) onMenuBase(event) }}
      >
        <span className="dsh-knowledge-repo-base-chevron" aria-hidden="true">{expanded ? '▾' : '▸'}</span>
        <span className="dsh-knowledge-repo-base-name">{base.name}</span>
        <small>{base.count}</small>
      </button>
      {expanded && (
        <div className="dsh-knowledge-repo-base-body">
          {state === 'loading' && artifacts === undefined && <p className="dsh-knowledge-repo-hint" role="status">正在读取…</p>}
          {state === 'error' && (
            <div className="dsh-knowledge-repo-error-block" role="alert">
              <p>{error}</p>
              <button type="button" onClick={() => setAttempt(value => value + 1)}>重试</button>
            </div>
          )}
          {visible.length > 0
      ? <FolderTreeRows
        items={visible}
        selectedId={selectedId}
        forceExpand={query.trim().length > 0}
        onOpen={onOpen}
        query={query}
                {...onMenu === undefined ? {} : { onMenu }}
                {...selectMode === undefined ? {} : { selectMode }}
                {...checkedIds === undefined ? {} : { checkedIds }}
                {...onToggleCheck === undefined ? {} : { onToggleCheck }}
              />
            : state === 'ready' || artifacts !== undefined
              ? <p className="dsh-knowledge-repo-hint">{query.length > 0 ? '没有匹配的文件。' : '这个知识库还没有可显示的文件。'}</p>
              : null}
        </div>
      )}
    </section>
  )
}

function normalizeDocumentPage(value: unknown): DocumentPage {
  const items: RepoDocument[] = []
  for (const item of asArray(value, ['items', 'documents'])) {
    if (item === null || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const id = asText(record.id).trim()
    if (id.length === 0) continue
    const relPath = asText(record.relPath).trim()
    const sourcePath = asText(record.sourcePath).trim()
    const sourceSessionId = asText(record.sourceSessionId).trim()
    const sourceOrigin = asText(record.sourceOrigin).trim()
    const sourceTurn = typeof record.sourceTurn === 'number' && Number.isInteger(record.sourceTurn) ? record.sourceTurn : undefined
    const remoteProvider = asText(record.remoteProvider).trim()
    const remoteProviderLabel = asText(record.remoteProviderLabel).trim()
    const sizeBytes = typeof record.sizeBytes === 'number' && Number.isFinite(record.sizeBytes) ? record.sizeBytes : undefined
    items.push({
      id,
      title: asText(record.title).trim() || relPath || id,
      knowledgeBaseId: asText(record.knowledgeBaseId).trim(),
      relPath,
      group: asText(record.group),
      updatedAt: asText(record.updatedAt),
      ...(sourcePath.length === 0 ? {} : { sourcePath }),
      ...(sourceSessionId.length === 0 ? {} : { sourceSessionId }),
      ...(sourceOrigin.length === 0 ? {} : { sourceOrigin }),
      ...(sourceTurn === undefined ? {} : { sourceTurn }),
      ...(remoteProvider.length === 0 ? {} : { remoteProvider }),
      ...(remoteProviderLabel.length === 0 ? {} : { remoteProviderLabel }),
      ...(sizeBytes === undefined ? {} : { sizeBytes }),
    })
  }
  const total = value !== null && typeof value === 'object' ? (value as Record<string, unknown>).total : undefined
  return { items, total: Math.max(asCount(total), items.length) }
}

function normalizeDocumentText(value: unknown): DocumentTextState | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const id = asText(record.id).trim()
  if (id.length === 0) return undefined
  return {
    id,
    title: asText(record.title).trim(),
    version: typeof record.version === 'number' && Number.isFinite(record.version) ? record.version : 0,
    body: typeof record.body === 'string' ? record.body : '',
    editable: record.editable !== false,
  }
}

/** Prefer the page's own API-prefix meta so a custom `apiPrefix` keeps working. */
export function apiBaseFromManagementHtml(html: string): string | undefined {
  const tags = html.match(/<meta\b[^>]*>/giu) ?? []
  for (const tag of tags) {
    if (!/name\s*=\s*["']dsh-knowledge-api["']/iu.test(tag)) continue
    const content = /content\s*=\s*["']([^"']*)["']/iu.exec(tag)?.[1]?.trim() ?? ''
    const normalized = content.replace(/\/+$/u, '')
    if (normalized.startsWith('/') && !normalized.startsWith('//')) return withBrowserBasePath(normalized)
  }
  return undefined
}

async function discoverApiBase(pagePath: string, signal: AbortSignal): Promise<string> {
  try {
    const response = await fetch(pagePath, {
      credentials: 'include',
      cache: 'no-store',
      headers: { accept: 'text/html' },
      signal,
    })
    if (response.ok) {
      const discovered = apiBaseFromManagementHtml(await response.text())
      if (discovered !== undefined) return discovered
    }
  } catch {
    // A page that cannot be read keeps the documented default prefix.
  }
  return withBrowserBasePath(DEFAULT_MANAGEMENT_API_BASE)
}

function sourceExtension(sourcePath: string | undefined): string {
  if (sourcePath === undefined || sourcePath.length === 0) return ''
  const name = sourcePath.split(/[\\/]/u).pop() ?? ''
  const dot = name.lastIndexOf('.')
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase()
}

/** True when the document body is editable text rather than a binary source. */
export function isEditableTextDocument(sourcePath: string | undefined): boolean {
  const extension = sourceExtension(sourcePath)
  if (extension.length === 0) return true
  return TEXT_EXTENSIONS.has(extension)
}

/**
 * Indexed archival documents may carry a path that names the archived blob (a
 * content hash with no extension) instead of the original file. The display
 * name always keeps it, so it decides the format when the path cannot.
 */
export function isTextSelection(selection: { sourcePath?: string | undefined; relPath?: string | undefined; title?: string | undefined }): boolean {
  // 原始文件扩展名优先：上传的 pptx/pdf 等二进制文件的 relPath 是知识文档的
  // Markdown 表示（如 "123.pptx--uuid.md"），不能被 relPath 的 .md 误判成文本。
  const original = selection.sourcePath?.trim() ?? ''
  const sourceExt = sourceExtension(original)
  const sourceIsUrl = /^[a-z][a-z0-9+.-]*:\/\//iu.test(original)
  if (sourceExt.length > 0 && !sourceIsUrl) return TEXT_EXTENSIONS.has(sourceExt)
  // 网页抓取可能只有外部 URL；此时再看标题和知识文档的 relPath。
  const titleExt = sourceExtension(selection.title)
  if (titleExt.length > 0) return TEXT_EXTENSIONS.has(titleExt)
  const relExt = sourceExtension(selection.relPath)
  if (relExt.length > 0) return TEXT_EXTENSIONS.has(relExt)
  return true
}


/** Inject the click-to-edit bridge into an HTML document rendered in the frame. */
function htmlEditableDocument(html: string, token: string): string {
  const bridge = [
    '<style data-html-fit-style>'
    + 'html,body{max-width:100%;overflow-x:hidden}body{box-sizing:border-box}'
    + 'img,video,svg,canvas{max-width:100%;height:auto}'
    + 'table{max-width:100%;table-layout:auto;word-break:break-word}'
    + 'pre,code{white-space:pre-wrap;word-break:break-word;max-width:100%}'
    + '</style>',
    '<style data-html-visual-editor>[contenteditable="true"]{cursor:text;outline:1px dashed transparent;outline-offset:3px}[contenteditable="true"]:hover{outline-color:rgba(47,111,208,.6)}[contenteditable="true"]:focus{outline:2px solid #2f6fd0;background:rgba(47,111,208,.06)}</style>',
    '<script data-html-visual-editor>',
    `(() => {
      const token = ${JSON.stringify(token)};
      const hasDirectText = (el) => { for (const node of el.childNodes) { if (node.nodeType === 3 && node.nodeValue.trim() !== "") return true } return false };
      const enable = () => { document.querySelectorAll("body *").forEach((el) => { if (el.closest("script,style,svg,[data-html-visual-editor]")) return; if (el.isContentEditable) return; if (hasDirectText(el) || el.tagName === "BUTTON" || el.tagName === "A") { el.setAttribute("contenteditable", "true"); el.setAttribute("spellcheck", "true") } }) };
      const serialize = () => { const clone = document.documentElement.cloneNode(true); clone.querySelectorAll("[data-html-visual-editor]").forEach((el) => el.remove()); clone.querySelectorAll("[contenteditable]").forEach((el) => el.removeAttribute("contenteditable")); clone.querySelectorAll("[spellcheck]").forEach((el) => el.removeAttribute("spellcheck")); return "<!doctype html>\\n" + clone.outerHTML };
      const send = () => parent.postMessage({ type: "dsh-knowledge-html-edit", token, html: serialize() }, "*");
      document.addEventListener("DOMContentLoaded", enable); enable();
  // 宽表格与超宽内容自动缩放到容器宽度（最多缩到 55%），避免撑出页面。
  const fitWidth = () => {
    const viewport = document.documentElement.clientWidth || window.innerWidth;
    if (viewport <= 0) return;
    document.body.style.zoom = "";
    const bodyWidth = document.body.scrollWidth;
    if (bodyWidth > viewport + 4) {
      const ratio = Math.max(0.55, viewport / bodyWidth);
      document.body.style.zoom = String(ratio);
      return;
    }
    for (const table of document.querySelectorAll("table")) {
      table.style.zoom = "";
      const parentWidth = (table.parentElement && table.parentElement.clientWidth) || viewport;
      if (table.scrollWidth > parentWidth + 4) {
        table.style.zoom = String(Math.max(0.55, parentWidth / table.scrollWidth));
      }
    }
  };
  document.addEventListener("DOMContentLoaded", fitWidth);
  window.addEventListener("resize", fitWidth);
  new MutationObserver(() => requestAnimationFrame(fitWidth)).observe(document.documentElement, { childList: true, subtree: true });
  setTimeout(fitWidth, 60);
      new MutationObserver(enable).observe(document.documentElement, { childList: true, subtree: true });
      document.addEventListener("input", send, true);
      document.addEventListener("click", (event) => { const interactive = event.target.closest && event.target.closest("a,button"); if (interactive) event.preventDefault() }, true);
      document.addEventListener("submit", (event) => event.preventDefault(), true);
    })();`,
    '<\/script>',
  ].join('')
  const end = html.toLowerCase().lastIndexOf('</body>')
  return end >= 0 ? html.slice(0, end) + bridge + html.slice(end) : html + bridge
}
function isHtmlSelection(selection: { sourcePath?: string | undefined; title?: string | undefined }): boolean {
  for (const candidate of [selection.sourcePath, selection.title]) {
    if (candidate === undefined) continue
    const extension = sourceExtension(candidate)
    if (extension === 'html' || extension === 'htm') return true
  }
  return false
}

function officeExtensionOf(selection: { sourcePath?: string | undefined; title?: string | undefined }): string | undefined {
  for (const candidate of [selection.title, selection.sourcePath]) {
    if (candidate === undefined) continue
    const extension = sourceExtension(candidate)
    if (OFFICE_EXTENSIONS.has(extension)) return extension
  }
  return undefined
}

const OFFICE_EXTENSIONS = new Set(['docx', 'xlsx', 'pptx', 'csv', 'tsv'])

function fileNameOf(path: string | undefined, fallback: string): string {
  if (path === undefined || path.length === 0) return fallback
  return path.split(/[\\/]/u).pop() ?? fallback
}

export interface KnowledgeNativeRepoProps {
  /** Management page path used once to read the API prefix; never rendered. */
  pagePath: string
  /** True once the workspace probe reported a usable management API. */
  enabled: boolean
  sessionId?: string | undefined
  /** Document requested from the host (citation / activity navigation). */
  targetDocumentId?: string | undefined
  /** Reports the open document title so the native strip can show it. */
  onDocumentTitle?: ((title: string | undefined) => void) | undefined
  /** Jump directly to a DSH session in the main conversation workspace. */
  onOpenSession?: ((sessionId: string) => void) | undefined
  /** Right column: receives the file currently previewed, or undefined, plus its sourceSessionId when available. */
  sessionPane?: (input: { file: { id: string; name: string; url: string; kind: 'text' | 'binary' } | undefined; apiBase: string | undefined; sourceSessionId?: string | undefined }) => ReactNode
}

export function KnowledgeNativeRepo({
  pagePath,
  enabled,
  sessionId,
  targetDocumentId,
  onDocumentTitle,
  onOpenSession,
  sessionPane,
}: KnowledgeNativeRepoProps) {
  const [apiBase, setApiBase] = useState<string>()
  const [bases, setBases] = useState<KnowledgeBaseEntry[]>([])
  const [artifacts, setArtifacts] = useState<RepoDocument[]>([])
  const [recent, setRecent] = useState<RepoDocument[]>([])
  const [openBaseId, setOpenBaseId] = useState<string>()
  const [trashIds, setTrashIds] = useState<ReadonlySet<string>>(() => {
    try {
      const stored = globalThis.localStorage?.getItem('dsh-knowledge.trash')
      const parsed: unknown = stored === null || stored === undefined ? [] : JSON.parse(stored)
      return new Set(Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string') : [])
    } catch { return new Set() }
  })
  type RepoMenu =
    | { kind: 'row'; row: RepoDocument; x: number; y: number }
    | { kind: 'folder'; folderPath: string; docs: RepoDocument[]; x: number; y: number }
    | { kind: 'base'; baseId: string; baseName: string; x: number; y: number }
    | { kind: 'document'; x: number; y: number }
    | { kind: 'home'; x: number; y: number }
  const [rowMenu, setRowMenu] = useState<RepoMenu>()
  const openRowMenu = (row: RepoDocument, event: React.MouseEvent): void => {
    setRowMenu({ kind: 'row', row, x: event.clientX, y: event.clientY })
  }
  const openBaseMenu = (baseId: string, baseName: string, event: React.MouseEvent): void => {
    event.preventDefault()
    setRowMenu({ kind: 'base', baseId, baseName, x: event.clientX, y: event.clientY })
  }
  const trashRow = async (row: RepoDocument): Promise<void> => {
    setRowMenu(undefined)
    if (apiBase === undefined) return
    try {
      await requestJson(apiBase, `entries/${encodeURIComponent(row.id)}/archive`, undefined, { method: 'POST' })
    } catch (failure) {
      // Only the server can move a file to the trash: never hide it locally
      // when the archive request failed.
      showToast(`无法移入垃圾箱：${errorMessage(failure)}`, 'error')
      return
    }
    const next = new Set(trashIds)
    next.add(row.id)
    setTrashIds(next)
    try { globalThis.localStorage?.setItem('dsh-knowledge.trash', JSON.stringify([...next])) } catch { /* ignore */ }
    if (selection?.id === row.id) setSelection(undefined)
    setReloadToken(value => value + 1)
  }
  const [rowNotice, setRowNotice] = useState('')
  const [baseDeleteBusy, setBaseDeleteBusy] = useState<string>()
  // File-management dialogs: move one document, or create a knowledge base.
  const [moveDraft, setMoveDraft] = useState<{ row: RepoDocument; baseId: string; group: string; wholeGroup: boolean }>()
  const [newBaseDraft, setNewBaseDraft] = useState<{ name: string }>()
  // 链接导入：支持网页抓取与腾讯文档 / 飞书文档 / Notion / 金山文档自动路由。
  const [clipDraft, setClipDraft] = useState<{ url: string; mode: 'append' | 'new'; baseId: string; group: string }>()
  const [clipBusy, setClipBusy] = useState(false)
  const [clipSetupGuide, setClipSetupGuide] = useState<{ label: string; hint: string; installCmd: string }>()
  // 文档右键里的常用操作：保存、重命名、定位、复制标题。
  const [renameDraft, setRenameDraft] = useState<{ id: string; title: string }>()
  const [renameBusy, setRenameBusy] = useState(false)
  const saveCurrentDocument = (): void => {
    // The editor listens for Ctrl/Cmd+S on window, so reuse the same path.
    globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true }))
    showToast('已触发保存')
  }
  const revealSelection = async (): Promise<void> => {
    setRowMenu(undefined)
    if (apiBase === undefined || selection === undefined) return
    try {
      const path = selection.artifactId !== undefined
        ? `artifacts/${encodeURIComponent(selection.artifactId)}/reveal`
        : `documents/${encodeURIComponent(selection.id)}/reveal`
      await requestJson(apiBase, path, undefined, { method: 'POST' })
    } catch (failure) {
      showToast(`无法定位文件：${errorMessage(failure)}`, 'error')
    }
  }
  const copyTitle = async (): Promise<void> => {
    setRowMenu(undefined)
    if (selection === undefined) return
    try {
      await navigator.clipboard.writeText(selection.title)
      showToast('已复制标题')
    } catch {
      showToast('浏览器拒绝写入剪贴板', 'error')
    }
  }
  const applyRename = async (): Promise<void> => {
    if (renameDraft === undefined || apiBase === undefined || renameBusy) return
    const title = renameDraft.title.trim()
    if (title.length === 0) return
    setRenameBusy(true)
    try {
      await requestJson(apiBase, `documents/${encodeURIComponent(renameDraft.id)}/rename`, undefined, { method: 'POST', body: { title } })
      setSelection(current => current === undefined ? current : { ...current, title })
      setRenameDraft(undefined)
      showToast('已重命名')
      setReloadToken(value => value + 1)
    } catch (failure) {
      showToast(`重命名失败：${errorMessage(failure)}`, 'error')
    } finally {
      setRenameBusy(false)
    }
  }
  const clipPage = async (): Promise<void> => {
    if (clipDraft === undefined || apiBase === undefined || clipBusy) return
    const url = clipDraft.url.trim()
    if (url.length === 0) return
    if (clipDraft.mode === 'append' && selection === undefined) {
      showToast('先打开一篇文档，才能追加网页内容', 'error')
      return
    }
    setClipBusy(true)
    setClipSetupGuide(undefined)
    try {
      const response = await fetch(`${apiBase}/web-clip`, {
        method: 'POST',
        credentials: 'include',
        headers: { ...CLIENT_HEADERS, 'content-type': 'application/json' },
        body: JSON.stringify({
          url,
          ...clipDraft.mode === 'append'
            ? { appendTo: selection?.id }
            : {
              ...clipDraft.baseId.length === 0 ? {} : { knowledgeBaseId: clipDraft.baseId },
              ...clipDraft.group.trim().length === 0 ? {} : { group: clipDraft.group.trim() },
            },
        }),
      })
      const accepted = await response.json().catch(() => ({})) as {
        taskId?: string
        routedByConnector?: boolean
        entryId?: string
        knowledgeBaseId?: string
        title?: string
        action?: string
        remoteSource?: { providerLabel?: string }
        code?: string
        error?: string
        connector?: { label: string; hint: string; installCmd: string }
      }
      if (!response.ok) {
        if (response.status === 422 && accepted.code === 'CONNECTOR_NOT_READY' && accepted.connector) {
          setClipSetupGuide(accepted.connector)
          return
        }
        throw new Error(accepted.error || `导入失败（HTTP ${response.status}）`)
      }
      if (accepted.routedByConnector && typeof accepted.entryId === 'string') {
        setClipDraft(undefined)
        const label = accepted.remoteSource?.providerLabel ?? '外部文档'
        showToast(accepted.action === 'updated' ? `已更新${label}：${accepted.title ?? url}` : `已导入${label}：${accepted.title ?? url}`)
        setReloadToken(value => value + 1)
        setSelection({
          id: accepted.entryId,
          title: accepted.title ?? url,
          knowledgeBaseId: accepted.knowledgeBaseId ?? clipDraft.baseId,
          relPath: `${accepted.title ?? url}.md`,
        })
        return
      }
      setClipDraft(undefined)
      if (typeof accepted.taskId !== 'string') throw new Error('后台任务没有返回编号')
      showToast('已加入后台任务，可在左侧任务面板查看进度')
      // Poll the task; the article lands in the library when it finishes.
      for (let attempt = 0; attempt < 240; attempt += 1) {
        await new Promise(resolve => globalThis.setTimeout(resolve, 1000))
        const task = await requestJson(apiBase, `tasks/${encodeURIComponent(accepted.taskId)}`, undefined)
          .catch(() => undefined) as { status?: string; error?: string; result?: { entryId?: string; title?: string; knowledgeBaseId?: string; mode?: string; words?: number } } | undefined
        if (task === undefined) continue
        if (task.status === 'failed') {
          showToast(`抓取失败：${task.error ?? '未知原因'}`, 'error')
          return
        }
        if (task.status !== 'done') continue
        const result = task.result
        const appended = result?.mode === 'append'
        showToast(appended ? `已追加到当前文档：${result?.title ?? url}` : `已保存到知识库：${result?.title ?? url}`)
        setReloadToken(value => value + 1)
        if (!appended && typeof result?.entryId === 'string') {
          setSelection({
            id: result.entryId,
            title: result.title ?? url,
            relPath: '',
            ...result.knowledgeBaseId === undefined ? {} : { knowledgeBaseId: result.knowledgeBaseId },
          })
        }
        return
      }
      showToast('抓取仍在后台进行，请稍后在任务面板查看', 'error')
    } catch (failure) {
      showToast(`抓取失败：${errorMessage(failure)}`, 'error')
    } finally {
      setClipBusy(false)
    }
  }
  const [manageBusy, setManageBusy] = useState(false)
  const revealRow = async (row: RepoDocument): Promise<void> => {
    setRowMenu(undefined)
    if (apiBase === undefined) return
    try {
      const path = row.artifactId !== undefined
        ? `artifacts/${encodeURIComponent(row.artifactId)}/reveal`
        : `documents/${encodeURIComponent(row.id)}/reveal`
      await requestJson(apiBase, path, undefined, { method: 'POST' })
    } catch (failure) {
      showToast(`无法定位文件：${errorMessage(failure)}`, 'error')
    }
  }
  const favoriteRow = async (row: RepoDocument): Promise<void> => {
    setRowMenu(undefined)
    if (apiBase === undefined) return
    try {
      let favBase = bases.find(item => item.name === '我的收藏')
      if (favBase === undefined) {
        const created = await requestJson(apiBase, 'knowledge-bases', undefined, {
          method: 'POST',
          body: {
            draft: {
              name: '我的收藏',
              description: '用户点击收藏按钮主动保存的对话摘录与重点文档（按 对话收藏 / 文档收藏 分层）。',
              defaultTags: ['我的收藏'],
              extractionInstructions: '只收录用户显式收藏的内容，不自动改写。',
              writebackPolicy: 'conservative',
            },
          },
        }) as { id?: string; name?: string }
        if (typeof created.id === 'string' && created.id.length > 0) {
          favBase = { id: created.id, name: created.name || '我的收藏', count: 0 }
        }
      }
      if (favBase === undefined) throw new Error('无法定位「我的收藏」知识库')
      const textData = await requestJson(apiBase, `docs/${encodeURIComponent(row.id)}/text`, undefined) as { body?: string; content?: string }
      const body = typeof textData.body === 'string' ? textData.body : (typeof textData.content === 'string' ? textData.content : row.title)
      await requestJson(apiBase, 'entries', undefined, {
        method: 'POST',
        body: {
          draft: {
            knowledgeBaseId: favBase.id,
            title: row.title,
            body,
            group: '文档收藏',
            type: 'fact',
            scope: { kind: 'global' },
            confidence: 0.9,
            tags: ['我的收藏', '文档收藏'],
          },
        },
      })
      showToast(`已收藏「${row.title}」到「我的收藏 / 文档收藏」`)
      refresh()
    } catch (error) {
      showToast(`收藏失败：${errorMessage(error)}`, 'error')
    }
  }
  const openMoveDialog = (row: RepoDocument): void => {
    setRowMenu(undefined)
    setMoveDraft({ row, baseId: row.knowledgeBaseId || bases[0]?.id || '', group: '', wholeGroup: false })
  }
  const applyMove = async (): Promise<void> => {
    if (moveDraft === undefined || apiBase === undefined || manageBusy) return
    setManageBusy(true)
    try {
      const { row, baseId, group, wholeGroup } = moveDraft
      if (wholeGroup) {
        const result = await requestJson(apiBase, 'document-groups/move', undefined, {
          method: 'POST',
          body: {
            knowledgeBaseId: row.knowledgeBaseId,
            group: row.group,
            targetKnowledgeBaseId: baseId || row.knowledgeBaseId,
            ...group.trim().length === 0 ? {} : { targetGroup: group.trim() },
          },
        }) as { moved?: number }
        showToast(`已移动分组「${group.trim() || row.group}」，共 ${result?.moved ?? 0} 篇`)
      } else {
        if (baseId.length > 0 && baseId !== row.knowledgeBaseId) {
          await requestJson(apiBase, `documents/${encodeURIComponent(row.id)}/move`, undefined, { method: 'POST', body: { knowledgeBaseId: baseId } })
        }
        if (group.trim().length > 0) {
          await requestJson(apiBase, 'document-groups', undefined, { method: 'POST', body: { knowledgeBaseId: baseId || row.knowledgeBaseId, ids: [row.id], group: group.trim() } })
        }
        showToast('已移动')
      }
      setMoveDraft(undefined)
      setReloadToken(value => value + 1)
    } catch (failure) {
      showToast(`移动失败：${errorMessage(failure)}`, 'error')
    } finally {
      setManageBusy(false)
    }
  }
  const createBaseFromMenu = async (): Promise<void> => {
    if (newBaseDraft === undefined || apiBase === undefined || manageBusy) return
    const name = newBaseDraft.name.trim()
    if (name.length === 0) return
    setManageBusy(true)
    try {
      await requestJson(apiBase, 'knowledge-bases', undefined, {
        method: 'POST',
        body: { draft: { name, description: `${name}（由资料库创建）`, defaultTags: [], extractionInstructions: '', writebackPolicy: 'conservative' } },
      })
      setNewBaseDraft(undefined)
      showToast(`已创建知识库「${name}」`)
      setReloadToken(value => value + 1)
    } catch (failure) {
      showToast(`创建知识库失败：${errorMessage(failure)}`, 'error')
    } finally {
      setManageBusy(false)
    }
  }
  const [toast, setToast] = useState<{ text: string; tone: 'info' | 'error' }>()
  const toastTimer = useRef<ReturnType<typeof globalThis.setTimeout>>()
  const showToast = (value: string, tone: 'info' | 'error' = 'info'): void => {
    setToast({ text: value, tone })
    globalThis.clearTimeout(toastTimer.current)
    if (tone === 'info') toastTimer.current = globalThis.setTimeout(() => setToast(undefined), 5000)
  }
  /** Manual recognition for one archived file (images and scanned PDFs). */
  const ocrRow = async (row: RepoDocument): Promise<void> => {
    setRowMenu(undefined)
    if (apiBase === undefined) return
    const artifactId = row.artifactId
    if (artifactId === undefined) {
      showToast('只有归档的图片或 PDF 才能手动识别', 'error')
      return
    }
    showToast('正在识别，请稍候…')
    try {
      const result = await requestJson(apiBase, `artifacts/${encodeURIComponent(artifactId)}/ocr`, undefined, { method: 'POST', body: { entryId: row.id } })
      const rec = result !== null && typeof result === 'object' ? result as Record<string, unknown> : {}
      const chars = asCount(rec.chars)
      const savedId = asText(rec.entryId)
      const savedTitle = asText(rec.title) || `${row.title} (OCR).md`
      const savedKbId = asText(rec.knowledgeBaseId) || row.knowledgeBaseId
      showToast(`识别完成（${chars} 字），已保存为「${savedTitle}」`)
      setReloadToken(value => value + 1)
      if (savedId.length > 0) {
        setWikiView(false)
        setConfigView(false)
        selectDocument({ id: savedId, knowledgeBaseId: savedKbId, title: savedTitle, relPath: savedTitle })
      }
    } catch (failure) {
      showToast(`识别失败：${errorMessage(failure)}`, 'error')
    }
  }
  const [indexState, setIndexState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const [indexError, setIndexError] = useState('')
  // 后台任务面板：抓取、上传、识别都在这里显示进度，不再阻塞界面。
  interface RepoTask { id: string; kind: string; title: string; progress: number; status: 'queued' | 'running' | 'done' | 'failed'; detail?: string; error?: string; refId?: string }
  const [tasks, setTasks] = useState<RepoTask[]>([])
  const [tasksOpen, setTasksOpen] = useState(true)
  const [dismissedTasks, setDismissedTasks] = useState<ReadonlySet<string>>(new Set())
  // 全局待审核：同一文档的多条候选合并为一条，修改结束弹出。
  interface PendingCandidate { id: string; title: string; action: string; targetId: string; reason?: string; body: string }
  interface ReviewGroup { key: string; targetId: string; title: string; action: string; ids: string[]; reasons: string[]; body: string }
  const [candidates, setCandidates] = useState<PendingCandidate[]>([])
  const [reviewModal, setReviewModal] = useState(false)
  const [reviewAllBusy, setReviewAllBusy] = useState(false)
  const [groupDiffs, setGroupDiffs] = useState<Record<string, { before: string; after: string }>>({})
  const knownGroups = useRef<Set<string>>(new Set())
  const loadCandidates = async (autoOpen = false): Promise<void> => {
    if (apiBase === undefined) return
    try {
      const value = await requestJson(apiBase, 'candidates?status=pending&limit=100', undefined)
      const items = asArray(value).filter(item => item !== null && typeof item === 'object') as Array<Record<string, unknown>>
      const mapped = items.map(item => {
        const draft = item.draft as Record<string, unknown> | undefined
        return {
          id: asText(item.id),
          title: asText(draft?.title) || asText(item.title) || '未命名变更',
          action: asText(item.action) || 'update',
          targetId: asText(item.targetId),
          ...(asText(item.reason).length === 0 ? {} : { reason: asText(item.reason) }),
          body: asText(draft?.body),
        }
      }).filter(item => item.id.length > 0)
      setCandidates(mapped)
      const keys = new Set(mapped.map(item => item.targetId.length > 0 ? item.targetId : `new:${item.title}`))
      // 只在出现新的待审文档时自动弹窗，避免每次轮询都打扰。
      if (autoOpen && [...keys].some(key => !knownGroups.current.has(key)) && keys.size > 0) setReviewModal(true)
      knownGroups.current = keys
    } catch {
      /* an unreachable service must not break the library */
    }
  }
  useEffect(() => { void loadCandidates() }, [apiBase])
  // 轮询：AI 修改结束后自动弹出审核面板。
  useEffect(() => {
    if (apiBase === undefined) return undefined
    const timer = globalThis.setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') void loadCandidates(true)
    }, 6000)
    const onVisible = (): void => { if (document.visibilityState === 'visible') void loadCandidates(true) }
    document.addEventListener('visibilitychange', onVisible)
    return () => { globalThis.clearInterval(timer); document.removeEventListener('visibilitychange', onVisible) }
  }, [apiBase])
  const reviewGroups = useMemo<ReviewGroup[]>(() => {
    const map = new Map<string, ReviewGroup>()
    for (const item of candidates) {
      const key = item.targetId.length > 0 ? item.targetId : `new:${item.title}`
      const existing = map.get(key)
      if (existing === undefined) {
        map.set(key, {
          key,
          targetId: item.targetId,
          title: item.title,
          action: item.action,
          ids: [item.id],
          reasons: item.reason === undefined ? [] : [item.reason],
          body: item.body,
        })
        continue
      }
      existing.ids.push(item.id)
      if (item.reason !== undefined) existing.reasons.push(item.reason)
      if (item.body.length > existing.body.length) existing.body = item.body
      if (item.action === 'create') existing.action = 'create'
    }
    return [...map.values()]
  }, [candidates])
  // 打开面板时读取各文档的当前正文，用来展示改动前后。
  useEffect(() => {
    if (!reviewModal || apiBase === undefined) return undefined
    let cancelled = false
    void (async () => {
      const next: Record<string, { before: string; after: string }> = {}
      for (const group of reviewGroups) {
        if (group.targetId.length === 0) continue
        const loaded = await requestJson(apiBase, `docs/${encodeURIComponent(group.targetId)}/text`, undefined)
          .catch(() => undefined)
        if (cancelled) return
        const before = loaded === undefined ? '' : normalizeDocumentText(loaded)?.body ?? ''
        next[group.key] = { before, after: group.body }
      }
      if (!cancelled) setGroupDiffs(next)
    })()
    return () => { cancelled = true }
  }, [apiBase, reviewModal, reviewGroups])
  const reviewGroupAction = async (group: ReviewGroup, decision: 'approve' | 'reject'): Promise<void> => {
    if (apiBase === undefined || reviewAllBusy) return
    setReviewAllBusy(true)
    try {
      for (const id of group.ids) {
        await requestJson(apiBase, `candidates/${encodeURIComponent(id)}/review`, undefined, { method: 'POST', body: { decision } })
      }
      showToast(decision === 'approve' ? `已通过「${group.title}」的 ${group.ids.length} 处修改` : `已驳回「${group.title}」的修改`)
      await loadCandidates()
      setReloadToken(value => value + 1)
    } catch (failure) {
      showToast(`审核失败：${errorMessage(failure)}`, 'error')
    } finally {
      setReviewAllBusy(false)
    }
  }
  /** 一键通过：把当前所有待审候选逐条提交，失败的不影响其余。 */
  const approveAll = async (): Promise<void> => {
    if (apiBase === undefined || reviewAllBusy || candidates.length === 0) return
    setReviewAllBusy(true)
    const total = candidates.length
    let approved = 0
    const failed: string[] = []
    for (const item of candidates) {
      try {
        await requestJson(apiBase, `candidates/${encodeURIComponent(item.id)}/review`, undefined, { method: 'POST', body: { decision: 'approve' } })
        approved += 1
      } catch (failure) {
        failed.push(`${item.title}：${errorMessage(failure)}`)
      }
    }
    setReviewAllBusy(false)
    showToast(failed.length === 0 ? `已通过全部 ${approved} 处修改` : `通过 ${approved}/${total} 处，${failed.length} 处失败`, failed.length === 0 ? 'info' : 'error')
    await loadCandidates()
    setReloadToken(value => value + 1)
    if (failed.length === 0) setReviewModal(false)
  }
  /** 合并展示一个文档的全部改动：只显示增删行。 */
  const groupChanges = (group: ReviewGroup): Array<{ type: 'add' | 'remove'; text: string }> => {
    const diff = groupDiffs[group.key]
    if (diff === undefined) return []
    return diffLines(diff.before, diff.after)
      .filter((row): row is { type: 'add' | 'remove'; text: string; oldLine?: number; newLine?: number } => row.type !== 'same')
      .slice(0, 120)
      .map(row => ({ type: row.type, text: row.text }))
  }
  const visibleTasks = tasks.filter(task => !dismissedTasks.has(task.id))
  const activeTaskCount = visibleTasks.filter(task => task.status === 'queued' || task.status === 'running').length
  const actOnWikiTask = async (task: RepoTask, action: 'cancel' | 'retry'): Promise<void> => {
    if (apiBase === undefined || task.refId === undefined) return
    try {
      await requestJson(apiBase, `wiki/queue/${encodeURIComponent(task.refId)}/${action}`, undefined, { method: 'POST', body: {} })
      showToast(action === 'cancel' ? '已取消 Wiki 编译任务' : '已重新排队 Wiki 编译任务')
    } catch (failure) {
      showToast(`操作失败：${errorMessage(failure)}`, 'error')
    }
  }
  const taskIcon = (kind: string): ReactElement => kind === 'web-clip'
    ? <Icon.globe />
    : kind === 'folder-import'
      ? <Icon.folder />
      : kind === 'upload'
        ? <Icon.upload />
        : <Icon.file />
  const [search, setSearch] = useState('')
  const [navScope, setNavScope] = useState<'all' | 'recent' | 'artifacts'>('all')
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [filesWidth, setFilesWidth] = useState<number>(() => readStoredWidth('dsh-knowledge.col-files', 248))
  const [railWidth, setRailWidth] = useState<number>(() => readStoredWidth('dsh-knowledge.col-rail', 340))
  const searchInput = useRef<HTMLInputElement | null>(null)
  const [reloadToken, setReloadToken] = useState(0)
  const [selection, setSelection] = useState<Selection>()
  const [firstDocument, setFirstDocument] = useState<RepoDocument>()
  /** Documents seen anywhere in the tree, so host navigation can resolve a title. */
  const knownDocuments = useRef(new Map<string, RepoDocument>())
  const [creating, setCreating] = useState(false)
  const [newTitle, setNewTitle] = useState('')
  const [createError, setCreateError] = useState('')
  const [configView, setConfigView] = useState(false)
  const [wikiView, setWikiView] = useState(false)
  const [v14Workbench, setV14Workbench] = useState(true)
  const [wikiNodes, setWikiNodes] = useState<WikiGraphNodeItem[]>([])
  const [wikiSelectedSlug, setWikiSelectedSlug] = useState<string>('')
  const [wikiReloadToken, setWikiReloadToken] = useState(0)
  const [docSelectMode, setDocSelectMode] = useState(false)
  const [docCheckedIds, setDocCheckedIds] = useState<Set<string>>(new Set())
  const [docBatchDeleting, setDocBatchDeleting] = useState(false)
  const [centerCollapsed, setCenterCollapsed] = useState(false)
  const [sessionCollapsed, setSessionCollapsed] = useState(true)
  const [activeDocSourceSessionId, setActiveDocSourceSessionId] = useState<string>()
  const [homeNav, setHomeNav] = useState<HomeNavKey>('mine')
  const [openTabs, setOpenTabs] = useState<Selection[]>([])
  const [homeDocs, setHomeDocs] = useState<HomeDocItem[]>([])
  const [homeDocsLoading, setHomeDocsLoading] = useState(false)
  const [homeConnectors, setHomeConnectors] = useState<HomeConnectorItem[]>([])
  const [storageStats, setStorageStats] = useState<{ totalBytes: number; totalDocs: number }>()
  const [documentOverview, setDocumentOverview] = useState<{ total: number; totalBytes: number; byExtension: Array<{ extension: string; count: number; bytes: number }> }>()
  const [teamSyncEnabled, setTeamSyncEnabled] = useState(false)
  const [ciriBridgeEnabled, setCiriBridgeEnabled] = useState(false)
  const [configInitialTab, setConfigInitialTab] = useState<'general' | 'connectors' | 'team'>('general')
  const [deleteConfirm, setDeleteConfirm] = useState<{ rows: RepoDocument[]; folderPath?: string; step: 1 | 2; busy: boolean }>()
  const [newFileKind, setNewFileKind] = useState<NewFileKind>('md')
  const [newFileFolder, setNewFileFolder] = useState('')
  const [customFolders, setCustomFolders] = useState<string[]>(() => {
    try {
      const saved = window.localStorage.getItem('dsh-knowledge:custom-folders:v1')
      const parsed = saved ? JSON.parse(saved) : []
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : []
    } catch {
      return []
    }
  })
  const [wikiEntryFolders, setWikiEntryFolders] = useState<string[]>([])
  const [newFolderDraft, setNewFolderDraft] = useState<{ name: string }>()

  useEffect(() => {
    try {
      window.localStorage.setItem('dsh-knowledge:custom-folders:v1', JSON.stringify(customFolders))
    } catch {}
  }, [customFolders])

  const wikiExtraFolders = useMemo(() => {
    const activeBaseName = bases.find(b => b.id === openBaseId)?.name ?? bases[0]?.name ?? '我的上传'
    const merged = new Set<string>(wikiEntryFolders)
    for (const folder of customFolders) {
      const clean = folder.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
      if (clean) merged.add(`${activeBaseName}/${clean}`)
    }
    return [...merged].sort((a, b) => a.localeCompare(b, 'zh-CN'))
  }, [bases, customFolders, openBaseId, wikiEntryFolders])

  const createTypedFile = async (): Promise<void> => {
    if (apiBase === undefined) return
    const title = newTitle.trim()
    if (!title) return
    setCreateError('')
    const targetBase = bases.find(b => b.id === createBaseId) ?? bases.find(b => b.name === '我的上传') ?? bases[0]
    if (!targetBase) {
      setCreateError('暂无可用的资料库')
      return
    }
    try {
      if (newFileKind === 'docx' || newFileKind === 'xlsx' || newFileKind === 'pptx') {
        const { fileName, bytes, mime } = buildOfficeTemplateFile(newFileKind, title)
        const file = new File([new Uint8Array(bytes)], fileName, { type: mime })
        const targetFolder = newFileFolder.trim()
        setCreating(false)
        setNewTitle('')
        setNewFileFolder('')
        await uploadFiles([file], targetBase.name, targetFolder || undefined)
        return
      }
      const { fileTitle, body } = buildTextTemplate(newFileKind, title)
      const created = await requestJson(apiBase, 'entries', undefined, {
        method: 'POST',
        body: {
          draft: {
            knowledgeBaseId: targetBase.id,
            title: fileTitle,
            body,
            ...(newFileFolder.trim() ? { group: newFileFolder.trim() } : {}),
            type: 'fact',
            tags: [],
            scope: { kind: 'global' },
            confidence: 0.9,
          },
        },
      }) as { id?: string; title?: string; knowledgeBaseId?: string }
      setCreating(false)
      setNewTitle('')
      setNewFileFolder('')
      setReloadToken(value => value + 1)
      if (typeof created?.id === 'string' && created.id.length > 0) {
        openDocumentTab({
          id: created.id,
          title: created.title ?? fileTitle,
          knowledgeBaseId: created.knowledgeBaseId ?? targetBase.id,
          relPath: `${fileTitle}${newFileKind === 'md' ? '.md' : ''}`,
        })
      }
    } catch (failure) {
      setCreateError(errorMessage(failure))
    }
  }

  const moveDocToFolder = async (doc: HomeDocItem, targetFolderPath: string): Promise<void> => {
    if (apiBase === undefined) return
    try {
      await requestJson(apiBase, 'document-groups', undefined, {
        method: 'POST',
        body: { knowledgeBaseId: doc.knowledgeBaseId, ids: [doc.id], group: targetFolderPath },
      })
      showToast(targetFolderPath ? `已移动到文件夹「${targetFolderPath}」` : '已移回根目录')
      setReloadToken(value => value + 1)
    } catch (failure) {
      showToast(`移动失败：${errorMessage(failure)}`, 'error')
    }
  }

  const batchMoveDocsToFolder = async (docs: HomeDocItem[], targetFolderPath: string): Promise<void> => {
    if (apiBase === undefined || docs.length === 0) return
    try {
      const byBase = new Map<string, string[]>()
      for (const d of docs) {
        const list = byBase.get(d.knowledgeBaseId) ?? []
        list.push(d.id)
        byBase.set(d.knowledgeBaseId, list)
      }
      for (const [kbId, ids] of byBase) {
        await requestJson(apiBase, 'document-groups', undefined, {
          method: 'POST',
          body: { knowledgeBaseId: kbId, ids, group: targetFolderPath },
        })
      }
      showToast(targetFolderPath ? `已移动 ${docs.length} 个文件到「${targetFolderPath}」` : `已将 ${docs.length} 个文件移回根目录`)
      setReloadToken(value => value + 1)
    } catch (failure) {
      showToast(`批量移动失败：${errorMessage(failure)}`, 'error')
    }
  }

  const openDocumentTab = useCallback((next: Selection) => {
    setOpenTabs(prev => (prev.some(t => t.id === next.id) ? prev : [...prev, next]))
    setSelection(next)
    setWikiView(false)
    setConfigView(false)
    setSidebarCollapsed(true)
  }, [])

  const closeDocumentTab = useCallback((id: string) => {
    setOpenTabs(prev => {
      const idx = prev.findIndex(t => t.id === id)
      const nextTabs = prev.filter(t => t.id !== id)
      setSelection(cur => {
        if (cur?.id !== id) return cur
        if (nextTabs.length === 0) {
          setSessionCollapsed(true)
          return undefined
        }
        return nextTabs[Math.min(idx, nextTabs.length - 1)]
      })
      return nextTabs
    })
  }, [])

  const toggleLeftPane = (): void => {
    setSidebarCollapsed(prev => {
      const next = !prev
      if (next && centerCollapsed && sessionCollapsed) return prev
      return next
    })
  }
  const toggleCenterPane = (): void => {
    setCenterCollapsed(prev => {
      const next = !prev
      if (next && sidebarCollapsed && sessionCollapsed) return prev
      return next
    })
  }
  const toggleRightPane = (): void => {
    setSessionCollapsed(prev => {
      const next = !prev
      if (next && sidebarCollapsed && centerCollapsed) return prev
      return next
    })
  }

  const toggleDocCheck = (id: string): void => {
    setDocCheckedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const batchDeleteWikiPages = async (slugs: string[]): Promise<void> => {
    if (apiBase === undefined || slugs.length === 0) return
    await requestJson(apiBase, 'wiki/pages/batch-delete', undefined, {
      method: 'POST',
      body: { slugs },
    })
    if (slugs.includes(wikiSelectedSlug)) setWikiSelectedSlug('')
    setWikiReloadToken(v => v + 1)
  }

  const batchDeleteDocuments = async (): Promise<void> => {
    if (apiBase === undefined || docCheckedIds.size === 0 || docBatchDeleting) return
    if (!window.confirm(`确定要批量删除选中的 ${docCheckedIds.size} 篇文档吗？将同步清理其独占的 Wiki 页面。`)) return
    setDocBatchDeleting(true)
    try {
      const ids = [...docCheckedIds]
      await requestJson(apiBase, 'documents/batch-delete', undefined, {
        method: 'POST',
        body: { ids, cascadeWiki: true },
      })
      if (selection !== undefined && docCheckedIds.has(selection.id)) setSelection(undefined)
      setDocCheckedIds(new Set())
      setDocSelectMode(false)
      setReloadToken(v => v + 1)
      setWikiReloadToken(v => v + 1)
    } finally {
      setDocBatchDeleting(false)
    }
  }
  const [ocrBusy, setOcrBusy] = useState(false)
  const [ocrNotice, setOcrNotice] = useState('')
  const [ocrForm, setOcrForm] = useState<{ enabled: boolean; baseUrl: string; model: string; apiKey: string; apiKeySet: boolean; timeoutMs: number; maxPages: number }>()
  // 自动整理设置：控制接口与 OCR 设置同源，独立读写。
  interface DreamForm {
    enabled: boolean
    time: string
    timeZone: string
    baseName: string
    maxInputChars: number
    retentionDays: number
    todayTurns?: number
    lastRunDay?: string
    lastError?: string
  }
  const [dreamForm, setDreamForm] = useState<DreamForm>()
  const [dreamBusy, setDreamBusy] = useState(false)
  const [dreamNotice, setDreamNotice] = useState('')
  const [dreamDay, setDreamDay] = useState('')
  const loadDream = async (): Promise<void> => {
    try {
      const response = await fetch(withBrowserBasePath('/knowledge-control/v1/dream'), {
        credentials: 'include',
        cache: 'no-store',
        headers: { 'x-dsh-knowledge-client': 'management-web', accept: 'application/json' },
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const record = await response.json() as Record<string, unknown>
      const state = record.state !== null && typeof record.state === 'object' ? record.state as Record<string, unknown> : {}
      setDreamForm({
        enabled: record.enabled === true,
        time: asText(record.time) || '23:30',
        timeZone: asText(record.timeZone) || 'Asia/Shanghai',
        baseName: asText(record.baseName) || '每日整理',
        maxInputChars: asCount(record.maxInputChars) || 40000,
        retentionDays: asCount(record.retentionDays) || 14,
        todayTurns: asCount(record.todayTurns),
        lastRunDay: asText(state.lastRunDay),
        lastError: asText(state.lastError),
      })
    } catch (failure) {
      setDreamNotice(`读取自动整理设置失败：${errorMessage(failure)}`)
    }
  }
  const saveDream = async (): Promise<void> => {
    if (dreamForm === undefined || dreamBusy) return
    setDreamBusy(true)
    setDreamNotice('')
    try {
      const response = await fetch(withBrowserBasePath('/knowledge-control/v1/dream'), {
        method: 'PUT',
        credentials: 'include',
        headers: { 'x-dsh-knowledge-client': 'management-web', 'content-type': 'application/json' },
        body: JSON.stringify({
          enabled: dreamForm.enabled,
          time: dreamForm.time,
          timeZone: dreamForm.timeZone,
          baseName: dreamForm.baseName,
          maxInputChars: dreamForm.maxInputChars,
          retentionDays: dreamForm.retentionDays,
        }),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      setDreamNotice('已保存，下一次定时检查生效')
    } catch (failure) {
      setDreamNotice(`保存失败：${errorMessage(failure)}`)
    } finally {
      setDreamBusy(false)
    }
  }
  const runDreamNow = async (scope: { day?: string; all?: boolean } = {}): Promise<void> => {
    if (dreamBusy) return
    setDreamBusy(true)
    setDreamNotice('正在整理…')
    try {
      const response = await fetch(withBrowserBasePath('/knowledge-control/v1/dream'), {
        method: 'POST',
        credentials: 'include',
        headers: { 'x-dsh-knowledge-client': 'management-web', 'content-type': 'application/json' },
        body: JSON.stringify(scope),
      })
      const payload = await response.json().catch(() => ({})) as { status?: string; reason?: string; day?: string }
      if (!response.ok) throw new Error(payload.reason ?? `HTTP ${response.status}`)
      setDreamNotice(payload.status === 'written' ? `已生成 ${payload.day ?? ''} 的整理文档` : `未生成：${payload.reason ?? payload.status ?? '无内容'}`)
      void loadDream()
      setReloadToken(value => value + 1)
    } catch (failure) {
      setDreamNotice(`整理失败：${errorMessage(failure)}`)
    } finally {
      setDreamBusy(false)
    }
  }
  // 自定义抽取规则：注入抽取提示词，决定哪些内容能进知识库。
  const [rulesForm, setRulesForm] = useState<{ rules: string; autoIngest: boolean; wikiSchema: string; wikiProvider: string; wikiModel: string; wikiConcurrency: number; autoBuildWiki: boolean; featureRoutes: Record<string, { provider: string; model: string }>; forgetting: { enabled: boolean; halfLifeDays: number; forgetThreshold: number }; allowAgentSave: boolean; showAiKnowledgeBase: boolean; archiveFinalOnly: boolean; onboardingCompleted: boolean; enableExternalConnectors: boolean }>()
  const [onboardingDismissed, setOnboardingDismissed] = useState(false)
  const [onboardingForced, setOnboardingForced] = useState(false)
  const orderedVisibleBases = useMemo(() => {
    // 默认只展示 2 个核心知识库（会话文件 / 我的上传）；团队资料、Ciri 知识库、AI 知识库仅在配置里明确开启后才展示
    const showAiBase = rulesForm?.showAiKnowledgeBase === true
    const isAiBase = isAiKnowledgeBaseDisplayName
    const isCiriBase = (t: string) => t === 'Ciri 知识库' || t === 'Ciri 大脑'
    const isLegacyHidden = (t: string) => t === 'SoulMirror · 人格画像' || t === '每日整理' || t === '网页抓取' || t === '我的收藏'
    const rankOf = (name: string): number => {
      const t = name.trim()
      if (t === '会话文件') return 0
      if (t === '我的上传' || t === '我的资料') return 1
      if (t === '团队资料') return 2
      if (isCiriBase(t)) return 3
      if (isAiBase(t)) return 4
      return 10
    }
    return bases
      .filter(entry => {
        const t = entry.name.trim()
        if (isAiBase(t)) return showAiBase
        if (t === '团队资料') return teamSyncEnabled
        if (isCiriBase(t)) return ciriBridgeEnabled
        if (isLegacyHidden(t)) return false
        return true
      })
      .slice()
      .sort((a, b) => rankOf(a.name) - rankOf(b.name) || a.name.localeCompare(b.name, 'zh-CN'))
  }, [bases, ciriBridgeEnabled, rulesForm?.showAiKnowledgeBase, teamSyncEnabled])
  const hiddenAiBaseIds = useMemo(() => new Set(
    rulesForm?.showAiKnowledgeBase === true ? [] : bases.filter(entry => isAiKnowledgeBaseDisplayName(entry.name)).map(entry => entry.id),
  ), [bases, rulesForm?.showAiKnowledgeBase])
  const [availableWikiModels, setAvailableWikiModels] = useState<Array<{ provider: string; model: string }>>([])
  const [promptPreview, setPromptPreview] = useState('')
  const [rulesBusy, setRulesBusy] = useState(false)
  const [rulesNotice, setRulesNotice] = useState('')
  const loadRules = async (): Promise<void> => {
    if (apiBase === undefined) return
    try {
      const [value, avail] = await Promise.all([
        requestJson(apiBase, 'rules-settings', undefined),
        requestJson(apiBase, 'wiki/available-models', undefined).catch(() => ({})),
      ])
      const record = value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
      const concurrencyNum = Number(record.wikiConcurrency)
      const rawRoutes = record.featureRoutes !== null && typeof record.featureRoutes === 'object'
        ? record.featureRoutes as Record<string, { provider?: unknown; model?: unknown }>
        : {}
      const featureRoutes: Record<string, { provider: string; model: string }> = {}
      for (const [k, v] of Object.entries(rawRoutes)) {
        if (v && typeof v.provider === 'string' && typeof v.model === 'string' && v.provider && v.model) {
          featureRoutes[k] = { provider: v.provider, model: v.model }
        }
      }
      const rawForgetting = record.forgetting !== null && typeof record.forgetting === 'object'
        ? record.forgetting as { enabled?: unknown; halfLifeDays?: unknown; forgetThreshold?: unknown }
        : {}
      const halfLife = Number(rawForgetting.halfLifeDays)
      const threshold = Number(rawForgetting.forgetThreshold)
      setRulesForm({
        rules: asText(record.rules),
        autoIngest: record.autoIngest === true,
        wikiSchema: asText(record.wikiSchema),
        wikiProvider: asText(record.wikiProvider),
        wikiModel: asText(record.wikiModel),
        wikiConcurrency: Number.isFinite(concurrencyNum) && concurrencyNum >= 1 ? Math.min(6, Math.round(concurrencyNum)) : 3,
        autoBuildWiki: record.autoBuildWiki !== false,
        featureRoutes,
        forgetting: {
          enabled: rawForgetting.enabled !== false,
          halfLifeDays: Number.isFinite(halfLife) && halfLife >= 3 ? Math.min(365, Math.round(halfLife)) : 30,
          forgetThreshold: Number.isFinite(threshold) && threshold >= 0.05 ? Math.min(0.8, Math.round(threshold * 100) / 100) : 0.25,
        },
        allowAgentSave: record.allowAgentSave === true,
        showAiKnowledgeBase: record.showAiKnowledgeBase === true,
        archiveFinalOnly: record.archiveFinalOnly !== false,
        onboardingCompleted: record.onboardingCompleted === true,
        enableExternalConnectors: record.enableExternalConnectors === true,
      })
      const availRecord = avail !== null && typeof avail === 'object' ? avail as { models?: Array<{ provider: string; model: string }> } : {}
      setAvailableWikiModels(Array.isArray(availRecord.models) ? availRecord.models : [])
      const preview = record.preview !== null && typeof record.preview === 'object' ? record.preview as Record<string, unknown> : {}
      setPromptPreview(asText(preview.system))
    } catch (failure) {
      setRulesNotice(`读取自定义规则失败：${errorMessage(failure)}`)
    }
  }
  interface RuleProposalItem { id: string; rules: string; wikiSchema: string; reason: string; createdAt: number }
  const [ruleProposals, setRuleProposals] = useState<RuleProposalItem[]>([])
  const [proposalBusy, setProposalBusy] = useState(false)
  const loadRuleProposals = async (): Promise<void> => {
    try {
      const response = await fetch(withBrowserBasePath('/knowledge-control/v1/rule-proposals'), { credentials: 'include', cache: 'no-store', headers: { 'x-dsh-knowledge-client': 'management-web', accept: 'application/json' } })
      if (!response.ok) return
      const data = await response.json() as { proposals?: RuleProposalItem[] }
      setRuleProposals(Array.isArray(data.proposals) ? data.proposals : [])
    } catch { /* ignore */ }
  }
  const generateRuleProposal = async (): Promise<void> => {
    if (proposalBusy) return
    setProposalBusy(true)
    setRulesNotice('正在根据规则与 lint 结果生成建议…')
    try {
      const response = await fetch(withBrowserBasePath('/knowledge-control/v1/rule-proposals/generate'), { method: 'POST', credentials: 'include', headers: { 'x-dsh-knowledge-client': 'management-web', 'content-type': 'application/json' }, body: '{}' })
      const payload = await response.json().catch(() => ({})) as { error?: string }
      if (!response.ok) throw new Error(payload.error ?? `HTTP ${response.status}`)
      await loadRuleProposals()
      setRulesNotice('已生成规则修订建议，请在下方审批')
    } catch (failure) {
      setRulesNotice(`生成失败：${errorMessage(failure)}`)
    } finally {
      setProposalBusy(false)
    }
  }
  const decideRuleProposal = async (id: string, decision: 'approve' | 'reject'): Promise<void> => {
    if (proposalBusy) return
    setProposalBusy(true)
    try {
      const response = await fetch(withBrowserBasePath('/knowledge-control/v1/rule-proposals/decide'), { method: 'POST', credentials: 'include', headers: { 'x-dsh-knowledge-client': 'management-web', 'content-type': 'application/json' }, body: JSON.stringify({ id, decision }) })
      const payload = await response.json().catch(() => ({})) as { error?: string }
      if (!response.ok) throw new Error(payload.error ?? `HTTP ${response.status}`)
      await loadRuleProposals()
      if (decision === 'approve') { await loadRules(); setRulesNotice('已采纳规则修订') }
      else setRulesNotice('已忽略该建议')
    } catch (failure) {
      setRulesNotice(`处理失败：${errorMessage(failure)}`)
    } finally {
      setProposalBusy(false)
    }
  }
  const saveRules = async (): Promise<void> => {
    if (rulesForm === undefined || apiBase === undefined || rulesBusy) return
    setRulesBusy(true)
    setRulesNotice('')
    try {
      await requestJson(apiBase, 'rules-settings', undefined, {
        method: 'PUT',
        body: {
          rules: rulesForm.rules,
          autoIngest: rulesForm.autoIngest,
          wikiSchema: rulesForm.wikiSchema,
          wikiProvider: rulesForm.wikiProvider,
          wikiModel: rulesForm.wikiModel,
          wikiConcurrency: rulesForm.wikiConcurrency,
          autoBuildWiki: rulesForm.autoBuildWiki,
          featureRoutes: rulesForm.featureRoutes,
          forgetting: rulesForm.forgetting,
          allowAgentSave: rulesForm.allowAgentSave,
          showAiKnowledgeBase: rulesForm.showAiKnowledgeBase,
          archiveFinalOnly: rulesForm.archiveFinalOnly,
          onboardingCompleted: rulesForm.onboardingCompleted,
          enableExternalConnectors: rulesForm.enableExternalConnectors,
        },
      })
      setRulesNotice('已保存，下一次抽取与 Wiki 编译生效')
      void loadRules()
    } catch (failure) {
      setRulesNotice(`保存失败：${errorMessage(failure)}`)
    } finally {
      setRulesBusy(false)
    }
  }

  useEffect(() => {
    if (apiBase !== undefined && rulesForm === undefined) {
      void loadRules()
    }
  }, [apiBase])

  const loadOcr = async (): Promise<void> => {
    if (apiBase === undefined) return
    try {
      const value = await requestJson(apiBase, 'ocr-settings', undefined)
      const record = value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
      setOcrForm({
        enabled: record.enabled === true,
        baseUrl: asText(record.baseUrl),
        model: asText(record.model),
        apiKey: '',
        apiKeySet: record.apiKeySet === true,
        timeoutMs: asCount(record.timeoutMs) || 120000,
        maxPages: asCount(record.maxPages) || 20,
      })
    } catch (failure) { setOcrNotice(errorMessage(failure)) }
  }
  const saveOcr = async (): Promise<void> => {
    if (apiBase === undefined || ocrForm === undefined || ocrBusy) return
    setOcrBusy(true)
    setOcrNotice('')
    try {
      const patch: Record<string, unknown> = { enabled: ocrForm.enabled, baseUrl: ocrForm.baseUrl, model: ocrForm.model, timeoutMs: ocrForm.timeoutMs, maxPages: ocrForm.maxPages }
      if (ocrForm.apiKey.trim().length > 0) patch.apiKey = ocrForm.apiKey.trim()
      const saved = await requestJson(apiBase, 'ocr-settings', undefined, { method: 'PUT', body: patch })
      const record = saved !== null && typeof saved === 'object' ? saved as Record<string, unknown> : {}
      setOcrForm(current => current === undefined ? current : { ...current, apiKey: '', apiKeySet: record.apiKeySet === true })
      setOcrNotice('已保存')
    } catch (failure) {
      setOcrNotice(errorMessage(failure))
    } finally {
      setOcrBusy(false)
    }
  }
  const [folderForm, setFolderForm] = useState(false)
  const [folderPath, setFolderPath] = useState('')
  const [importingFolder, setImportingFolder] = useState(false)
  const [folderNotice, setFolderNotice] = useState('')
  const [folderError, setFolderError] = useState('')
  const importFolderAsBase = async (): Promise<void> => {
    const path = folderPath.trim()
    if (apiBase === undefined || path.length === 0 || importingFolder) return
    setImportingFolder(true)
    setFolderError('')
    setFolderNotice('')
    try {
      const result = await requestJson(apiBase, 'folders/import-as-base', undefined, { method: 'POST', body: { path } })
      const record = result !== null && typeof result === 'object' ? result as Record<string, unknown> : {}
      const name = asText(record.name)
      const imported = asCount(record.imported)
      const skipped = asCount(record.skipped)
      setFolderNotice('已创建知识库「' + name + '」：导入 ' + imported + ' 篇，跳过 ' + skipped + ' 个非文本文件')
      setFolderPath('')
      setFolderForm(false)
      setReloadToken(value => value + 1)
    } catch (failure) {
      setFolderError(errorMessage(failure))
    } finally {
      setImportingFolder(false)
    }
  }
  const [creatingBusy, setCreatingBusy] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [uploadingName, setUploadingName] = useState('')
  const [ocrProgress, setOcrProgress] = useState<{ active: number; total: number; done: number; failed: number; skipped: number; pending: number }>()
  const uploadInput = useRef<HTMLInputElement | null>(null)
  // Background recognition progress: polled while any OCR job is running.
  useEffect(() => {
    if (apiBase === undefined || !enabled) return undefined
    const controller = new AbortController()
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined
    const tick = async (): Promise<void> => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        timer = globalThis.setTimeout(() => { void tick() }, 4000)
        return
      }
      const state = await requestJson(apiBase, 'artifacts/status', controller.signal)
        .catch(() => undefined) as { recognition?: { active?: number; total?: number; done?: number; failed?: number; skipped?: number; pending?: number } } | undefined
      const listing = await requestJson(apiBase, 'tasks', controller.signal)
        .catch(() => undefined) as { tasks?: RepoTask[] } | undefined
      if (controller.signal.aborted) return
      if (Array.isArray(listing?.tasks)) setTasks(listing.tasks)
      if (controller.signal.aborted) return
      const recognition = state?.recognition
      if (recognition !== undefined && ((recognition.active ?? 0) > 0 || (recognition.pending ?? 0) > 0)) {
        setOcrProgress({
          active: recognition.active ?? 0,
          total: recognition.total ?? 0,
          done: recognition.done ?? 0,
          failed: recognition.failed ?? 0,
          skipped: recognition.skipped ?? 0,
          pending: recognition.pending ?? 0,
        })
        setReloadToken(value => (value === 0 ? value : value))
      } else {
        setOcrProgress(undefined)
      }
      timer = globalThis.setTimeout(() => { void tick() }, 2000)
    }
    void tick()
    return () => { controller.abort(); globalThis.clearTimeout(timer) }
  }, [apiBase, enabled])
  const appliedTarget = useRef<string>()
  const titleCallback = useRef(onDocumentTitle)
  titleCallback.current = onDocumentTitle

  // Start fetching the CDN editor while the library list is still loading.
  useEffect(() => { if (enabled) prewarmRichText() }, [enabled])

  // Resolve the API prefix from the management page before any data request.
  useEffect(() => {
    if (!enabled || pagePath.length === 0) {
      setApiBase(undefined)
      return undefined
    }
    const controller = new AbortController()
    void discoverApiBase(pagePath, controller.signal).then(value => {
      if (!controller.signal.aborted) setApiBase(value)
    })
    return () => { controller.abort() }
  }, [enabled, pagePath])

  /** Remember every row the tree has shown, so host navigation can resolve a title. */
  const rememberDocuments = useCallback((rows: readonly RepoDocument[]) => {
    for (const row of rows) knownDocuments.current.set(row.id, row)
  }, [])

  // Load the knowledge bases, the artifact manifest, and one row to open initially.
  useEffect(() => {
    if (!enabled || apiBase === undefined) return undefined
    const controller = new AbortController()
    setIndexState('loading')
    setIndexError('')
    void (async () => {
      try {
        const basesValue = await requestJson(apiBase, 'knowledge-bases', controller.signal)
        const nextBases = normalizeBases(basesValue)
        // Counts are cosmetic: a stats failure must never hide the file tree.
        const statsValue = await requestJson(apiBase, 'documents/stats', controller.signal).catch(() => undefined)
        if (controller.signal.aborted) return
        const counts = normalizeStats(statsValue)
        const withCounts = nextBases.map(entry => ({ ...entry, count: counts.get(entry.id) ?? 0 }))
        const artifactsValue = await requestJson(apiBase, 'artifacts?limit=200', controller.signal).catch(() => undefined)
        if (controller.signal.aborted) return
        const artifactRows = normalizeArtifacts(artifactsValue)
          .filter(artifact => isAllowedRepoFile(artifact.display))
          .map(artifact => ({
            id: artifact.entryId ?? `artifact:${artifact.id}`,
            title: fileNameOfPath(artifact.display),
            knowledgeBaseId: artifact.knowledgeBaseId ?? '',
            relPath: artifact.extension,
            group: '',
            updatedAt: artifact.updatedAt ?? '',
            artifactUrl: `artifacts/${encodeURIComponent(artifact.id)}/raw`,
            artifactId: artifact.id,
          }))
        rememberDocuments(artifactRows)
        setBases(withCounts)
        setArtifacts(artifactRows)
        // AI 知识库默认不参与初始展开和默认文档选择（除非设置中开启展示）。
        const displayBases = withCounts.filter(entry => rulesForm?.showAiKnowledgeBase === true || !isAiKnowledgeBaseDisplayName(entry.name))
        setOpenBaseId(current => {
          if (current !== undefined && displayBases.some(entry => entry.id === current)) return current
          const artifactBase = artifactRows.find(row => row.knowledgeBaseId.length > 0)?.knowledgeBaseId
          return (displayBases.find(entry => entry.id === artifactBase) ?? displayBases[0])?.id
        })
        // One real row so the center pane always starts with content; skip hidden AI base documents.
        const firstValue = await requestJson(apiBase, `documents?index=1&limit=20`, controller.signal).catch(() => undefined)
        if (controller.signal.aborted) return
        const displayBaseIds = new Set(displayBases.map(entry => entry.id))
        const firstItem = normalizeDocumentPage(firstValue).items
          .filter(row => isAllowedRepoFile(row.sourcePath ?? row.relPath ?? row.title))
          .find(row => displayBaseIds.has(row.knowledgeBaseId))
        setFirstDocument(firstItem ?? artifactRows[0])
        setIndexState('ready')
      } catch (failure) {
        if (controller.signal.aborted) return
        setIndexError(errorMessage(failure))
        setIndexState('error')
      }
    })()
    return () => { controller.abort() }
  }, [apiBase, enabled, reloadToken, rememberDocuments])

  // 最近 reads one page across every knowledge base; the tree itself stays lazy.
  useEffect(() => {
    if (!enabled || apiBase === undefined || navScope !== 'recent') return undefined
    const controller = new AbortController()
    void requestJson(apiBase, `documents?index=1&limit=${DOCUMENT_PAGE_LIMIT}`, controller.signal).then(value => {
      if (controller.signal.aborted) return
      const rows = normalizeDocumentPage(value).items
        .filter(row => isAllowedRepoFile(row.sourcePath ?? row.relPath ?? row.title))
        .filter((row): row is RepoDocument => row !== undefined)
      rememberDocuments(rows)
      setRecent(rows)
    }).catch(() => { if (!controller.signal.aborted) setRecent([]) })
    return () => { controller.abort() }
  }, [apiBase, enabled, navScope, rememberDocuments, reloadToken])

  const selectDocument = useCallback((next: Selection) => {
    setSelection(next)
    setCreating(false)
    setConfigView(false)
    setCreateError('')
    if (apiBase === undefined || !next.id.startsWith('artifact:') || next.title.trim().length === 0) return
    void requestJson(apiBase, `documents?index=1&q=${encodeURIComponent(next.title)}&limit=5`, undefined)
      .then(value => {
        const match = normalizeDocumentPage(value).items.find(row => row.title === next.title)
        if (match === undefined) return
        setSelection({
          id: match.id,
          title: match.title,
          relPath: match.relPath,
          ...((next.updatedAt ?? match.updatedAt) === undefined ? {} : { updatedAt: (next.updatedAt ?? match.updatedAt)! }),
          ...(match.knowledgeBaseId.length === 0 ? {} : { knowledgeBaseId: match.knowledgeBaseId }),
          ...(next.knowledgeBaseId === undefined ? {} : { knowledgeBaseId: next.knowledgeBaseId }),
          ...(next.artifactUrl === undefined ? {} : { artifactUrl: next.artifactUrl }),
          ...(next.artifactId === undefined ? {} : { artifactId: next.artifactId }),
        })
      })
      .catch(() => {})
  }, [apiBase])

  // 入口默认停留在文件列表页面，不自动打开第一篇文档；用户点击文件后再进入编辑器。
  useEffect(() => {
    setActiveDocSourceSessionId(selection?.sourceSessionId)
  }, [selection?.id, selection?.sourceSessionId])

  // 加载资料库主页所需的全部文件列表、连接器状态与存储统计
  useEffect(() => {
    if (!enabled || apiBase === undefined) return
    const controller = new AbortController()
    setHomeDocsLoading(true)
    const baseNameById = new Map(bases.map(b => [b.id, b.name]))
    void requestJson(apiBase, 'documents?limit=200', controller.signal)
      .then(data => {
        if (controller.signal.aborted) return
        const page = normalizeDocumentPage(data)
        const filtered = page.items
          .filter(row => !trashIds.has(row.id))
          .filter(row => !hiddenAiBaseIds.has(row.knowledgeBaseId))
          .filter(row => isAllowedRepoFile(row.sourcePath ?? row.relPath ?? row.title))
          .map(row => ({
            ...row,
            baseName: baseNameById.get(row.knowledgeBaseId) ?? '',
          }))
        setHomeDocs(filtered)
        rememberDocuments(page.items)
      })
      .catch(() => {})
      .finally(() => { if (!controller.signal.aborted) setHomeDocsLoading(false) })
    void requestJson(apiBase, 'connectors/status', controller.signal)
      .then(data => {
        if (controller.signal.aborted || !data || typeof data !== 'object') return
        const list = (data as { connectors?: HomeConnectorItem[] }).connectors
        if (Array.isArray(list)) setHomeConnectors(list)
      })
      .catch(() => {})
    void requestJson(apiBase, 'storage-stats', controller.signal)
      .then(data => {
        if (controller.signal.aborted || !data || typeof data !== 'object') return
        const rec = data as { totalBytes?: unknown; totalDocs?: unknown }
        if (typeof rec.totalBytes === 'number' && typeof rec.totalDocs === 'number') {
          setStorageStats({ totalBytes: rec.totalBytes, totalDocs: rec.totalDocs })
        }
      })
      .catch(() => {})
    void requestJson(apiBase, 'documents/overview', controller.signal)
      .then(data => {
        if (controller.signal.aborted || data === null || typeof data !== 'object') return
        const rec = data as { total?: unknown; totalBytes?: unknown; byExtension?: unknown }
        if (typeof rec.total !== 'number' || typeof rec.totalBytes !== 'number' || !Array.isArray(rec.byExtension)) return
        setDocumentOverview({
          total: rec.total, totalBytes: rec.totalBytes,
          byExtension: rec.byExtension.filter((item): item is { extension: string; count: number; bytes: number } =>
            item !== null && typeof item === 'object' && typeof (item as { extension?: unknown }).extension === 'string' && typeof (item as { count?: unknown }).count === 'number' && typeof (item as { bytes?: unknown }).bytes === 'number'),
        })
      })
      .catch(() => {})
    void requestJson(apiBase, 'team-sync/status', controller.signal)
      .then(data => {
        if (controller.signal.aborted || !data || typeof data !== 'object') return
        const settings = (data as { settings?: { enabled?: unknown } }).settings
        setTeamSyncEnabled(settings?.enabled === true)
      })
      .catch(() => { if (!controller.signal.aborted) setTeamSyncEnabled(false) })
    void requestJson(apiBase, 'ciri-bridge/status', controller.signal)
      .then(data => {
        if (controller.signal.aborted || !data || typeof data !== 'object') return
        const rec = data as { ciriServiceDetected?: unknown; settings?: { enabled?: unknown } }
        setCiriBridgeEnabled(rec.settings?.enabled === true && rec.ciriServiceDetected === true)
      })
      .catch(() => { if (!controller.signal.aborted) setCiriBridgeEnabled(false) })
    return () => { controller.abort() }
  }, [apiBase, bases, enabled, hiddenAiBaseIds, reloadToken, trashIds])

  // Host-driven navigation (citation links, knowledge activity) opens that document.
  useEffect(() => {
    if (targetDocumentId === undefined || targetDocumentId.length === 0) return
    if (appliedTarget.current === targetDocumentId) return
    appliedTarget.current = targetDocumentId
    const known = knownDocuments.current.get(targetDocumentId)
    selectDocument(known === undefined
      ? { id: targetDocumentId, title: '', relPath: '' }
      : toSelection(known))
  }, [selectDocument, targetDocumentId])

  useEffect(() => {
    const callback = titleCallback.current
    if (callback === undefined) return
    const title = selection === undefined ? undefined : selection.title.trim() || undefined
    callback(title)
  }, [selection])

  const refresh = useCallback(() => { setReloadToken(value => value + 1) }, [])
  // 右键知识库 → 删除：后端要求先归档再永久删除（default 知识库不可删）。
  const deleteBase = async (baseId: string, baseName: string): Promise<void> => {
    setRowMenu(undefined)
    if (apiBase === undefined || baseDeleteBusy !== undefined) return
    const target = bases.find(entry => entry.id === baseId)
    const count = target?.count ?? 0
    const text = count > 0
      ? `确定删除知识库「${baseName}」吗？\n\n将先归档再永久删除该知识库及其中的 ${count} 篇文档、Wiki 页面和挂载关系，删除后不可恢复。`
      : `确定删除知识库「${baseName}」吗？\n\n将先归档再永久删除该知识库及其挂载关系，删除后不可恢复。`
    if (!window.confirm(text)) return
    setBaseDeleteBusy(baseId)
    try {
      await requestJson(apiBase, `knowledge-bases/${encodeURIComponent(baseId)}/archive`, undefined, { method: 'POST' })
      await requestJson(apiBase, `knowledge-bases/${encodeURIComponent(baseId)}`, undefined, { method: 'DELETE' })
      setBases(current => current.filter(entry => entry.id !== baseId))
      setOpenBaseId(current => current === baseId ? undefined : current)
      setSelection(current => current !== undefined && current.knowledgeBaseId === baseId ? undefined : current)
      showToast(`已删除知识库「${baseName}」`)
      setReloadToken(value => value + 1)
    } catch (failure) {
      showToast(`删除知识库失败：${errorMessage(failure)}`, 'error')
    } finally {
      setBaseDeleteBusy(undefined)
    }
  }

  /** A new note joins the folder the user is currently looking at. */
  const createTargetBase = selection?.knowledgeBaseId ?? bases[0]?.id
  const [createBaseId, setCreateBaseId] = useState<string>()
  const [createGroup, setCreateGroup] = useState('')
  const [createGroups, setCreateGroups] = useState<readonly string[]>([])
  const draftBase = createBaseId ?? createTargetBase
  const draftBaseName = bases.find(entry => entry.id === draftBase)?.name ?? '当前知识库'

  useEffect(() => {
    if (apiBase === undefined || !creating || draftBase === undefined) return undefined
    const controller = new AbortController()
    void requestJson(apiBase, `documents?index=1&knowledgeBaseId=${encodeURIComponent(draftBase)}&limit=200`, controller.signal)
      .then(value => {
        if (controller.signal.aborted) return
        const groups = [...new Set(normalizeDocumentPage(value).items.map(row => row.group?.trim() ?? '').filter(name => name.length > 0))].sort()
        setCreateGroups(groups)
        setCreateGroup(current => current.length > 0 && groups.includes(current) ? current : groups[0] ?? '')
      })
      .catch(() => { if (!controller.signal.aborted) { setCreateGroups([]); setCreateGroup('') } })
    return () => { controller.abort() }
  }, [apiBase, creating, draftBase])

  const reloadListThen = useCallback(async (selectId: string): Promise<void> => {
    // The projection of a freshly created entry is written before POST entries
    // resolves, so one refetch is enough; the explicit selection keeps the new
    // document open even before its list row is repainted.
    selectDocument({
      id: selectId,
      title: newTitle.trim(),
      relPath: '',
      ...(createTargetBase === undefined ? {} : { knowledgeBaseId: createTargetBase }),
    })
    setReloadToken(value => value + 1)
  }, [createTargetBase, newTitle, selectDocument])

  const createMarkdown = useCallback(async (): Promise<void> => {
    const typed = newTitle.trim()
    if (typed.length === 0 || apiBase === undefined || creatingBusy) return
    // Only renderable text formats are allowed here; the name is always stored as Markdown.
    const typedExtension = /\.([A-Za-z0-9]{1,8})$/u.exec(typed)?.[1]?.toLowerCase()
    if (typedExtension !== undefined && !['md', 'markdown', 'txt'].includes(typedExtension)) {
      setCreateError('只能新建可渲染的文档（.md / .markdown / .txt）')
      return
    }
    const title = typedExtension === undefined ? typed : typed.slice(0, -(typedExtension.length + 1)).trim()
    if (title.length === 0 || title.length > TITLE_LIMIT) { setCreateError(`文件名称需要 1-${TITLE_LIMIT} 个字符`); return }
    if (createGroup.trim().length === 0) { setCreateError('请选择要保存的分组'); return }
    setCreatingBusy(true)
    setCreateError('')
    try {
      const created = await requestJson(apiBase, 'entries', undefined, {
        method: 'POST',
        body: {
          draft: {
            ...(draftBase === undefined ? {} : { knowledgeBaseId: draftBase }),
            group: createGroup.trim(),
            title,
            body: `# ${title}\n`,
            type: 'fact',
            scope: { kind: 'global' },
            confidence: 0.8,
          },
        },
      })
      const id = created !== null && typeof created === 'object' ? asText((created as Record<string, unknown>).id).trim() : ''
      if (id.length === 0) throw new Error('创建成功但没有拿到文档标识，请刷新后查看')
      await reloadListThen(id)
      setNewTitle('')
      setCreating(false)
    } catch (failure) {
      setCreateError(errorMessage(failure))
    } finally {
      setCreatingBusy(false)
    }
  }, [apiBase, createTargetBase, creatingBusy, newTitle, reloadListThen])

  const [uploadBatch, setUploadBatch] = useState<{ total: number; done: number; succeeded: number; failed: number; current: string; targetLabel?: string } | undefined>()
  const [dragOverUpload, setDragOverUpload] = useState(false)
  const uploadTargetFolderRef = useRef<string>('')
  const triggerUploadPicker = (folderPath = ''): void => {
    uploadTargetFolderRef.current = folderPath.trim()
    uploadInput.current?.click()
  }

  const uploadFiles = useCallback(async (files: FileList | readonly File[] | null, explicitBaseName?: string, explicitGroup?: string): Promise<void> => {
    const list = files === null ? [] : Array.from(files)
    if (list.length === 0 || apiBase === undefined || uploading) return
    setUploading(true)
    setUploadingName('')
    setIndexError('')
    const activeBaseName = explicitBaseName
      ?? bases.find(b => b.id === openBaseId)?.name
      ?? bases.find(b => b.id === selection?.knowledgeBaseId)?.name
      ?? '我的上传'
    const targetGroup = (explicitGroup ?? uploadTargetFolderRef.current ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    uploadTargetFolderRef.current = ''
    const displayBaseLabel = activeBaseName === '我的上传' ? '我的资料' : activeBaseName
    const targetLabel = targetGroup ? `${displayBaseLabel} / ${targetGroup}` : displayBaseLabel
    const total = list.length
    let done = 0
    let succeeded = 0
    let failed = 0
    const errors: string[] = []
    setUploadBatch({ total, done: 0, succeeded: 0, failed: 0, current: list[0]?.name ?? '', targetLabel })
    let cursor = 0
    const concurrency = Math.min(3, total)

    const worker = async (): Promise<void> => {
      while (true) {
        const index = cursor++
        if (index >= total) return
        const file = list[index]
        if (file === undefined) return
        setUploadingName(`(${Math.min(done + 1, total)}/${total}) ${file.name}`)
        setUploadBatch({ total, done, succeeded, failed, current: file.name, targetLabel })
        try {
          if (!isAllowedRepoFile(file.name)) {
            throw new Error(`不支持的文件类型：${file.name}`)
          }
          const baseParam = activeBaseName ? `&baseName=${encodeURIComponent(activeBaseName)}` : ''
          const groupParam = targetGroup ? `&group=${encodeURIComponent(targetGroup)}` : ''
          const response = await fetch(`${apiBase}/documents/upload?name=${encodeURIComponent(file.name)}${baseParam}${groupParam}`, {
            method: 'POST',
            credentials: 'include',
            headers: { ...CLIENT_HEADERS, 'content-type': 'application/octet-stream' },
            body: await file.arrayBuffer(),
          })
          if (!response.ok) {
            const payload = await response.json().catch(() => ({})) as { error?: unknown }
            throw new Error(typeof payload.error === 'string' ? payload.error : `上传失败（HTTP ${response.status}）`)
          }
          const accepted = await response.json().catch(() => ({})) as { jobId?: unknown }
          const jobId = asText((accepted as Record<string, unknown>).jobId)
          if (jobId.length > 0) {
            await waitForUpload(apiBase, jobId, file.name, next => {
              setUploadingName(`(${Math.min(done + 1, total)}/${total}) ${next}`)
            })
          }
          succeeded++
        } catch (failure) {
          failed++
          errors.push(`${file.name}：${errorMessage(failure)}`)
        } finally {
          done++
          setUploadBatch({ total, done, succeeded, failed, current: file.name, targetLabel })
        }
      }
    }

    try {
      await Promise.all(Array.from({ length: concurrency }, () => worker()))
      if (targetGroup && succeeded > 0) {
        setCustomFolders(prev => (prev.includes(targetGroup) ? prev : [...prev, targetGroup]))
      }
      refresh()
      setIndexState('ready')
      setIndexError('')
      if (failed === 0) {
        showToast(total === 1 ? `已上传「${list[0]?.name}」到「${targetLabel}」` : `已上传 ${succeeded} 个文件到「${targetLabel}」`)
      } else {
        showToast(`上传到「${targetLabel}」完成：成功 ${succeeded} 个，失败 ${failed} 个（${errors[0] ?? ''}）`, succeeded > 0 ? 'info' : 'error')
      }
    } finally {
      setUploading(false)
      setUploadBatch(undefined)
      if (uploadInput.current !== null) uploadInput.current.value = ''
    }
  }, [apiBase, bases, openBaseId, refresh, selection?.knowledgeBaseId, showToast, uploading])

  const query = search.trim().toLowerCase()
  const [searchHits, setSearchHits] = useState<readonly RepoDocument[]>([])
  const [searching, setSearching] = useState(false)
  useEffect(() => {
    if (apiBase === undefined || !enabled || search.trim().length === 0) {
      setSearchHits([])
      setSearching(false)
      return undefined
    }
    const controller = new AbortController()
    setSearching(true)
    const timer = globalThis.setTimeout(() => {
      void requestJson(apiBase, `documents?index=1&q=${encodeURIComponent(search.trim())}&limit=50`, controller.signal)
        .then(value => {
          if (controller.signal.aborted) return
          setSearchHits(normalizeDocumentPage(value).items
            .filter(row => isAllowedRepoFile(row.sourcePath ?? row.relPath ?? row.title))
            .filter(row => !trashIds.has(row.id)))
          setSearching(false)
        })
        .catch(() => { if (!controller.signal.aborted) { setSearchHits([]); setSearching(false) } })
    }, 220)
    return () => { globalThis.clearTimeout(timer); controller.abort() }
  }, [apiBase, enabled, search, trashIds])
  const artifactsByBase = useMemo(() => {
    const grouped = new Map<string, RepoDocument[]>()
    for (const row of artifacts) {
      const key = row.knowledgeBaseId ?? ''
      const bucket = grouped.get(key)
      if (bucket === undefined) grouped.set(key, [row])
      else bucket.push(row)
    }
    return grouped
  }, [artifacts])
  const orphanArtifacts = artifactsByBase.get('') ?? []
  const recentRows = useMemo(() => {
    const merged = [...recent, ...artifacts]
    const seen = new Set<string>()
    return merged
      .filter(row => matchesQuery(row, query))
      .filter(row => !hiddenAiBaseIds.has(row.knowledgeBaseId))
      .filter(row => { if (seen.has(row.id)) return false; seen.add(row.id); return true })
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  }, [artifacts, query, recent, hiddenAiBaseIds])
  const artifactRows = useMemo(() => artifacts.filter(row => matchesQuery(row, query)), [artifacts, query])

  const base = bases.find(entry => entry.id === selection?.knowledgeBaseId)
  const listDisabled = !enabled || apiBase === undefined
  const bodyHint = !enabled || apiBase === undefined
    ? '知识库连接后显示文件。'
    : indexState === 'loading' && bases.length === 0
      ? '正在读取…'
      : indexState === 'ready' && bases.length === 0
        ? '还没有可用的知识库。'
        : undefined

  const sessionFile = useMemo(() => selection === undefined || apiBase === undefined
    ? undefined
    : {
        id: selection.id,
        name: selection.title.trim() || fileNameOf(selection.sourcePath, selection.id),
        ...(selection.artifactUrl !== undefined
          ? { url: `${apiBase}/${selection.artifactUrl}`, kind: 'binary' as const }
          : isTextSelection(selection)
            ? { url: `${apiBase}/docs/${encodeURIComponent(selection.id)}/text`, kind: 'text' as const }
            : { url: `${apiBase}/docs/${encodeURIComponent(selection.id)}/file`, kind: 'binary' as const }),
      }, [apiBase, selection])

  const filesOnlyMode = !wikiView && !configView && selection === undefined
  const docWindowMode = !filesOnlyMode && !wikiView && !configView && selection !== undefined
  const effectiveSidebarCollapsed = wikiView ? false : sidebarCollapsed
  const effectiveSourceSessionId = activeDocSourceSessionId ?? selection?.sourceSessionId

  if (v14Workbench && filesOnlyMode && apiBase !== undefined) {
    return (
      <div className="dsh-knowledge-repo" data-native-repo="true" data-files-only="true" style={{ gridTemplateColumns: 'minmax(0, 1fr)' }}>
        <V14TestWorkbench
          apiBase={apiBase}
          onExit={() => setV14Workbench(false)}
          onOpenWiki={() => { setWikiView(true); setConfigView(false); setSidebarCollapsed(false); setWikiReloadToken(v => v + 1) }}
          onOpenConfig={() => { setConfigInitialTab('general'); setConfigView(true); setWikiView(false) }}
          onOpenEditor={doc => {
            const matched = homeDocs.find(item => item.id === doc.id)
            if (matched) {
              openDocumentTab(toSelection(matched))
              return
            }
            const fallbackBase = bases.find(b => b.name === '我的资料' || b.name === '我的上传') ?? bases[0]
            openDocumentTab({
              id: doc.id,
              title: doc.title,
              relPath: doc.originalFilename || `${doc.title}.${doc.format || 'md'}`,
              knowledgeBaseId: fallbackBase?.id ?? 'default',
              ...(doc.originalFilename ? { sourcePath: doc.originalFilename } : {}),
            })
          }}
          {...(sessionPane ? {
            renderChatPane: (doc, overrideSessionId) => sessionPane({
              apiBase,
              ...(overrideSessionId ? { sourceSessionId: overrideSessionId } : doc?.sourceSessionId ? { sourceSessionId: doc.sourceSessionId } : {}),
              file: doc ? {
                id: doc.id,
                name: doc.title,
                url: `${apiBase}/docs/${encodeURIComponent(doc.id)}/${['md', 'txt', 'html'].includes(doc.format) ? 'text' : 'file'}`,
                kind: ['md', 'txt', 'html'].includes(doc.format) ? 'text' : 'binary',
              } : undefined,
            }),
          } : {})}
        />
      </div>
    )
  }

  return (
    <div
      className={`dsh-knowledge-repo${effectiveSidebarCollapsed && !filesOnlyMode ? ' is-sidebar-collapsed' : ''}${docWindowMode ? ' is-doc-window' : ''}`}
      data-native-repo="true"
      data-files-only={filesOnlyMode ? 'true' : 'false'}
      data-doc-window={docWindowMode ? 'true' : 'false'}
      data-collapse-left={filesOnlyMode ? 'false' : (effectiveSidebarCollapsed ? 'true' : 'false')}
      data-collapse-center={filesOnlyMode ? 'true' : (centerCollapsed ? 'true' : 'false')}
      data-collapse-right={filesOnlyMode ? 'true' : (sessionCollapsed ? 'true' : 'false')}
      style={{
        ['--kn-files' as string]: `${filesWidth}px`,
        ['--kn-rail' as string]: `${railWidth}px`,
        ...(filesOnlyMode ? { gridTemplateColumns: 'minmax(0, 1fr)' } : {}),
      }}
      onContextMenu={event => {
        // 整片中间区域都可右键：左栏与右栏的菜单由各自的行处理。
        const target = event.target
        if (!(target instanceof HTMLElement)) return
        if (target.closest('.dsh-kn-home, .dsh-knowledge-repo-files, .dsh-knowledge-repo-session, .dsh-knowledge-repo-menu, .dsh-knowledge-repo-dialog') !== null) return
        // 选中文字时保留原生菜单（复制/查找）；未选中才给出抓取菜单。
        const selected = globalThis.getSelection?.()?.toString().trim() ?? ''
        if (selected.length > 0) return
        event.preventDefault()
        setRowMenu({ kind: 'document', x: event.clientX, y: event.clientY })
      }}
    >
      {filesOnlyMode ? (
        <div className="dsh-kn-home-host">
          <KnowledgeHomeView
            docs={homeDocs}
            bases={bases}
            connectors={homeConnectors}
            teamSyncEnabled={teamSyncEnabled}
            connectorsEnabled={rulesForm?.enableExternalConnectors === true}
            showCiriBase={ciriBridgeEnabled}
            showAiBase={rulesForm?.showAiKnowledgeBase === true}
  {...(storageStats ? { storageStats } : {})}
  {...(documentOverview ? { documentOverview } : {})}
            uploading={uploading}
            {...(uploadBatch ? { uploadProgress: uploadBatch } : {})}
            loading={homeDocsLoading}
            activeNav={homeNav}
            onSelectNav={setHomeNav}
            onOpenDoc={doc => openDocumentTab(toSelection(doc))}
            onRowMenu={(doc, event) => openRowMenu(doc, event)}
            onFolderMenu={(folderPath, docs, event) => setRowMenu({ kind: 'folder', folderPath, docs, x: event.clientX, y: event.clientY })}
            onAreaMenu={event => setRowMenu({ kind: 'home', x: event.clientX, y: event.clientY })}
            onOpenWiki={() => { setWikiView(true); setConfigView(false); setSidebarCollapsed(false); setWikiReloadToken(v => v + 1) }}
            onOpenConfig={tab => { setConfigInitialTab(tab ?? 'general'); setConfigView(true); setWikiView(false) }}
            onNewFile={kind => {
              const targetBase = bases.find(b => b.name === '我的上传') ?? bases[0]
              setCreateBaseId(targetBase?.id ?? '')
              setNewFileKind(kind)
              setNewFileFolder('')
              setCreating(true)
              setCreateError('')
              setNewTitle('')
            }}
            onNewFolder={() => setNewFolderDraft({ name: '' })}
            customFolders={customFolders}
            onUploadFiles={() => {
              const targetBase = bases.find(b => b.name === '我的上传') ?? bases[0]
              if (targetBase) setCreateBaseId(targetBase.id)
              triggerUploadPicker('')
            }}
            onDropFiles={(files, targetFolderPath) => {
              const targetBase = bases.find(b => b.name === '我的上传') ?? bases[0]
              if (targetBase) setCreateBaseId(targetBase.id)
              void uploadFiles(files, '我的上传', targetFolderPath)
            }}
            onMoveDocToFolder={(doc, targetFolderPath) => { void moveDocToFolder(doc, targetFolderPath) }}
            onBatchMoveDocs={batchMoveDocsToFolder}
            onBatchDeleteDocs={docs => {
              if (docs.length > 0) setDeleteConfirm({ rows: docs, step: 1, busy: false })
            }}
            onImportLink={() => {
              setClipSetupGuide(undefined)
              setClipDraft({ url: '', mode: 'new', baseId: bases.find(b => b.name === '我的上传')?.id ?? '', group: '网页抓取' })
            }}
            onImportFolder={() => {
              setFolderForm(true)
              setFolderError('')
              setFolderNotice('')
              setSidebarCollapsed(false)
            }}
          />
          <input ref={uploadInput} type="file" multiple style={{ display: 'none' }} onChange={event => {
            const files = event.target.files ? Array.from(event.target.files) : []
            event.target.value = ''
            if (files.length > 0) void uploadFiles(files, '我的上传')
          }} />
          {creating && (
            <div className="dsh-knowledge-repo-menu-backdrop" style={{ zIndex: 230 }} onMouseDown={() => setCreating(false)}>
              <form className="dsh-knowledge-repo-dialog" onSubmit={event => { event.preventDefault(); void createTypedFile() }} onMouseDown={event => event.stopPropagation()}>
                <h4>新建文件</h4>
                <label>
                  <span>文件类型</span>
                  <select value={newFileKind} onChange={e => setNewFileKind(e.target.value as NewFileKind)}>
                    {NEW_FILE_KINDS.map(opt => (
                      <option key={opt.kind} value={opt.kind}>{opt.icon} {opt.label} ({opt.ext})</option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>文件名称</span>
                  <input type="text" value={newTitle} placeholder="输入文件名称" autoFocus onChange={e => setNewTitle(e.target.value)} />
                </label>
                {(newFileKind === 'md' || newFileKind === 'html' || newFileKind === 'txt') && (
                  <label>
                    <span>所属文件夹（可选，支持多级如 <code>项目/方案</code>）</span>
                    <input type="text" value={newFileFolder} placeholder="留空放到根目录" onChange={e => setNewFileFolder(e.target.value)} />
                  </label>
                )}
                {createError && <p className="dsh-knowledge-repo-error">{createError}</p>}
                <footer>
                  <button type="submit" disabled={!newTitle.trim()}>创建</button>
                  <button type="button" onClick={() => setCreating(false)}>取消</button>
                </footer>
              </form>
            </div>
          )}
          {newFolderDraft !== undefined && (
            <div className="dsh-knowledge-repo-menu-backdrop" style={{ zIndex: 230 }} onMouseDown={() => setNewFolderDraft(undefined)}>
              <form
                className="dsh-knowledge-repo-dialog"
                onMouseDown={e => e.stopPropagation()}
                onSubmit={e => {
                  e.preventDefault()
                  const name = newFolderDraft.name.trim().replace(/^\/+|\/+$/gu, '')
                  if (!name) return
                  setCustomFolders(prev => (prev.includes(name) ? prev : [...prev, name]))
                  setNewFolderDraft(undefined)
                  showToast(`已新建文件夹「${name}」，可拖入文件`)
                }}
              >
                <h4>新建文件夹</h4>
                <label>
                  <span>文件夹名称（支持多级路径如 <code>项目/周报</code>）</span>
                  <input type="text" value={newFolderDraft.name} placeholder="输入文件夹名称" autoFocus onChange={e => setNewFolderDraft({ name: e.target.value })} />
                </label>
                <footer>
                  <button type="submit" disabled={!newFolderDraft.name.trim()}>创建</button>
                  <button type="button" onClick={() => setNewFolderDraft(undefined)}>取消</button>
                </footer>
              </form>
            </div>
          )}
        </div>
      ) : (
      <aside className={`dsh-knowledge-repo-files${effectiveSidebarCollapsed ? ' is-collapsed' : ''}`} aria-label="知识文件">
        <header className="dsh-knowledge-repo-files-head">
          <strong className="dsh-knowledge-repo-files-title">资料库</strong>
          <button
            type="button"
            className="dsh-knowledge-repo-icon-button"
            aria-label="搜索文件"
            title="搜索文件"
            onClick={() => searchInput.current?.focus()}
          ><Icon.search /></button>
          <button
            type="button"
            className="dsh-knowledge-repo-icon-button"
            aria-label="刷新文件列表"
            title="刷新文件列表"
            disabled={listDisabled || indexState === 'loading'}
            onClick={refresh}
          ><Icon.refresh /></button>
          <input
            ref={uploadInput}
            type="file"
            multiple
            hidden
            onChange={event => { void uploadFiles(event.target.files) }}
          />
        </header>
        <nav className="dsh-knowledge-repo-nav" aria-label="资料库导航">
          <button type="button" className={navScope === 'all' && !wikiView && !configView ? 'is-active' : ''} onClick={() => { setNavScope('all'); setWikiView(false); setConfigView(false); setCreating(false); setFolderForm(false); setCreateError('') }}><Icon.database /> 资料库</button>
          <button type="button" className={wikiView ? 'is-active' : ''} onClick={() => { setWikiView(value => { const next = !value; if (next) setSidebarCollapsed(false); return next }); setConfigView(false); setCreating(false); setFolderForm(false) }}><Icon.sparkles /> Wiki 与图谱</button>
          <button type="button" className={configView ? 'is-active' : ''} onClick={() => { const next = !configView; setConfigView(next); setWikiView(false); setOcrNotice(''); if (next && ocrForm === undefined) void loadOcr() }}><Icon.settings /> 配置</button>
        </nav>
        {creating && (
          <form
            className="dsh-knowledge-repo-new-form"
            onSubmit={event => { event.preventDefault(); void createMarkdown() }}
          >
            <input
              type="text"
              aria-label="新 Markdown 标题"
              placeholder="文件名称，例如：发布流程"
              value={newTitle}
              maxLength={TITLE_LIMIT}
              disabled={creatingBusy}
              onChange={event => setNewTitle(event.target.value)}
              autoFocus
            />
            <div className="dsh-knowledge-repo-target">
              <label>
                <span>知识库</span>
                <select value={draftBase ?? ''} disabled={creatingBusy} onChange={event => setCreateBaseId(event.target.value)}>
                  {bases.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
                </select>
              </label>
              <label>
                <span>分组</span>
                <select value={createGroup} disabled={creatingBusy || createGroups.length === 0} onChange={event => setCreateGroup(event.target.value)}>
                  {createGroups.length === 0 && <option value="">该知识库还没有分组</option>}
                  {createGroups.map(name => <option key={name} value={name}>{name}</option>)}
                </select>
              </label>
            </div>
            <p className="dsh-knowledge-repo-create-preview" role="status">
              将保存为「{draftBaseName}」/「{createGroup || '未选择分组'}」下的 <b>{newTitle.trim().length === 0 ? '未命名' : newTitle.trim()}.md</b>
            </p>
            <div className="dsh-knowledge-repo-create-actions">
              <button type="submit" disabled={creatingBusy || newTitle.trim().length === 0 || createGroup.length === 0}>{creatingBusy ? '创建中…' : '创建'}</button>
              <button type="button" disabled={creatingBusy} onClick={() => { setCreating(false); setNewTitle(''); setCreateError('') }}>取消</button>
            </div>
            {createError.length > 0 && <p className="dsh-knowledge-repo-error" role="alert">{createError}</p>}
          </form>
        )}
        {folderForm && (
          <form
            className="dsh-knowledge-repo-new-form"
            onSubmit={event => { event.preventDefault(); void importFolderAsBase() }}
          >
            <input
              type="text"
              aria-label="文件夹路径"
              placeholder="C:\\Users\\me\\项目文档（作为新知识库）"
              value={folderPath}
              disabled={importingFolder}
              onChange={event => setFolderPath(event.target.value)}
              autoFocus
            />
            <p className="dsh-knowledge-repo-create-preview" role="status">
              将新建一个知识库，把文件夹内的 .md / .markdown / .txt 各导入为一篇文档；PDF 与 Office 文件会被跳过。
            </p>
            <div className="dsh-knowledge-repo-create-actions">
              <button type="submit" disabled={importingFolder || folderPath.trim().length === 0}>{importingFolder ? '导入中…' : '导入为知识库'}</button>
              <button type="button" disabled={importingFolder} onClick={() => { setFolderForm(false); setFolderPath(''); setFolderError('') }}>取消</button>
            </div>
            {folderError.length > 0 && <p className="dsh-knowledge-repo-error" role="alert">{folderError}</p>}
          </form>
        )}
        {folderNotice.length > 0 && <p className="dsh-knowledge-repo-hint" role="status">{folderNotice}</p>}
        {visibleTasks.length > 0 && (
          <section className="dsh-knowledge-repo-tasks" aria-label="后台任务">
            <button type="button" className="dsh-knowledge-repo-tasks-head" aria-expanded={tasksOpen} onClick={() => setTasksOpen(value => !value)}>
              <span className="dsh-knowledge-repo-tasks-badge" aria-hidden="true">{activeTaskCount > 0 ? activeTaskCount : '✓'}</span>
              <span>后台任务</span>
              <em>{activeTaskCount > 0 ? `${activeTaskCount} 个进行中` : '已完成'}</em>
              <i aria-hidden="true">{tasksOpen ? '▾' : '▸'}</i>
            </button>
            {tasksOpen && (
              <ul>
                {visibleTasks.map(task => (
                  <li key={task.id} className={`is-${task.status}`}>
                    <span className="dsh-knowledge-repo-task-icon" title={task.kind} aria-hidden="true">{taskIcon(task.kind)}</span>
                    <div className="dsh-knowledge-repo-task-body">
                      <span className="dsh-knowledge-repo-task-title" title={task.title}>{task.title}</span>
                      <span className="dsh-knowledge-repo-task-bar" aria-hidden="true"><i style={{ width: `${Math.round(Math.max(0, Math.min(1, task.progress)) * 100)}%` }} /></span>
                      <small>
                        {task.status === 'failed' ? `失败：${task.error ?? '未知原因'}`
                          : task.status === 'done' ? (task.detail ?? '完成')
                            : (task.detail ?? (task.status === 'queued' ? '排队中…' : '处理中…'))}
                      </small>
                    </div>
                    {task.kind === 'wiki-build' && task.refId !== undefined && (task.status === 'queued' || task.status === 'running') && (
                      <button type="button" aria-label="取消此 Wiki 编译任务" title="取消" onClick={() => { void actOnWikiTask(task, 'cancel') }}>取消</button>
                    )}
                    {task.kind === 'wiki-build' && task.refId !== undefined && task.status === 'failed' && (
                      <button type="button" aria-label="重试此 Wiki 编译任务" title="重试" onClick={() => { void actOnWikiTask(task, 'retry') }}>重试</button>
                    )}
                    {(task.status === 'done' || task.status === 'failed') && (
                      <button type="button" aria-label="忽略此任务" title="忽略" onClick={() => setDismissedTasks(current => new Set([...current, task.id]))}>×</button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {ocrProgress !== undefined && ocrProgress.pending + ocrProgress.active > 0 && (
              <p className="dsh-knowledge-repo-task-extra">{`OCR 识别：进行 ${ocrProgress.active}，排队 ${ocrProgress.pending}`}</p>
            )}
          </section>
        )}
        <div className="dsh-knowledge-repo-search">
          <input
            ref={searchInput}
            type="search"
            aria-label="搜索文件"
            placeholder="搜索文件"
            value={search}
            onChange={event => setSearch(event.target.value)}
          />
        </div>
        {toast !== undefined && (
          <div className={`dsh-knowledge-repo-toast is-${toast.tone}`} role={toast.tone === 'error' ? 'alert' : 'status'}>
            <span>{toast.text}</span>
            <button type="button" aria-label="关闭提示" onClick={() => setToast(undefined)}>×</button>
          </div>
        )}
        <div
          className="dsh-knowledge-repo-files-body"
          style={dragOverUpload ? { outline: '2px dashed #2563eb', outlineOffset: -4, background: 'rgba(37,99,235,0.05)' } : undefined}
          onDragOver={event => {
            if (event.dataTransfer?.types?.includes('Files')) {
              event.preventDefault()
              setDragOverUpload(true)
            }
          }}
          onDragLeave={() => setDragOverUpload(false)}
          onDrop={event => {
            event.preventDefault()
            setDragOverUpload(false)
            if (event.dataTransfer?.files && event.dataTransfer.files.length > 0) {
              void uploadFiles(event.dataTransfer.files)
            }
          }}
          onContextMenu={event => {
            if (event.target === event.currentTarget) {
              event.preventDefault()
              const fallback = bases.find(b => b.id === openBaseId) ?? bases.find(b => b.name === '我的上传') ?? bases[0]
              if (fallback !== undefined) setRowMenu({ kind: 'base', baseId: fallback.id, baseName: fallback.name, x: event.clientX, y: event.clientY })
            }
          }}
        >
          {dragOverUpload && <div className="dsh-knowledge-repo-upload-progress" role="status">松开鼠标批量上传并解析文件…</div>}
          {indexState === 'loading' && <p className="dsh-knowledge-repo-hint" role="status">正在加载文档列表…</p>}
          {rowNotice.length > 0 && <p className="dsh-knowledge-repo-hint" role="status">{rowNotice}</p>}
          {uploading && (
            <div className="dsh-knowledge-repo-ocr-progress" role="status">
              <div className="dsh-knowledge-repo-ocr-progress-head">
                <span className="dsh-knowledge-repo-spinner" />
                <span>{uploadBatch && uploadBatch.total > 1 ? `批量上传解析中：${uploadBatch.current}` : `正在上传并解析 ${uploadingName}`}</span>
                {uploadBatch && <em>{uploadBatch.done}/{uploadBatch.total}</em>}
              </div>
              {uploadBatch && uploadBatch.total > 1 && (
                <div className="dsh-knowledge-repo-ocr-bar" aria-hidden="true">
                  <i style={{ width: `${Math.round((uploadBatch.done / uploadBatch.total) * 100)}%` }} />
                </div>
              )}
              {uploadBatch && uploadBatch.failed > 0 && <small>{`成功 ${uploadBatch.succeeded} · 失败 ${uploadBatch.failed}`}</small>}
            </div>
          )}
          {ocrProgress !== undefined && (
            <div className="dsh-knowledge-repo-ocr-progress" role="status">
              <div className="dsh-knowledge-repo-ocr-progress-head">
                <span className="dsh-knowledge-repo-spinner" />
                <span>后台识别中{ocrProgress.pending > 0 ? `（排队 ${ocrProgress.pending}）` : ''}</span>
                <em>{ocrProgress.done + ocrProgress.failed + ocrProgress.skipped}/{ocrProgress.total}</em>
              </div>
              <div className="dsh-knowledge-repo-ocr-bar" aria-hidden="true">
                <i style={{ width: `${ocrProgress.total === 0 ? 0 : Math.round(((ocrProgress.done + ocrProgress.failed + ocrProgress.skipped) / ocrProgress.total) * 100)}%` }} />
              </div>
              {ocrProgress.failed > 0 && <small>{ocrProgress.failed} 个识别失败（不影响文件）</small>}
            </div>
          )}
          {wikiView
            ? <NativeWikiSidebar
                nodes={wikiNodes}
                extraFolders={wikiExtraFolders}
                selectedSlug={wikiSelectedSlug}
                onSelectSlug={slug => setWikiSelectedSlug(slug)}
                onBatchDelete={batchDeleteWikiPages}
              />
            : indexState === 'error'
              ? <div className="dsh-knowledge-repo-error-block" role="alert">
                <p>{indexError}</p>
                <button type="button" onClick={refresh}>重试</button>
              </div>
              : bodyHint !== undefined
                ? <p className="dsh-knowledge-repo-hint" role="status">{bodyHint}</p>
                : <div className="dsh-knowledge-repo-groups">
                  <section className="dsh-knowledge-repo-group">
                    <div className="dsh-knowledge-repo-group-head">
                      <h4>{navScope === 'recent' ? '最近' : navScope === 'artifacts' ? '本地产物' : '团队空间'}</h4>
                    </div>
                    {docSelectMode && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, margin: '4px 0 8px', padding: '5px 8px', borderRadius: 6, background: 'rgba(239,68,68,0.06)', border: '1px solid rgba(239,68,68,0.2)', fontSize: 11.5 }}>
                        <span style={{ flex: 1 }}>已选 {docCheckedIds.size} 篇</span>
                        <button
                          type="button"
                          disabled={docCheckedIds.size === 0 || docBatchDeleting}
                          onClick={() => { void batchDeleteDocuments() }}
                          style={{ padding: '2px 8px', borderRadius: 4, border: 0, background: docCheckedIds.size > 0 ? '#dc2626' : '#94a3b8', color: '#fff', fontSize: 11, fontWeight: 600, cursor: docCheckedIds.size > 0 ? 'pointer' : 'default' }}
                        >{docBatchDeleting ? '删除中…' : '批量删除'}</button>
                      </div>
                    )}
                    {navScope === 'recent' && (recentRows.length > 0
                      ? <FileRows items={recentRows} selectedId={selection?.id} onOpen={row => selectDocument(toSelection(row))} onMenu={openRowMenu} selectMode={docSelectMode} checkedIds={docCheckedIds} onToggleCheck={toggleDocCheck} query={query} />
                      : <p className="dsh-knowledge-repo-hint">{query.length > 0 ? '没有匹配的文件。' : '还没有最近更新的文件。'}</p>)}
                    {navScope === 'artifacts' && (artifactRows.length > 0
                      ? <FileRows items={artifactRows.filter(row => !trashIds.has(row.id))} selectedId={selection?.id} onOpen={row => selectDocument(toSelection(row))} onMenu={openRowMenu} selectMode={docSelectMode} checkedIds={docCheckedIds} onToggleCheck={toggleDocCheck} query={query} />
                      : <p className="dsh-knowledge-repo-hint">{query.length > 0 ? '没有匹配的文件。' : '暂无本地制品文件。'}</p>)}
                  </section>
                  {navScope === 'all' && orderedVisibleBases.map(entry => (
                    <TeamBaseGroup
                      key={entry.id}
                      apiBase={apiBase as string}
                      base={entry}
                      expanded={openBaseId === entry.id}
                      selectedId={selection?.id}
                      query={query}
                      reloadToken={reloadToken}
                      {...artifactsByBase.has(entry.id) ? { artifacts: (artifactsByBase.get(entry.id) as RepoDocument[]).filter(row => !trashIds.has(row.id)) } : {}}
                      onToggle={() => setOpenBaseId(current => current === entry.id ? undefined : entry.id)}
                      onOpen={row => selectDocument(toSelection(row))}
                      onLoaded={rememberDocuments}
                      onMenu={openRowMenu}
                      onMenuBase={event => openBaseMenu(entry.id, entry.name, event)}
                      selectMode={docSelectMode}
                      checkedIds={docCheckedIds}
                      onToggleCheck={toggleDocCheck}
                    />
                  ))}
                {query.length > 0 && (
                  <section className="dsh-knowledge-repo-group">
                    <h4>{searching ? '搜索中…' : `搜索结果 ${searchHits.length}`}</h4>
                    {searchHits.length > 0
                      ? <FileRows items={searchHits} selectedId={selection?.id} onOpen={row => selectDocument(toSelection(row))} onMenu={openRowMenu} query={query} />
                      : searching ? null : <p className="dsh-knowledge-repo-hint">没有匹配的文件。</p>}
                  </section>
                )}
                {query.length === 0 && navScope === 'all' && orphanArtifacts.length > 0 && (
                  <section className="dsh-knowledge-repo-group">
                    <h4>其他文件</h4>
                    <FileRows
                      items={orphanArtifacts.filter(row => matchesQuery(row, query) && !trashIds.has(row.id))}
                      selectedId={selection?.id}
                      onOpen={row => selectDocument(toSelection(row))}
                      query={query}
                    />
                  </section>
                )}
              </div>}
        </div>
      </aside>
      )}
      {!filesOnlyMode && <div
        className="dsh-knowledge-repo-splitter"
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label="调整文件栏宽度"
        aria-valuemin={170}
        aria-valuemax={620}
        aria-valuenow={filesWidth}
        onKeyDown={event => {
          const step = event.shiftKey ? 40 : 12
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          event.preventDefault()
          const next = Math.max(170, Math.min(620, filesWidth + (event.key === 'ArrowLeft' ? -step : step)))
          setFilesWidth(next)
          storeWidth('dsh-knowledge.col-files', next)
        }}
        onPointerDown={event => startColumnDrag(event, filesWidth, width => { setFilesWidth(width); storeWidth('dsh-knowledge.col-files', width) }, 'files')}
      />}
      {!filesOnlyMode && <section
        className="dsh-knowledge-repo-document"
        aria-label="文档编辑"
      >
        {!wikiView && !configView && openTabs.length > 0 && (
          <div className="dsh-kn-tabs" role="tablist" aria-label="已打开文档">
            {openTabs.map(tab => {
              const active = selection?.id === tab.id
              return (
                <div
                  key={tab.id}
                  role="tab"
                  aria-selected={active}
                  className={`dsh-kn-tab${active ? ' is-active' : ''}`}
                  onClick={() => setSelection(tab)}
                >
                  <span className="dsh-kn-tab-title" title={tab.title}>{tab.title || '未命名'}</span>
                  <button
                    type="button"
                    className="dsh-kn-tab-close"
                    aria-label={`关闭 ${tab.title}`}
                    onClick={e => { e.stopPropagation(); closeDocumentTab(tab.id) }}
                  >×</button>
                </div>
              )
            })}
            <button
              type="button"
              className="dsh-kn-tab-add"
              title="返回文件列表打开更多文档"
              aria-label="返回文件列表"
              onClick={() => { setSelection(undefined); setSessionCollapsed(true) }}
            >＋</button>
            <button
              type="button"
              className="dsh-kn-window-close"
              title="关闭文档窗口，返回资料库"
              aria-label="关闭文档窗口"
              onClick={() => { setSelection(undefined); setSessionCollapsed(true) }}
            >×</button>
          </div>
        )}
        {wikiView
          ? <NativeWikiView
              apiBase={apiBase ?? DEFAULT_MANAGEMENT_API_BASE}
              bases={bases}
              selectedBaseId={base?.id}
              externalSidebar
              extraFolders={wikiExtraFolders}
              selectedSlug={wikiSelectedSlug}
              onSelectSlug={setWikiSelectedSlug}
              onNodesLoaded={(nodes, entryFolders) => {
                setWikiNodes(nodes)
                if (Array.isArray(entryFolders)) setWikiEntryFolders(entryFolders)
              }}
              reloadToken={wikiReloadToken}
              onClose={() => { setWikiView(false); setSelection(undefined) }}
            />
          : configView
          ? <RepoConfigPage
              apiBase={apiBase ?? DEFAULT_MANAGEMENT_API_BASE}
              onReloadOcr={() => { void loadOcr() }}
              form={ocrForm}
              busy={ocrBusy}
              notice={ocrNotice}
              onLoad={() => { if (ocrForm === undefined) void loadOcr(); if (dreamForm === undefined) void loadDream(); if (rulesForm === undefined) void loadRules(); void loadRuleProposals() }}
              onChange={next => setOcrForm(next)}
              onSave={() => { void saveOcr() }}
              onClose={() => setConfigView(false)}
              baseName={base?.name}
              dream={dreamForm}
              dreamBusy={dreamBusy}
              dreamNotice={dreamNotice}
              onDreamChange={next => setDreamForm(next)}
              onDreamSave={() => { void saveDream() }}
              onDreamRun={(day, all) => { void runDreamNow({ ...day.length === 0 ? {} : { day }, ...all === true ? { all: true } : {} }) }}
              dreamDay={dreamDay}
              onDreamDayChange={setDreamDay}
              rules={rulesForm}
              availableWikiModels={availableWikiModels}
              rulesBusy={rulesBusy}
              rulesNotice={rulesNotice}
              onRulesChange={next => setRulesForm(next)}
              onRulesSave={() => { void saveRules() }}
              ruleProposals={ruleProposals}
              proposalBusy={proposalBusy}
              onProposalGenerate={() => { void generateRuleProposal() }}
              onProposalDecide={(id, decision) => { void decideRuleProposal(id, decision) }}
              onStartOnboarding={() => { setOnboardingDismissed(false); setOnboardingForced(true) }}
              bases={bases}
              onRefreshBases={refresh}
              initialTab={configInitialTab}
              promptPreview={promptPreview}
            />
          : selection === undefined
            ? <p className="dsh-knowledge-repo-hint" role="status">从左侧选择一个文件开始编辑。</p>
            : <NativeDocumentPane apiBase={apiBase} selection={selection}
              enabled={enabled && apiBase !== undefined} baseName={base?.name} sessionId={effectiveSourceSessionId ?? sessionId}
              sourceSessionId={effectiveSourceSessionId}
              sessionOpen={!sessionCollapsed}
              onToggleSidebar={() => setSidebarCollapsed(value => !value)}
              onToggleSession={toggleRightPane}
              onBackToFiles={() => { setSelection(undefined); setSessionCollapsed(true) }}
              onSourceSession={setActiveDocSourceSessionId}
              onOpenSession={onOpenSession}
              onRequestDelete={() => {
                const docRow = knownDocuments.current.get(selection.id) ?? {
                  id: selection.id,
                  title: selection.title,
                  knowledgeBaseId: selection.knowledgeBaseId ?? '',
                  relPath: selection.relPath,
                  group: '',
                  updatedAt: '',
                }
                setDeleteConfirm({ rows: [docRow], step: 1, busy: false })
              }}
              onDeleted={() => { closeDocumentTab(selection.id); setReloadToken(value => value + 1) }} />}
      </section>}
      {!filesOnlyMode && <div
        className="dsh-knowledge-repo-splitter"
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label="调整会话栏宽度"
        aria-valuemin={240}
        aria-valuemax={720}
        aria-valuenow={railWidth}
        onKeyDown={event => {
          const step = event.shiftKey ? 40 : 12
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          event.preventDefault()
          const next = Math.max(240, Math.min(720, railWidth + (event.key === 'ArrowLeft' ? step : -step)))
          setRailWidth(next)
          storeWidth('dsh-knowledge.col-rail', next)
        }}
        onPointerDown={event => startColumnDrag(event, railWidth, width => { setRailWidth(width); storeWidth('dsh-knowledge.col-rail', width) }, 'rail')}
      />}
      {rowMenu !== undefined && (
        <div className="dsh-knowledge-repo-menu-backdrop" onMouseDown={() => setRowMenu(undefined)} onContextMenu={event => { event.preventDefault(); setRowMenu(undefined) }}>
          <div className="dsh-knowledge-repo-menu" role="menu" style={{ left: rowMenu.x, top: rowMenu.y }} onMouseDown={event => event.stopPropagation()}>
            {rowMenu.kind === 'row'
              ? <>
                {rowMenu.row.sourceSessionId && (
                  <button type="button" role="menuitem" onClick={() => {
                    const row = rowMenu.row
                    setRowMenu(undefined)
                    selectDocument(toSelection(row))
                    setActiveDocSourceSessionId(row.sourceSessionId)
                    setSessionCollapsed(false)
                  }}>💬 打开所在原始会话</button>
                )}
                <button type="button" role="menuitem" onClick={() => { void favoriteRow(rowMenu.row) }}>★ 收藏到「我的收藏」</button>
                <button type="button" role="menuitem" onClick={() => { void ocrRow(rowMenu.row) }}>识别文字（OCR）</button>
                <button type="button" role="menuitem" onClick={() => { void revealRow(rowMenu.row) }}>在资源管理器中打开</button>
                <button type="button" role="menuitem" onClick={() => openMoveDialog(rowMenu.row)}>移动到…</button>
                <button type="button" role="menuitem" onClick={() => {
                  const row = rowMenu.row
                  setRowMenu(undefined)
                  setDeleteConfirm({ rows: [row], step: 1, busy: false })
                }}>删除…</button>
                <hr style={{ margin: '4px 0', border: 0, borderTop: '1px solid var(--knowledge-border, #e5e7eb)' }} />
                <button type="button" role="menuitem" onClick={() => {
                  const targetGroup = rowMenu.row.group
                  setRowMenu(undefined)
                  triggerUploadPicker(targetGroup && !['上传文件', '会话产出', '外链文档', '默认', '未分组'].includes(targetGroup) ? targetGroup : '')
                }}>↑ 上传文件（支持批量）…</button>
                <button type="button" role="menuitem" onClick={() => { setRowMenu(undefined); setNewFileKind('md'); setNewFileFolder(''); setCreating(true); setCreateError(''); setNewTitle('') }}>＋ 新建文件（MD / Word / Excel / PPT / HTML）…</button>
                <button type="button" role="menuitem" onClick={() => { setRowMenu(undefined); setNewFolderDraft({ name: '' }) }}>📁 新建文件夹…</button>
                <button type="button" role="menuitem" onClick={() => { setRowMenu(undefined); setClipSetupGuide(undefined); setClipDraft({ url: '', mode: 'new', baseId: bases.find(entry => entry.name === '我的上传')?.id ?? '', group: '网页抓取' }) }}>🔗 导入链接…</button>
              </>
              : rowMenu.kind === 'folder'
                ? <>
                  <button type="button" role="menuitem" onClick={() => {
                    const folderPath = rowMenu.folderPath
                    setRowMenu(undefined)
                    setNewFolderDraft({ name: `${folderPath}/` })
                  }}>📁 在此新建子文件夹…</button>
                  <button type="button" role="menuitem" onClick={() => {
                    const folderPath = rowMenu.folderPath
                    setRowMenu(undefined)
                    setNewFileKind('md')
                    setNewFileFolder(folderPath)
                    setCreating(true)
                    setCreateError('')
                    setNewTitle('')
                  }}>＋ 在此新建文件（MD / Word / Excel / PPT / HTML）…</button>
                  <button type="button" role="menuitem" onClick={() => {
                    const folderPath = rowMenu.folderPath
                    setRowMenu(undefined)
                    triggerUploadPicker(folderPath)
                  }}>↑ 上传文件到此文件夹（支持批量）…</button>
                  <hr style={{ margin: '4px 0', border: 0, borderTop: '1px solid var(--knowledge-border, #e5e7eb)' }} />
                  <button type="button" role="menuitem" style={{ color: '#dc2626' }} onClick={() => {
                    const { folderPath, docs } = rowMenu
                    setRowMenu(undefined)
                    setDeleteConfirm({ rows: docs, folderPath, step: 1, busy: false })
                  }}>🗑 删除文件夹…</button>
                </>
              : rowMenu.kind === 'home'
                ? <>
                  <button type="button" role="menuitem" onClick={() => { setRowMenu(undefined); triggerUploadPicker('') }}>↑ 上传文件（支持批量）…</button>
                  <button type="button" role="menuitem" onClick={() => { setRowMenu(undefined); setNewFileKind('md'); setNewFileFolder(''); setCreating(true); setCreateError(''); setNewTitle('') }}>＋ 新建文件（MD / Word / Excel / PPT / HTML）…</button>
                  <button type="button" role="menuitem" onClick={() => { setRowMenu(undefined); setNewFolderDraft({ name: '' }) }}>📁 新建文件夹…</button>
                  <button type="button" role="menuitem" onClick={() => { setRowMenu(undefined); setClipSetupGuide(undefined); setClipDraft({ url: '', mode: 'new', baseId: bases.find(entry => entry.name === '我的上传')?.id ?? '', group: '网页抓取' }) }}>🔗 导入链接…</button>
                  <button type="button" role="menuitem" onClick={() => { setRowMenu(undefined); setFolderForm(true); setFolderError(''); setFolderNotice('') }}>📂 导入本地文件夹…</button>
                </>
              : rowMenu.kind === 'document'
                ? <>
                  <button type="button" role="menuitem" onClick={() => { setRowMenu(undefined); saveCurrentDocument() }}>保存（Ctrl+S）</button>
                  <button type="button" role="menuitem" disabled={selection === undefined} onClick={() => {
                    setRowMenu(undefined)
                    if (selection !== undefined) setRenameDraft({ id: selection.id, title: selection.title })
                  }}>重命名文档…</button>
                  <button type="button" role="menuitem" disabled={selection === undefined} onClick={() => { void revealSelection() }}>在资源管理器中打开</button>
                  <button type="button" role="menuitem" disabled={selection === undefined} onClick={() => { void copyTitle() }}>复制标题</button>
                  <hr style={{ margin: '4px 0', border: 0, borderTop: '1px solid var(--knowledge-border, #e5e7eb)' }} />
                  <button type="button" role="menuitem" onClick={() => { setRowMenu(undefined); triggerUploadPicker('') }}>↑ 上传文件（支持批量）…</button>
                  <button type="button" role="menuitem" onClick={() => {
                    setRowMenu(undefined)
                    setClipSetupGuide(undefined)
                    setClipDraft({ url: '', mode: 'append', baseId: '', group: '网页抓取' })
                  }}>抓取网页并追加到当前文档…</button>
                  <button type="button" role="menuitem" onClick={() => {
                    setRowMenu(undefined)
                    setClipSetupGuide(undefined)
                    setClipDraft({ url: '', mode: 'new', baseId: bases.find(entry => entry.name === '我的上传')?.id ?? '', group: '网页抓取' })
                  }}>🔗 导入链接为新文件…</button>
                </>
                : <>
                <button type="button" role="menuitem" onClick={() => {
                  setRowMenu(undefined)
                  setNavScope('all')
                  setWikiView(false)
                  setConfigView(false)
                  setOpenBaseId(rowMenu.baseId)
                  setCreateBaseId(rowMenu.baseId)
                  setCreating(true)
                  setCreateError('')
                  setNewTitle('')
                }}>在此新建 Markdown</button>
                <button type="button" role="menuitem" onClick={() => {
                  setRowMenu(undefined)
                  setNavScope('all')
                  setWikiView(false)
                  setConfigView(false)
                  setOpenBaseId(rowMenu.baseId)
                  setCreateBaseId(rowMenu.baseId)
                  uploadInput.current?.click()
                }}>批量上传文件到此资料库…</button>
                <button type="button" role="menuitem" onClick={() => {
                  setRowMenu(undefined)
                  setWikiView(false)
                  setConfigView(false)
                  setFolderForm(true)
                  setFolderError('')
                  setFolderNotice('')
                }}>导入本地文件夹为资料库…</button>
                <button type="button" role="menuitem" onClick={() => {
                  setRowMenu(undefined)
                  setClipSetupGuide(undefined)
                  setClipDraft({ url: '', mode: 'new', baseId: rowMenu.baseId || bases.find(entry => entry.name === '我的上传')?.id || '', group: '网页抓取' })
                }}>导入链接（网页 / 在线文档）…</button>
                <button type="button" role="menuitem" onClick={() => { setRowMenu(undefined); setNewBaseDraft({ name: '' }) }}>新建资料库…</button>
                <button type="button" role="menuitem" disabled={baseDeleteBusy !== undefined} onClick={() => { void deleteBase(rowMenu.baseId, rowMenu.baseName) }}>{baseDeleteBusy === rowMenu.baseId ? '正在删除知识库…' : '删除这个知识库…'}</button>
                <button type="button" role="menuitem" onClick={() => { setRowMenu(undefined); setWikiView(false); setConfigView(false); setNavScope(current => current === 'recent' ? 'all' : 'recent') }}>{navScope === 'recent' ? '返回全部资料库' : '查看最近更新'}</button>
                <button type="button" role="menuitem" onClick={() => { setRowMenu(undefined); setWikiView(false); setConfigView(false); setNavScope(current => current === 'artifacts' ? 'all' : 'artifacts') }}>{navScope === 'artifacts' ? '返回全部资料库' : '查看本地产物'}</button>
              </>}
          </div>
        </div>
      )}
      {deleteConfirm !== undefined && (
        <div className="dsh-knowledge-repo-menu-backdrop" style={{ zIndex: 240 }} onMouseDown={() => { if (!deleteConfirm.busy) setDeleteConfirm(undefined) }}>
          <div className="dsh-knowledge-repo-dialog" role="alertdialog" aria-modal="true" onMouseDown={e => e.stopPropagation()}>
            <h4>{deleteConfirm.step === 1 ? '删除确认（第 1/2 步）' : '二次确认删除（第 2/2 步）'}</h4>
            <p style={{ margin: '6px 0 12px', fontSize: 13, color: deleteConfirm.step === 2 ? '#dc2626' : 'var(--knowledge-text-secondary, #475569)' }}>
              {deleteConfirm.folderPath !== undefined
                ? (deleteConfirm.rows.length === 0
                  ? (deleteConfirm.step === 1
                    ? `确定要删除空文件夹「${deleteConfirm.folderPath}」吗？`
                    : `请再次确认：确定删除空文件夹「${deleteConfirm.folderPath}」？`)
                  : (deleteConfirm.step === 1
                    ? `确定要删除文件夹「${deleteConfirm.folderPath}」及其中的 ${deleteConfirm.rows.length} 个文件吗？`
                    : `请再次确认：删除文件夹「${deleteConfirm.folderPath}」及其中的 ${deleteConfirm.rows.length} 个文件后将从资料库移除且不可直接撤销，确定继续？`))
                : deleteConfirm.rows.length === 1
                  ? (deleteConfirm.step === 1
                    ? `确定要删除文件「${deleteConfirm.rows[0]!.title}」吗？`
                    : `请再次确认：删除「${deleteConfirm.rows[0]!.title}」后将从资料库移除且不可直接撤销，确定继续？`)
                  : (deleteConfirm.step === 1
                    ? `确定要批量删除已选的 ${deleteConfirm.rows.length} 个文件吗？`
                    : `请再次确认：批量删除这 ${deleteConfirm.rows.length} 个文件后将从资料库移除且不可直接撤销，确定继续？`)}
            </p>
            <footer>
              {deleteConfirm.step === 1 ? (
                <button
                  type="button"
                  onClick={() => setDeleteConfirm(prev => (prev ? { ...prev, step: 2 } : undefined))}
                >继续删除</button>
              ) : (
                <button
                  type="button"
                  disabled={deleteConfirm.busy}
                  style={{ background: '#dc2626', color: '#fff', borderColor: '#dc2626' }}
                  onClick={async () => {
                    const targets = deleteConfirm.rows
                    const deletingFolder = deleteConfirm.folderPath
                    setDeleteConfirm(prev => (prev ? { ...prev, busy: true } : undefined))
                    try {
                      for (const targetRow of targets) {
                        await trashRow(targetRow)
                        closeDocumentTab(targetRow.id)
                      }
                      if (deletingFolder !== undefined) {
                        setCustomFolders(prev => prev.filter(f => f !== deletingFolder && !f.startsWith(`${deletingFolder}/`)))
                        showToast(targets.length > 0 ? `已删除文件夹「${deletingFolder}」及 ${targets.length} 个文件` : `已删除文件夹「${deletingFolder}」`)
                      }
                      setDeleteConfirm(undefined)
                    } catch {
                      setDeleteConfirm(undefined)
                    }
                  }}
                >{deleteConfirm.busy ? '删除中…' : deleteConfirm.folderPath !== undefined ? '确认彻底删除文件夹' : deleteConfirm.rows.length > 1 ? `确认彻底删除 (${deleteConfirm.rows.length})` : '确认彻底删除'}</button>
              )}
              <button type="button" disabled={deleteConfirm.busy} onClick={() => setDeleteConfirm(undefined)}>取消</button>
            </footer>
          </div>
        </div>
      )}
      {moveDraft !== undefined && (
        <div className="dsh-knowledge-repo-menu-backdrop" onMouseDown={() => setMoveDraft(undefined)}>
          <form className="dsh-knowledge-repo-dialog" onSubmit={event => { event.preventDefault(); void applyMove() }} onMouseDown={event => event.stopPropagation()}>
            <h4>{`移动「${moveDraft.row.title}」`}</h4>
            <label>
              <span>目标知识库</span>
              <select value={moveDraft.baseId} onChange={event => setMoveDraft({ ...moveDraft, baseId: event.target.value })}>
                {bases.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
              </select>
            </label>
            <label>
              <span>分组</span>
              <input type="text" value={moveDraft.group} placeholder="留空则保持原分组" onChange={event => setMoveDraft({ ...moveDraft, group: event.target.value })} />
            </label>
            <label className="dsh-knowledge-repo-dialog-check">
              <input type="checkbox" checked={moveDraft.wholeGroup} onChange={event => setMoveDraft({ ...moveDraft, wholeGroup: event.target.checked })} />
              <span>{`移动整个分组「${moveDraft.row.group || '未分组'}」下的全部文档`}</span>
            </label>
            <footer>
              <button type="submit" disabled={manageBusy}>{manageBusy ? '移动中…' : '移动'}</button>
              <button type="button" onClick={() => setMoveDraft(undefined)}>取消</button>
            </footer>
          </form>
        </div>
      )}
      {newBaseDraft !== undefined && (
        <div className="dsh-knowledge-repo-menu-backdrop" onMouseDown={() => setNewBaseDraft(undefined)}>
          <form className="dsh-knowledge-repo-dialog" onSubmit={event => { event.preventDefault(); void createBaseFromMenu() }} onMouseDown={event => event.stopPropagation()}>
            <h4>新建资料库</h4>
            <label>
              <span>名称</span>
              <input type="text" value={newBaseDraft.name} maxLength={120} autoFocus placeholder="例如：项目规范" onChange={event => setNewBaseDraft({ name: event.target.value })} />
            </label>
            <footer>
              <button type="submit" disabled={manageBusy || newBaseDraft.name.trim().length === 0}>{manageBusy ? '创建中…' : '创建'}</button>
              <button type="button" onClick={() => setNewBaseDraft(undefined)}>取消</button>
            </footer>
          </form>
        </div>
      )}
      {renameDraft !== undefined && (
        <div className="dsh-knowledge-repo-menu-backdrop" onMouseDown={() => { if (!renameBusy) setRenameDraft(undefined) }}>
          <form className="dsh-knowledge-repo-dialog" onSubmit={event => { event.preventDefault(); void applyRename() }} onMouseDown={event => event.stopPropagation()}>
            <h4>重命名文档</h4>
            <label>
              <span>标题</span>
              <input type="text" value={renameDraft.title} maxLength={200} disabled={renameBusy} autoFocus onChange={event => setRenameDraft({ ...renameDraft, title: event.target.value })} />
            </label>
            <footer>
              <button type="submit" disabled={renameBusy || renameDraft.title.trim().length === 0}>{renameBusy ? '保存中…' : '重命名'}</button>
              <button type="button" disabled={renameBusy} onClick={() => setRenameDraft(undefined)}>取消</button>
            </footer>
          </form>
        </div>
      )}
      {apiBase !== undefined && rulesForm !== undefined && (onboardingForced || (!rulesForm.onboardingCompleted && !onboardingDismissed)) && (
        <KnowledgeOnboardingModal
          apiBase={apiBase}
          initial={{
            autoIngest: rulesForm.autoIngest,
            autoBuildWiki: rulesForm.autoBuildWiki,
            allowAgentSave: rulesForm.allowAgentSave,
          }}
          onClose={() => { setOnboardingDismissed(true); setOnboardingForced(false) }}
          onCompleted={async (patch) => {
            await requestJson(apiBase, 'rules-settings', undefined, {
              method: 'PUT',
              body: {
                autoIngest: patch.autoIngest,
                autoBuildWiki: patch.autoBuildWiki,
                allowAgentSave: patch.allowAgentSave,
                onboardingCompleted: true,
              },
            })
            setOnboardingDismissed(true)
            setOnboardingForced(false)
            await loadRules()
            void loadOcr()
            showToast('首次配置已完成，知识库已按你的偏好就绪')
          }}
        />
      )}
      {clipDraft !== undefined && (
        <div className="dsh-knowledge-repo-menu-backdrop" onMouseDown={() => { if (!clipBusy) { setClipDraft(undefined); setClipSetupGuide(undefined) } }}>
          <form className="dsh-knowledge-repo-dialog" onSubmit={event => { event.preventDefault(); void clipPage() }} onMouseDown={event => event.stopPropagation()}>
            <h4>{clipDraft.mode === 'append' ? '抓取网页并追加到当前文档' : '导入链接'}</h4>
            <label>
              <span>链接地址</span>
              <input type="text" value={clipDraft.url} disabled={clipBusy} placeholder="粘贴网页或腾讯文档 / 飞书 / Notion / 金山文档链接" autoFocus onChange={event => { setClipSetupGuide(undefined); setClipDraft({ ...clipDraft, url: event.target.value }) }} />
            </label>
            {clipSetupGuide !== undefined && (
              <div style={{ padding: '8px 10px', borderRadius: 8, background: 'rgba(245, 158, 11, 0.08)', border: '1px solid rgba(245, 158, 11, 0.35)', fontSize: 12, display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div><strong>{clipSetupGuide.label}连接器未就绪</strong>：{clipSetupGuide.hint}</div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <code style={{ flex: 1, fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{clipSetupGuide.installCmd}</code>
                  <button type="button" style={{ fontSize: 11, padding: '2px 8px' }} onClick={() => { void navigator.clipboard?.writeText(clipSetupGuide.installCmd).then(() => showToast('已复制配置命令')) }}>复制</button>
                </div>
              </div>
            )}
            {clipDraft.mode === 'append'
              ? <p className="dsh-knowledge-repo-config-target">{`追加到：${selection?.title ?? '当前文档'}`}</p>
              : <>
                <label>
                  <span>知识库</span>
                  <select value={clipDraft.baseId} disabled={clipBusy} onChange={event => setClipDraft({ ...clipDraft, baseId: event.target.value })}>
                    {bases.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
                  </select>
                </label>
                <label>
                  <span>分组（普通网页生效，在线文档自动按平台归类）</span>
                  <input type="text" value={clipDraft.group} disabled={clipBusy} placeholder="网页抓取" onChange={event => setClipDraft({ ...clipDraft, group: event.target.value })} />
                </label>
              </>}
            <p className="dsh-knowledge-repo-config-target">支持腾讯文档 / 飞书 / Notion / 金山文档自动走 DSH 连接器导入并保留原链接；普通网页自动提取正文。</p>
            <footer>
              <button type="submit" disabled={clipBusy || clipDraft.url.trim().length === 0}>{clipBusy ? '导入中…' : clipSetupGuide ? '重试导入' : '导入'}</button>
              <button type="button" disabled={clipBusy} onClick={() => { setClipDraft(undefined); setClipSetupGuide(undefined) }}>取消</button>
            </footer>
          </form>
        </div>
      )}
      {reviewModal && (
        <div className="dsh-knowledge-repo-menu-backdrop" onMouseDown={() => setReviewModal(false)}>
          <div className="dsh-knowledge-repo-dialog dsh-knowledge-repo-review-modal" onMouseDown={event => event.stopPropagation()} role="dialog" aria-modal="true">
            <header className="dsh-knowledge-repo-review-modal-head">
              <h4>{`待审核的 AI 修改 · ${reviewGroups.length} 个文档`}</h4>
              <button type="button" aria-label="关闭" onClick={() => setReviewModal(false)}>×</button>
            </header>
            <div className="dsh-knowledge-repo-review-modal-body">
              {reviewGroups.length === 0
                ? <p className="dsh-knowledge-repo-hint" role="status">当前没有待审核的修改。</p>
                : reviewGroups.map(group => {
                  const changes = groupChanges(group)
                  return (
                    <article key={group.key} className="dsh-knowledge-repo-review-group-card">
                      <div className="dsh-knowledge-repo-review-list-head">
                        <span className={`dsh-knowledge-repo-review-kind is-${group.action}`}>{group.action === 'create' ? '新建' : group.action === 'conflict' ? '冲突' : '更新'}</span>
                        <strong>{group.title}</strong>
                        <em>{`${group.ids.length} 处修改`}</em>
                      </div>
                      {group.reasons.length > 0 && <p className="dsh-knowledge-repo-review-reason">{group.reasons[0]}</p>}
                      {changes.length === 0
                        ? <p className="dsh-knowledge-repo-config-target">{group.body.length === 0 ? '（没有可预览的正文）' : '（与当前正文暂无差异，或为新建文档）'}</p>
                        : <div className="dsh-knowledge-repo-review-diff">
                          {changes.map((row, index) => (
                            <div key={index} className={row.type === 'add' ? 'is-add' : 'is-remove'}>
                              <span className="dsh-knowledge-repo-review-marker">{row.type === 'add' ? '+' : '−'}</span>
                              <span>{row.text}</span>
                            </div>
                          ))}
                        </div>}
                      <div className="dsh-knowledge-repo-review-list-actions">
                        <button type="button" disabled={reviewAllBusy} onClick={() => { void reviewGroupAction(group, 'approve') }}>全部通过</button>
                        <button type="button" disabled={reviewAllBusy} onClick={() => { void reviewGroupAction(group, 'reject') }}>全部驳回</button>
                      </div>
                    </article>
                  )
                })}
            </div>
            <footer>
              <button type="button" onClick={() => setReviewModal(false)}>稍后处理</button>
              <button
                type="button"
                className="is-primary"
                disabled={reviewAllBusy || candidates.length === 0}
                onClick={() => { void approveAll() }}
              >
                {reviewAllBusy ? '提交中…' : `一键通过全部（${candidates.length} 处）`}
              </button>
            </footer>
          </div>
        </div>
      )}
      {!reviewModal && reviewGroups.length > 0 && (
        <button type="button" className="dsh-knowledge-repo-review-fab" onClick={() => setReviewModal(true)}>
          {`${reviewGroups.length} 个文档待审核`}
        </button>
      )}
      {!filesOnlyMode && !sessionCollapsed && sessionPane?.({ file: sessionFile, apiBase, sourceSessionId: effectiveSourceSessionId })}
    </div>
  )
}

interface NativeDocumentPaneProps {
  apiBase: string | undefined
  selection: Selection
  enabled: boolean
  baseName?: string | undefined
  sessionId?: string | undefined
  sourceSessionId?: string | undefined
  sessionOpen?: boolean | undefined
  onToggleSidebar: () => void
  onToggleSession?: () => void
  onBackToFiles?: () => void
  onSourceSession?: (sessionId: string | undefined) => void
  onOpenSession?: ((sessionId: string) => void) | undefined
  onRequestDelete?: () => void
  onDeleted?: () => void
}

/**
 * Center column: text editor for Markdown/plain sources, read-only file
 * preview for binary sources, with explicit loading / conflict / error states.
 */

interface RepoDreamForm {
  enabled: boolean
  time: string
  timeZone: string
  baseName: string
  maxInputChars: number
  retentionDays: number
  todayTurns?: number
  lastRunDay?: string
  lastError?: string
}

interface RepoConfigPageProps {
  apiBase: string
  onReloadOcr: () => void
  form: { enabled: boolean; baseUrl: string; model: string; apiKey: string; apiKeySet: boolean; timeoutMs: number; maxPages: number } | undefined
  busy: boolean
  notice: string
  onLoad: () => void
  onChange: (next: { enabled: boolean; baseUrl: string; model: string; apiKey: string; apiKeySet: boolean; timeoutMs: number; maxPages: number }) => void
  onSave: () => void
  onClose: () => void
  baseName?: string | undefined
  dream: RepoDreamForm | undefined
  dreamBusy: boolean
  dreamNotice: string
  onDreamChange: (next: RepoDreamForm) => void
  onDreamSave: () => void
  onDreamRun: (day: string, all?: boolean) => void
  dreamDay: string
  onDreamDayChange: (day: string) => void
  rules: { rules: string; autoIngest: boolean; wikiSchema: string; wikiProvider: string; wikiModel: string; wikiConcurrency: number; autoBuildWiki: boolean; featureRoutes: Record<string, { provider: string; model: string }>; forgetting: { enabled: boolean; halfLifeDays: number; forgetThreshold: number }; allowAgentSave: boolean; showAiKnowledgeBase: boolean; archiveFinalOnly: boolean; onboardingCompleted: boolean; enableExternalConnectors: boolean } | undefined
  availableWikiModels: ReadonlyArray<{ provider: string; model: string }>
  rulesBusy: boolean
  rulesNotice: string
  onRulesChange: (next: { rules: string; autoIngest: boolean; wikiSchema: string; wikiProvider: string; wikiModel: string; wikiConcurrency: number; autoBuildWiki: boolean; featureRoutes: Record<string, { provider: string; model: string }>; forgetting: { enabled: boolean; halfLifeDays: number; forgetThreshold: number }; allowAgentSave: boolean; showAiKnowledgeBase: boolean; archiveFinalOnly: boolean; onboardingCompleted: boolean; enableExternalConnectors: boolean }) => void
  onRulesSave: () => void
  promptPreview: string
  ruleProposals: Array<{ id: string; rules: string; wikiSchema: string; reason: string; createdAt: number }>
  proposalBusy: boolean
  onProposalGenerate: () => void
  onProposalDecide: (id: string, decision: 'approve' | 'reject') => void
  onStartOnboarding: () => void
  bases: ReadonlyArray<{ id: string; name: string; count: number }>
  onRefreshBases: () => void
  initialTab?: 'general' | 'models' | 'ocr' | 'dream' | 'connectors' | 'team' | 'ciri'
}

function KnowledgeOnboardingModal({
  apiBase,
  initial,
  onClose,
  onCompleted,
}: {
  apiBase: string
  initial: { autoIngest: boolean; autoBuildWiki: boolean; allowAgentSave: boolean }
  onClose: () => void
  onCompleted: (patch: { autoIngest: boolean; autoBuildWiki: boolean; allowAgentSave: boolean }) => Promise<void>
}) {
  const [step, setStep] = useState<1 | 2 | 3>(1)
  const [autoIngest, setAutoIngest] = useState(initial.autoIngest)
  const [autoBuildWiki, setAutoBuildWiki] = useState(initial.autoBuildWiki)
  const [allowAgentSave, setAllowAgentSave] = useState(initial.allowAgentSave)
  const [ciriEnabled, setCiriEnabled] = useState(true)
  const [ciriInfo, setCiriInfo] = useState<{ detected: boolean; brainDir: string; exists: boolean } | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    void requestJson(apiBase, 'ciri-bridge/status', undefined)
      .then((res: unknown) => {
        const d = res as { ciriServiceDetected?: boolean; resolvedBrainDir?: string; brainDirExists?: boolean; settings?: { enabled?: boolean } }
        setCiriInfo({
          detected: d.ciriServiceDetected === true,
          brainDir: d.resolvedBrainDir || '~/.dsh-ciri',
          exists: d.brainDirExists === true,
        })
        if (typeof d.settings?.enabled === 'boolean') setCiriEnabled(d.settings.enabled)
      })
      .catch(() => {})
  }, [apiBase])

  const finish = async () => {
    setSaving(true)
    try {
      await requestJson(apiBase, 'ciri-bridge/config', undefined, {
        method: 'PUT',
        body: { enabled: ciriEnabled, preferCiriInCiriMode: true },
      }).catch(() => {})
      await onCompleted({ autoIngest, autoBuildWiki, allowAgentSave })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="dsh-knowledge-repo-menu-backdrop" style={{ zIndex: 1200 }}>
      <div
        className="dsh-knowledge-repo-dialog"
        style={{ width: 560, maxWidth: '92vw', maxHeight: '86vh', overflowY: 'auto', padding: 20 }}
        onMouseDown={e => e.stopPropagation()}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
          <strong style={{ fontSize: 15 }}>欢迎使用资料库 · 首次使用配置引导（{step}/3）</strong>
          <button type="button" onClick={onClose} style={{ border: 0, background: 'transparent', fontSize: 16, cursor: 'pointer' }}>×</button>
        </div>
        <div style={{ display: 'flex', gap: 6, marginBottom: 14 }}>
          {[1, 2, 3].map(n => (
            <div key={n} style={{ flex: 1, height: 4, borderRadius: 4, background: n <= step ? '#2563eb' : '#e2e8f0' }} />
          ))}
        </div>

        {step === 1 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, fontSize: 13 }}>
            <p style={{ margin: 0, color: '#475569' }}>
              知识库默认对主会话模型保持<strong>极简只读</strong>（仅暴露 <code>kb_search</code> 和 <code>kb_read</code>），所有整理与 Wiki 维护由知识库插件后台自动完成。请按你的习惯选择：
            </p>
            <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', padding: 10, borderRadius: 8, border: '1px solid #e2e8f0' }}>
              <input type="checkbox" checked={autoBuildWiki} onChange={e => setAutoBuildWiki(e.target.checked)} style={{ marginTop: 3 }} />
              <span>
                <strong>文件增删改自动更新 Wiki（推荐）</strong>
                <div style={{ fontSize: 12, color: '#64748b' }}>上传、修改、抓取或删除文档时，后台自动编译/清理对应 Wiki 与图谱，默认跟随 DSH 主会话模型。</div>
              </span>
            </label>
            <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', padding: 10, borderRadius: 8, border: '1px solid #e2e8f0' }}>
              <input type="checkbox" checked={autoIngest} onChange={e => setAutoIngest(e.target.checked)} style={{ marginTop: 3 }} />
              <span>
                <strong>开启 AI 自动入库与每日 Dream 整理（默认关闭）</strong>
                <div style={{ fontSize: 12, color: '#64748b' }}>开启后才会启用「AI 知识库」自动沉淀对话与每日整理（AI 回写）；AI 知识库默认在列表中隐藏，可在设置里单独开启显示。</div>
              </span>
            </label>
            <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', padding: 10, borderRadius: 8, border: '1px solid #e2e8f0' }}>
              <input type="checkbox" checked={allowAgentSave} onChange={e => setAllowAgentSave(e.target.checked)} style={{ marginTop: 3 }} />
              <span>
                <strong>允许主会话模型调用 kb_save（默认关闭）</strong>
                <div style={{ fontSize: 12, color: '#64748b' }}>保持关闭时知识库对模型纯只读；开启后模型可在你明确要求时将内容保存到「我的收藏」。</div>
              </span>
            </label>
          </div>
        )}

        {step === 2 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, fontSize: 13 }}>
            <p style={{ margin: 0, color: '#475569' }}>
              扫描件 PDF 或图片可启用<strong>本地轻量 OCR</strong> 自动识别并生成结构化 Markdown（已有文字层的 PDF 会直接提取，不走 OCR）。如果暂时不需要可直接点「下一步」跳过。
            </p>
            <LocalOcrPicker apiBase={apiBase} onConfigured={() => {}} />
          </div>
        )}

        {step === 3 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, fontSize: 13 }}>
            <p style={{ margin: 0, color: '#475569' }}>
              <strong>Ciri 个人助理大脑联动</strong>：保持两个插件完全解耦、优先 Ciri。Ciri 管理你的人设与日常短记忆，知识库管理你的资料与 Wiki 图谱。
            </p>
            <div style={{ padding: 10, borderRadius: 8, background: '#f8fafc', border: '1px solid #e2e8f0', fontSize: 12 }}>
              <div>Ciri 服务状态：{ciriInfo?.detected ? '● 已检测到 Ciri' : '○ 独立待机（未安装或未启动 Ciri）'}</div>
              <div style={{ marginTop: 4 }}>大脑目录：<code>{ciriInfo?.brainDir ?? '~/.dsh-ciri'}</code>（{ciriInfo?.exists ? '目录已就绪' : '初始化 Ciri 后自动同步'}）</div>
            </div>
            <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', padding: 10, borderRadius: 8, border: '1px solid #e2e8f0' }}>
              <input type="checkbox" checked={ciriEnabled} onChange={e => setCiriEnabled(e.target.checked)} style={{ marginTop: 3 }} />
              <span>
                <strong>只读镜像 Ciri 大脑到知识库（推荐）</strong>
                <div style={{ fontSize: 12, color: '#64748b' }}>自动同步 Ciri 大脑的 Markdown 记忆参与全文检索与 Wiki 图谱编译，绝不改写 Ciri 原文件。</div>
              </span>
            </label>
          </div>
        )}

        <footer style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 18 }}>
          <button type="button" onClick={onClose} disabled={saving}>稍后再说</button>
          <div style={{ display: 'flex', gap: 8 }}>
            {step > 1 && <button type="button" onClick={() => setStep(s => (s === 3 ? 2 : 1))} disabled={saving}>上一步</button>}
            {step < 3
              ? <button type="button" onClick={() => setStep(s => (s === 1 ? 2 : 3))}>下一步</button>
              : <button type="button" disabled={saving} onClick={() => void finish()}>{saving ? '正在保存…' : '完成配置'}</button>}
          </div>
        </footer>
      </div>
    </div>
  )
}

interface LocalOcrPresetItem {
  id: string
  name: string
  engine: 'rapidocr' | 'ollama'
  model: string
  sizeLabel: string
  hardwareLabel: string
  description: string
  installed: boolean
}

interface LocalOcrStatusPayload {
  presets: LocalOcrPresetItem[]
  ollamaOnline: boolean
  uvAvailable: boolean
  rapidOcrRunning: boolean
  job: { state: 'idle' | 'running' | 'done' | 'error'; presetId?: string; progress: number; detail: string; error?: string }
}

function TeamSyncPanel({
  apiBase,
  bases,
  onRefreshBases,
}: {
  apiBase: string
  bases: ReadonlyArray<{ id: string; name: string; count: number }>
  onRefreshBases: () => void
  initialTab?: 'general' | 'models' | 'ocr' | 'dream' | 'connectors' | 'team' | 'ciri'
}) {
  interface TeamSyncSettingsView {
    enabled: boolean
    provider: 'git' | 'gitee' | 'cloud-drive'
    userName: string
    remoteUrl: string
    branch: string
    tokenSet: boolean
    cloudDrivePath: string
    targetFolder: string
    syncBaseIds: string[]
    autoSync: boolean
    intervalMinutes: number
    digestEnabled: boolean
    digestMode: 'daily' | 'monthly'
    digestTime: string
    digestBaseIds: string[]
  }
  interface TeamSyncStatusView {
    settings: TeamSyncSettingsView
    teamBaseId?: string
    teamBaseName: string
    syncing: boolean
    digestRunning: boolean
    lastSync?: { pushedFiles: number; pulledCreated: number; pulledUpdated: number; syncedAt: string; targetPath: string }
    lastDigest?: { title: string; sourceDocs: number; skipped?: boolean; reason?: string; generatedAt: string }
    lastError?: string
  }
  const [status, setStatus] = useState<TeamSyncStatusView | null>(null)
  const [form, setForm] = useState<TeamSyncSettingsView | null>(null)
  const [tokenInput, setTokenInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [digestBusy, setDigestBusy] = useState(false)
  const [digestNotice, setDigestNotice] = useState('')
  const todayStr = new Date().toISOString().slice(0, 10)
  const monthStr = todayStr.slice(0, 7)
  const [digestDate, setDigestDate] = useState(todayStr)
  const [digestMonth, setDigestMonth] = useState(monthStr)
  const [rangeStart, setRangeStart] = useState(new Date(Date.now() - 6 * 86_400_000).toISOString().slice(0, 10))
  const [rangeEnd, setRangeEnd] = useState(todayStr)

  const load = async () => {
    try {
      const data = await requestJson(apiBase, 'team-sync/status', undefined) as TeamSyncStatusView
      setStatus(data)
      setForm(data.settings)
    } catch { /* ignore */ }
  }
  useEffect(() => { void load() }, [apiBase])

  const toggleId = (list: string[], id: string): string[] =>
    list.includes(id) ? list.filter(x => x !== id) : [...list, id]

  const saveConfig = async () => {
    if (!form) return
    setBusy(true)
    setNotice('')
    try {
      const next = await requestJson(apiBase, 'team-sync/config', undefined, {
        method: 'PUT',
        body: {
          ...form,
          ...(tokenInput.trim().length > 0 ? { token: tokenInput.trim() } : {}),
        },
      }) as TeamSyncStatusView
      setStatus(next)
      setForm(next.settings)
      setTokenInput('')
      onRefreshBases()
      setNotice(next.teamBaseId ? '配置已保存，「团队资料」知识库已就绪' : '配置已保存')
    } catch (error) {
      setNotice(`保存失败：${errorMessage(error)}`)
    } finally {
      setBusy(false)
    }
  }

  const runSync = async (direction: 'both' | 'push' | 'pull') => {
    setBusy(true)
    setNotice('')
    try {
      const res = await requestJson(apiBase, 'team-sync/sync', undefined, {
        method: 'POST',
        body: { direction },
      }) as { result?: TeamSyncStatusView['lastSync']; status?: TeamSyncStatusView }
      if (res.status) { setStatus(res.status); setForm(res.status.settings) }
      onRefreshBases()
      const r = res.result
      setNotice(r ? `同步完成：推送 ${r.pushedFiles} 篇 · 拉取新增 ${r.pulledCreated} 篇 · 更新 ${r.pulledUpdated} 篇` : '同步完成')
    } catch (error) {
      setNotice(`同步失败：${errorMessage(error)}`)
    } finally {
      setBusy(false)
    }
  }

  const runDigest = async (mode: 'daily' | 'monthly' | 'range') => {
    setDigestBusy(true)
    setDigestNotice('')
    try {
      const res = await requestJson(apiBase, 'team-sync/digest', undefined, {
        method: 'POST',
        body: {
          mode,
          ...(mode === 'daily' ? { date: digestDate } : {}),
          ...(mode === 'monthly' ? { month: digestMonth } : {}),
          ...(mode === 'range' ? { startDate: rangeStart, endDate: rangeEnd } : {}),
          ...(form?.digestBaseIds && form.digestBaseIds.length > 0 ? { baseIds: form.digestBaseIds } : {}),
        },
      }) as { result?: TeamSyncStatusView['lastDigest']; status?: TeamSyncStatusView }
      if (res.status) setStatus(res.status)
      onRefreshBases()
      const r = res.result
      if (r?.skipped) setDigestNotice(r.reason || '该时间段暂无更新文档')
      else if (r) setDigestNotice(`整理完成：已生成「${r.title}」（汇总 ${r.sourceDocs} 篇），存入「团队资料」`)
    } catch (error) {
      setDigestNotice(`整理失败：${errorMessage(error)}`)
    } finally {
      setDigestBusy(false)
    }
  }

  if (!status || !form) return <p className="dsh-knowledge-repo-hint">正在读取团队同步配置…</p>
  return (
    <>
      <section className="dsh-kn-cfg-card">
        <div className="dsh-kn-cfg-card-head">
          <strong>Git / Gitee / 云盘自动同步</strong>
          <span>配置启用后自动建立「团队资料」知识库；上传到 <code>{`<目标文件夹>/<用户名>/`}</code>，多人协同零冲突。</span>
        </div>
        <div className="dsh-kn-cfg-grid2">
          <label className="dsh-kn-cfg-inline-check" style={{ gridColumn: '1 / -1' }}>
            <input type="checkbox" checked={form.enabled} disabled={busy} onChange={e => setForm({ ...form, enabled: e.target.checked })} />
            <span>启用团队同步（保存后自动建立「团队资料」知识库）</span>
          </label>
          <label className="dsh-kn-cfg-field">
            <span>同步方式</span>
            <select value={form.provider} disabled={busy} onChange={e => setForm({ ...form, provider: e.target.value as TeamSyncSettingsView['provider'] })}>
              <option value="gitee">Gitee 仓库</option>
              <option value="git">Git / GitHub 仓库</option>
              <option value="cloud-drive">本地云盘同步目录（OneDrive / 坚果云 / NAS）</option>
            </select>
          </label>
          <label className="dsh-kn-cfg-field">
            <span>你的用户名（必填，用于仓库/云盘子目录）</span>
            <input type="text" placeholder="例如：liyafeng" value={form.userName} disabled={busy} onChange={e => setForm({ ...form, userName: e.target.value })} />
          </label>
          {form.provider === 'cloud-drive' ? (
            <label className="dsh-kn-cfg-field" style={{ gridColumn: '1 / -1' }}>
              <span>云盘本地同步目录路径</span>
              <input type="text" placeholder="例如：D:\\OneDrive\\团队共享" value={form.cloudDrivePath} disabled={busy} onChange={e => setForm({ ...form, cloudDrivePath: e.target.value })} />
            </label>
          ) : (
            <>
              <label className="dsh-kn-cfg-field" style={{ gridColumn: '1 / -1' }}>
                <span>Git / Gitee 仓库地址 (HTTPS)</span>
                <input type="text" placeholder="https://gitee.com/org/team-knowledge.git" value={form.remoteUrl} disabled={busy} onChange={e => setForm({ ...form, remoteUrl: e.target.value })} />
              </label>
              <label className="dsh-kn-cfg-field">
                <span>分支名</span>
                <input type="text" value={form.branch} disabled={busy} onChange={e => setForm({ ...form, branch: e.target.value })} />
              </label>
              <label className="dsh-kn-cfg-field">
                <span>访问令牌 Token</span>
                <input type="password" placeholder={form.tokenSet ? '已保存，留空不修改' : '输入私人令牌 PAT'} value={tokenInput} disabled={busy} onChange={e => setTokenInput(e.target.value)} />
              </label>
            </>
          )}
          <label className="dsh-kn-cfg-field">
            <span>仓库 / 云盘内目标文件夹</span>
            <input type="text" placeholder="team-knowledge" value={form.targetFolder} disabled={busy} onChange={e => setForm({ ...form, targetFolder: e.target.value })} />
          </label>
          <div className="dsh-kn-cfg-grid2">
            <label className="dsh-kn-cfg-inline-check" style={{ alignSelf: 'end' }}>
              <input type="checkbox" checked={form.autoSync} disabled={busy} onChange={e => setForm({ ...form, autoSync: e.target.checked })} />
              <span>定时自动同步</span>
            </label>
            <label className="dsh-kn-cfg-field">
              <span>间隔 (分钟)</span>
              <input type="number" min={5} max={1440} value={form.intervalMinutes} disabled={busy} onChange={e => setForm({ ...form, intervalMinutes: Number(e.target.value) || 15 })} />
            </label>
          </div>
        </div>
        <div>
          <div style={{ fontSize: 12, opacity: 0.78, marginBottom: 6 }}>选择自动同步上传到云端/仓库的知识库：</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, fontSize: 12.5 }}>
            {bases.map(base => (
              <label key={base.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--knowledge-border, rgba(148,163,184,0.3))' }}>
                <input
                  type="checkbox"
                  checked={form.syncBaseIds.includes(base.id)}
                  disabled={busy}
                  onChange={() => setForm({ ...form, syncBaseIds: toggleId(form.syncBaseIds, base.id) })}
                />
                <span>{base.name}</span>
              </label>
            ))}
          </div>
        </div>
        <div className="dsh-kn-cfg-actions" style={{ flexWrap: 'wrap' }}>
          <button type="button" className="dsh-kn-cfg-btn-primary" disabled={busy} onClick={() => void saveConfig()}>{busy ? '处理中…' : '保存团队同步配置'}</button>
          <button type="button" className="dsh-kn-cfg-btn-ghost" disabled={busy || !form.enabled} onClick={() => void runSync('both')}>立即双向同步</button>
          <button type="button" className="dsh-kn-cfg-btn-ghost" disabled={busy || !form.enabled} onClick={() => void runSync('push')}>仅推送</button>
          <button type="button" className="dsh-kn-cfg-btn-ghost" disabled={busy || !form.enabled} onClick={() => void runSync('pull')}>仅拉取</button>
        </div>
        {status.lastSync && (
          <div style={{ fontSize: 11.5, opacity: 0.72 }}>
            上次同步：{status.lastSync.syncedAt.slice(0, 16).replace('T', ' ')} · 推送 {status.lastSync.pushedFiles} 篇 · 拉取 +{status.lastSync.pulledCreated}/~{status.lastSync.pulledUpdated}
          </div>
        )}
        {notice && <em className="dsh-knowledge-repo-config-notice" role="status">{notice}</em>}
        {status.lastError && <em style={{ fontSize: 12, color: '#dc2626' }}>{`错误：${status.lastError}`}</em>}
      </section>

      <section className="dsh-kn-cfg-card">
        <div className="dsh-kn-cfg-card-head">
          <strong>团队自动整理（日 / 月 / 自定义时间段 + 手动触发）</strong>
          <span>按选定知识库与时间范围自动汇总团队进展与经验，报告存入「团队资料 / 团队整理」。</span>
        </div>
        <div className="dsh-kn-cfg-grid3">
          <label className="dsh-kn-cfg-inline-check">
            <input type="checkbox" checked={form.digestEnabled} disabled={busy} onChange={e => setForm({ ...form, digestEnabled: e.target.checked })} />
            <span>开启定时整理</span>
          </label>
          <label className="dsh-kn-cfg-field">
            <span>自动周期</span>
            <select value={form.digestMode} disabled={busy} onChange={e => setForm({ ...form, digestMode: e.target.value === 'monthly' ? 'monthly' : 'daily' })}>
              <option value="daily">按日自动整理</option>
              <option value="monthly">按月自动整理（每月 1 日汇总上月）</option>
            </select>
          </label>
          <label className="dsh-kn-cfg-field">
            <span>执行时间</span>
            <input type="time" value={form.digestTime} disabled={busy} onChange={e => setForm({ ...form, digestTime: e.target.value })} />
          </label>
        </div>
        <div>
          <div style={{ fontSize: 12, opacity: 0.78, marginBottom: 6 }}>选择参与团队整理的知识库：</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, fontSize: 12.5 }}>
            {bases.map(base => (
              <label key={base.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--knowledge-border, rgba(148,163,184,0.3))' }}>
                <input
                  type="checkbox"
                  checked={form.digestBaseIds.includes(base.id)}
                  disabled={busy}
                  onChange={() => setForm({ ...form, digestBaseIds: toggleId(form.digestBaseIds, base.id) })}
                />
                <span>{base.name}</span>
              </label>
            ))}
          </div>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 6, borderTop: '1px solid var(--knowledge-border, rgba(148,163,184,0.2))' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
            <input type="date" value={digestDate} disabled={digestBusy} onChange={e => setDigestDate(e.target.value)} style={{ height: 30 }} />
            <button type="button" className="dsh-kn-cfg-btn-ghost" disabled={digestBusy} onClick={() => void runDigest('daily')}>手动日整理</button>
            <input type="month" value={digestMonth} disabled={digestBusy} onChange={e => setDigestMonth(e.target.value)} style={{ height: 30 }} />
            <button type="button" className="dsh-kn-cfg-btn-ghost" disabled={digestBusy} onClick={() => void runDigest('monthly')}>手动月整理</button>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 12, opacity: 0.78 }}>指定时间段：</span>
            <input type="date" value={rangeStart} disabled={digestBusy} onChange={e => setRangeStart(e.target.value)} style={{ height: 30 }} />
            <span>至</span>
            <input type="date" value={rangeEnd} disabled={digestBusy} onChange={e => setRangeEnd(e.target.value)} style={{ height: 30 }} />
            <button type="button" className="dsh-kn-cfg-btn-primary" disabled={digestBusy} onClick={() => void runDigest('range')}>{digestBusy ? '整理中…' : '立即整理时间段'}</button>
          </div>
        </div>
        {digestNotice && <em className="dsh-knowledge-repo-config-notice" role="status">{digestNotice}</em>}
      </section>
    </>
  )
}

function CiriBridgeCard({ apiBase }: { apiBase: string }) {
  interface CiriBridgeView {
    settings: {
      enabled: boolean
      brainDir: string
      baseName: string
      autoSync: boolean
      exportDigestToCiri: boolean
      preferCiriInCiriMode: boolean
    }
    ciriServiceDetected: boolean
    ciriVersion?: string
    resolvedBrainDir: string
    brainDirExists: boolean
    syncedCount: number
    syncing: boolean
    watching: boolean
    lastSync?: {
      ok: boolean
      skipped?: boolean
      reason?: string
      scanned: number
      created: number
      updated: number
      unchanged: number
      archived: number
      digestExported: boolean
      syncedAt: string
    }
    lastError?: string
    skillFilePath: string
    skillCapabilitiesYaml: string
  }
  const [data, setData] = useState<CiriBridgeView | null>(null)
  const [form, setForm] = useState<CiriBridgeView['settings'] | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [copied, setCopied] = useState(false)

  const load = async () => {
    try {
      const res = await requestJson(apiBase, 'ciri-bridge/status', undefined) as CiriBridgeView
      setData(res)
      setForm(res.settings)
    } catch {
      // 远端或未启用模式静默忽略
    }
  }

  useEffect(() => { void load() }, [apiBase])

  const save = async () => {
    if (!form) return
    setBusy(true)
    setNotice('')
    try {
      const res = await requestJson(apiBase, 'ciri-bridge/config', undefined, {
        method: 'PUT',
        body: form,
      }) as CiriBridgeView
      setData(res)
      setForm(res.settings)
      setNotice('Ciri 桥接配置已保存')
    } catch (error) {
      setNotice(`保存失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setBusy(false)
    }
  }

  const triggerSync = async (forceExportDigest = false) => {
    setBusy(true)
    setNotice('')
    try {
      const res = await requestJson(apiBase, 'ciri-bridge/sync', undefined, {
        method: 'POST',
        body: { forceExportDigest },
      }) as { result?: CiriBridgeView['lastSync']; status?: CiriBridgeView }
      if (res.status) {
        setData(res.status)
        setForm(res.status.settings)
      }
      const r = res.result
      if (r?.skipped) {
        setNotice(r.reason || '已跳过同步')
      } else if (r) {
        setNotice(`同步完成：扫描 ${r.scanned} · 新增 ${r.created} · 更新 ${r.updated} · 归档 ${r.archived}${r.digestExported ? ' · 已导出 Wiki 摘要到 Ciri' : ''}`)
      }
    } catch (error) {
      setNotice(`同步失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setBusy(false)
    }
  }

  const copyYaml = () => {
    if (!data?.skillCapabilitiesYaml) return
    void navigator.clipboard?.writeText(data.skillCapabilitiesYaml).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    })
  }

  if (!data || !form) return null
  return (
    <section className="dsh-knowledge-repo-config-card">
      <div className="dsh-knowledge-repo-config-head">
        <div>
          <strong>Ciri 个人助理桥接（解耦 · 优先 Ciri）</strong>
          <span>将 Ciri 大脑只读镜像到知识库参与 Wiki/图谱编译；在 Ciri 模式下自动退让 Prompt 与召回，避免双大脑冲突。</span>
        </div>
        <span style={{ fontSize: 12, color: data.ciriServiceDetected ? '#15803d' : '#64748b' }}>
          {data.ciriServiceDetected ? `● 已检测到 Ciri${data.ciriVersion ? ` v${data.ciriVersion}` : ''}` : '○ 独立待机（未检测到 Ciri 服务）'}
        </span>
      </div>
      <div style={{ fontSize: 12, color: '#64748b', marginBottom: 8 }}>
        当前大脑目录：<code>{data.resolvedBrainDir}</code>（{data.brainDirExists ? `存在 · 已镜像 ${data.syncedCount} 篇${data.watching ? ' · 监听中' : ''}` : '目录尚不存在，安装并初始化 Ciri 后自动同步'}）
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 8 }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span>大脑目录覆盖（留空自动跟随 Ciri）</span>
          <input
            type="text"
            placeholder="默认跟随 Ciri 或 ~/.dsh-ciri"
            value={form.brainDir}
            disabled={busy}
            onChange={e => setForm({ ...form, brainDir: e.target.value })}
          />
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span>镜像目标知识库名</span>
          <input
            type="text"
            value={form.baseName}
            disabled={busy}
            onChange={e => setForm({ ...form, baseName: e.target.value })}
          />
        </label>
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, marginBottom: 10, fontSize: 12.5 }}>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <input type="checkbox" checked={form.enabled} disabled={busy} onChange={e => setForm({ ...form, enabled: e.target.checked })} />
          <span>启用桥接</span>
        </label>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <input type="checkbox" checked={form.autoSync} disabled={busy} onChange={e => setForm({ ...form, autoSync: e.target.checked })} />
          <span>文件变动自动同步</span>
        </label>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <input type="checkbox" checked={form.preferCiriInCiriMode} disabled={busy} onChange={e => setForm({ ...form, preferCiriInCiriMode: e.target.checked })} />
          <span>Ciri 模式优先 Ciri（精简 L0、不重复召回）</span>
        </label>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <input type="checkbox" checked={form.exportDigestToCiri} disabled={busy} onChange={e => setForm({ ...form, exportDigestToCiri: e.target.checked })} />
          <span>同步时导出 Wiki 摘要到 Ciri（memory/areas/knowledge-digest.md）</span>
        </label>
      </div>
      <div className="dsh-knowledge-repo-create-actions">
        <button type="button" disabled={busy} onClick={() => void save()}>{busy ? '处理中…' : '保存桥接配置'}</button>
        <button type="button" disabled={busy} onClick={() => void triggerSync(false)}>立即同步 Ciri 大脑</button>
        <button type="button" disabled={busy} onClick={() => void triggerSync(true)}>导出 Wiki 摘要给 Ciri</button>
      </div>
      {notice.length > 0 && <em className="dsh-knowledge-repo-config-notice" role="status" style={{ display: 'block', marginTop: 6 }}>{notice}</em>}
      {data.lastError && <em style={{ display: 'block', marginTop: 4, fontSize: 12, color: '#dc2626' }}>{`上次错误：${data.lastError}`}</em>}
      <details className="dsh-knowledge-repo-prompt-preview" style={{ marginTop: 8 }}>
        <summary>查看 Ciri 按需工具门控配置（skillCapabilities，零常驻 Token）</summary>
        <div style={{ fontSize: 12, color: '#64748b', margin: '6px 0' }}>
          已自动生成 Capability Skill：<code>{data.skillFilePath}</code>。将下面片段粘贴到 DSH profile 的 <code>ciri</code> 配置下即可实现 Ciri 按需加载知识库工具：
        </div>
        <pre>{data.skillCapabilitiesYaml}</pre>
        <button type="button" onClick={copyYaml} style={{ marginTop: 6 }}>{copied ? '已复制 YAML' : '复制 YAML 片段'}</button>
      </details>
    </section>
  )
}

function LocalOcrPicker({ apiBase, onConfigured }: { apiBase: string; onConfigured: () => void }) {
  const [status, setStatus] = useState<LocalOcrStatusPayload | null>(null)
  const [selectedId, setSelectedId] = useState<string>('rapidocr-cpu')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const prevStateRef = useRef<string>('idle')

  const refresh = useCallback(async () => {
    try {
      const data = await requestJson(apiBase, 'ocr-local/status', undefined) as LocalOcrStatusPayload
      setStatus(data)
      if (prevStateRef.current === 'running' && data.job.state === 'done') {
        onConfigured()
      }
      prevStateRef.current = data.job.state
    } catch { /* ignore */ }
  }, [apiBase, onConfigured])

  useEffect(() => { void refresh() }, [refresh])

  useEffect(() => {
    if (status?.job.state !== 'running') return
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh()
    }, 1500)
    return () => window.clearInterval(timer)
  }, [refresh, status?.job.state])

  const startInstall = async () => {
    if (busy || status?.job.state === 'running') return
    setBusy(true)
    setErr('')
    try {
      await requestJson(apiBase, 'ocr-local/install', undefined, {
        method: 'POST',
        body: { presetId: selectedId },
      })
      prevStateRef.current = 'running'
      await refresh()
    } catch (failure) {
      setErr(errorMessage(failure))
    } finally {
      setBusy(false)
    }
  }

  const presets = status?.presets ?? []
  const currentPreset = presets.find(p => p.id === selectedId) ?? presets[0]
  const isRunning = busy || status?.job.state === 'running'

  return (
    <div style={{ padding: '10px 12px', marginBottom: 12, borderRadius: 8, border: '1px solid var(--knowledge-border, #cbd5e1)', background: 'var(--knowledge-surface-2, rgba(248,250,252,0.8))', display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
        <strong style={{ fontSize: 12.5 }}>一键配置本地轻量级 OCR 模型</strong>
        <span style={{ fontSize: 11.5, opacity: 0.78 }}>
          {status?.uvAvailable ? '🟢 uv 就绪' : '⚪ 未装 uv'} · {status?.ollamaOnline ? '🟢 Ollama 在线' : '⚪ Ollama 未运行'} {status?.rapidOcrRunning ? '· 🟢 RapidOCR 运行中' : ''}
        </span>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 8, alignItems: 'center' }}>
        <select
          aria-label="选择本地 OCR 模型"
          disabled={isRunning || presets.length === 0}
          value={selectedId}
          onChange={e => setSelectedId(e.target.value)}
          style={{ height: 30, borderRadius: 6, border: '1px solid var(--knowledge-border, #cbd5e1)', padding: '0 8px', fontSize: 12.5 }}
        >
          {presets.map(p => (
            <option key={p.id} value={p.id}>
              {`${p.name} · ${p.sizeLabel} · ${p.hardwareLabel}${p.installed ? ' ✓已就绪' : ''}`}
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={isRunning || presets.length === 0}
          onClick={() => { void startInstall() }}
          style={{ height: 30, padding: '0 12px', borderRadius: 6, border: 0, background: '#4f46e5', color: '#fff', fontSize: 12, fontWeight: 600, cursor: isRunning ? 'wait' : 'pointer' }}
        >{isRunning ? '安装配置中…' : currentPreset?.installed ? '直接应用配置' : '下载并自动配置'}</button>
      </div>
      {currentPreset && (
        <div style={{ fontSize: 11.5, opacity: 0.75 }}>{currentPreset.description}</div>
      )}
      {status?.job && status.job.state !== 'idle' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ height: 6, borderRadius: 99, background: 'rgba(148,163,184,0.22)', overflow: 'hidden' }}>
            <div style={{ height: '100%', width: `${Math.round(Math.max(0, Math.min(1, status.job.progress)) * 100)}%`, background: status.job.state === 'error' ? '#dc2626' : status.job.state === 'done' ? '#10b981' : '#4f46e5', transition: 'width .25s ease' }} />
          </div>
          <div style={{ fontSize: 11.5, color: status.job.state === 'error' ? '#dc2626' : status.job.state === 'done' ? '#059669' : 'inherit' }}>
            {status.job.detail}
          </div>
        </div>
      )}
      {err && <div style={{ fontSize: 11.5, color: '#dc2626' }}>{err}</div>}
    </div>
  )
}

/** Dedicated page: every uploaded file is processed by these rules. */
function ExternalConnectorsPanel({ apiBase }: { apiBase: string }) {
  interface ConnectorItem {
    id: string
    label: string
    domains: string[]
    mode: 'mcp' | 'cli' | 'custom_mcp'
    status: 'ready' | 'needs_auth' | 'not_installed'
    installCmd: string
    hint: string
    matchedTools: string[]
  }
  const [items, setItems] = useState<ConnectorItem[]>([])
  const [loading, setLoading] = useState(true)
  const [copiedId, setCopiedId] = useState('')

  const load = async () => {
    setLoading(true)
    try {
      const res = await requestJson(apiBase, 'connectors/status', undefined) as { connectors?: ConnectorItem[] }
      setItems(Array.isArray(res?.connectors) ? res.connectors : [])
    } catch {
      setItems([])
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => { void load() }, [apiBase])

  const copyCmd = (item: ConnectorItem) => {
    void navigator.clipboard?.writeText(item.installCmd).then(() => {
      setCopiedId(item.id)
      globalThis.setTimeout(() => setCopiedId(cur => (cur === item.id ? '' : cur)), 1800)
    }).catch(() => {})
  }

  return (
    <section className="dsh-kn-cfg-card">
      <div className="dsh-kn-cfg-card-head" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <h4>外部文档连接器</h4>
          <span>直接复用 DSH 连接器账号（零二次登录）。在「导入链接」中粘贴文档链接将自动按域名路由到对应平台并存入「我的上传 / 外部文档」。</span>
        </div>
        <button type="button" className="dsh-kn-cfg-btn-ghost" disabled={loading} onClick={() => { void load() }}>
          {loading ? '检测中…' : '重新检测'}
        </button>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
        {items.map(item => {
          const dotColor = item.status === 'ready' ? '#16a34a' : item.status === 'needs_auth' ? '#d97706' : '#94a3b8'
          const statusText = item.status === 'ready' ? '已就绪' : item.status === 'needs_auth' ? '待授权' : '未配置'
          return (
            <div key={item.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--knowledge-border, #e2e8f0)', fontSize: 12.5 }}>
              <span style={{ width: 8, height: 8, borderRadius: '50%', background: dotColor, flex: 'none' }} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <strong>{item.label}</strong>
                  <span style={{ fontSize: 11, color: '#64748b' }}>{item.domains.join(' · ')}</span>
                  <span style={{ fontSize: 11, color: dotColor, fontWeight: 500 }}>{statusText}</span>
                </div>
                <div style={{ fontSize: 11.5, color: '#64748b', marginTop: 2 }}>{item.hint}</div>
              </div>
              {item.status !== 'ready' && (
                <button type="button" className="dsh-kn-cfg-btn-ghost" style={{ flex: 'none', fontSize: 11.5 }} onClick={() => copyCmd(item)}>
                  {copiedId === item.id ? '已复制' : item.mode === 'custom_mcp' ? '复制指引' : '复制安装命令'}
                </button>
              )}
            </div>
          )
        })}
      </div>
    </section>
  )
}

function RepoConfigPage({ apiBase, onReloadOcr, form, busy, notice, onLoad, onChange, onSave, onClose, baseName, dream, dreamBusy, dreamNotice, onDreamChange, onDreamSave, onDreamRun, rules, availableWikiModels, rulesBusy, rulesNotice, onRulesChange, onRulesSave, promptPreview, dreamDay, onDreamDayChange, ruleProposals, proposalBusy, onProposalGenerate, onProposalDecide, onStartOnboarding, bases, onRefreshBases, initialTab }: RepoConfigPageProps) {
  useEffect(() => { onLoad() }, [])
  const [tab, setTab] = useState<'general' | 'models' | 'ocr' | 'dream' | 'connectors' | 'team' | 'ciri'>(initialTab ?? 'general')
  useEffect(() => { if (initialTab) setTab(initialTab) }, [initialTab])
  const patch = (next: Partial<NonNullable<RepoConfigPageProps['form']>>): void => {
    if (form === undefined) return
    onChange({ ...form, ...next })
  }
  const tabs: Array<{ id: 'general' | 'models' | 'ocr' | 'dream' | 'connectors' | 'team' | 'ciri'; label: string }> = [
    { id: 'general', label: '常规与权限' },
    { id: 'models', label: '模型与 Wiki' },
    { id: 'ocr', label: '本地 OCR' },
    { id: 'dream', label: '每日整理' },
    ...(rules?.enableExternalConnectors === true ? [{ id: 'connectors' as const, label: '外部连接器' }] : []),
    { id: 'team', label: '团队同步' },
    { id: 'ciri', label: 'Ciri 桥接' },
  ]
  return (
    <div className="dsh-knowledge-repo-config-page dsh-kn-cfg">
      <header className="dsh-kn-cfg-header">
        <div>
          <h3>资料库配置</h3>
          <p>按模块管理自动化、模型路由、本地 OCR 与 Ciri 桥接{baseName ? ` · 当前：${baseName}` : ''}。</p>
        </div>
        <div className="dsh-kn-cfg-head-actions">
          <button type="button" className="dsh-kn-cfg-btn-ghost" onClick={onStartOnboarding}>配置引导</button>
          <button type="button" className="dsh-kn-cfg-btn-ghost" onClick={onClose}>返回文件</button>
        </div>
      </header>
      <div className="dsh-kn-cfg-tabs" role="tablist" aria-label="配置分组">
        {tabs.map(item => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            className={`dsh-kn-cfg-tab${tab === item.id ? ' is-active' : ''}`}
            onClick={() => setTab(item.id)}
          >{item.label}</button>
        ))}
      </div>
      {form === undefined
        ? <p className="dsh-knowledge-repo-hint" role="status">正在读取配置…</p>
        : <form className="dsh-knowledge-repo-config-form dsh-kn-cfg-body" onSubmit={event => { event.preventDefault(); onSave() }}>
          {tab === 'general' && (
            <>
              <section className="dsh-kn-cfg-card">
                <div className="dsh-kn-cfg-card-head">
                  <strong>核心开关与只读策略</strong>
                  <span>默认主会话对资料库纯只读（仅暴露 kb_search / kb_read），所有整理与 Wiki 维护由后台完成。</span>
                </div>
                <div className="dsh-kn-cfg-switches">
                  <label className="dsh-kn-cfg-switch-item">
                    <input
                      type="checkbox"
                      checked={rules?.autoBuildWiki ?? true}
                      disabled={rulesBusy || rules === undefined}
                      onChange={event => rules !== undefined && onRulesChange({ ...rules, autoBuildWiki: event.target.checked })}
                    />
                    <div>
                      <b>自动 Wiki 编译与维护（默认开启，可关闭）</b>
                      <small>开启时文档新增 / 修改后自动编译 Wiki 与图谱，删除后自动清理孤立页；关闭后不再自动编译或清理，仍可在 Wiki 页手动触发。</small>
                    </div>
                  </label>
                  <label className="dsh-kn-cfg-switch-item">
                    <input
                      type="checkbox"
                      checked={rules?.autoIngest ?? false}
                      disabled={rulesBusy || rules === undefined}
                      onChange={event => rules !== undefined && onRulesChange({ ...rules, autoIngest: event.target.checked })}
                    />
                    <div>
                      <b>开启 AI 自动入库与「AI 知识库」（默认关闭）</b>
                      <small>开启后自动抽取对话与写入每日整理（AI 回写）；默认关闭，不再自动沉淀。关闭时不影响已有资料与手动上传。</small>
                    </div>
                  </label>
                  <label className="dsh-kn-cfg-switch-item">
                    <input
                      type="checkbox"
                      checked={rules?.allowAgentSave ?? false}
                      disabled={rulesBusy || rules === undefined}
                      onChange={event => rules !== undefined && onRulesChange({ ...rules, allowAgentSave: event.target.checked })}
                    />
                    <div>
                      <b>向主会话开放 kb_save 写入工具（默认关闭）</b>
                      <small>保持关闭时资料库对模型纯只读；开启后模型可在你明确要求时将内容保存到「我的收藏」。</small>
                    </div>
                  </label>
                  <label className="dsh-kn-cfg-switch-item">
                    <input
                      type="checkbox"
                      checked={rules?.showAiKnowledgeBase ?? false}
                      disabled={rulesBusy || rules === undefined}
                      onChange={event => rules !== undefined && onRulesChange({ ...rules, showAiKnowledgeBase: event.target.checked })}
                    />
                    <div>
                      <b>在资料库列表中显示「AI 知识库」（默认隐藏）</b>
                      <small>AI 知识库用于自动沉淀对话与每日整理，默认不出现在文件列表与资料库目录中；开启后才会显示。</small>
                    </div>
                  </label>
                  <label className="dsh-kn-cfg-switch-item">
                    <input
                      type="checkbox"
                      checked={rules?.archiveFinalOnly ?? true}
                      disabled={rulesBusy || rules === undefined}
                      onChange={event => rules !== undefined && onRulesChange({ ...rules, archiveFinalOnly: event.target.checked })}
                    />
                    <div>
                      <b>只归档本轮最终成品（默认开启）</b>
                      <small>开启后只保存本轮 present 交付的成品、网页剪藏等最终产物，不保存写文件/编辑/脚本产生的中间文件；用户上传的附件仍会归档。关闭后恢复为按本轮触达的文件归档。</small>
                    </div>
                  </label>
                  <label className="dsh-kn-cfg-switch-item">
                    <input
                      type="checkbox"
                      checked={rules?.enableExternalConnectors ?? false}
                      disabled={rulesBusy || rules === undefined}
                      onChange={event => rules !== undefined && onRulesChange({ ...rules, enableExternalConnectors: event.target.checked })}
                    />
                    <div>
                      <b>启用外部文档连接器（实验性，默认关闭）</b>
                      <small>开启后才显示腾讯文档 / 飞书 / Notion / 金山文档连接器配置与侧栏入口。</small>
                    </div>
                  </label>
                </div>
              </section>

              <section className="dsh-kn-cfg-card">
                <div className="dsh-kn-cfg-card-head">
                  <strong>自动遗忘与时间置信度衰减</strong>
                  <span>按艾宾浩斯半衰期随时间衰减记忆置信度，命中自动续命，跌破阈值自动软归档（红线约束永不遗忘）。</span>
                </div>
                <div className="dsh-kn-cfg-grid3">
                  <label className="dsh-kn-cfg-inline-check">
                    <input
                      type="checkbox"
                      checked={rules?.forgetting?.enabled ?? true}
                      disabled={rulesBusy || rules === undefined}
                      onChange={event => rules !== undefined && onRulesChange({ ...rules, forgetting: { ...rules.forgetting, enabled: event.target.checked } })}
                    />
                    <span>开启自动遗忘</span>
                  </label>
                  <label className="dsh-kn-cfg-field">
                    <span>基准半衰期（天）</span>
                    <input
                      type="number"
                      min={3}
                      max={365}
                      value={rules?.forgetting?.halfLifeDays ?? 30}
                      disabled={rulesBusy || rules === undefined}
                      onChange={event => rules !== undefined && onRulesChange({ ...rules, forgetting: { ...rules.forgetting, halfLifeDays: Math.max(3, Math.min(365, Number(event.target.value) || 30)) } })}
                    />
                  </label>
                  <label className="dsh-kn-cfg-field">
                    <span>归档置信度阈值</span>
                    <input
                      type="number"
                      min={0.05}
                      max={0.8}
                      step={0.05}
                      value={rules?.forgetting?.forgetThreshold ?? 0.25}
                      disabled={rulesBusy || rules === undefined}
                      onChange={event => rules !== undefined && onRulesChange({ ...rules, forgetting: { ...rules.forgetting, forgetThreshold: Math.max(0.05, Math.min(0.8, Number(event.target.value) || 0.25)) } })}
                    />
                  </label>
                </div>
                <div className="dsh-kn-cfg-actions">
                  <button type="button" className="dsh-kn-cfg-btn-primary" disabled={rulesBusy || rules === undefined} onClick={onRulesSave}>{rulesBusy ? '保存中…' : '保存常规配置'}</button>
                  {rulesNotice.length > 0 && <em className="dsh-knowledge-repo-config-notice" role="status">{rulesNotice}</em>}
                </div>
              </section>
            </>
          )}

          {tab === 'models' && (
            <>
              <section className="dsh-kn-cfg-card">
                <div className="dsh-kn-cfg-card-head">
                  <strong>任务模型路由与 Wiki 并发</strong>
                  <span>留空默认实时跟随 DSH 主会话默认模型；Wiki 编译推荐快速非思考模型。</span>
                </div>
                <div className="dsh-kn-cfg-route-list">
                  {([
                    ['wiki', 'Wiki 编译 (wiki)'],
                    ['extract', '知识抽取 (extract)'],
                    ['skill-propose', '技能生成 (skill-propose)'],
                    ['skill-judge', '技能评判 (skill-judge)'],
                    ['embed', '向量嵌入 (embed)'],
                    ['rerank', '检索重排 (rerank)'],
                    ['image', '视觉理解 (image)'],
                  ] as const).map(([feature, label]) => {
                    const route = rules?.featureRoutes?.[feature] ?? (feature === 'wiki' && rules?.wikiProvider && rules?.wikiModel ? { provider: rules.wikiProvider, model: rules.wikiModel } : undefined)
                    const value = route ? `${route.provider}::${route.model}` : ''
                    return (
                      <div key={feature} className="dsh-kn-cfg-route-row">
                        <span>{label}</span>
                        <select
                          aria-label={label}
                          disabled={rulesBusy || rules === undefined}
                          value={value}
                          onChange={event => {
                            if (rules === undefined) return
                            const raw = event.target.value
                            const nextRoutes = { ...rules.featureRoutes }
                            if (!raw) {
                              delete nextRoutes[feature]
                            } else {
                              const [p, m] = raw.split('::')
                              if (p && m) nextRoutes[feature] = { provider: p, model: m }
                            }
                            onRulesChange({
                              ...rules,
                              featureRoutes: nextRoutes,
                              ...(feature === 'wiki' ? { wikiProvider: nextRoutes.wiki?.provider ?? '', wikiModel: nextRoutes.wiki?.model ?? '' } : {}),
                            })
                          }}
                        >
                          <option value="">{feature === 'skill-judge' ? '跟随会话 / 人工审核' : '跟随 DSH 主会话默认模型'}</option>
                          {availableWikiModels.map(item => (
                            <option key={`${item.provider}::${item.model}`} value={`${item.provider}::${item.model}`}>
                              {`${item.provider} / ${item.model}`}
                            </option>
                          ))}
                        </select>
                      </div>
                    )
                  })}
                  <div className="dsh-kn-cfg-route-row">
                    <span>Wiki 编译并发数</span>
                    <select
                      aria-label="Wiki 并发数"
                      disabled={rulesBusy || rules === undefined}
                      value={String(rules?.wikiConcurrency ?? 3)}
                      onChange={event => rules !== undefined && onRulesChange({ ...rules, wikiConcurrency: Number(event.target.value) || 3 })}
                    >
                      {[1, 2, 3, 4, 5, 6].map(n => <option key={n} value={String(n)}>{`并发 ${n}`}</option>)}
                    </select>
                  </div>
                </div>
                <div className="dsh-kn-cfg-actions">
                  <button type="button" className="dsh-kn-cfg-btn-primary" disabled={rulesBusy || rules === undefined} onClick={onRulesSave}>{rulesBusy ? '保存中…' : '保存模型配置'}</button>
                  {rulesNotice.length > 0 && <em className="dsh-knowledge-repo-config-notice" role="status">{rulesNotice}</em>}
                </div>
              </section>

              <section className="dsh-kn-cfg-card">
                <div className="dsh-kn-cfg-card-head">
                  <strong>抽取规则与 Wiki Schema（高级）</strong>
                  <span>每行一条硬约束，控制抽取边界与 Wiki 生成结构。</span>
                </div>
                <details className="dsh-knowledge-repo-prompt-preview" open>
                  <summary>{`自定义抽取规则（${(rules?.rules ?? '').length}/4000）`}</summary>
                  <textarea
                    className="dsh-knowledge-repo-config-rules"
                    aria-label="自定义规则"
                    rows={5}
                    maxLength={4000}
                    placeholder="每行一条规则，例如：不要收录会议闲聊与一次性命令…"
                    value={rules?.rules ?? ''}
                    disabled={rulesBusy}
                    onChange={event => rules !== undefined && onRulesChange({ ...rules, rules: event.target.value })}
                  />
                </details>
                <details className="dsh-knowledge-repo-prompt-preview">
                  <summary>编辑 Wiki Schema</summary>
                  <textarea
                    className="dsh-knowledge-repo-config-rules"
                    aria-label="Wiki Schema"
                    rows={6}
                    maxLength={6000}
                    placeholder="Wiki Schema（默认已填，可修改）…"
                    value={rules?.wikiSchema ?? ''}
                    disabled={rulesBusy}
                    onChange={event => rules !== undefined && onRulesChange({ ...rules, wikiSchema: event.target.value })}
                  />
                </details>
                <details className="dsh-knowledge-repo-prompt-preview">
                  <summary>{`查看当前生效提示词（${promptPreview.length} 字符）`}</summary>
                  <pre aria-label="当前生效的抽取提示词">{promptPreview.length === 0 ? '读取中…' : promptPreview}</pre>
                </details>
                <div className="dsh-kn-cfg-actions">
                  <button type="button" className="dsh-kn-cfg-btn-primary" disabled={rulesBusy || rules === undefined} onClick={onRulesSave}>{rulesBusy ? '保存中…' : '保存规则'}</button>
                  <button type="button" className="dsh-kn-cfg-btn-ghost" disabled={proposalBusy} onClick={onProposalGenerate}>{proposalBusy ? '处理中…' : '让 AI 建议规则修订'}</button>
                </div>
                {ruleProposals.length > 0 && (
                  <ul className="dsh-knowledge-repo-rule-proposals">
                    {ruleProposals.map(proposal => (
                      <li key={proposal.id}>
                        <div><strong>AI 提议的规则修订</strong><em>{proposal.reason}</em></div>
                        <details><summary>查看完整提议</summary><pre>{`## 规则\n${proposal.rules}\n\n## Wiki Schema\n${proposal.wikiSchema}`}</pre></details>
                        <div className="dsh-knowledge-repo-create-actions">
                          <button type="button" disabled={proposalBusy} onClick={() => onProposalDecide(proposal.id, 'approve')}>采纳</button>
                          <button type="button" disabled={proposalBusy} onClick={() => onProposalDecide(proposal.id, 'reject')}>忽略</button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          )}

          {tab === 'ocr' && (
            <section className="dsh-kn-cfg-card">
              <div className="dsh-kn-cfg-card-head">
                <strong>本地轻量 OCR 与解析策略</strong>
                <span>有文字层的 PDF、Office 与 Markdown 优先直接解析；仅图片与扫描版 PDF 走 OCR。</span>
              </div>
              <LocalOcrPicker apiBase={apiBase} onConfigured={onReloadOcr} />
              <details className="dsh-knowledge-repo-prompt-preview">
                <summary>高级：手动配置 OpenAI 兼容 OCR 接口</summary>
                <div className="dsh-kn-cfg-grid2" style={{ marginTop: 10 }}>
                  <label className="dsh-kn-cfg-inline-check" style={{ gridColumn: '1 / -1' }}>
                    <input type="checkbox" checked={form.enabled} onChange={event => patch({ enabled: event.target.checked })} />
                    <span>{form.enabled ? '已启用 OCR（扫描件 PDF / 图片自动识别并结构化）' : '已关闭 OCR'}</span>
                  </label>
                  <label className="dsh-kn-cfg-field">
                    <span>模型名称</span>
                    <input type="text" value={form.model} placeholder="rapidocr-local 或视觉模型" onChange={event => patch({ model: event.target.value })} />
                  </label>
                  <label className="dsh-kn-cfg-field">
                    <span>服务地址</span>
                    <input type="text" value={form.baseUrl} placeholder="http://127.0.0.1:18432/v1" onChange={event => patch({ baseUrl: event.target.value })} />
                  </label>
                  <label className="dsh-kn-cfg-field">
                    <span>API Key</span>
                    <input type="password" value={form.apiKey} placeholder={form.apiKeySet ? '已保存，留空不修改' : 'sk-...'} onChange={event => patch({ apiKey: event.target.value })} />
                  </label>
                  <div className="dsh-kn-cfg-grid2">
                    <label className="dsh-kn-cfg-field">
                      <span>超时 (ms)</span>
                      <input type="number" min={1000} value={form.timeoutMs} onChange={event => patch({ timeoutMs: Number(event.target.value) || 120000 })} />
                    </label>
                    <label className="dsh-kn-cfg-field">
                      <span>最大页数</span>
                      <input type="number" min={1} value={form.maxPages} onChange={event => patch({ maxPages: Number(event.target.value) || 20 })} />
                    </label>
                  </div>
                </div>
              </details>
              <div className="dsh-kn-cfg-actions">
                <button type="submit" className="dsh-kn-cfg-btn-primary" disabled={busy}>{busy ? '保存中…' : '保存 OCR 配置'}</button>
                {notice.length > 0 && <em className="dsh-knowledge-repo-config-notice" role="status">{notice}</em>}
              </div>
            </section>
          )}

          {tab === 'dream' && (
            <section className="dsh-kn-cfg-card">
              <div className="dsh-kn-cfg-card-head">
                <strong>每日自动整理（Dream）</strong>
                <span>每天定时汇总当天会话文本与 AI 知识库零散条目，生成一篇精简 Markdown 笔记。</span>
              </div>
              <div className="dsh-kn-cfg-grid2">
                <label className="dsh-kn-cfg-inline-check" style={{ gridColumn: '1 / -1' }}>
                  <input type="checkbox" checked={dream?.enabled ?? false} onChange={event => dream !== undefined && onDreamChange({ ...dream, enabled: event.target.checked })} />
                  <span>启用每晚自动整理（需同时开启「常规与权限」里的 AI 自动入库）</span>
                </label>
                <label className="dsh-kn-cfg-field">
                  <span>执行时间</span>
                  <input type="time" value={dream?.time ?? '23:30'} onChange={event => dream !== undefined && onDreamChange({ ...dream, time: event.target.value })} />
                </label>
                <label className="dsh-kn-cfg-field">
                  <span>时区</span>
                  <input type="text" value={dream?.timeZone ?? 'Asia/Shanghai'} onChange={event => dream !== undefined && onDreamChange({ ...dream, timeZone: event.target.value })} />
                </label>
                <label className="dsh-kn-cfg-field">
                  <span>目标知识库</span>
                  <input type="text" value={dream?.baseName ?? 'AI 知识库'} onChange={event => dream !== undefined && onDreamChange({ ...dream, baseName: event.target.value })} />
                </label>
                <label className="dsh-kn-cfg-field">
                  <span>对话缓冲保留天数</span>
                  <input type="number" min={1} value={dream?.retentionDays ?? 14} onChange={event => dream !== undefined && onDreamChange({ ...dream, retentionDays: Number(event.target.value) || 14 })} />
                </label>
              </div>
              <p className="dsh-knowledge-repo-config-target" style={{ marginTop: 8 }}>
                {`今天已记录 ${dream?.todayTurns ?? 0} 条会话`}
                {dream?.lastRunDay ? ` · 上次运行：${dream.lastRunDay}` : ' · 尚未运行'}
                {dream?.lastError ? ` · 上次错误：${dream.lastError}` : ''}
              </p>
              <div className="dsh-kn-cfg-actions" style={{ flexWrap: 'wrap' }}>
                <button type="button" className="dsh-kn-cfg-btn-primary" disabled={dreamBusy || dream === undefined} onClick={onDreamSave}>{dreamBusy ? '处理中…' : '保存整理设置'}</button>
                <button type="button" className="dsh-kn-cfg-btn-ghost" disabled={dreamBusy} onClick={() => onDreamRun('')}>立即整理今天</button>
                <input type="date" aria-label="整理日期" value={dreamDay} disabled={dreamBusy} onChange={event => onDreamDayChange(event.target.value)} style={{ height: 30 }} />
                <button type="button" className="dsh-kn-cfg-btn-ghost" disabled={dreamBusy || dreamDay.length === 0} onClick={() => onDreamRun(dreamDay)}>整理该日</button>
              </div>
              {dreamNotice.length > 0 && <em className="dsh-knowledge-repo-config-notice" role="status">{dreamNotice}</em>}
            </section>
          )}

          {tab === 'connectors' && <ExternalConnectorsPanel apiBase={apiBase} />}
          {tab === 'team' && <TeamSyncPanel apiBase={apiBase} bases={bases} onRefreshBases={onRefreshBases} />}
          {tab === 'ciri' && <CiriBridgeCard apiBase={apiBase} />}
        </form>}
    </div>
  )
}

function NativeDocumentPane({ apiBase, selection, enabled, baseName, sessionId, sourceSessionId, sessionOpen, onToggleSidebar, onToggleSession, onBackToFiles, onSourceSession, onOpenSession, onRequestDelete, onDeleted }: NativeDocumentPaneProps) {
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [loadError, setLoadError] = useState('')
  const [meta, setMeta] = useState<DocumentTextState>()
  const [draft, setDraft] = useState('')
  const [version, setVersion] = useState(0)
  const [savedBody, setSavedBody] = useState('')
  const [saveState, setSaveState] = useState<'' | 'saving' | 'saved' | 'error'>('')
  const [saveError, setSaveError] = useState('')
  const [reloadToken, setReloadToken] = useState(0)
  interface RemoteSourceView {
    provider: string
    providerLabel: string
    remoteUrl: string
    remoteId: string
    remoteUpdatedAt: string
    lastSyncedAt: string
  }
  const [remoteSource, setRemoteSource] = useState<RemoteSourceView>()
  const [remoteSyncing, setRemoteSyncing] = useState(false)
  const [remoteNotice, setRemoteNotice] = useState('')
  const syncRemoteDoc = async (): Promise<void> => {
    if (apiBase === undefined || remoteSyncing) return
    setRemoteSyncing(true)
    setRemoteNotice('')
    try {
      const response = await fetch(`${apiBase}/docs/${encodeURIComponent(selection.id)}/sync-remote`, {
        method: 'POST',
        credentials: 'include',
        headers: { ...CLIENT_HEADERS, 'content-type': 'application/json' },
        body: '{}',
      })
      const data = await response.json().catch(() => ({})) as {
        body?: string
        version?: number
        action?: string
        remoteSource?: RemoteSourceView
        error?: string
      }
      if (!response.ok) throw new Error(data.error || `拉取失败（HTTP ${response.status}）`)
      if (typeof data.body === 'string') {
        setDraft(data.body)
        setSavedBody(data.body)
        if (typeof data.version === 'number') setVersion(data.version)
        void loadIntoEditor.current?.(data.body)
      }
      if (data.remoteSource) setRemoteSource(data.remoteSource)
      setRemoteNotice(data.action === 'unchanged' ? '已是最新' : '已拉取更新')
    } catch (failure) {
      setRemoteNotice(errorMessage(failure))
    } finally {
      setRemoteSyncing(false)
    }
  }
  interface RevisionTreeItem {
    id: string
    entryId: string
    parentId: string | null
    version: number
    actor: 'human' | 'agent'
    action: 'create' | 'edit' | 'fork' | 'restore'
    summary: string
    bodySnapshot: string
    createdAt: string
  }
  const [treeOpen, setTreeOpen] = useState(false)
  const [treeLoading, setTreeLoading] = useState(false)
  const [treeNodes, setTreeNodes] = useState<RevisionTreeItem[]>([])
  const [treeSelectedId, setTreeSelectedId] = useState<string>()
  const [treeRestoring, setTreeRestoring] = useState(false)
  const loadRevisionTree = async (): Promise<void> => {
    if (apiBase === undefined) return
    setTreeLoading(true)
    try {
      const data = await requestJson(apiBase, `docs/${encodeURIComponent(selection.id)}/revision-tree`, undefined) as { nodes?: RevisionTreeItem[] }
      setTreeNodes(Array.isArray(data?.nodes) ? data.nodes : [])
    } catch {
      setTreeNodes([])
    } finally {
      setTreeLoading(false)
    }
  }
  const toggleRevisionTree = (): void => {
    const next = !treeOpen
    setTreeOpen(next)
    if (next) void loadRevisionTree()
  }
  const restoreRevisionNode = async (nodeId: string): Promise<void> => {
    if (apiBase === undefined || treeRestoring) return
    setTreeRestoring(true)
    try {
      const res = await requestJson(apiBase, `docs/${encodeURIComponent(selection.id)}/revision-tree/restore`, undefined, {
        method: 'POST',
        body: { nodeId },
      }) as { version?: number; body?: string }
      if (typeof res?.body === 'string') {
        setDraft(res.body)
        setSavedBody(res.body)
      }
      if (typeof res?.version === 'number') setVersion(res.version)
      setSaveState('saved')
      setReloadToken(v => v + 1)
      await loadRevisionTree()
    } finally {
      setTreeRestoring(false)
    }
  }
  useEffect(() => {
    setTreeOpen(false)
    setTreeNodes([])
    setTreeSelectedId(undefined)
  }, [selection.id])
  const editorHost = useRef<HTMLDivElement | null>(null)
  const [sourceMode, setSourceMode] = useState(false)
  const [editorError, setEditorError] = useState('')
  const [editorFont, setEditorFont] = useState<number>(() => readEditorFont())
  const [editorUnavailable, setEditorUnavailable] = useState(false)
  const [univerUrl, setUniverUrl] = useState<string>()
  const [univerError, setUniverError] = useState('')
  const [officePdfUrl, setOfficePdfUrl] = useState<string>()
  const [pendingChanges, setPendingChanges] = useState<Array<{ id: string; title: string; body: string; reason?: string }>>([])
  const [reviewBusy, setReviewBusy] = useState(false)
  const [reviewError, setReviewError] = useState('')
  const [reviewOpen, setReviewOpen] = useState(false)
  useEffect(() => {
    if (apiBase === undefined || !enabled) return undefined
    const controller = new AbortController()
    void requestJson(apiBase, 'candidates?status=pending&limit=50', controller.signal).then(value => {
      if (controller.signal.aborted) return
      const items = asArray(value).filter(item => item !== null && typeof item === 'object') as Array<Record<string, unknown>>
      setPendingChanges(items
        .filter(item => asText(item.targetId) === selection.id)
        .map(item => {
          const draft = item.draft as Record<string, unknown> | undefined
          return {
            id: asText(item.id),
            title: asText(draft?.title) || asText(item.title) || '修改本文档',
            body: asText(draft?.body) || '',
            ...(asText(item.reason).length === 0 ? {} : { reason: asText(item.reason) }),
          }
        })
        .filter(item => item.id.length > 0))
    }).catch(() => { if (!controller.signal.aborted) setPendingChanges([]) })
    return () => { controller.abort() }
  }, [apiBase, enabled, reviewBusy, selection.id])
  const reviewCandidate = async (id: string, decision: 'approve' | 'reject'): Promise<void> => {
    if (apiBase === undefined || reviewBusy) return
    setReviewBusy(true)
    setReviewError('')
    try {
      await requestJson(apiBase, `candidates/${encodeURIComponent(id)}/review`, undefined, { method: 'POST', body: { decision } })
      setPendingChanges(current => current.filter(item => item.id !== id))
    } catch (failure) {
      setReviewError(errorMessage(failure))
    } finally {
      setReviewBusy(false)
    }
  }

  const editable = isTextSelection(selection)
  const office = !editable && officeExtensionOf(selection) !== undefined

  const [openingOffice, setOpeningOffice] = useState(false)
  const [officeHandle, setOfficeHandle] = useState<string>()
  const [savingOffice, setSavingOffice] = useState(false)
  const [officeNotice, setOfficeNotice] = useState('')
  const saveOffice = async (): Promise<void> => {
    if (apiBase === undefined || officeHandle === undefined || savingOffice) return
    setSavingOffice(true)
    setUniverError('')
    setOfficeNotice('')
    try {
      const artifactId = selection.artifactId ?? selection.id.replace(/^artifact:/u, '')
      const path = selection.artifactUrl === undefined
        ? `docs/${encodeURIComponent(selection.id)}/univer-export`
        : `artifacts/${encodeURIComponent(artifactId)}/univer-export`
      await requestJson(apiBase, path, undefined, { method: 'POST', body: { handleId: officeHandle } })
      setUniverUrl(undefined)
      setOfficeHandle(undefined)
      setOfficeNotice('已保存为新版本，正在重新打开编辑…')
      // 保存后关闭旧副本是为了重新读取新版本；必须清掉“已自动打开”标记，
      // 否则同一个文件不会再次自动打开，界面就停在了预览态。
      autoOpenedOffice.current = undefined
      setReloadToken(value => value + 1)
    } catch (failure) {
      setUniverError(errorMessage(failure))
    } finally {
      setSavingOffice(false)
    }
  }
  const openOffice = async () => {
    if (!enabled || apiBase === undefined || sessionId === undefined || openingOffice) return
    setOpeningOffice(true)
    setUniverError('')
    setOfficeNotice('')
    const docId = encodeURIComponent(selection.id)
    const artifactId = encodeURIComponent(selection.artifactId ?? selection.id.replace(/^artifact:/u, ''))
    const path = selection.artifactUrl === undefined ? `docs/${docId}/univer` : `artifacts/${artifactId}/univer`
    let handleId = ''
    try {
      const value = await requestJson(apiBase, path, undefined, { method: 'POST', body: { sessionId } })
      const url = value !== null && typeof value === 'object' ? asText((value as Record<string, unknown>).url) : ''
      if (!url.startsWith('/univer-viewer/')) throw new Error('Univer 没有返回查看地址')
      const target = new URL(url, window.location.origin)
      if (target.searchParams.get('scope') !== 'trunk' || target.searchParams.get('sessionId') !== sessionId) {
        throw new Error('当前知识库服务未返回可编辑的 Office 副本')
      }
      handleId = value !== null && typeof value === 'object' ? asText((value as Record<string, unknown>).handleId) : ''
      if (!/^[a-f0-9]{16,}$/u.test(handleId)) {
        const legacy = value !== null && typeof value === 'object' && asText((value as Record<string, unknown>).worktreeId).length > 0
        throw new Error(legacy
          ? 'DSH 还运行着旧版知识库插件，重启后即可用可编辑副本。'
          : '当前知识库服务未返回可保存的编辑副本')
      }
      const viewer = await fetch(url, { credentials: 'include', cache: 'no-store' })
      if (!viewer.ok) throw new Error(`无法打开 Univer 编辑器（HTTP ${viewer.status}）`)
      await viewer.body?.cancel()
      setOfficeHandle(handleId)
      setOfficeNotice('')
      setUniverUrl(url)
    } catch (failure) {
      // 服务端已经建了副本、但 viewer 打不开时立刻释放，避免反复重试把副本配额占满。
      if (handleId.length > 0) {
        void requestJson(apiBase, path, undefined, { method: 'DELETE', body: { handleId } }).catch(() => {})
        handleId = ''
      }
      setUniverError(failure instanceof TypeError
        ? '无法连接本地 Univer 编辑服务（请求被中断或服务未响应），请确认 DSH 仍在运行后重试'
        : errorMessage(failure))
    } finally {
      setOpeningOffice(false)
    }
  }

  // Selecting an Office file opens the editable copy immediately; the button
  // stays as a manual retry after a failure.
  // Every file switch starts a fresh Office session: the previous viewer URL
  // belongs to another document, so it must not survive the switch.
  useEffect(() => {
    setUniverUrl(undefined)
    setUniverError('')
    setOfficePdfUrl(undefined)
    setOfficeNotice('')
    setOpeningOffice(false)
    setReviewOpen(false)
    setPendingChanges([])
  }, [selection.id])

  const htmlDocument = isHtmlSelection(selection)
  const [htmlSource, setHtmlSource] = useState<string>()
  const [htmlError, setHtmlError] = useState('')
  const [htmlSourceMode, setHtmlSourceMode] = useState(false)
  const [htmlVersion, setHtmlVersion] = useState(0)
  const [htmlToken, setHtmlToken] = useState(() => 'html-' + Math.random().toString(36).slice(2))
  const [htmlDraft, setHtmlDraft] = useState<string>()
  const [htmlSaveState, setHtmlSaveState] = useState<'' | 'saving' | 'saved' | 'error'>('')
  const [htmlSaveError, setHtmlSaveError] = useState('')
  const htmlFrame = useRef<HTMLIFrameElement>(null)
  const htmlSaveTimer = useRef<ReturnType<typeof globalThis.setTimeout>>()
  const htmlDirty = htmlDraft !== undefined && htmlDraft !== htmlSource
  const saveHtml = async (): Promise<void> => {
    if (apiBase === undefined || htmlDraft === undefined || saveHtmlBusy()) return
    if (htmlDraft === htmlSource) return
    setHtmlSaveState('saving')
    setHtmlSaveError('')
    try {
      if (selection.artifactId !== undefined) {
        const response = await fetch(`${apiBase}/artifacts/${encodeURIComponent(selection.artifactId)}/raw`, {
          method: 'PUT',
          credentials: 'include',
          headers: { ...CLIENT_HEADERS, 'content-type': 'text/html;charset=utf-8' },
          body: htmlDraft,
        })
        if (!response.ok) throw new Error(`保存失败（HTTP ${response.status}）`)
      } else {
        const saved = normalizeDocumentText(await requestJson(apiBase, `docs/${encodeURIComponent(selection.id)}/text`, undefined, {
          method: 'PUT',
          body: { body: htmlDraft, expectedVersion: htmlVersion },
        }))
        if (saved !== undefined) setHtmlVersion(saved.version)
      }
      setHtmlSource(htmlDraft)
      setHtmlSaveState('saved')
    } catch (failure) {
      setHtmlSaveState('error')
      setHtmlSaveError(errorMessage(failure))
    }
  }
  const saveHtmlBusy = (): boolean => htmlSaveState === 'saving'
  useEffect(() => {
    setHtmlSource(undefined)
    setHtmlDraft(undefined)
    setHtmlSaveState('')
    setHtmlError('')
    setHtmlSourceMode(false)
    if (!htmlDocument || !enabled || apiBase === undefined) return undefined
    const controller = new AbortController()
    void (async () => {
      try {
        if (selection.artifactId !== undefined) {
          setHtmlSource((await fetchArtifactText(apiBase, selection.artifactId, controller.signal)).body)
          setHtmlVersion(0)
        } else {
          const loaded = normalizeDocumentText(await requestJson(apiBase, `docs/${encodeURIComponent(selection.id)}/text`, controller.signal))
          if (controller.signal.aborted) return
          setHtmlSource(loaded?.body ?? '')
          setHtmlVersion(loaded?.version ?? 0)
        }
        if (controller.signal.aborted) return
      } catch (failure) {
        if (controller.signal.aborted) return
        setHtmlError(errorMessage(failure))
      }
    })()
    return () => { controller.abort() }
  }, [apiBase, enabled, htmlDocument, selection.artifactId, selection.id])

  useEffect(() => {
    if (!htmlDocument) return undefined
    const receive = (event: MessageEvent): void => {
      const frame = htmlFrame.current
      if (frame === null || event.source !== frame.contentWindow) return
      const data = event.data as { type?: unknown; token?: unknown; html?: unknown } | null
      if (data === null || data === undefined) return
      if (data.type !== 'dsh-knowledge-html-edit' || data.token !== htmlToken || typeof data.html !== 'string') return
      setHtmlDraft(data.html)
      setHtmlSaveState('')
      globalThis.clearTimeout(htmlSaveTimer.current)
      htmlSaveTimer.current = globalThis.setTimeout(() => { void saveHtml() }, 1200)
    }
    globalThis.addEventListener('message', receive)
    return () => globalThis.removeEventListener('message', receive)
  }, [htmlDocument, htmlToken, htmlSource, htmlVersion])

  const autoOpenedOffice = useRef<string>()
  useEffect(() => {
    if (!office || !enabled || apiBase === undefined || sessionId === undefined) return
    if (univerUrl !== undefined || openingOffice) return
    if (autoOpenedOffice.current === selection.id) return
    autoOpenedOffice.current = selection.id
    void openOffice()
  }, [apiBase, enabled, office, openingOffice, selection.id, sessionId, univerUrl])

  // 切换文件或关闭面板时释放编辑副本，不让内存 Map 长期堆积。
  useEffect(() => {
    if (officeHandle === undefined || apiBase === undefined) return undefined
    const artifactId = encodeURIComponent(selection.artifactId ?? selection.id.replace(/^artifact:/u, ''))
    const path = selection.artifactUrl === undefined
      ? `docs/${encodeURIComponent(selection.id)}/univer`
      : `artifacts/${artifactId}/univer`
    return () => {
      void requestJson(apiBase, path, undefined, { method: 'DELETE', body: { handleId: officeHandle } }).catch(() => {})
    }
  }, [apiBase, officeHandle, selection.artifactId, selection.artifactUrl, selection.id])

  useEffect(() => {
    if (!office || univerUrl !== undefined || apiBase === undefined) return undefined
    const controller = new AbortController()
    let objectUrl: string | undefined
    setOfficePdfUrl(undefined)
    const id = selection.id.replace(/^artifact:/u, '')
    const path = selection.artifactUrl === undefined
      ? `docs/${encodeURIComponent(selection.id)}/office-preview`
      : `artifacts/${encodeURIComponent(id)}/office-preview`
    void fetch(`${apiBase}/${path}`, {
      credentials: 'include', cache: 'no-store', headers: { ...CLIENT_HEADERS, accept: 'application/pdf' }, signal: controller.signal,
    }).then(async response => {
      if (!response.ok) throw new Error(`PDF 预览失败（HTTP ${response.status}）`)
      objectUrl = URL.createObjectURL(await response.blob())
      setOfficePdfUrl(objectUrl)
    }).catch(() => { if (!controller.signal.aborted) setOfficePdfUrl(undefined) })
    return () => {
      controller.abort()
      if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl)
    }
  }, [apiBase, office, selection.id, univerUrl])

  useEffect(() => {
    if (!enabled || apiBase === undefined || !editable) {
      setState(editable ? 'loading' : 'ready')
      return undefined
    }
    const controller = new AbortController()
    setState('loading')
    setLoadError('')
    setSaveState('')
    setSaveError('')
    void (async () => {
      try {
        const value = selection.artifactId !== undefined
          ? await fetchArtifactText(apiBase, selection.artifactId, controller.signal)
          : await requestJson(apiBase, `docs/${encodeURIComponent(selection.id)}/text`, controller.signal)
        if (controller.signal.aborted) return
        const text = normalizeDocumentText(value)
        if (text === undefined) throw new Error('文档内容无法识别')
        setMeta(text)
        const rs = (value as { remoteSource?: RemoteSourceView } | undefined)?.remoteSource
        setRemoteSource(rs && typeof rs.remoteUrl === 'string' ? rs : undefined)
        const loadedSourceSid = (value as { sourceSessionId?: unknown } | undefined)?.sourceSessionId
        if (typeof loadedSourceSid === 'string' && loadedSourceSid.trim().length > 0) {
          onSourceSession?.(loadedSourceSid.trim())
        }
        setRemoteNotice('')
        setVersion(text.version)
        setDraft(text.body)
        setSavedBody(text.body)
        setState('ready')
        if (loadedDocument.current !== undefined && loadedDocument.current !== selection.id) {
          loadedDocument.current = selection.id
          void loadIntoEditor.current?.(text.body)
        }
      } catch (failure) {
        if (controller.signal.aborted) return
        setLoadError(errorMessage(failure))
        setState('error')
      }
    })()
    return () => { controller.abort() }
  }, [apiBase, editable, enabled, reloadToken, selection.id])

  const dirty = state === 'ready' && draft !== savedBody
  const readOnly = meta?.editable === false
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const remove = async (): Promise<void> => {
    if (apiBase === undefined || deleting) return
    if (!confirmDelete) { setConfirmDelete(true); return }
    setDeleting(true)
    setDeleteError('')
    try {
      const path = selection.artifactId !== undefined
        ? `artifacts/${encodeURIComponent(selection.artifactId)}`
        : `entries/${encodeURIComponent(selection.id)}`
      await requestJson(apiBase, path, undefined, { method: 'DELETE' })
      setConfirmDelete(false)
      onDeleted?.()
    } catch (failure) {
      setDeleteError(errorMessage(failure))
    } finally {
      setDeleting(false)
    }
  }

  const save = useCallback(async (): Promise<void> => {
    if (apiBase === undefined || !dirty || saveState === 'saving' || readOnly) return
    setSaveState('saving')
    setSaveError('')
    try {
      let saved: DocumentText
      if (selection.artifactId !== undefined) {
        const response = await fetch(`${apiBase}/artifacts/${encodeURIComponent(selection.artifactId)}/raw`, {
          method: 'PUT',
          credentials: 'include',
          headers: { ...CLIENT_HEADERS, 'content-type': 'text/markdown;charset=utf-8' },
          body: draft,
        })
        if (!response.ok) throw new RepoRequestError(`保存失败（HTTP ${response.status}）`, response.status)
        saved = { id: selection.id, title: selection.title, version: (version ?? 0) + 1, body: draft }
      } else {
        const value = await requestJson(apiBase, `docs/${encodeURIComponent(selection.id)}/text`, undefined, {
          method: 'PUT',
          body: { body: draft, expectedVersion: version },
        })
        const normalized = normalizeDocumentText(value)
        if (normalized === undefined) throw new Error('保存结果无法识别')
        saved = normalized
      }
      setVersion(saved.version)
      setSavedBody(draft)
      setSaveState('saved')
    } catch (failure) {
      setSaveState('error')
      setSaveError(failure instanceof RepoRequestError && failure.status === 409
        ? '文档已被修改，请刷新后重试（不会覆盖别人的改动）'
        : errorMessage(failure))
    }
  }, [apiBase, dirty, draft, readOnly, saveState, selection.id, version])

  const title = meta?.title.trim() || selection.title || fileNameOf(selection.sourcePath, selection.id)
  const breadcrumb = (
    <nav className="dsh-knowledge-repo-breadcrumb" aria-label="当前位置">
      {onBackToFiles !== undefined && (
        <button type="button" className="dsh-kn-home-back-btn" title="返回资料库文件列表" onClick={onBackToFiles}>← 返回列表</button>
      )}
      <button type="button" title="展开/收起左侧文件树" aria-label="展开或收起左侧文件树" onClick={onToggleSidebar}>☰</button>
      <button type="button" onClick={onBackToFiles} style={{ border: 0, background: 'transparent', padding: '2px 4px', cursor: 'pointer', color: 'inherit', fontSize: 12.5 }}>资料库</button>
      {baseName !== undefined && <><i>/</i><button type="button" onClick={onBackToFiles} style={{ border: 0, background: 'transparent', padding: '2px 4px', cursor: 'pointer', color: 'inherit', fontSize: 12.5 }}>{baseName}</button></>}
      <i>/</i>
      <strong>{title}</strong>
      <button
        type="button"
        className={`dsh-knowledge-repo-delete${confirmDelete ? ' is-armed' : ''}`}
        disabled={deleting || apiBase === undefined}
        title="删除这个文件（需两次确认）"
        onClick={() => { if (onRequestDelete) onRequestDelete(); else void remove() }}
        onBlur={() => setConfirmDelete(false)}
        style={{ marginLeft: 'auto' }}
      >{deleting ? '删除中…' : '删除'}</button>
      {sourceSessionId && onOpenSession !== undefined && (
        <button
          type="button"
          title="在主窗口打开该文件所在的原始会话"
          onClick={() => onOpenSession(sourceSessionId)}
          style={{ fontSize: 12, padding: '2px 8px' }}
        >跳转主会话</button>
      )}
      {onToggleSession !== undefined && (
        <button
          type="button"
          className="dsh-kn-ai-chat-pill"
          title={sourceSessionId ? '展开/收起该文件所在的原始会话' : '展开/收起 AI 对话'}
          onClick={onToggleSession}
        >{sessionOpen ? '收起对话' : sourceSessionId ? '🤖 AI 对话' : '🤖 AI 对话'}</button>
      )}
    </nav>
  )
  const deleteNotice = deleteError.length > 0 && <p className="dsh-knowledge-repo-error" role="alert">{deleteError}</p>
  const fileUrl = apiBase === undefined
    ? undefined
    : selection.artifactUrl === undefined
      ? `${apiBase}/docs/${encodeURIComponent(selection.id)}/file`
      : `${apiBase}/${selection.artifactUrl}`

  const [previewUrl, setPreviewUrl] = useState<string>()
  const [previewMarkdown, setPreviewMarkdown] = useState<string>()
  const [previewError, setPreviewError] = useState('')
  const previewMetaRef = useRef({ relPath: selection.relPath, title: selection.title })
  previewMetaRef.current = { relPath: selection.relPath, title: selection.title }
  useEffect(() => {
    if (editable || office || fileUrl === undefined) return undefined
    const controller = new AbortController()
    let objectUrl: string | undefined
    let cachedInMap = false
    setPreviewUrl(undefined)
    setPreviewMarkdown(undefined)
    setPreviewError('')
    const previewCacheKey = `${fileUrl}|${selection.updatedAt ?? ''}`
    const cachedPreview = previewBlobCache.get(previewCacheKey)
    if (cachedPreview !== undefined) {
      setPreviewUrl(cachedPreview)
      return undefined
    }
    const candidateUrls = [fileUrl]
    if (apiBase !== undefined && selection.artifactUrl !== undefined && !selection.id.startsWith('artifact:')) {
      const documentUrl = `${apiBase}/docs/${encodeURIComponent(selection.id)}/file`
      if (!candidateUrls.includes(documentUrl)) candidateUrls.push(documentUrl)
    }
    void (async () => {
      let response: Response | undefined
      for (const url of candidateUrls) {
        const current = await fetch(url, {
          credentials: 'include',
          cache: 'no-store',
          headers: { ...CLIENT_HEADERS, accept: '*/*' },
          signal: controller.signal,
        })
        response = current
        if (current.ok) break
        // 没找到 artifact 时再回退到文档原文件/归档副本；其它错误照常提示。
        if (current.status !== 404) break
      }
      if (response === undefined || !response.ok) throw new Error(`预览读取失败（HTTP ${response?.status ?? 404}）`)
      const buf = await response.arrayBuffer()
      if (buf.byteLength === 0) throw new Error('文件内容为空，无法预览')
      const contentType = response.headers.get('content-type') ?? ''
      const head = new Uint8Array(buf.slice(0, 5))
      const hasPdfMagic = head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46 // %PDF
      const isPdf = hasPdfMagic || /\.pdf$/i.test(previewMetaRef.current.relPath || previewMetaRef.current.title) || contentType.includes('pdf')
      if (isPdf && !hasPdfMagic) {
        throw new Error('返回的不是有效 PDF 文件内容，请刷新或切换「OCR / 解析文本」查看')
      }
      if (!isPdf && /markdown/i.test(contentType)) {
        setPreviewMarkdown(new TextDecoder().decode(buf))
        return
      }
        const blob = new Blob([buf], { type: isPdf ? 'application/pdf' : (contentType || 'application/octet-stream') })
        objectUrl = URL.createObjectURL(blob)
        rememberPreviewBlob(previewCacheKey, objectUrl)
        cachedInMap = true
        setPreviewUrl(objectUrl)
    })().catch(failure => {
      if (!controller.signal.aborted) {
        setPreviewUrl(undefined)
        setPreviewError(errorMessage(failure))
      }
    })
    return () => {
      controller.abort()
      // 延迟释放 blob URL，避免 Chrome 内置 PDF 查看器异步读取中被提前 revoke 报「未能加载 PDF 文档」
      if (objectUrl !== undefined && !cachedInMap) {
        const toRevoke = objectUrl
        globalThis.setTimeout(() => URL.revokeObjectURL(toRevoke), 3000)
      }
    }
  }, [apiBase, editable, fileUrl, office, selection.artifactUrl, selection.id, selection.updatedAt])

  // Autosave the bound document shortly after typing stops. A version conflict
  // or a failed request keeps the draft and surfaces through the save state.
  const autosaveTimer = useRef<ReturnType<typeof globalThis.setTimeout> | undefined>(undefined)
  useEffect(() => {
    if (state !== 'ready' || readOnly || draft === savedBody) return undefined
    globalThis.clearTimeout(autosaveTimer.current)
    autosaveTimer.current = globalThis.setTimeout(() => { void saveRef.current() }, 1400)
    return () => { globalThis.clearTimeout(autosaveTimer.current) }
  }, [draft, readOnly, savedBody, state, selection.id])
  const [editorEngine, setEditorEngine] = useState<'blocknote-cdn' | 'blocknote' | 'tiptap'>('blocknote-cdn')
  const [preferBundled, setPreferBundled] = useState(true)
  const loadIntoEditor = useRef<((markdown: string) => Promise<void>) | undefined>()
  const loadedDocument = useRef<string>()
  const saveRef = useRef(save)
  saveRef.current = save
  const draftRef = useRef(draft)
  draftRef.current = draft
  useEffect(() => {
    const host = editorHost.current
    if (state !== 'ready' || sourceMode || readOnly || host === null) return undefined
    let disposed = false
    let handle: { destroy(): void } | undefined
    void mountRichText({
      host,
      markdown: draftRef.current,
      label: '正文',
      dark: document.body.hasAttribute('data-ds-dark-theme'),
      prefer: preferBundled ? 'bundled' : 'cdn',
      onChange(markdown) {
        setDraft(markdown)
        setSaveState('')
      },
      onReady(engine) {
        if (disposed) return
        setEditorEngine(engine)
        setEditorError('')
      },
      onNotice(message) {
        if (!disposed) setEditorError(message)
      },
    }).then(current => {
      if (disposed) { current.destroy(); return }
      handle = current
      loadIntoEditor.current = markdown => current.setMarkdown(markdown)
      loadedDocument.current = selection.id
    }).catch(error => {
      if (disposed) return
      try {
        handle = createMarkdownEditor({
          host,
          markdown: draftRef.current,
          label: '正文',
          onChange(markdown) {
            setDraft(markdown)
            setSaveState('')
          },
          onSave() { void saveRef.current() },
        })
        setEditorEngine('tiptap')
        setEditorError(`BlockNote 未能加载，已切到内置编辑器：${errorMessage(error)}`)
      } catch (inner) {
        setEditorError(errorMessage(inner))
        setSourceMode(true)
      }
    })
    return () => {
      disposed = true
      handle?.destroy()
      loadIntoEditor.current = undefined
      loadedDocument.current = undefined
    }
  }, [state, sourceMode, readOnly, reloadToken, preferBundled])
  const [previewTab, setPreviewTab] = useState<'file' | 'ocr'>('file')
  const [ocrBody, setOcrBody] = useState<string>('')
  const [ocrLoading, setOcrLoading] = useState(false)
  useEffect(() => {
    setPreviewTab('file')
    setOcrBody('')
  }, [selection.id])
  const openOcrTextTab = async (): Promise<void> => {
    setPreviewTab('ocr')
    if (apiBase === undefined) return
    setOcrLoading(true)
    try {
      const data = await requestJson(apiBase, `entries/${encodeURIComponent(selection.id)}`, undefined) as { entry?: { body?: string }; body?: string }
      const text = typeof data?.entry?.body === 'string' ? data.entry.body : typeof data?.body === 'string' ? data.body : ''
      setOcrBody(text)
    } catch {
      setOcrBody('')
    } finally {
      setOcrLoading(false)
    }
  }

  if (!editable) {
    return (
      <div className="dsh-knowledge-repo-preview" data-repo-preview={office ? 'univer' : 'file'}>
        {breadcrumb}
        {deleteNotice}
        <header className="dsh-knowledge-repo-document-head">
          <div>
            <h3>{title}</h3>
            
          </div>
          {!office && (
            <div style={{ display: 'inline-flex', gap: 4 }}>
              <button
                type="button"
                onClick={() => setPreviewTab('file')}
                style={{ padding: '4px 10px', borderRadius: 6, fontSize: 12, cursor: 'pointer', border: '1px solid var(--knowledge-border, #cbd5e1)', background: previewTab === 'file' ? '#4f46e5' : 'transparent', color: previewTab === 'file' ? '#fff' : 'inherit' }}
              >原件预览</button>
              <button
                type="button"
                onClick={() => { void openOcrTextTab() }}
                style={{ padding: '4px 10px', borderRadius: 6, fontSize: 12, cursor: 'pointer', border: '1px solid var(--knowledge-border, #cbd5e1)', background: previewTab === 'ocr' ? '#4f46e5' : 'transparent', color: previewTab === 'ocr' ? '#fff' : 'inherit' }}
              >OCR / 解析文本</button>
            </div>
          )}
          {office && univerUrl === undefined && univerError.length > 0 && <button type="button" className="dsh-knowledge-repo-save"
            disabled={!enabled || openingOffice || sessionId === undefined} onClick={() => { void openOffice() }}>
            {openingOffice ? '正在打开…' : '重试 Univer 编辑'}
          </button>}
          {office && univerUrl !== undefined && <a className="dsh-knowledge-repo-save" href={univerUrl} target="_blank" rel="noreferrer">新窗口编辑</a>}
          {office && univerUrl !== undefined && <button type="button" className="dsh-knowledge-repo-save"
            disabled={savingOffice || officeHandle === undefined} onClick={() => { void saveOffice() }}>
            {savingOffice ? '正在保存…' : '保存回资料库'}
          </button>}
          {!office && previewUrl !== undefined && <a href={previewUrl} target="_blank" rel="noreferrer">新窗口打开</a>}
        </header>
        {univerError && <p className="dsh-knowledge-repo-error" role="alert">{univerError}</p>}
        {officeNotice && <p className="dsh-knowledge-repo-hint" role="status">{officeNotice}</p>}
        {!office && previewTab === 'ocr' ? (
          <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12, opacity: 0.78 }}>
              <span>存储位置：当前知识库条目正文（<code>id: {selection.id}</code>），共 {ocrBody.length} 字</span>
              <div style={{ display: 'flex', gap: 6 }}>
                <button type="button" onClick={() => { void openOcrTextTab() }} style={{ padding: '3px 8px', borderRadius: 5, border: '1px solid var(--knowledge-border, #cbd5e1)', background: 'transparent', fontSize: 11.5, cursor: 'pointer' }}>刷新</button>
                {ocrBody.length > 0 && (
                  <button type="button" onClick={() => { void navigator.clipboard?.writeText(ocrBody).catch(() => {}) }} style={{ padding: '3px 8px', borderRadius: 5, border: '1px solid var(--knowledge-border, #cbd5e1)', background: 'transparent', fontSize: 11.5, cursor: 'pointer' }}>复制全文</button>
                )}
              </div>
            </div>
            {ocrLoading ? (
              <p className="dsh-knowledge-repo-hint">正在读取识别文本…</p>
            ) : ocrBody.trim().length === 0 ? (
              <p className="dsh-knowledge-repo-hint">当前条目还没有提取或 OCR 识别出的文本。请右键左侧该文件点击「识别文字（OCR）」。</p>
            ) : (
              <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', lineHeight: 1.75, fontSize: 13.5, margin: 0, padding: 14, borderRadius: 8, border: '1px solid var(--knowledge-border, #e2e8f0)', background: 'var(--knowledge-surface-2, rgba(248,250,252,0.7))' }}>{ocrBody}</pre>
            )}
          </div>
        ) : office
          ? univerUrl === undefined
            ? <>
              {officePdfUrl !== undefined && <iframe className="dsh-knowledge-repo-file-frame" src={officePdfUrl} title={`${title} · PDF`} />}
              <p className="dsh-knowledge-repo-hint" role="status">
                {officeHandle === undefined
                  ? sessionId === undefined
                    ? '打开一个 DSH 会话后即可编辑 Office 文件。'
                    : openingOffice ? '正在用 Univer 打开可编辑副本…' : '选择这个文件后会自动打开 Univer 编辑副本，改完点「保存回资料库」替换为新版本。'
                  : 'Office 编辑副本已就绪，点「新窗口编辑」继续。'}
              </p>
            </>
            : <iframe className="dsh-knowledge-repo-file-frame" src={univerUrl} title={`${title} · Univer`} />
          : previewMarkdown !== undefined
            ? <div className="dsh-knowledge-repo-markdown dsh-knowledge-repo-readonly" style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '14px 20px' }} dangerouslySetInnerHTML={{ __html: renderMarkdownSafe(previewMarkdown) }} />
            : previewError.length > 0
            ? <p className="dsh-knowledge-repo-error" role="alert">{previewError}（可点击上方「OCR / 解析文本」查看已提取内容）</p>
            : previewUrl === undefined
              ? <p className="dsh-knowledge-repo-hint" role="status">正在准备文件预览…</p>
              : <iframe key={previewUrl} className="dsh-knowledge-repo-file-frame" src={previewUrl} title={`${title} 文件预览`} />}
      </div>
    )
  }

  return (
    <div className="dsh-knowledge-repo-editor" data-repo-editor="text">
      {breadcrumb}
        {deleteNotice}
      <header className="dsh-knowledge-repo-document-head">
        <div>
          <h3>{title}</h3>
          
        </div>
        <span className="dsh-knowledge-repo-save-state" data-save-state={saveState} role="status" aria-live="polite">
          {saveState === 'saving' ? '保存中…' : saveState === 'saved' && !dirty ? '已保存' : dirty ? '未保存' : state === 'ready' ? '已保存' : ''}
        </span>
        {pendingChanges.length > 0 && (
          <button type="button" className="dsh-knowledge-repo-review" aria-expanded={reviewOpen} onClick={() => setReviewOpen(value => !value)}>
            待确认修改 {pendingChanges.length}
          </button>
        )}
        <button
          type="button"
          className="dsh-knowledge-repo-review"
          aria-expanded={treeOpen}
          title="查看人与 Agent 的文件修改树（不含后台自动任务）"
          onClick={toggleRevisionTree}
        >修改树</button>
        <button
          type="button"
          className="dsh-knowledge-repo-save"
          disabled={!dirty || saveState === 'saving' || readOnly}
          title={readOnly ? '这篇文档当前只读' : '保存（Ctrl+S）'}
          onClick={() => { void save() }}
        >保存</button>
      </header>
      {remoteSource !== undefined && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '5px 12px', margin: '0 0 6px', borderRadius: 7, background: 'var(--knowledge-surface-2, rgba(148,163,184,0.08))', border: '1px solid var(--knowledge-border, #e2e8f0)', fontSize: 12 }}>
          <span style={{ color: 'var(--knowledge-text-secondary, #475569)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            来自 <strong>{remoteSource.providerLabel}</strong>
            {remoteSource.remoteUpdatedAt ? ` · 更新于 ${remoteSource.remoteUpdatedAt.slice(0, 16).replace('T', ' ')}` : ''}
            {remoteNotice ? ` · ${remoteNotice}` : ''}
          </span>
          <a
            href={remoteSource.remoteUrl}
            target="_blank"
            rel="noreferrer"
            style={{ fontSize: 11.5, color: 'var(--knowledge-accent, #2563eb)', textDecoration: 'none', flex: 'none' }}
          >打开原文档</a>
          <button
            type="button"
            disabled={remoteSyncing}
            onClick={() => { void syncRemoteDoc() }}
            style={{ fontSize: 11.5, padding: '2px 8px', borderRadius: 5, border: '1px solid var(--knowledge-border, #cbd5e1)', background: 'transparent', cursor: remoteSyncing ? 'default' : 'pointer', flex: 'none' }}
          >{remoteSyncing ? '拉取中…' : '立即拉取更新'}</button>
        </div>
      )}
      {treeOpen && (
        <section className="dsh-knowledge-repo-review-panel" aria-label="文件修改树">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <strong style={{ fontSize: 13 }}>文件修改树（仅记录人与 Agent 的修改）</strong>
            <div style={{ display: 'flex', gap: 6 }}>
              <button type="button" onClick={() => { void loadRevisionTree() }} style={{ fontSize: 12, padding: '2px 8px' }}>刷新</button>
              <button type="button" onClick={() => setTreeOpen(false)} style={{ fontSize: 12, padding: '2px 8px' }}>关闭</button>
            </div>
          </div>
          {treeLoading ? (
            <p className="dsh-knowledge-repo-hint">正在加载修改树…</p>
          ) : treeNodes.length === 0 ? (
            <p className="dsh-knowledge-repo-hint">暂无人工或 Agent 修改记录（后台自动 OCR / Wiki / 整理不计入修改树）。编辑保存后自动生成。</p>
          ) : (() => {
            const byParent = new Map<string, RevisionTreeItem[]>()
            const nodeIds = new Set(treeNodes.map(n => n.id))
            for (const n of treeNodes) {
              const key = n.parentId && nodeIds.has(n.parentId) ? n.parentId : '__root__'
              const bucket = byParent.get(key)
              if (bucket) bucket.push(n)
              else byParent.set(key, [n])
            }
            const renderBranch = (parentKey: string, depth: number): React.ReactNode => {
              const list = byParent.get(parentKey) ?? []
              return list.map(node => {
                const selected = treeSelectedId === node.id
                const diff = selected ? diffLines(node.bodySnapshot, draft) : []
                const added = diff.filter(r => r.type === 'add').length
                const removed = diff.filter(r => r.type === 'remove').length
                return (
                  <div key={node.id} style={{ marginLeft: depth * 16, borderLeft: depth > 0 ? '1px solid rgba(148,163,184,0.35)' : undefined, paddingLeft: depth > 0 ? 10 : 0, marginBottom: 6 }}>
                    <div
                      style={{
                        display: 'flex', alignItems: 'center', gap: 8, padding: '5px 8px', borderRadius: 6, cursor: 'pointer',
                        background: selected ? 'rgba(37,99,235,0.08)' : 'rgba(148,163,184,0.08)', fontSize: 12,
                      }}
                      onClick={() => setTreeSelectedId(selected ? undefined : node.id)}
                    >
                      <span style={{ padding: '1px 6px', borderRadius: 99, fontSize: 11, fontWeight: 600, background: node.actor === 'human' ? '#dbeafe' : '#ede9fe', color: node.actor === 'human' ? '#1d4ed8' : '#6d28d9' }}>
                        {node.actor === 'human' ? '人工' : 'Agent'}
                      </span>
                      <strong>{`v${node.version}`}</strong>
                      <span>{node.summary}</span>
                      <small style={{ marginLeft: 'auto', opacity: 0.7 }}>{node.createdAt.slice(0, 16).replace('T', ' ')}</small>
                    </div>
                    {selected && (
                      <div style={{ marginTop: 6, padding: 8, borderRadius: 6, border: '1px solid var(--knowledge-border, #e2e8f0)', fontSize: 12 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                          <span>{`与当前版本相比：+${added} / -${removed} 行`}</span>
                          <button
                            type="button"
                            disabled={treeRestoring || readOnly}
                            onClick={() => { void restoreRevisionNode(node.id) }}
                            style={{ padding: '3px 10px', borderRadius: 5, border: 0, background: '#2563eb', color: '#fff', fontSize: 11.5, cursor: 'pointer' }}
                          >{treeRestoring ? '恢复中…' : `恢复到 v${node.version}`}</button>
                        </div>
                        <pre style={{ maxHeight: 160, overflowY: 'auto', whiteSpace: 'pre-wrap', margin: 0, fontSize: 11.5, opacity: 0.85 }}>{node.bodySnapshot.slice(0, 1200)}</pre>
                      </div>
                    )}
                    {renderBranch(node.id, depth + 1)}
                  </div>
                )
              })
            }
            return <div>{renderBranch('__root__', 0)}</div>
          })()}
        </section>
      )}
      {reviewOpen && pendingChanges.length > 0 && (
        <section className="dsh-knowledge-repo-review-panel" aria-label="待确认的文档修改">
          {pendingChanges.map(change => {
            const diff = diffLines(draft, change.body)
            const added = diff.filter(row => row.type === 'add').map(row => row.text)
            const removed = diff.filter(row => row.type === 'remove').map(row => row.text)
            return (
            <article key={change.id} className="dsh-knowledge-repo-review-item">
              <header>
                <strong>{change.title}</strong>
                {change.reason !== undefined && <span className="dsh-knowledge-repo-review-reason">{change.reason}</span>}
              </header>
              <p className="dsh-knowledge-repo-review-summary">
                本次修改：<b>{added.length}</b> 处新增，<b>{removed.length}</b> 处删除。
              </p>
              {added.length > 0 && (
                <div className="dsh-knowledge-repo-review-group is-add">
                  <span className="dsh-knowledge-repo-review-group-title">新增内容</span>
                  {added.map((line, index) => <p key={index}>{line}</p>)}
                </div>
              )}
              {removed.length > 0 && (
                <div className="dsh-knowledge-repo-review-group is-remove">
                  <span className="dsh-knowledge-repo-review-group-title">删除内容</span>
                  {removed.map((line, index) => <p key={index}>{line}</p>)}
                </div>
              )}
              <div className="dsh-knowledge-repo-review-actions">
                <button type="button" disabled={reviewBusy} onClick={() => { void reviewCandidate(change.id, 'approve') }}>通过并保存</button>
                <button type="button" disabled={reviewBusy} onClick={() => { void reviewCandidate(change.id, 'reject') }}>驳回</button>
              </div>
            </article>
            )
          })}
          {reviewError.length > 0 && <p className="dsh-knowledge-repo-error" role="alert">{reviewError}</p>}
        </section>
      )}
      {state === 'loading' && <p className="dsh-knowledge-repo-hint" role="status">正在读取文档…</p>}
      {state === 'error' && (
        <div className="dsh-knowledge-repo-error-block" role="alert">
          <p>{loadError}</p>
          <button type="button" onClick={() => setReloadToken(value => value + 1)}>重试</button>
        </div>
      )}
      {state === 'ready' && (
        <div className="dsh-knowledge-repo-rich" style={{ ['--kn-editor-scale' as string]: String(editorFont / 100) }} onKeyDown={event => {
          if (event.key === 's' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault()
            void save()
          }
        }}>
          <div className="dsh-knowledge-repo-format-bar">
            <button type="button" disabled={readOnly} onClick={() => setSourceMode(value => !value)}>
              {sourceMode ? '可视化编辑' : 'Markdown 源码'}
            </button>
            {!sourceMode && !readOnly && <span data-editor-engine={editorEngine}>{editorEngine === 'blocknote-cdn' ? 'BlockNote (CDN)' : editorEngine === 'blocknote' ? 'BlockNote' : '内置编辑器'} · 可编辑</span>}
            {!sourceMode && !readOnly && editorEngine !== 'tiptap' && <button type="button" className="dsh-knowledge-repo-engine" onClick={() => setPreferBundled(value => !value)}>{preferBundled ? '改用 CDN 版' : '改用内置版'}</button>}
            <label className="dsh-knowledge-repo-font-size" title="正文字号（跟随窗口宽度自动调整，这里再按比例微调）">
              <span aria-hidden="true">A</span>
              <select
                aria-label="正文字号"
                value={editorFont}
                onChange={event => {
                  const next = Number(event.target.value)
                  setEditorFont(next)
                  storeEditorFont(next)
                }}
              >
                {EDITOR_FONT_STEPS.map(step => (
                  <option key={step} value={step}>{step === 100 ? '标准' : `${step}%`}</option>
                ))}
              </select>
            </label>
          </div>
          {editorError && <p className="dsh-knowledge-repo-error" role="alert">{editorError}</p>}
          {htmlDocument ? (
          htmlSourceMode
            ? <textarea className="dsh-knowledge-repo-textarea" aria-label={`${title} HTML`} value={htmlSource ?? ''} readOnly spellCheck={false} />
            : <>
              <div className="dsh-knowledge-repo-html-bar">
                <span>HTML 画布 · 点击文字即可修改</span>
                <button type="button" onClick={() => setHtmlSourceMode(value => !value)}>查看源码</button>
                {htmlDirty && <button type="button" onClick={() => { void saveHtml() }} disabled={htmlSaveState === 'saving'}>{htmlSaveState === 'saving' ? '保存中…' : '立即保存'}</button>}
                {htmlSaveState === 'saved' && <em className="dsh-knowledge-repo-html-saved">已保存</em>}
                {htmlSaveState === 'error' && <em className="dsh-knowledge-repo-html-error" role="alert">{htmlSaveError}</em>}
              </div>
              {htmlError.length > 0
                ? <p className="dsh-knowledge-repo-error" role="alert">{htmlError}</p>
                : htmlSource === undefined
                  ? <p className="dsh-knowledge-repo-hint" role="status">正在读取页面…</p>
                  : <iframe
                    ref={htmlFrame}
                    className="dsh-knowledge-repo-html-frame"
                    title={title}
                    sandbox="allow-scripts allow-popups allow-forms"
                    srcDoc={htmlEditableDocument(htmlSource, htmlToken)}
                  />}
            </>
        ) : editorUnavailable && !sourceMode ? (
                      <>
                        <p className="dsh-knowledge-repo-editor-notice" role="status">
                          编辑器不可用，已使用只读渲染。
                          <button type="button" onClick={() => { setSourceMode(true); setEditorUnavailable(false) }}>可切换到源码模式</button>
                        </p>
                        <div className="dsh-knowledge-repo-markdown dsh-knowledge-repo-readonly" dangerouslySetInnerHTML={{ __html: renderMarkdownSafe(draft) }} />
                      </>
                    ) : readOnly ? (
                      <div className="dsh-knowledge-repo-markdown dsh-knowledge-repo-readonly" dangerouslySetInnerHTML={{ __html: renderMarkdownSafe(draft) }} />
                    ) : sourceMode ? (
                      <textarea className="dsh-knowledge-repo-textarea" aria-label={`${title} body`}
                        value={draft} spellCheck={false}
                        onChange={event => { setDraft(event.target.value); setSaveState('') }} />
                    ) : <div ref={editorHost} className="dsh-knowledge-repo-block-editor" />}
        </div>
      )}
      {saveError.length > 0 && (
        <div className="dsh-knowledge-repo-save-error" role="alert">
          <p>{saveError}</p>
          <button type="button" onClick={() => { setSaveError(''); setSaveState(''); setReloadToken(value => value + 1) }}>重新加载</button>
        </div>
      )}
    </div>
  )
}
