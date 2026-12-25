/**
 * DSH 原生工作区内置「Wiki 与图谱」视图（打包进 lib/client.js）。
 *
 * 与 DSH 原生三栏工作区 (`native-repo-app.tsx`) 无缝融合，直接调用同源管理 API：
 *  · 知识层级树（概览 / 实体 / 概念 / 来源 / 综合 / 查询）+ 搜索 + 五道质量门状态点；
 *  · 文档阅读 / 分屏实时编辑 / 源码切换 + [[wikilink]] 点击跳转 + [c:chunk] 引用徽标；
 *  · 自动关系图谱（支持滚轮缩放、鼠标拖拽平移、Louvain 社区/页面类型着色、L0 悬停摘要、社区/惊喜连接/知识缺口联动高亮）；
 *  · 持久化 Wiki 编译队列（/wiki/queue 实时查看、一键编译当前知识库入队、单条取消/重试）；
 *  · 健康检查 Lint 逐条诊断 + 模型路由与 OpenViking Sidecar 状态。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { renderWikiMarkdown } from './web-markdown-preview.js'

const CLIENT_HEADERS = { accept: 'application/json', 'x-dsh-knowledge-client': 'management-web' } as const
const PALETTE = ['#6366f1', '#10b981', '#0ea5e9', '#f59e0b', '#ec4899', '#8b5cf6', '#14b8a6', '#f97316']

const PAGE_TYPE_GROUPS = [
  { key: 'overview', label: '概览', icon: '🗂️' },
  { key: 'entity', label: '实体', icon: '🧩' },
  { key: 'concept', label: '概念', icon: '💡' },
  { key: 'source', label: '来源', icon: '📖' },
  { key: 'synthesis', label: '综合与对比', icon: '🔗' },
  { key: 'query', label: '查询与记忆', icon: '💬' },
  { key: 'other', label: '其他', icon: '📄' },
] as const

export interface WikiGraphNodeItem {
  slug: string
  kbId: string
  kbName: string
  title: string
  summary: string
  status: string
  tags: string[]
  outLinks: string[]
  inLinks: string[]
  degree: number
  orphan: boolean
  pageType?: string
  community?: number
  folderPath?: string
}

interface FolderTreeNode {
  name: string
  path: string
  children: Map<string, FolderTreeNode>
  pages: WikiGraphNodeItem[]
}

function buildFolderTree(nodes: readonly WikiGraphNodeItem[], extraFolders?: readonly string[]): FolderTreeNode {
  const root: FolderTreeNode = { name: '', path: '', children: new Map(), pages: [] }
  const ensureDir = (rawPath: string): FolderTreeNode => {
    const cleaned = rawPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    const parts = cleaned.split('/').filter(Boolean)
    let curr = root
    let acc = ''
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part
      let next = curr.children.get(part)
      if (!next) {
        next = { name: part, path: acc, children: new Map(), pages: [] }
        curr.children.set(part, next)
      }
      curr = next
    }
    return curr
  }
  for (const folder of extraFolders ?? []) {
    if (folder.trim()) ensureDir(folder)
  }
  for (const node of nodes) {
    const rawPath = node.folderPath || `${node.kbName}/${normalizePageType(node)}`
    const target = ensureDir(rawPath)
    target.pages.push(node)
  }
  return root
}

function countFolderPages(dir: FolderTreeNode): number {
  let count = dir.pages.length
  for (const child of dir.children.values()) count += countFolderPages(child)
  return count
}

interface WikiGraphData {
  nodes: WikiGraphNodeItem[]
  edges: Array<{ source: string; target: string; kind: string; weight?: number }>
  orphans: string[]
  entryFolders?: string[]
  communities?: Array<{ id: number; nodeCount: number; cohesion: number; topNodes: string[]; nodeIds: string[] }>
  surprisingConnections?: Array<{ source?: { slug?: string; label?: string }; target?: { slug?: string; label?: string }; reasons?: string[] }>
  knowledgeGaps?: Array<{ type: string; title: string; suggestion: string; nodeIds: string[] }>
}

interface WikiQueueItem {
  id: string
  entryId: string
  title: string
  status: string
  retryCount: number
  error?: string
  pages?: number
}

interface WikiQueueState {
  stats: { pending: number; running: number; done: number; failed: number; cancelled: number; paused: boolean }
  items: WikiQueueItem[]
}

interface LintFinding {
  kind: string
  slug: string
  detail: string
}

export interface NativeWikiViewProps {
  apiBase: string
  bases: ReadonlyArray<{ id: string; name: string; count: number }>
  selectedBaseId?: string | undefined
  onClose: () => void
  /** 为 true 时隐藏内部第二侧边栏，改由外层「资料库」左栏渲染 Wiki 树，彻底消除重复两栏 */
  externalSidebar?: boolean
  selectedSlug?: string | undefined
  onSelectSlug?: (slug: string) => void
  onNodesLoaded?: (nodes: WikiGraphNodeItem[], entryFolders?: string[]) => void
  extraFolders?: readonly string[]
  reloadToken?: number | undefined
}

export function NativeWikiSidebar(props: {
  nodes: readonly WikiGraphNodeItem[]
  extraFolders?: readonly string[]
  selectedSlug?: string | undefined
  onSelectSlug: (slug: string) => void
  onBatchDelete?: (slugs: string[]) => Promise<void>
}): ReactElement {
  const [search, setSearch] = useState('')
  const [treeMode, setTreeMode] = useState<'type' | 'folder'>('folder')
  // 默认全部折叠：打开 Wiki 时只显示零级目录，点击目录再逐级展开。
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(new Set())
  // 按类型视图也默认折叠：打开时只显示零级类型标签，点击再展开该类型下的页面。
  const [expandedTypes, setExpandedTypes] = useState<Set<string>>(new Set())
  const [selectMode, setSelectMode] = useState(false)
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [deleting, setDeleting] = useState(false)

  const filteredNodes = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return props.nodes
    return props.nodes.filter(n => n.title.toLowerCase().includes(q) || n.slug.toLowerCase().includes(q) || n.tags.some(t => t.toLowerCase().includes(q)))
  }, [props.nodes, search])

  const toggleCheck = (slug: string) => {
    setChecked(prev => {
      const next = new Set(prev)
      if (next.has(slug)) next.delete(slug)
      else next.add(slug)
      return next
    })
  }

  const runBatchDelete = async () => {
    if (!props.onBatchDelete || checked.size === 0 || deleting) return
    if (!window.confirm(`确定要批量删除选中的 ${checked.size} 篇 Wiki 页面吗？删除后会自动清理其余页面指向它们的死链。`)) return
    setDeleting(true)
    try {
      await props.onBatchDelete([...checked])
      setChecked(new Set())
      setSelectMode(false)
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '6px 4px' }}>
      <input
        type="search"
        value={search}
        onChange={e => setSearch(e.target.value)}
        placeholder="过滤实体 / 概念 / #标签…"
        style={{ width: '100%', height: 28, borderRadius: 6, border: '1px solid var(--border, #cbd5e1)', padding: '0 8px', fontSize: 12 }}
      />
      <div style={{ display: 'flex', gap: 4 }}>
        <button
          type="button"
          onClick={() => setTreeMode('type')}
          style={{
            flex: 1, padding: '3px 6px', borderRadius: 5, fontSize: 11.5, cursor: 'pointer',
            border: '1px solid var(--border, #cbd5e1)',
            background: treeMode === 'type' ? 'rgba(79,70,229,0.12)' : 'transparent',
            fontWeight: treeMode === 'type' ? 600 : 400,
          }}
        >按类型</button>
        <button
          type="button"
          onClick={() => setTreeMode('folder')}
          style={{
            flex: 1, padding: '3px 6px', borderRadius: 5, fontSize: 11.5, cursor: 'pointer',
            border: '1px solid var(--border, #cbd5e1)',
            background: treeMode === 'folder' ? 'rgba(79,70,229,0.12)' : 'transparent',
            fontWeight: treeMode === 'folder' ? 600 : 400,
          }}
        >多级目录</button>
        {props.onBatchDelete && (
          <button
            type="button"
            onClick={() => { setSelectMode(v => !v); setChecked(new Set()) }}
            title="批量选择删除"
            style={{
              padding: '3px 7px', borderRadius: 5, fontSize: 11.5, cursor: 'pointer',
              border: '1px solid var(--border, #cbd5e1)',
              background: selectMode ? 'rgba(239,68,68,0.12)' : 'transparent',
              color: selectMode ? '#dc2626' : 'inherit',
            }}
          >{selectMode ? '取消' : '多选'}</button>
        )}
      </div>
      {selectMode && (
        <div style={{ display: 'flex', gap: 4, alignItems: 'center', fontSize: 11.5, padding: '4px 6px', borderRadius: 6, background: 'rgba(239,68,68,0.06)', border: '1px solid rgba(239,68,68,0.2)' }}>
          <button
            type="button"
            onClick={() => setChecked(checked.size === filteredNodes.length ? new Set() : new Set(filteredNodes.map(n => n.slug)))}
            style={{ padding: '2px 6px', borderRadius: 4, border: '1px solid var(--border, #cbd5e1)', background: 'transparent', fontSize: 11, cursor: 'pointer' }}
          >{checked.size === filteredNodes.length && filteredNodes.length > 0 ? '全不选' : '全选'}</button>
          <span style={{ flex: 1, opacity: 0.8 }}>已选 {checked.size}</span>
          <button
            type="button"
            disabled={checked.size === 0 || deleting}
            onClick={() => { void runBatchDelete() }}
            style={{ padding: '2px 8px', borderRadius: 4, border: 0, background: checked.size > 0 ? '#dc2626' : '#94a3b8', color: '#fff', fontSize: 11, fontWeight: 600, cursor: checked.size > 0 ? 'pointer' : 'default' }}
          >{deleting ? '删除中…' : '删除'}</button>
        </div>
      )}
      {filteredNodes.length === 0 && (treeMode !== 'folder' || (props.extraFolders?.length ?? 0) === 0 || search.trim().length > 0) ? (
        <div style={{ fontSize: 12, opacity: 0.65, lineHeight: 1.6, padding: '4px 2px' }}>
          {props.nodes.length === 0 ? '暂无 Wiki 页，点击右侧「+ 编译 Wiki 入队」即可生成。' : '没有匹配的 Wiki 页面。'}
        </div>
      ) : treeMode === 'folder' ? (() => {
        const visibleFolders = search.trim()
          ? (props.extraFolders ?? []).filter(f => f.toLowerCase().includes(search.trim().toLowerCase()))
          : props.extraFolders
        const root = buildFolderTree(filteredNodes, visibleFolders)
        const renderDir = (dir: FolderTreeNode, depth: number): ReactElement => {
          const isCollapsed = dir.path !== '' && search.trim().length === 0 && !expandedDirs.has(dir.path)
          const childDirs = [...dir.children.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
          const totalInDir = countFolderPages(dir)
          return (
            <div key={dir.path || 'root'} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              {dir.path && (
                <button
                  type="button"
                  onClick={() => setExpandedDirs(prev => {
                    const next = new Set(prev)
                    if (next.has(dir.path)) next.delete(dir.path)
                    else next.add(dir.path)
                    return next
                  })}
                  style={{
                    textAlign: 'left', padding: '3px 4px', paddingLeft: depth * 12 + 4, border: 0, background: 'transparent',
                    cursor: 'pointer', fontSize: 11.5, fontWeight: 700, opacity: totalInDir > 0 ? 0.85 : 0.6, display: 'flex', alignItems: 'center', gap: 4,
                  }}
                >
                  <span>{isCollapsed ? '▸' : '▾'}</span>
                  <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>📁 {dir.name}</span>
                  <span style={{ fontSize: 10.5, fontWeight: 500, opacity: 0.65 }}>{totalInDir}</span>
                </button>
              )}
              {!isCollapsed && (
                <>
                  {childDirs.map(child => renderDir(child, dir.path ? depth + 1 : depth))}
                  {dir.pages.map(n => (
                    <button
                      key={n.slug}
                      type="button"
                      onClick={() => selectMode ? toggleCheck(n.slug) : props.onSelectSlug(n.slug)}
                      style={{
                        textAlign: 'left', padding: '4px 8px', paddingLeft: (dir.path ? depth + 1 : depth) * 12 + 8,
                        borderRadius: 6, border: 0, cursor: 'pointer', fontSize: 12,
                        background: checked.has(n.slug) ? 'rgba(239,68,68,0.1)' : props.selectedSlug === n.slug ? 'rgba(79,70,229,0.12)' : 'transparent',
                        fontWeight: props.selectedSlug === n.slug ? 600 : 400,
                        display: 'flex', alignItems: 'center', gap: 6,
                      }}
                    >
                      {selectMode
                        ? <input type="checkbox" readOnly checked={checked.has(n.slug)} style={{ margin: 0, flexShrink: 0 }} />
                        : <span style={{ width: 6, height: 6, borderRadius: '50%', flexShrink: 0, background: n.status === 'done' ? '#10b981' : n.status === 'partial' ? '#f59e0b' : '#ef4444' }} />}
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>{n.title || n.slug}</span>
                    </button>
                  ))}
                </>
              )}
            </div>
          )
        }
        return renderDir(root, 0)
      })() : (
        PAGE_TYPE_GROUPS.map(g => {
          const list = filteredNodes.filter(n => normalizePageType(n) === g.key)
          if (list.length === 0 && g.key === 'other') return null
          const isCollapsed = search.trim().length === 0 && !expandedTypes.has(g.key)
          return (
            <div key={g.key} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <button
                type="button"
                onClick={() => setExpandedTypes(prev => {
                  const next = new Set(prev)
                  if (next.has(g.key)) next.delete(g.key)
                  else next.add(g.key)
                  return next
                })}
                style={{
                  fontSize: 11.5, fontWeight: 700, opacity: list.length === 0 ? 0.45 : 0.85,
                  padding: '4px 6px', border: 0, background: 'transparent', cursor: 'pointer',
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderRadius: 5,
                }}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <span style={{ fontSize: 10, width: 10 }}>{isCollapsed ? '▸' : '▾'}</span>
                  <span>{g.icon} {g.label}</span>
                </span>
                <span style={{ fontSize: 11, opacity: 0.7 }}>{list.length}</span>
              </button>
              {!isCollapsed && list.map(n => (
                <button
                  key={n.slug}
                  type="button"
                  onClick={() => selectMode ? toggleCheck(n.slug) : props.onSelectSlug(n.slug)}
                  style={{
                    textAlign: 'left', padding: '5px 8px 5px 20px', borderRadius: 6, border: 0, cursor: 'pointer', fontSize: 12,
                    background: checked.has(n.slug) ? 'rgba(239,68,68,0.1)' : props.selectedSlug === n.slug ? 'rgba(79,70,229,0.12)' : 'transparent',
                    fontWeight: props.selectedSlug === n.slug ? 600 : 400,
                    display: 'flex', alignItems: 'center', gap: 6,
                  }}
                >
                  {selectMode
                    ? <input type="checkbox" readOnly checked={checked.has(n.slug)} style={{ margin: 0, flexShrink: 0 }} />
                    : <span style={{ width: 6, height: 6, borderRadius: '50%', flexShrink: 0, background: n.status === 'done' ? '#10b981' : n.status === 'partial' ? '#f59e0b' : '#ef4444' }} />}
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>{n.title || n.slug}</span>
                </button>
              ))}
            </div>
          )
        })
      )}
    </div>
  )
}

