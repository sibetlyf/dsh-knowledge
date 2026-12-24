/**
 * 资料库 v1.4 工作台（严格对齐《DSH 知识库 · 资料库需求文档 v1.4》）：
 * - 默认进入为「左目录 + 中间资料列表」清爽两栏；点击资料或右上角对话按钮才滑出右侧单面板（预览 / 对话切换）
 * - 支持全格式在线预览（PDF / Office 原件版式预览 / HTML / 图片缩放+OCR 更正 / 音视频播放 / 富文本 Markdown + 文内搜索高亮）
 * - 完整归档闭环、3 级目录增删改、行内操作、批量移动/标签/下载/归档/永久删除、拖拽上传与同名冲突处理
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { buildOfficeTemplateFile, buildTextTemplate, NEW_FILE_KINDS, type NewFileKind } from './new-file-templates.js'

const CLIENT_HEADERS = { accept: 'application/json', 'x-dsh-knowledge-client': 'management-web' } as const

interface V14Folder {
  id: string
  parentId: string
  name: string
  depth: number
  path: string
  docCount: number
}

interface V14Tag {
  id: string
  name: string
  docCount: number
}

interface V14Doc {
  id: string
  title: string
  originalFilename: string
  folderId: string
  folderPath: string
  sourceKind: 'upload' | 'generated' | 'web_clip' | 'chat_note'
  sourceLabel: string
  format: string
  mediaType: string
  sizeBytes: number
  pageCount: number | null
  charCount: number | null
  parseStatus: 'uploading' | 'parsing' | 'ready' | 'failed'
  parseProgress: number
  parseError: string
  isOcr: boolean
  ocrQuality: string
  tags: string[]
  citationCount: number
  suggestArchive: boolean
  archived: boolean
  filePath?: string
  sourceUrl?: string
  sourceSessionId?: string
  updatedAt: string
  updatedBy: string
}

interface StorageQuota {
  totalBytes: number
  quotaBytes: number
  usageRatio: number
  level: 'normal' | 'warn80' | 'warn95' | 'full'
  activeDocs: number
  archivedDocs: number
}

function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function fmtRelativeTime(iso: string): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return iso.slice(0, 10)
  const diffMin = Math.floor((Date.now() - ts) / 60_000)
  if (diffMin < 1) return '刚刚'
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffH = Math.floor(diffMin / 60)
  if (diffH < 24) return `${diffH} 小时前`
  const diffD = Math.floor(diffH / 24)
  if (diffD < 30) return `${diffD} 天前`
  return iso.slice(0, 10)
}

function formatBadge(format: string): { label: string; bg: string; color: string } {
  const ext = format.toLowerCase()
  if (ext === 'pdf') return { label: 'PDF', bg: '#fee2e2', color: '#dc2626' }
  if (ext === 'doc' || ext === 'docx') return { label: 'W', bg: '#dbeafe', color: '#2563eb' }
  if (ext === 'ppt' || ext === 'pptx') return { label: 'P', bg: '#ffedd5', color: '#ea580c' }
  if (ext === 'xls' || ext === 'xlsx' || ext === 'csv') return { label: 'X', bg: '#d1fae5', color: '#059669' }
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg'].includes(ext)) return { label: '图', bg: '#cffafe', color: '#0891b2' }
  if (['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'opus', 'wma'].includes(ext)) return { label: '音', bg: '#f3e8ff', color: '#7c3aed' }
  if (['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v'].includes(ext)) return { label: '视', bg: '#fae8ff', color: '#c026d3' }
  if (ext === 'html' || ext === 'htm') return { label: 'H', bg: '#e0e7ff', color: '#4f46e5' }
  return { label: 'M', bg: '#e0f2fe', color: '#0284c7' }
}

function isOfficeFormat(fmt: string): boolean {
  return ['doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx'].includes(fmt.toLowerCase())
}

function escapeHtml(s: string): string {
  return s.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/"/gu, '&quot;')
}

function highlightInline(escaped: string, keyword: string): string {
  const q = keyword.trim()
  if (!q) return escaped
  const safe = escapeHtml(q).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return escaped.replace(new RegExp(safe, 'giu'), m => `<mark>${m}</mark>`)
}

/** 完整且安全的 Markdown 富文本渲染（支持剥离 YAML 头、H1-H6、分隔线、任务列表、嵌套列表、表格、代码块、图片下载、链接与文内搜索高亮） */
function renderMarkdownHtml(source: string, searchKeyword: string, apiBase = ''): { html: string; hits: number } {
  // 剥离顶部 YAML frontmatter，避免原文把 --- 渲染成杂乱段落
  const cleaned = source.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n?/u, '')
  const lines = cleaned.replace(/\r\n/gu, '\n').split('\n')
  const out: string[] = []
  let inCode = false
  let codeLines: string[] = []
  let inUl = false
  let inOl = false
  let tableRows: string[][] = []

  const flushLists = () => {
    if (inUl) { out.push('</ul>'); inUl = false }
    if (inOl) { out.push('</ol>'); inOl = false }
  }
  const flushTable = () => {
    if (tableRows.length === 0) return
    const [head, ...rest] = tableRows
    const body = rest.filter(r => !r.every(c => /^[-:\s]+$/u.test(c)))
    out.push('<table><thead><tr>' + (head ?? []).map(c => `<th>${formatInline(c, searchKeyword, apiBase)}</th>`).join('') + '</tr></thead>')
    if (body.length > 0) {
      out.push('<tbody>' + body.map(r => '<tr>' + r.map(c => `<td>${formatInline(c, searchKeyword, apiBase)}</td>`).join('') + '</tr>').join('') + '</tbody>')
    }
    out.push('</table>')
    tableRows = []
  }

  for (const raw of lines) {
    if (raw.trimStart().startsWith('```')) {
      flushLists()
      flushTable()
      if (!inCode) {
        inCode = true
        codeLines = []
      } else {
        out.push(`<pre><code>${highlightInline(escapeHtml(codeLines.join('\n')), searchKeyword)}</code></pre>`)
        inCode = false
        codeLines = []
      }
      continue
    }
    if (inCode) {
      codeLines.push(raw)
      continue
    }
    const trimmed = raw.trim()
    if (trimmed.startsWith('|') && trimmed.endsWith('|') && trimmed.includes('|')) {
      flushLists()
      tableRows.push(trimmed.slice(1, -1).split('|').map(c => c.trim()))
      continue
    }
    flushTable()

    if (!trimmed) {
      flushLists()
      continue
    }
    if (/^(?:-{3,}|\*{3,}|_{3,})$/u.test(trimmed)) {
      flushLists()
      out.push('<hr style="border:0;border-top:1px solid var(--knowledge-border,#e2e8f0);margin:14px 0" />')
      continue
    }
    const h = trimmed.match(/^(#{1,6})\s+(.+)$/u)
    if (h) {
      flushLists()
      const level = Math.min(6, h[1]!.length)
      out.push(`<h${level}>${formatInline(h[2]!, searchKeyword, apiBase)}</h${level}>`)
      continue
    }
    if (trimmed.startsWith('>')) {
      flushLists()
      out.push(`<blockquote>${formatInline(trimmed.replace(/^>\s?/u, ''), searchKeyword, apiBase)}</blockquote>`)
      continue
    }
    const ul = raw.match(/^\s*[-*+]\s+(.+)$/u)
    if (ul) {
      if (inOl) { out.push('</ol>'); inOl = false }
      if (!inUl) { out.push('<ul>'); inUl = true }
      const itemText = ul[1]!
      const task = itemText.match(/^\[([ xX])\]\s+(.+)$/u)
      if (task) {
        const checked = task[1]!.toLowerCase() === 'x'
        out.push(`<li style="list-style:none;margin-left:-16px">${checked ? '☑' : '☐'} ${formatInline(task[2]!, searchKeyword, apiBase)}</li>`)
      } else {
        out.push(`<li>${formatInline(itemText, searchKeyword, apiBase)}</li>`)
      }
      continue
    }
    const ol = raw.match(/^\s*\d+\.\s+(.+)$/u)
    if (ol) {
      if (inUl) { out.push('</ul>'); inUl = false }
      if (!inOl) { out.push('<ol>'); inOl = true }
      out.push(`<li>${formatInline(ol[1]!, searchKeyword, apiBase)}</li>`)
      continue
    }
    flushLists()
    out.push(`<p>${formatInline(trimmed, searchKeyword, apiBase)}</p>`)
  }
  if (inCode) out.push(`<pre><code>${highlightInline(escapeHtml(codeLines.join('\n')), searchKeyword)}</code></pre>`)
  flushLists()
  flushTable()

  const html = out.join('\n')
  const hits = searchKeyword.trim() ? (html.match(/<mark>/gu)?.length ?? 0) : 0
  return { html, hits }
}

function formatInline(raw: string, keyword: string, apiBase = ''): string {
  const parts: string[] = []
  let idx = 0
  const resolveAsset = (u: string): string => (u.startsWith('chat-assets/') && apiBase ? `${apiBase}/${u}` : u)
  const tokenRe = /(!\[[^\]]*\]\([^)]+\)|\[[^\]]+\]\((?:https?:\/\/|chat-assets\/)[^)]+\)|`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*\s][^*]*\*)/gu
  for (const m of raw.matchAll(tokenRe)) {
    const start = m.index ?? 0
    if (start > idx) parts.push(highlightInline(escapeHtml(raw.slice(idx, start)), keyword))
    const tok = m[0]
    if (tok.startsWith('![')) {
      const im = tok.match(/^!\[([^\]]*)\]\(([^)]+)\)$/u)
      if (im) {
        const alt = escapeHtml(im[1] ?? '')
        const url = escapeHtml(resolveAsset(im[2] ?? ''))
        parts.push(`<span style="display:inline-flex;flex-direction:column;gap:4px;margin:6px 0"><img src="${url}" alt="${alt}" style="max-width:100%;border-radius:8px;border:1px solid #e2e8f0" /><a href="${url}${url.includes('?') ? '&' : '?'}download=1" download style="font-size:11.5px;color:#4f46e5">⬇ 下载图片</a></span>`)
      }
    } else if (tok.startsWith('[')) {
      const lm = tok.match(/^\[([^\]]+)\]\(((?:https?:\/\/|chat-assets\/)[^)]+)\)$/u)
      if (lm) {
        parts.push(`<a href="${escapeHtml(resolveAsset(lm[2]!))}" target="_blank" rel="noreferrer" style="color:#4f46e5;text-decoration:underline">${highlightInline(escapeHtml(lm[1]!), keyword)}</a>`)
      }
    } else if (tok.startsWith('`')) {
      parts.push(`<code>${highlightInline(escapeHtml(tok.slice(1, -1)), keyword)}</code>`)
    } else if (tok.startsWith('**')) {
      parts.push(`<strong>${highlightInline(escapeHtml(tok.slice(2, -2)), keyword)}</strong>`)
    } else if (tok.startsWith('~~')) {
      parts.push(`<del>${highlightInline(escapeHtml(tok.slice(2, -2)), keyword)}</del>`)
    } else if (tok.startsWith('*')) {
      parts.push(`<em>${highlightInline(escapeHtml(tok.slice(1, -1)), keyword)}</em>`)
    }
    idx = start + tok.length
  }
  if (idx < raw.length) parts.push(highlightInline(escapeHtml(raw.slice(idx)), keyword))
  return parts.join('')
}

