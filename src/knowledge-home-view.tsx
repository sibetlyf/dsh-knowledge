import { useEffect, useMemo, useRef, useState } from 'react'
import { NEW_FILE_KINDS, type NewFileKind } from './new-file-templates.js'
import { HighlightText } from './search-highlight.js'

export interface HomeDocItem {
  id: string
  title: string
  knowledgeBaseId: string
  baseName: string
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

export interface HomeBaseItem {
  id: string
  name: string
  count: number
}

export interface HomeConnectorItem {
  id: string
  label: string
  status: 'ready' | 'needs_auth' | 'not_installed'
}

export type HomeNavKey = 'recent' | 'tasks' | 'mine' | 'team' | 'ciri' | 'ai' | `connector:${string}`

export interface UploadProgressView {
  total: number
  done: number
  succeeded: number
  failed: number
  current: string
  targetLabel?: string
}

export interface KnowledgeHomeViewProps {
  docs: readonly HomeDocItem[]
  bases: readonly HomeBaseItem[]
  connectors: readonly HomeConnectorItem[]
  teamSyncEnabled?: boolean
  connectorsEnabled?: boolean
  showCiriBase?: boolean
  showAiBase?: boolean
  storageStats?: { totalBytes: number; totalDocs: number }
  documentOverview?: { total: number; totalBytes: number; byExtension: Array<{ extension: string; count: number; bytes: number }> }
  uploading?: boolean
  uploadProgress?: UploadProgressView
  loading: boolean
  activeNav: HomeNavKey
  onSelectNav: (nav: HomeNavKey) => void
  onOpenDoc: (doc: HomeDocItem) => void
  onRowMenu: (doc: HomeDocItem, event: React.MouseEvent) => void
  onFolderMenu: (folderPath: string, docs: HomeDocItem[], event: React.MouseEvent) => void
  onAreaMenu: (event: React.MouseEvent) => void
  onOpenWiki: () => void
  onOpenConfig: (tab?: 'general' | 'connectors' | 'team') => void
  onNewFile: (kind: NewFileKind) => void
  onNewFolder: () => void
  customFolders: readonly string[]
  onUploadFiles: () => void
  onDropFiles: (files: File[], targetFolderPath?: string) => void
  onMoveDocToFolder: (doc: HomeDocItem, targetFolderPath: string) => void
  onBatchMoveDocs: (docs: HomeDocItem[], targetFolderPath: string) => Promise<void>
  onBatchDeleteDocs: (docs: HomeDocItem[]) => void
  onImportLink: () => void
  onImportFolder: () => void
}

interface FolderTreeNode {
  path: string
  name: string
  children: Map<string, FolderTreeNode>
  files: HomeDocItem[]
  totalCount: number
  totalBytes: number
  updatedAt: string
}

type FlatTreeRow =
  | { kind: 'folder'; node: FolderTreeNode; depth: number; expanded: boolean }
  | { kind: 'file'; doc: HomeDocItem; depth: number }

const DOC_DRAG_MIME = 'application/x-dsh-doc-id'
const REDUNDANT_PREFIXES = new Set(['上传文件', '会话产出', '外部文档', '外链文档', '文档', '制品', '默认', '未分组'])

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function formatRelativeDate(iso: string): string {
  if (!iso) return ''
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return iso.slice(0, 10)
  const diffMs = Date.now() - ts
  const diffMin = Math.floor(diffMs / 60_000)
  if (diffMin < 1) return '刚刚'
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return `${diffHour} 小时前`
  const diffDay = Math.floor(diffHour / 24)
  if (diffDay < 30) return `${diffDay} 天前`
  const d = new Date(ts)
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`
}

function extractFileExtension(raw: string | undefined): string {
  if (!raw) return ''
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed) return ''
  const leaf = trimmed.split(/[\\/]/u).pop() ?? ''
  // 若是归档生成的 Markdown 包装路径（如 report.pdf.md / test.pptx.md），先剥离末尾 .md 取真实扩展名
  const unwrapped = leaf.endsWith('.md') && /\.[a-z0-9]{2,6}\.md$/u.test(leaf)
    ? leaf.slice(0, -3)
    : leaf
  const dot = unwrapped.lastIndexOf('.')
  if (dot <= 0 || dot === unwrapped.length - 1) return ''
  return unwrapped.slice(dot + 1)
}

function fileBadge(doc: HomeDocItem): { label: string; bg: string; color: string; typeName: string } {
  const ext = extractFileExtension(doc.sourcePath)
    || extractFileExtension(doc.title)
    || extractFileExtension(doc.relPath)
  if (ext === 'pdf') return { label: 'PDF', bg: '#ef4444', color: '#fff', typeName: 'PDF 文档' }
  if (ext === 'html' || ext === 'htm') return { label: 'H', bg: '#6366f1', color: '#fff', typeName: 'HTML 网页' }
  if (ext === 'ppt' || ext === 'pptx') return { label: 'P', bg: '#f97316', color: '#fff', typeName: 'PPT 演示文稿' }
  if (ext === 'xls' || ext === 'xlsx' || ext === 'csv' || ext === 'tsv') return { label: 'X', bg: '#10b981', color: '#fff', typeName: 'Excel 表格' }
  if (ext === 'doc' || ext === 'docx') return { label: 'W', bg: '#2563eb', color: '#fff', typeName: 'Word 文档' }
  if (ext === 'txt' || ext === 'log') return { label: 'T', bg: '#64748b', color: '#fff', typeName: '纯文本' }
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg'].includes(ext)) return { label: '图', bg: '#06b6d4', color: '#fff', typeName: '图片' }
  if (['json', 'yaml', 'yml', 'xml', 'js', 'ts', 'tsx', 'jsx', 'py', 'go', 'rs', 'java', 'c', 'cpp', 'sh', 'sql', 'css'].includes(ext)) return { label: '{}', bg: '#4f46e5', color: '#fff', typeName: `${ext.toUpperCase()} 代码/配置` }
  if (['zip', 'tar', 'gz', '7z', 'rar'].includes(ext)) return { label: 'ZIP', bg: '#78716c', color: '#fff', typeName: '压缩包' }
  if (ext && ext !== 'md' && ext !== 'markdown') return { label: ext.slice(0, 3).toUpperCase(), bg: '#475569', color: '#fff', typeName: `${ext.toUpperCase()} 文件` }
  return { label: 'M', bg: '#0ea5e9', color: '#fff', typeName: 'Markdown 文档' }
}

function ownerOrSourceLabel(doc: HomeDocItem): string {
  if (doc.remoteProviderLabel) return doc.remoteProviderLabel
  if (doc.sourceSessionId) return '来自任务'
  if (doc.sourceOrigin === 'team-sync' || doc.baseName === '团队资料') return '团队'
  if (doc.sourceOrigin === 'favorite' || doc.baseName === '我的收藏') return '收藏'
  if (doc.baseName === 'Ciri 知识库' || doc.baseName === 'Ciri 大脑') return 'Ciri'
  return '个人'
}

/** 保留多级文件夹结构，同时仅剥离最外层冗余包装词（上传文件/会话产出等）。 */
function collectFolderDocs(node: FolderTreeNode): HomeDocItem[] {
  const result: HomeDocItem[] = [...node.files]
  for (const child of node.children.values()) {
    result.push(...collectFolderDocs(child))
  }
  return result
}

function splitFolderPath(group: string): string[] {
  const segs = group
    .split(/\s*(?:\/|·)\s*/u)
    .map(s => s.trim())
    .filter(Boolean)
  while (segs.length > 0 && REDUNDANT_PREFIXES.has(segs[0]!)) {
    segs.shift()
  }
  return segs
}

export function KnowledgeHomeView({
  docs,
  bases,
  connectors,
  teamSyncEnabled = false,
  connectorsEnabled = false,
  showCiriBase = false,
  showAiBase = false,
  storageStats,
  documentOverview,
  uploading,
  uploadProgress,
  loading,
  activeNav,
  onSelectNav,
  onOpenDoc,
  onRowMenu,
  onFolderMenu,
  onAreaMenu,
  onOpenWiki,
  onOpenConfig,
  onNewFile,
  onNewFolder,
  customFolders,
  onUploadFiles,
  onDropFiles,
  onMoveDocToFolder,
  onBatchMoveDocs,
  onBatchDeleteDocs,
  onImportLink,
  onImportFolder,
}: KnowledgeHomeViewProps) {
  const [searchOpen, setSearchOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [sortBy, setSortBy] = useState<'updated' | 'title'>('updated')
  const [newMenuOpen, setNewMenuOpen] = useState(false)
  const [expandedFolders, setExpandedFolders] = useState<ReadonlySet<string>>(() => new Set())
  const [dragOverFiles, setDragOverFiles] = useState(false)
  const [draggingDocId, setDraggingDocId] = useState<string>()
  const [dropTargetFolder, setDropTargetFolder] = useState<string>()
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [lastCheckedId, setLastCheckedId] = useState<string>()
  const [batchMoveOpen, setBatchMoveOpen] = useState(false)
  const [batchMoveFolder, setBatchMoveFolder] = useState('')
  const [batchBusy, setBatchBusy] = useState(false)
  const menuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setExpandedFolders(new Set())
    setSelectedIds(new Set())
  }, [activeNav])

  useEffect(() => {
    if (!newMenuOpen) return
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setNewMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [newMenuOpen])

  const hasCiriBase = showCiriBase && bases.some(b => b.name === 'Ciri 知识库' || b.name === 'Ciri 大脑')
  const hasAiBase = showAiBase && bases.some(b => b.name === 'AI 知识库' || b.name === 'AI 知识库（AI 写入）' || b.name === '默认知识库')
  const readyConnectors = connectorsEnabled ? connectors.filter(c => c.status === 'ready') : []
  const docsById = useMemo(() => new Map(docs.map(d => [d.id, d])), [docs])

  const viewTitle = useMemo(() => {
    if (activeNav === 'recent') return '最近'
    if (activeNav === 'tasks') return '来自任务'
    if (activeNav === 'mine') return '我的资料'
    if (activeNav === 'team') return '团队资料'
    if (activeNav === 'ciri') return 'Ciri 知识库'
    if (activeNav === 'ai') return 'AI 知识库'
    if (activeNav.startsWith('connector:')) {
      const id = activeNav.slice('connector:'.length)
      return connectors.find(c => c.id === id)?.label ?? id
    }
    return '我的资料'
  }, [activeNav, connectors])

  const scopedDocs = useMemo(() => {
    const q = search.trim().toLowerCase()
    return docs.filter(doc => {
      if (activeNav === 'tasks') {
        if (doc.baseName !== '会话文件' && !doc.sourceSessionId) return false
      } else if (activeNav === 'mine') {
        if (doc.baseName !== '我的上传' && doc.baseName !== '我的资料' && doc.baseName !== '我的收藏' && doc.baseName !== '网页抓取' && doc.baseName !== '会话文件') return false
      } else if (activeNav === 'team') {
        if (doc.baseName !== '团队资料') return false
      } else if (activeNav === 'ciri') {
        if (doc.baseName !== 'Ciri 知识库' && doc.baseName !== 'Ciri 大脑') return false
      } else if (activeNav === 'ai') {
        if (doc.baseName !== 'AI 知识库' && doc.baseName !== 'AI 知识库（AI 写入）' && doc.baseName !== '默认知识库') return false
      } else if (activeNav.startsWith('connector:')) {
        const pid = activeNav.slice('connector:'.length)
        if (doc.remoteProvider !== pid) return false
      } else if (activeNav === 'recent') {
        if (!showCiriBase && (doc.baseName === 'Ciri 知识库' || doc.baseName === 'Ciri 大脑')) return false
        if (!showAiBase && (doc.baseName === 'AI 知识库' || doc.baseName === 'AI 知识库（AI 写入）' || doc.baseName === '默认知识库')) return false
      }
      if (q.length > 0) {
        const hay = `${doc.title} ${doc.group} ${doc.baseName}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [activeNav, docs, search, showAiBase, showCiriBase])

