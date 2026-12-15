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

interface WikiGraphNodeItem {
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

function buildFolderTree(nodes: readonly WikiGraphNodeItem[]): FolderTreeNode {
  const root: FolderTreeNode = { name: '', path: '', children: new Map(), pages: [] }
  for (const node of nodes) {
    const rawPath = (node.folderPath || `${node.kbName}/${normalizePageType(node)}`).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    const parts = rawPath.split('/').filter(Boolean)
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
    curr.pages.push(node)
  }
  return root
}

interface WikiGraphData {
  nodes: WikiGraphNodeItem[]
  edges: Array<{ source: string; target: string; kind: string; weight?: number }>
  orphans: string[]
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
  const [buildMode, setBuildMode] = useState<'cot' | 'section'>('cot')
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
        wikiFetchJson<WikiGraphData>(props.apiBase, 'trinity/obsidian-wiki').catch(() => ({ nodes: [], edges: [], orphans: [] })),
        wikiFetchJson<WikiQueueState>(props.apiBase, 'wiki/queue').catch(() => ({ stats: { pending: 0, running: 0, done: 0, failed: 0, cancelled: 0, paused: false }, items: [] })),
        wikiFetchJson<{ ok: boolean; status: string }>(props.apiBase, 'wiki/openviking/health').catch(() => ({ ok: false, status: 'disabled' })),
        wikiFetchJson<{ features?: Array<{ feature: string; provider?: string; model?: string; reason: string }> }>(props.apiBase, 'wiki/models').catch(() => ({ features: [] })),
        wikiFetchJson<{ models?: Array<{ provider: string; model: string }> }>(props.apiBase, 'wiki/available-models').catch(() => ({ models: [] })),
        wikiFetchJson<{ featureRoutes?: Record<string, { provider: string; model: string }> }>(props.apiBase, 'rules-settings').catch(() => ({ featureRoutes: {} })),
      ])
      setGraph(g)
      setQueue(q)
      setOvHealth(ov)
      setModels(m.features ?? [])
      setAvailableModels(avail.models ?? [])
      setFeatureRoutes(rulesResp.featureRoutes ?? {})
      if (!selectedSlug && g.nodes.length > 0) {
        const first = g.nodes[0]!.slug
        setSelectedSlug(first)
        const p = await wikiFetchJson<{ page?: { contentMd?: string } }>(props.apiBase, `wiki/pages/${encodeURIComponent(first)}`).catch(() => ({ page: undefined }))
        setPageContent(p.page?.contentMd ?? '')
      }
    } catch (error) {
      setNotice(`加载失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setLoading(false)
    }
  }, [props.apiBase, selectedSlug])

  useEffect(() => { void loadAll() }, [loadAll])

  // 当队列中有运行中或排队中的任务时，每 2 秒自动静默刷新进度与图谱，无需手动点刷新
  useEffect(() => {
    const active = queue.stats.running + queue.stats.pending
    if (active === 0) return
    const timer = window.setInterval(() => {
      void Promise.all([
        wikiFetchJson<WikiQueueState>(props.apiBase, 'wiki/queue').then(q => setQueue(q)).catch(() => {}),
        wikiFetchJson<WikiGraphData>(props.apiBase, 'trinity/obsidian-wiki').then(g => setGraph(g)).catch(() => {}),
      ])
    }, 2000)
    return () => window.clearInterval(timer)
  }, [props.apiBase, queue.stats.pending, queue.stats.running])

  const openPage = useCallback(async (slug: string) => {
    setSelectedSlug(slug)
    setTab('doc')
    try {
      const res = await wikiFetchJson<{ page?: { contentMd?: string } }>(props.apiBase, `wiki/pages/${encodeURIComponent(slug)}`)
      setPageContent(res.page?.contentMd ?? '')
    } catch (error) {
      setNotice(`读取页面失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }, [props.apiBase])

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

  const positions = useMemo(() => computeSimpleLayout(graph.nodes, graph.edges, 720, 380), [graph.edges, graph.nodes])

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
          <button type="button" onClick={() => { void triggerBuild() }} style={{ height: 28, padding: '0 10px', borderRadius: 6, border: 0, background: '#4f46e5', color: '#fff', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>+ 编译 Wiki 入队</button>
          <button type="button" onClick={() => { void loadAll() }} style={{ height: 28, padding: '0 8px', borderRadius: 6, border: '1px solid var(--border, #cbd5e1)', background: 'transparent', fontSize: 12, cursor: 'pointer' }}>刷新</button>
          <button type="button" onClick={props.onClose} style={{ height: 28, padding: '0 8px', borderRadius: 6, border: '1px solid var(--border, #cbd5e1)', background: 'transparent', fontSize: 12, cursor: 'pointer' }}>返回文档</button>
        </div>
      </header>

      {notice && (
        <div style={{ padding: '6px 14px', fontSize: 12, background: 'rgba(79,70,229,0.08)', borderBottom: '1px solid var(--border, #e2e8f0)' }}>
          {notice}
        </div>
      )}

      {/* 主体：左侧知识层级树 + 右侧多模式工作区 */}
      <div style={{ display: 'grid', gridTemplateColumns: '220px 1fr', flex: 1, minHeight: 0, overflow: 'hidden' }}>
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
          ) : filteredNodes.length === 0 ? (
            <div style={{ fontSize: 12, opacity: 0.65, lineHeight: 1.6 }}>
              当前还没有编译出的 Wiki 页。点击右上角「+ 编译 Wiki 入队」即可自动抽取实体、概念与关系图。
            </div>
          ) : treeMode === 'folder' ? (() => {
            const root = buildFolderTree(filteredNodes)
            const renderDir = (dir: FolderTreeNode, depth: number): ReactElement => {
              const isCollapsed = collapsedDirs.has(dir.path)
              const childDirs = [...dir.children.values()].sort((a, b) => a.name.localeCompare(b.name))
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
                        cursor: 'pointer', fontSize: 11.5, fontWeight: 700, opacity: 0.8, display: 'flex', alignItems: 'center', gap: 4,
                      }}
                    >
                      <span>{isCollapsed ? '▸' : '▾'}</span>
                      <span>📁 {dir.name}</span>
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
              if (list.length === 0) return null
              return (
                <div key={g.key} style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                  <div style={{ fontSize: 11.5, fontWeight: 700, opacity: 0.75, padding: '2px 4px' }}>{g.icon} {g.label} ({list.length})</div>
                  {list.map(n => (
                    <button
                      key={n.slug}
                      type="button"
                      onClick={() => { void openPage(n.slug) }}
                      style={{
                        textAlign: 'left', padding: '5px 8px', borderRadius: 6, border: 0, cursor: 'pointer', fontSize: 12,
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

        <main style={{ padding: 14, overflowY: 'auto', minHeight: 0 }}>
          {tab === 'graph' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                <button type="button" onClick={() => setColorBy(c => c === 'community' ? 'type' : 'community')} style={{ padding: '4px 9px', borderRadius: 6, border: '1px solid var(--border, #cbd5e1)', background: 'transparent', fontSize: 12, cursor: 'pointer' }}>
                  着色：{colorBy === 'community' ? 'Louvain 社区' : '页面类型'}
                </button>
                <button type="button" onClick={() => setPan(p => ({ ...p, scale: Math.min(2.6, p.scale * 1.18) }))} style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid var(--border, #cbd5e1)', background: 'transparent', fontSize: 12, cursor: 'pointer' }}>放大 +</button>
                <button type="button" onClick={() => setPan(p => ({ ...p, scale: Math.max(0.45, p.scale * 0.85) }))} style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid var(--border, #cbd5e1)', background: 'transparent', fontSize: 12, cursor: 'pointer' }}>缩小 -</button>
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

              {graph.nodes.length === 0 ? (
                <div style={{ padding: 36, textAlign: 'center', border: '1px dashed var(--border, #cbd5e1)', borderRadius: 10, opacity: 0.75 }}>
                  暂无关系图节点。请先选择一个知识库并点击右上角「+ 编译 Wiki 入队」，系统会自动抽取实体、概念、4-信号关系边与 Louvain 社区。
                </div>
              ) : (
                <div style={{ border: '1px solid var(--border, #e2e8f0)', borderRadius: 10, overflow: 'hidden' }}>
                  <svg
                    viewBox="0 0 720 380"
                    style={{ width: '100%', height: 380, display: 'block', cursor: 'grab' }}
                    onWheel={e => {
                      e.preventDefault()
                      setPan(p => ({ ...p, scale: Math.max(0.45, Math.min(2.6, p.scale * (e.deltaY < 0 ? 1.12 : 0.89))) }))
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
                      {graph.edges.map((edge, i) => {
                        const a = positions.get(edge.source)
                        const b = positions.get(edge.target)
                        if (!a || !b) return null
                        const hi = (hoveredSlug !== null && hoveredNeighbors.has(edge.source) && hoveredNeighbors.has(edge.target))
                          || (highlightSlugs.size > 0 && highlightSlugs.has(edge.source) && highlightSlugs.has(edge.target))
                        const dim = (hoveredSlug !== null || highlightSlugs.size > 0) && !hi
                        const w = Number(edge.weight ?? 1)
                        return (
                          <line
                            key={`${edge.source}-${edge.target}-${i}`}
                            x1={a.x} y1={a.y} x2={b.x} y2={b.y}
                            stroke={hi ? '#4f46e5' : w >= 5 ? '#10b981' : '#94a3b8'}
                            strokeWidth={hi ? 2.5 : Math.min(2.6, 0.9 + w * 0.22)}
                            opacity={dim ? 0.14 : 0.72}
                          />
                        )
                      })}
                      {graph.nodes.map(node => {
                        const p = positions.get(node.slug)
                        if (!p) return null
                        const r = Math.min(18, 7 + Math.sqrt(node.degree || 0) * 3.5)
                        const typeIdx = Math.max(0, PAGE_TYPE_GROUPS.findIndex(g => g.key === normalizePageType(node)))
                        const fill = PALETTE[(colorBy === 'community' ? (node.community ?? 0) : typeIdx) % PALETTE.length]
                        const hi = selectedSlug === node.slug || highlightSlugs.has(node.slug)
                        const dim = (hoveredSlug !== null && !hoveredNeighbors.has(node.slug)) || (highlightSlugs.size > 0 && !highlightSlugs.has(node.slug))
                        return (
                          <g
                            key={node.slug}
                            data-node={node.slug}
                            opacity={dim ? 0.2 : 1}
                            style={{ cursor: 'pointer' }}
                            onClick={() => { void openPage(node.slug) }}
                            onMouseEnter={() => setHoveredSlug(node.slug)}
                            onMouseLeave={() => setHoveredSlug(null)}
                          >
                            <circle cx={p.x} cy={p.y} r={r} fill={fill} stroke={hi ? '#0f172a' : '#fff'} strokeWidth={hi ? 2.8 : 1.5} />
                            <text x={p.x} y={p.y + r + 13} textAnchor="middle" fontSize={11} fill="currentColor">{(node.title || node.slug).slice(0, 14)}</text>
                          </g>
                        )
                      })}
                    </g>
                  </svg>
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
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <h2 style={{ margin: 0, fontSize: 18 }}>{selectedNode.title}</h2>
                  <span style={{ fontSize: 11.5, padding: '2px 7px', borderRadius: 99, background: 'rgba(79,70,229,0.1)' }}>{selectedNode.pageType ?? 'concept'}</span>
                  <span style={{ fontSize: 11.5, padding: '2px 7px', borderRadius: 99, background: 'rgba(16,185,129,0.12)' }}>{selectedNode.status}</span>
                  <div style={{ marginLeft: 'auto', display: 'flex', gap: 4 }}>
                    {([['preview', '阅读预览'], ['split', '分屏编辑'], ['edit', '源码']] as const).map(([m, lbl]) => (
                      <button key={m} type="button" onClick={() => setDocMode(m)} style={{ padding: '3px 9px', borderRadius: 6, fontSize: 12, cursor: 'pointer', border: '1px solid var(--border, #cbd5e1)', background: docMode === m ? '#4f46e5' : 'transparent', color: docMode === m ? '#fff' : 'inherit' }}>{lbl}</button>
                    ))}
                  </div>
                </div>
                {selectedNode.summary && (
                  <blockquote style={{ margin: 0, padding: '8px 12px', borderLeft: '3px solid #4f46e5', background: 'rgba(79,70,229,0.05)', fontSize: 12.5 }}>
                    <strong>L0 摘要：</strong>{selectedNode.summary}
                  </blockquote>
                )}
                {docMode === 'preview' ? (
                  <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', lineHeight: 1.72, margin: 0, padding: 14, border: '1px solid var(--border, #e2e8f0)', borderRadius: 8 }}>{pageContent}</pre>
                ) : (
                  <div style={{ display: 'grid', gridTemplateColumns: docMode === 'split' ? '1fr 1fr' : '1fr', gap: 10 }}>
                    <textarea
                      value={pageContent}
                      onChange={e => setPageContent(e.target.value)}
                      style={{ width: '100%', minHeight: 380, padding: 12, borderRadius: 8, border: '1px solid var(--border, #cbd5e1)', fontFamily: 'monospace', fontSize: 12.5, lineHeight: 1.65 }}
                    />
                    {docMode === 'split' && (
                      <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', lineHeight: 1.72, margin: 0, padding: 12, border: '1px solid var(--border, #e2e8f0)', borderRadius: 8, maxHeight: 420, overflowY: 'auto' }}>{pageContent}</pre>
                    )}
                  </div>
                )}
              </div>
            )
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
    </div>
  )
}
