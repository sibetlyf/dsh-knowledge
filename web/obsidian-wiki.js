/**
 * DSH Knowledge v3 — Obsidian 风格 Wiki 工作区（全功能耦合版）。
 *
 * 能力覆盖：
 *  1. 左栏：支持「按知识类型层级（概览/实体/概念/来源/综合/查询）」与「按知识库」双分组切换 + 底部常驻 Wiki 持久化编译队列（/wiki/queue）；
 *  2. 中栏：文档阅读/分屏实时编辑、支持滚轮缩放与鼠标拖拽的自动关系图谱（Louvain 社区/惊喜连接/知识缺口）、逐条 Lint 诊断列表、模型路由与 OpenViking Sidecar 状态；
 *  3. 右栏：L0 摘要、页面类型与社区、4-信号关联邻居、反向链接、出链与 Chunk 引用溯源；
 *  4. 零外部依赖，100% 遵循 DSH 控制台 CSP 策略与亮/暗主题变量。
 */

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 轻量 Obsidian Markdown 渲染：自动剥离 Frontmatter，支持标题、列表、代码块、行内代码、粗体、[[wikilink]] 与 [c:chunk] 引用。 */
function renderObsidianMarkdown(md, nodeMap) {
  const stripped = String(md ?? '').replace(/\r\n/g, '\n').replace(/^---\n[\s\S]*?\n---\n?/, '')
  const lines = stripped.split('\n')
  const out = []
  let inCode = false
  let inList = false

  const closeList = () => {
    if (inList) {
      out.push('</ul>')
      inList = false
    }
  }

  const formatInline = (text) => {
    let html = esc(text)
    html = html.replace(/`([^`]+)`/g, '<code class="obs-inline-code">$1</code>')
    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    html = html.replace(/\[\[([^[\]|#]+)(?:#([^[\]|]*))?(?:\|([^[\]]*))?\]\]/g, (_, rawTarget, _anchor, alias) => {
      const target = rawTarget.trim()
      const label = (alias || target).trim()
      const resolved = nodeMap.get(target)
        || [...nodeMap.values()].find(n => (n.title || '').trim().toLowerCase() === target.toLowerCase())
      if (resolved) {
        return `<button type="button" class="obs-wikilink" data-slug="${esc(resolved.slug)}" title="跳转到 ${esc(resolved.title)}">[[${esc(label)}]]</button>`
      }
      return `<span class="obs-wikilink is-unresolved" title="尚未创建的页面：${esc(target)}">[[${esc(label)}]]</span>`
    })
    html = html.replace(/\[c:([^\]\s]+)\]/g, '<span class="obs-cite-chip" title="Chunk 原文溯源">[c:$1]</span>')
    html = html.replace(/(^|\s)#([A-Za-z0-9_\-\u4e00-\u9fa5]+)/g, '$1<span class="obs-tag-pill">#$2</span>')
    return html
  }

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      closeList()
      if (!inCode) {
        inCode = true
        out.push('<pre class="obs-code-block"><code>')
      } else {
        inCode = false
        out.push('</code></pre>')
      }
      continue
    }
    if (inCode) {
      out.push(esc(line) + '\n')
      continue
    }
    const heading = /^(#{1,4})\s+(.+)$/.exec(line)
    if (heading) {
      closeList()
      const level = heading[1].length
      out.push(`<h${level} class="obs-h${level}">${formatInline(heading[2])}</h${level}>`)
      continue
    }
    const bullet = /^\s*[-*]\s+(.+)$/.exec(line)
    if (bullet) {
      if (!inList) {
        out.push('<ul class="obs-list">')
        inList = true
      }
      out.push(`<li>${formatInline(bullet[1])}</li>`)
      continue
    }
    if (line.trim() === '') {
      closeList()
      continue
    }
    closeList()
    out.push(`<p class="obs-p">${formatInline(line)}</p>`)
  }
  closeList()
  if (inCode) out.push('</code></pre>')
  return out.join('\n')
}

/** 轻量确定性力导向布局（带坐标缓存避免重复抖动）。 */
const layoutCache = new Map()
function computeGraphLayout(nodes, edges, width, height) {
  const n = nodes.length
  if (n === 0) return new Map()
  const key = `${n}:${edges.length}:${nodes.map(x => x.slug).slice(0, 20).join(',')}`
  if (layoutCache.has(key)) return layoutCache.get(key)

  const pos = new Map()
  const cx = width / 2
  const cy = height / 2
  const radius = Math.min(width, height) * 0.34
  nodes.forEach((node, idx) => {
    const angle = (2 * Math.PI * idx) / Math.max(1, n)
    pos.set(node.slug, {
      x: cx + Math.cos(angle) * radius,
      y: cy + Math.sin(angle) * radius,
      vx: 0,
      vy: 0,
    })
  })
  const iterations = Math.min(90, Math.max(30, n * 3))
  for (let iter = 0; iter < iterations; iter += 1) {
    for (let i = 0; i < n; i += 1) {
      const a = pos.get(nodes[i].slug)
      for (let j = i + 1; j < n; j += 1) {
        const b = pos.get(nodes[j].slug)
        const dx = b.x - a.x || 0.1
        const dy = b.y - a.y || 0.1
        const distSq = Math.max(400, dx * dx + dy * dy)
        const dist = Math.sqrt(distSq)
        const force = 3200 / distSq
        const fx = (dx / dist) * force
        const fy = (dy / dist) * force
        a.vx -= fx; a.vy -= fy
        b.vx += fx; b.vy += fy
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
      const fx = (dx / dist) * force
      const fy = (dy / dist) * force
      a.vx += fx; a.vy += fy
      b.vx -= fx; b.vy -= fy
    }
    for (const p of pos.values()) {
      p.vx += (cx - p.x) * 0.012
      p.vy += (cy - p.y) * 0.012
      p.vx *= 0.82
      p.vy *= 0.82
      p.x = Math.max(44, Math.min(width - 44, p.x + p.vx))
      p.y = Math.max(36, Math.min(height - 36, p.y + p.vy))
    }
  }
  if (layoutCache.size > 6) layoutCache.clear()
  layoutCache.set(key, pos)
  return pos
}

const PALETTE = ['#6366f1', '#10b981', '#0ea5e9', '#f59e0b', '#ec4899', '#8b5cf6', '#14b8a6', '#f97316', '#ef4444', '#84cc16', '#06b6d4', '#a855f7']

const PAGE_TYPE_GROUPS = [
  { key: 'overview', label: '概览', icon: '🗂️' },
  { key: 'entity', label: '实体', icon: '🧩' },
  { key: 'concept', label: '概念', icon: '💡' },
  { key: 'source', label: '来源', icon: '📖' },
  { key: 'synthesis', label: '综合与对比', icon: '🔗' },
  { key: 'query', label: '查询与记忆', icon: '💬' },
  { key: 'other', label: '其他页面', icon: '📄' },
]

function normalizePageType(node) {
  const raw = String(node?.pageType || '').toLowerCase()
  if (raw === 'comparison') return 'synthesis'
  if (PAGE_TYPE_GROUPS.some(g => g.key === raw)) return raw
  return 'concept'
}

export function createObsidianWikiWorkspace({ api, element, actionButton, onBuildWiki }) {
  const root = element('div', { class: 'obs-wiki-workspace obs-v3-shell' })
  const state = {
    loading: true,
    error: '',
    message: '',
    mode: 'doc', // 'doc' | 'graph' | 'lint' | 'system'
    docViewMode: 'preview', // 'preview' | 'split' | 'edit'
    draftMd: '',
    groupBy: 'type', // 'type' | 'folder'
    colorBy: 'community', // 'community' | 'type' | 'folder'
    search: '',
    graph: { nodes: [], edges: [], orphans: [], unresolved: [], folders: [], communities: [], surprisingConnections: [], knowledgeGaps: [] },
    queue: { stats: { pending: 0, running: 0, done: 0, failed: 0, cancelled: 0, paused: false }, items: [] },
    queueCollapsed: false,
    lintReport: null,
    modelsOverview: null,
    ovHealth: null,
    selectedSlug: null,
    currentPage: null,
    history: [],
    hoveredSlug: null,
    highlightSlugs: new Set(),
    collapsedGroups: new Set(),
    pan: { x: 0, y: 0, scale: 1 },
  }

  async function loadQueue() {
    try {
      const data = await api('/wiki/queue')
      if (data && data.stats) state.queue = data
    } catch {
      // 旧版后端无此路由时静默忽略
    }
  }

  async function loadSystemStatus() {
    const [models, ov] = await Promise.all([
      api('/wiki/models').catch(() => null),
      api('/wiki/openviking/health').catch(() => null),
    ])
    state.modelsOverview = models
    state.ovHealth = ov
  }

  async function loadGraph() {
    state.loading = true
    state.error = ''
    render()
    try {
      const [data] = await Promise.all([
        api('/trinity/obsidian-wiki'),
        loadQueue(),
        loadSystemStatus(),
      ])
      state.graph = data || { nodes: [], edges: [], orphans: [], unresolved: [], folders: [], communities: [], surprisingConnections: [], knowledgeGaps: [] }
      if (!state.selectedSlug && state.graph.nodes.length > 0) {
        await openPage(state.graph.nodes[0].slug, false)
      } else if (state.selectedSlug) {
        await openPage(state.selectedSlug, false)
      }
    } catch (error) {
      state.error = error?.message || String(error)
    } finally {
      state.loading = false
      render()
    }
  }

  async function openPage(slug, pushHistory = true) {
    if (!slug) return
    if (pushHistory && state.selectedSlug && state.selectedSlug !== slug) {
      state.history.push(state.selectedSlug)
      if (state.history.length > 30) state.history.shift()
    }
    state.selectedSlug = slug
    state.mode = 'doc'
    render()
    try {
      const res = await api(`/wiki/pages/${encodeURIComponent(slug)}`)
      state.currentPage = res?.page || null
      state.draftMd = state.currentPage?.contentMd || ''
    } catch (error) {
      state.message = `无法加载页面 ${slug}：${error?.message || String(error)}`
    }
    render()
  }

  async function runLint() {
    state.mode = 'lint'
    state.message = '正在执行 Wiki 健康检查…'
    render()
    try {
      const report = await api('/wiki/lint', { method: 'POST', body: JSON.stringify({}) })
      state.lintReport = report
      state.message = report?.summary || '健康检查完成'
    } catch (error) {
      state.message = `健康检查失败：${error?.message || String(error)}`
    }
    render()
  }

  async function queueAction(taskId, action) {
    try {
      await api(`/wiki/queue/${encodeURIComponent(taskId)}/${action}`, { method: 'POST', body: JSON.stringify({}) })
      await loadQueue()
      render()
    } catch (error) {
      state.message = `队列操作失败：${error?.message || String(error)}`
      render()
    }
  }

  function renderGraphCanvas(nodeMap) {
    const width = 760
    const height = 440
    const nodes = state.graph.nodes
    const edges = state.graph.edges
    if (nodes.length === 0) {
      return element('div', { class: 'obs-empty' }, '暂无 Wiki 页面，请先点击右上角「编译 Wiki」生成。')
    }
    const pos = computeGraphLayout(nodes, edges, width, height)
    const kbColor = new Map()
    state.graph.folders.forEach((f, idx) => kbColor.set(f.kbId, PALETTE[idx % PALETTE.length]))

    const neighbors = new Set()
    if (state.hoveredSlug) {
      neighbors.add(state.hoveredSlug)
      for (const e of edges) {
        if (e.source === state.hoveredSlug) neighbors.add(e.target)
        if (e.target === state.hoveredSlug) neighbors.add(e.source)
      }
    }

    const wrap = element('div', { class: 'obs-graph-wrap' })
    const colorLabel = state.colorBy === 'community' ? 'Louvain 社区' : state.colorBy === 'type' ? '页面类型' : '知识库'
    const hoveredNode = state.hoveredSlug ? nodeMap.get(state.hoveredSlug) : null

    const controls = element('div', { class: 'obs-graph-controls', style: 'display:flex;gap:6px;align-items:center;margin-bottom:8px;flex-wrap:wrap;' },
      actionButton(`着色：${colorLabel}`, () => {
        state.colorBy = state.colorBy === 'community' ? 'type' : state.colorBy === 'type' ? 'folder' : 'community'
        render()
      }, 'ghost small'),
      actionButton('放大 +', () => { state.pan.scale = Math.min(2.6, state.pan.scale * 1.18); render() }, 'ghost small'),
      actionButton('缩小 -', () => { state.pan.scale = Math.max(0.45, state.pan.scale * 0.85); render() }, 'ghost small'),
      actionButton('重置视角', () => { state.pan = { x: 0, y: 0, scale: 1 }; render() }, 'ghost small'),
      state.highlightSlugs.size > 0
        ? actionButton('清除高亮', () => { state.highlightSlugs = new Set(); render() }, 'primary small')
        : null,
      hoveredNode
        ? element('span', { class: 'obs-hover-l0', style: 'font-size:12px;margin-left:auto;padding:3px 8px;border-radius:6px;border:1px solid var(--border,#cbd5e1);' },
            `[${hoveredNode.pageType || 'concept'} · 社区 #${hoveredNode.community ?? 0}] ${hoveredNode.title}：${(hoveredNode.summary || '（无 L0 摘要）').slice(0, 88)}`)
        : element('span', { style: 'font-size:11.5px;opacity:0.65;margin-left:auto;' }, '滚轮缩放 · 拖拽平移 · 悬停查看 L0 摘要 · 点击打开页面'),
    )
    wrap.appendChild(controls)

    const svgHolder = element('div', { class: 'obs-graph-svg-holder', style: 'border:1px solid var(--border,#e2e8f0);border-radius:10px;overflow:hidden;background:var(--surface,#fff);' })
    const tf = `translate(${state.pan.x.toFixed(1)} ${state.pan.y.toFixed(1)}) scale(${state.pan.scale.toFixed(3)})`
    const svgParts = [
      `<svg viewBox="0 0 ${width} ${height}" class="obs-graph-svg" style="cursor:grab;display:block;width:100%;height:420px;">`,
      `<g class="obs-graph-viewport" transform="${tf}">`,
    ]
    for (const edge of edges) {
      const a = pos.get(edge.source)
      const b = pos.get(edge.target)
      if (!a || !b) continue
      const hi = (state.hoveredSlug && neighbors.has(edge.source) && neighbors.has(edge.target))
        || (state.highlightSlugs.size > 0 && state.highlightSlugs.has(edge.source) && state.highlightSlugs.has(edge.target))
      const dim = (state.hoveredSlug || state.highlightSlugs.size > 0) && !hi
      const w = Number(edge.weight || 1)
      const stroke = hi ? '#4f46e5' : w >= 5 ? '#10b981' : '#94a3b8'
      const strokeWidth = hi ? 2.5 : Math.min(2.6, 0.9 + w * 0.22)
      svgParts.push(`<line x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="${stroke}" stroke-width="${strokeWidth.toFixed(2)}" opacity="${dim ? 0.14 : 0.72}" />`)
    }
    for (const node of nodes) {
      const p = pos.get(node.slug)
      if (!p) continue
      const r = Math.min(18, 7 + Math.sqrt(node.degree || 0) * 3.5)
      const typeIdx = Math.max(0, PAGE_TYPE_GROUPS.findIndex(g => g.key === normalizePageType(node)))
      const color = state.colorBy === 'community'
        ? PALETTE[(node.community ?? 0) % PALETTE.length]
        : state.colorBy === 'type'
          ? PALETTE[typeIdx % PALETTE.length]
          : (kbColor.get(node.kbId) || '#6366f1')
      const isSelected = state.selectedSlug === node.slug || state.highlightSlugs.has(node.slug)
      const dim = (state.hoveredSlug && !neighbors.has(node.slug))
        || (state.highlightSlugs.size > 0 && !state.highlightSlugs.has(node.slug))
      const shortTitle = (node.title || node.slug).slice(0, 14)
      svgParts.push(
        `<g class="obs-graph-node" data-slug="${esc(node.slug)}" opacity="${dim ? 0.2 : 1}" style="cursor:pointer">`
        + `<title>${esc(node.title)} (${esc(node.pageType || 'concept')}, 社区 #${node.community ?? 0})\n${esc(node.summary || '')}</title>`
        + `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${r.toFixed(1)}" fill="${color}" stroke="${isSelected ? '#0f172a' : '#ffffff'}" stroke-width="${isSelected ? 2.8 : 1.5}" />`
        + `<text x="${p.x.toFixed(1)}" y="${(p.y + r + 13).toFixed(1)}" text-anchor="middle" font-size="11" fill="currentColor">${esc(shortTitle)}</text>`
        + '</g>',
      )
    }
    svgParts.push('</g></svg>')
    svgHolder.innerHTML = svgParts.join('')

    const svgEl = svgHolder.querySelector('svg')
    const vpEl = svgHolder.querySelector('.obs-graph-viewport')
    svgHolder.querySelectorAll('.obs-graph-node').forEach(el => {
      const slug = el.getAttribute('data-slug')
      el.addEventListener('click', () => { void openPage(slug) })
      el.addEventListener('mouseenter', () => { state.hoveredSlug = slug; render() })
      el.addEventListener('mouseleave', () => { state.hoveredSlug = null; render() })
    })
    if (svgEl) {
      svgEl.addEventListener('wheel', (e) => {
        e.preventDefault()
        state.pan.scale = Math.max(0.45, Math.min(2.6, state.pan.scale * (e.deltaY < 0 ? 1.12 : 0.89)))
        if (vpEl) vpEl.setAttribute('transform', `translate(${state.pan.x.toFixed(1)} ${state.pan.y.toFixed(1)}) scale(${state.pan.scale.toFixed(3)})`)
      }, { passive: false })
      let dragging = false
      let sx = 0
      let sy = 0
      svgEl.addEventListener('mousedown', (e) => {
        if (e.target.closest('.obs-graph-node')) return
        dragging = true
        sx = e.clientX - state.pan.x
        sy = e.clientY - state.pan.y
        svgEl.style.cursor = 'grabbing'
      })
      const onMove = (e) => {
        if (!dragging) return
        state.pan.x = e.clientX - sx
        state.pan.y = e.clientY - sy
        if (vpEl) vpEl.setAttribute('transform', `translate(${state.pan.x.toFixed(1)} ${state.pan.y.toFixed(1)}) scale(${state.pan.scale.toFixed(3)})`)
      }
      const onUp = () => {
        if (!dragging) return
        dragging = false
        svgEl.style.cursor = 'grab'
      }
      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', onUp)
    }
    wrap.appendChild(svgHolder)

    // Louvain 社区与洞察面板（惊喜连接 + 知识缺口）
    const communities = state.graph.communities || []
    const surprises = state.graph.surprisingConnections || []
    const gaps = state.graph.knowledgeGaps || []
    if (communities.length > 0 || surprises.length > 0 || gaps.length > 0) {
      const insightsBox = element('div', { class: 'obs-graph-insights', style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px;margin-top:12px;' })
      if (communities.length > 0) {
        insightsBox.appendChild(element('div', { class: 'obs-insight-card', style: 'padding:10px;border:1px solid var(--border,#e2e8f0);border-radius:8px;' },
          element('strong', {}, `Louvain 社区（${communities.length}）`),
          ...communities.slice(0, 6).map(c => element('div', {
            style: 'font-size:12px;margin-top:5px;cursor:pointer;line-height:1.45;',
            onClick: () => { state.highlightSlugs = new Set(c.nodeIds || []); render() },
          }, `● #${c.id}（${c.nodeCount} 页 · 内聚 ${Number(c.cohesion || 0).toFixed(2)}）：${(c.topNodes || []).join('、')}`)),
        ))
      }
      if (surprises.length > 0) {
        insightsBox.appendChild(element('div', { class: 'obs-insight-card', style: 'padding:10px;border:1px solid var(--border,#e2e8f0);border-radius:8px;' },
          element('strong', {}, `惊喜连接（${surprises.length}）`),
          ...surprises.slice(0, 5).map(s => element('div', {
            style: 'font-size:12px;margin-top:5px;cursor:pointer;line-height:1.45;',
            onClick: () => { state.highlightSlugs = new Set([s.source?.slug, s.target?.slug].filter(Boolean)); render() },
          }, `${s.source?.label || s.source?.slug} ↔ ${s.target?.label || s.target?.slug}（${(s.reasons || []).join('、')}）`)),
        ))
      }
      if (gaps.length > 0) {
        insightsBox.appendChild(element('div', { class: 'obs-insight-card', style: 'padding:10px;border:1px solid var(--border,#e2e8f0);border-radius:8px;' },
          element('strong', {}, `知识缺口（${gaps.length}）`),
          ...gaps.slice(0, 5).map(g => element('div', {
            style: 'font-size:12px;margin-top:5px;cursor:pointer;line-height:1.45;',
            onClick: () => { state.highlightSlugs = new Set(g.nodeIds || []); render() },
          }, `[${g.type}] ${g.title} — ${g.suggestion}`)),
        ))
      }
      wrap.appendChild(insightsBox)
    }
    return wrap
  }

  function renderLintView() {
    const report = state.lintReport
    if (!report) {
      return element('div', { class: 'obs-empty' }, '点击顶部「健康检查 Lint」扫描孤立页、死链、缺失引用与疑似矛盾。')
    }
    const findings = report.findings || []
    return element('div', { style: 'max-width:860px;margin:0 auto;display:flex;flex-direction:column;gap:10px;' },
      element('div', { style: 'padding:12px 14px;border:1px solid var(--border,#e2e8f0);border-radius:10px;display:flex;justify-content:space-between;align-items:center;' },
        element('div', {},
          element('strong', {}, report.summary || '健康检查结果'),
          element('div', { style: 'font-size:12px;opacity:0.7;margin-top:2px;' }, `共检查 ${report.totalPages ?? 0} 页 · 时间 ${String(report.generatedAt || '').slice(0, 19).replace('T', ' ')}`),
        ),
        actionButton('重新扫描', () => { void runLint() }, 'primary small'),
      ),
      findings.length === 0
        ? element('div', { class: 'obs-empty' }, '🎉 全部 Wiki 页面健康，未发现断链、孤立页或缺失引用。')
        : element('div', { style: 'display:flex;flex-direction:column;gap:8px;' }, findings.map(f => element('div', {
            style: 'padding:10px 12px;border:1px solid var(--border,#e2e8f0);border-radius:8px;display:flex;align-items:center;gap:10px;cursor:pointer;',
            onClick: () => { void openPage(f.slug) },
          },
            element('span', { class: 'obs-prop', style: 'font-weight:600;' }, f.kind),
            element('strong', { style: 'font-size:12.5px;' }, f.slug),
            element('span', { style: 'font-size:12px;opacity:0.8;flex:1;' }, f.detail),
            actionButton('打开页面', () => { void openPage(f.slug) }, 'ghost small'),
          ))),
    )
  }

  function renderSystemView() {
    const ov = state.ovHealth || { ok: false, status: 'disabled' }
    const features = state.modelsOverview?.features || []
    return element('div', { style: 'max-width:920px;margin:0 auto;display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:12px;' },
      element('div', { style: 'padding:14px;border:1px solid var(--border,#e2e8f0);border-radius:10px;' },
        element('h3', { style: 'margin:0 0 8px;font-size:14px;' }, 'OpenViking Sidecar 状态'),
        element('p', { style: 'font-size:12.5px;margin:4px 0;' }, `连接状态：${ov.ok ? '🟢 已连接 (connected)' : `⚪ ${ov.status || '未启用（本地 FTS5 正常兜底）'}`}`),
        element('p', { style: 'font-size:12px;opacity:0.75;margin:6px 0 0;' }, '配置环境变量 OPENVIKING_URL 后自动启用三路融合检索、L0/L1 语义摘要与 Session Commit 长期记忆沉淀。'),
      ),
      element('div', { style: 'padding:14px;border:1px solid var(--border,#e2e8f0);border-radius:10px;' },
        element('h3', { style: 'margin:0 0 8px;font-size:14px;' }, `任务模型路由（${features.length}）`),
        ...features.map(f => element('div', { style: 'font-size:12px;padding:4px 0;border-bottom:1px dashed var(--border,#e2e8f0);' },
          `${f.feature}：${f.provider && f.model ? `${f.provider}/${f.model}` : `未配置（${f.reason || f.source}）`}`,
        )),
      ),
    )
  }

  function renderQueueDock() {
    const stats = state.queue?.stats || { pending: 0, running: 0, done: 0, failed: 0, cancelled: 0, paused: false }
    const items = state.queue?.items || []
    const badgeText = `${stats.running} 运行 · ${stats.pending} 排队${stats.failed ? ` · ${stats.failed} 失败` : ''}`
    return element('div', {
      class: 'obs-queue-dock',
      style: 'border-top:1px solid var(--border,#e2e8f0);padding:8px 10px;background:var(--surface-2,transparent);display:flex;flex-direction:column;gap:6px;',
    },
      element('div', {
        style: 'display:flex;align-items:center;justify-content:space-between;cursor:pointer;font-size:12px;',
        onClick: () => { state.queueCollapsed = !state.queueCollapsed; render() },
      },
        element('strong', {}, `${state.queueCollapsed ? '▸' : '▾'} Wiki 编译队列`),
        element('span', { style: 'font-size:11px;opacity:0.78;' }, badgeText),
      ),
      state.queueCollapsed ? null : (
        items.length === 0
          ? element('div', { style: 'font-size:11.5px;opacity:0.65;' }, '暂无队列任务（批量编译自动持久化入队）')
          : element('div', { style: 'display:flex;flex-direction:column;gap:5px;max-height:150px;overflow-y:auto;' },
              items.slice(0, 10).map(item => element('div', {
                style: 'padding:5px 7px;border:1px solid var(--border,#e2e8f0);border-radius:6px;font-size:11.5px;display:flex;align-items:center;gap:6px;',
              },
                element('span', { style: 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', title: item.error || item.title }, `[${item.status}] ${item.title}`),
                item.status === 'failed' || item.status === 'cancelled'
                  ? actionButton('重试', () => { void queueAction(item.id, 'retry') }, 'ghost small')
                  : (item.status === 'pending' || item.status === 'running')
                    ? actionButton('取消', () => { void queueAction(item.id, 'cancel') }, 'ghost small')
                    : null,
              )),
            )
      ),
    )
  }

  function render() {
    root.innerHTML = ''
    const nodeMap = new Map(state.graph.nodes.map(n => [n.slug, n]))
    const currentNode = state.selectedSlug ? nodeMap.get(state.selectedSlug) : null

    // 顶部工具栏
    const toolbar = element('header', { class: 'obs-toolbar' },
      element('div', { class: 'obs-toolbar-left' },
        element('strong', { class: 'obs-brand' }, 'DSH Knowledge · Wiki'),
        element('span', { class: 'obs-stats' }, `${state.graph.nodes.length} 页 · ${state.graph.edges.length} 关系 · ${(state.graph.communities || []).length} 社区 · ${state.graph.orphans.length} 孤立`),
      ),
      element('div', { class: 'obs-toolbar-right' },
        state.message ? element('span', { class: 'obs-message' }, state.message) : null,
        actionButton('文档', () => { state.mode = 'doc'; render() }, state.mode === 'doc' ? 'primary small' : 'ghost small'),
        actionButton('关系图谱', () => { state.mode = 'graph'; render() }, state.mode === 'graph' ? 'primary small' : 'ghost small'),
        actionButton('健康检查 Lint', () => { void runLint() }, state.mode === 'lint' ? 'primary small' : 'ghost small'),
        actionButton('模型 & OV', () => { state.mode = 'system'; void loadSystemStatus().then(() => render()) }, state.mode === 'system' ? 'primary small' : 'ghost small'),
        onBuildWiki ? actionButton('编译 Wiki', () => { void onBuildWiki().then(() => loadGraph()) }, 'primary small') : null,
        actionButton('刷新', () => { void loadGraph() }, 'ghost small'),
      ),
    )

    // 左栏：类型层级树 / 知识库分组 + 搜索 + 底部编译队列
    const q = state.search.trim().toLowerCase()
    const matchesSearch = (n) => {
      if (!q) return true
      return (n.title || '').toLowerCase().includes(q)
        || (n.slug || '').toLowerCase().includes(q)
        || (n.tags || []).some(t => t.toLowerCase().includes(q))
    }

    const searchInput = element('input', {
      type: 'search',
      class: 'obs-search-input',
      placeholder: '过滤页面标题 / #标签…',
      value: state.search,
      onInput: (e) => { state.search = e.target.value; render() },
    })

    const groupToggle = element('div', { style: 'display:flex;gap:4px;margin-bottom:6px;' },
      actionButton('按知识层级', () => { state.groupBy = 'type'; render() }, state.groupBy === 'type' ? 'primary small' : 'ghost small'),
      actionButton('按知识库', () => { state.groupBy = 'folder'; render() }, state.groupBy === 'folder' ? 'primary small' : 'ghost small'),
    )

    let groupEls = []
    if (state.groupBy === 'type') {
      groupEls = PAGE_TYPE_GROUPS.map(g => {
        const list = state.graph.nodes.filter(n => normalizePageType(n) === g.key && matchesSearch(n))
        if (list.length === 0) return null
        const collapsed = state.collapsedGroups.has(g.key) && !q
        return element('div', { class: 'obs-folder' },
          element('button', {
            type: 'button',
            class: 'obs-folder-head',
            onClick: () => {
              if (collapsed) state.collapsedGroups.delete(g.key)
              else state.collapsedGroups.add(g.key)
              render()
            },
          }, `${collapsed ? '▸' : '▾'} ${g.icon} ${g.label} (${list.length})`),
          collapsed ? null : element('div', { class: 'obs-folder-files' }, list.map(n => {
            const dotColor = n.status === 'done' ? '#10b981' : n.status === 'partial' ? '#f59e0b' : '#ef4444'
            return element('button', {
              type: 'button',
              class: 'obs-file-item' + (state.selectedSlug === n.slug ? ' is-active' : ''),
              onClick: () => { void openPage(n.slug) },
            },
              element('span', { style: `display:inline-block;width:6px;height:6px;border-radius:50%;background:${dotColor};margin-right:6px;flex-shrink:0;`, title: `状态: ${n.status}` }),
              element('span', { class: 'obs-file-title' }, n.title || n.slug),
              n.orphan ? element('span', { class: 'obs-orphan-dot', title: '孤立页（暂无双链）' }, '孤立') : null,
            )
          })),
        )
      }).filter(Boolean)
    } else {
      groupEls = state.graph.folders.map(folder => {
        const slugs = folder.slugs.filter(slug => {
          const n = nodeMap.get(slug)
          return n && matchesSearch(n)
        })
        if (slugs.length === 0 && q) return null
        const collapsed = state.collapsedGroups.has(folder.kbId) && !q
        return element('div', { class: 'obs-folder' },
          element('button', {
            type: 'button',
            class: 'obs-folder-head',
            onClick: () => {
              if (collapsed) state.collapsedGroups.delete(folder.kbId)
              else state.collapsedGroups.add(folder.kbId)
              render()
            },
          }, `${collapsed ? '▸' : '▾'} ${folder.kbName} (${slugs.length})`),
          collapsed ? null : element('div', { class: 'obs-folder-files' }, slugs.map(slug => {
            const n = nodeMap.get(slug)
            if (!n) return null
            return element('button', {
              type: 'button',
              class: 'obs-file-item' + (state.selectedSlug === slug ? ' is-active' : ''),
              onClick: () => { void openPage(slug) },
            },
              element('span', { class: 'obs-file-title' }, n.title || n.slug),
              n.orphan ? element('span', { class: 'obs-orphan-dot', title: '孤立页（暂无双链）' }, '孤立') : null,
            )
          })),
        )
      }).filter(Boolean)
    }

    const leftPane = element('aside', { class: 'obs-left-pane', style: 'display:flex;flex-direction:column;' },
      groupToggle,
      searchInput,
      element('div', { class: 'obs-vault-tree', style: 'flex:1;overflow-y:auto;' },
        state.loading && state.graph.nodes.length === 0
          ? element('p', { class: 'obs-empty' }, '正在加载 Vault…')
          : groupEls.length === 0
            ? element('p', { class: 'obs-empty' }, '暂无匹配的 Wiki 页面。')
            : groupEls,
      ),
      renderQueueDock(),
    )

    // 中栏：文档（阅读/分屏/源码）| 关系图谱 | Lint | 模型与 OV
    let centerPane
    if (state.error) {
      centerPane = element('main', { class: 'obs-center-pane' }, element('p', { class: 'obs-empty' }, `加载失败：${state.error}`))
    } else if (state.mode === 'graph') {
      centerPane = element('main', { class: 'obs-center-pane' }, renderGraphCanvas(nodeMap))
    } else if (state.mode === 'lint') {
      centerPane = element('main', { class: 'obs-center-pane' }, renderLintView())
    } else if (state.mode === 'system') {
      centerPane = element('main', { class: 'obs-center-pane' }, renderSystemView())
    } else if (!currentNode || !state.currentPage) {
      centerPane = element('main', { class: 'obs-center-pane' }, element('p', { class: 'obs-empty' }, '从左侧知识层级树选择一篇 Wiki，或点击顶部「关系图谱」俯瞰全局知识网络。'))
    } else {
      const mdContainer = element('article', { class: 'obs-markdown-body' })
      mdContainer.innerHTML = renderObsidianMarkdown(state.draftMd || state.currentPage.contentMd || '', nodeMap)
      mdContainer.querySelectorAll('.obs-wikilink[data-slug]').forEach(btn => {
        btn.addEventListener('click', () => { void openPage(btn.getAttribute('data-slug')) })
      })

      const docHeader = element('div', { class: 'obs-doc-nav', style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;' },
        state.history.length > 0
          ? actionButton('← 返回', () => {
              const prev = state.history.pop()
              if (prev) void openPage(prev, false)
            }, 'ghost small')
          : null,
        element('span', { class: 'obs-breadcrumb' }, `${currentNode.kbName} / ${currentNode.pageType || 'concept'} / ${currentNode.slug}`),
        element('div', { style: 'margin-left:auto;display:flex;gap:4px;' },
          actionButton('阅读预览', () => { state.docViewMode = 'preview'; render() }, state.docViewMode === 'preview' ? 'primary small' : 'ghost small'),
          actionButton('分屏编辑', () => { state.docViewMode = 'split'; render() }, state.docViewMode === 'split' ? 'primary small' : 'ghost small'),
          actionButton('源码', () => { state.docViewMode = 'edit'; render() }, state.docViewMode === 'edit' ? 'primary small' : 'ghost small'),
        ),
      )

      let bodyContent
      if (state.docViewMode === 'preview') {
        bodyContent = element('div', {},
          element('h1', { class: 'obs-doc-title' }, currentNode.title || currentNode.slug),
          element('div', { class: 'obs-frontmatter' },
            element('span', { class: 'obs-prop' }, `类型: ${currentNode.pageType || 'concept'}`),
            element('span', { class: 'obs-prop' }, `社区: #${currentNode.community ?? 0}`),
            element('span', { class: 'obs-prop' }, `状态: ${currentNode.status}`),
            ...(currentNode.tags || []).map(tag => element('span', { class: 'obs-tag-pill' }, `#${tag}`)),
          ),
          currentNode.summary ? element('blockquote', { class: 'obs-summary-quote' }, currentNode.summary) : null,
          mdContainer,
        )
      } else {
        const previewPane = element('div', { class: 'obs-markdown-body', style: 'padding:12px 16px;border:1px solid var(--border,#e2e8f0);border-radius:8px;overflow-y:auto;max-height:68vh;' })
        previewPane.innerHTML = renderObsidianMarkdown(state.draftMd, nodeMap)
        const textarea = element('textarea', {
          style: 'width:100%;min-height:64vh;padding:12px 14px;border:1px solid var(--border,#e2e8f0);border-radius:8px;font-family:monospace;font-size:12.5px;line-height:1.65;resize:vertical;',
          value: state.draftMd,
          onInput: (e) => {
            state.draftMd = e.target.value
            if (state.docViewMode === 'split') {
              previewPane.innerHTML = renderObsidianMarkdown(state.draftMd, nodeMap)
            }
          },
        })
        textarea.value = state.draftMd
        bodyContent = element('div', {
          style: state.docViewMode === 'split'
            ? 'display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:8px;'
            : 'margin-top:8px;',
        }, textarea, state.docViewMode === 'split' ? previewPane : null)
      }

      centerPane = element('main', { class: 'obs-center-pane' }, docHeader, bodyContent)
    }

    // 右栏：L0 摘要 + 4-信号关联邻居 + 反向链接 + 出链
    const weightedNeighbors = currentNode
      ? state.graph.edges
          .filter(e => e.source === currentNode.slug || e.target === currentNode.slug)
          .map(e => ({ slug: e.source === currentNode.slug ? e.target : e.source, weight: Number(e.weight || 1) }))
          .sort((a, b) => b.weight - a.weight)
          .slice(0, 8)
      : []

    const rightPane = element('aside', { class: 'obs-right-pane' },
      currentNode?.summary
        ? element('section', { class: 'obs-inspector-sec' },
            element('h3', {}, 'L0 摘要'),
            element('p', { class: 'obs-muted', style: 'line-height:1.55;' }, currentNode.summary),
          )
        : null,
      element('section', { class: 'obs-inspector-sec' },
        element('h3', {}, `4-信号关联邻居 (${weightedNeighbors.length})`),
        weightedNeighbors.length > 0
          ? element('div', { class: 'obs-link-list' }, weightedNeighbors.map(item => {
              const target = nodeMap.get(item.slug)
              return element('button', {
                type: 'button',
                class: 'obs-link-btn',
                onClick: () => { void openPage(item.slug) },
              }, `${target?.title || item.slug} · ${item.weight.toFixed(1)}`)
            }))
          : element('p', { class: 'obs-muted' }, '暂无关联邻居'),
      ),
      element('section', { class: 'obs-inspector-sec' },
        element('h3', {}, `反向链接 Backlinks (${currentNode?.inLinks.length ?? 0})`),
        currentNode && currentNode.inLinks.length > 0
          ? element('div', { class: 'obs-link-list' }, currentNode.inLinks.map(slug => {
              const target = nodeMap.get(slug)
              return element('button', {
                type: 'button',
                class: 'obs-link-btn',
                onClick: () => { void openPage(slug) },
              }, `← ${target?.title || slug}`)
            }))
          : element('p', { class: 'obs-muted' }, '暂无其他页面指向此页'),
      ),
      element('section', { class: 'obs-inspector-sec' },
        element('h3', {}, `出链 Outgoing Links (${currentNode?.outLinks.length ?? 0})`),
        currentNode && currentNode.outLinks.length > 0
          ? element('div', { class: 'obs-link-list' }, currentNode.outLinks.map(slug => {
              const target = nodeMap.get(slug)
              return element('button', {
                type: 'button',
                class: 'obs-link-btn',
                onClick: () => { void openPage(slug) },
              }, `→ ${target?.title || slug}`)
            }))
          : element('p', { class: 'obs-muted' }, '当前页面暂无外链'),
      ),
    )

    root.append(toolbar, element('div', { class: 'obs-three-pane' }, leftPane, centerPane, rightPane))
  }

  void loadGraph()
  return { root, reload: loadGraph }
}