async function apiJson<T>(apiBase: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${apiBase}/${path.replace(/^\/+/u, '')}`, {
    credentials: 'include',
    ...init,
    headers: {
      ...CLIENT_HEADERS,
      ...(init?.body && !(init.body instanceof ArrayBuffer) ? { 'content-type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(typeof (data as { error?: unknown }).error === 'string' ? (data as { error: string }).error : `HTTP ${res.status}`)
  return data as T
}

export function V14TestWorkbench(props: {
  apiBase: string
  onExit: () => void
  onOpenWiki: () => void
  onOpenEditor?: ((doc: V14Doc) => void) | undefined
  renderChatPane?: ((doc: V14Doc | undefined, overrideSessionId?: string) => ReactNode) | undefined
}): ReactElement {
  const { apiBase } = props
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [folders, setFolders] = useState<V14Folder[]>([])
  const [summary, setSummary] = useState({ allCount: 0, uncategorizedCount: 0, archivedCount: 0 })
  const [tags, setTags] = useState<V14Tag[]>([])
  const [quota, setQuota] = useState<StorageQuota>()
  const [docs, setDocs] = useState<V14Doc[]>([])
  const [loading, setLoading] = useState(false)
  const [toast, setToast] = useState<{ text: string; actionLabel?: string; onAction?: () => void }>()
  const [dragOver, setDragOver] = useState(false)
  const [chatSessionOverride, setChatSessionOverride] = useState<string | undefined>()
  const [chatSelectionPop, setChatSelectionPop] = useState<{ text: string; x: number; y: number }>()
  const chatWrapRef = useRef<HTMLDivElement>(null)

  // 导航与筛选状态
  const [nav, setNav] = useState<'all' | 'uncategorized' | 'archived' | `folder:${string}`>('all')
  const [query, setQuery] = useState('')
  const [sourceFilter, setSourceFilter] = useState('')
  const [formatFilter, setFormatFilter] = useState('')
  const [tagFilter, setTagFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [sortBy, setSortBy] = useState('updatedAt')
  const [sortOrder, setSortOrder] = useState<'desc' | 'asc'>('desc')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())

  // 右侧面板：默认关闭，点击资料或右上角对话入口才滑出
  const [rightOpen, setRightOpen] = useState(false)
  const [rightTab, setRightTab] = useState<'preview' | 'chat'>('preview')
  const [previewFullscreen, setPreviewFullscreen] = useState(false)
  const [activeDoc, setActiveDoc] = useState<V14Doc>()
  const [previewMode, setPreviewMode] = useState<'native' | 'text'>('native')
  const [previewText, setPreviewText] = useState('')
  const [docVersion, setDocVersion] = useState<number>(1)
  const [editingDoc, setEditingDoc] = useState(false)
  const [editDraft, setEditDraft] = useState('')
  const [savingDoc, setSavingDoc] = useState(false)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewBlobUrl, setPreviewBlobUrl] = useState<string>()
  const [previewHtmlDoc, setPreviewHtmlDoc] = useState<string>()
  const [previewBlobError, setPreviewBlobError] = useState('')
  const [mdSourceMode, setMdSourceMode] = useState(false)
  const [docSearch, setDocSearch] = useState('')
  const [zoom, setZoom] = useState(100)
  const [citations, setCitations] = useState<Array<{ id: string; sessionId: string; quoteSnapshot: string; status: string; createdAt: string }>>([])
  const [auditLogs, setAuditLogs] = useState<Array<{ id: string; action: string; actor: string; createdAt: string }>>([])
  const [ocrDraft, setOcrDraft] = useState('')
  const [editingOcr, setEditingOcr] = useState(false)
  const [moreMenuOpen, setMoreMenuOpen] = useState(false)
  const [newMenuOpen, setNewMenuOpen] = useState(false)
  const [createFileModal, setCreateFileModal] = useState<{ kind: NewFileKind; title: string; folderId: string; busy: boolean }>()

  // 弹窗：同名冲突（支持批量同样处理）与移动文件夹
  const [conflictModal, setConflictModal] = useState<{ file: File; folderId: string; message: string; suggestedName: string; remaining: File[] }>()
  const [applyAllConflict, setApplyAllConflict] = useState(false)
  const [moveModal, setMoveModal] = useState<{ ids: string[]; label: string; targetFolderId: string }>()
  const [uploadTargetOverride, setUploadTargetOverride] = useState<string | undefined>()
  const [ctxMenu, setCtxMenu] = useState<
    | { kind: 'doc'; doc: V14Doc; x: number; y: number }
    | { kind: 'folder'; folder: V14Folder; x: number; y: number }
    | { kind: 'tag'; tag: V14Tag; x: number; y: number }
    | { kind: 'area'; x: number; y: number }
  >()
  const fileInputRef = useRef<HTMLInputElement>(null)

  const openCtxMenu = (
    e: { preventDefault: () => void; stopPropagation: () => void; clientX: number; clientY: number },
    payload:
      | { kind: 'doc'; doc: V14Doc }
      | { kind: 'folder'; folder: V14Folder }
      | { kind: 'tag'; tag: V14Tag }
      | { kind: 'area' },
  ) => {
    e.preventDefault()
    e.stopPropagation()
    const x = Math.min(e.clientX, Math.max(8, window.innerWidth - 210))
    const y = Math.min(e.clientY, Math.max(8, window.innerHeight - 320))
    setCtxMenu({ ...payload, x, y })
  }

  useEffect(() => {
    if (!ctxMenu) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setCtxMenu(undefined) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [ctxMenu])

  const notify = (msg: string, action?: { label: string; onClick: () => void }) => {
    const next = action ? { text: msg, actionLabel: action.label, onAction: action.onClick } : { text: msg }
    setToast(next)
    window.setTimeout(() => setToast(cur => (cur === next ? undefined : cur)), action ? 5500 : 3200)
  }

  const openEntryById = async (entryId: string) => {
    await reloadAllRef.current()
    setDocs(cur => {
      const hit = cur.find(d => d.id === entryId)
      if (hit) openPreview(hit)
      return cur
    })
  }

  const saveFromChat = async (mode: 'full_reply' | 'selection', content: string, chatMessageId = '') => {
    const text = content.trim()
    if (!text) { notify('未检测到可沉淀的对话文字'); return }
    try {
      const r = await apiJson<{ deduplicated?: boolean; entryId: string; title: string; message: string }>(apiBase, 'documents/from-chat', {
        method: 'POST',
        body: JSON.stringify({
          mode,
          content: text,
          folderId: activeFolderId === 'uncategorized' ? '' : activeFolderId,
          ...(chatSessionOverride || activeDoc?.sourceSessionId ? { sessionId: chatSessionOverride || activeDoc?.sourceSessionId } : {}),
          ...(chatMessageId ? { chatMessageId } : {}),
        }),
      })
      setChatSelectionPop(undefined)
      await reloadAllRef.current()
      notify(r.deduplicated ? `已加入资料库《${r.title}》` : `已加入资料库《${r.title}》`, {
        label: '查看',
        onClick: () => { void openEntryById(r.entryId) },
      })
    } catch (err) {
      notify(`沉淀失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const activeFolderId = nav.startsWith('folder:') ? nav.slice(7) : nav === 'uncategorized' ? 'uncategorized' : ''
  const isArchivedView = nav === 'archived'
  const currentTitle = nav === 'all'
    ? '全部资料'
    : nav === 'uncategorized'
      ? '未分类'
      : nav === 'archived'
        ? '已归档'
        : (folders.find(f => `folder:${f.id}` === nav)?.path || '文件夹')

  const reloadAll = useCallback(async () => {
    setLoading(true)
    try {
      const qs = new URLSearchParams()
      if (isArchivedView) qs.set('archived', '1')
      if (activeFolderId) qs.set('folderId', activeFolderId)
      if (query.trim()) qs.set('query', query.trim())
      if (sourceFilter) qs.set('source', sourceFilter)
      if (formatFilter) qs.set('format', formatFilter)
      if (tagFilter) qs.set('tag', tagFilter)
      if (statusFilter) qs.set('parseStatus', statusFilter)
      qs.set('sortBy', sortBy)
      qs.set('sortOrder', sortOrder)
      qs.set('pageSize', '100')

      const [fRes, tRes, qRes, dRes] = await Promise.all([
        apiJson<{ folders: V14Folder[]; summary: { allCount: number; uncategorizedCount: number; archivedCount: number } }>(apiBase, 'folders'),
        apiJson<{ tags: V14Tag[] }>(apiBase, 'tags'),
        apiJson<StorageQuota>(apiBase, 'storage-stats'),
        apiJson<{ items: V14Doc[]; total: number }>(apiBase, `documents/v14?${qs.toString()}`),
      ])
      setFolders(fRes.folders)
      setSummary(fRes.summary)
      setTags(tRes.tags)
      setQuota(qRes)
      setDocs(dRes.items)
      setActiveDoc(cur => (cur ? dRes.items.find(x => x.id === cur.id) ?? cur : undefined))
    } catch (err) {
      notify(`加载失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setLoading(false)
    }
  }, [activeFolderId, apiBase, formatFilter, isArchivedView, query, sortBy, sortOrder, sourceFilter, statusFilter, tagFilter])

  const reloadAllRef = useRef(reloadAll)
  reloadAllRef.current = reloadAll

  useEffect(() => {
    const timer = window.setTimeout(() => { void reloadAll() }, 160)
    return () => window.clearTimeout(timer)
  }, [reloadAll])

  // 订阅后端全局 SSE 实时推送（GET /events）：保持单一长连接，实时同步解析进度、编辑更新、引用与 Wiki 状态
  useEffect(() => {
    if (typeof EventSource === 'undefined') return
    let es: EventSource | undefined
    let refreshTimer: number | undefined
    const scheduleRefresh = () => {
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
      refreshTimer = window.setTimeout(() => {
        refreshTimer = undefined
        void reloadAllRef.current()
      }, 220)
    }
    try {
      es = new EventSource(`${apiBase}/events`, { withCredentials: true })
      es.addEventListener('doc.progress', evt => {
        try {
          const parsed = JSON.parse((evt as MessageEvent).data) as { payload?: { entryId?: string; parseStatus?: V14Doc['parseStatus']; parseProgress?: number; parseError?: string; pageCount?: number } }
          const p = parsed.payload
          if (p?.entryId) {
            setDocs(cur => cur.map(item => (item.id === p.entryId ? {
              ...item,
              ...(p.parseStatus ? { parseStatus: p.parseStatus } : {}),
              ...(typeof p.parseProgress === 'number' ? { parseProgress: p.parseProgress } : {}),
              ...(typeof p.parseError === 'string' ? { parseError: p.parseError } : {}),
              ...(typeof p.pageCount === 'number' ? { pageCount: p.pageCount } : {}),
            } : item)))
          }
          if (p?.parseStatus === 'ready' || p?.parseStatus === 'failed') {
            scheduleRefresh()
          }
        } catch {}
      })
      for (const evtName of ['doc.created', 'doc.updated', 'doc.deleted', 'doc.cited', 'folder.updated', 'tag.updated', 'wiki.updated']) {
        es.addEventListener(evtName, () => scheduleRefresh())
      }
    } catch { /* SSE 不可用时由上传轮询兜底 */ }
    return () => {
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
      es?.close()
    }
  }, [apiBase])

  const openPreview = (doc: V14Doc) => {
    setActiveDoc(doc)
    setRightTab('preview')
    setRightOpen(true)
    setPreviewMode('native')
    setMdSourceMode(false)
    setEditingDoc(false)
    setDocSearch('')
    setZoom(100)
    setEditingOcr(false)
  }

  const startEditDoc = (doc: V14Doc) => {
    const ext = doc.format.toLowerCase()
    if (isOfficeFormat(ext)) {
      if (props.onOpenEditor) {
        props.onOpenEditor(doc)
      } else {
        notify('当前环境未挂载 Office 编辑器')
      }
      return
    }
    if (['mp3', 'wav', 'm4a', 'aac', 'mp4', 'mov', 'pdf'].includes(ext)) {
      openPreview(doc)
      notify('该格式仅支持预览与下载')
      return
    }
    setActiveDoc(doc)
    setRightTab('preview')
    setRightOpen(true)
    setPreviewMode('text')
    setEditingOcr(false)
    setEditingDoc(true)
  }

  const saveEditedDoc = async () => {
    if (!activeDoc || savingDoc) return
    setSavingDoc(true)
    try {
      const res = await apiJson<{ version: number; body: string }>(apiBase, `docs/${encodeURIComponent(activeDoc.id)}/text`, {
        method: 'PUT',
        body: JSON.stringify({ body: editDraft, expectedVersion: docVersion, summary: '在线编辑保存' }),
      })
      setPreviewText(res.body)
      setDocVersion(res.version)
      setEditingDoc(false)
      notify(`已保存「${activeDoc.title}」（v${res.version}）`)
      if (activeDoc.format.toLowerCase() === 'html' || activeDoc.format.toLowerCase() === 'htm') {
        setPreviewHtmlDoc(res.body)
      }
      await reloadAll()
    } catch (err) {
      notify(`保存失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setSavingDoc(false)
    }
  }

  const closeRightPanel = () => {
    setRightOpen(false)
    setPreviewFullscreen(false)
  }

  useEffect(() => {
    if (!activeDoc || !rightOpen) return
    let cancelled = false
    setPreviewText('')
    setPreviewLoading(true)
    void Promise.all([
      apiJson<{ body?: string; version?: number }>(apiBase, `docs/${encodeURIComponent(activeDoc.id)}/text`).catch(() => ({ body: '', version: 1 })),
      apiJson<{ items: Array<{ id: string; sessionId: string; quoteSnapshot: string; status: string; createdAt: string }> }>(apiBase, `docs/${encodeURIComponent(activeDoc.id)}/citations`).catch(() => ({ items: [] })),
      apiJson<{ items: Array<{ id: string; action: string; actor: string; createdAt: string }> }>(apiBase, `docs/${encodeURIComponent(activeDoc.id)}/audit-logs`).catch(() => ({ items: [] })),
    ]).then(([t, c, a]) => {
      if (cancelled) return
      const body = t.body ?? ''
      setPreviewText(body)
      setEditDraft(body)
      setOcrDraft(body)
      setDocVersion(typeof t.version === 'number' ? t.version : 1)
      setCitations(c.items)
      setAuditLogs(a.items)
      setPreviewLoading(false)
    })
    return () => { cancelled = true }
  }, [activeDoc?.id, apiBase, rightOpen])

  // 通过 fetch + Blob URL 加载 PDF / Office(PDF) / 图片 / HTML 原件预览，彻底规避 CSP sandbox 阻止 iframe 内嵌 PDF
  useEffect(() => {
    if (!activeDoc || !rightOpen) {
      setPreviewBlobUrl(undefined)
      setPreviewHtmlDoc(undefined)
      setPreviewBlobError('')
      return
    }
    const ext = activeDoc.format.toLowerCase()
    const needOfficePdf = isOfficeFormat(ext)
    const needPdf = ext === 'pdf'
    const needImg = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'].includes(ext)
    const needHtml = ext === 'html' || ext === 'htm'
    if (!needOfficePdf && !needPdf && !needImg && !needHtml) {
      setPreviewBlobUrl(undefined)
      setPreviewHtmlDoc(undefined)
      setPreviewBlobError('')
      return
    }
    const controller = new AbortController()
    let createdUrl: string | undefined
    setPreviewBlobUrl(undefined)
    setPreviewHtmlDoc(undefined)
    setPreviewBlobError('')
    const endpoint = needOfficePdf
      ? `docs/${encodeURIComponent(activeDoc.id)}/office-preview`
      : `docs/${encodeURIComponent(activeDoc.id)}/file`
    void fetch(`${apiBase}/${endpoint}`, {
      credentials: 'include',
      cache: 'no-store',
      headers: { ...CLIENT_HEADERS, accept: needOfficePdf || needPdf ? 'application/pdf' : '*/*' },
      signal: controller.signal,
    }).then(async res => {
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({})) as { error?: string }
        throw new Error(errBody.error || `预览加载失败（HTTP ${res.status}）`)
      }
      if (needHtml) {
        const htmlText = await res.text()
        if (!controller.signal.aborted) setPreviewHtmlDoc(htmlText)
        return
      }
      const buf = await res.arrayBuffer()
      const mime = (needOfficePdf || needPdf) ? 'application/pdf' : (res.headers.get('content-type') || 'application/octet-stream')
      createdUrl = URL.createObjectURL(new Blob([buf], { type: mime }))
      if (!controller.signal.aborted) setPreviewBlobUrl(createdUrl)
    }).catch(err => {
      if (!controller.signal.aborted) {
        setPreviewBlobError(err instanceof Error ? err.message : String(err))
      }
    })
    return () => {
      controller.abort()
      if (createdUrl) URL.revokeObjectURL(createdUrl)
    }
  }, [activeDoc?.id, activeDoc?.format, apiBase, rightOpen])

  const uploadQueue = async (files: File[], folderId: string, forcedPolicy?: 'replace' | 'keep_both' | 'cancel') => {
    if (quota?.level === 'full') {
      notify('存储空间已满（20 GB），请先清理后再上传')
      return
    }
    for (let i = 0; i < files.length; i++) {
      const file = files[i]!
      try {
        let policy = forcedPolicy
        if (!policy) {
          const pre = await apiJson<{ allowed: boolean; code?: string; message?: string; suggestedName?: string }>(apiBase, 'documents/upload/preflight', {
            method: 'POST',
            body: JSON.stringify({ fileName: file.name, sizeBytes: file.size, folderId }),
          })
          if (!pre.allowed) {
            if (pre.code === 'name_conflict') {
              setApplyAllConflict(false)
              setConflictModal({
                file,
                folderId,
                message: pre.message || `已存在同名资料《${file.name}》`,
                suggestedName: pre.suggestedName || file.name,
                remaining: files.slice(i + 1),
              })
              return
            }
            notify(pre.message || `无法上传「${file.name}」`)
            continue
          }
        }
        if (policy === 'cancel') continue
        const params = new URLSearchParams({ name: file.name })
        if (folderId) params.set('folderId', folderId)
        if (policy) params.set('conflictPolicy', policy)
        const res = await fetch(`${apiBase}/documents/upload?${params.toString()}`, {
          method: 'POST',
          credentials: 'include',
          headers: { ...CLIENT_HEADERS, 'content-type': 'application/octet-stream' },
          body: await file.arrayBuffer(),
        })
        const payload = await res.json().catch(() => ({})) as { error?: string; message?: string; jobId?: string }
        if (!res.ok) throw new Error(payload.error || `HTTP ${res.status}`)
        notify(payload.message || `已上传「${file.name}」，正在自动解析…`)
        // 立刻刷新一次让占位/解析中条目秒显，同时轮询 jobId 直到解析完成（与 SSE 双保险）
        void reloadAllRef.current()
        if (payload.jobId) {
          const jid = payload.jobId
          void (async () => {
            for (let attempt = 0; attempt < 40; attempt++) {
              await new Promise(r => window.setTimeout(r, 650))
              const st = await apiJson<{ status?: string; error?: string }>(apiBase, `documents/upload/${encodeURIComponent(jid)}`).catch(() => undefined)
              if (!st || st.status === 'completed' || st.status === 'failed') {
                void reloadAllRef.current()
                if (st?.status === 'failed' && st.error) notify(`「${file.name}」解析失败：${st.error}`)
                break
              }
            }
          })()
        }
      } catch (err) {
        notify(`上传失败：${err instanceof Error ? err.message : String(err)}`)
      }
    }
    void reloadAllRef.current()
  }

  const createFolderPrompt = async (parentId = '') => {
    const name = window.prompt(parentId ? '输入子文件夹名称（≤20 字，最多 3 级）：' : '输入一级文件夹名称（≤20 字）：')
    if (!name?.trim()) return
    try {
      await apiJson(apiBase, 'folders', { method: 'POST', body: JSON.stringify({ name: name.trim(), parentId }) })
      notify(`已新建文件夹「${name.trim()}」`)
      await reloadAll()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err))
    }
  }

  const renameFolderPrompt = async (folder: V14Folder) => {
    const name = window.prompt(`重命名文件夹「${folder.name}」（≤20 字）：`, folder.name)
    if (!name?.trim() || name.trim() === folder.name) return
    try {
      await apiJson(apiBase, `folders/${encodeURIComponent(folder.id)}`, { method: 'PATCH', body: JSON.stringify({ name: name.trim() }) })
      notify(`已重命名为「${name.trim()}」`)
      await reloadAll()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err))
    }
  }

  const deleteFolderPrompt = async (folder: V14Folder) => {
    if (!window.confirm(`确认删除文件夹「${folder.path}」？\n仅删除目录本身，其中资料全部移至「未分类」。`)) return
    if (!window.confirm(`二次确认：确定删除目录「${folder.path}」？`)) return
    try {
      const res = await apiJson<{ movedDocsToUncategorized: number }>(apiBase, `folders/${encodeURIComponent(folder.id)}`, { method: 'DELETE' })
      notify(`已删除目录「${folder.name}」，${res.movedDocsToUncategorized} 份资料已移至「未分类」`)
      if (nav === `folder:${folder.id}`) setNav('all')
      await reloadAll()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err))
    }
  }

  const renameDocPrompt = async (doc: V14Doc) => {
    const title = window.prompt(`重命名资料「${doc.title}」：`, doc.title)
    if (!title?.trim() || title.trim() === doc.title) return
    try {
      await apiJson(apiBase, `documents/${encodeURIComponent(doc.id)}/rename`, { method: 'POST', body: JSON.stringify({ title: title.trim() }) })
      notify(`已重命名为「${title.trim()}」`)
      await reloadAll()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err))
    }
  }

  const archiveToggleDoc = async (doc: V14Doc) => {
    try {
      await apiJson(apiBase, doc.archived ? `documents/${encodeURIComponent(doc.id)}/unarchive` : `documents/${encodeURIComponent(doc.id)}/archive`, { method: 'POST' })
      notify(doc.archived ? `已取消归档「${doc.title}」` : `已归档「${doc.title}」，可在左侧「已归档」查看`)
      if (activeDoc?.id === doc.id) {
        setActiveDoc(undefined)
        closeRightPanel()
      }
      await reloadAll()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err))
    }
  }

  const deleteDocPermanent = async (doc: V14Doc) => {
    if (!window.confirm(`确定永久删除「${doc.title}」？\n删除后不可恢复，并会释放占用空间。`)) return
    try {
      await apiJson(apiBase, 'documents/batch-delete', { method: 'POST', body: JSON.stringify({ ids: [doc.id] }) })
      notify(`已永久删除「${doc.title}」`)
      if (activeDoc?.id === doc.id) {
        setActiveDoc(undefined)
        closeRightPanel()
      }
      setSelectedIds(prev => { const n = new Set(prev); n.delete(doc.id); return n })
      await reloadAll()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err))
    }
  }

  const submitMoveDocs = async () => {
    if (!moveModal) return
    try {
      await apiJson(apiBase, 'folders/move-docs', {
        method: 'POST',
        body: JSON.stringify({ ids: moveModal.ids, folderId: moveModal.targetFolderId }),
      })
      const targetName = moveModal.targetFolderId ? (folders.find(f => f.id === moveModal.targetFolderId)?.path || '目标文件夹') : '未分类'
      notify(`已将 ${moveModal.ids.length} 份资料移至「${targetName}」`)
      setMoveModal(undefined)
      setSelectedIds(new Set())
      await reloadAll()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err))
    }
  }

  const submitCreateFile = async () => {
    if (!createFileModal) return
    const title = createFileModal.title.trim()
    if (!title) { notify('请输入文件名称'); return }
    setCreateFileModal(m => (m ? { ...m, busy: true } : m))
    try {
      const { kind, folderId } = createFileModal
      if (kind === 'docx' || kind === 'xlsx' || kind === 'pptx') {
        const { fileName, bytes, mime } = buildOfficeTemplateFile(kind, title)
        const file = new File([new Uint8Array(bytes)], fileName, { type: mime })
        setCreateFileModal(undefined)
        await uploadQueue([file], folderId)
        return
      }
      const { fileTitle, body } = buildTextTemplate(kind, title)
      const ext = kind === 'html' ? '.html' : kind === 'txt' ? '.txt' : '.md'
      const finalName = fileTitle.toLowerCase().endsWith(ext) ? fileTitle : `${fileTitle}${ext}`
      const file = new File([body], finalName, { type: kind === 'html' ? 'text/html' : 'text/markdown' })
      setCreateFileModal(undefined)
      await uploadQueue([file], folderId)
    } catch (err) {
      notify(`新建失败：${err instanceof Error ? err.message : String(err)}`)
      setCreateFileModal(m => (m ? { ...m, busy: false } : m))
    }
  }

  const batchIds = useMemo(() => [...selectedIds], [selectedIds])
  const hasFilters = Boolean(query || sourceFilter || formatFilter || tagFilter || statusFilter)

  const handleBatchDownload = async () => {
    if (batchIds.length === 0) return
    const res = await fetch(`${apiBase}/documents/batch-download`, {
      method: 'POST',
      credentials: 'include',
      headers: { ...CLIENT_HEADERS, 'content-type': 'application/json' },
      body: JSON.stringify({ ids: batchIds }),
    })
    if (!res.ok) { notify('批量下载失败'); return }
    const blob = await res.blob()
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `dsh-materials-${new Date().toISOString().slice(0, 10)}.zip`
    a.click()
    URL.revokeObjectURL(url)
  }

  const fmt = activeDoc?.format.toLowerCase() ?? ''
  const isAudio = ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'opus', 'wma'].includes(fmt)
  const isVideo = ['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v'].includes(fmt)
  const isImage = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg'].includes(fmt)
  const isPdf = fmt === 'pdf'
  const isOffice = isOfficeFormat(fmt)
  const isHtml = fmt === 'html' || fmt === 'htm'
  const hasNativeFrame = isPdf || isOffice || isHtml
  const canSearchText = Boolean(activeDoc && !isAudio && !isVideo && (previewMode === 'text' || (!hasNativeFrame && !isImage) || activeDoc.isOcr))

  const renderedMd = useMemo(() => renderMarkdownHtml(previewText, docSearch, apiBase), [previewText, docSearch, apiBase])

  // 默认两栏全宽；点击资料或对话才展开右栏；全屏时右栏占满
  const gridCols = rightOpen
    ? (previewFullscreen
      ? '0px 0px minmax(0, 1fr)'
      : `${sidebarCollapsed ? '0px' : '228px'} minmax(0, 1fr) minmax(440px, 48%)`)
    : `${sidebarCollapsed ? '0px' : '228px'} minmax(0, 1fr)`

  return (
    <div className="dsh-v14-shell" onClick={() => { if (moreMenuOpen) setMoreMenuOpen(false); if (newMenuOpen) setNewMenuOpen(false); if (ctxMenu) setCtxMenu(undefined) }}>
      {toast && (
        <div className="dsh-v14-toast" role="status" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span>{toast.text}</span>
          {toast.actionLabel && toast.onAction && (
            <button
              type="button"
              style={{ border: 0, borderRadius: 6, background: 'rgba(255,255,255,0.2)', color: '#fff', padding: '2px 9px', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}
              onClick={() => { const fn = toast.onAction; setToast(undefined); fn?.() }}
            >
              {toast.actionLabel}
            </button>
          )}
        </div>
      )}

      {/* 顶栏 */}
      <header className="dsh-v14-topbar">
        <button type="button" className="dsh-v14-btn is-ghost is-sm" onClick={() => setSidebarCollapsed(v => !v)} title={sidebarCollapsed ? '展开目录' : '收起目录'}>
          {sidebarCollapsed ? '☰' : '◧'}
        </button>
        <div className="dsh-v14-brand">
          <span>资料库</span>
          <span style={{ fontSize: 11.5, fontWeight: 500, color: '#64748b', padding: '2px 8px', borderRadius: 99, background: 'rgba(15,23,42,0.05)' }}>
            {currentTitle}
          </span>
        </div>
        <div className="dsh-v14-topbar-right">
          <button type="button" className="dsh-v14-btn is-sm" onClick={props.onOpenWiki}>✦ Wiki 与图谱</button>
          <button type="button" className="dsh-v14-btn is-sm is-ghost" onClick={props.onExit}>旧版视图</button>
          <button
            type="button"
            className="dsh-v14-btn is-primary is-sm"
            onClick={() => { setRightTab('chat'); setRightOpen(true); setPreviewFullscreen(false) }}
          >
            💬 {activeDoc ? `对话 · ${activeDoc.title.slice(0, 10)}` : '对话'}
          </button>
        </div>
      </header>

      {/* 主体：默认两栏，点击后展开第三栏 */}
      <div className="dsh-v14-body" style={{ gridTemplateColumns: gridCols }}>
        {/* 左栏：目录树 */}
        {!sidebarCollapsed && !previewFullscreen && (
          <aside className="dsh-v14-sidebar">
            <div className="dsh-v14-sidebar-scroll">
              <button type="button" className={`dsh-v14-nav-item${nav === 'all' ? ' is-active' : ''}`} onClick={() => setNav('all')}>
                <span>📂</span><span>全部资料</span><span className="dsh-v14-nav-count">{summary.allCount}</span>
              </button>
              <button type="button" className={`dsh-v14-nav-item${nav === 'uncategorized' ? ' is-active' : ''}`} onClick={() => setNav('uncategorized')}>
                <span>📄</span><span>未分类</span><span className="dsh-v14-nav-count">{summary.uncategorizedCount}</span>
              </button>
              <button type="button" className={`dsh-v14-nav-item${isArchivedView ? ' is-active' : ''}`} onClick={() => setNav('archived')}>
                <span>📦</span><span>已归档</span><span className="dsh-v14-nav-count">{summary.archivedCount}</span>
              </button>

              <div className="dsh-v14-section-label">
                <span>文件夹（最多 3 级）</span>
                <button type="button" className="dsh-v14-micro-btn" title="新建一级文件夹" onClick={() => { void createFolderPrompt('') }}>＋</button>
              </div>
              {folders.length === 0 ? (
                <div style={{ padding: '8px 10px', fontSize: 12, color: '#94a3b8' }}>暂无文件夹，点击右上角 ＋ 新建</div>
              ) : folders.map(f => (
                <div
                  key={f.id}
                  className={`dsh-v14-folder-row${nav === `folder:${f.id}` ? ' is-active' : ''}`}
                  style={{ paddingLeft: (f.depth - 1) * 14 + 4 }}
                  onContextMenu={e => openCtxMenu(e, { kind: 'folder', folder: f })}
                >
                  <button type="button" className="dsh-v14-folder-btn" onClick={() => setNav(`folder:${f.id}`)}>
                    <span>📁</span>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>{f.name}</span>
                    <span className="dsh-v14-nav-count">{f.docCount}</span>
                  </button>
                  <div className="dsh-v14-folder-actions">
                    {f.depth < 3 && <button type="button" className="dsh-v14-micro-btn" title="新建子文件夹" onClick={() => { void createFolderPrompt(f.id) }}>+</button>}
                    <button type="button" className="dsh-v14-micro-btn" title="重命名文件夹" onClick={() => { void renameFolderPrompt(f) }}>✎</button>
                    <button type="button" className="dsh-v14-micro-btn" title="删除文件夹（资料移至未分类）" onClick={() => { void deleteFolderPrompt(f) }}>×</button>
                  </div>
                </div>
              ))}

              <div className="dsh-v14-section-label">
                <span>自定义标签</span>
                <button type="button" className="dsh-v14-micro-btn" title="新建标签" onClick={async () => {
                  const name = window.prompt('新建自定义标签（≤20 字）：')
                  if (!name?.trim()) return
                  try { await apiJson(apiBase, 'tags', { method: 'POST', body: JSON.stringify({ name: name.trim() }) }); await reloadAll() } catch (e) { notify(String(e)) }
                }}>＋</button>
              </div>
              <div className="dsh-v14-tags-wrap">
                {tags.length === 0 ? (
                  <span style={{ fontSize: 12, color: '#94a3b8', padding: '0 4px' }}>暂无标签</span>
                ) : tags.map(t => (
                  <button
                    key={t.id}
                    type="button"
                    className={`dsh-v14-tag-chip${tagFilter === t.name ? ' is-active' : ''}`}
                    title="点击按标签筛选；右键管理标签"
                    onClick={() => setTagFilter(cur => (cur === t.name ? '' : t.name))}
                    onContextMenu={e => openCtxMenu(e, { kind: 'tag', tag: t })}
                  >
                    <span>#{t.name}</span>
                    <span style={{ opacity: 0.65 }}>{t.docCount}</span>
                  </button>
                ))}
              </div>
            </div>

            {quota && (
              <div className="dsh-v14-sidebar-footer">
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5, color: '#64748b' }}>
                  <span>已用 {fmtBytes(quota.totalBytes)} / 20 GB</span>
                  <span>{Math.round(quota.usageRatio * 100)}%</span>
                </div>
                <div className="dsh-v14-quota-bar">
                  <div
                    className={`dsh-v14-quota-fill${quota.level !== 'normal' ? ` is-${quota.level}` : ''}`}
                    style={{ width: `${Math.max(2, Math.min(100, Math.round(quota.usageRatio * 100)))}%` }}
                  />
                </div>
              </div>
            )}
          </aside>
        )}

        {/* 中栏：资料列表 */}
        {!previewFullscreen && (
          <section
            className={`dsh-v14-center${!rightOpen ? ' is-no-right' : ''}${dragOver ? ' is-drag-over' : ''}`}
            onContextMenu={e => {
              const target = e.target
              if (target instanceof HTMLElement && target.closest('input, textarea, select')) return
              openCtxMenu(e, { kind: 'area' })
            }}
            onDragOver={e => { e.preventDefault(); if (!dragOver) setDragOver(true) }}
            onDragLeave={e => { if (e.currentTarget === e.target) setDragOver(false) }}
            onDrop={e => {
              e.preventDefault()
              setDragOver(false)
              const dropped = Array.from(e.dataTransfer.files)
              if (dropped.length === 0) return
              const targetFolder = activeFolderId === 'uncategorized' ? '' : activeFolderId
              void uploadQueue(dropped, targetFolder)
            }}
          >
            {dragOver && (
              <div className="dsh-v14-drop-mask">
                <div style={{ fontSize: 28 }}>⬆️</div>
                <div>松开鼠标上传至「{currentTitle}」</div>
              </div>
            )}

            {quota && quota.level !== 'normal' && (
              <div className={`dsh-v14-quota-banner is-${quota.level}`}>
                <span>
                  {quota.level === 'full'
                    ? '存储空间已满（20 GB），已停止接收新资料，但已入库资料仍可预览、下载、归档或永久删除。'
                    : quota.level === 'warn95'
                      ? `存储空间已使用 ${Math.round(quota.usageRatio * 100)}%，即将用尽，请及时清理大文件。`
                      : `存储空间已使用 ${Math.round(quota.usageRatio * 100)}%，建议按需清理或归档旧资料。`}
                </span>
              </div>
            )}

            <div className="dsh-v14-center-head">
              <div className="dsh-v14-toolbar-row">
                <input
                  type="search"
                  className="dsh-v14-search"
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                  placeholder={isArchivedView ? '在已归档资料中搜索…' : '搜索名称、自定义标签或正文内容…'}
                />
                {!isArchivedView && (
                  <>
                    <div style={{ position: 'relative' }} onClick={e => e.stopPropagation()}>
                      <button
                        type="button"
                        className="dsh-v14-btn is-primary"
                        disabled={quota?.level === 'full'}
                        onClick={() => { setNewMenuOpen(v => !v); setMoreMenuOpen(false) }}
                      >
                        ＋ 新建 ▾
                      </button>
                      {newMenuOpen && (
                        <div style={{ position: 'absolute', right: 0, top: 36, width: 186, background: 'var(--knowledge-surface-1, #fff)', border: '1px solid var(--knowledge-border, #e2e8f0)', borderRadius: 10, boxShadow: '0 10px 28px rgba(15,23,42,0.14)', padding: 6, zIndex: 55, display: 'flex', flexDirection: 'column', gap: 2 }}>
                          {NEW_FILE_KINDS.map(item => (
                            <button
                              key={item.kind}
                              type="button"
                              className="dsh-v14-btn is-ghost is-sm"
                              style={{ justifyContent: 'flex-start' }}
                              onClick={() => {
                                setNewMenuOpen(false)
                                setCreateFileModal({
                                  kind: item.kind,
                                  title: '',
                                  folderId: activeFolderId === 'uncategorized' ? '' : activeFolderId,
                                  busy: false,
                                })
                              }}
                            >
                              <span style={{ fontWeight: 700, minWidth: 22, color: formatBadge(item.kind).color }}>{formatBadge(item.kind).label}</span>
                              <span>{item.label}</span>
                            </button>
                          ))}
                          <div className="dsh-v14-ctx-sep" />
                          <button
                            type="button"
                            className="dsh-v14-btn is-ghost is-sm"
                            style={{ justifyContent: 'flex-start' }}
                            onClick={() => { setNewMenuOpen(false); void createFolderPrompt(activeFolderId && activeFolderId !== 'uncategorized' ? activeFolderId : '') }}
                          >
                            📁 新建文件夹
                          </button>
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      className="dsh-v14-btn"
                      disabled={quota?.level === 'full'}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      ↑ 上传
                    </button>
                    <button
                      type="button"
                      className="dsh-v14-btn"
                      disabled={quota?.level === 'full'}
                      onClick={async () => {
                        const url = window.prompt('粘贴 http(s) 网页链接：')
                        if (!url?.trim()) return
                        try { await apiJson(apiBase, 'web-clip', { method: 'POST', body: JSON.stringify({ url: url.trim() }) }); notify('已提交网页剪藏'); window.setTimeout(() => { void reloadAll() }, 1200) } catch (e) { notify(String(e)) }
                      }}
                    >
                      🔗 贴链接
                    </button>
                  </>
                )}
                <div style={{ position: 'relative' }} onClick={e => e.stopPropagation()}>
                  <button type="button" className="dsh-v14-btn" onClick={() => setMoreMenuOpen(v => !v)}>⋯</button>
                  {moreMenuOpen && (
                    <div style={{ position: 'absolute', right: 0, top: 36, width: 175, background: 'var(--knowledge-surface-1, #fff)', border: '1px solid var(--knowledge-border, #e2e8f0)', borderRadius: 10, boxShadow: '0 10px 28px rgba(15,23,42,0.14)', padding: 6, zIndex: 50, display: 'flex', flexDirection: 'column', gap: 2 }}>
                      <button type="button" className="dsh-v14-btn is-ghost is-sm" style={{ justifyContent: 'flex-start' }} onClick={async () => {
                        setMoreMenuOpen(false)
                        const content = window.prompt('输入对话沉淀内容（支持 Markdown）：')
                        if (!content?.trim()) return
                        try {
                          const r = await apiJson<{ message: string }>(apiBase, 'documents/from-chat', { method: 'POST', body: JSON.stringify({ mode: 'full_reply', content: content.trim(), folderId: activeFolderId === 'uncategorized' ? '' : activeFolderId }) })
                          notify(r.message); await reloadAll()
                        } catch (e) { notify(String(e)) }
                      }}>💬 对话沉淀入库</button>
                      <a className="dsh-v14-btn is-ghost is-sm" style={{ justifyContent: 'flex-start' }} href={`${apiBase}/documents/export?format=csv${isArchivedView ? '&archived=1' : ''}`} target="_blank" rel="noreferrer" onClick={() => setMoreMenuOpen(false)}>⬇ 导出清单 (CSV)</a>
                      <a className="dsh-v14-btn is-ghost is-sm" style={{ justifyContent: 'flex-start' }} href={`${apiBase}/documents/export?format=xlsx${isArchivedView ? '&archived=1' : ''}`} target="_blank" rel="noreferrer" onClick={() => setMoreMenuOpen(false)}>⬇ 导出清单 (XLSX)</a>
                    </div>
                  )}
                </div>
                <input ref={fileInputRef} type="file" multiple style={{ display: 'none' }} onChange={e => {
                  const list = e.target.files ? Array.from(e.target.files) : []
                  e.target.value = ''
                  const targetFolder = uploadTargetOverride !== undefined
                    ? uploadTargetOverride
                    : (activeFolderId === 'uncategorized' ? '' : activeFolderId)
                  setUploadTargetOverride(undefined)
                  if (list.length > 0) void uploadQueue(list, targetFolder)
                }} />
              </div>

              <div className="dsh-v14-toolbar-row">
                <select className="dsh-v14-select" value={sourceFilter} onChange={e => setSourceFilter(e.target.value)}>
                  <option value="">全部来源</option>
                  <option value="upload">本地上传</option>
                  <option value="generated">生成产物</option>
                  <option value="web_clip">网页剪藏</option>
                  <option value="chat_note">对话沉淀</option>
                </select>
                <select className="dsh-v14-select" value={formatFilter} onChange={e => setFormatFilter(e.target.value)}>
                  <option value="">全部格式</option>
                  {['pdf', 'docx', 'pptx', 'xlsx', 'md', 'html', 'png', 'mp3', 'mp4'].map(f => <option key={f} value={f}>{f.toUpperCase()}</option>)}
                </select>
                <select className="dsh-v14-select" value={statusFilter} onChange={e => setStatusFilter(e.target.value)}>
                  <option value="">全部状态</option>
                  <option value="ready">可用</option>
                  <option value="parsing">解析中</option>
                  <option value="failed">解析失败</option>
                </select>
                <select className="dsh-v14-select" value={`${sortBy}:${sortOrder}`} onChange={e => { const [b, o] = e.target.value.split(':'); setSortBy(b!); setSortOrder(o === 'asc' ? 'asc' : 'desc') }}>
                  <option value="updatedAt:desc">按更新时间 ↓</option>
                  <option value="title:asc">按名称 A-Z</option>
                  <option value="sizeBytes:desc">按文件大小 ↓</option>
                  <option value="createdAt:desc">按创建时间 ↓</option>
                </select>
                {hasFilters && (
                  <button type="button" className="dsh-v14-btn is-ghost is-sm" onClick={() => { setQuery(''); setSourceFilter(''); setFormatFilter(''); setTagFilter(''); setStatusFilter('') }}>
                    清空筛选
                  </button>
                )}
                <span style={{ marginLeft: 'auto', fontSize: 12, color: '#94a3b8' }}>
                  共 {docs.length} 项{!isArchivedView && quota ? ` · 已用 ${fmtBytes(quota.totalBytes)} / 20 GB` : ''}
                </span>
              </div>
            </div>

            {batchIds.length > 0 && (
              <div className="dsh-v14-batch-bar">
                <strong>已选 {batchIds.length} 项</strong>
                <button type="button" className="dsh-v14-btn is-sm" onClick={async () => {
                  const t = window.prompt('输入要添加的标签名（多个用逗号分隔）：')
                  if (!t?.trim()) return
                  await apiJson(apiBase, 'documents/batch-tags', { method: 'POST', body: JSON.stringify({ ids: batchIds, mode: 'add', tags: t.split(/[,，]/u).map(s => s.trim()).filter(Boolean) }) })
                  notify('批量打标签完成'); await reloadAll()
                }}>打标签</button>
                <button type="button" className="dsh-v14-btn is-sm" onClick={() => setMoveModal({ ids: batchIds, label: `已选 ${batchIds.length} 份资料`, targetFolderId: '' })}>移动到</button>
                <button type="button" className="dsh-v14-btn is-sm" onClick={() => { void handleBatchDownload() }}>打包下载</button>
                <button type="button" className="dsh-v14-btn is-sm" onClick={async () => {
                  await apiJson(apiBase, isArchivedView ? 'documents/batch-unarchive' : 'documents/batch-archive', { method: 'POST', body: JSON.stringify({ ids: batchIds }) })
                  setSelectedIds(new Set()); notify(isArchivedView ? '已批量取消归档' : '已批量归档'); await reloadAll()
                }}>{isArchivedView ? '取消归档' : '归档'}</button>
                <button type="button" className="dsh-v14-btn is-sm is-danger" onClick={async () => {
                  if (!window.confirm(`确定永久删除已选 ${batchIds.length} 份资料？\n删除后不可恢复！`)) return
                  await apiJson(apiBase, 'documents/batch-delete', { method: 'POST', body: JSON.stringify({ ids: batchIds }) })
                  setSelectedIds(new Set()); notify('已永久删除'); await reloadAll()
                }}>永久删除</button>
                <button type="button" className="dsh-v14-btn is-sm is-ghost" style={{ marginLeft: 'auto' }} onClick={() => setSelectedIds(new Set())}>取消选择</button>
              </div>
            )}

            <div className="dsh-v14-table-wrap">
              {loading && docs.length === 0 ? (
                <div className="dsh-v14-empty">正在加载资料列表…</div>
              ) : docs.length === 0 ? (
                <div className="dsh-v14-empty">
                  <div style={{ fontSize: 34 }}>{isArchivedView ? '📦' : '📂'}</div>
                  <div style={{ fontSize: 14, color: 'var(--knowledge-text-primary, #334155)', fontWeight: 600 }}>
                    {hasFilters ? '没有找到相关资料' : isArchivedView ? '暂无已归档资料' : '资料库暂无内容'}
                  </div>
                  <div style={{ fontSize: 12.5 }}>
                    {hasFilters
                      ? '可以尝试清空筛选条件、更换关键词或上传新资料'
                      : isArchivedView
                        ? '归档后的资料会保存在这里，不参与默认搜索和对话自动召回，随时可取消归档恢复'
                        : '拖拽文件到此处上传，或点击下方入口添加你的第一份资料'}
                  </div>
                  <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                    {hasFilters && (
                      <button type="button" className="dsh-v14-btn is-sm" onClick={() => { setQuery(''); setSourceFilter(''); setFormatFilter(''); setTagFilter(''); setStatusFilter('') }}>
                        清空筛选
                      </button>
                    )}
                    {!isArchivedView && (
                      <button type="button" className="dsh-v14-btn is-primary is-sm" onClick={() => fileInputRef.current?.click()}>
                        ＋ 上传资料
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <table className="dsh-v14-table">
                  <thead>
                    <tr>
                      <th style={{ width: 30 }}><input type="checkbox" checked={docs.length > 0 && batchIds.length === docs.length} onChange={() => setSelectedIds(batchIds.length === docs.length ? new Set() : new Set(docs.map(d => d.id)))} /></th>
                      <th>名称</th>
                      <th style={{ width: 86 }}>来源</th>
                      <th style={{ width: 82 }}>大小</th>
                      <th style={{ width: 78 }}>状态</th>
                      <th style={{ width: 96 }}>更新时间</th>
                      <th style={{ width: 228, textAlign: 'right' }}>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {docs.map(d => {
                      const badge = formatBadge(d.format)
                      const dotColor = d.parseStatus === 'ready' ? '#10b981' : d.parseStatus === 'failed' ? '#ef4444' : '#3b82f6'
                      return (
                        <tr
                          key={d.id}
                          className={`dsh-v14-row${rightOpen && activeDoc?.id === d.id ? ' is-active' : ''}`}
                          onClick={() => openPreview(d)}
                          onContextMenu={e => openCtxMenu(e, { kind: 'doc', doc: d })}
                        >
                          <td onClick={e => e.stopPropagation()}>
                            <input type="checkbox" checked={selectedIds.has(d.id)} onChange={() => setSelectedIds(prev => { const n = new Set(prev); if (n.has(d.id)) n.delete(d.id); else n.add(d.id); return n })} />
                          </td>
                          <td>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
                              <span className="dsh-v14-badge" style={{ background: badge.bg, color: badge.color }}>{badge.label}</span>
                              <div style={{ minWidth: 0, flex: 1 }}>
                                <div style={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                  {d.title}
                                  {d.suggestArchive && <span style={{ marginLeft: 6, fontSize: 10.5, padding: '1px 5px', borderRadius: 4, background: '#fef3c7', color: '#b45309' }}>可归档</span>}
                                </div>
                                <div style={{ fontSize: 11.5, color: '#94a3b8', marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                  {d.folderPath || '未分类'}
                                  {d.tags.length > 0 && ` · ${d.tags.slice(0, 3).map(t => `#${t}`).join(' ')}`}
                                </div>
                              </div>
                            </div>
                          </td>
                          <td><span className="dsh-v14-source-pill">{d.sourceLabel}</span></td>
                          <td style={{ fontSize: 12, color: '#64748b', fontVariantNumeric: 'tabular-nums' }}>{fmtBytes(d.sizeBytes)}</td>
                          <td title={d.parseError || undefined}>
                            <span className="dsh-v14-status">
                              <span className="dsh-v14-status-dot" style={{ background: dotColor }} />
                              {d.parseStatus === 'ready' ? '可用' : d.parseStatus === 'parsing' ? `${d.parseProgress}%` : d.parseStatus === 'failed' ? '解析失败' : '上传中'}
                            </span>
                          </td>
                          <td style={{ fontSize: 12, color: '#64748b' }}>{fmtRelativeTime(d.updatedAt)}</td>
                          <td style={{ textAlign: 'right' }} onClick={e => e.stopPropagation()}>
                            <div className="dsh-v14-row-actions">
                              <button type="button" className="dsh-v14-icon-btn" onClick={() => openPreview(d)}>预览</button>
                              {(isOfficeFormat(d.format) || ['md', 'txt', 'html', 'htm'].includes(d.format.toLowerCase())) && (
                                <button type="button" className="dsh-v14-icon-btn" onClick={() => startEditDoc(d)}>编辑</button>
                              )}
                              <button type="button" className="dsh-v14-icon-btn" onClick={() => { void renameDocPrompt(d) }}>重命名</button>
                              <button type="button" className="dsh-v14-icon-btn" onClick={() => setMoveModal({ ids: [d.id], label: `《${d.title}》`, targetFolderId: d.folderId })}>移动</button>
                              <a className="dsh-v14-icon-btn" href={`${apiBase}/docs/${encodeURIComponent(d.id)}/file?download=1`} target="_blank" rel="noreferrer">下载</a>
                              <button type="button" className="dsh-v14-icon-btn" onClick={() => { void archiveToggleDoc(d) }}>{d.archived ? '恢复' : '归档'}</button>
                              <button type="button" className="dsh-v14-icon-btn is-danger" onClick={() => { void deleteDocPermanent(d) }}>删除</button>
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </section>
        )}

        {/* 右栏：仅在点击资料或对话后滑出（单面板：预览 / 对话切换） */}
        {rightOpen && (
          <section className="dsh-v14-right">
            <div className="dsh-v14-right-head">
              <button type="button" className="dsh-v14-btn is-ghost is-sm" onClick={closeRightPanel} title="返回资料列表">
                ← 返回列表
              </button>
              <div className="dsh-v14-seg">
                <button type="button" className={rightTab === 'preview' ? 'is-active' : ''} onClick={() => setRightTab('preview')}>📄 资料预览</button>
                <button type="button" className={rightTab === 'chat' ? 'is-active' : ''} onClick={() => { setRightTab('chat'); setPreviewFullscreen(false) }}>💬 对话</button>
              </div>
              {activeDoc && rightTab === 'preview' && (
                <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                  {isOffice && props.onOpenEditor && (
                    <button type="button" className="dsh-v14-btn is-sm is-primary" onClick={() => props.onOpenEditor?.(activeDoc)}>✎ Univer 编辑</button>
                  )}
                  {!isOffice && !isPdf && !isAudio && !isVideo && !isImage && (
                    <>
                      <button
                        type="button"
                        className={`dsh-v14-btn is-sm${editingDoc ? ' is-primary' : ''}`}
                        onClick={() => {
                          if (editingDoc) {
                            setEditingDoc(false)
                          } else {
                            setEditDraft(previewText)
                            setPreviewMode('text')
                            setEditingDoc(true)
                          }
                        }}
                      >
                        {editingDoc ? '退出编辑' : '✎ 编辑'}
                      </button>
                      {props.onOpenEditor && (
                        <button type="button" className="dsh-v14-btn is-sm" onClick={() => props.onOpenEditor?.(activeDoc)} title="打开 BlockNote 富文本编辑器与修改树">
                          完整编辑器
                        </button>
                      )}
                    </>
                  )}
                  <a className="dsh-v14-btn is-sm" href={`${apiBase}/docs/${encodeURIComponent(activeDoc.id)}/file?download=1`} target="_blank" rel="noreferrer">下载</a>
                  <button type="button" className="dsh-v14-btn is-sm" onClick={() => { void renameDocPrompt(activeDoc) }}>重命名</button>
                  <button type="button" className="dsh-v14-btn is-sm" onClick={() => setMoveModal({ ids: [activeDoc.id], label: `《${activeDoc.title}》`, targetFolderId: activeDoc.folderId })}>移动</button>
                  <button type="button" className="dsh-v14-btn is-sm" onClick={() => { void archiveToggleDoc(activeDoc) }}>{activeDoc.archived ? '取消归档' : '归档'}</button>
                  <button type="button" className="dsh-v14-btn is-sm is-danger" onClick={() => { void deleteDocPermanent(activeDoc) }}>删除</button>
                  <button type="button" className="dsh-v14-btn is-sm" onClick={() => setPreviewFullscreen(v => !v)} title={previewFullscreen ? '退出全屏' : '全屏预览'}>
                    {previewFullscreen ? '⤡ 退出全屏' : '⤢ 全屏'}
                  </button>
                </div>
              )}
            </div>

            {rightTab === 'chat' ? (
              <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', position: 'relative' }}>
                <div style={{ padding: '7px 14px', background: 'rgba(79,70,229,0.06)', borderBottom: '1px solid var(--knowledge-border, #e2e8f0)', fontSize: 12, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  {activeDoc ? (
                    <>
                      <span>📎 已引用当前资料《<strong>{activeDoc.title}</strong>》</span>
                      <button type="button" className="dsh-v14-micro-btn" title="移除引用" onClick={() => setActiveDoc(undefined)}>×</button>
                    </>
                  ) : (
                    <span style={{ color: '#64748b' }}>选中对话文字可浮出「加入资料库」，或点右侧保存最新回答</span>
                  )}
                  <button
                    type="button"
                    className="dsh-v14-btn is-sm"
                    style={{ marginLeft: 'auto' }}
                    title="将当前对话中最新一条 AI 回答沉淀入资料库（自动命名、防重）"
                    onClick={() => {
                      const root = chatWrapRef.current
                      const sel = window.getSelection()?.toString().trim() ?? ''
                      if (sel.length >= 4 && root?.contains(window.getSelection()?.anchorNode ?? null)) {
                        void saveFromChat('selection', sel)
                        return
                      }
                      // 提取对话容器内最后一条回复文本
                      const nodes = root ? Array.from(root.querySelectorAll('[data-role="assistant"], .markdown-body, article, [class*="assistant"], [class*="message"]')) : []
                      const lastText = nodes.reverse().map(n => (n.textContent ?? '').trim()).find(t => t.length >= 8)
                      if (lastText) {
                        const msgKey = `chat:${lastText.slice(0, 64)}:${lastText.length}`
                        void saveFromChat('full_reply', lastText, msgKey)
                        return
                      }
                      const manual = window.prompt('未识别到回答气泡，可粘贴回答内容沉淀入资料库：')
                      if (manual?.trim()) void saveFromChat('full_reply', manual.trim())
                    }}
                  >
                    📥 加入资料库
                  </button>
                </div>
                <div
                  ref={chatWrapRef}
                  style={{ flex: 1, minHeight: 0, position: 'relative' }}
                  onMouseUp={() => {
                    const sel = window.getSelection()
                    const text = sel?.toString().trim() ?? ''
                    if (text.length >= 4 && sel && sel.rangeCount > 0 && chatWrapRef.current?.contains(sel.anchorNode)) {
                      const rect = sel.getRangeAt(0).getBoundingClientRect()
                      setChatSelectionPop({
                        text,
                        x: Math.min(Math.max(12, rect.left + rect.width / 2 - 70), window.innerWidth - 170),
                        y: Math.max(56, rect.top - 38),
                      })
                    } else if (chatSelectionPop) {
                      setChatSelectionPop(undefined)
                    }
                  }}
                >
                  {props.renderChatPane ? props.renderChatPane(activeDoc, chatSessionOverride) : (
                    <div className="dsh-v14-empty">点击左侧资料即可自动带入当前对话上下文</div>
                  )}
                </div>
                {chatSelectionPop && (
                  <button
                    type="button"
                    className="dsh-v14-btn is-primary is-sm"
                    style={{ position: 'fixed', left: chatSelectionPop.x, top: chatSelectionPop.y, zIndex: 1600, boxShadow: '0 6px 18px rgba(15,23,42,0.22)' }}
                    onMouseDown={e => e.preventDefault()}
                    onClick={() => { void saveFromChat('selection', chatSelectionPop.text) }}
                  >
                    📥 圈选加入资料库
                  </button>
                )}
              </div>
            ) : !activeDoc ? (
              <div className="dsh-v14-empty">
                <div style={{ fontSize: 34 }}>📄</div>
                <div>请从左侧列表点击一份资料进行预览</div>
              </div>
            ) : (
              <>
                {/* 预览视图工具栏（版式/正文切换、文内搜索、缩放、复制文字） */}
                <div className="dsh-v14-preview-toolbar">
                  <strong style={{ fontSize: 13, maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={activeDoc.title}>
                    {activeDoc.title}
                  </strong>
                  {hasNativeFrame && (
                    <div className="dsh-v14-seg" style={{ marginLeft: 4 }}>
                      <button type="button" className={previewMode === 'native' ? 'is-active' : ''} onClick={() => setPreviewMode('native')}>原件版式</button>
                      <button type="button" className={previewMode === 'text' ? 'is-active' : ''} onClick={() => setPreviewMode('text')}>提取正文</button>
                    </div>
                  )}
                  {canSearchText && (
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5, marginLeft: 'auto' }}>
                      <input
                        type="search"
                        value={docSearch}
                        onChange={e => setDocSearch(e.target.value)}
                        placeholder="文内搜索…"
                        style={{ height: 26, width: 136, padding: '0 8px', borderRadius: 6, border: '1px solid var(--knowledge-border, #cbd5e1)', fontSize: 12, background: 'var(--knowledge-surface-1, #fff)', color: 'inherit' }}
                      />
                      {docSearch.trim() && <span style={{ fontSize: 11.5, color: '#64748b' }}>{renderedMd.hits} 处</span>}
                    </div>
                  )}
                  {(isImage || (!hasNativeFrame && !isAudio && !isVideo) || previewMode === 'text') && (
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 3, marginLeft: canSearchText ? 4 : 'auto' }}>
                      <button type="button" className="dsh-v14-btn is-sm" onClick={() => setZoom(z => Math.max(60, z - 15))}>−</button>
                      <span style={{ fontSize: 11.5, minWidth: 38, textAlign: 'center', color: '#64748b' }}>{zoom}%</span>
                      <button type="button" className="dsh-v14-btn is-sm" onClick={() => setZoom(z => Math.min(200, z + 15))}>＋</button>
                      <button type="button" className="dsh-v14-btn is-sm is-ghost" onClick={() => setZoom(100)}>适应</button>
                    </div>
                  )}
                  {!isAudio && !isVideo && previewText && (
                    <button
                      type="button"
                      className="dsh-v14-btn is-sm"
                      onClick={() => {
                        void navigator.clipboard?.writeText(previewText)
                        notify('已复制正文文字')
                      }}
                    >
                      复制文字
                    </button>
                  )}
                </div>

                {/* 预览主视口 */}
                <div className="dsh-v14-preview-stage">
                  {/* 精简元信息条 */}
                  <div className="dsh-v14-info-strip">
                    <span>来源：<strong>{activeDoc.sourceLabel}</strong></span>
                    <span>格式：{activeDoc.format.toUpperCase()} · {fmtBytes(activeDoc.sizeBytes)}</span>
                    <span>目录：{activeDoc.folderPath || '未分类'}</span>
                    <span>被引用：<strong>{citations.length}</strong> 次</span>
                    {activeDoc.sourceSessionId && activeDoc.sourceSessionId !== 'manual-upload' && (
                      <button
                        type="button"
                        className="dsh-v14-btn is-sm is-ghost"
                        style={{ height: 22, padding: '0 7px', color: '#4f46e5' }}
                        onClick={() => {
                          setChatSessionOverride(activeDoc.sourceSessionId)
                          setRightTab('chat')
                          setPreviewFullscreen(false)
                        }}
                      >
                        🔗 回到来源对话
                      </button>
                    )}
                    {activeDoc.isOcr && (
                      <span style={{ padding: '1px 6px', borderRadius: 4, background: activeDoc.ocrQuality === 'low' ? '#fef2f2' : '#eef2ff', color: activeDoc.ocrQuality === 'low' ? '#dc2626' : '#4338ca' }}>
                        文字识别 · {activeDoc.ocrQuality === 'high' ? '高' : activeDoc.ocrQuality === 'low' ? '低（建议核对）' : '中'}
                      </span>
                    )}
                    {activeDoc.parseStatus === 'failed' && (
                      <button
                        type="button"
                        className="dsh-v14-btn is-sm is-primary"
                        style={{ marginLeft: 'auto' }}
                        onClick={async () => { await apiJson(apiBase, `docs/${encodeURIComponent(activeDoc.id)}/reparse`, { method: 'POST' }); notify('已重新解析'); await reloadAll() }}
                      >
                        重试解析
                      </button>
                    )}
                  </div>

                  {/* 1. Office 原件版式预览（Word/PPT/Excel → Blob PDF） */}
                  {isOffice && previewMode === 'native' && (
                    previewBlobUrl ? (
                      <div className="dsh-v14-preview-frame-wrap">
                        <iframe title={`${activeDoc.title} - Office 预览`} src={previewBlobUrl} />
                      </div>
                    ) : previewBlobError ? (
                      <div className="dsh-v14-preview-box" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 10 }}>
                        <div style={{ color: '#dc2626', fontSize: 13 }}>Office 原件版式预览暂不可用：{previewBlobError}</div>
                        <div style={{ display: 'flex', gap: 8 }}>
                          <button type="button" className="dsh-v14-btn is-sm is-primary" onClick={() => setPreviewMode('text')}>查看提取正文</button>
                          <a className="dsh-v14-btn is-sm" href={`${apiBase}/docs/${encodeURIComponent(activeDoc.id)}/file?download=1`} target="_blank" rel="noreferrer">⬇ 下载原件</a>
                        </div>
                      </div>
                    ) : (
                      <div className="dsh-v14-preview-box" style={{ padding: 48, textAlign: 'center', color: '#64748b' }}>
                        正在渲染 Office 版式预览（首次打开 PPT/Word 需数秒）…
                      </div>
                    )
                  )}

                  {/* 2. PDF 原件预览（Blob URL） */}
                  {isPdf && previewMode === 'native' && (
                    previewBlobUrl ? (
                      <div className="dsh-v14-preview-frame-wrap">
                        <iframe title={`${activeDoc.title} - PDF 预览`} src={previewBlobUrl} />
                      </div>
                    ) : previewBlobError ? (
                      <div className="dsh-v14-preview-box" style={{ padding: 18, color: '#dc2626' }}>PDF 加载失败：{previewBlobError}</div>
                    ) : (
                      <div className="dsh-v14-preview-box" style={{ padding: 48, textAlign: 'center', color: '#64748b' }}>正在加载 PDF 原件…</div>
                    )
                  )}

                  {/* 3. HTML 网页预览（srcDoc） */}
                  {isHtml && previewMode === 'native' && (
                    previewHtmlDoc !== undefined ? (
                      <div className="dsh-v14-preview-frame-wrap">
                        <iframe title={`${activeDoc.title} - HTML 预览`} sandbox="allow-same-origin allow-scripts" srcDoc={previewHtmlDoc} />
                      </div>
                    ) : previewBlobError ? (
                      <div className="dsh-v14-preview-box" style={{ padding: 18, color: '#dc2626' }}>HTML 加载失败：{previewBlobError}</div>
                    ) : (
                      <div className="dsh-v14-preview-box" style={{ padding: 48, textAlign: 'center', color: '#64748b' }}>正在加载网页预览…</div>
                    )
                  )}

                  {/* 4. 图片预览 + 缩放（Blob URL） */}
                  {isImage && (
                    <div className="dsh-v14-preview-box" style={{ padding: 16, textAlign: 'center', background: 'var(--knowledge-surface-2, #f8fafc)', overflow: 'auto' }}>
                      {previewBlobUrl ? (
                        <img
                          src={previewBlobUrl}
                          alt={activeDoc.title}
                          style={{ maxWidth: `${zoom}%`, maxHeight: zoom > 100 ? 'none' : 440, objectFit: 'contain', borderRadius: 6, transition: 'max-width 0.15s ease' }}
                        />
                      ) : previewBlobError ? (
                        <div style={{ color: '#dc2626' }}>图片加载失败：{previewBlobError}</div>
                      ) : (
                        <div style={{ padding: 30, color: '#64748b' }}>正在加载图片…</div>
                      )}
                    </div>
                  )}

                  {/* 5. 音频 / 视频播放预览（HTTP Range 206） */}
                  {isAudio && (
                    <div className="dsh-v14-preview-box" style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 10 }}>
                      <audio controls src={`${apiBase}/docs/${encodeURIComponent(activeDoc.id)}/file`} style={{ width: '100%' }} />
                      <div style={{ fontSize: 12, color: '#94a3b8' }}>音视频本期仅支持在线存储与拖动播放预览，不生成文字稿。</div>
                    </div>
                  )}
                  {isVideo && (
                    <div className="dsh-v14-preview-box" style={{ display: 'flex', flexDirection: 'column' }}>
                      <video controls src={`${apiBase}/docs/${encodeURIComponent(activeDoc.id)}/file`} style={{ width: '100%', maxHeight: 460, display: 'block', background: '#000' }} />
                      <div style={{ padding: '8px 14px', fontSize: 12, color: '#94a3b8' }}>音视频本期仅支持在线存储与拖动播放预览，不生成文字稿。</div>
                    </div>
                  )}

                  {/* 6. 富文本 Markdown / 对话沉淀 / 网页剪藏 / 提取正文 + 源码切换 + OCR 更正 */}
                  {!isAudio && !isVideo && (!hasNativeFrame || previewMode === 'text') && (
                    <div className="dsh-v14-preview-box" style={{ padding: 18 }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10, gap: 8 }}>
                        <strong style={{ fontSize: 12.5, color: '#64748b' }}>
                          {isImage ? '图片识别文字（OCR）' : hasNativeFrame ? '提取正文（支持文内搜索与复制）' : '正文预览'}
                        </strong>
                        <div style={{ display: 'flex', gap: 6 }}>
                          {!editingOcr && (
                            <button type="button" className="dsh-v14-btn is-sm is-ghost" onClick={() => setMdSourceMode(v => !v)}>
                              {mdSourceMode ? '富文本视图' : '源码视图'}
                            </button>
                          )}
                          <button type="button" className="dsh-v14-btn is-sm" onClick={() => setEditingOcr(v => !v)}>
                            {editingOcr ? '取消更正' : '更正识别文字'}
                          </button>
                        </div>
                      </div>
                      {editingDoc ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                          <textarea
                            rows={18}
                            value={editDraft}
                            onChange={e => setEditDraft(e.target.value)}
                            onKeyDown={e => {
                              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                                e.preventDefault()
                                void saveEditedDoc()
                              }
                            }}
                            style={{ width: '100%', padding: 12, borderRadius: 8, border: '1px solid var(--knowledge-border, #cbd5e1)', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 13, lineHeight: 1.65, background: 'var(--knowledge-surface-1, #fff)', color: 'inherit', resize: 'vertical' }}
                          />
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                            <span style={{ fontSize: 11.5, color: '#94a3b8' }}>按 Ctrl+S 快捷保存（当前版本 v{docVersion}，保存后自动记录到修改树）</span>
                            <div style={{ display: 'flex', gap: 8 }}>
                              <button type="button" className="dsh-v14-btn is-sm" disabled={savingDoc} onClick={() => setEditingDoc(false)}>取消</button>
                              <button type="button" className="dsh-v14-btn is-sm is-primary" disabled={savingDoc} onClick={() => { void saveEditedDoc() }}>
                                {savingDoc ? '保存中…' : '保存修改'}
                              </button>
                            </div>
                          </div>
                        </div>
                      ) : editingOcr ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                          <textarea
                            rows={10}
                            value={ocrDraft}
                            onChange={e => setOcrDraft(e.target.value)}
                            style={{ width: '100%', padding: 10, borderRadius: 8, border: '1px solid var(--knowledge-border, #cbd5e1)', fontFamily: 'inherit', fontSize: 13, background: 'var(--knowledge-surface-1, #fff)', color: 'inherit' }}
                          />
                          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                            <button type="button" className="dsh-v14-btn is-sm" onClick={() => setEditingOcr(false)}>取消</button>
                            <button type="button" className="dsh-v14-btn is-sm is-primary" onClick={async () => {
                              await apiJson(apiBase, `docs/${encodeURIComponent(activeDoc.id)}/ocr-text`, { method: 'PUT', body: JSON.stringify({ text: ocrDraft }) })
                              setPreviewText(ocrDraft); setEditingOcr(false); notify('已保存更正并重建索引'); await reloadAll()
                            }}>保存更正并重建索引</button>
                          </div>
                        </div>
                      ) : previewLoading ? (
                        <div style={{ color: '#94a3b8', fontSize: 12.5, padding: '20px 0' }}>正在读取正文内容…</div>
                      ) : previewText ? (
                        mdSourceMode ? (
                          <pre style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: `${Math.round(12.5 * (zoom / 100))}px`, lineHeight: 1.65, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', color: 'var(--knowledge-text-primary, #1e293b)' }}>
                            {previewText}
                          </pre>
                        ) : (
                          <div
                            className="dsh-v14-md-view"
                            style={{ fontSize: `${Math.round(13.5 * (zoom / 100))}px` }}
                            dangerouslySetInnerHTML={{ __html: renderedMd.html }}
                          />
                        )
                      ) : (
                        <div style={{ color: '#94a3b8', fontSize: 12.5 }}>（暂无可展示文本内容）</div>
                      )}
                    </div>
                  )}

                  {/* 折叠详情区：资料信息 / 引用反查 / 180 天操作记录 */}
                  <details className="dsh-v14-accordion">
                    <summary>资料详细信息</summary>
                    <div className="dsh-v14-meta-grid" style={{ marginTop: 10 }}>
                      <span>原文件名：{activeDoc.originalFilename || activeDoc.title}</span>
                      <span>目录位置：{activeDoc.folderPath || '未分类'}</span>
                      <span>更新时间：{activeDoc.updatedAt.slice(0, 16).replace('T', ' ')}</span>
                      <span>更新人：{activeDoc.updatedBy}</span>
                      <span>字数 / 页数：{activeDoc.pageCount ? `${activeDoc.pageCount} 页` : activeDoc.charCount ? `${activeDoc.charCount} 字` : '—'}</span>
                      <span>标签：{activeDoc.tags.length > 0 ? activeDoc.tags.map(t => `#${t}`).join(' ') : '无'}</span>
                      <span>状态：{activeDoc.parseStatus === 'ready' ? '可用' : activeDoc.parseStatus}{activeDoc.parseError ? `（${activeDoc.parseError}）` : ''}</span>
                    </div>
                    <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--knowledge-border, #eef0f3)', fontSize: 12, color: 'var(--knowledge-text-secondary, #475569)', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <span style={{ fontWeight: 600, flexShrink: 0 }}>文件位置：</span>
                      <code style={{ flex: '1 1 200px', wordBreak: 'break-all', fontSize: 11.5, padding: '2px 6px', borderRadius: 5, background: 'var(--knowledge-surface-2, #f1f5f9)' }}>
                        {activeDoc.filePath || '仅存储在数据库（纯文本 / 对话沉淀 / 网页剪藏）'}
                      </code>
                      {activeDoc.filePath && (
                        <>
                          <button type="button" className="dsh-v14-btn is-sm" onClick={() => { void navigator.clipboard?.writeText(activeDoc.filePath!); notify('已复制文件路径') }}>复制路径</button>
                          <button type="button" className="dsh-v14-btn is-sm" onClick={async () => {
                            try { await apiJson(apiBase, `documents/${encodeURIComponent(activeDoc.id)}/reveal`, { method: 'POST' }) } catch (err) { notify(err instanceof Error ? err.message : String(err)) }
                          }}>定位文件</button>
                        </>
                      )}
                    </div>
                  </details>

                  <details className="dsh-v14-accordion">
                    <summary>引用反查（被引用 {citations.length} 次）</summary>
                    <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {citations.length === 0 ? <div style={{ fontSize: 12, color: '#94a3b8' }}>暂无对话引用记录</div> : citations.map(c => (
                        <div key={c.id} style={{ fontSize: 12, padding: '6px 8px', borderRadius: 6, background: 'var(--knowledge-surface-2, #f8fafc)' }}>
                          <span style={{ fontWeight: 600, color: c.status === 'valid' ? '#059669' : '#d97706' }}>
                            [{c.status === 'valid' ? '有效' : c.status === 'updated' ? '相关资料已更新' : '相关资料已删除'}]
                          </span>{' '}
                          {c.createdAt.slice(0, 16).replace('T', ' ')} · {c.quoteSnapshot.slice(0, 90)}
                        </div>
                      ))}
                    </div>
                  </details>

                  <details className="dsh-v14-accordion">
                    <summary>操作记录（保留 180 天 · 共 {auditLogs.length} 条）</summary>
                    <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 5 }}>
                      {auditLogs.length === 0 ? <div style={{ fontSize: 12, color: '#94a3b8' }}>暂无操作记录</div> : auditLogs.map(log => (
                        <div key={log.id} style={{ fontSize: 12, color: '#475569', display: 'flex', justifyContent: 'space-between' }}>
                          <span>{log.actor} · <strong>{log.action}</strong></span>
                          <span style={{ color: '#94a3b8' }}>{log.createdAt.slice(0, 16).replace('T', ' ')}</span>
                        </div>
                      ))}
                    </div>
                  </details>
                </div>
              </>
            )}
          </section>
        )}
      </div>

      {/* 右键菜单（文件 / 文件夹 / 标签 / 空白区域） */}
      {ctxMenu && (
        <div
          className="dsh-v14-ctx-menu"
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          onClick={e => e.stopPropagation()}
          onContextMenu={e => e.preventDefault()}
        >
          {ctxMenu.kind === 'doc' && (
            <>
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { const d = ctxMenu.doc; setCtxMenu(undefined); openPreview(d) }}>📄 预览资料</button>
              {(isOfficeFormat(ctxMenu.doc.format) || ['md', 'txt', 'html', 'htm'].includes(ctxMenu.doc.format.toLowerCase())) && (
                <button type="button" className="dsh-v14-ctx-item" onClick={() => { const d = ctxMenu.doc; setCtxMenu(undefined); startEditDoc(d) }}>
                  {isOfficeFormat(ctxMenu.doc.format) ? '✎ Univer 在线编辑' : '✎ 在线编辑'}
                </button>
              )}
              {props.onOpenEditor && !isOfficeFormat(ctxMenu.doc.format) && ['md', 'txt', 'html', 'htm'].includes(ctxMenu.doc.format.toLowerCase()) && (
                <button type="button" className="dsh-v14-ctx-item" onClick={() => { const d = ctxMenu.doc; setCtxMenu(undefined); props.onOpenEditor?.(d) }}>📝 在完整编辑器打开（BlockNote / 修改树）</button>
              )}
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { const d = ctxMenu.doc; setCtxMenu(undefined); setActiveDoc(d); setRightTab('chat'); setRightOpen(true); setPreviewFullscreen(false) }}>💬 围绕此资料对话</button>
              <div className="dsh-v14-ctx-sep" />
              <button type="button" className="dsh-v14-ctx-item" onClick={async () => {
                const d = ctxMenu.doc; setCtxMenu(undefined)
                const raw = window.prompt(`设置「${d.title}」的标签（逗号分隔，最多 10 个）：`, d.tags.join(', '))
                if (raw === null) return
                try {
                  await apiJson(apiBase, 'documents/batch-tags', { method: 'POST', body: JSON.stringify({ ids: [d.id], mode: 'set', tags: raw.split(/[,，]/u).map(s => s.trim()).filter(Boolean) }) })
                  notify('标签已更新'); await reloadAll()
                } catch (err) { notify(String(err)) }
              }}>🏷 管理标签</button>
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { const d = ctxMenu.doc; setCtxMenu(undefined); void renameDocPrompt(d) }}>✎ 重命名</button>
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { const d = ctxMenu.doc; setCtxMenu(undefined); setMoveModal({ ids: [d.id], label: `《${d.title}》`, targetFolderId: d.folderId }) }}>📁 移动到文件夹…</button>
              <a className="dsh-v14-ctx-item" href={`${apiBase}/docs/${encodeURIComponent(ctxMenu.doc.id)}/file?download=1`} target="_blank" rel="noreferrer" onClick={() => setCtxMenu(undefined)}>⬇ 下载原件</a>
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { const d = ctxMenu.doc; setCtxMenu(undefined); void archiveToggleDoc(d) }}>
                {ctxMenu.doc.archived ? '↩ 取消归档（恢复）' : '📦 归档'}
              </button>
              <div className="dsh-v14-ctx-sep" />
              <button type="button" className="dsh-v14-ctx-item is-danger" onClick={() => { const d = ctxMenu.doc; setCtxMenu(undefined); void deleteDocPermanent(d) }}>🗑 永久删除</button>
            </>
          )}
          {ctxMenu.kind === 'folder' && (
            <>
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { const f = ctxMenu.folder; setCtxMenu(undefined); setCreateFileModal({ kind: 'md', title: '', folderId: f.id, busy: false }) }}>＋ 在此新建文件…</button>
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { const f = ctxMenu.folder; setCtxMenu(undefined); setUploadTargetOverride(f.id); fileInputRef.current?.click() }}>📤 上传文件到此文件夹</button>
              {ctxMenu.folder.depth < 3 && (
                <button type="button" className="dsh-v14-ctx-item" onClick={() => { const f = ctxMenu.folder; setCtxMenu(undefined); void createFolderPrompt(f.id) }}>📁 新建子文件夹</button>
              )}
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { const f = ctxMenu.folder; setCtxMenu(undefined); void renameFolderPrompt(f) }}>✎ 重命名文件夹</button>
              <div className="dsh-v14-ctx-sep" />
              <button type="button" className="dsh-v14-ctx-item is-danger" onClick={() => { const f = ctxMenu.folder; setCtxMenu(undefined); void deleteFolderPrompt(f) }}>🗑 删除文件夹</button>
            </>
          )}
          {ctxMenu.kind === 'tag' && (
            <>
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { const t = ctxMenu.tag; setCtxMenu(undefined); setTagFilter(cur => (cur === t.name ? '' : t.name)) }}>🔍 按此标签筛选</button>
              <button type="button" className="dsh-v14-ctx-item" onClick={async () => {
                const t = ctxMenu.tag; setCtxMenu(undefined)
                const name = window.prompt(`重命名标签「#${t.name}」：`, t.name)
                if (!name?.trim() || name.trim() === t.name) return
                try { await apiJson(apiBase, `tags/${encodeURIComponent(t.id)}`, { method: 'PATCH', body: JSON.stringify({ name: name.trim() }) }); if (tagFilter === t.name) setTagFilter(name.trim()); await reloadAll() } catch (err) { notify(String(err)) }
              }}>✎ 重命名标签</button>
              <div className="dsh-v14-ctx-sep" />
              <button type="button" className="dsh-v14-ctx-item is-danger" onClick={async () => {
                const t = ctxMenu.tag; setCtxMenu(undefined)
                if (!window.confirm(`删除标签「#${t.name}」？（仅解除关联，不删除资料）`)) return
                try { await apiJson(apiBase, `tags/${encodeURIComponent(t.id)}`, { method: 'DELETE' }); if (tagFilter === t.name) setTagFilter(''); await reloadAll() } catch (err) { notify(String(err)) }
              }}>🗑 删除标签</button>
            </>
          )}
          {ctxMenu.kind === 'area' && (
            <>
              {!isArchivedView && (
                <>
                  <button type="button" className="dsh-v14-ctx-item" onClick={() => { setCtxMenu(undefined); setCreateFileModal({ kind: 'md', title: '', folderId: activeFolderId === 'uncategorized' ? '' : activeFolderId, busy: false }) }}>＋ 新建文件（MD / Word / Excel / PPT / HTML）…</button>
                  <button type="button" className="dsh-v14-ctx-item" onClick={() => { setCtxMenu(undefined); setUploadTargetOverride(undefined); fileInputRef.current?.click() }}>📤 上传文件到当前目录</button>
                  <button type="button" className="dsh-v14-ctx-item" onClick={async () => {
                    setCtxMenu(undefined)
                    const url = window.prompt('粘贴 http(s) 网页链接：')
                    if (!url?.trim()) return
                    try { await apiJson(apiBase, 'web-clip', { method: 'POST', body: JSON.stringify({ url: url.trim() }) }); notify('已提交网页剪藏'); window.setTimeout(() => { void reloadAll() }, 1200) } catch (err) { notify(String(err)) }
                  }}>🔗 贴链接（网页剪藏）</button>
                  <button type="button" className="dsh-v14-ctx-item" onClick={() => { setCtxMenu(undefined); void createFolderPrompt(activeFolderId && activeFolderId !== 'uncategorized' ? activeFolderId : '') }}>📁 新建文件夹</button>
                  <button type="button" className="dsh-v14-ctx-item" onClick={async () => {
                    setCtxMenu(undefined)
                    const content = window.prompt('输入对话沉淀内容（支持 Markdown）：')
                    if (!content?.trim()) return
                    try {
                      const r = await apiJson<{ message: string }>(apiBase, 'documents/from-chat', { method: 'POST', body: JSON.stringify({ mode: 'full_reply', content: content.trim(), folderId: activeFolderId === 'uncategorized' ? '' : activeFolderId }) })
                      notify(r.message); await reloadAll()
                    } catch (err) { notify(String(err)) }
                  }}>💬 对话沉淀入库</button>
                  <div className="dsh-v14-ctx-sep" />
                </>
              )}
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { setCtxMenu(undefined); void reloadAll() }}>🔄 刷新列表</button>
            </>
          )}
        </div>
      )}

      {/* 新建文件弹窗（Markdown / Word / Excel / PPT / HTML / TXT） */}
      {createFileModal && (
        <div className="dsh-v14-modal-mask" onMouseDown={() => { if (!createFileModal.busy) setCreateFileModal(undefined) }}>
          <div className="dsh-v14-modal" onMouseDown={e => e.stopPropagation()}>
            <div style={{ fontSize: 15, fontWeight: 700 }}>新建文件</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 6 }}>
              {NEW_FILE_KINDS.map(item => (
                <button
                  key={item.kind}
                  type="button"
                  className={`dsh-v14-btn is-sm${createFileModal.kind === item.kind ? ' is-primary' : ''}`}
                  style={{ justifyContent: 'center' }}
                  onClick={() => setCreateFileModal(m => (m ? { ...m, kind: item.kind } : m))}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <input
              type="text"
              autoFocus
              className="dsh-v14-search"
              style={{ flex: 'none', width: '100%' }}
              value={createFileModal.title}
              onChange={e => setCreateFileModal(m => (m ? { ...m, title: e.target.value } : m))}
              onKeyDown={e => { if (e.key === 'Enter') void submitCreateFile() }}
              placeholder={`输入文件名称（如：项目周报）`}
            />
            <div style={{ fontSize: 12, color: '#64748b' }}>
              保存位置：<strong>{createFileModal.folderId ? (folders.find(f => f.id === createFileModal.folderId)?.path || '当前文件夹') : '未分类'}</strong>
            </div>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button type="button" className="dsh-v14-btn" disabled={createFileModal.busy} onClick={() => setCreateFileModal(undefined)}>取消</button>
              <button type="button" className="dsh-v14-btn is-primary" disabled={createFileModal.busy} onClick={() => { void submitCreateFile() }}>
                {createFileModal.busy ? '创建中…' : '创建'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 移动到文件夹弹窗 */}
      {moveModal && (
        <div className="dsh-v14-modal-mask" onMouseDown={() => setMoveModal(undefined)}>
          <div className="dsh-v14-modal" onMouseDown={e => e.stopPropagation()}>
            <div style={{ fontSize: 15, fontWeight: 700 }}>移动到文件夹</div>
            <div style={{ fontSize: 12.5, color: '#64748b' }}>将 {moveModal.label} 移动至：</div>
            <div className="dsh-v14-folder-pick">
              <button
                type="button"
                className={moveModal.targetFolderId === '' ? 'is-selected' : ''}
                onClick={() => setMoveModal(m => (m ? { ...m, targetFolderId: '' } : m))}
              >
                📄 未分类
              </button>
              {folders.map(f => (
                <button
                  key={f.id}
                  type="button"
                  className={moveModal.targetFolderId === f.id ? 'is-selected' : ''}
                  style={{ paddingLeft: (f.depth - 1) * 18 + 10 }}
                  onClick={() => setMoveModal(m => (m ? { ...m, targetFolderId: f.id } : m))}
                >
                  📁 {f.name}
                </button>
              ))}
            </div>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button type="button" className="dsh-v14-btn" onClick={() => setMoveModal(undefined)}>取消</button>
              <button type="button" className="dsh-v14-btn is-primary" onClick={() => { void submitMoveDocs() }}>确定移动</button>
            </div>
          </div>
        </div>
      )}

      {/* 同名冲突三选一弹窗（支持批量同样处理） */}
      {conflictModal && (
        <div className="dsh-v14-modal-mask" onMouseDown={() => setConflictModal(undefined)}>
          <div className="dsh-v14-modal" onMouseDown={e => e.stopPropagation()}>
            <div style={{ fontSize: 15, fontWeight: 700 }}>已存在同名资料</div>
            <p style={{ margin: 0, color: '#475569', lineHeight: 1.5 }}>{conflictModal.message}</p>
            <div style={{ fontSize: 12, padding: '8px 10px', borderRadius: 8, background: 'var(--knowledge-surface-2, #f8fafc)', color: '#64748b' }}>
              选择「保留两份」将自动命名为：<strong>{conflictModal.suggestedName}</strong>
            </div>
            {conflictModal.remaining.length > 0 && (
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: '#475569', cursor: 'pointer' }}>
                <input type="checkbox" checked={applyAllConflict} onChange={e => setApplyAllConflict(e.target.checked)} />
                其余 {conflictModal.remaining.length} 个文件遇同名时同样处理
              </label>
            )}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 4 }}>
              <button type="button" className="dsh-v14-btn" onClick={() => {
                const m = conflictModal; const all = applyAllConflict; setConflictModal(undefined)
                if (m.remaining.length > 0 && !all) void uploadQueue(m.remaining, m.folderId)
              }}>跳过此文件</button>
              <button type="button" className="dsh-v14-btn" onClick={() => {
                const m = conflictModal; const all = applyAllConflict; setConflictModal(undefined)
                void uploadQueue([m.file], m.folderId, 'keep_both').then(() => {
                  if (m.remaining.length > 0) void uploadQueue(m.remaining, m.folderId, all ? 'keep_both' : undefined)
                })
              }}>保留两份</button>
              <button type="button" className="dsh-v14-btn is-primary" onClick={() => {
                const m = conflictModal; const all = applyAllConflict; setConflictModal(undefined)
                void uploadQueue([m.file], m.folderId, 'replace').then(() => {
                  if (m.remaining.length > 0) void uploadQueue(m.remaining, m.folderId, all ? 'replace' : undefined)
                })
              }}>替换原文件</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