  const flatMode = activeNav === 'recent' || search.trim().length > 0

  const rows = useMemo((): FlatTreeRow[] => {
    const sortDocs = (list: HomeDocItem[]) => [...list].sort((a, b) => {
      if (sortBy === 'title') return a.title.localeCompare(b.title, 'zh-CN')
      return (b.updatedAt || '').localeCompare(a.updatedAt || '')
    })
    if (flatMode) {
      return sortDocs(scopedDocs).map(doc => ({ kind: 'file', doc, depth: 0 }))
    }

    const root: FolderTreeNode = { path: '', name: '', children: new Map(), files: [], totalCount: 0, totalBytes: 0, updatedAt: '' }
    for (const folderPath of customFolders) {
      const segs = splitFolderPath(folderPath)
      let cur = root
      let acc = ''
      for (const seg of segs) {
        acc = acc ? `${acc}/${seg}` : seg
        let child = cur.children.get(seg)
        if (!child) {
          child = { path: acc, name: seg, children: new Map(), files: [], totalCount: 0, totalBytes: 0, updatedAt: '' }
          cur.children.set(seg, child)
        }
        cur = child
      }
    }
    for (const doc of scopedDocs) {
      const segs = splitFolderPath(doc.group)
      const docBytes = typeof doc.sizeBytes === 'number' && Number.isFinite(doc.sizeBytes) ? doc.sizeBytes : 0
      let cur = root
      let acc = ''
      for (const seg of segs) {
        acc = acc ? `${acc}/${seg}` : seg
        let child = cur.children.get(seg)
        if (!child) {
          child = { path: acc, name: seg, children: new Map(), files: [], totalCount: 0, totalBytes: 0, updatedAt: '' }
          cur.children.set(seg, child)
        }
        child.totalCount += 1
        child.totalBytes += docBytes
        if ((doc.updatedAt || '') > child.updatedAt) child.updatedAt = doc.updatedAt || ''
        cur = child
      }
      cur.files.push(doc)
    }

    const out: FlatTreeRow[] = []
    const walk = (node: FolderTreeNode, depth: number) => {
      const subFolders = [...node.children.values()].sort((a, b) =>
        sortBy === 'title' ? a.name.localeCompare(b.name, 'zh-CN') : b.updatedAt.localeCompare(a.updatedAt),
      )
      for (const folder of subFolders) {
        const expanded = expandedFolders.has(folder.path)
        out.push({ kind: 'folder', node: folder, depth, expanded })
        if (expanded) walk(folder, depth + 1)
      }
      for (const doc of sortDocs(node.files)) {
        out.push({ kind: 'file', doc, depth })
      }
    }
    walk(root, 0)
    return out
  }, [customFolders, expandedFolders, flatMode, scopedDocs, sortBy])

