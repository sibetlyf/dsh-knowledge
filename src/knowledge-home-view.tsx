import { useEffect, useMemo, useRef, useState } from 'react'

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
}

export interface KnowledgeHomeViewProps {
  docs: readonly HomeDocItem[]
  bases: readonly HomeBaseItem[]
  connectors: readonly HomeConnectorItem[]
  showTeamBase?: boolean
  showCiriBase?: boolean
  showAiBase?: boolean
  storageStats?: { totalBytes: number; totalDocs: number }
  uploading?: boolean
  uploadProgress?: UploadProgressView
  loading: boolean
  activeNav: HomeNavKey
  onSelectNav: (nav: HomeNavKey) => void
  onOpenDoc: (doc: HomeDocItem) => void
  onRowMenu: (doc: HomeDocItem, event: React.MouseEvent) => void
  onOpenWiki: () => void
  onOpenConfig: (tab?: 'general' | 'connectors') => void
  onNewMarkdown: () => void
  onUploadFiles: () => void
  onDropFiles: (files: File[]) => void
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

function fileBadge(doc: HomeDocItem): { label: string; bg: string; color: string } {
  const ref = (doc.sourcePath || doc.relPath || doc.title).toLowerCase()
  if (ref.endsWith('.pdf')) return { label: 'P', bg: '#ef4444', color: '#fff' }
  if (ref.endsWith('.html') || ref.endsWith('.htm')) return { label: 'H', bg: '#6366f1', color: '#fff' }
  if (ref.endsWith('.ppt') || ref.endsWith('.pptx')) return { label: 'P', bg: '#f97316', color: '#fff' }
  if (ref.endsWith('.xls') || ref.endsWith('.xlsx') || ref.endsWith('.csv')) return { label: 'X', bg: '#10b981', color: '#fff' }
  if (ref.endsWith('.doc') || ref.endsWith('.docx')) return { label: 'W', bg: '#2563eb', color: '#fff' }
  return { label: 'M', bg: '#0ea5e9', color: '#fff' }
}

function ownerOrSourceLabel(doc: HomeDocItem): string {
  if (doc.remoteProviderLabel) return doc.remoteProviderLabel
  if (doc.sourceSessionId) return '来自任务'
  if (doc.sourceOrigin === 'team-sync' || doc.baseName === '团队资料') return '团队'
  if (doc.sourceOrigin === 'favorite' || doc.baseName === '我的收藏') return '收藏'
  if (doc.baseName === 'Ciri 知识库' || doc.baseName === 'Ciri 大脑') return 'Ciri'
  return '个人'
}

function splitFolderSegments(group: string): string[] {
  return group
    .split(/\s*(?:\/|·)\s*/u)
    .map(s => s.trim())
    .filter(Boolean)
}

export function KnowledgeHomeView({
  docs,
  bases,
  connectors,
  showTeamBase = false,
  showCiriBase = false,
  showAiBase = false,
  storageStats,
  uploading,
  uploadProgress,
  loading,
  activeNav,
  onSelectNav,
  onOpenDoc,
  onRowMenu,
  onOpenWiki,
  onOpenConfig,
  onNewMarkdown,
  onUploadFiles,
  onDropFiles,
  onImportLink,
  onImportFolder,
}: KnowledgeHomeViewProps) {
  const [searchOpen, setSearchOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [sortBy, setSortBy] = useState<'updated' | 'title'>('updated')
  const [newMenuOpen, setNewMenuOpen] = useState(false)
  const [expandedFolders, setExpandedFolders] = useState<ReadonlySet<string>>(() => new Set())
  const [dragOver, setDragOver] = useState(false)
  const [areaMenu, setAreaMenu] = useState<{ x: number; y: number }>()
  const menuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setExpandedFolders(new Set())
  }, [activeNav])

