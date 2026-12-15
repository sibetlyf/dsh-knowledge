import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { createMarkdownEditor } from './web-note-editor.js'
import { marked } from 'marked'
import { mountRichText, prewarmRichText } from './rich-text.js'
import { isRepositoryFile as isAllowedRepoFile } from './repository-files.js'
import { Icon } from './ui-icons.js'
import { NativeWikiView } from './native-wiki-view.js'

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
  knowledgeBaseId?: string
  sourcePath?: string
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
    throw new RepoRequestError(message, response.status)
  }
  return response.json() as Promise<unknown>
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


/** Render stored Markdown for read-only surfaces, with active content stripped. */
function renderMarkdownSafe(markdown: string): string {
  let html: string
  try { html = marked.parse(markdown, { async: false, gfm: true, breaks: true }) as string } catch { return '' }
  return html.replace(/<\s*(script|style|iframe|object|embed)[\s\S]*?<\s*\/\s*\1\s*>/giu, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/giu, '')
    .replace(/javascript:/giu, '')
}

interface DiffLine { type: 'same' | 'add' | 'remove'; text: string }
function diffLines(before: string, after: string): DiffLine[] {
  const left = before.split('\n')
  const right = after.split('\n')
  const rows: DiffLine[] = []
  const n = Math.max(left.length, right.length)
  for (let i = 0; i < n; i += 1) {
    const l = left[i]
    const r = right[i]
    if (l === r) { rows.push({ type: 'same', text: l ?? '' }); continue }
    if (l !== undefined && l.trim().length > 0) rows.push({ type: 'remove', text: l })
    if (r !== undefined && r.trim().length > 0) rows.push({ type: 'add', text: r })
  }
  const changed = rows.filter(row => row.type !== 'same')
  if (changed.length === 0) return rows.slice(0, 40)
  return changed.slice(0, 80)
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
    ...(document.artifactUrl === undefined ? {} : { artifactUrl: document.artifactUrl }),
    ...(document.artifactId === undefined ? {} : { artifactId: document.artifactId }),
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
function FileRows({ items, selectedId, onOpen, onMenu }: {
  items: readonly RepoDocument[]
  selectedId: string | undefined
  onOpen: (document: RepoDocument) => void
  onMenu?: (document: RepoDocument, event: React.MouseEvent) => void
  onMenuBase?: (event: React.MouseEvent) => void
}) {
  return (
    <ul className="dsh-knowledge-repo-file-list">
      {items.map(document => (
        <li key={document.id}>
          <button
            type="button"
            className={`dsh-knowledge-repo-file${selectedId === document.id ? ' is-active' : ''}`}
            aria-current={selectedId === document.id ? 'page' : undefined}
            title={document.sourcePath ?? document.relPath}
            onClick={() => onOpen(document)}
            onContextMenu={event => { if (onMenu !== undefined) { event.preventDefault(); onMenu(document, event) } }}
          >
            <span className="dsh-knowledge-repo-file-icon" data-ext={(document.relPath || document.title).split('.').pop()?.toLowerCase()}>
              {(document.relPath || document.title).split('.').pop()?.slice(0, 3).toUpperCase() || 'FILE'}
            </span>
            <span className="dsh-knowledge-repo-file-text">
              <span className="dsh-knowledge-repo-file-name">{document.title}</span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  )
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
}

/**
 * One collapsible team folder. Documents load the first time it expands and stay
 * cached while it stays mounted, so collapsing never costs another request.
 */
function TeamBaseGroup({ apiBase, base, expanded, selectedId, query, reloadToken, artifacts, onToggle, onOpen, onLoaded, onMenu, onMenuBase }: TeamBaseGroupProps) {
  const [state, setState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const [rows, setRows] = useState<readonly RepoDocument[]>([])
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const fetched = useRef<string>()

  useEffect(() => {
    if (!expanded) return undefined
    if (fetched.current === `${reloadToken}:${attempt}`) return undefined
    const controller = new AbortController()
    fetched.current = `${reloadToken}:${attempt}`
    setState('loading')
    setError('')
    void requestJson(apiBase, `documents?index=1&knowledgeBaseId=${encodeURIComponent(base.id)}&limit=${DOCUMENT_PAGE_LIMIT}`, controller.signal)
      .then(value => {
        if (controller.signal.aborted) return
        const next = normalizeDocumentPage(value).items
          .filter(row => isAllowedRepoFile(row.sourcePath ?? row.relPath ?? row.title))
          .sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')))
        setRows(next)
        setState('ready')
        onLoaded(next)
      })
      .catch(failure => {
        if (controller.signal.aborted) return
        setError(errorMessage(failure))
        setState('error')
      })
    return () => { controller.abort() }
  }, [apiBase, artifacts, attempt, base.id, expanded, reloadToken])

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
            ? <FileRows items={visible} selectedId={selectedId} onOpen={onOpen} {...onMenu === undefined ? {} : { onMenu }} />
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
    items.push({
      id,
      title: asText(record.title).trim() || relPath || id,
      knowledgeBaseId: asText(record.knowledgeBaseId).trim(),
      relPath,
      group: asText(record.group),
      updatedAt: asText(record.updatedAt),
      ...(sourcePath.length === 0 ? {} : { sourcePath }),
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
    if (normalized.startsWith('/') && !normalized.startsWith('//')) return normalized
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
  return DEFAULT_MANAGEMENT_API_BASE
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
export function isTextSelection(selection: { sourcePath?: string | undefined; title?: string | undefined }): boolean {
  const extension = sourceExtension(selection.sourcePath)
  if (extension.length > 0) return TEXT_EXTENSIONS.has(extension)
  const titleExtension = sourceExtension(selection.title)
  return titleExtension.length === 0 || TEXT_EXTENSIONS.has(titleExtension)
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
  /** Right column: receives the file currently previewed, or undefined. */
  sessionPane?: (input: { file: { id: string; name: string; url: string; kind: 'text' | 'binary' } | undefined; apiBase: string | undefined }) => ReactNode
}

export function KnowledgeNativeRepo({
  pagePath,
  enabled,
  sessionId,
  targetDocumentId,
  onDocumentTitle,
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
  type RepoMenu = { kind: 'row'; row: RepoDocument; x: number; y: number } | { kind: 'base'; baseId: string; baseName: string; x: number; y: number } | { kind: 'document'; x: number; y: number }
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
  // File-management dialogs: move one document, or create a knowledge base.
  const [moveDraft, setMoveDraft] = useState<{ row: RepoDocument; baseId: string; group: string; wholeGroup: boolean }>()
  const [newBaseDraft, setNewBaseDraft] = useState<{ name: string }>()
  // 网页剪藏：右键文档区触发；可追加到当前文档，也可另存为新文件。
  const [clipDraft, setClipDraft] = useState<{ url: string; mode: 'append' | 'new'; baseId: string; group: string }>()
  const [clipBusy, setClipBusy] = useState(false)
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
    try {
      const accepted = await requestJson(apiBase, 'web-clip', undefined, {
        method: 'POST',
        body: {
          url,
          ...clipDraft.mode === 'append'
            ? { appendTo: selection?.id }
            : {
              ...clipDraft.baseId.length === 0 ? {} : { knowledgeBaseId: clipDraft.baseId },
              ...clipDraft.group.trim().length === 0 ? {} : { group: clipDraft.group.trim() },
            },
        },
      }) as { taskId?: string }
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
      const chars = result !== null && typeof result === 'object' ? asCount((result as Record<string, unknown>).chars) : 0
      showToast(`识别完成，已写入 ${chars} 字`)
      setReloadToken(value => value + 1)
    } catch (failure) {
      showToast(`识别失败：${errorMessage(failure)}`, 'error')
    }
  }
  const [indexState, setIndexState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const [indexError, setIndexError] = useState('')
  // 后台任务面板：抓取、上传、识别都在这里显示进度，不再阻塞界面。
  interface RepoTask { id: string; kind: string; title: string; progress: number; status: 'queued' | 'running' | 'done' | 'failed'; detail?: string; error?: string }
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
    const timer = globalThis.setInterval(() => { void loadCandidates(true) }, 6000)
    return () => globalThis.clearInterval(timer)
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
    const before = new Set(diff.before.split('\n').map(line => line.trim()))
    const after = new Set(diff.after.split('\n').map(line => line.trim()))
    const rows: Array<{ type: 'add' | 'remove'; text: string }> = []
    for (const line of diff.after.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0 || before.has(trimmed)) continue
      rows.push({ type: 'add', text: trimmed })
    }
    for (const line of diff.before.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0 || after.has(trimmed)) continue
      rows.push({ type: 'remove', text: trimmed })
    }
    return rows.slice(0, 60)
  }
  const visibleTasks = tasks.filter(task => !dismissedTasks.has(task.id))
  const activeTaskCount = visibleTasks.filter(task => task.status === 'queued' || task.status === 'running').length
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
      const response = await fetch('/knowledge-control/v1/dream', {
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
      const response = await fetch('/knowledge-control/v1/dream', {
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
      const response = await fetch('/knowledge-control/v1/dream', {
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
  const [rulesForm, setRulesForm] = useState<{ rules: string; autoIngest: boolean; wikiSchema: string; wikiProvider: string; wikiModel: string; wikiConcurrency: number; featureRoutes: Record<string, { provider: string; model: string }>; forgetting: { enabled: boolean; halfLifeDays: number; forgetThreshold: number } }>()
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
        autoIngest: record.autoIngest !== false,
        wikiSchema: asText(record.wikiSchema),
        wikiProvider: asText(record.wikiProvider),
        wikiModel: asText(record.wikiModel),
        wikiConcurrency: Number.isFinite(concurrencyNum) && concurrencyNum >= 1 ? Math.min(6, Math.round(concurrencyNum)) : 3,
        featureRoutes,
        forgetting: {
          enabled: rawForgetting.enabled !== false,
          halfLifeDays: Number.isFinite(halfLife) && halfLife >= 3 ? Math.min(365, Math.round(halfLife)) : 30,
          forgetThreshold: Number.isFinite(threshold) && threshold >= 0.05 ? Math.min(0.8, Math.round(threshold * 100) / 100) : 0.25,
        },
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
      const response = await fetch('/knowledge-control/v1/rule-proposals', { credentials: 'include', cache: 'no-store', headers: { 'x-dsh-knowledge-client': 'management-web', accept: 'application/json' } })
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
      const response = await fetch('/knowledge-control/v1/rule-proposals/generate', { method: 'POST', credentials: 'include', headers: { 'x-dsh-knowledge-client': 'management-web', 'content-type': 'application/json' }, body: '{}' })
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
      const response = await fetch('/knowledge-control/v1/rule-proposals/decide', { method: 'POST', credentials: 'include', headers: { 'x-dsh-knowledge-client': 'management-web', 'content-type': 'application/json' }, body: JSON.stringify({ id, decision }) })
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
          featureRoutes: rulesForm.featureRoutes,
          forgetting: rulesForm.forgetting,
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
        setOpenBaseId(current => {
          if (current !== undefined && withCounts.some(entry => entry.id === current)) return current
          const artifactBase = artifactRows.find(row => row.knowledgeBaseId.length > 0)?.knowledgeBaseId
          return (withCounts.find(entry => entry.id === artifactBase) ?? withCounts[0])?.id
        })
        // One real row so the center pane always starts with content; the rest loads per folder.
        const firstValue = await requestJson(apiBase, `documents?index=1&limit=1`, controller.signal).catch(() => undefined)
        if (controller.signal.aborted) return
        const firstItem = normalizeDocumentPage(firstValue).items
          .find(row => isAllowedRepoFile(row.sourcePath ?? row.relPath ?? row.title))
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
          ...(next.artifactUrl === undefined ? {} : { artifactUrl: next.artifactUrl }),
        })
      })
      .catch(() => {})
  }, [apiBase])

  // First load opens the first file, so the center pane always has content.
  useEffect(() => {
    if (selection !== undefined || firstDocument === undefined) return
    selectDocument(toSelection(firstDocument))
  }, [firstDocument, selectDocument, selection])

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

  const uploadFiles = useCallback(async (files: FileList | null): Promise<void> => {
    if (files === null || files.length === 0 || apiBase === undefined || uploading) return
    setUploading(true)
    setUploadingName('')
    setIndexError('')
    try {
      for (const file of Array.from(files)) {
        setUploadingName(file.name)
        if (!isAllowedRepoFile(file.name)) {
          throw new Error(`只接收 md / PDF / Office 文件：${file.name}`)
        }
        const response = await fetch(`${apiBase}/documents/upload?name=${encodeURIComponent(file.name)}`, {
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
        if (jobId.length > 0) await waitForUpload(apiBase, jobId, file.name, next => setUploadingName(next))
      }
      refresh()
      setIndexState('ready')
      setIndexError('')
    } catch (failure) {
      setIndexError(errorMessage(failure))
      setIndexState('error')
      showToast(errorMessage(failure), 'error')
    } finally {
      setUploading(false)
      if (uploadInput.current !== null) uploadInput.current.value = ''
    }
  }, [apiBase, refresh, uploading])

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
      .filter(row => { if (seen.has(row.id)) return false; seen.add(row.id); return true })
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  }, [artifacts, query, recent])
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

  return (
    <div
      className={`dsh-knowledge-repo${sidebarCollapsed ? ' is-sidebar-collapsed' : ''}`}
      data-native-repo="true"
      style={{ ['--kn-files' as string]: `${filesWidth}px`, ['--kn-rail' as string]: `${railWidth}px` }}
      onContextMenu={event => {
        // 整片中间区域都可右键：左栏与右栏的菜单由各自的行处理。
        const target = event.target
        if (!(target instanceof HTMLElement)) return
        if (target.closest('.dsh-knowledge-repo-files, .dsh-knowledge-repo-session, .dsh-knowledge-repo-menu, .dsh-knowledge-repo-dialog') !== null) return
        // 选中文字时保留原生菜单（复制/查找）；未选中才给出抓取菜单。
        const selected = globalThis.getSelection?.()?.toString().trim() ?? ''
        if (selected.length > 0) return
        event.preventDefault()
        setRowMenu({ kind: 'document', x: event.clientX, y: event.clientY })
      }}
    >
      <aside className={`dsh-knowledge-repo-files${sidebarCollapsed ? ' is-collapsed' : ''}`} aria-label="知识文件">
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
          <button type="button" className={navScope === 'all' && !wikiView && !configView ? 'is-active' : ''} onClick={() => { setNavScope('all'); setWikiView(false); setConfigView(false); setCreating(false); setFolderForm(false); setCreateError('') }}><Icon.database /> 知识库</button>
          <button type="button" className={wikiView ? 'is-active' : ''} onClick={() => { setWikiView(value => !value); setConfigView(false); setCreating(false); setFolderForm(false) }}><Icon.sparkles /> Wiki 与图谱</button>
          <button type="button" className={creating ? 'is-active' : ''} onClick={() => { setNavScope('all'); setWikiView(false); setCreating(true); setCreateError('') }}><Icon.add /> 新建</button>
          <button type="button" className={folderForm ? 'is-active' : ''} onClick={() => { setWikiView(false); setFolderForm(value => !value); setFolderError(''); setFolderNotice('') }}><Icon.folder /> 文件夹</button>
          <button type="button" className={configView ? 'is-active' : ''} onClick={() => { const next = !configView; setConfigView(next); setWikiView(false); setOcrNotice(''); if (next && ocrForm === undefined) void loadOcr() }}><Icon.settings /> 配置</button>
          <button type="button" className={navScope === 'recent' ? 'is-active' : ''} onClick={() => { setWikiView(false); setNavScope(current => current === 'recent' ? 'all' : 'recent') }}><Icon.clock /> 最近</button>
          <button type="button" className={navScope === 'artifacts' ? 'is-active' : ''} onClick={() => { setWikiView(false); setNavScope(current => current === 'artifacts' ? 'all' : 'artifacts') }}><Icon.folder /> 本地产物</button>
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
        <div className="dsh-knowledge-repo-files-body">
          {indexState === 'loading' && <p className="dsh-knowledge-repo-hint" role="status">正在加载文档列表…</p>}
          {rowNotice.length > 0 && <p className="dsh-knowledge-repo-hint" role="status">{rowNotice}</p>}
          {uploading && <div className="dsh-knowledge-repo-upload-progress" role="status"><span className="dsh-knowledge-repo-spinner" />正在上传并解析 {uploadingName}</div>}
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
          {indexState === 'error'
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
                    <div>
                      <button type="button" title="新建 Markdown" onClick={() => { setCreating(value => !value); setCreateError('') }}>＋</button>
                      <button type="button" title="上传文件" disabled={uploading} onClick={() => uploadInput.current?.click()}>{uploading ? '处理中…' : '↥'}</button>
                    </div>
                  </div>
                  {navScope === 'recent' && (recentRows.length > 0
                    ? <FileRows items={recentRows} selectedId={selection?.id} onOpen={row => selectDocument(toSelection(row))} onMenu={openRowMenu} />
                    : <p className="dsh-knowledge-repo-hint">{query.length > 0 ? '没有匹配的文件。' : '还没有最近更新的文件。'}</p>)}
                  {navScope === 'artifacts' && (artifactRows.length > 0
                    ? <FileRows items={artifactRows.filter(row => !trashIds.has(row.id))} selectedId={selection?.id} onOpen={row => selectDocument(toSelection(row))} onMenu={openRowMenu} />
                    : <p className="dsh-knowledge-repo-hint">{query.length > 0 ? '没有匹配的文件。' : '暂无本地制品文件。'}</p>)}
                </section>
                {navScope === 'all' && bases.map(entry => (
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
                  />
                ))}
                {query.length > 0 && (
                  <section className="dsh-knowledge-repo-group">
                    <h4>{searching ? '搜索中…' : `搜索结果 ${searchHits.length}`}</h4>
                    {searchHits.length > 0
                      ? <FileRows items={searchHits} selectedId={selection?.id} onOpen={row => selectDocument(toSelection(row))} onMenu={openRowMenu} />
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
                    />
                  </section>
                )}
              </div>}
        </div>
      </aside>
      <div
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
      />
      <section
        className="dsh-knowledge-repo-document"
        aria-label="文档编辑"
      >
        {wikiView
          ? <NativeWikiView
              apiBase={apiBase ?? DEFAULT_MANAGEMENT_API_BASE}
              bases={bases}
              selectedBaseId={base?.id}
              onClose={() => setWikiView(false)}
            />
          : configView
          ? <RepoConfigPage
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
              promptPreview={promptPreview}
            />
          : selection === undefined
            ? <p className="dsh-knowledge-repo-hint" role="status">从左侧选择一个文件开始编辑。</p>
            : <NativeDocumentPane apiBase={apiBase} selection={selection}
              enabled={enabled && apiBase !== undefined} baseName={base?.name} sessionId={sessionId}
              onToggleSidebar={() => setSidebarCollapsed(value => !value)}
              onDeleted={() => { setSelection(undefined); setReloadToken(value => value + 1) }} />}
      </section>
      <div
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
      />
      {rowMenu !== undefined && (
        <div className="dsh-knowledge-repo-menu-backdrop" onMouseDown={() => setRowMenu(undefined)} onContextMenu={event => { event.preventDefault(); setRowMenu(undefined) }}>
          <div className="dsh-knowledge-repo-menu" role="menu" style={{ left: rowMenu.x, top: rowMenu.y }} onMouseDown={event => event.stopPropagation()}>
            {rowMenu.kind === 'row'
              ? <>
                <button type="button" role="menuitem" onClick={() => { void ocrRow(rowMenu.row) }}>识别文字（OCR）</button>
                <button type="button" role="menuitem" onClick={() => { void revealRow(rowMenu.row) }}>在资源管理器中打开</button>
                <button type="button" role="menuitem" onClick={() => openMoveDialog(rowMenu.row)}>移动到…</button>
                <button type="button" role="menuitem" onClick={() => { void trashRow(rowMenu.row) }}>删除（移入垃圾箱）</button>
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
                  <button type="button" role="menuitem" onClick={() => {
                    setRowMenu(undefined)
                    setClipDraft({ url: '', mode: 'append', baseId: '', group: '网页剪藏' })
                  }}>抓取网页并追加到当前文档…</button>
                  <button type="button" role="menuitem" onClick={() => {
                    setRowMenu(undefined)
                    setClipDraft({ url: '', mode: 'new', baseId: bases.find(entry => entry.name === '网页抓取')?.id ?? '', group: '网页剪藏' })
                  }}>抓取网页为新文件…</button>
                </>
                : <>
                <button type="button" role="menuitem" onClick={() => {
                  setRowMenu(undefined)
                  setNavScope('all')
                  setOpenBaseId(rowMenu.baseId)
                  setCreateBaseId(rowMenu.baseId)
                  setCreating(true)
                  setCreateError('')
                  setNewTitle('')
                }}>在此新建 Markdown</button>
                <button type="button" role="menuitem" onClick={() => {
                  setRowMenu(undefined)
                  setNavScope('all')
                  setOpenBaseId(rowMenu.baseId)
                  setCreateBaseId(rowMenu.baseId)
                  uploadInput.current?.click()
                }}>上传文件到此知识库</button>
                <button type="button" role="menuitem" onClick={() => { setRowMenu(undefined); setNewBaseDraft({ name: '' }) }}>新建知识库…</button>
              </>}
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
            <h4>新建知识库</h4>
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
      {clipDraft !== undefined && (
        <div className="dsh-knowledge-repo-menu-backdrop" onMouseDown={() => { if (!clipBusy) setClipDraft(undefined) }}>
          <form className="dsh-knowledge-repo-dialog" onSubmit={event => { event.preventDefault(); void clipPage() }} onMouseDown={event => event.stopPropagation()}>
            <h4>{clipDraft.mode === 'append' ? '抓取网页并追加到当前文档' : '抓取网页为新文件'}</h4>
            <label>
              <span>网页地址</span>
              <input type="text" value={clipDraft.url} disabled={clipBusy} placeholder="https://example.com/article" autoFocus onChange={event => setClipDraft({ ...clipDraft, url: event.target.value })} />
            </label>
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
                  <span>分组</span>
                  <input type="text" value={clipDraft.group} disabled={clipBusy} placeholder="网页剪藏" onChange={event => setClipDraft({ ...clipDraft, group: event.target.value })} />
                </label>
              </>}
            <p className="dsh-knowledge-repo-config-target">抓取正文并保存为 Markdown，保留来源网址；导航与广告会被去掉。</p>
            <footer>
              <button type="submit" disabled={clipBusy || clipDraft.url.trim().length === 0}>{clipBusy ? '抓取中…' : '抓取'}</button>
              <button type="button" disabled={clipBusy} onClick={() => setClipDraft(undefined)}>取消</button>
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
      {sessionPane?.({ file: sessionFile, apiBase })}
    </div>
  )
}

interface NativeDocumentPaneProps {
  apiBase: string | undefined
  selection: Selection
  enabled: boolean
  baseName?: string | undefined
  sessionId?: string | undefined
  onToggleSidebar: () => void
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
  rules: { rules: string; autoIngest: boolean; wikiSchema: string; wikiProvider: string; wikiModel: string; wikiConcurrency: number; featureRoutes: Record<string, { provider: string; model: string }>; forgetting: { enabled: boolean; halfLifeDays: number; forgetThreshold: number } } | undefined
  availableWikiModels: ReadonlyArray<{ provider: string; model: string }>
  rulesBusy: boolean
  rulesNotice: string
  onRulesChange: (next: { rules: string; autoIngest: boolean; wikiSchema: string; wikiProvider: string; wikiModel: string; wikiConcurrency: number; featureRoutes: Record<string, { provider: string; model: string }>; forgetting: { enabled: boolean; halfLifeDays: number; forgetThreshold: number } }) => void
  onRulesSave: () => void
  promptPreview: string
  ruleProposals: Array<{ id: string; rules: string; wikiSchema: string; reason: string; createdAt: number }>
  proposalBusy: boolean
  onProposalGenerate: () => void
  onProposalDecide: (id: string, decision: 'approve' | 'reject') => void
}

/** Dedicated page: every uploaded file is processed by these rules. */
function RepoConfigPage({ form, busy, notice, onLoad, onChange, onSave, onClose, baseName, dream, dreamBusy, dreamNotice, onDreamChange, onDreamSave, onDreamRun, rules, availableWikiModels, rulesBusy, rulesNotice, onRulesChange, onRulesSave, promptPreview, dreamDay, onDreamDayChange, ruleProposals, proposalBusy, onProposalGenerate, onProposalDecide }: RepoConfigPageProps) {
  useEffect(() => { onLoad() }, [])
  const patch = (next: Partial<NonNullable<RepoConfigPageProps['form']>>): void => {
    if (form === undefined) return
    onChange({ ...form, ...next })
  }
  return (
    <div className="dsh-knowledge-repo-config-page">
      <header>
        <div>
          <h3>文件处理配置</h3>
          <p>所有上传的文件都按这里的规则处理：能解析就解析，Office 永远走解析，只有图片与扫描版 PDF 才使用 OCR。</p>
        </div>
        <button type="button" onClick={onClose}>返回文件</button>
      </header>
      {form === undefined
        ? <p className="dsh-knowledge-repo-hint" role="status">正在读取配置…</p>
        : <form className="dsh-knowledge-repo-config-form" onSubmit={event => { event.preventDefault(); onSave() }}>
          <section>
            <h4>解析优先规则</h4>
            <ul>
              <li>Markdown / 文本：直接解析，不调用模型。</li>
              <li>Office（docx / xlsx / pptx）：只解析，<b>永不送 OCR</b>。</li>
              <li>PDF：先抽文本层；抽不到文字才逐页 OCR。</li>
              <li>图片（png / jpg / webp / gif）：直接 OCR。</li>
            </ul>
          </section>
          <section>
            <h4>OCR</h4>
            <label className="dsh-knowledge-repo-config-row">
              <span>启用 OCR</span>
              <input type="checkbox" checked={form.enabled} onChange={event => patch({ enabled: event.target.checked })} />
              <em>{form.enabled ? '已启用' : '已关闭（图片不入正文）'}</em>
            </label>
            <label className="dsh-knowledge-repo-config-row">
              <span>模型</span>
              <input type="text" value={form.model} placeholder="deepseek-ai/DeepSeek-OCR" onChange={event => patch({ model: event.target.value })} />
            </label>
            <label className="dsh-knowledge-repo-config-row">
              <span>服务地址</span>
              <input type="text" value={form.baseUrl} placeholder="https://api.siliconflow.cn/v1" onChange={event => patch({ baseUrl: event.target.value })} />
            </label>
            <label className="dsh-knowledge-repo-config-row">
              <span>API Key</span>
              <input type="password" value={form.apiKey} placeholder={form.apiKeySet ? '已保存，留空则不修改' : 'sk-...'} onChange={event => patch({ apiKey: event.target.value })} />
            </label>
            <label className="dsh-knowledge-repo-config-row">
              <span>请求超时(ms)</span>
              <input type="number" min={1000} value={form.timeoutMs} onChange={event => patch({ timeoutMs: Number(event.target.value) || 120000 })} />
            </label>
            <label className="dsh-knowledge-repo-config-row">
              <span>单次最大页数</span>
              <input type="number" min={1} value={form.maxPages} onChange={event => patch({ maxPages: Number(event.target.value) || 20 })} />
              <em>PDF 并行识别的页数上限，0 表示不限。</em>
            </label>
          </section>
          <section>
            <h4>自动整理</h4>
            <label className="dsh-knowledge-repo-config-row">
              <span>启用</span>
              <input type="checkbox" checked={dream?.enabled ?? false} onChange={event => dream !== undefined && onDreamChange({ ...dream, enabled: event.target.checked })} />
              <em>每天到点把当天会话整理成一篇文档</em>
            </label>
            <label className="dsh-knowledge-repo-config-row">
              <span>时间</span>
              <input type="time" value={dream?.time ?? '23:30'} onChange={event => dream !== undefined && onDreamChange({ ...dream, time: event.target.value })} />
            </label>
            <label className="dsh-knowledge-repo-config-row">
              <span>时区</span>
              <input type="text" value={dream?.timeZone ?? 'Asia/Shanghai'} onChange={event => dream !== undefined && onDreamChange({ ...dream, timeZone: event.target.value })} />
            </label>
            <label className="dsh-knowledge-repo-config-row">
              <span>目标知识库</span>
              <input type="text" value={dream?.baseName ?? '每日整理'} onChange={event => dream !== undefined && onDreamChange({ ...dream, baseName: event.target.value })} />
            </label>
            <label className="dsh-knowledge-repo-config-row">
              <span>保留天数</span>
              <input type="number" min={1} value={dream?.retentionDays ?? 14} onChange={event => dream !== undefined && onDreamChange({ ...dream, retentionDays: Number(event.target.value) || 14 })} />
            </label>
            <p className="dsh-knowledge-repo-config-target">
              {`今天已记录 ${dream?.todayTurns ?? 0} 条会话`}
              {dream?.lastRunDay ? ` · 上次运行：${dream.lastRunDay}` : ' · 尚未运行'}
              {dream?.lastError ? ` · 上次错误：${dream.lastError}` : ''}
            </p>
            <div className="dsh-knowledge-repo-create-actions">
              <button type="button" disabled={dreamBusy || dream === undefined} onClick={onDreamSave}>{dreamBusy ? '处理中…' : '保存自动整理'}</button>
              <button type="button" disabled={dreamBusy} onClick={() => onDreamRun('')}>立即整理（今天）</button>
              <input type="date" aria-label="整理日期" value={dreamDay} disabled={dreamBusy} onChange={event => onDreamDayChange(event.target.value)} />
              <button type="button" disabled={dreamBusy || dreamDay.length === 0} onClick={() => onDreamRun(dreamDay)}>整理指定日期</button>
              <button type="button" disabled={dreamBusy} onClick={() => onDreamRun('', true)}>整理整个知识库</button>
            </div>
            {dreamNotice.length > 0 && <em className="dsh-knowledge-repo-config-notice" role="status">{dreamNotice}</em>}
          </section>
          <section>
            <h4>自定义规则</h4>
            <label className="dsh-knowledge-repo-config-row">
              <span>自动入库</span>
              <input
                type="checkbox"
                checked={rules?.autoIngest ?? true}
                disabled={rulesBusy || rules === undefined}
                onChange={event => rules !== undefined && onRulesChange({ ...rules, autoIngest: event.target.checked })}
              />
              <em>关闭后，每次会话结束都不再自动抽取与写入；手动创建、上传、网页抓取不受影响。</em>
            </label>
            <p className="dsh-knowledge-repo-config-target">这些规则会作为硬约束注入抽取提示词，决定什么内容能进知识库。每行一条，例如：</p>
            <ul className="dsh-knowledge-repo-config-rules-hint">
              <li>不要收录会议闲聊、临时调试输出与一次性命令</li>
              <li>只要涉及部署，就归到「部署运维」分组</li>
              <li>前端实现细节只记项目范围，不要写成全局</li>
            </ul>
            <textarea
              className="dsh-knowledge-repo-config-rules"
              aria-label="自定义规则"
              rows={6}
              maxLength={4000}
              placeholder="每行一条规则…"
              value={rules?.rules ?? ''}
              disabled={rulesBusy}
              onChange={event => rules !== undefined && onRulesChange({ ...rules, rules: event.target.value })}
            />
            <label className="dsh-knowledge-repo-config-row">
              <span>任务模型路由（7 项）与 Wiki 并发</span>
              <span className="dsh-knowledge-repo-config-target">留空默认跟随 DSH 主会话模型；Wiki 编译推荐快速非思考模型（如 deepseek-chat / flash）。</span>
            </label>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 10 }}>
              {([
                ['extract', '知识抽取 (extract)'],
                ['wiki', 'Wiki 编译 (wiki)'],
                ['skill-propose', '技能生成 (skill-propose)'],
                ['skill-judge', '技能评判 (skill-judge)'],
                ['embed', '向量嵌入 (embed)'],
                ['rerank', '检索重排 (rerank)'],
                ['image', '视觉理解 (image)'],
              ] as const).map(([feature, label]) => {
                const route = rules?.featureRoutes?.[feature] ?? (feature === 'wiki' && rules?.wikiProvider && rules?.wikiModel ? { provider: rules.wikiProvider, model: rules.wikiModel } : undefined)
                const value = route ? `${route.provider}::${route.model}` : ''
                return (
                  <div key={feature} style={{ display: 'grid', gridTemplateColumns: '170px 1fr', gap: 8, alignItems: 'center' }}>
                    <span style={{ fontSize: 12.5 }}>{label}</span>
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
                      <option value="">{feature === 'skill-judge' ? '未单独指定（跟随会话 / 人工审核）' : '跟随 DSH 主会话默认模型'}</option>
                      {availableWikiModels.map(item => (
                        <option key={`${item.provider}::${item.model}`} value={`${item.provider}::${item.model}`}>
                          {`${item.provider} / ${item.model}`}
                        </option>
                      ))}
                    </select>
                  </div>
                )
              })}
              <div style={{ display: 'grid', gridTemplateColumns: '170px 140px', gap: 8, alignItems: 'center', marginTop: 4 }}>
                <span style={{ fontSize: 12.5 }}>Wiki 编译并发数</span>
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
            <label className="dsh-knowledge-repo-config-row">
              <span>自动遗忘与时间置信度衰减</span>
              <span className="dsh-knowledge-repo-config-target">随时间按艾宾浩斯半衰期衰减置信度；每次命中自动续命；跌破阈值自动软归档（红线约束永不遗忘）。</span>
            </label>
            <div style={{ display: 'grid', gridTemplateColumns: '160px 1fr 1fr', gap: 8, alignItems: 'center', marginBottom: 10 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
                <input
                  type="checkbox"
                  checked={rules?.forgetting?.enabled ?? true}
                  disabled={rulesBusy || rules === undefined}
                  onChange={event => rules !== undefined && onRulesChange({ ...rules, forgetting: { ...rules.forgetting, enabled: event.target.checked } })}
                />
                <span>开启自动遗忘</span>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                <span>基准半衰期(天)</span>
                <input
                  type="number"
                  min={3}
                  max={365}
                  value={rules?.forgetting?.halfLifeDays ?? 30}
                  disabled={rulesBusy || rules === undefined}
                  style={{ width: 72 }}
                  onChange={event => rules !== undefined && onRulesChange({ ...rules, forgetting: { ...rules.forgetting, halfLifeDays: Math.max(3, Math.min(365, Number(event.target.value) || 30)) } })}
                />
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                <span>归档置信度阈值</span>
                <input
                  type="number"
                  min={0.05}
                  max={0.8}
                  step={0.05}
                  value={rules?.forgetting?.forgetThreshold ?? 0.25}
                  disabled={rulesBusy || rules === undefined}
                  style={{ width: 72 }}
                  onChange={event => rules !== undefined && onRulesChange({ ...rules, forgetting: { ...rules.forgetting, forgetThreshold: Math.max(0.05, Math.min(0.8, Number(event.target.value) || 0.25)) } })}
                />
              </label>
            </div>
            <label className="dsh-knowledge-repo-config-row">
              <span>Wiki Schema</span>
              <span className="dsh-knowledge-repo-config-target">决定 Wiki 编译时遵守的约定（页面结构、命名、维护流程）。</span>
            </label>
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
            <details className="dsh-knowledge-repo-prompt-preview">
              <summary>{`查看当前生效的提示词（含默认规则，${promptPreview.length} 字符）`}</summary>
              <pre aria-label="当前生效的抽取提示词">{promptPreview.length === 0 ? '读取中…' : promptPreview}</pre>
            </details>
            <div className="dsh-knowledge-repo-create-actions">
              <button type="button" disabled={rulesBusy || rules === undefined} onClick={onRulesSave}>{rulesBusy ? '保存中…' : '保存规则'}</button>
              <button type="button" disabled={proposalBusy} onClick={onProposalGenerate}>{proposalBusy ? '处理中…' : '让 AI 建议规则修订'}</button>
              <span className="dsh-knowledge-repo-config-target">{`${(rules?.rules ?? '').length}/4000`}</span>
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
            {rulesNotice.length > 0 && <em className="dsh-knowledge-repo-config-notice" role="status">{rulesNotice}</em>}
          </section>
          <footer>
            <button type="submit" disabled={busy}>{busy ? '保存中…' : '保存配置'}</button>
            <span className="dsh-knowledge-repo-config-target">生效范围：全部上传文件{baseName === undefined ? '' : ' · 当前知识库：' + baseName}</span>
            {notice.length > 0 && <em className="dsh-knowledge-repo-config-notice" role="status">{notice}</em>}
          </footer>
        </form>}
    </div>
  )
}

function NativeDocumentPane({ apiBase, selection, enabled, baseName, sessionId, onToggleSidebar, onDeleted }: NativeDocumentPaneProps) {
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [loadError, setLoadError] = useState('')
  const [meta, setMeta] = useState<DocumentTextState>()
  const [draft, setDraft] = useState('')
  const [version, setVersion] = useState(0)
  const [savedBody, setSavedBody] = useState('')
  const [saveState, setSaveState] = useState<'' | 'saving' | 'saved' | 'error'>('')
  const [saveError, setSaveError] = useState('')
  const [reloadToken, setReloadToken] = useState(0)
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
      setOfficeNotice('已保存为新版本')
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
      <button type="button" title="收起/展开侧边栏" aria-label="收起或展开侧边栏" onClick={onToggleSidebar}>☰</button>
      <span>资料库</span>
      {baseName !== undefined && <><i>/</i><span>{baseName}</span></>}
      <i>/</i>
      <strong>{title}</strong>
      <button
        type="button"
        className={`dsh-knowledge-repo-delete${confirmDelete ? ' is-armed' : ''}`}
        disabled={deleting || apiBase === undefined}
        title={confirmDelete ? '再次点击确认删除' : '删除这个文件'}
        onClick={() => { void remove() }}
        onBlur={() => setConfirmDelete(false)}
      >{deleting ? '删除中…' : confirmDelete ? '确认删除' : '删除'}</button>
    </nav>
  )
  const deleteNotice = deleteError.length > 0 && <p className="dsh-knowledge-repo-error" role="alert">{deleteError}</p>
  const fileUrl = apiBase === undefined
    ? undefined
    : selection.artifactUrl === undefined
      ? `${apiBase}/docs/${encodeURIComponent(selection.id)}/file`
      : `${apiBase}/${selection.artifactUrl}`

  const [previewUrl, setPreviewUrl] = useState<string>()
  useEffect(() => {
    if (editable || office || fileUrl === undefined) return undefined
    const controller = new AbortController()
    let objectUrl: string | undefined
    setPreviewUrl(undefined)
    void fetch(fileUrl, {
      credentials: 'include',
      cache: 'no-store',
      headers: { ...CLIENT_HEADERS, accept: '*/*' },
      signal: controller.signal,
    }).then(async response => {
      if (!response.ok) throw new Error(`预览读取失败（HTTP ${response.status}）`)
      const blob = await response.blob()
      objectUrl = URL.createObjectURL(blob)
      setPreviewUrl(objectUrl)
    }).catch(() => { if (!controller.signal.aborted) setPreviewUrl(undefined) })
    return () => {
      controller.abort()
      if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl)
    }
  }, [editable, fileUrl, office])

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
  if (!editable) {
    return (
      <div className="dsh-knowledge-repo-preview" data-repo-preview={office ? 'univer' : 'file'}>
        {breadcrumb}
        {deleteNotice}
        <header className="dsh-knowledge-repo-document-head">
          <div>
            <h3>{title}</h3>
            
          </div>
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
        {office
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
          : previewUrl === undefined
            ? <p className="dsh-knowledge-repo-hint" role="status">正在准备文件预览…</p>
            : <iframe className="dsh-knowledge-repo-file-frame" src={previewUrl} title={`${title} 文件预览`} />}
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
          className="dsh-knowledge-repo-save"
          disabled={!dirty || saveState === 'saving' || readOnly}
          title={readOnly ? '这篇文档当前只读' : '保存（Ctrl+S）'}
          onClick={() => { void save() }}
        >保存</button>
      </header>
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
