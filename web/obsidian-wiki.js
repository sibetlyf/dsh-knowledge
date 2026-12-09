/**
 * Obsidian 风格 Wiki 工作区（三栏阅读 + [[wikilink]] 双链跳转 + 反向链接 + 交互式 Graph View）。
 * 零外部依赖，100% 遵循 DSH 控制台 CSP 策略与主题变量。
 */

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 轻量 Obsidian Markdown 渲染：支持标题、列表、代码块、行内代码、粗体与 [[wikilink]] 双链。 */
function renderObsidianMarkdown(md, nodeMap) {
  const lines = String(md ?? '').replace(/\r\n/g, '\n').split('\n')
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

/** 轻量确定性力导向布局，用于 Obsidian Graph View。 */
function computeGraphLayout(nodes, edges, width, height) {
  const n = nodes.length
  if (n === 0) return new Map()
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
      const force = (dist - 120) * 0.035
      const fx = (dx / dist) * force
      const fy = (dy / dist) * force
      a.vx += fx; a.vy += fy
      b.vx -= fx; b.vy -= fy
    }
    for (const node of nodes) {
      const p = pos.get(node.slug)
      p.vx += (cx - p.x) * 0.012
      p.vy += (cy - p.y) * 0.012
      p.vx *= 0.82
      p.vy *= 0.82
      p.x = Math.max(44, Math.min(width - 44, p.x + p.vx))
      p.y = Math.max(36, Math.min(height - 36, p.y + p.vy))
    }
  }
  return pos
}

const FOLDER_PALETTE = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6']