  useEffect(() => {
    if (!newMenuOpen) return
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setNewMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [newMenuOpen])

  // 默认只展示「来自任务」+「我的资料」两个核心库；其余扩展库仅在配置里明确勾选开启后才展示
  const hasTeamBase = showTeamBase && bases.some(b => b.name === '团队资料')
  const hasCiriBase = showCiriBase && bases.some(b => b.name === 'Ciri 知识库' || b.name === 'Ciri 大脑')
  const hasAiBase = showAiBase && bases.some(b => b.name === 'AI 知识库' || b.name === 'AI 知识库（AI 写入）' || b.name === '默认知识库')
  const readyConnectors = connectors.filter(c => c.status === 'ready')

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
        if (doc.baseName !== '我的上传' && doc.baseName !== '我的资料' && doc.baseName !== '我的收藏' && doc.baseName !== '网页抓取') return false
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
        if (!showTeamBase && doc.baseName === '团队资料') return false
        if (!showCiriBase && (doc.baseName === 'Ciri 知识库' || doc.baseName === 'Ciri 大脑')) return false
        if (!showAiBase && (doc.baseName === 'AI 知识库' || doc.baseName === 'AI 知识库（AI 写入）' || doc.baseName === '默认知识库')) return false
      }
      if (q.length > 0) {
        const hay = `${doc.title} ${doc.group} ${doc.baseName}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [activeNav, docs, search, showAiBase, showCiriBase, showTeamBase])

  // 最近视图或搜索态平铺展示；其余视图按树形行内展开（点击文件夹直接原地展开/折叠）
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
    for (const doc of scopedDocs) {
      const segs = splitFolderSegments(doc.group)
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
  }, [expandedFolders, flatMode, scopedDocs, sortBy])

  const toggleFolder = (path: string) => {
    setExpandedFolders(prev => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  return (
    <div
      className={`dsh-kn-home${dragOver ? ' is-drag-over' : ''}`}
      onDragOver={e => {
        if (e.dataTransfer?.types?.includes('Files')) {
          e.preventDefault()
          setDragOver(true)
        }
      }}
      onDragLeave={e => {
        if (e.currentTarget === e.target) setDragOver(false)
      }}
      onDrop={e => {
        e.preventDefault()
        setDragOver(false)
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

          <button type="button" className={`dsh-kn-home-nav-item${activeNav === 'mine' ? ' is-active' : ''}`} onClick={() => onSelectNav('mine')}>
            <span className="dsh-kn-home-nav-ic">📂</span>
            <span>我的资料</span>
          </button>
          {hasTeamBase && (
            <button type="button" className={`dsh-kn-home-nav-item${activeNav === 'team' ? ' is-active' : ''}`} onClick={() => onSelectNav('team')}>
              <span className="dsh-kn-home-nav-ic">👥</span>
              <span>团队资料</span>
            </button>
          )}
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

          {readyConnectors.map(conn => {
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

          <button type="button" className="dsh-kn-home-nav-item is-muted" onClick={() => onOpenConfig('connectors')}>
            <span className="dsh-kn-home-nav-ic">⊞</span>
            <span>连接更多</span>
          </button>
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
          setAreaMenu({ x: e.clientX, y: e.clientY })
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
                  <button type="button" role="menuitem" onClick={() => { setNewMenuOpen(false); onNewMarkdown() }}>新建 Markdown 文档</button>
                  <button type="button" role="menuitem" onClick={() => { setNewMenuOpen(false); onUploadFiles() }}>上传本地文件（支持批量）</button>
                  <button type="button" role="menuitem" onClick={() => { setNewMenuOpen(false); onImportLink() }}>导入链接（网页 / 腾讯文档 / 飞书 / Notion / 金山）</button>
                  <button type="button" role="menuitem" onClick={() => { setNewMenuOpen(false); onImportFolder() }}>导入本地文件夹</button>
                </div>
              )}
            </div>
          </div>
        </header>

        {uploadProgress && (
          <div className="dsh-kn-home-upload-bar" role="status">
            <span>正在上传 {uploadProgress.done}/{uploadProgress.total}：{uploadProgress.current || '处理中…'}</span>
            <div className="dsh-kn-home-upload-track">
              <div style={{ width: `${Math.round((uploadProgress.done / Math.max(1, uploadProgress.total)) * 100)}%` }} />
            </div>
          </div>
        )}

        {dragOver && (
          <div className="dsh-kn-home-drop-banner">松开鼠标即可批量上传文件到「我的资料」</div>
        )}

        <div className="dsh-kn-home-table-wrap">
          <table className="dsh-kn-home-table">
            <thead>
              <tr>
                <th>名称</th>
                <th style={{ width: 96 }}>大小</th>
                <th style={{ width: 100 }}>来源</th>
                <th style={{ width: 136 }}>修改时间</th>
                <th style={{ width: 40 }} />
              </tr>
            </thead>
            <tbody>
              {loading && rows.length === 0 ? (
                <tr><td colSpan={5} className="dsh-kn-home-empty">正在加载资料…</td></tr>
              ) : rows.length === 0 ? (
                <tr><td colSpan={5} className="dsh-kn-home-empty">{search.trim() ? '没有匹配的资料' : '暂无文件，右键空白处或点击「＋ 新建」上传/导入'}</td></tr>
              ) : rows.map(row => {
                if (row.kind === 'folder') {
                  return (
                    <tr
                      key={`folder:${row.node.path}`}
                      className={`dsh-kn-home-row is-folder${row.expanded ? ' is-expanded' : ''}`}
                      onClick={() => toggleFolder(row.node.path)}
                    >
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
                      <td className="dsh-kn-home-row-act" />
                    </tr>
                  )
                }
                const doc = row.doc
                const badge = fileBadge(doc)
                return (
                  <tr
                    key={doc.id}
                    className="dsh-kn-home-row"
                    onClick={() => onOpenDoc(doc)}
                    onContextMenu={e => { e.preventDefault(); e.stopPropagation(); onRowMenu(doc, e) }}
                  >
                    <td>
                      <div className="dsh-kn-home-name-cell" style={{ paddingLeft: row.depth * 22 + (flatMode ? 0 : 18) }}>
                        <span className="dsh-kn-home-badge" style={{ background: badge.bg, color: badge.color }}>{badge.label}</span>
                        <span className="dsh-kn-home-name">{doc.title}</span>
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
          {rows.length > 0 && <div className="dsh-kn-home-end">已经到底了</div>}
        </div>
      </main>

      {areaMenu && (
        <div
          className="dsh-knowledge-repo-menu-backdrop"
          onMouseDown={() => setAreaMenu(undefined)}
          onContextMenu={e => { e.preventDefault(); setAreaMenu(undefined) }}
        >
          <div
            className="dsh-knowledge-repo-menu"
            role="menu"
            style={{ left: areaMenu.x, top: areaMenu.y }}
            onMouseDown={e => e.stopPropagation()}
          >
            <button type="button" role="menuitem" onClick={() => { setAreaMenu(undefined); onUploadFiles() }}>↑ 上传文件（支持批量）…</button>
            <button type="button" role="menuitem" onClick={() => { setAreaMenu(undefined); onNewMarkdown() }}>＋ 新建 Markdown 文档</button>
            <button type="button" role="menuitem" onClick={() => { setAreaMenu(undefined); onImportLink() }}>🔗 导入链接（网页 / 在线文档）…</button>
            <button type="button" role="menuitem" onClick={() => { setAreaMenu(undefined); onImportFolder() }}>📂 导入本地文件夹…</button>
          </div>
        </div>
      )}
    </div>
  )
}
