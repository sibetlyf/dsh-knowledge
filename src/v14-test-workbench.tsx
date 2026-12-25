/**
 * DSH 资料库 v1.4 工作台 —— 严格对齐 interact.html 原型与《资料库需求文档 v1.4》：
 * - 左栏（#library，可拖拽调宽）：资料库标题 + 蓝渐变「+ 添加」、搜索与工具栏、3 级可折叠文件夹树 + 未分类 + 已归档、批量多选、拖拽移动与拖拽上传、20GB 容量条
 * - 中栏（#preview，纸面底色）：全格式在线预览（PDF / Office 版式 PDF / HTML / 图片缩放+OCR 更正 / 音视频 Range 206 / 富文本 Markdown + 在线编辑）、浮动文内查找与底部缩放 Dock、资料详细信息弹窗（含文件位置/定位/引用反查/180 天操作日志）
 * - 右栏（#chat，可拖拽调宽与收起）：原生 DSH 对话、自动引用当前资料、整条回答与圈选文字一键沉淀入库
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react'
import {
  Archive, ArchiveRestore, ArrowUpDown, CheckSquare, ChevronDown, ChevronRight, CloudUpload,
  Copy, Download, Edit3, ExternalLink, FilePlus2, FileText, Filter, Folder, FolderInput,
  FolderPlus, Info, Link2, MessageSquare, MoreHorizontal, PanelRightClose, PanelRightOpen,
  Plus, RefreshCw, Search, Sparkles, Tag, Trash2, Upload, X, ZoomIn, ZoomOut,
} from 'lucide-react'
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
  if (diffMin < 60) return `${diffMin}分钟前`
  const diffH = Math.floor(diffMin / 60)
  if (diffH < 24) return `${diffH}小时前`
  const diffD = Math.floor(diffH / 24)
  if (diffD < 30) return `${diffD}天前`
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

function renderMarkdownHtml(source: string, searchKeyword: string, apiBase = ''): { html: string; hits: number } {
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
      flushLists(); flushTable()
      if (!inCode) { inCode = true; codeLines = [] }
      else { out.push(`<pre><code>${highlightInline(escapeHtml(codeLines.join('\n')), searchKeyword)}</code></pre>`); inCode = false; codeLines = [] }
      continue
    }
    if (inCode) { codeLines.push(raw); continue }
    const trimmed = raw.trim()
    if (trimmed.startsWith('|') && trimmed.endsWith('|') && trimmed.includes('|')) {
      flushLists(); tableRows.push(trimmed.slice(1, -1).split('|').map(c => c.trim())); continue
    }
    flushTable()
    if (!trimmed) { flushLists(); continue }
    if (/^(?:-{3,}|\*{3,}|_{3,})$/u.test(trimmed)) { flushLists(); out.push('<hr style="border:0;border-top:1px solid var(--ik-line);margin:14px 0" />'); continue }
    const h = trimmed.match(/^(#{1,6})\s+(.+)$/u)
    if (h) { flushLists(); const lv = Math.min(6, h[1]!.length); out.push(`<h${lv}>${formatInline(h[2]!, searchKeyword, apiBase)}</h${lv}>`); continue }
    if (trimmed.startsWith('>')) { flushLists(); out.push(`<blockquote>${formatInline(trimmed.replace(/^>\s?/u, ''), searchKeyword, apiBase)}</blockquote>`); continue }
    const ul = raw.match(/^\s*[-*+]\s+(.+)$/u)
    if (ul) {
      if (inOl) { out.push('</ol>'); inOl = false }
      if (!inUl) { out.push('<ul>'); inUl = true }
      const itemText = ul[1]!
      const task = itemText.match(/^\[([ xX])\]\s+(.+)$/u)
      if (task) out.push(`<li style="list-style:none;margin-left:-16px">${task[1]!.toLowerCase() === 'x' ? '☑' : '☐'} ${formatInline(task[2]!, searchKeyword, apiBase)}</li>`)
      else out.push(`<li>${formatInline(itemText, searchKeyword, apiBase)}</li>`)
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
  flushLists(); flushTable()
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
        parts.push(`<span style="display:inline-flex;flex-direction:column;gap:4px;margin:6px 0"><img src="${url}" alt="${alt}" style="max-width:100%;border-radius:8px;border:1px solid var(--ik-line)" /><a href="${url}${url.includes('?') ? '&' : '?'}download=1" download style="font-size:11.5px;color:#14A6EA">⬇ 下载图片</a></span>`)
      }
    } else if (tok.startsWith('[')) {
      const lm = tok.match(/^\[([^\]]+)\]\(((?:https?:\/\/|chat-assets\/)[^)]+)\)$/u)
      if (lm) parts.push(`<a href="${escapeHtml(resolveAsset(lm[2]!))}" target="_blank" rel="noreferrer" style="color:#14A6EA;text-decoration:underline">${highlightInline(escapeHtml(lm[1]!), keyword)}</a>`)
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

  // 三栏宽度与显隐（完全对齐 interact.html）
  const [libraryWidth, setLibraryWidth] = useState(304)
  const [chatWidth, setChatWidth] = useState(380)
  const [chatOpen, setChatOpen] = useState(false)
  const [draggingGrip, setDraggingGrip] = useState<'lib' | 'chat' | undefined>()

  // 核心数据
  const [folders, setFolders] = useState<V14Folder[]>([])
  const [summary, setSummary] = useState({ allCount: 0, uncategorizedCount: 0, archivedCount: 0 })
  const [tags, setTags] = useState<V14Tag[]>([])
  const [quota, setQuota] = useState<StorageQuota>()
  const [docs, setDocs] = useState<V14Doc[]>([])
  const [archivedDocs, setArchivedDocs] = useState<V14Doc[]>([])
  const [loading, setLoading] = useState(false)

  // 分组折叠态：文件夹默认展开，未分类默认展开，已归档默认收起
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set(['archived']))
  const [dragOverLib, setDragOverLib] = useState(false)
  const [dragDocId, setDragDocId] = useState<string>()
  const [dropFolderId, setDropFolderId] = useState<string | null>(null)

  // 检索 / 筛选 / 排序 / 批量选择
  const [query, setQuery] = useState('')
  const [sourceFilter, setSourceFilter] = useState('')
  const [formatFilter, setFormatFilter] = useState('')
  const [tagFilter, setTagFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [sortBy, setSortBy] = useState('updatedAt')
  const [sortOrder, setSortOrder] = useState<'desc' | 'asc'>('desc')
  const [selecting, setSelecting] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())

  // 中栏预览状态
  const [activeDoc, setActiveDoc] = useState<V14Doc>()
  const [previewMode, setPreviewMode] = useState<'native' | 'text'>('native')
  const [previewText, setPreviewText] = useState('')
  const [docVersion, setDocVersion] = useState(1)
  const [editingDoc, setEditingDoc] = useState(false)
  const [editDraft, setEditDraft] = useState('')
  const [savingDoc, setSavingDoc] = useState(false)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewBlobUrl, setPreviewBlobUrl] = useState<string>()
  const [previewHtmlDoc, setPreviewHtmlDoc] = useState<string>()
  const [previewBlobError, setPreviewBlobError] = useState('')
  const [mdSourceMode, setMdSourceMode] = useState(false)
  const [docFindOpen, setDocFindOpen] = useState(false)
  const [docSearch, setDocSearch] = useState('')
  const [zoom, setZoom] = useState(100)
  const [editingOcr, setEditingOcr] = useState(false)
  const [ocrDraft, setOcrDraft] = useState('')
  const [citations, setCitations] = useState<Array<{ id: string; sessionId: string; quoteSnapshot: string; status: string; createdAt: string }>>([])
  const [auditLogs, setAuditLogs] = useState<Array<{ id: string; action: string; actor: string; createdAt: string }>>([])

  // 右栏对话与圈选沉淀
  const [chatSessionOverride, setChatSessionOverride] = useState<string>()
  const [chatSelectionPop, setChatSelectionPop] = useState<{ text: string; x: number; y: number }>()
  const chatWrapRef = useRef<HTMLDivElement>(null)

  // Popover / Context Menu / Modals / Toast
  const [popover, setPopover] = useState<
    | { kind: 'add'; x: number; y: number }
    | { kind: 'filter'; x: number; y: number }
    | { kind: 'sort'; x: number; y: number }
    | { kind: 'doc'; doc: V14Doc; x: number; y: number }
    | { kind: 'folder'; folder: V14Folder; x: number; y: number }
    | { kind: 'area'; x: number; y: number }
  >()
  const [infoModalOpen, setInfoModalOpen] = useState(false)
  const [tagModalOpen, setTagModalOpen] = useState(false)
  const [createFileModal, setCreateFileModal] = useState<{ kind: NewFileKind; title: string; folderId: string; busy: boolean }>()
  const [moveModal, setMoveModal] = useState<{ ids: string[]; label: string; targetFolderId: string }>()
  const [conflictModal, setConflictModal] = useState<{ file: File; folderId: string; message: string; suggestedName: string; remaining: File[] }>()
  const [applyAllConflict, setApplyAllConflict] = useState(false)
  const [uploadTargetOverride, setUploadTargetOverride] = useState<string | undefined>()
  const [toast, setToast] = useState<{ text: string; actionLabel?: string; onAction?: () => void }>()
  const fileInputRef = useRef<HTMLInputElement>(null)

  const notify = (msg: string, action?: { label: string; onClick: () => void }) => {
    const next = action ? { text: msg, actionLabel: action.label, onAction: action.onClick } : { text: msg }
    setToast(next)
    window.setTimeout(() => setToast(cur => (cur === next ? undefined : cur)), action ? 5500 : 3200)
  }

  const openPop = (
    e: { preventDefault?: () => void; stopPropagation: () => void; clientX: number; clientY: number; currentTarget?: EventTarget | null },
    payload:
      | { kind: 'add' }
      | { kind: 'filter' }
      | { kind: 'sort' }
      | { kind: 'doc'; doc: V14Doc }
      | { kind: 'folder'; folder: V14Folder }
      | { kind: 'area' },
    anchorBelow = false,
  ) => {
    e.preventDefault?.()
    e.stopPropagation()
    let x = e.clientX
    let y = e.clientY
    if (anchorBelow && e.currentTarget instanceof HTMLElement) {
      const r = e.currentTarget.getBoundingClientRect()
      x = r.left
      y = r.bottom + 6
    }
    x = Math.min(Math.max(8, x), Math.max(8, window.innerWidth - 230))
    y = Math.min(Math.max(8, y), Math.max(8, window.innerHeight - 330))
    setPopover({ ...payload, x, y })
  }

  // 三栏分隔条拖拽调整宽度
  useEffect(() => {
    if (!draggingGrip) return
    const onMove = (e: MouseEvent) => {
      if (draggingGrip === 'lib') {
        setLibraryWidth(Math.max(256, Math.min(480, e.clientX)))
      } else if (draggingGrip === 'chat') {
        setChatWidth(Math.max(320, Math.min(560, window.innerWidth - e.clientX)))
      }
    }
    const onUp = () => setDraggingGrip(undefined)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [draggingGrip])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setPopover(undefined); setDocFindOpen(false) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const reloadAll = useCallback(async () => {
    setLoading(true)
    try {
      const buildQs = (archived: boolean) => {
        const qs = new URLSearchParams()
        if (archived) qs.set('archived', '1')
        if (query.trim()) qs.set('query', query.trim())
        if (sourceFilter) qs.set('source', sourceFilter)
        if (formatFilter) qs.set('format', formatFilter)
        if (tagFilter) qs.set('tag', tagFilter)
        if (statusFilter) qs.set('parseStatus', statusFilter)
        qs.set('sortBy', sortBy)
        qs.set('sortOrder', sortOrder)
        qs.set('pageSize', '200')
        return qs.toString()
      }
      const [fRes, tRes, qRes, dRes, aRes] = await Promise.all([
        apiJson<{ folders: V14Folder[]; summary: { allCount: number; uncategorizedCount: number; archivedCount: number } }>(apiBase, 'folders'),
        apiJson<{ tags: V14Tag[] }>(apiBase, 'tags'),
        apiJson<StorageQuota>(apiBase, 'storage-stats'),
        apiJson<{ items: V14Doc[] }>(apiBase, `documents/v14?${buildQs(false)}`),
        apiJson<{ items: V14Doc[] }>(apiBase, `documents/v14?${buildQs(true)}`),
      ])
      setFolders(fRes.folders)
      setSummary(fRes.summary)
      setTags(tRes.tags)
      setQuota(qRes)
      setDocs(dRes.items)
      setArchivedDocs(aRes.items)
      const allNow = [...dRes.items, ...aRes.items]
      setActiveDoc(cur => (cur ? allNow.find(x => x.id === cur.id) ?? cur : undefined))
    } catch (err) {
      notify(`加载失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setLoading(false)
    }
  }, [apiBase, formatFilter, query, sortBy, sortOrder, sourceFilter, statusFilter, tagFilter])

  const reloadAllRef = useRef(reloadAll)
  reloadAllRef.current = reloadAll

  useEffect(() => {
    const timer = window.setTimeout(() => { void reloadAll() }, 150)
    return () => window.clearTimeout(timer)
  }, [reloadAll])

  // 全局 SSE 实时推送长连接
  useEffect(() => {
    if (typeof EventSource === 'undefined') return
    let es: EventSource | undefined
    let refreshTimer: number | undefined
    const scheduleRefresh = () => {
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
      refreshTimer = window.setTimeout(() => { refreshTimer = undefined; void reloadAllRef.current() }, 220)
    }
    try {
      es = new EventSource(`${apiBase}/events`, { withCredentials: true })
      es.addEventListener('doc.progress', evt => {
        try {
          const p = (JSON.parse((evt as MessageEvent).data) as { payload?: { entryId?: string; parseStatus?: V14Doc['parseStatus']; parseProgress?: number; parseError?: string; pageCount?: number } }).payload
          if (p?.entryId) {
            setDocs(cur => cur.map(item => (item.id === p.entryId ? {
              ...item,
              ...(p.parseStatus ? { parseStatus: p.parseStatus } : {}),
              ...(typeof p.parseProgress === 'number' ? { parseProgress: p.parseProgress } : {}),
              ...(typeof p.parseError === 'string' ? { parseError: p.parseError } : {}),
              ...(typeof p.pageCount === 'number' ? { pageCount: p.pageCount } : {}),
            } : item)))
          }
          if (p?.parseStatus === 'ready' || p?.parseStatus === 'failed') scheduleRefresh()
        } catch {}
      })
      for (const ev of ['doc.created', 'doc.updated', 'doc.deleted', 'doc.cited', 'folder.updated', 'tag.updated', 'wiki.updated']) {
        es.addEventListener(ev, () => scheduleRefresh())
      }
    } catch {}
    return () => {
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
      es?.close()
    }
  }, [apiBase])

  const openPreview = (doc: V14Doc) => {
    setActiveDoc(doc)
    setPreviewMode('native')
    setMdSourceMode(false)
    setEditingDoc(false)
    setEditingOcr(false)
    setDocFindOpen(false)
    setDocSearch('')
    setZoom(100)
  }

  const startEditDoc = (doc: V14Doc) => {
    const ext = doc.format.toLowerCase()
    if (isOfficeFormat(ext)) {
      if (props.onOpenEditor) props.onOpenEditor(doc)
      else notify('当前环境未挂载 Office 编辑器')
      return
    }
    if (['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'opus', 'wma', 'mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v', 'pdf'].includes(ext)) {
      openPreview(doc)
      notify('该格式仅支持预览与下载')
      return
    }
    setActiveDoc(doc)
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
      if (['html', 'htm'].includes(activeDoc.format.toLowerCase())) setPreviewHtmlDoc(res.body)
      notify(`已保存「${activeDoc.title}」（v${res.version}）`)
      await reloadAllRef.current()
    } catch (err) {
      notify(`保存失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setSavingDoc(false)
    }
  }

  // 读取正文、引用反查与 180 天操作日志
  useEffect(() => {
    if (!activeDoc) return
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
  }, [activeDoc?.id, apiBase])

  // 通过 fetch + Blob URL 加载 PDF / Office PDF / 图片 / HTML 原件，彻底规避 CSP sandbox 拦截
  useEffect(() => {
    if (!activeDoc) {
      setPreviewBlobUrl(undefined); setPreviewHtmlDoc(undefined); setPreviewBlobError(''); return
    }
    const ext = activeDoc.format.toLowerCase()
    const needOfficePdf = isOfficeFormat(ext)
    const needPdf = ext === 'pdf'
    const needImg = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg'].includes(ext)
    const needHtml = ext === 'html' || ext === 'htm'
    if (!needOfficePdf && !needPdf && !needImg && !needHtml) {
      setPreviewBlobUrl(undefined); setPreviewHtmlDoc(undefined); setPreviewBlobError(''); return
    }
    const controller = new AbortController()
    let createdUrl: string | undefined
    setPreviewBlobUrl(undefined); setPreviewHtmlDoc(undefined); setPreviewBlobError('')
    const endpoint = needOfficePdf ? `docs/${encodeURIComponent(activeDoc.id)}/office-preview` : `docs/${encodeURIComponent(activeDoc.id)}/file`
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
      if (!controller.signal.aborted) setPreviewBlobError(err instanceof Error ? err.message : String(err))
    })
    return () => {
      controller.abort()
      if (createdUrl) URL.revokeObjectURL(createdUrl)
    }
  }, [activeDoc?.id, activeDoc?.format, apiBase])

  // 上传队列 + 预检 + 冲突三选一 + 立即刷新 + 轮询兜底
  const uploadQueue = async (files: File[], folderId: string, forcedPolicy?: 'replace' | 'keep_both' | 'cancel') => {
    if (quota?.level === 'full') { notify('存储空间已满（20 GB），请清理后再上传'); return }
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
              setConflictModal({ file, folderId, message: pre.message || `已存在同名资料《${file.name}》`, suggestedName: pre.suggestedName || file.name, remaining: files.slice(i + 1) })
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
      await reloadAllRef.current()
    } catch (err) { notify(err instanceof Error ? err.message : String(err)) }
  }

  const renameFolderPrompt = async (folder: V14Folder) => {
    const name = window.prompt(`重命名文件夹「${folder.name}」（≤20 字）：`, folder.name)
    if (!name?.trim() || name.trim() === folder.name) return
    try {
      await apiJson(apiBase, `folders/${encodeURIComponent(folder.id)}`, { method: 'PATCH', body: JSON.stringify({ name: name.trim() }) })
      notify(`已重命名为「${name.trim()}」`)
      await reloadAllRef.current()
    } catch (err) { notify(err instanceof Error ? err.message : String(err)) }
  }

  const deleteFolderPrompt = async (folder: V14Folder) => {
    if (!window.confirm(`确认删除文件夹「${folder.path}」？\n仅删除目录本身，其中资料全部移至「未分类」。`)) return
    if (!window.confirm(`二次确认：确定删除目录「${folder.path}」？`)) return
    try {
      const res = await apiJson<{ movedDocsToUncategorized: number }>(apiBase, `folders/${encodeURIComponent(folder.id)}`, { method: 'DELETE' })
      notify(`已删除目录「${folder.name}」，${res.movedDocsToUncategorized} 份资料已移至「未分类」`)
      await reloadAllRef.current()
    } catch (err) { notify(err instanceof Error ? err.message : String(err)) }
  }

  const renameDocPrompt = async (doc: V14Doc) => {
    const title = window.prompt(`重命名资料「${doc.title}」：`, doc.title)
    if (!title?.trim() || title.trim() === doc.title) return
    try {
      await apiJson(apiBase, `documents/${encodeURIComponent(doc.id)}/rename`, { method: 'POST', body: JSON.stringify({ title: title.trim() }) })
      notify(`已重命名为「${title.trim()}」`)
      await reloadAllRef.current()
    } catch (err) { notify(err instanceof Error ? err.message : String(err)) }
  }

  const archiveToggleDoc = async (doc: V14Doc) => {
    try {
      await apiJson(apiBase, doc.archived ? `documents/${encodeURIComponent(doc.id)}/unarchive` : `documents/${encodeURIComponent(doc.id)}/archive`, { method: 'POST' })
      notify(doc.archived ? `已取消归档「${doc.title}」` : `已归档「${doc.title}」`)
      if (activeDoc?.id === doc.id) setActiveDoc(undefined)
      await reloadAllRef.current()
    } catch (err) { notify(err instanceof Error ? err.message : String(err)) }
  }

  const deleteDocPermanent = async (doc: V14Doc) => {
    if (!window.confirm(`确定永久删除「${doc.title}」？\n删除后不可恢复，并会释放占用空间。`)) return
    try {
      await apiJson(apiBase, 'documents/batch-delete', { method: 'POST', body: JSON.stringify({ ids: [doc.id] }) })
      notify(`已永久删除「${doc.title}」`)
      if (activeDoc?.id === doc.id) setActiveDoc(undefined)
      setSelectedIds(prev => { const n = new Set(prev); n.delete(doc.id); return n })
      await reloadAllRef.current()
    } catch (err) { notify(err instanceof Error ? err.message : String(err)) }
  }

  const moveDocsDirect = async (ids: string[], targetFolderId: string) => {
    try {
      await apiJson(apiBase, 'folders/move-docs', { method: 'POST', body: JSON.stringify({ ids, folderId: targetFolderId }) })
      const targetName = targetFolderId ? (folders.find(f => f.id === targetFolderId)?.path || '目标文件夹') : '未分类'
      notify(`已将 ${ids.length} 份资料移至「${targetName}」`)
      setMoveModal(undefined)
      setSelectedIds(new Set())
      await reloadAllRef.current()
    } catch (err) { notify(err instanceof Error ? err.message : String(err)) }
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

  const saveFromChat = async (mode: 'full_reply' | 'selection', content: string, chatMessageId = '') => {
    const text = content.trim()
    if (!text) { notify('未检测到可沉淀的对话文字'); return }
    try {
      const r = await apiJson<{ deduplicated?: boolean; entryId: string; title: string }>(apiBase, 'documents/from-chat', {
        method: 'POST',
        body: JSON.stringify({
          mode,
          content: text,
          ...(chatSessionOverride || activeDoc?.sourceSessionId ? { sessionId: chatSessionOverride || activeDoc?.sourceSessionId } : {}),
          ...(chatMessageId ? { chatMessageId } : {}),
        }),
      })
      setChatSelectionPop(undefined)
      await reloadAllRef.current()
      notify(`已加入资料库《${r.title}》`, {
        label: '查看',
        onClick: () => {
          setDocs(cur => {
            const hit = cur.find(d => d.id === r.entryId)
            if (hit) openPreview(hit)
            return cur
          })
        },
      })
    } catch (err) { notify(`沉淀失败：${err instanceof Error ? err.message : String(err)}`) }
  }

  const handleBatchDownload = async (ids: string[]) => {
    if (ids.length === 0) return
    const res = await fetch(`${apiBase}/documents/batch-download`, {
      method: 'POST',
      credentials: 'include',
      headers: { ...CLIENT_HEADERS, 'content-type': 'application/json' },
      body: JSON.stringify({ ids }),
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

  const toggleGroup = (key: string) => {
    setCollapsedGroups(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const batchIds = useMemo(() => [...selectedIds], [selectedIds])
  const hasFilters = Boolean(sourceFilter || formatFilter || tagFilter || statusFilter)

  // 按文件夹分组 + 未分类
  const docsByFolder = useMemo(() => {
    const map = new Map<string, V14Doc[]>()
    for (const d of docs) {
      const k = d.folderId || ''
      const arr = map.get(k) ?? []
      arr.push(d)
      map.set(k, arr)
    }
    return map
  }, [docs])

  const fmt = activeDoc?.format.toLowerCase() ?? ''
  const isAudio = ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'opus', 'wma'].includes(fmt)
  const isVideo = ['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v'].includes(fmt)
  const isImage = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg'].includes(fmt)
  const isPdf = fmt === 'pdf'
  const isOffice = isOfficeFormat(fmt)
  const isHtml = fmt === 'html' || fmt === 'htm'
  const hasNativeFrame = isPdf || isOffice || isHtml
  const renderedMd = useMemo(() => renderMarkdownHtml(previewText, docSearch, apiBase), [previewText, docSearch, apiBase])

  const renderFileRow = (d: V14Doc, indentPx = 0) => {
    const badge = formatBadge(d.format)
    const dotColor = d.parseStatus === 'ready' ? '#00B42A' : d.parseStatus === 'failed' ? '#F53922' : '#14A6EA'
    const isActive = activeDoc?.id === d.id
    return (
      <div
        key={d.id}
        className={`dsh-ik-row${isActive ? ' is-active' : ''}`}
        style={{ paddingLeft: 8 + indentPx }}
        draggable={!d.archived}
        onDragStart={() => setDragDocId(d.id)}
        onDragEnd={() => { setDragDocId(undefined); setDropFolderId(null) }}
        onClick={() => {
          if (selecting) {
            setSelectedIds(prev => { const n = new Set(prev); if (n.has(d.id)) n.delete(d.id); else n.add(d.id); return n })
          } else {
            openPreview(d)
          }
        }}
        onContextMenu={e => openPop(e, { kind: 'doc', doc: d })}
      >
        {selecting && (
          <input
            type="checkbox"
            checked={selectedIds.has(d.id)}
            onClick={e => e.stopPropagation()}
            onChange={() => setSelectedIds(prev => { const n = new Set(prev); if (n.has(d.id)) n.delete(d.id); else n.add(d.id); return n })}
          />
        )}
        <span className="dsh-v14-badge" style={{ background: badge.bg, color: badge.color }}>{badge.label}</span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
            <span style={{ fontWeight: isActive ? 600 : 500, fontSize: 13, color: 'var(--ik-ti)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
              {d.title}
            </span>
            {d.parseStatus !== 'ready' && (
              <span style={{ fontSize: 10.5, color: dotColor, flexShrink: 0 }}>
                {d.parseStatus === 'failed' ? '失败' : `${d.parseProgress}%`}
              </span>
            )}
          </div>
          <div style={{ fontSize: 11.5, color: 'var(--ik-hint)', display: 'flex', alignItems: 'center', gap: 5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            <span>{d.sourceLabel}</span>
            <span>·</span>
            <span>{fmtBytes(d.sizeBytes)}</span>
            <span>·</span>
            <span>{fmtRelativeTime(d.updatedAt)}</span>
            {d.tags.length > 0 && <span>· #{d.tags[0]}</span>}
          </div>
        </div>
        {!selecting && (
          <button
            type="button"
            className="dsh-ik-ib dsh-ik-row-more"
            style={{ width: 24, height: 24 }}
            title="更多操作"
            onClick={e => openPop(e, { kind: 'doc', doc: d }, true)}
          >
            <MoreHorizontal size={14} />
          </button>
        )}
      </div>
    )
  }

  return (
    <div className="dsh-ik-root" onClick={() => setPopover(undefined)}>
      {toast && (
        <div className="dsh-v14-toast" role="status" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span>{toast.text}</span>
          {toast.actionLabel && toast.onAction && (
            <button
              type="button"
              style={{ border: 0, borderRadius: 6, background: 'rgba(255,255,255,0.22)', color: '#fff', padding: '2px 9px', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}
              onClick={() => { const fn = toast.onAction; setToast(undefined); fn?.() }}
            >
              {toast.actionLabel}
            </button>
          )}
        </div>
      )}

      {/* ==================== 左栏：#library 资料列表 ==================== */}
      <section
        className="dsh-ik-panel dsh-ik-library"
        style={{ width: libraryWidth }}
        onContextMenu={e => {
          if (e.target instanceof HTMLElement && e.target.closest('input, textarea')) return
          openPop(e, { kind: 'area' })
        }}
        onDragOver={e => {
          if (dragDocId) return
          e.preventDefault()
          if (!dragOverLib) setDragOverLib(true)
        }}
        onDragLeave={e => { if (e.currentTarget === e.target) setDragOverLib(false) }}
        onDrop={e => {
          if (dragDocId) return
          e.preventDefault()
          setDragOverLib(false)
          const dropped = Array.from(e.dataTransfer.files)
          if (dropped.length > 0) void uploadQueue(dropped, '')
        }}
      >
        {dragOverLib && (
          <div className="dsh-ik-drop-overlay">
            <CloudUpload size={30} />
            <span>松开鼠标，上传资料</span>
          </div>
        )}

        <div className="dsh-ik-subhead">
          <h2>资料库</h2>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <button type="button" className="dsh-ik-ib" title="Wiki 与关系图谱" onClick={props.onOpenWiki}><Sparkles size={16} /></button>
            <button type="button" className="dsh-ik-ib" title="切换旧版视图" onClick={props.onExit}><ExternalLink size={15} /></button>
            <button
              type="button"
              className="dsh-ik-btn is-primary"
              disabled={quota?.level === 'full'}
              onClick={e => openPop(e, { kind: 'add' }, true)}
            >
              <Plus size={15} />添加
            </button>
          </div>
        </div>

        {quota && quota.level !== 'normal' && (
          <div className={`dsh-ik-note ${quota.level === 'full' ? 'is-danger' : 'is-warn'}`}>
            <span>{quota.level === 'full' ? '空间已满（20 GB），请清理后再上传' : `存储已用 ${Math.round(quota.usageRatio * 100)}%，建议清理旧资料`}</span>
          </div>
        )}

        <div className="dsh-ik-rail-tools">
          <div className="dsh-ik-search">
            <Search size={14} />
            <input
              type="search"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="搜索资料"
            />
            {query && (
              <button type="button" className="dsh-ik-ib" style={{ width: 20, height: 20 }} onClick={() => setQuery('')}><X size={13} /></button>
            )}
          </div>
          <button type="button" className={`dsh-ik-ib${hasFilters ? ' is-on' : ''}`} title="筛选" onClick={e => openPop(e, { kind: 'filter' }, true)}><Filter size={15} /></button>
          <button type="button" className="dsh-ik-ib" title="排序" onClick={e => openPop(e, { kind: 'sort' }, true)}><ArrowUpDown size={15} /></button>
          <button type="button" className={`dsh-ik-ib${selecting ? ' is-on' : ''}`} title="批量管理" onClick={() => { setSelecting(v => !v); setSelectedIds(new Set()) }}><CheckSquare size={15} /></button>
          <button type="button" className="dsh-ik-ib" title="自定义标签管理" onClick={() => setTagModalOpen(true)}><Tag size={15} /></button>
        </div>

        {selecting && (
          <div className="dsh-ik-listbar">
            <strong style={{ color: 'var(--ik-hi)' }}>已选 {batchIds.length}</strong>
            <button type="button" className="dsh-ik-btn is-sm is-ghost" onClick={() => setSelectedIds(batchIds.length === docs.length ? new Set() : new Set(docs.map(d => d.id)))}>
              {batchIds.length === docs.length ? '反选' : '全选'}
            </button>
            {batchIds.length > 0 && (
              <>
                <button type="button" className="dsh-ik-btn is-sm" onClick={async () => {
                  const t = window.prompt('输入要添加的标签名（多个用逗号分隔）：')
                  if (!t?.trim()) return
                  await apiJson(apiBase, 'documents/batch-tags', { method: 'POST', body: JSON.stringify({ ids: batchIds, mode: 'add', tags: t.split(/[,，]/u).map(s => s.trim()).filter(Boolean) }) })
                  notify('批量打标签完成'); await reloadAllRef.current()
                }}>标签</button>
                <button type="button" className="dsh-ik-btn is-sm" onClick={() => setMoveModal({ ids: batchIds, label: `已选 ${batchIds.length} 份资料`, targetFolderId: '' })}>移动</button>
                <button type="button" className="dsh-ik-btn is-sm" onClick={() => { void handleBatchDownload(batchIds) }}>下载</button>
                <button type="button" className="dsh-ik-btn is-sm" onClick={async () => {
                  await apiJson(apiBase, 'documents/batch-archive', { method: 'POST', body: JSON.stringify({ ids: batchIds }) })
                  setSelectedIds(new Set()); notify('已批量归档'); await reloadAllRef.current()
                }}>归档</button>
                <button type="button" className="dsh-ik-btn is-sm is-danger" onClick={async () => {
                  if (!window.confirm(`确定永久删除已选 ${batchIds.length} 份资料？删除后不可恢复！`)) return
                  await apiJson(apiBase, 'documents/batch-delete', { method: 'POST', body: JSON.stringify({ ids: batchIds }) })
                  setSelectedIds(new Set()); notify('已永久删除'); await reloadAllRef.current()
                }}>删除</button>
              </>
            )}
          </div>
        )}

        {hasFilters && (
          <div className="dsh-ik-chips">
            {sourceFilter && <button type="button" className="dsh-ik-chip" onClick={() => setSourceFilter('')}>来源:{sourceFilter} <X size={11} /></button>}
            {formatFilter && <button type="button" className="dsh-ik-chip" onClick={() => setFormatFilter('')}>格式:{formatFilter.toUpperCase()} <X size={11} /></button>}
            {statusFilter && <button type="button" className="dsh-ik-chip" onClick={() => setStatusFilter('')}>状态:{statusFilter} <X size={11} /></button>}
            {tagFilter && <button type="button" className="dsh-ik-chip" onClick={() => setTagFilter('')}>#{tagFilter} <X size={11} /></button>}
          </div>
        )}

        <div className="dsh-ik-items">
          {loading && docs.length === 0 && archivedDocs.length === 0 ? (
            <div className="dsh-v14-empty">正在读取资料库…</div>
          ) : docs.length === 0 && folders.length === 0 && archivedDocs.length === 0 ? (
            <div className="dsh-v14-empty">
              <CloudUpload size={32} style={{ color: 'var(--ik-brand)' }} />
              <div style={{ fontWeight: 600, color: 'var(--ik-ti)' }}>{query || hasFilters ? '没有找到相关资料' : '资料库暂无内容'}</div>
              <div style={{ fontSize: 12 }}>{query || hasFilters ? '尝试清空筛选或更换关键词' : '拖拽文件到这里，或点右上角「+ 添加」'}</div>
            </div>
          ) : (
            <>
              {/* 3 级文件夹分组 */}
              {folders.map(f => {
                const key = `folder:${f.id}`
                const isCollapsed = collapsedGroups.has(key)
                const list = docsByFolder.get(f.id) ?? []
                return (
                  <div key={f.id}>
                    <div
                      className={`dsh-ik-group-head${dropFolderId === f.id ? ' is-drop' : ''}`}
                      style={{ paddingLeft: 8 + (f.depth - 1) * 14 }}
                      onClick={() => toggleGroup(key)}
                      onContextMenu={e => openPop(e, { kind: 'folder', folder: f })}
                      onDragOver={e => { if (dragDocId) { e.preventDefault(); setDropFolderId(f.id) } }}
                      onDragLeave={() => { if (dropFolderId === f.id) setDropFolderId(null) }}
                      onDrop={e => {
                        if (!dragDocId) return
                        e.preventDefault()
                        const id = dragDocId
                        setDragDocId(undefined); setDropFolderId(null)
                        void moveDocsDirect([id], f.id)
                      }}
                    >
                      {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                      <Folder size={14} style={{ color: 'var(--ik-brand)', flexShrink: 0 }} />
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</span>
                      <span style={{ fontSize: 11.5, color: 'var(--ik-hint)', fontWeight: 400 }}>{list.length}</span>
                      <div className="dsh-ik-group-actions" onClick={e => e.stopPropagation()}>
                        {f.depth < 3 && <button type="button" className="dsh-ik-ib" style={{ width: 22, height: 22 }} title="新建子文件夹" onClick={() => { void createFolderPrompt(f.id) }}><FolderPlus size={13} /></button>}
                        <button type="button" className="dsh-ik-ib" style={{ width: 22, height: 22 }} title="更多操作" onClick={e => openPop(e, { kind: 'folder', folder: f }, true)}><MoreHorizontal size={13} /></button>
                      </div>
                    </div>
                    {!isCollapsed && list.map(d => renderFileRow(d, f.depth * 12))}
                  </div>
                )
              })}

              {/* 未分类 */}
              {(() => {
                const uncat = docsByFolder.get('') ?? []
                const isCollapsed = collapsedGroups.has('uncat')
                return (
                  <div>
                    <div
                      className={`dsh-ik-group-head${dropFolderId === '' ? ' is-drop' : ''}`}
                      onClick={() => toggleGroup('uncat')}
                      onDragOver={e => { if (dragDocId) { e.preventDefault(); setDropFolderId('') } }}
                      onDragLeave={() => { if (dropFolderId === '') setDropFolderId(null) }}
                      onDrop={e => {
                        if (!dragDocId) return
                        e.preventDefault()
                        const id = dragDocId
                        setDragDocId(undefined); setDropFolderId(null)
                        void moveDocsDirect([id], '')
                      }}
                    >
                      {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                      <FileText size={14} style={{ color: 'var(--ik-mut)', flexShrink: 0 }} />
                      <span>未分类</span>
                      <span style={{ fontSize: 11.5, color: 'var(--ik-hint)', fontWeight: 400 }}>{uncat.length}</span>
                    </div>
                    {!isCollapsed && uncat.map(d => renderFileRow(d, 6))}
                  </div>
                )
              })()}

              {/* 已归档 */}
              {summary.archivedCount > 0 && (() => {
                const isCollapsed = collapsedGroups.has('archived')
                return (
                  <div style={{ marginTop: 6, paddingTop: 6, borderTop: '1px solid var(--ik-line)' }}>
                    <div className="dsh-ik-group-head" onClick={() => toggleGroup('archived')}>
                      {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                      <Archive size={14} style={{ color: 'var(--ik-hint)', flexShrink: 0 }} />
                      <span>已归档</span>
                      <span style={{ fontSize: 11.5, color: 'var(--ik-hint)', fontWeight: 400 }}>{archivedDocs.length}</span>
                    </div>
                    {!isCollapsed && archivedDocs.map(d => renderFileRow(d, 6))}
                  </div>
                )
              })()}
            </>
          )}
        </div>

        <footer className="dsh-ik-storage">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span>共 {summary.allCount} 份活跃资料</span>
            <span>{quota ? `${fmtBytes(quota.totalBytes)} / 20 GB` : '—'}</span>
          </div>
          {quota && (
            <div className="dsh-ik-meter">
              <i
                className={quota.level !== 'normal' ? `is-${quota.level}` : ''}
                style={{ width: `${Math.max(2, Math.min(100, Math.round(quota.usageRatio * 100)))}%` }}
              />
            </div>
          )}
        </footer>

        <input
          ref={fileInputRef}
          type="file"
          multiple
          style={{ display: 'none' }}
          onChange={e => {
            const list = e.target.files ? Array.from(e.target.files) : []
            e.target.value = ''
            const targetFolder = uploadTargetOverride ?? ''
            setUploadTargetOverride(undefined)
            if (list.length > 0) void uploadQueue(list, targetFolder)
          }}
        />
      </section>

      <div
        className={`dsh-ik-grip${draggingGrip === 'lib' ? ' is-dragging' : ''}`}
        role="separator"
        aria-orientation="vertical"
        onMouseDown={() => setDraggingGrip('lib')}
      />

      {/* ==================== 中栏：#preview 资料预览 ==================== */}
      <section className="dsh-ik-panel dsh-ik-preview">
        {!activeDoc ? (
          <div className="dsh-v14-empty" style={{ padding: 48 }}>
            <div style={{ width: 56, height: 56, borderRadius: 16, background: 'var(--ik-fill3)', color: 'var(--ik-brand)', display: 'grid', placeItems: 'center', marginBottom: 4 }}>
              <FileText size={28} />
            </div>
            <div style={{ fontSize: 16, fontWeight: 600, color: 'var(--ik-ti)' }}>选择左侧资料开始预览</div>
            <div style={{ fontSize: 13, maxWidth: 360, color: 'var(--ik-mut)' }}>
              支持 PDF、Word / PPT / Excel、Markdown、HTML、图片（含 OCR 更正）及音视频在线查看与编辑
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap', justifyContent: 'center' }}>
              <button type="button" className="dsh-ik-btn is-primary" onClick={() => { setUploadTargetOverride(''); fileInputRef.current?.click() }}><Upload size={14} />上传本地文件</button>
              <button type="button" className="dsh-ik-btn" onClick={async () => {
                const url = window.prompt('粘贴 http(s) 网页链接（内置 Defuddle 自动清洗正文）：')
                if (!url?.trim()) return
                try { await apiJson(apiBase, 'web-clip', { method: 'POST', body: JSON.stringify({ url: url.trim() }) }); notify('已提交网页剪藏'); window.setTimeout(() => { void reloadAllRef.current() }, 1200) } catch (err) { notify(String(err)) }
              }}><Link2 size={14} />贴网页链接</button>
              <button type="button" className="dsh-ik-btn" onClick={() => setCreateFileModal({ kind: 'md', title: '', folderId: '', busy: false })}><FilePlus2 size={14} />新建文件</button>
              {!chatOpen && (
                <button type="button" className="dsh-ik-btn" onClick={() => setChatOpen(true)}><MessageSquare size={14} />打开对话</button>
              )}
            </div>
          </div>
        ) : (
          <>
            <div className="dsh-ik-subhead">
              <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0, flex: 1 }}>
                <span className="dsh-v14-badge" style={{ background: formatBadge(activeDoc.format).bg, color: formatBadge(activeDoc.format).color }}>
                  {formatBadge(activeDoc.format).label}
                </span>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontSize: 14.5, fontWeight: 600, color: 'var(--ik-ti)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={activeDoc.title}>
                    {activeDoc.title}
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--ik-hint)', display: 'flex', gap: 8, alignItems: 'center' }}>
                    <span>{activeDoc.sourceLabel}</span>
                    <span>{fmtBytes(activeDoc.sizeBytes)}</span>
                    <span>{activeDoc.folderPath || '未分类'}</span>
                    {activeDoc.pageCount ? <span>{activeDoc.pageCount} 页</span> : null}
                    {citations.length > 0 && <span style={{ color: 'var(--ik-hi)' }}>被引用 {citations.length} 次</span>}
                  </div>
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                {hasNativeFrame && (
                  <div className="dsh-v14-seg" style={{ marginRight: 4 }}>
                    <button type="button" className={previewMode === 'native' ? 'is-active' : ''} onClick={() => setPreviewMode('native')}>版式</button>
                    <button type="button" className={previewMode === 'text' ? 'is-active' : ''} onClick={() => setPreviewMode('text')}>正文</button>
                  </div>
                )}
                {isOffice && props.onOpenEditor && (
                  <button type="button" className="dsh-ik-btn is-sm is-primary" onClick={() => props.onOpenEditor?.(activeDoc)}><Edit3 size={13} />Univer 编辑</button>
                )}
                {!isOffice && !isPdf && !isAudio && !isVideo && !isImage && (
                  <button
                    type="button"
                    className={`dsh-ik-btn is-sm${editingDoc ? ' is-primary' : ''}`}
                    onClick={() => {
                      if (editingDoc) setEditingDoc(false)
                      else { setEditDraft(previewText); setPreviewMode('text'); setEditingDoc(true) }
                    }}
                  >
                    <Edit3 size={13} />{editingDoc ? '退出编辑' : '编辑'}
                  </button>
                )}
                {!isAudio && !isVideo && (
                  <button type="button" className={`dsh-ik-ib${docFindOpen ? ' is-on' : ''}`} title="文内查找" onClick={() => { setDocFindOpen(v => !v); if (hasNativeFrame) setPreviewMode('text') }}><Search size={15} /></button>
                )}
                <button type="button" className="dsh-ik-ib" title="资料详细信息（文件位置 / 引用反查 / 操作记录）" onClick={() => setInfoModalOpen(true)}><Info size={15} /></button>
                <a className="dsh-ik-ib" title="下载原件" href={`${apiBase}/docs/${encodeURIComponent(activeDoc.id)}/file?download=1`} target="_blank" rel="noreferrer"><Download size={15} /></a>
                <button type="button" className="dsh-ik-ib" title={activeDoc.archived ? '取消归档' : '归档'} onClick={() => { void archiveToggleDoc(activeDoc) }}>
                  {activeDoc.archived ? <ArchiveRestore size={15} /> : <Archive size={15} />}
                </button>
                <button type="button" className="dsh-ik-ib" title="更多操作" onClick={e => openPop(e, { kind: 'doc', doc: activeDoc }, true)}><MoreHorizontal size={15} /></button>
                <button type="button" className={`dsh-ik-ib${chatOpen ? ' is-on' : ''}`} title={chatOpen ? '收起对话' : '展开对话'} onClick={() => setChatOpen(v => !v)}>
                  {chatOpen ? <PanelRightClose size={16} /> : <PanelRightOpen size={16} />}
                </button>
                <button type="button" className="dsh-ik-ib" title="关闭预览" onClick={() => setActiveDoc(undefined)}><X size={16} /></button>
              </div>
            </div>

            {/* 状态提示条（解析失败 / OCR 核对 / 180 天可归档） */}
            {activeDoc.parseStatus === 'failed' && (
              <div className="dsh-ik-note is-danger">
                <span>解析失败：{activeDoc.parseError || '未能提取正文'}（不参与搜索与对话召回）</span>
                <button type="button" className="dsh-ik-btn is-sm is-primary" onClick={async () => { await apiJson(apiBase, `docs/${encodeURIComponent(activeDoc.id)}/reparse`, { method: 'POST' }); notify('已重新解析'); await reloadAllRef.current() }}>
                  <RefreshCw size={12} />重试解析
                </button>
              </div>
            )}
            {activeDoc.isOcr && activeDoc.parseStatus === 'ready' && (
              <div className={`dsh-ik-note ${activeDoc.ocrQuality === 'low' ? 'is-warn' : 'is-info'}`}>
                <span>文字识别（OCR · 质量{activeDoc.ocrQuality === 'high' ? '高' : activeDoc.ocrQuality === 'low' ? '低，建议核对' : '中'}）</span>
                <button type="button" className="dsh-ik-btn is-sm" onClick={() => { setPreviewMode('text'); setEditingOcr(v => !v) }}>
                  {editingOcr ? '取消更正' : '更正识别文字'}
                </button>
              </div>
            )}
            {activeDoc.suggestArchive && !activeDoc.archived && (
              <div className="dsh-ik-note is-warn">
                <span>该资料已超过 180 天未被访问，可归档移出默认列表。</span>
                <button type="button" className="dsh-ik-btn is-sm" onClick={() => { void archiveToggleDoc(activeDoc) }}>一键归档</button>
              </div>
            )}

            <div className="dsh-ik-stage">
              {/* 浮动文内搜索 */}
              {docFindOpen && (
                <div className="dsh-ik-docfind">
                  <Search size={14} style={{ color: 'var(--ik-hint)' }} />
                  <input autoFocus value={docSearch} onChange={e => setDocSearch(e.target.value)} placeholder="在资料中查找" />
                  <span style={{ fontSize: 11.5, color: 'var(--ik-hint)', fontVariantNumeric: 'tabular-nums' }}>{renderedMd.hits} 处</span>
                  <button type="button" className="dsh-ik-ib" style={{ width: 22, height: 22 }} onClick={() => { setDocSearch(''); setDocFindOpen(false) }}><X size={13} /></button>
                </div>
              )}

              <div className="dsh-ik-viewer">
                {/* 1. Office 版式 PDF 预览 */}
                {isOffice && previewMode === 'native' && (
                  previewBlobUrl ? (
                    <div className="dsh-ik-frame-sheet"><iframe title={activeDoc.title} src={previewBlobUrl} /></div>
                  ) : previewBlobError ? (
                    <div className="dsh-ik-doc-sheet">
                      <div style={{ color: 'var(--ik-red)', marginBottom: 10 }}>Office 原件版式预览暂不可用：{previewBlobError}</div>
                      <button type="button" className="dsh-ik-btn is-sm is-primary" onClick={() => setPreviewMode('text')}>查看提取正文</button>
                    </div>
                  ) : (
                    <div className="dsh-ik-doc-sheet" style={{ textAlign: 'center', padding: 48, color: 'var(--ik-hint)' }}>正在渲染 Office 版式预览…</div>
                  )
                )}

                {/* 2. PDF 原件预览 */}
                {isPdf && previewMode === 'native' && (
                  previewBlobUrl ? (
                    <div className="dsh-ik-frame-sheet"><iframe title={activeDoc.title} src={previewBlobUrl} /></div>
                  ) : previewBlobError ? (
                    <div className="dsh-ik-doc-sheet" style={{ color: 'var(--ik-red)' }}>PDF 加载失败：{previewBlobError}</div>
                  ) : (
                    <div className="dsh-ik-doc-sheet" style={{ textAlign: 'center', padding: 48, color: 'var(--ik-hint)' }}>正在加载 PDF 原件…</div>
                  )
                )}

                {/* 3. HTML 网页预览 */}
                {isHtml && previewMode === 'native' && (
                  previewHtmlDoc !== undefined ? (
                    <div className="dsh-ik-frame-sheet"><iframe title={activeDoc.title} sandbox="allow-same-origin allow-scripts" srcDoc={previewHtmlDoc} /></div>
                  ) : previewBlobError ? (
                    <div className="dsh-ik-doc-sheet" style={{ color: 'var(--ik-red)' }}>HTML 加载失败：{previewBlobError}</div>
                  ) : (
                    <div className="dsh-ik-doc-sheet" style={{ textAlign: 'center', padding: 48, color: 'var(--ik-hint)' }}>正在加载 HTML 预览…</div>
                  )
                )}

                {/* 4. 图片预览 */}
                {isImage && (
                  <div className="dsh-ik-doc-sheet" style={{ textAlign: 'center', marginBottom: 14 }}>
                    {previewBlobUrl ? (
                      <img src={previewBlobUrl} alt={activeDoc.title} style={{ maxWidth: `${zoom}%`, maxHeight: zoom > 100 ? 'none' : 520, objectFit: 'contain', borderRadius: 8 }} />
                    ) : previewBlobError ? (
                      <div style={{ color: 'var(--ik-red)' }}>图片加载失败：{previewBlobError}</div>
                    ) : (
                      <div style={{ padding: 36, color: 'var(--ik-hint)' }}>正在加载图片…</div>
                    )}
                  </div>
                )}

                {/* 5. 音视频播放器（HTTP Range 206） */}
                {isAudio && (
                  <div className="dsh-ik-doc-sheet" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <audio controls src={`${apiBase}/docs/${encodeURIComponent(activeDoc.id)}/file`} style={{ width: '100%' }} />
                    <div style={{ fontSize: 12, color: 'var(--ik-hint)' }}>音视频本期支持在线存储与拖动播放预览，不生成文字稿。</div>
                  </div>
                )}
                {isVideo && (
                  <div className="dsh-ik-doc-sheet" style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <video controls src={`${apiBase}/docs/${encodeURIComponent(activeDoc.id)}/file`} style={{ width: '100%', maxHeight: 520, borderRadius: 8, background: '#000' }} />
                    <div style={{ fontSize: 12, color: 'var(--ik-hint)' }}>音视频本期支持在线存储与拖动播放预览，不生成文字稿。</div>
                  </div>
                )}

                {/* 6. 富文本 / 源码 / 在线编辑 / OCR 更正 */}
                {!isAudio && !isVideo && (!hasNativeFrame || previewMode === 'text') && (
                  <div className="dsh-ik-doc-sheet">
                    {editingDoc ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                        <textarea
                          rows={20}
                          value={editDraft}
                          onChange={e => setEditDraft(e.target.value)}
                          onKeyDown={e => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); void saveEditedDoc() } }}
                          style={{ width: '100%', padding: 12, borderRadius: 8, border: '1px solid var(--ik-line2)', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 13, lineHeight: 1.65, background: 'var(--ik-panel)', color: 'var(--ik-txt)', resize: 'vertical' }}
                        />
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                          <span style={{ fontSize: 12, color: 'var(--ik-hint)' }}>Ctrl+S 快捷保存 · 当前版本 v{docVersion}</span>
                          <div style={{ display: 'flex', gap: 8 }}>
                            <button type="button" className="dsh-ik-btn is-sm" disabled={savingDoc} onClick={() => setEditingDoc(false)}>取消</button>
                            <button type="button" className="dsh-ik-btn is-sm is-primary" disabled={savingDoc} onClick={() => { void saveEditedDoc() }}>{savingDoc ? '保存中…' : '保存修改'}</button>
                          </div>
                        </div>
                      </div>
                    ) : editingOcr ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                        <strong style={{ fontSize: 13 }}>更正 OCR 识别文字（保存后重建搜索索引，原图不变）</strong>
                        <textarea rows={12} value={ocrDraft} onChange={e => setOcrDraft(e.target.value)} style={{ width: '100%', padding: 10, borderRadius: 8, border: '1px solid var(--ik-line2)', fontFamily: 'inherit', fontSize: 13 }} />
                        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                          <button type="button" className="dsh-ik-btn is-sm" onClick={() => setEditingOcr(false)}>取消</button>
                          <button type="button" className="dsh-ik-btn is-sm is-primary" onClick={async () => {
                            await apiJson(apiBase, `docs/${encodeURIComponent(activeDoc.id)}/ocr-text`, { method: 'PUT', body: JSON.stringify({ text: ocrDraft }) })
                            setPreviewText(ocrDraft); setEditingOcr(false); notify('已保存更正并重建索引'); await reloadAllRef.current()
                          }}>保存并重建索引</button>
                        </div>
                      </div>
                    ) : previewLoading ? (
                      <div style={{ color: 'var(--ik-hint)', padding: '24px 0', textAlign: 'center' }}>正在读取正文内容…</div>
                    ) : previewText ? (
                      mdSourceMode ? (
                        <pre style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: `${Math.round(12.5 * (zoom / 100))}px`, lineHeight: 1.65, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' }}>{previewText}</pre>
                      ) : (
                        <div className="dsh-v14-md-view" style={{ fontSize: `${Math.round(14 * (zoom / 100))}px` }} dangerouslySetInnerHTML={{ __html: renderedMd.html }} />
                      )
                    ) : (
                      <div style={{ color: 'var(--ik-hint)', textAlign: 'center', padding: 24 }}>（暂无可展示文本内容）</div>
                    )}
                  </div>
                )}
              </div>

              {/* 底部浮动视图控制 Dock（对齐 interact.html #dock） */}
              {!isAudio && !isVideo && (
                <div className="dsh-ik-dock">
                  <button type="button" className="dsh-ik-ib" style={{ width: 26, height: 26 }} title="缩小" onClick={() => setZoom(z => Math.max(60, z - 15))}><ZoomOut size={14} /></button>
                  <button type="button" className="dsh-ik-btn is-sm is-ghost" style={{ minWidth: 44, padding: '0 4px' }} onClick={() => setZoom(100)}>{zoom}%</button>
                  <button type="button" className="dsh-ik-ib" style={{ width: 26, height: 26 }} title="放大" onClick={() => setZoom(z => Math.min(200, z + 15))}><ZoomIn size={14} /></button>
                  {previewText && (
                    <>
                      <span style={{ width: 1, height: 16, background: 'var(--ik-line)', margin: '0 3px' }} />
                      <button type="button" className="dsh-ik-btn is-sm is-ghost" onClick={() => { void navigator.clipboard?.writeText(previewText); notify('已复制正文文字') }}>
                        <Copy size={13} />复制
                      </button>
                      {(!hasNativeFrame || previewMode === 'text') && !editingDoc && (
                        <button type="button" className="dsh-ik-btn is-sm is-ghost" onClick={() => setMdSourceMode(v => !v)}>
                          {mdSourceMode ? '富文本' : '源码'}
                        </button>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </section>

      {/* ==================== 右栏：#chat 资料对话（可收起/拖拽） ==================== */}
      {chatOpen && (
        <>
          <div
            className={`dsh-ik-grip${draggingGrip === 'chat' ? ' is-dragging' : ''}`}
            role="separator"
            aria-orientation="vertical"
            onMouseDown={() => setDraggingGrip('chat')}
          />
          <aside className="dsh-ik-panel dsh-ik-chat" style={{ width: chatWidth }}>
            <div className="dsh-ik-subhead">
              <h2>资料对话</h2>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <button
                  type="button"
                  className="dsh-ik-btn is-sm"
                  title="将最新 AI 回答或选中文字沉淀入资料库"
                  onClick={() => {
                    const root = chatWrapRef.current
                    const sel = window.getSelection()?.toString().trim() ?? ''
                    if (sel.length >= 4 && root?.contains(window.getSelection()?.anchorNode ?? null)) {
                      void saveFromChat('selection', sel); return
                    }
                    const nodes = root ? Array.from(root.querySelectorAll('[data-role="assistant"], .markdown-body, article, [class*="assistant"], [class*="message"]')) : []
                    const lastText = nodes.reverse().map(n => (n.textContent ?? '').trim()).find(t => t.length >= 8)
                    if (lastText) {
                      void saveFromChat('full_reply', lastText, `chat:${lastText.slice(0, 64)}:${lastText.length}`)
                      return
                    }
                    const manual = window.prompt('输入或粘贴需要沉淀入资料库的对话内容：')
                    if (manual?.trim()) void saveFromChat('full_reply', manual.trim())
                  }}
                >
                  <FolderPlus size={13} />加入资料库
                </button>
                <button type="button" className="dsh-ik-ib" title="收起对话" onClick={() => setChatOpen(false)}><PanelRightClose size={16} /></button>
              </div>
            </div>

            {activeDoc && (
              <div className="dsh-ik-note is-info" style={{ padding: '6px 12px' }}>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>已引用《<strong>{activeDoc.title}</strong>》</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                  {activeDoc.sourceSessionId && activeDoc.sourceSessionId !== 'manual-upload' && (
                    <button type="button" className="dsh-ik-btn is-sm is-ghost" style={{ color: 'var(--ik-hi)' }} onClick={() => setChatSessionOverride(activeDoc.sourceSessionId)}>来源会话</button>
                  )}
                  <button type="button" className="dsh-ik-ib" style={{ width: 22, height: 22 }} title="移除引用" onClick={() => setActiveDoc(undefined)}><X size={12} /></button>
                </div>
              </div>
            )}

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
                    x: Math.min(Math.max(12, rect.left + rect.width / 2 - 64), window.innerWidth - 160),
                    y: Math.max(56, rect.top - 36),
                  })
                } else if (chatSelectionPop) {
                  setChatSelectionPop(undefined)
                }
              }}
            >
              {props.renderChatPane ? props.renderChatPane(activeDoc, chatSessionOverride) : (
                <div className="dsh-v14-empty">点击左侧资料即可自动带入对话上下文</div>
              )}
            </div>

            {chatSelectionPop && (
              <button
                type="button"
                className="dsh-ik-btn is-primary is-sm"
                style={{ position: 'fixed', left: chatSelectionPop.x, top: chatSelectionPop.y, zIndex: 1600, boxShadow: 'var(--ik-shadow)' }}
                onMouseDown={e => e.preventDefault()}
                onClick={() => { void saveFromChat('selection', chatSelectionPop.text) }}
              >
                <FolderPlus size={13} />圈选加入资料库
              </button>
            )}
          </aside>
        </>
      )}

      {/* ==================== 统一 Popover / 右键菜单 ==================== */}
      {popover && (
        <div className="dsh-ik-popover" style={{ left: popover.x, top: popover.y }} onClick={e => e.stopPropagation()} onContextMenu={e => e.preventDefault()}>
          {popover.kind === 'add' && (
            <>
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { setPopover(undefined); setUploadTargetOverride(''); fileInputRef.current?.click() }}><Upload size={14} />上传本地文件（支持批量）</button>
              <button type="button" className="dsh-v14-ctx-item" onClick={async () => {
                setPopover(undefined)
                const url = window.prompt('粘贴 http(s) 网页链接（内置 Defuddle 自动清洗正文）：')
                if (!url?.trim()) return
                try { await apiJson(apiBase, 'web-clip', { method: 'POST', body: JSON.stringify({ url: url.trim() }) }); notify('已提交网页剪藏'); window.setTimeout(() => { void reloadAllRef.current() }, 1200) } catch (err) { notify(String(err)) }
              }}><Link2 size={14} />粘贴网页链接</button>
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { setPopover(undefined); setCreateFileModal({ kind: 'md', title: '', folderId: '', busy: false }) }}><FilePlus2 size={14} />新建文件（MD / Office / HTML）</button>
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { setPopover(undefined); void createFolderPrompt('') }}><FolderPlus size={14} />新建文件夹（最多 3 级）</button>
              <div className="dsh-v14-ctx-sep" />
              <a className="dsh-v14-ctx-item" href={`${apiBase}/documents/export?format=csv`} target="_blank" rel="noreferrer" onClick={() => setPopover(undefined)}><Download size={14} />导出资料清单 (CSV)</a>
              <a className="dsh-v14-ctx-item" href={`${apiBase}/documents/export?format=xlsx`} target="_blank" rel="noreferrer" onClick={() => setPopover(undefined)}><Download size={14} />导出资料清单 (XLSX)</a>
            </>
          )}

          {popover.kind === 'filter' && (
            <div style={{ padding: 8, display: 'flex', flexDirection: 'column', gap: 8, width: 220 }}>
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
              {tags.length > 0 && (
                <select className="dsh-v14-select" value={tagFilter} onChange={e => setTagFilter(e.target.value)}>
                  <option value="">全部标签</option>
                  {tags.map(t => <option key={t.id} value={t.name}>#{t.name} ({t.docCount})</option>)}
                </select>
              )}
              {hasFilters && (
                <button type="button" className="dsh-ik-btn is-sm" onClick={() => { setSourceFilter(''); setFormatFilter(''); setStatusFilter(''); setTagFilter(''); setPopover(undefined) }}>清空筛选</button>
              )}
            </div>
          )}

          {popover.kind === 'sort' && (
            <>
              {[
                ['updatedAt', 'desc', '按更新时间（最新优先）'],
                ['createdAt', 'desc', '按创建时间（最新优先）'],
                ['title', 'asc', '按名称 A - Z'],
                ['sizeBytes', 'desc', '按文件大小（从大到小）'],
              ].map(([b, o, label]) => (
                <button
                  key={`${b}:${o}`}
                  type="button"
                  className="dsh-v14-ctx-item"
                  style={{ fontWeight: sortBy === b && sortOrder === o ? 600 : 400, color: sortBy === b && sortOrder === o ? 'var(--ik-hi)' : undefined }}
                  onClick={() => { setSortBy(b!); setSortOrder(o === 'asc' ? 'asc' : 'desc'); setPopover(undefined) }}
                >
                  {label}
                </button>
              ))}
            </>
          )}

          {popover.kind === 'doc' && (
            <>
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { const d = popover.doc; setPopover(undefined); openPreview(d) }}><FileText size={14} />预览资料</button>
              {(isOfficeFormat(popover.doc.format) || ['md', 'txt', 'html', 'htm'].includes(popover.doc.format.toLowerCase())) && (
                <button type="button" className="dsh-v14-ctx-item" onClick={() => { const d = popover.doc; setPopover(undefined); startEditDoc(d) }}><Edit3 size={14} />{isOfficeFormat(popover.doc.format) ? 'Univer 在线编辑' : '在线编辑'}</button>
              )}
              {props.onOpenEditor && !isOfficeFormat(popover.doc.format) && ['md', 'txt', 'html', 'htm'].includes(popover.doc.format.toLowerCase()) && (
                <button type="button" className="dsh-v14-ctx-item" onClick={() => { const d = popover.doc; setPopover(undefined); props.onOpenEditor?.(d) }}><ExternalLink size={14} />完整编辑器（BlockNote / 修改树）</button>
              )}
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { const d = popover.doc; setPopover(undefined); setActiveDoc(d); setChatOpen(true) }}><MessageSquare size={14} />围绕此资料对话</button>
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { const d = popover.doc; setPopover(undefined); setActiveDoc(d); setInfoModalOpen(true) }}><Info size={14} />资料详细信息</button>
              <div className="dsh-v14-ctx-sep" />
              <button type="button" className="dsh-v14-ctx-item" onClick={async () => {
                const d = popover.doc; setPopover(undefined)
                const raw = window.prompt(`设置「${d.title}」的标签（逗号分隔，最多 10 个）：`, d.tags.join(', '))
                if (raw === null) return
                try {
                  await apiJson(apiBase, 'documents/batch-tags', { method: 'POST', body: JSON.stringify({ ids: [d.id], mode: 'set', tags: raw.split(/[,，]/u).map(s => s.trim()).filter(Boolean) }) })
                  notify('标签已更新'); await reloadAllRef.current()
                } catch (err) { notify(String(err)) }
              }}><Tag size={14} />管理标签</button>
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { const d = popover.doc; setPopover(undefined); void renameDocPrompt(d) }}><Edit3 size={14} />重命名</button>
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { const d = popover.doc; setPopover(undefined); setMoveModal({ ids: [d.id], label: `《${d.title}》`, targetFolderId: d.folderId }) }}><FolderInput size={14} />移动到文件夹…</button>
              <a className="dsh-v14-ctx-item" href={`${apiBase}/docs/${encodeURIComponent(popover.doc.id)}/file?download=1`} target="_blank" rel="noreferrer" onClick={() => setPopover(undefined)}><Download size={14} />下载原件</a>
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { const d = popover.doc; setPopover(undefined); void archiveToggleDoc(d) }}>
                {popover.doc.archived ? <><ArchiveRestore size={14} />取消归档</> : <><Archive size={14} />归档</>}
              </button>
              <div className="dsh-v14-ctx-sep" />
              <button type="button" className="dsh-v14-ctx-item is-danger" onClick={() => { const d = popover.doc; setPopover(undefined); void deleteDocPermanent(d) }}><Trash2 size={14} />永久删除</button>
            </>
          )}

          {popover.kind === 'folder' && (
            <>
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { const f = popover.folder; setPopover(undefined); setCreateFileModal({ kind: 'md', title: '', folderId: f.id, busy: false }) }}><FilePlus2 size={14} />在此新建文件…</button>
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { const f = popover.folder; setPopover(undefined); setUploadTargetOverride(f.id); fileInputRef.current?.click() }}><Upload size={14} />上传文件到此文件夹</button>
              {popover.folder.depth < 3 && (
                <button type="button" className="dsh-v14-ctx-item" onClick={() => { const f = popover.folder; setPopover(undefined); void createFolderPrompt(f.id) }}><FolderPlus size={14} />新建子文件夹</button>
              )}
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { const f = popover.folder; setPopover(undefined); void renameFolderPrompt(f) }}><Edit3 size={14} />重命名文件夹</button>
              <div className="dsh-v14-ctx-sep" />
              <button type="button" className="dsh-v14-ctx-item is-danger" onClick={() => { const f = popover.folder; setPopover(undefined); void deleteFolderPrompt(f) }}><Trash2 size={14} />删除文件夹</button>
            </>
          )}

          {popover.kind === 'area' && (
            <>
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { setPopover(undefined); setUploadTargetOverride(''); fileInputRef.current?.click() }}><Upload size={14} />上传本地文件</button>
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { setPopover(undefined); setCreateFileModal({ kind: 'md', title: '', folderId: '', busy: false }) }}><FilePlus2 size={14} />新建文件…</button>
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { setPopover(undefined); void createFolderPrompt('') }}><FolderPlus size={14} />新建文件夹</button>
              <div className="dsh-v14-ctx-sep" />
              <button type="button" className="dsh-v14-ctx-item" onClick={() => { setPopover(undefined); void reloadAllRef.current() }}><RefreshCw size={14} />刷新资料库</button>
            </>
          )}
        </div>
      )}

      {/* ==================== 弹窗 1：资料详细信息（文件位置 / 引用反查 / 180 天操作日志） ==================== */}
      {infoModalOpen && activeDoc && (
        <div className="dsh-v14-modal-mask" onMouseDown={() => setInfoModalOpen(false)}>
          <div className="dsh-v14-modal" style={{ width: 520, maxHeight: '84vh', overflowY: 'auto' }} onMouseDown={e => e.stopPropagation()}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ fontSize: 15.5, fontWeight: 700, color: 'var(--ik-ti)' }}>资料详细信息</div>
              <button type="button" className="dsh-ik-ib" onClick={() => setInfoModalOpen(false)}><X size={16} /></button>
            </div>
            <div className="dsh-v14-meta-grid">
              <span>名称：<strong>{activeDoc.title}</strong></span>
              <span>原文件名：{activeDoc.originalFilename || activeDoc.title}</span>
              <span>来源：{activeDoc.sourceLabel}</span>
              <span>格式：{activeDoc.format.toUpperCase()} · {fmtBytes(activeDoc.sizeBytes)}</span>
              <span>目录位置：{activeDoc.folderPath || '未分类'}</span>
              <span>页数 / 字数：{activeDoc.pageCount ? `${activeDoc.pageCount} 页` : activeDoc.charCount ? `${activeDoc.charCount} 字` : '—'}</span>
              <span>更新时间：{activeDoc.updatedAt.slice(0, 16).replace('T', ' ')}</span>
              <span>更新人：{activeDoc.updatedBy}</span>
            </div>
            <div style={{ padding: '10px 12px', borderRadius: 9, background: 'var(--ik-paper)', fontSize: 12, display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ fontWeight: 600, color: 'var(--ik-ti)' }}>文件位置</div>
              <code style={{ wordBreak: 'break-all', fontSize: 11.5, color: 'var(--ik-mut)' }}>
                {activeDoc.filePath || activeDoc.sourceUrl || '仅存储在数据库（纯文本 / 对话沉淀 / 网页剪藏）'}
              </code>
              {activeDoc.filePath && (
                <div style={{ display: 'flex', gap: 6 }}>
                  <button type="button" className="dsh-ik-btn is-sm" onClick={() => { void navigator.clipboard?.writeText(activeDoc.filePath!); notify('已复制文件路径') }}><Copy size={12} />复制路径</button>
                  <button type="button" className="dsh-ik-btn is-sm" onClick={async () => {
                    try { await apiJson(apiBase, `documents/${encodeURIComponent(activeDoc.id)}/reveal`, { method: 'POST' }) } catch (err) { notify(err instanceof Error ? err.message : String(err)) }
                  }}><Folder size={12} />定位文件</button>
                </div>
              )}
            </div>
            <details className="dsh-v14-accordion" open>
              <summary>引用反查（被引用 {citations.length} 次）</summary>
              <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                {citations.length === 0 ? <div style={{ fontSize: 12, color: 'var(--ik-hint)' }}>暂无对话引用记录</div> : citations.map(c => (
                  <div key={c.id} style={{ fontSize: 12, padding: '6px 8px', borderRadius: 6, background: 'var(--ik-paper)' }}>
                    <span style={{ fontWeight: 600, color: c.status === 'valid' ? 'var(--ik-ok)' : 'var(--ik-warn)' }}>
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
                {auditLogs.length === 0 ? <div style={{ fontSize: 12, color: 'var(--ik-hint)' }}>暂无操作记录</div> : auditLogs.map(log => (
                  <div key={log.id} style={{ fontSize: 12, color: 'var(--ik-mut)', display: 'flex', justifyContent: 'space-between' }}>
                    <span>{log.actor} · <strong>{log.action}</strong></span>
                    <span style={{ color: 'var(--ik-hint)' }}>{log.createdAt.slice(0, 16).replace('T', ' ')}</span>
                  </div>
                ))}
              </div>
            </details>
          </div>
        </div>
      )}

      {/* ==================== 弹窗 2：自定义标签管理 ==================== */}
      {tagModalOpen && (
        <div className="dsh-v14-modal-mask" onMouseDown={() => setTagModalOpen(false)}>
          <div className="dsh-v14-modal" onMouseDown={e => e.stopPropagation()}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--ik-ti)' }}>自定义标签管理</div>
              <button type="button" className="dsh-ik-btn is-sm is-primary" onClick={async () => {
                const name = window.prompt('新建标签（≤20 字）：')
                if (!name?.trim()) return
                try { await apiJson(apiBase, 'tags', { method: 'POST', body: JSON.stringify({ name: name.trim() }) }); await reloadAllRef.current() } catch (err) { notify(String(err)) }
              }}><Plus size={13} />新建标签</button>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 280, overflowY: 'auto' }}>
              {tags.length === 0 ? <div style={{ fontSize: 12.5, color: 'var(--ik-hint)', padding: '12px 0' }}>暂无自定义标签</div> : tags.map(t => (
                <div key={t.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px', borderRadius: 8, background: 'var(--ik-paper)' }}>
                  <button type="button" className="dsh-ik-chip" onClick={() => { setTagFilter(t.name); setTagModalOpen(false) }}>#{t.name} ({t.docCount})</button>
                  <button type="button" className="dsh-ik-btn is-sm is-ghost" style={{ marginLeft: 'auto' }} onClick={async () => {
                    const next = window.prompt(`重命名标签「#${t.name}」：`, t.name)
                    if (!next?.trim() || next.trim() === t.name) return
                    try { await apiJson(apiBase, `tags/${encodeURIComponent(t.id)}`, { method: 'PATCH', body: JSON.stringify({ name: next.trim() }) }); await reloadAllRef.current() } catch (err) { notify(String(err)) }
                  }}>重命名</button>
                  <button type="button" className="dsh-ik-ib is-danger" style={{ width: 26, height: 26 }} onClick={async () => {
                    if (!window.confirm(`删除标签「#${t.name}」？（仅解除资料关联，不删除资料）`)) return
                    try { await apiJson(apiBase, `tags/${encodeURIComponent(t.id)}`, { method: 'DELETE' }); if (tagFilter === t.name) setTagFilter(''); await reloadAllRef.current() } catch (err) { notify(String(err)) }
                  }}><Trash2 size={13} /></button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* ==================== 弹窗 3：新建文件 ==================== */}
      {createFileModal && (
        <div className="dsh-v14-modal-mask" onMouseDown={() => { if (!createFileModal.busy) setCreateFileModal(undefined) }}>
          <div className="dsh-v14-modal" onMouseDown={e => e.stopPropagation()}>
            <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--ik-ti)' }}>新建文件</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 6 }}>
              {NEW_FILE_KINDS.map(item => (
                <button
                  key={item.kind}
                  type="button"
                  className={`dsh-ik-btn is-sm${createFileModal.kind === item.kind ? ' is-primary' : ''}`}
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
              placeholder="输入文件名称（如：项目周报）"
            />
            <div style={{ fontSize: 12, color: 'var(--ik-hint)' }}>
              保存位置：<strong>{createFileModal.folderId ? (folders.find(f => f.id === createFileModal.folderId)?.path || '当前文件夹') : '未分类'}</strong>
            </div>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button type="button" className="dsh-ik-btn" disabled={createFileModal.busy} onClick={() => setCreateFileModal(undefined)}>取消</button>
              <button type="button" className="dsh-ik-btn is-primary" disabled={createFileModal.busy} onClick={() => { void submitCreateFile() }}>{createFileModal.busy ? '创建中…' : '创建'}</button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== 弹窗 4：移动到文件夹 ==================== */}
      {moveModal && (
        <div className="dsh-v14-modal-mask" onMouseDown={() => setMoveModal(undefined)}>
          <div className="dsh-v14-modal" onMouseDown={e => e.stopPropagation()}>
            <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--ik-ti)' }}>移动到文件夹</div>
            <div style={{ fontSize: 12.5, color: 'var(--ik-mut)' }}>将 {moveModal.label} 移动至：</div>
            <div className="dsh-v14-folder-pick">
              <button type="button" className={moveModal.targetFolderId === '' ? 'is-selected' : ''} onClick={() => setMoveModal(m => (m ? { ...m, targetFolderId: '' } : m))}>未分类</button>
              {folders.map(f => (
                <button
                  key={f.id}
                  type="button"
                  className={moveModal.targetFolderId === f.id ? 'is-selected' : ''}
                  style={{ paddingLeft: (f.depth - 1) * 18 + 10 }}
                  onClick={() => setMoveModal(m => (m ? { ...m, targetFolderId: f.id } : m))}
                >
                  {f.name}
                </button>
              ))}
            </div>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button type="button" className="dsh-ik-btn" onClick={() => setMoveModal(undefined)}>取消</button>
              <button type="button" className="dsh-ik-btn is-primary" onClick={() => { void moveDocsDirect(moveModal.ids, moveModal.targetFolderId) }}>确定移动</button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== 弹窗 5：同名冲突三选一 ==================== */}
      {conflictModal && (
        <div className="dsh-v14-modal-mask" onMouseDown={() => setConflictModal(undefined)}>
          <div className="dsh-v14-modal" onMouseDown={e => e.stopPropagation()}>
            <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--ik-ti)' }}>已存在同名资料</div>
            <p style={{ margin: 0, color: 'var(--ik-mut)', lineHeight: 1.5 }}>{conflictModal.message}</p>
            <div style={{ fontSize: 12, padding: '8px 10px', borderRadius: 8, background: 'var(--ik-paper)', color: 'var(--ik-mut)' }}>
              选择「保留两份」将自动命名为：<strong>{conflictModal.suggestedName}</strong>
            </div>
            {conflictModal.remaining.length > 0 && (
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: 'var(--ik-mut)', cursor: 'pointer' }}>
                <input type="checkbox" checked={applyAllConflict} onChange={e => setApplyAllConflict(e.target.checked)} />
                其余 {conflictModal.remaining.length} 个文件遇同名时同样处理
              </label>
            )}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 4 }}>
              <button type="button" className="dsh-ik-btn" onClick={() => {
                const m = conflictModal; const all = applyAllConflict; setConflictModal(undefined)
                if (m.remaining.length > 0 && !all) void uploadQueue(m.remaining, m.folderId)
              }}>跳过</button>
              <button type="button" className="dsh-ik-btn" onClick={() => {
                const m = conflictModal; const all = applyAllConflict; setConflictModal(undefined)
                void uploadQueue([m.file], m.folderId, 'keep_both').then(() => {
                  if (m.remaining.length > 0) void uploadQueue(m.remaining, m.folderId, all ? 'keep_both' : undefined)
                })
              }}>保留两份</button>
              <button type="button" className="dsh-ik-btn is-primary" onClick={() => {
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