  const visibleFileRows = useMemo(
    () => rows.filter((r): r is Extract<FlatTreeRow, { kind: 'file' }> => r.kind === 'file').map(r => r.doc),
    [rows],
  )
  const selectedDocs = useMemo(
    () => visibleFileRows.filter(d => selectedIds.has(d.id)),
    [selectedIds, visibleFileRows],
  )
  const allVisibleSelected = visibleFileRows.length > 0 && visibleFileRows.every(d => selectedIds.has(d.id))

  const toggleSelectDoc = (docId: string, shiftKey: boolean) => {
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (shiftKey && lastCheckedId) {
        const ids = visibleFileRows.map(d => d.id)
        const a = ids.indexOf(lastCheckedId)
        const b = ids.indexOf(docId)
        if (a >= 0 && b >= 0) {
          const [start, end] = a < b ? [a, b] : [b, a]
          for (let i = start; i <= end; i++) next.add(ids[i]!)
          return next
        }
      }
      if (next.has(docId)) next.delete(docId)
      else next.add(docId)
      return next
    })
    setLastCheckedId(docId)
  }

  const toggleSelectAll = () => {
    if (allVisibleSelected) {
      setSelectedIds(new Set())
    } else {
      setSelectedIds(new Set(visibleFileRows.map(d => d.id)))
    }
  }

  const toggleFolder = (path: string) => {
    setExpandedFolders(prev => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const handleDropToFolder = (e: React.DragEvent, targetFolderPath: string) => {
    const docId = e.dataTransfer.getData(DOC_DRAG_MIME) || draggingDocId
    if (docId) {
      e.preventDefault()
      e.stopPropagation()
      setDraggingDocId(undefined)
      setDropTargetFolder(undefined)
      const doc = docsById.get(docId)
      if (doc) onMoveDocToFolder(doc, targetFolderPath)
      return
    }
    if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
      e.preventDefault()
      e.stopPropagation()
      setDragOverFiles(false)
      setDropTargetFolder(undefined)
      onDropFiles(Array.from(e.dataTransfer.files), targetFolderPath)
    }
  }

  return (
    <div
      className={`dsh-kn-home${dragOverFiles ? ' is-drag-over' : ''}`}
      onDragOver={e => {
        if (draggingDocId) return
        if (e.dataTransfer?.types?.includes('Files')) {
          e.preventDefault()
          setDragOverFiles(true)
        }
      }}
      onDragLeave={e => {
        if (e.currentTarget === e.target) setDragOverFiles(false)
      }}
      onDrop={e => {
        if (draggingDocId) {
          setDraggingDocId(undefined)
          setDropTargetFolder(undefined)
          return
        }
        e.preventDefault()
        setDragOverFiles(false)
        const dropped = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : []
        if (dropped.length > 0) onDropFiles(dropped)
      }}
    >
      <aside className="dsh-kn-home-nav" aria-label="资料库导航">
        <div className="dsh-kn-home-nav-head">
          <strong>资料库</strong>
          <div className="dsh-kn-home-nav-icons">
            <button
              type="button"
              title="搜索资料"
              aria-label="搜索资料"
              className={searchOpen ? 'is-active' : undefined}
              onClick={() => setSearchOpen(v => !v)}
            >🔍</button>
            <button
              type="button"
              title="资料库配置"
              aria-label="资料库配置"
              onClick={() => onOpenConfig('general')}
            >⚙</button>
          </div>
        </div>

        <nav className="dsh-kn-home-nav-list">
          <button type="button" className={`dsh-kn-home-nav-item${activeNav === 'recent' ? ' is-active' : ''}`} onClick={() => onSelectNav('recent')}>
            <span className="dsh-kn-home-nav-ic">🕒</span>
            <span>最近</span>
          </button>
          <button type="button" className={`dsh-kn-home-nav-item${activeNav === 'tasks' ? ' is-active' : ''}`} onClick={() => onSelectNav('tasks')}>
            <span className="dsh-kn-home-nav-ic">📁</span>
            <span>来自任务</span>
          </button>

          <div className="dsh-kn-home-nav-divider" />

          {/* 初始固定两个核心资料库：我的资料 + 团队资料 */}
          <button type="button" className={`dsh-kn-home-nav-item${activeNav === 'mine' ? ' is-active' : ''}`} onClick={() => onSelectNav('mine')}>
            <span className="dsh-kn-home-nav-ic">📂</span>
            <span>我的资料</span>
          </button>
          <button type="button" className={`dsh-kn-home-nav-item${activeNav === 'team' ? ' is-active' : ''}`} onClick={() => onSelectNav('team')}>
            <span className="dsh-kn-home-nav-ic">👥</span>
            <span>团队资料</span>
          </button>

          {hasCiriBase && (
            <button type="button" className={`dsh-kn-home-nav-item${activeNav === 'ciri' ? ' is-active' : ''}`} onClick={() => onSelectNav('ciri')}>
              <span className="dsh-kn-home-nav-ic">🧠</span>
              <span>Ciri 知识库</span>
            </button>
          )}
          {hasAiBase && (
            <button type="button" className={`dsh-kn-home-nav-item${activeNav === 'ai' ? ' is-active' : ''}`} onClick={() => onSelectNav('ai')}>
              <span className="dsh-kn-home-nav-ic">🤖</span>
              <span>AI 知识库</span>
            </button>
          )}
          <button type="button" className="dsh-kn-home-nav-item" onClick={onOpenWiki}>
            <span className="dsh-kn-home-nav-ic">🕸</span>
            <span>Wiki 与图谱</span>
          </button>

          {connectorsEnabled && readyConnectors.map(conn => {
            const key: HomeNavKey = `connector:${conn.id}`
            return (
              <button
                key={conn.id}
                type="button"
                className={`dsh-kn-home-nav-item${activeNav === key ? ' is-active' : ''}`}
                onClick={() => onSelectNav(key)}
              >
                <span className="dsh-kn-home-nav-ic">📄</span>
                <span>{conn.label}</span>
              </button>
            )
          })}

          {connectorsEnabled && (
            <button type="button" className="dsh-kn-home-nav-item is-muted" onClick={() => onOpenConfig('connectors')}>
              <span className="dsh-kn-home-nav-ic">⊞</span>
              <span>连接更多</span>
            </button>
          )}
        </nav>

        <footer className="dsh-kn-home-nav-foot">
          {storageStats
            ? `已使用 ${formatBytes(storageStats.totalBytes)} · ${storageStats.totalDocs} 篇`
            : `共 ${docs.length} 篇资料`}
        </footer>
      </aside>

      <main
        className="dsh-kn-home-main"
        onContextMenu={e => {
          const target = e.target as HTMLElement | null
          if (target?.closest('tr.dsh-kn-home-row:not(.is-folder)')) return
          e.preventDefault()
          e.stopPropagation()
          onAreaMenu(e)
        }}
      >
        <header className="dsh-kn-home-toolbar">
          <div className="dsh-kn-home-title-group">
            <h2>{viewTitle}</h2>
            {searchOpen && (
              <input
                type="search"
                className="dsh-kn-home-search"
                placeholder="搜索文件名或分组…"
                value={search}
                autoFocus
                onChange={e => setSearch(e.target.value)}
              />
            )}
          </div>
          <div className="dsh-kn-home-actions">
            <button
              type="button"
              className="dsh-kn-home-sort"
              title={sortBy === 'updated' ? '当前按修改时间排序，点击按名称排序' : '当前按名称排序，点击按修改时间排序'}
              onClick={() => setSortBy(s => (s === 'updated' ? 'title' : 'updated'))}
            >{sortBy === 'updated' ? '⇅ 时间' : '⇅ 名称'}</button>

            <div className="dsh-kn-home-new-wrap" ref={menuRef}>
              <button
                type="button"
                className="dsh-kn-home-new-btn"
                disabled={uploading}
                onClick={() => setNewMenuOpen(v => !v)}
              >{uploading ? '上传中…' : '＋ 新建'}</button>
              {newMenuOpen && (
                <div className="dsh-kn-home-new-menu" role="menu">
                  {NEW_FILE_KINDS.map(item => (
                    <button
                      key={item.kind}
                      type="button"
                      role="menuitem"
                      onClick={() => { setNewMenuOpen(false); onNewFile(item.kind) }}
                    >{item.icon} {item.label}</button>
                  ))}
                  <hr className="dsh-kn-menu-sep" />
                  <button type="button" role="menuitem" onClick={() => { setNewMenuOpen(false); onUploadFiles() }}>↑ 上传本地文件（支持批量/拖拽）</button>
                  <button type="button" role="menuitem" onClick={() => { setNewMenuOpen(false); onImportFolder() }}>📂 导入本地文件夹</button>
                  <button type="button" role="menuitem" onClick={() => { setNewMenuOpen(false); onImportLink() }}>🔗 添加链接</button>
                  <hr className="dsh-kn-menu-sep" />
                  <button type="button" role="menuitem" onClick={() => { setNewMenuOpen(false); onNewFolder() }}>📁 新建文件夹</button>
                </div>
              )}
            </div>
          </div>
        </header>

        {documentOverview !== undefined && documentOverview.total > 0 && (
          <div className="dsh-kn-home-overview-card" aria-label="知识库文件概览" data-knowledge-overview="1" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', margin: '8px 16px 0', padding: '6px 10px', border: '1px solid var(--border, #e2e8f0)', borderRadius: 8, background: 'var(--surface-2, rgba(248,250,252,0.72))', fontSize: 11.5, color: 'var(--text-secondary, #64748b)' }}>
            <strong style={{ color: 'var(--text, inherit)', fontWeight: 600 }}>📦 {documentOverview.total} 个文件</strong>
            <span>{formatBytes(documentOverview.totalBytes)}</span>
            {documentOverview.byExtension.slice(0, 6).map(item => {
              const ext = item.extension.toLowerCase()
              const label = ext === 'pdf' ? 'PDF' : ext === 'pptx' || ext === 'ppt' ? 'PPT' : ext === 'docx' || ext === 'doc' ? 'Word' : ext === 'xlsx' || ext === 'xls' ? 'Excel' : ext === 'md' || ext === 'markdown' ? 'Markdown' : ext === 'html' || ext === 'htm' ? 'HTML' : ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'].includes(ext) ? '图片' : ext.toUpperCase()
              return <span key={item.extension} title={`${item.count} 个 · ${formatBytes(item.bytes)}`} style={{ padding: '1px 6px', borderRadius: 999, border: '1px solid var(--border, #e2e8f0)', background: 'var(--background, #fff)', whiteSpace: 'nowrap' }}>{label} {item.count}</span>
            })}
            {documentOverview.byExtension.length > 6 && <span>+{documentOverview.byExtension.length - 6} 类</span>}
          </div>
        )}

        {uploadProgress && (
          <div className="dsh-kn-home-upload-bar" role="status">
            <span>
              正在上传到 <strong>{uploadProgress.targetLabel || '我的资料'}</strong>（{uploadProgress.done}/{uploadProgress.total}）：{uploadProgress.current || '处理中…'}
            </span>
            <div className="dsh-kn-home-upload-track">
              <div style={{ width: `${Math.round((uploadProgress.done / Math.max(1, uploadProgress.total)) * 100)}%` }} />
            </div>
          </div>
        )}

        {dragOverFiles && (
          <div className="dsh-kn-home-drop-banner">松开鼠标即可批量上传本地文件到资料库</div>
        )}

        {selectedDocs.length > 0 && (
          <div className="dsh-kn-home-batch-bar" role="region" aria-label="批量操作">
            <span>已选 <strong>{selectedDocs.length}</strong> 个文件</span>
            <button type="button" onClick={() => { setBatchMoveFolder(''); setBatchMoveOpen(true) }} disabled={batchBusy}>移动到文件夹…</button>
            <button
              type="button"
              className="is-danger"
              disabled={batchBusy}
              onClick={() => onBatchDeleteDocs(selectedDocs)}
            >批量删除</button>
            <button type="button" className="is-ghost" onClick={() => setSelectedIds(new Set())}>取消选择</button>
          </div>
        )}

        {draggingDocId && !flatMode && (
          <div
            className={`dsh-kn-home-root-drop${dropTargetFolder === '__root__' ? ' is-over' : ''}`}
            onDragOver={e => { e.preventDefault(); setDropTargetFolder('__root__') }}
            onDragLeave={() => setDropTargetFolder(cur => (cur === '__root__' ? undefined : cur))}
            onDrop={e => handleDropToFolder(e, '')}
          >拖放到此处移回根目录（拖到任意文件夹行可归入对应子目录）</div>
        )}

        <div className="dsh-kn-home-table-wrap">
          {activeNav === 'team' && !teamSyncEnabled && rows.length === 0 ? (
            <div className="dsh-kn-home-team-empty">
              <p>团队资料尚未配置同步源（支持 Git / Gitee / 本地云盘目录）。</p>
              <button type="button" className="dsh-kn-home-new-btn" onClick={() => onOpenConfig('team')}>去配置团队同步</button>
            </div>
          ) : (
            <table className={`dsh-kn-home-table${selectedDocs.length > 0 ? ' is-selecting' : ''}`}>
              <thead>
                <tr>
                  <th style={{ width: 32 }}>
                    <input
                      type="checkbox"
                      aria-label="全选当前列表文件"
                      checked={allVisibleSelected}
                      onChange={toggleSelectAll}
                    />
                  </th>
                  <th>名称</th>
                  <th style={{ width: 96 }}>大小</th>
                  <th style={{ width: 100 }}>来源</th>
                  <th style={{ width: 136 }}>修改时间</th>
                  <th style={{ width: 40 }} />
                </tr>
              </thead>
              <tbody>
                {loading && rows.length === 0 ? (
                  <tr><td colSpan={6} className="dsh-kn-home-empty">正在加载资料…</td></tr>
                ) : rows.length === 0 ? (
                  <tr><td colSpan={6} className="dsh-kn-home-empty">{search.trim() ? '没有匹配的资料' : '暂无文件，右键空白处、点击「＋ 新建」或直接拖拽文件到这里上传'}</td></tr>
                ) : rows.map(row => {
                  if (row.kind === 'folder') {
                    const isOver = dropTargetFolder === row.node.path
                    return (
                      <tr
                        key={`folder:${row.node.path}`}
                        className={`dsh-kn-home-row is-folder${row.expanded ? ' is-expanded' : ''}${isOver ? ' is-drop-target' : ''}`}
                        onClick={() => toggleFolder(row.node.path)}
                        onContextMenu={e => {
                          e.preventDefault()
                          e.stopPropagation()
                          onFolderMenu(row.node.path, collectFolderDocs(row.node), e)
                        }}
                        onDragOver={e => {
                          if (!draggingDocId && !e.dataTransfer?.types?.includes('Files')) return
                          e.preventDefault()
                          e.stopPropagation()
                          setDropTargetFolder(row.node.path)
                        }}
                        onDragLeave={() => setDropTargetFolder(cur => (cur === row.node.path ? undefined : cur))}
                        onDrop={e => handleDropToFolder(e, row.node.path)}
                      >
                        <td />
                        <td>
                          <div className="dsh-kn-home-name-cell" style={{ paddingLeft: row.depth * 22 }}>
                            <span className="dsh-kn-home-caret" aria-hidden="true">{row.expanded ? '▾' : '▸'}</span>
                            <span className="dsh-kn-home-folder-ic">📁</span>
                            <span className="dsh-kn-home-name">{row.node.name}</span>
                            <span className="dsh-kn-home-group-tag">{row.node.totalCount} 项</span>
                          </div>
                        </td>
                        <td className="dsh-kn-home-meta">{row.node.totalBytes > 0 ? formatBytes(row.node.totalBytes) : '—'}</td>
                        <td className="dsh-kn-home-meta">文件夹</td>
                        <td className="dsh-kn-home-meta">{formatRelativeDate(row.node.updatedAt)}</td>
                        <td className="dsh-kn-home-row-act" onClick={e => e.stopPropagation()}>
                          <button
                            type="button"
                            className="dsh-kn-home-more"
                            aria-label="文件夹操作"
                            title="更多操作"
                            onClick={e => onFolderMenu(row.node.path, collectFolderDocs(row.node), e)}
                          >⋯</button>
                        </td>
                      </tr>
                    )
                  }
                  const doc = row.doc
                  const badge = fileBadge(doc)
                  const checked = selectedIds.has(doc.id)
                  return (
                    <tr
                      key={doc.id}
                      draggable={!flatMode}
                      onDragStart={e => {
                        setDraggingDocId(doc.id)
                        e.dataTransfer.effectAllowed = 'move'
                        e.dataTransfer.setData(DOC_DRAG_MIME, doc.id)
                      }}
                      onDragEnd={() => {
                        setDraggingDocId(undefined)
                        setDropTargetFolder(undefined)
                      }}
                      className={`dsh-kn-home-row${draggingDocId === doc.id ? ' is-dragging' : ''}${checked ? ' is-selected' : ''}`}
                      onClick={() => onOpenDoc(doc)}
                      onContextMenu={e => { e.preventDefault(); e.stopPropagation(); onRowMenu(doc, e) }}
                    >
                      <td className="dsh-kn-home-check-cell" onClick={e => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          aria-label={`选择 ${doc.title}`}
                          checked={checked}
                          onChange={e => toggleSelectDoc(doc.id, (e.nativeEvent as MouseEvent).shiftKey === true)}
                        />
                      </td>
                      <td>
                        <div className="dsh-kn-home-name-cell" style={{ paddingLeft: row.depth * 22 + (flatMode ? 0 : 18) }}>
                          <span className="dsh-kn-home-badge" style={{ background: badge.bg, color: badge.color }}>{badge.label}</span>
                          <span className="dsh-kn-home-name"><HighlightText text={doc.title} query={search} /></span>
                          {flatMode && doc.group && <span className="dsh-kn-home-group-tag">{doc.group}</span>}
                        </div>
                      </td>
                      <td className="dsh-kn-home-meta">{typeof doc.sizeBytes === 'number' && doc.sizeBytes > 0 ? formatBytes(doc.sizeBytes) : '—'}</td>
                      <td className="dsh-kn-home-meta">{ownerOrSourceLabel(doc)}</td>
                      <td className="dsh-kn-home-meta">{formatRelativeDate(doc.updatedAt)}</td>
                      <td className="dsh-kn-home-row-act" onClick={e => e.stopPropagation()}>
                        <button
                          type="button"
                          className="dsh-kn-home-more-btn"
                          aria-label="更多操作"
                          onClick={e => onRowMenu(doc, e)}
                        >⋯</button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
          {rows.length > 0 && <div className="dsh-kn-home-end">已经到底了</div>}
        </div>
      </main>

      {batchMoveOpen && (
        <div className="dsh-knowledge-repo-menu-backdrop" style={{ zIndex: 230 }} onMouseDown={() => { if (!batchBusy) setBatchMoveOpen(false) }}>
          <form
            className="dsh-knowledge-repo-dialog"
            onMouseDown={e => e.stopPropagation()}
            onSubmit={async e => {
              e.preventDefault()
              setBatchBusy(true)
              try {
                await onBatchMoveDocs(selectedDocs, batchMoveFolder.trim())
                setSelectedIds(new Set())
                setBatchMoveOpen(false)
              } finally {
                setBatchBusy(false)
              }
            }}
          >
            <h4>批量移动 {selectedDocs.length} 个文件</h4>
            <label>
              <span>目标文件夹路径（支持多级如 <code>项目/方案</code>，留空移回根目录）</span>
              <input type="text" value={batchMoveFolder} placeholder="例如：项目看板/设计稿" autoFocus onChange={e => setBatchMoveFolder(e.target.value)} />
            </label>
            <footer>
              <button type="submit" disabled={batchBusy}>{batchBusy ? '移动中…' : '确定移动'}</button>
              <button type="button" disabled={batchBusy} onClick={() => setBatchMoveOpen(false)}>取消</button>
            </footer>
          </form>
        </div>
      )}
    </div>
  )
}