async function wikiFetchJson<T>(apiBase: string, path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const url = `${apiBase.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`
  const response = await fetch(url, {
    method: init?.method ?? 'GET',
    headers: {
      ...CLIENT_HEADERS,
      ...(init?.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  })
  const data = await response.json().catch(() => ({})) as Record<string, unknown>
  if (!response.ok) {
    throw new Error(typeof data.error === 'string' ? data.error : `HTTP ${response.status}`)
  }
  return data as T
}

const TYPE_BADGE_STYLES: Readonly<Record<string, { icon: string; label: string; bg: string; fg: string }>> = {
  overview: { icon: '🗂️', label: 'OVERVIEW', bg: 'rgba(245,158,11,0.14)', fg: '#b45309' },
  entity: { icon: '🧩', label: 'ENTITY', bg: 'rgba(14,165,233,0.14)', fg: '#0369a1' },
  concept: { icon: '💡', label: 'CONCEPT', bg: 'rgba(16,185,129,0.14)', fg: '#047857' },
  source: { icon: '📖', label: 'SOURCE', bg: 'rgba(249,115,22,0.14)', fg: '#c2410c' },
  synthesis: { icon: '🔗', label: 'SYNTHESIS', bg: 'rgba(99,102,241,0.14)', fg: '#4338ca' },
  query: { icon: '💬', label: 'QUERY', bg: 'rgba(139,92,246,0.14)', fg: '#6d28d9' },
  other: { icon: '📄', label: 'NOTE', bg: 'rgba(100,116,139,0.14)', fg: '#475569' },
}

interface ParsedWikiDoc {
  title: string
  type: string
  created: string
  updated: string
  summary: string
  category: string
  tags: string[]
  sources: string[]
  related: string[]
  body: string
}

function parseWikiDocFrontmatter(raw: string): ParsedWikiDoc {
  const text = String(raw ?? '').replace(/\r\n/g, '\n')
  const fmMatch = /^---\n([\s\S]*?)\n---\n?/.exec(text)
  const fm = fmMatch?.[1] ?? ''
  const body = fmMatch ? text.slice(fmMatch[0].length).trimStart() : text

  const scalar = (key: string): string => {
    const m = new RegExp(`^${key}:\\s*["']?(.+?)["']?\\s*$`, 'im').exec(fm)
    return m?.[1]?.trim() ?? ''
  }
  const listField = (key: string): string[] => {
    const out: string[] = []
    const block = new RegExp(`^${key}:\\s*\\n((?:\\s+-\\s+.+\\n?)*)`, 'im').exec(fm)
    if (block?.[1]) {
      for (const line of block[1].split('\n')) {
        const item = /^\s+-\s+["']?(.+?)["']?\s*$/.exec(line)
        if (item?.[1]) out.push(item[1].trim())
      }
      return out
    }
    const inline = new RegExp(`^${key}:\\s*\\[([^\\]]*)\\]`, 'im').exec(fm)
    if (inline?.[1]) {
      for (const part of inline[1].split(',')) {
        const clean = part.trim().replace(/^["']|["']$/g, '')
        if (clean) out.push(clean)
      }
    }
    return out
  }

  return {
    title: scalar('title'),
    type: (scalar('type') || '').toLowerCase(),
    created: scalar('created'),
    updated: scalar('updated'),
    summary: scalar('summary'),
    category: scalar('category') || scalar('folder') || scalar('path'),
    tags: listField('tags'),
    sources: listField('sources'),
    related: [...new Set([...listField('related'), ...listField('links')])],
    body,
  }
}

function renderWikiMarkdownBody(body: string, onOpenSlug: (slug: string) => void): ReactElement {
  let html = ''
  try { html = renderWikiMarkdown(body) } catch { html = '' }
  return (
    <div
      className="dsh-knowledge-repo-markdown dsh-knowledge-wiki-markdown"
      onClick={event => {
        const target = event.target as HTMLElement | null
        const anchor = target?.closest?.('a[href^="#wiki/"]') as HTMLAnchorElement | null
        if (anchor === null || anchor === undefined) return
        event.preventDefault()
        const raw = anchor.getAttribute('href') ?? ''
        const slug = decodeURIComponent(raw.slice('#wiki/'.length))
        if (slug.length > 0) onOpenSlug(slug)
      }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
}

function normalizePageType(node: WikiGraphNodeItem): string {
  const raw = String(node.pageType ?? '').toLowerCase()
  if (raw === 'comparison') return 'synthesis'
  if (PAGE_TYPE_GROUPS.some(g => g.key === raw)) return raw
  return 'concept'
}

function computeSimpleLayout(
  nodes: readonly WikiGraphNodeItem[],
  edges: readonly { source: string; target: string }[],
  width: number,
  height: number,
): Map<string, { x: number; y: number }> {
  const pos = new Map<string, { x: number; y: number; vx: number; vy: number }>()
  const n = nodes.length
  if (n === 0) return new Map()
  const cx = width / 2
  const cy = height / 2
  const radius = Math.min(width, height) * 0.34
  nodes.forEach((node, idx) => {
    const angle = (2 * Math.PI * idx) / Math.max(1, n)
    pos.set(node.slug, { x: cx + Math.cos(angle) * radius, y: cy + Math.sin(angle) * radius, vx: 0, vy: 0 })
  })
  const iters = Math.min(80, Math.max(30, n * 3))
  for (let iter = 0; iter < iters; iter += 1) {
    for (let i = 0; i < n; i += 1) {
      const a = pos.get(nodes[i]!.slug)!
      for (let j = i + 1; j < n; j += 1) {
        const b = pos.get(nodes[j]!.slug)!
        const dx = b.x - a.x || 0.1
        const dy = b.y - a.y || 0.1
        const distSq = Math.max(400, dx * dx + dy * dy)
        const dist = Math.sqrt(distSq)
        const force = 3000 / distSq
        const fx = (dx / dist) * force
        const fy = (dy / dist) * force
        a.vx -= fx; a.vy -= fy; b.vx += fx; b.vy += fy
      }
    }
    for (const edge of edges) {
      const a = pos.get(edge.source)
      const b = pos.get(edge.target)
      if (!a || !b) continue
      const dx = b.x - a.x
      const dy = b.y - a.y
      const dist = Math.max(1, Math.sqrt(dx * dx + dy * dy))
      const force = (dist - 105) * 0.035
      a.vx += (dx / dist) * force; a.vy += (dy / dist) * force
      b.vx -= (dx / dist) * force; b.vy -= (dy / dist) * force
    }
    for (const p of pos.values()) {
      p.vx = (p.vx + (cx - p.x) * 0.012) * 0.82
      p.vy = (p.vy + (cy - p.y) * 0.012) * 0.82
      p.x = Math.max(40, Math.min(width - 40, p.x + p.vx))
      p.y = Math.max(36, Math.min(height - 36, p.y + p.vy))
    }
  }
  const out = new Map<string, { x: number; y: number }>()
  for (const [k, v] of pos.entries()) out.set(k, { x: v.x, y: v.y })
  return out
}

export function NativeWikiView(props: NativeWikiViewProps): ReactElement {
  const [tab, setTab] = useState<'doc' | 'graph' | 'lint' | 'queue' | 'system'>('graph')
  const [docMode, setDocMode] = useState<'preview' | 'split' | 'edit'>('preview')
  const [loading, setLoading] = useState(true)
  const [notice, setNotice] = useState('')
  const [search, setSearch] = useState('')
  const [buildBaseId, setBuildBaseId] = useState(props.selectedBaseId ?? props.bases[0]?.id ?? '')
  const [graph, setGraph] = useState<WikiGraphData>({ nodes: [], edges: [], orphans: [], communities: [], surprisingConnections: [], knowledgeGaps: [] })
  const [selectedSlug, setSelectedSlug] = useState<string>('')
  const [pageContent, setPageContent] = useState<string>('')
  const [graphDrawerOpen, setGraphDrawerOpen] = useState(false)
  const [savingPage, setSavingPage] = useState(false)
  const [showMoreMeta, setShowMoreMeta] = useState(false)
  const [queue, setQueue] = useState<WikiQueueState>({ stats: { pending: 0, running: 0, done: 0, failed: 0, cancelled: 0, paused: false }, items: [] })
  const [lintReport, setLintReport] = useState<{ summary: string; totalPages: number; findings: LintFinding[] } | null>(null)
  const [lintFixing, setLintFixing] = useState(false)
  const [ovHealth, setOvHealth] = useState<{ ok: boolean; status: string } | null>(null)
  const [models, setModels] = useState<Array<{ feature: string; provider?: string; model?: string; reason: string }>>([])
  const [availableModels, setAvailableModels] = useState<Array<{ provider: string; model: string }>>([])
  const [featureRoutes, setFeatureRoutes] = useState<Record<string, { provider: string; model: string }>>({})
  const [savingRoute, setSavingRoute] = useState(false)
  const [treeMode, setTreeMode] = useState<'folder' | 'type'>('folder')
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(new Set())
  const [collapsedTypes, setCollapsedTypes] = useState<Set<string>>(new Set())
  const [graphHideOrphans, setGraphHideOrphans] = useState(true)
  const [graphMaxNodes, setGraphMaxNodes] = useState<number>(60)
  const [graphTypeFilter, setGraphTypeFilter] = useState<string>('all')
  const [graphViewMode, setGraphViewMode] = useState<'auto' | 'community' | 'nodes'>('auto')
  const [activeCommunityId, setActiveCommunityId] = useState<number | null>(null)
  const [buildMode, setBuildMode] = useState<'cot' | 'section'>('cot')
  const [pickerOpen, setPickerOpen] = useState(false)
  const [pickerDocs, setPickerDocs] = useState<Array<{ id: string; title: string; group: string }>>([])
  const [pickerLoading, setPickerLoading] = useState(false)
  const [pickerError, setPickerError] = useState('')
  const [pickerSearch, setPickerSearch] = useState('')
  const [pickerSelected, setPickerSelected] = useState<Set<string>>(new Set())
  const [colorBy, setColorBy] = useState<'community' | 'type'>('community')
  const [hoveredSlug, setHoveredSlug] = useState<string | null>(null)
  const [highlightSlugs, setHighlightSlugs] = useState<Set<string>>(new Set())
  const [pan, setPan] = useState({ x: 0, y: 0, scale: 1 })
  const dragRef = useRef<{ active: boolean; sx: number; sy: number }>({ active: false, sx: 0, sy: 0 })

  const nodeMap = useMemo(() => new Map(graph.nodes.map(n => [n.slug, n])), [graph.nodes])
  const selectedNode = selectedSlug ? nodeMap.get(selectedSlug) : undefined

  const loadAll = useCallback(async () => {
    setLoading(true)
    try {
      const [g, q, ov, m, avail, rulesResp] = await Promise.all([
        wikiFetchJson<WikiGraphData>(props.apiBase, 'trinity/obsidian-wiki').catch((): WikiGraphData => ({ nodes: [], edges: [], orphans: [], entryFolders: [] })),
        wikiFetchJson<WikiQueueState>(props.apiBase, 'wiki/queue').catch(() => ({ stats: { pending: 0, running: 0, done: 0, failed: 0, cancelled: 0, paused: false }, items: [] })),
        wikiFetchJson<{ ok: boolean; status: string }>(props.apiBase, 'wiki/openviking/health').catch(() => ({ ok: false, status: 'disabled' })),
        wikiFetchJson<{ features?: Array<{ feature: string; provider?: string; model?: string; reason: string }> }>(props.apiBase, 'wiki/models').catch(() => ({ features: [] })),
        wikiFetchJson<{ models?: Array<{ provider: string; model: string }> }>(props.apiBase, 'wiki/available-models').catch(() => ({ models: [] })),
        wikiFetchJson<{ featureRoutes?: Record<string, { provider: string; model: string }> }>(props.apiBase, 'rules-settings').catch(() => ({ featureRoutes: {} })),
      ])
      setGraph(g)
      props.onNodesLoaded?.(g.nodes, g.entryFolders)
      setQueue(q)
      setOvHealth(ov)
      setModels(m.features ?? [])
      setAvailableModels(avail.models ?? [])
      setFeatureRoutes(rulesResp.featureRoutes ?? {})
      if (!selectedSlug && g.nodes.length > 0) {
        const first = g.nodes[0]!.slug
        setSelectedSlug(first)
        props.onSelectSlug?.(first)
        const p = await wikiFetchJson<{ page?: { contentMd?: string } }>(props.apiBase, `wiki/pages/${encodeURIComponent(first)}`).catch(() => ({ page: undefined }))
        setPageContent(p.page?.contentMd ?? '')
      }
    } catch (error) {
      setNotice(`加载失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setLoading(false)
    }
  }, [props.apiBase, selectedSlug])

  useEffect(() => { void loadAll() }, [loadAll, props.reloadToken])

  // 订阅 SSE 实时事件：文档删除或 Wiki 更新时自动刷新图谱与侧边栏
  useEffect(() => {
    if (typeof EventSource === 'undefined') return
    let es: EventSource | undefined
    let timer: number | undefined
    const schedule = () => {
      if (timer !== undefined) window.clearTimeout(timer)
      timer = window.setTimeout(() => { timer = undefined; void loadAll() }, 300)
    }
    try {
      es = new EventSource(`${props.apiBase.replace(/\/+$/u, '')}/events`, { withCredentials: true })
      es.addEventListener('wiki.updated', schedule)
      es.addEventListener('doc.deleted', schedule)
    } catch {}
    return () => {
      if (timer !== undefined) window.clearTimeout(timer)
      es?.close()
    }
  }, [props.apiBase, loadAll])

  // 当队列中有运行中或排队中的任务时，每 2 秒自动静默刷新进度与图谱，无需手动点刷新
  useEffect(() => {
    const active = queue.stats.running + queue.stats.pending
    if (active === 0) return
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void Promise.all([
        wikiFetchJson<WikiQueueState>(props.apiBase, 'wiki/queue').then(q => setQueue(q)).catch(() => {}),
        wikiFetchJson<WikiGraphData>(props.apiBase, 'trinity/obsidian-wiki').then(g => setGraph(g)).catch(() => {}),
      ])
    }, 2000)
    return () => window.clearInterval(timer)
  }, [props.apiBase, queue.stats.pending, queue.stats.running])

  const openPage = useCallback(async (slug: string, options?: { stayInGraph?: boolean }) => {
    setSelectedSlug(slug)
    props.onSelectSlug?.(slug)
    if (options?.stayInGraph) {
      setGraphDrawerOpen(true)
    } else {
      setTab('doc')
    }
    try {
      const res = await wikiFetchJson<{ page?: { contentMd?: string } }>(props.apiBase, `wiki/pages/${encodeURIComponent(slug)}`)
      setPageContent(res.page?.contentMd ?? '')
    } catch (error) {
      setNotice(`读取页面失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }, [props.apiBase, props.onSelectSlug])

  useEffect(() => {
    if (props.selectedSlug && props.selectedSlug !== selectedSlug) {
      void openPage(props.selectedSlug)
    }
  }, [openPage, props.selectedSlug, selectedSlug])

  const saveCurrentPage = useCallback(async () => {
    if (!selectedSlug || savingPage) return
    setSavingPage(true)
    try {
      await wikiFetchJson(props.apiBase, `wiki/pages/${encodeURIComponent(selectedSlug)}`, {
        method: 'PUT',
        body: { contentMd: pageContent },
      })
      setNotice(`已保存页面「${selectedSlug}」并写入版本历史`)
      await loadAll()
    } catch (error) {
      setNotice(`保存失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setSavingPage(false)
    }
  }, [loadAll, pageContent, props.apiBase, savingPage, selectedSlug])

  const triggerBuild = useCallback(async () => {
    const targetKb = buildBaseId || props.bases[0]?.id
    if (!targetKb) { setNotice('请先选择一个知识库'); return }
    setNotice('正在将知识库文档送入持久化编译队列…')
    try {
      const res = await wikiFetchJson<{ status?: string; queued?: number; pages?: number }>(props.apiBase, 'wiki/build', {
        method: 'POST',
        body: { knowledgeBaseId: targetKb, mode: buildMode },
      })
      setNotice(res.status === 'queued' ? `已入队 ${res.queued ?? 0} 条文档（${buildMode === 'cot' ? 'CoT 多层抽取' : '极速分节'}），正在后台并发编译` : `编译完成（${res.pages ?? 0} 页）`)
      setTab('queue')
      await loadAll()
    } catch (error) {
      setNotice(`编译触发失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }, [buildBaseId, buildMode, loadAll, props.apiBase, props.bases])

  const openBuildPicker = useCallback(async () => {
    const targetKb = buildBaseId || props.bases[0]?.id
    if (!targetKb) { setNotice('请先选择一个知识库'); return }
    setPickerOpen(true)
    setPickerLoading(true)
    setPickerError('')
    setPickerSearch('')
    setPickerSelected(new Set())
    try {
      const data = await wikiFetchJson<{ items?: Array<Record<string, unknown>> }>(props.apiBase, `documents?index=1&knowledgeBaseId=${encodeURIComponent(targetKb)}&limit=2000`)
      const items = Array.isArray(data.items) ? data.items : []
      setPickerDocs(items.map(item => ({
        id: typeof item.id === 'string' ? item.id : '',
        title: typeof item.title === 'string' && item.title.trim() ? item.title : (typeof item.id === 'string' ? item.id : '未命名文档'),
        group: typeof item.group === 'string' ? item.group : '',
      })).filter(item => item.id.length > 0))
    } catch (error) {
      setPickerDocs([])
      setPickerError(`读取文件列表失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setPickerLoading(false)
    }
  }, [buildBaseId, props.apiBase, props.bases])

  const triggerSelectedBuild = useCallback(async () => {
    if (pickerSelected.size === 0) return
    setNotice('正在将选中文件送入 Wiki 编译队列…')
    try {
      const res = await wikiFetchJson<{ status?: string; queued?: number; pages?: number }>(props.apiBase, 'wiki/build', {
        method: 'POST',
        body: { knowledgeBaseId: buildBaseId || undefined, entryIds: [...pickerSelected], mode: buildMode, async: true },
      })
      setNotice(res.status === 'queued' ? `已入队 ${res.queued ?? 0} 条文档（${buildMode === 'cot' ? 'CoT 多层抽取' : '极速分节'}），正在后台并发编译` : `编译完成（${res.pages ?? 0} 页）`)
      setPickerOpen(false)
      setTab('queue')
      await loadAll()
    } catch (error) {
      setPickerError(`编译触发失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }, [buildBaseId, buildMode, loadAll, pickerSelected, props.apiBase])

  const updateFeatureRoute = useCallback(async (feature: string, raw: string) => {
    setSavingRoute(true)
    try {
      const next = { ...featureRoutes }
      if (!raw) {
        delete next[feature]
      } else {
        const [p, m] = raw.split('::')
        if (p && m) next[feature] = { provider: p, model: m }
      }
      await wikiFetchJson(props.apiBase, 'rules-settings', {
        method: 'PUT',
        body: { featureRoutes: next },
      })
      setFeatureRoutes(next)
      const refreshed = await wikiFetchJson<{ features?: Array<{ feature: string; provider?: string; model?: string; reason: string }> }>(props.apiBase, 'wiki/models').catch(() => ({ features: [] }))
      setModels(refreshed.features ?? [])
      setNotice(`已保存 ${feature} 模型路由`)
    } catch (error) {
      setNotice(`保存模型路由失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setSavingRoute(false)
    }
  }, [featureRoutes, props.apiBase])

  const runLint = useCallback(async () => {
    setTab('lint')
    setNotice('正在执行 Wiki 健康检查…')
    try {
      const report = await wikiFetchJson<{ summary: string; totalPages: number; findings: LintFinding[] }>(props.apiBase, 'wiki/lint', { method: 'POST', body: {} })
      setLintReport(report)
      setNotice(report.summary)
    } catch (error) {
      setNotice(`健康检查失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }, [props.apiBase])

  const runLintFix = useCallback(async (slug?: string) => {
    if (lintFixing) return
    setLintFixing(true)
    setNotice(slug ? `正在修复页面「${slug}」…` : '正在一键修复死链与孤立页…')
    try {
      const res = await wikiFetchJson<{
        summary: string
        repairedPages: number
        report: { summary: string; totalPages: number; findings: LintFinding[] }
      }>(props.apiBase, 'wiki/lint/fix', {
        method: 'POST',
        body: slug ? { slug } : {},
      })
      setLintReport(res.report)
      setNotice(res.summary)
      await loadAll()
      if (selectedSlug && (!slug || slug === selectedSlug)) {
        const p = await wikiFetchJson<{ page?: { contentMd?: string } }>(props.apiBase, `wiki/pages/${encodeURIComponent(selectedSlug)}`).catch(() => ({ page: undefined }))
        if (p.page?.contentMd !== undefined) setPageContent(p.page.contentMd)
      }
    } catch (error) {
      setNotice(`一键修复失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setLintFixing(false)
    }
  }, [lintFixing, loadAll, props.apiBase, selectedSlug])

  const doQueueAction = useCallback(async (id: string, action: 'cancel' | 'retry') => {
    try {
      await wikiFetchJson(props.apiBase, `wiki/queue/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: {} })
      await loadAll()
    } catch (error) {
      setNotice(`队列操作失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }, [loadAll, props.apiBase])

  const isCommunityOverview = activeCommunityId === null
    && (graph.communities?.length ?? 0) >= 2
    && (graphViewMode === 'community' || (graphViewMode === 'auto' && graph.nodes.length > 80))

  const visibleGraph = useMemo(() => {
    let nodes = graph.nodes
    if (activeCommunityId !== null) {
      nodes = nodes.filter(n => (n.community ?? 0) === activeCommunityId)
    }
    if (graphTypeFilter !== 'all') {
      nodes = nodes.filter(n => normalizePageType(n) === graphTypeFilter)
    }
    if (graphHideOrphans && activeCommunityId === null) {
      const connected = nodes.filter(n => !n.orphan && n.degree > 0)
      if (connected.length > 0) nodes = connected
    }
    if (graphMaxNodes > 0 && nodes.length > graphMaxNodes) {
      nodes = [...nodes]
        .sort((a, b) => (b.degree - a.degree) || (a.slug === selectedSlug ? -1 : b.slug === selectedSlug ? 1 : 0))
        .slice(0, graphMaxNodes)
    }
    const slugSet = new Set(nodes.map(n => n.slug))
    const edges = graph.edges.filter(e => slugSet.has(e.source) && slugSet.has(e.target))
    return { nodes, edges }
  }, [activeCommunityId, graph.edges, graph.nodes, graphHideOrphans, graphMaxNodes, graphTypeFilter, selectedSlug])

  const communitySuperGraph = useMemo(() => {
    const communities = graph.communities ?? []
    const nodeToComm = new Map<string, number>()
    for (const n of graph.nodes) nodeToComm.set(n.slug, n.community ?? 0)
    const pairWeight = new Map<string, { a: number; b: number; count: number }>()
    for (const e of graph.edges) {
      const ca = nodeToComm.get(e.source)
      const cb = nodeToComm.get(e.target)
      if (ca === undefined || cb === undefined || ca === cb) continue
      const key = ca < cb ? `${ca}:${cb}` : `${cb}:${ca}`
      const cur = pairWeight.get(key) ?? { a: Math.min(ca, cb), b: Math.max(ca, cb), count: 0 }
      cur.count += 1
      pairWeight.set(key, cur)
    }
    const cx = 480
    const cy = 260
    const radius = Math.min(200, 110 + communities.length * 8)
    const commPos = new Map<number, { x: number; y: number }>()
    communities.forEach((c, idx) => {
      const angle = (2 * Math.PI * idx) / Math.max(1, communities.length)
      commPos.set(c.id, { x: cx + Math.cos(angle) * radius, y: cy + Math.sin(angle) * radius * 0.78 })
    })
    return { communities, edges: [...pairWeight.values()], positions: commPos }
  }, [graph.communities, graph.edges, graph.nodes])

  const positions = useMemo(() => computeSimpleLayout(visibleGraph.nodes, visibleGraph.edges, 960, 520), [visibleGraph.edges, visibleGraph.nodes])

  const topLabelSlugs = useMemo(() => {
    const sorted = [...visibleGraph.nodes].sort((a, b) => b.degree - a.degree)
    return new Set(sorted.slice(0, 14).map(n => n.slug))
  }, [visibleGraph.nodes])

  const hoveredNeighbors = useMemo(() => {
    const set = new Set<string>()
    if (!hoveredSlug) return set
    set.add(hoveredSlug)
    for (const e of graph.edges) {
      if (e.source === hoveredSlug) set.add(e.target)
      if (e.target === hoveredSlug) set.add(e.source)
    }
    return set
  }, [graph.edges, hoveredSlug])

  const filteredNodes = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return graph.nodes
    return graph.nodes.filter(n => n.title.toLowerCase().includes(q) || n.slug.toLowerCase().includes(q) || n.tags.some(t => t.toLowerCase().includes(q)))
  }, [graph.nodes, search])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, background: 'var(--bg, #fff)', color: 'var(--text, #0f172a)' }}>
      {/* 顶部栏 */}
      <header style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 14px', borderBottom: '1px solid var(--border, #e2e8f0)', flexWrap: 'wrap' }}>
        <button
          type="button"
          onClick={props.onClose}
          title="返回资料库文件列表"
          style={{
            height: 28, padding: '0 10px', borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: 'pointer',
            border: '1px solid var(--border, #cbd5e1)', background: 'var(--surface-muted, #f8fafc)', color: 'inherit',
            display: 'inline-flex', alignItems: 'center', gap: 4,
          }}
        >← 返回资料库</button>
        <strong style={{ fontSize: 14 }}>Wiki 与知识图谱</strong>
        <span style={{ fontSize: 12, opacity: 0.7 }}>{graph.nodes.length} 页 · {graph.edges.length} 边 · {(graph.communities ?? []).length} 社区 · {graph.orphans.length} 孤立</span>
        <div style={{ display: 'flex', gap: 4, marginLeft: 8 }}>
          {([['graph', '关系图谱'], ['doc', 'Wiki 阅读/编辑'], ['lint', '健康检查 Lint'], ['queue', `编译队列 (${queue.stats.running + queue.stats.pending})`], ['system', '模型 & OV']] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => { if (key === 'lint') void runLint(); else setTab(key) }}
              style={{
                padding: '4px 10px', borderRadius: 6, fontSize: 12, cursor: 'pointer',
                border: '1px solid var(--border, #cbd5e1)',
                background: tab === key ? '#4f46e5' : 'transparent',
                color: tab === key ? '#fff' : 'inherit',
                fontWeight: tab === key ? 600 : 400,
              }}
            >{label}</button>
          ))}
        </div>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 6, alignItems: 'center' }}>
          <select
            value={buildBaseId}
            onChange={e => setBuildBaseId(e.target.value)}
            style={{ height: 28, borderRadius: 6, border: '1px solid var(--border, #cbd5e1)', padding: '0 6px', fontSize: 12 }}
          >
            {props.bases.map(b => <option key={b.id} value={b.id}>{b.name} ({b.count})</option>)}
          </select>
          <select
            value={buildMode}
            onChange={e => setBuildMode(e.target.value === 'section' ? 'section' : 'cot')}
            title="Wiki 编译模式"
            style={{ height: 28, borderRadius: 6, border: '1px solid var(--border, #cbd5e1)', padding: '0 6px', fontSize: 12 }}
          >
            <option value="cot">CoT 多层抽取</option>
            <option value="section">极速分节编译</option>
          </select>
          <button type="button" onClick={() => { void openBuildPicker() }} title="选择部分文件（含根目录/一级目录下的文件）手动编译 Wiki" style={{ height: 28, padding: '0 10px', borderRadius: 6, border: '1px solid #4f46e5', background: 'transparent', color: '#4f46e5', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>选择文件…</button>
          <button type="button" onClick={() => { void triggerBuild() }} style={{ height: 28, padding: '0 10px', borderRadius: 6, border: 0, background: '#4f46e5', color: '#fff', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>整库编译 Wiki</button>
          <button type="button" onClick={() => { void loadAll() }} style={{ height: 28, padding: '0 8px', borderRadius: 6, border: '1px solid var(--border, #cbd5e1)', background: 'transparent', fontSize: 12, cursor: 'pointer' }}>刷新</button>
        </div>
      </header>

      {notice && (
        <div style={{ padding: '6px 14px', fontSize: 12, background: 'rgba(79,70,229,0.08)', borderBottom: '1px solid var(--border, #e2e8f0)' }}>
          {notice}
        </div>
      )}

      {/* 主体：当 externalSidebar 为 true 时 100% 全宽展示，不再渲染第二根侧边栏 */}
      <div style={{ display: 'grid', gridTemplateColumns: props.externalSidebar ? '1fr' : '220px 1fr', flex: 1, minHeight: 0, overflow: 'hidden' }}>
        {!props.externalSidebar && (
        <aside style={{ borderRight: '1px solid var(--border, #e2e8f0)', padding: 10, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8 }}>
          <input
            type="search"
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="过滤实体 / 概念 / #标签…"
            style={{ width: '100%', height: 28, borderRadius: 6, border: '1px solid var(--border, #cbd5e1)', padding: '0 8px', fontSize: 12 }}
          />
          <div style={{ display: 'flex', gap: 4 }}>
            <button
              type="button"
              onClick={() => setTreeMode('folder')}
              style={{
                flex: 1, padding: '3px 6px', borderRadius: 5, fontSize: 11.5, cursor: 'pointer',
                border: '1px solid var(--border, #cbd5e1)',
                background: treeMode === 'folder' ? 'rgba(79,70,229,0.12)' : 'transparent',
                fontWeight: treeMode === 'folder' ? 600 : 400,
              }}
            >多级目录</button>
            <button
              type="button"
              onClick={() => setTreeMode('type')}
              style={{
                flex: 1, padding: '3px 6px', borderRadius: 5, fontSize: 11.5, cursor: 'pointer',
                border: '1px solid var(--border, #cbd5e1)',
                background: treeMode === 'type' ? 'rgba(79,70,229,0.12)' : 'transparent',
                fontWeight: treeMode === 'type' ? 600 : 400,
              }}
            >按类型</button>
          </div>
          {loading && graph.nodes.length === 0 ? (
            <div style={{ fontSize: 12, opacity: 0.6 }}>正在加载 Wiki…</div>
          ) : filteredNodes.length === 0 && (treeMode !== 'folder' || ((props.extraFolders?.length ?? 0) + (graph.entryFolders?.length ?? 0)) === 0 || search.trim().length > 0) ? (
            <div style={{ fontSize: 12, opacity: 0.65, lineHeight: 1.6 }}>
              当前还没有编译出的 Wiki 页。点击右上角「+ 编译 Wiki 入队」即可自动抽取实体、概念与关系图。
            </div>
          ) : treeMode === 'folder' ? (() => {
            const mergedExtraFolders = [...new Set([...(graph.entryFolders ?? []), ...(props.extraFolders ?? [])])]
            const root = buildFolderTree(filteredNodes, search.trim() ? undefined : mergedExtraFolders)
            const renderDir = (dir: FolderTreeNode, depth: number): ReactElement => {
              const isCollapsed = collapsedDirs.has(dir.path)
              const childDirs = [...dir.children.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
              const totalInDir = countFolderPages(dir)
              return (
                <div key={dir.path || 'root'} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  {dir.path && (
                    <button
                      type="button"
                      onClick={() => setCollapsedDirs(prev => {
                        const next = new Set(prev)
                        if (next.has(dir.path)) next.delete(dir.path)
                        else next.add(dir.path)
                        return next
                      })}
                      style={{
                        textAlign: 'left', padding: '3px 4px', paddingLeft: depth * 12 + 4, border: 0, background: 'transparent',
                        cursor: 'pointer', fontSize: 11.5, fontWeight: 700, opacity: totalInDir > 0 ? 0.85 : 0.6, display: 'flex', alignItems: 'center', gap: 4,
                      }}
                    >
                      <span>{isCollapsed ? '▸' : '▾'}</span>
                      <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>📁 {dir.name}</span>
                      <span style={{ fontSize: 10.5, fontWeight: 500, opacity: 0.65 }}>{totalInDir}</span>
                    </button>
                  )}
                  {!isCollapsed && (
                    <>
                      {childDirs.map(child => renderDir(child, dir.path ? depth + 1 : depth))}
                      {dir.pages.map(n => (
                        <button
                          key={n.slug}
                          type="button"
                          onClick={() => { void openPage(n.slug) }}
                          style={{
                            textAlign: 'left', padding: '4px 8px', paddingLeft: (dir.path ? depth + 1 : depth) * 12 + 8,
                            borderRadius: 6, border: 0, cursor: 'pointer', fontSize: 12,
                            background: selectedSlug === n.slug ? 'rgba(79,70,229,0.12)' : 'transparent',
                            fontWeight: selectedSlug === n.slug ? 600 : 400,
                            display: 'flex', alignItems: 'center', gap: 6,
                          }}
                        >
                          <span style={{ width: 6, height: 6, borderRadius: '50%', flexShrink: 0, background: n.status === 'done' ? '#10b981' : n.status === 'partial' ? '#f59e0b' : '#ef4444' }} />
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>{n.title || n.slug}</span>
                        </button>
                      ))}
                    </>
                  )}
                </div>
              )
            }
            return renderDir(root, 0)
          })() : (
            PAGE_TYPE_GROUPS.map(g => {
              const list = filteredNodes.filter(n => normalizePageType(n) === g.key)
              if (list.length === 0 && g.key === 'other') return null
              const isCollapsed = collapsedTypes.has(g.key)
              return (
                <div key={g.key} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <button
                    type="button"
                    onClick={() => setCollapsedTypes(prev => {
                      const next = new Set(prev)
                      if (next.has(g.key)) next.delete(g.key)
                      else next.add(g.key)
                      return next
                    })}
                    style={{
                      fontSize: 11.5, fontWeight: 700, opacity: list.length === 0 ? 0.45 : 0.85,
                      padding: '4px 6px', border: 0, background: 'transparent', cursor: 'pointer',
                      display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderRadius: 5,
                    }}
                  >
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <span style={{ fontSize: 10, width: 10 }}>{isCollapsed ? '▸' : '▾'}</span>
                      <span>{g.icon} {g.label}</span>
                    </span>
                    <span style={{ fontSize: 11, opacity: 0.7 }}>{list.length}</span>
                  </button>
                  {!isCollapsed && list.map(n => (
                    <button
                      key={n.slug}
                      type="button"
                      onClick={() => { void openPage(n.slug) }}
                      style={{
                        textAlign: 'left', padding: '5px 8px 5px 20px', borderRadius: 6, border: 0, cursor: 'pointer', fontSize: 12,
                        background: selectedSlug === n.slug ? 'rgba(79,70,229,0.12)' : 'transparent',
                        fontWeight: selectedSlug === n.slug ? 600 : 400,
                        display: 'flex', alignItems: 'center', gap: 6,
                      }}
                    >
                      <span style={{ width: 6, height: 6, borderRadius: '50%', flexShrink: 0, background: n.status === 'done' ? '#10b981' : n.status === 'partial' ? '#f59e0b' : '#ef4444' }} />
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>{n.title || n.slug}</span>
                    </button>
                  ))}
                </div>
              )
            })
          )}
        </aside>
        )}

        <main style={{ padding: 14, overflowY: 'auto', minHeight: 0 }}>
          {tab === 'graph' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={() => {
                    setActiveCommunityId(null)
                    setGraphViewMode(isCommunityOverview ? 'nodes' : 'community')
                  }}
                  style={{
                    padding: '4px 9px', borderRadius: 6, fontSize: 12, cursor: 'pointer',
                    border: '1px solid var(--border, #cbd5e1)',
                    background: isCommunityOverview ? 'rgba(79,70,229,0.12)' : 'transparent',
                    fontWeight: isCommunityOverview ? 600 : 400,
                  }}
                >视图：{isCommunityOverview ? '社区超节点' : '展开节点'}</button>
                {activeCommunityId !== null && (
                  <button
                    type="button"
                    onClick={() => { setActiveCommunityId(null); setGraphViewMode('community') }}
                    style={{ padding: '4px 9px', borderRadius: 6, border: 0, background: '#4f46e5', color: '#fff', fontSize: 12, cursor: 'pointer' }}
                  >← 返回社区总览（当前：社区 #{activeCommunityId}）</button>
                )}
                <button type="button" onClick={() => setColorBy(c => c === 'community' ? 'type' : 'community')} style={{ padding: '4px 9px', borderRadius: 6, border: '1px solid var(--border, #cbd5e1)', background: 'transparent', fontSize: 12, cursor: 'pointer' }}>
                  着色：{colorBy === 'community' ? 'Louvain 社区' : '页面类型'}
                </button>
                <select
                  value={graphTypeFilter}
                  onChange={e => setGraphTypeFilter(e.target.value)}
                  style={{ height: 27, borderRadius: 6, border: '1px solid var(--border, #cbd5e1)', fontSize: 12, padding: '0 6px' }}
                >
                  <option value="all">全部类型</option>
                  {PAGE_TYPE_GROUPS.filter(g => g.key !== 'other').map(g => <option key={g.key} value={g.key}>{g.label}</option>)}
                </select>
                <select
                  value={String(graphMaxNodes)}
                  onChange={e => setGraphMaxNodes(Number(e.target.value))}
                  style={{ height: 27, borderRadius: 6, border: '1px solid var(--border, #cbd5e1)', fontSize: 12, padding: '0 6px' }}
                >
                  <option value="30">Top 30 节点</option>
                  <option value="60">Top 60 节点</option>
                  <option value="120">Top 120 节点</option>
                  <option value="0">全部 ({graph.nodes.length})</option>
                </select>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, cursor: 'pointer' }}>
                  <input type="checkbox" checked={graphHideOrphans} onChange={e => setGraphHideOrphans(e.target.checked)} />
                  <span>隐藏孤立页</span>
                </label>
                <span style={{ fontSize: 11.5, opacity: 0.65 }}>当前显示 {visibleGraph.nodes.length}/{graph.nodes.length} 节点</span>
                <button type="button" onClick={() => setPan(p => ({ ...p, scale: Math.min(2.8, p.scale * 1.18) }))} style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid var(--border, #cbd5e1)', background: 'transparent', fontSize: 12, cursor: 'pointer' }}>放大 +</button>
                <button type="button" onClick={() => setPan(p => ({ ...p, scale: Math.max(0.4, p.scale * 0.85) }))} style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid var(--border, #cbd5e1)', background: 'transparent', fontSize: 12, cursor: 'pointer' }}>缩小 -</button>
                <button type="button" onClick={() => setPan({ x: 0, y: 0, scale: 1 })} style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid var(--border, #cbd5e1)', background: 'transparent', fontSize: 12, cursor: 'pointer' }}>重置</button>
                {highlightSlugs.size > 0 && (
                  <button type="button" onClick={() => setHighlightSlugs(new Set())} style={{ padding: '4px 8px', borderRadius: 6, border: 0, background: '#4f46e5', color: '#fff', fontSize: 12, cursor: 'pointer' }}>清除高亮</button>
                )}
                {hoveredSlug && nodeMap.get(hoveredSlug) && (
                  <span style={{ marginLeft: 'auto', fontSize: 12, padding: '3px 8px', borderRadius: 6, border: '1px solid #4f46e5' }}>
                    [{nodeMap.get(hoveredSlug)!.pageType ?? 'concept'} · 社区 #{nodeMap.get(hoveredSlug)!.community ?? 0}] {nodeMap.get(hoveredSlug)!.title}：{(nodeMap.get(hoveredSlug)!.summary || '（无 L0 摘要）').slice(0, 80)}
                  </span>
                )}
              </div>

              {visibleGraph.nodes.length === 0 ? (
                <div style={{ padding: 36, textAlign: 'center', border: '1px dashed var(--border, #cbd5e1)', borderRadius: 10, opacity: 0.75 }}>
                  暂无可展示的关系图节点。可取消勾选「隐藏孤立页」或点击右上角「+ 编译 Wiki 入队」。
                </div>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: graphDrawerOpen && selectedNode ? 'minmax(0, 1fr) 390px' : '1fr', gap: 12, alignItems: 'stretch' }}>
                  <div style={{ border: '1px solid var(--border, #e2e8f0)', borderRadius: 10, overflow: 'hidden', position: 'relative' }}>
                    <svg
                      viewBox="0 0 960 520"
                      style={{ width: '100%', height: 500, display: 'block', cursor: 'grab' }}
                      onWheel={e => {
                        e.preventDefault()
                        setPan(p => ({ ...p, scale: Math.max(0.4, Math.min(2.8, p.scale * (e.deltaY < 0 ? 1.12 : 0.89))) }))
                      }}
                      onMouseDown={e => {
                        if ((e.target as Element).closest('[data-node]')) return
                        dragRef.current = { active: true, sx: e.clientX - pan.x, sy: e.clientY - pan.y }
                      }}
                      onMouseMove={e => {
                        if (!dragRef.current.active) return
                        setPan(p => ({ ...p, x: e.clientX - dragRef.current.sx, y: e.clientY - dragRef.current.sy }))
                      }}
                      onMouseUp={() => { dragRef.current.active = false }}
                      onMouseLeave={() => { dragRef.current.active = false }}
                    >
                      <g transform={`translate(${pan.x} ${pan.y}) scale(${pan.scale})`}>
                        {isCommunityOverview ? (
                          <>
                            {communitySuperGraph.edges.map((e, idx) => {
                              const pa = communitySuperGraph.positions.get(e.a)
                              const pb = communitySuperGraph.positions.get(e.b)
                              if (!pa || !pb) return null
                              return (
                                <line
                                  key={`ce-${idx}`}
                                  x1={pa.x} y1={pa.y} x2={pb.x} y2={pb.y}
                                  stroke="#94a3b8"
                                  strokeWidth={Math.min(4, 0.8 + Math.sqrt(e.count) * 0.7)}
                                  opacity={0.45}
                                />
                              )
                            })}
                            {communitySuperGraph.communities.map(c => {
                              const pos = communitySuperGraph.positions.get(c.id)
                              if (!pos) return null
                              const r = Math.min(34, 15 + Math.sqrt(c.nodeCount) * 3.5)
                              const fill = PALETTE[c.id % PALETTE.length]
                              return (
                                <g
                                  key={`comm-${c.id}`}
                                  data-node={`comm-${c.id}`}
                                  style={{ cursor: 'pointer' }}
                                  onClick={() => { setActiveCommunityId(c.id); setGraphViewMode('nodes'); setPan({ x: 0, y: 0, scale: 1 }) }}
                                >
                                  <circle cx={pos.x} cy={pos.y} r={r} fill={fill} fillOpacity={0.85} stroke="#fff" strokeWidth={2.5} />
                                  <text x={pos.x} y={pos.y + 4} textAnchor="middle" fontSize={12} fontWeight={700} fill="#fff">{c.nodeCount}</text>
                                  <text x={pos.x} y={pos.y + r + 14} textAnchor="middle" fontSize={11} fontWeight={600} fill="currentColor">
                                    #{c.id} {(c.topNodes[0] ?? '社区').slice(0, 12)}
                                  </text>
                                </g>
                              )
                            })}
                          </>
                        ) : (() => {
                          const focusSlug = hoveredSlug ?? (graphDrawerOpen && selectedSlug ? selectedSlug : null)
                          const focusNeighbors = new Set<string>()
                          if (focusSlug) {
                            focusNeighbors.add(focusSlug)
                            for (const e of visibleGraph.edges) {
                              if (e.source === focusSlug) focusNeighbors.add(e.target)
                              if (e.target === focusSlug) focusNeighbors.add(e.source)
                            }
                          }
                          return (
                            <>
                              {visibleGraph.edges.map((edge, i) => {
                                const a = positions.get(edge.source)
                                const b = positions.get(edge.target)
                                if (!a || !b) return null
                                const hi = (focusSlug !== null && focusNeighbors.has(edge.source) && focusNeighbors.has(edge.target))
                                  || (highlightSlugs.size > 0 && highlightSlugs.has(edge.source) && highlightSlugs.has(edge.target))
                                const dim = (focusSlug !== null || highlightSlugs.size > 0) && !hi
                                const w = Number(edge.weight ?? 1)
                                return (
                                  <line
                                    key={`${edge.source}-${edge.target}-${i}`}
                                    x1={a.x} y1={a.y} x2={b.x} y2={b.y}
                                    stroke={hi ? '#0f172a' : w >= 5 ? '#10b981' : '#94a3b8'}
                                    strokeWidth={hi ? 2 : Math.min(1.5, 0.55 + w * 0.12)}
                                    opacity={dim ? 0.08 : hi ? 0.85 : 0.42}
                                  />
                                )
                              })}
                              {visibleGraph.nodes.map(node => {
                                const p = positions.get(node.slug)
                                if (!p) return null
                                const r = Math.min(8.5, 3.5 + Math.sqrt(node.degree || 0) * 1.35)
                                const typeIdx = Math.max(0, PAGE_TYPE_GROUPS.findIndex(g => g.key === normalizePageType(node)))
                                const fill = PALETTE[(colorBy === 'community' ? (node.community ?? 0) : typeIdx) % PALETTE.length]
                                const hi = selectedSlug === node.slug || highlightSlugs.has(node.slug)
                                const isFocusRelated = focusSlug !== null && focusNeighbors.has(node.slug)
                                const dim = (focusSlug !== null && !isFocusRelated) || (highlightSlugs.size > 0 && !highlightSlugs.has(node.slug))
                                const showLabel = visibleGraph.nodes.length <= 24
                                  || pan.scale >= 1.35
                                  || hi
                                  || isFocusRelated
                                  || topLabelSlugs.has(node.slug)
                                return (
                                  <g
                                    key={node.slug}
                                    data-node={node.slug}
                                    opacity={dim ? 0.16 : 1}
                                    style={{ cursor: 'pointer' }}
                                    onClick={() => { void openPage(node.slug, { stayInGraph: true }) }}
                                    onMouseEnter={() => setHoveredSlug(node.slug)}
                                    onMouseLeave={() => setHoveredSlug(null)}
                                  >
                                    <circle cx={p.x} cy={p.y} r={hi ? r + 2 : r} fill={fill} stroke={hi ? '#0f172a' : '#fff'} strokeWidth={hi ? 2.2 : 1} />
                                    {showLabel && (
                                      <text x={p.x} y={p.y + r + 11} textAnchor="middle" fontSize={9.5} fontWeight={hi ? 700 : 400} fill="currentColor" opacity={isFocusRelated || hi ? 1 : 0.8}>
                                        {(node.title || node.slug).slice(0, 14)}
                                      </text>
                                    )}
                                  </g>
                                )
                              })}
                            </>
                          )
                        })()}
                      </g>
                    </svg>
                    {/* 左下角类型图例浮窗 */}
                    <div style={{ position: 'absolute', left: 10, bottom: 10, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--border, #e2e8f0)', background: 'var(--bg, rgba(255,255,255,0.92))', fontSize: 11, display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <strong style={{ fontSize: 11, marginBottom: 2 }}>节点类型</strong>
                      {PAGE_TYPE_GROUPS.filter(g => g.key !== 'other').map((g, idx) => {
                        const count = graph.nodes.filter(n => normalizePageType(n) === g.key).length
                        return (
                          <button
                            key={g.key}
                            type="button"
                            onClick={() => setGraphTypeFilter(cur => cur === g.key ? 'all' : g.key)}
                            style={{ display: 'flex', alignItems: 'center', gap: 6, border: 0, background: graphTypeFilter === g.key ? 'rgba(79,70,229,0.1)' : 'transparent', padding: '1px 4px', borderRadius: 4, cursor: 'pointer', fontSize: 11 }}
                          >
                            <span style={{ width: 8, height: 8, borderRadius: '50%', background: PALETTE[idx % PALETTE.length] }} />
                            <span>{g.label}</span>
                            <span style={{ marginLeft: 'auto', opacity: 0.65 }}>{count}</span>
                          </button>
                        )
                      })}
                    </div>
                  </div>

                  {/* 点击图谱节点滑出的右侧详情抽屉（不跳离图谱） */}
                  {graphDrawerOpen && selectedNode && (() => {
                    const parsed = parseWikiDocFrontmatter(pageContent)
                    const pageTypeKey = normalizePageType({ ...selectedNode, pageType: parsed.type || selectedNode.pageType || 'concept' })
                    const badge = TYPE_BADGE_STYLES[pageTypeKey] ?? TYPE_BADGE_STYLES.concept!
                    const tags = [...new Set([...parsed.tags, ...selectedNode.tags])]
                    const relatedList = [...new Set([...parsed.related, ...selectedNode.outLinks])]
                    const sourcesList = parsed.sources.length > 0 ? parsed.sources : (parsed.category ? [parsed.category] : [])
                    const displayTitle = parsed.title || selectedNode.title || selectedNode.slug
                    const displayDate = parsed.created || parsed.updated || ''
                    return (
                      <aside style={{ border: '1px solid var(--border, #e2e8f0)', borderRadius: 10, background: 'var(--bg, #fff)', display: 'flex', flexDirection: 'column', maxHeight: 500, overflow: 'hidden' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 12px', borderBottom: '1px solid var(--border, #e2e8f0)' }}>
                          <strong style={{ fontSize: 13, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{displayTitle}</strong>
                          <button type="button" onClick={() => { void navigator.clipboard?.writeText(`[[${selectedNode.slug}]]`).catch(() => {}); setNotice(`已复制双链 [[${selectedNode.slug}]]`) }} style={{ padding: '2px 7px', borderRadius: 5, border: '1px solid var(--border, #cbd5e1)', background: 'transparent', fontSize: 11.5, cursor: 'pointer' }}>🔗 链接</button>
                          <button type="button" onClick={() => { setDocMode('split'); setTab('doc') }} style={{ padding: '2px 7px', borderRadius: 5, border: '1px solid var(--border, #cbd5e1)', background: 'transparent', fontSize: 11.5, cursor: 'pointer' }}>✏️ 编辑</button>
                          <button type="button" aria-label="关闭侧栏" onClick={() => setGraphDrawerOpen(false)} style={{ padding: '2px 7px', borderRadius: 5, border: 0, background: 'transparent', fontSize: 14, cursor: 'pointer', opacity: 0.7 }}>✕</button>
                        </div>
                        <div style={{ padding: 12, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 10 }}>
                          <div style={{ padding: 12, borderRadius: 10, border: '1px solid var(--border, #e2e8f0)', background: 'var(--card-bg, rgba(248,250,252,0.7))', display: 'flex', flexDirection: 'column', gap: 8 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                              <span style={{ width: 28, height: 28, borderRadius: 8, background: badge.bg, color: badge.fg, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 14 }}>{badge.icon}</span>
                              <span style={{ padding: '2px 7px', borderRadius: 5, background: badge.bg, color: badge.fg, fontWeight: 700, fontSize: 10.5 }}>{badge.label}</span>
                              {displayDate && <span style={{ fontSize: 11.5, opacity: 0.7 }}>📅 {displayDate}</span>}
                            </div>
                            {tags.length > 0 && (
                              <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                                {tags.map(t => <span key={t} style={{ padding: '1px 6px', borderRadius: 99, border: '1px solid var(--border, #cbd5e1)', fontSize: 11 }}>🏷️ {t}</span>)}
                              </div>
                            )}
                            {sourcesList.length > 0 && (
                              <div style={{ fontSize: 11.5 }}>
                                <div style={{ opacity: 0.65, marginBottom: 4 }}>Sources ({sourcesList.length})</div>
                                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                                  {sourcesList.map((s, idx) => <span key={idx} style={{ padding: '2px 7px', borderRadius: 6, border: '1px solid var(--border, #cbd5e1)', background: 'var(--bg, #fff)', fontSize: 11 }}>📄 {s}</span>)}
                                </div>
                              </div>
                            )}
                            {relatedList.length > 0 && (
                              <div style={{ fontSize: 11.5 }}>
                                <div style={{ opacity: 0.65, marginBottom: 4 }}>Related ({relatedList.length})</div>
                                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                                  {relatedList.map(rel => (
                                    <button key={rel} type="button" onClick={() => { void openPage(rel, { stayInGraph: true }) }} style={{ padding: '2px 7px', borderRadius: 6, border: '1px solid var(--border, #cbd5e1)', background: 'var(--bg, #fff)', fontSize: 11, cursor: 'pointer' }}>
                                      {rel} ↗
                                    </button>
                                  ))}
                                </div>
                              </div>
                            )}
                          </div>
                          <div>
                            {renderWikiMarkdownBody(parsed.body || pageContent, slug => { void openPage(slug, { stayInGraph: true }) })}
                          </div>
                        </div>
                      </aside>
                    )
                  })()}
                </div>
              )}

              {/* 三列洞察卡片 */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>
                <div style={{ padding: 10, border: '1px solid var(--border, #e2e8f0)', borderRadius: 8 }}>
                  <strong style={{ fontSize: 12.5 }}>Louvain 社区（{(graph.communities ?? []).length}）</strong>
                  {(graph.communities ?? []).slice(0, 6).map(c => (
                    <div key={c.id} onClick={() => setHighlightSlugs(new Set(c.nodeIds))} style={{ fontSize: 12, marginTop: 5, cursor: 'pointer' }}>
                      ● #{c.id}（{c.nodeCount} 页 · 内聚 {c.cohesion.toFixed(2)}）：{c.topNodes.join('、')}
                    </div>
                  ))}
                </div>
                <div style={{ padding: 10, border: '1px solid var(--border, #e2e8f0)', borderRadius: 8 }}>
                  <strong style={{ fontSize: 12.5 }}>惊喜连接（{(graph.surprisingConnections ?? []).length}）</strong>
                  {(graph.surprisingConnections ?? []).slice(0, 5).map((s, idx) => (
                    <div key={idx} onClick={() => setHighlightSlugs(new Set([s.source?.slug, s.target?.slug].filter((x): x is string => Boolean(x))))} style={{ fontSize: 12, marginTop: 5, cursor: 'pointer' }}>
                      {s.source?.label ?? s.source?.slug} ↔ {s.target?.label ?? s.target?.slug}（{(s.reasons ?? []).join('、')}）
                    </div>
                  ))}
                </div>
                <div style={{ padding: 10, border: '1px solid var(--border, #e2e8f0)', borderRadius: 8 }}>
                  <strong style={{ fontSize: 12.5 }}>知识缺口（{(graph.knowledgeGaps ?? []).length}）</strong>
                  {(graph.knowledgeGaps ?? []).slice(0, 5).map((g, idx) => (
                    <div key={idx} onClick={() => setHighlightSlugs(new Set(g.nodeIds))} style={{ fontSize: 12, marginTop: 5, cursor: 'pointer' }}>
                      [{g.type}] {g.title} — {g.suggestion}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {tab === 'doc' && (
            !selectedNode ? (
              <div style={{ padding: 28, textAlign: 'center', opacity: 0.7 }}>从左侧选择一篇 Wiki 页面即可阅读或分屏编辑。</div>
            ) : (() => {
              const parsed = parseWikiDocFrontmatter(pageContent)
              const pageTypeKey = normalizePageType({ ...selectedNode, pageType: parsed.type || selectedNode.pageType || 'concept' })
              const badge = TYPE_BADGE_STYLES[pageTypeKey] ?? TYPE_BADGE_STYLES.concept!
              const tags = [...new Set([...parsed.tags, ...selectedNode.tags])]
              const relatedList = [...new Set([...parsed.related, ...selectedNode.outLinks])]
              const sourcesList = parsed.sources.length > 0 ? parsed.sources : (parsed.category ? [parsed.category] : [])
              const displayTitle = parsed.title || selectedNode.title || selectedNode.slug
              const displayDate = parsed.created || parsed.updated || (selectedNode as { updatedAt?: string }).updatedAt?.slice(0, 10) || ''
              return (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 920 }}>
                  {/* 顶部操作条 */}
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard?.writeText(`[[${selectedNode.slug}]]`).catch(() => {})
                        setNotice(`已复制双链 [[${selectedNode.slug}]]`)
                      }}
                      style={{ padding: '4px 10px', borderRadius: 6, fontSize: 12, cursor: 'pointer', border: '1px solid var(--border, #cbd5e1)', background: 'transparent' }}
                    >🔗 链接</button>
                    {([['preview', '阅读预览'], ['split', '分屏编辑'], ['edit', '✏️ 编辑']] as const).map(([m, lbl]) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setDocMode(m)}
                        style={{
                          padding: '4px 10px', borderRadius: 6, fontSize: 12, cursor: 'pointer',
                          border: '1px solid var(--border, #cbd5e1)',
                          background: docMode === m ? '#4f46e5' : 'transparent',
                          color: docMode === m ? '#fff' : 'inherit',
                        }}
                      >{lbl}</button>
                    ))}
                    {docMode !== 'preview' && (
                      <button
                        type="button"
                        disabled={savingPage}
                        onClick={() => { void saveCurrentPage() }}
                        style={{ padding: '4px 12px', borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: 'pointer', border: 0, background: '#10b981', color: '#fff' }}
                      >{savingPage ? '保存中…' : '💾 保存'}</button>
                    )}
                  </div>

                  {/* 截图同款：结构化 Frontmatter 元数据卡片 */}
                  <section style={{ padding: '16px 18px', borderRadius: 12, border: '1px solid var(--border, #e2e8f0)', background: 'var(--card-bg, rgba(248,250,252,0.7))', display: 'flex', flexDirection: 'column', gap: 12 }}>
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
                      <div style={{ width: 38, height: 38, borderRadius: 10, background: badge.bg, color: badge.fg, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 18, flexShrink: 0 }}>
                        {badge.icon}
                      </div>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: 17, fontWeight: 700, lineHeight: 1.35, marginBottom: 6 }}>{displayTitle}</div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
                          <span style={{ padding: '2px 8px', borderRadius: 6, background: badge.bg, color: badge.fg, fontWeight: 700, letterSpacing: 0.4, fontSize: 11 }}>{badge.label}</span>
                          {displayDate && <span style={{ opacity: 0.7 }}>📅 {displayDate}</span>}
                          {tags.map(tag => (
                            <span key={tag} style={{ padding: '1px 8px', borderRadius: 99, border: '1px solid var(--border, #cbd5e1)', opacity: 0.85, fontSize: 11.5 }}>🏷️ {tag}</span>
                          ))}
                        </div>
                      </div>
                    </div>

                    {/* Sources 区块 */}
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <div style={{ fontSize: 11.5, opacity: 0.65, fontWeight: 600 }}>📚 Sources ({sourcesList.length})</div>
                      {sourcesList.length === 0 ? (
                        <div style={{ fontSize: 12, opacity: 0.55 }}>暂无显式来源路径（来自知识库：{selectedNode.kbName}）</div>
                      ) : (
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {sourcesList.map((src, idx) => (
                            <span key={idx} style={{ padding: '4px 10px', borderRadius: 8, border: '1px solid var(--border, #cbd5e1)', background: 'var(--bg, #fff)', fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                              📄 {src}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Related 区块（点击直接跳转对应 Wiki 页） */}
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <div style={{ fontSize: 11.5, opacity: 0.65, fontWeight: 600 }}>↗ Related ({relatedList.length})</div>
                      {relatedList.length === 0 ? (
                        <div style={{ fontSize: 12, opacity: 0.55 }}>暂无关联页面</div>
                      ) : (
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {relatedList.map(rel => (
                            <button
                              key={rel}
                              type="button"
                              onClick={() => { void openPage(rel) }}
                              style={{
                                padding: '4px 10px', borderRadius: 8, border: '1px solid var(--border, #cbd5e1)',
                                background: 'var(--bg, #fff)', fontSize: 12, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 4,
                              }}
                            >{rel} ↗</button>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* 底部「更多」元信息区 */}
                    <div style={{ borderTop: '1px solid var(--border, #e2e8f0)', paddingTop: 8, fontSize: 12, opacity: 0.75 }}>
                      <button
                        type="button"
                        onClick={() => setShowMoreMeta(v => !v)}
                        style={{ border: 0, background: 'transparent', padding: 0, fontSize: 12, cursor: 'pointer', opacity: 0.85, fontWeight: 600 }}
                      >{showMoreMeta ? '▾ 更多' : '▸ 更多'}</button>
                      <div style={{ marginTop: 4, display: 'flex', gap: 14, flexWrap: 'wrap' }}>
                        <span>updated: {parsed.updated || displayDate || '—'}</span>
                        <span>status: {selectedNode.status}</span>
                        <span>社区: #{selectedNode.community ?? 0}</span>
                        <span>反链: {selectedNode.inLinks.length}</span>
                      </div>
                      {showMoreMeta && selectedNode.inLinks.length > 0 && (
                        <div style={{ marginTop: 8, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                          <span>被以下页面引用：</span>
                          {selectedNode.inLinks.map(srcSlug => (
                            <button
                              key={srcSlug}
                              type="button"
                              onClick={() => { void openPage(srcSlug) }}
                              style={{ padding: '2px 8px', borderRadius: 6, border: '1px solid var(--border, #cbd5e1)', background: 'transparent', fontSize: 11.5, cursor: 'pointer' }}
                            >↖ {srcSlug}</button>
                          ))}
                        </div>
                      )}
                    </div>
                  </section>

                  {/* 正文阅读 / 分屏 / 源码编辑 */}
                  {docMode === 'preview' ? (
                    <article style={{ padding: '6px 4px' }}>
                      {renderWikiMarkdownBody(parsed.body || pageContent, slug => { void openPage(slug) })}
                    </article>
                  ) : (
                    <div style={{ display: 'grid', gridTemplateColumns: docMode === 'split' ? '1fr 1fr' : '1fr', gap: 12 }}>
                      <textarea
                        value={pageContent}
                        onChange={e => setPageContent(e.target.value)}
                        style={{ width: '100%', minHeight: 420, padding: 12, borderRadius: 8, border: '1px solid var(--border, #cbd5e1)', fontFamily: 'monospace', fontSize: 12.5, lineHeight: 1.65 }}
                      />
                      {docMode === 'split' && (
                        <article style={{ padding: 14, border: '1px solid var(--border, #e2e8f0)', borderRadius: 8, maxHeight: 460, overflowY: 'auto' }}>
                          {renderWikiMarkdownBody(parsed.body || pageContent, slug => { void openPage(slug) })}
                        </article>
                      )}
                    </div>
                  )}
                </div>
              )
            })()
          )}

          {tab === 'lint' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <strong>{lintReport?.summary ?? '点击重新扫描执行健康检查'}</strong>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    type="button"
                    disabled={lintFixing}
                    onClick={() => { void runLintFix() }}
                    style={{ padding: '4px 12px', borderRadius: 6, border: 0, background: '#10b981', color: '#fff', fontSize: 12, fontWeight: 600, cursor: lintFixing ? 'wait' : 'pointer' }}
                  >{lintFixing ? '修复中…' : '✨ 一键修复'}</button>
                  <button type="button" onClick={() => { void runLint() }} style={{ padding: '4px 10px', borderRadius: 6, border: 0, background: '#4f46e5', color: '#fff', fontSize: 12, cursor: 'pointer' }}>重新扫描</button>
                </div>
              </div>
              {(lintReport?.findings ?? []).length === 0 && lintReport && (
                <div style={{ padding: 20, border: '1px solid var(--border, #e2e8f0)', borderRadius: 8, fontSize: 12.5, color: '#059669' }}>
                  ✅ 所有 Wiki 页面健康检查通过，无需修复。
                </div>
              )}
              {(lintReport?.findings ?? []).map((f, idx) => (
                <div key={idx} onClick={() => { void openPage(f.slug) }} style={{ padding: 10, border: '1px solid var(--border, #e2e8f0)', borderRadius: 8, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 10, fontSize: 12.5 }}>
                  <span style={{ fontWeight: 700, color: '#d97706' }}>[{f.kind}]</span>
                  <strong>{f.slug}</strong>
                  <span style={{ opacity: 0.8, flex: 1 }}>{f.detail}</span>
                  {(f.kind === 'dead_link' || f.kind === 'orphan') && (
                    <button
                      type="button"
                      disabled={lintFixing}
                      onClick={e => { e.stopPropagation(); void runLintFix(f.slug) }}
                      style={{ padding: '3px 8px', borderRadius: 6, border: '1px solid #10b981', background: 'transparent', color: '#059669', fontSize: 11.5, cursor: 'pointer', flexShrink: 0 }}
                    >修复此页</button>
                  )}
                </div>
              ))}
            </div>
          )}

          {tab === 'queue' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ fontSize: 12.5 }}>
                持久化串行队列：<strong>{queue.stats.running} 运行中 · {queue.stats.pending} 排队 · {queue.stats.done} 完成 · {queue.stats.failed} 失败</strong>（支持 Host 重启崩溃续跑与 3 次自动重试）
              </div>
              {queue.items.length === 0 ? (
                <div style={{ padding: 24, opacity: 0.65, fontSize: 12.5 }}>暂无队列任务，点击右上角「+ 编译 Wiki 入队」即可开始。</div>
              ) : queue.items.map(item => (
                <div key={item.id} style={{ padding: 10, border: '1px solid var(--border, #e2e8f0)', borderRadius: 8, display: 'flex', alignItems: 'center', gap: 10, fontSize: 12.5 }}>
                  <span style={{ fontWeight: 700 }}>[{item.status}]</span>
                  <span style={{ flex: 1 }}>{item.title}</span>
                  {item.error && <span style={{ color: '#dc2626', fontSize: 11.5 }}>{item.error}</span>}
                  {(item.status === 'pending' || item.status === 'running') && (
                    <button type="button" onClick={() => { void doQueueAction(item.id, 'cancel') }} style={{ padding: '3px 8px', borderRadius: 6, border: '1px solid var(--border, #cbd5e1)', background: 'transparent', fontSize: 11.5, cursor: 'pointer' }}>取消</button>
                  )}
                  {(item.status === 'failed' || item.status === 'cancelled') && (
                    <button type="button" onClick={() => { void doQueueAction(item.id, 'retry') }} style={{ padding: '3px 8px', borderRadius: 6, border: 0, background: '#4f46e5', color: '#fff', fontSize: 11.5, cursor: 'pointer' }}>重试</button>
                  )}
                </div>
              ))}
            </div>
          )}

          {tab === 'system' && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 12 }}>
              <div style={{ padding: 12, border: '1px solid var(--border, #e2e8f0)', borderRadius: 8 }}>
                <strong style={{ fontSize: 13 }}>OpenViking Sidecar 状态</strong>
                <p style={{ fontSize: 12.5, margin: '8px 0 0' }}>
                  {ovHealth?.ok ? '🟢 已连接（三路融合检索、L0/L1 语义摘要、Session Commit 已启用）' : `⚪ ${ovHealth?.status ?? 'disabled'}（未配置 OPENVIKING_URL，本地 FTS5 正常兜底）`}
                </p>
              </div>
              <div style={{ padding: 12, border: '1px solid var(--border, #e2e8f0)', borderRadius: 8 }}>
                <strong style={{ fontSize: 13 }}>任务模型路由（{models.length}）</strong>
                <p style={{ fontSize: 11.5, opacity: 0.7, margin: '4px 0 8px' }}>可在此直接为每项任务指定模型（选中即自动保存），留空默认跟随 DSH 主会话模型。</p>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {models.map(m => {
                    const saved = featureRoutes[m.feature]
                    const val = saved ? `${saved.provider}::${saved.model}` : ''
                    return (
                      <div key={m.feature} style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingBottom: 6, borderBottom: '1px dashed var(--border, #e2e8f0)' }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                          <strong style={{ fontSize: 12 }}>{m.feature}</strong>
                          <select
                            disabled={savingRoute}
                            value={val}
                            onChange={e => { void updateFeatureRoute(m.feature, e.target.value) }}
                            style={{ maxWidth: 240, height: 26, borderRadius: 6, border: '1px solid var(--border, #cbd5e1)', fontSize: 11.5, padding: '0 6px' }}
                          >
                            <option value="">{m.feature === 'skill-judge' ? '未单独指定（跟随会话 / 人工审核）' : '跟随 DSH 主会话默认'}</option>
                            {availableModels.map(item => (
                              <option key={`${item.provider}::${item.model}`} value={`${item.provider}::${item.model}`}>
                                {`${item.provider} / ${item.model}`}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div style={{ fontSize: 11.5, opacity: 0.78 }}>
                          当前生效：{m.provider && m.model ? <code>{`${m.provider}/${m.model}`}</code> : '未配置'}（{m.reason}）
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            </div>
          )}
        </main>
      </div>
      {pickerOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="选择要编译 Wiki 的文件"
          style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', zIndex: 3000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}
          onMouseDown={event => { if (event.target === event.currentTarget) setPickerOpen(false) }}
        >
          <div style={{ width: 'min(620px, 94vw)', maxHeight: '80vh', display: 'flex', flexDirection: 'column', background: 'var(--bg, #fff)', color: 'inherit', borderRadius: 12, border: '1px solid var(--border, #e2e8f0)', boxShadow: '0 20px 60px rgba(15,23,42,0.25)', overflow: 'hidden' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '12px 14px', borderBottom: '1px solid var(--border, #e2e8f0)' }}>
              <strong style={{ fontSize: 14, flex: 1 }}>选择文件编译 Wiki</strong>
              <button type="button" onClick={() => setPickerOpen(false)} aria-label="关闭" style={{ border: 0, background: 'transparent', fontSize: 18, cursor: 'pointer', lineHeight: 1 }}>✕</button>
            </div>
            <div style={{ padding: '10px 14px', display: 'flex', gap: 8, alignItems: 'center' }}>
              <input
                type="search"
                value={pickerSearch}
                autoFocus
                placeholder="搜索文件名或目录…"
                onChange={event => setPickerSearch(event.target.value)}
                style={{ flex: 1, height: 30, borderRadius: 6, border: '1px solid var(--border, #cbd5e1)', padding: '0 8px', fontSize: 12.5 }}
              />
              <button type="button" onClick={() => { void openBuildPicker() }} disabled={pickerLoading} style={{ height: 30, padding: '0 9px', borderRadius: 6, border: '1px solid var(--border, #cbd5e1)', background: 'transparent', fontSize: 12, cursor: 'pointer' }}>刷新</button>
            </div>
            <div style={{ flex: 1, minHeight: 120, overflowY: 'auto', padding: '0 14px 8px', display: 'flex', flexDirection: 'column', gap: 4 }}>
              {pickerLoading && <p style={{ fontSize: 12, opacity: 0.7 }}>正在读取文件…</p>}
              {pickerError && <p role="alert" style={{ fontSize: 12, color: '#dc2626', margin: 0 }}>{pickerError}</p>}
              {!pickerLoading && !pickerError && pickerDocs
                .filter(doc => {
                  const keyword = pickerSearch.trim().toLowerCase()
                  return keyword.length === 0 || doc.title.toLowerCase().includes(keyword) || doc.group.toLowerCase().includes(keyword)
                })
                .map(doc => (
                  <label key={doc.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', borderRadius: 6, cursor: 'pointer', background: pickerSelected.has(doc.id) ? 'rgba(79,70,229,0.08)' : 'transparent' }}>
                    <input
                      type="checkbox"
                      checked={pickerSelected.has(doc.id)}
                      onChange={event => setPickerSelected(prev => {
                        const next = new Set(prev)
                        if (event.target.checked) next.add(doc.id)
                        else next.delete(doc.id)
                        return next
                      })}
                    />
                    <span style={{ flex: 1, fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{doc.title}</span>
                    <span style={{ fontSize: 11, opacity: 0.6, flexShrink: 0 }}>{doc.group || '根目录'}</span>
                  </label>
                ))}
              {!pickerLoading && !pickerError && pickerDocs.length === 0 && <p style={{ fontSize: 12, opacity: 0.7 }}>当前知识库没有可编译的文件。</p>}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '10px 14px', borderTop: '1px solid var(--border, #e2e8f0)' }}>
              <span style={{ fontSize: 12, opacity: 0.7 }}>已选 {pickerSelected.size} 个文件（包括根目录和各级文件夹）</span>
              <div style={{ display: 'flex', gap: 6 }}>
                <button type="button" onClick={() => setPickerOpen(false)} style={{ height: 28, padding: '0 10px', borderRadius: 6, border: '1px solid var(--border, #cbd5e1)', background: 'transparent', fontSize: 12, cursor: 'pointer' }}>取消</button>
                <button type="button" disabled={pickerSelected.size === 0 || pickerLoading} onClick={() => { void triggerSelectedBuild() }} style={{ height: 28, padding: '0 12px', borderRadius: 6, border: 0, background: '#4f46e5', color: '#fff', fontSize: 12, fontWeight: 600, cursor: pickerSelected.size === 0 ? 'default' : 'pointer', opacity: pickerSelected.size === 0 ? 0.45 : 1 }}>编译选中文件</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