export function createObsidianWikiWorkspace({ api, element, actionButton, onBuildWiki }) {
  const root = element('div', { class: 'obs-wiki-workspace' })
  const state = {
    loading: true,
    error: '',
    message: '',
    mode: 'doc', // 'doc' | 'graph'
    search: '',
    graph: { nodes: [], edges: [], orphans: [], unresolved: [], folders: [] },
    selectedSlug: null,
    currentPage: null,
    history: [],
    hoveredSlug: null,
    collapsedFolders: new Set(),
  }

  async function loadGraph() {
    state.loading = true
    state.error = ''
    render()
    try {
      const data = await api('/trinity/obsidian-wiki')
      state.graph = data || { nodes: [], edges: [], orphans: [], unresolved: [], folders: [] }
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
    } catch (error) {
      state.message = `无法加载页面 ${slug}：${error?.message || String(error)}`
    }
    render()
  }

  async function runLint() {
    state.message = '正在执行 Wiki 健康检查…'
    render()
    try {
      const report = await api('/wiki/lint', { method: 'POST', body: JSON.stringify({}) })
      state.message = report?.summary || '健康检查完成'
    } catch (error) {
      state.message = `健康检查失败：${error?.message || String(error)}`
    }
    render()
  }

  function renderGraphCanvas(nodeMap) {
    const width = 760
    const height = 480
    const nodes = state.graph.nodes
    const edges = state.graph.edges
    if (nodes.length === 0) {
      return element('div', { class: 'obs-empty' }, '暂无 Wiki 页面，请先点击右上角「编译 Wiki」生成。')
    }
    const pos = computeGraphLayout(nodes, edges, width, height)
    const kbColor = new Map()
    state.graph.folders.forEach((f, idx) => kbColor.set(f.kbId, FOLDER_PALETTE[idx % FOLDER_PALETTE.length]))

    const neighbors = new Set()
    if (state.hoveredSlug) {
      neighbors.add(state.hoveredSlug)
      for (const e of edges) {
        if (e.source === state.hoveredSlug) neighbors.add(e.target)
        if (e.target === state.hoveredSlug) neighbors.add(e.source)
      }
    }

    const wrap = element('div', { class: 'obs-graph-wrap' })
    const svgParts = [
      `<svg viewBox="0 0 ${width} ${height}" class="obs-graph-svg">`,
    ]
    for (const edge of edges) {
      const a = pos.get(edge.source)
      const b = pos.get(edge.target)
      if (!a || !b) continue
      const hi = state.hoveredSlug && neighbors.has(edge.source) && neighbors.has(edge.target)
      const dim = state.hoveredSlug && !hi
      svgParts.push(`<line x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="${hi ? '#6366f1' : '#94a3b8'}" stroke-width="${hi ? 2 : 1.1}" opacity="${dim ? 0.16 : 0.65}" />`)
    }
    for (const node of nodes) {
      const p = pos.get(node.slug)
      if (!p) continue
      const r = Math.min(18, 7 + Math.sqrt(node.degree || 0) * 3.5)
      const color = kbColor.get(node.kbId) || '#6366f1'
      const isSelected = state.selectedSlug === node.slug
      const dim = state.hoveredSlug && !neighbors.has(node.slug)
      const shortTitle = (node.title || node.slug).slice(0, 14)
      svgParts.push(
        `<g class="obs-graph-node" data-slug="${esc(node.slug)}" opacity="${dim ? 0.25 : 1}" style="cursor:pointer">`
        + `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${r.toFixed(1)}" fill="${color}" stroke="${isSelected ? '#0f172a' : '#ffffff'}" stroke-width="${isSelected ? 2.5 : 1.5}" />`
        + `<text x="${p.x.toFixed(1)}" y="${(p.y + r + 13).toFixed(1)}" text-anchor="middle" font-size="11" fill="currentColor">${esc(shortTitle)}</text>`
        + '</g>',
      )
    }
    svgParts.push('</svg>')
    wrap.innerHTML = svgParts.join('')
    wrap.querySelectorAll('.obs-graph-node').forEach(el => {
      const slug = el.getAttribute('data-slug')
      el.addEventListener('click', () => { void openPage(slug) })
      el.addEventListener('mouseenter', () => { state.hoveredSlug = slug; render() })
      el.addEventListener('mouseleave', () => { state.hoveredSlug = null; render() })
    })
    return wrap
  }

  function render() {
    root.innerHTML = ''
    const nodeMap = new Map(state.graph.nodes.map(n => [n.slug, n]))
    const currentNode = state.selectedSlug ? nodeMap.get(state.selectedSlug) : null

    // 顶部工具栏
    const toolbar = element('header', { class: 'obs-toolbar' },
      element('div', { class: 'obs-toolbar-left' },
        element('strong', { class: 'obs-brand' }, 'Obsidian Wiki Vault'),
        element('span', { class: 'obs-stats' }, `${state.graph.nodes.length} 页 · ${state.graph.edges.length} 双链 · ${state.graph.orphans.length} 孤立页`),
      ),
      element('div', { class: 'obs-toolbar-right' },
        state.message ? element('span', { class: 'obs-message' }, state.message) : null,
        actionButton(state.mode === 'graph' ? '返回文档视图' : '关系图谱 Graph View', () => {
          state.mode = state.mode === 'graph' ? 'doc' : 'graph'
          render()
        }, state.mode === 'graph' ? 'primary small' : 'ghost small'),
        actionButton('健康检查 Lint', () => { void runLint() }, 'ghost small'),
        onBuildWiki ? actionButton('编译 Wiki', () => { void onBuildWiki().then(() => loadGraph()) }, 'primary small') : null,
        actionButton('刷新', () => { void loadGraph() }, 'ghost small'),
      ),
    )

    // 左栏：Vault 文件夹树 + 搜索
    const q = state.search.trim().toLowerCase()
    const searchInput = element('input', {
      type: 'search',
      class: 'obs-search-input',
      placeholder: '过滤页面标题 / #标签…',
      value: state.search,
      onInput: (e) => { state.search = e.target.value; render() },
    })
    const folderEls = state.graph.folders.map(folder => {
      const slugs = folder.slugs.filter(slug => {
        if (!q) return true
        const n = nodeMap.get(slug)
        return n && (
          n.title.toLowerCase().includes(q)
          || n.slug.toLowerCase().includes(q)
          || (n.tags || []).some(t => t.toLowerCase().includes(q))
        )
      })
      if (slugs.length === 0 && q) return null
      const collapsed = state.collapsedFolders.has(folder.kbId) && !q
      return element('div', { class: 'obs-folder' },
        element('button', {
          type: 'button',
          class: 'obs-folder-head',
          onClick: () => {
            if (collapsed) state.collapsedFolders.delete(folder.kbId)
            else state.collapsedFolders.add(folder.kbId)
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

    const leftPane = element('aside', { class: 'obs-left-pane' },
      searchInput,
      element('div', { class: 'obs-vault-tree' },
        state.loading && state.graph.nodes.length === 0
          ? element('p', { class: 'obs-empty' }, '正在加载 Vault…')
          : folderEls.length === 0
            ? element('p', { class: 'obs-empty' }, '暂无匹配的 Wiki 页面。')
            : folderEls,
      ),
    )

    // 中栏：Obsidian 阅读器或 Graph View
    let centerPane
    if (state.error) {
      centerPane = element('main', { class: 'obs-center-pane' }, element('p', { class: 'obs-empty' }, `加载失败：${state.error}`))
    } else if (state.mode === 'graph') {
      centerPane = element('main', { class: 'obs-center-pane' }, renderGraphCanvas(nodeMap))
    } else if (!currentNode || !state.currentPage) {
      centerPane = element('main', { class: 'obs-center-pane' }, element('p', { class: 'obs-empty' }, '从左侧 Vault 目录选择一篇 Wiki，或点击「关系图谱 Graph View」俯瞰全局知识网络。'))
    } else {
      const mdContainer = element('article', { class: 'obs-markdown-body' })
      mdContainer.innerHTML = renderObsidianMarkdown(state.currentPage.contentMd || '', nodeMap)
      mdContainer.querySelectorAll('.obs-wikilink[data-slug]').forEach(btn => {
        btn.addEventListener('click', () => { void openPage(btn.getAttribute('data-slug')) })
      })

      centerPane = element('main', { class: 'obs-center-pane' },
        element('div', { class: 'obs-doc-nav' },
          state.history.length > 0
            ? actionButton('← 返回上一页', () => {
                const prev = state.history.pop()
                if (prev) void openPage(prev, false)
              }, 'ghost small')
            : null,
          element('span', { class: 'obs-breadcrumb' }, `${currentNode.kbName} / ${currentNode.slug}`),
        ),
        element('h1', { class: 'obs-doc-title' }, currentNode.title || currentNode.slug),
        element('div', { class: 'obs-frontmatter' },
          element('span', { class: 'obs-prop' }, `状态: ${currentNode.status}`),
          element('span', { class: 'obs-prop' }, `出链: ${currentNode.outLinks.length}`),
          element('span', { class: 'obs-prop' }, `反链: ${currentNode.inLinks.length}`),
          ...(currentNode.tags || []).map(tag => element('span', { class: 'obs-tag-pill' }, `#${tag}`)),
        ),
        currentNode.summary ? element('blockquote', { class: 'obs-summary-quote' }, currentNode.summary) : null,
        mdContainer,
      )
    }

    // 右栏：Outgoing Links + Backlinks
    const rightPane = element('aside', { class: 'obs-right-pane' },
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
