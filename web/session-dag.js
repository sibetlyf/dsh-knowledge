/**
 * 会话知识调用链 DAG 与场景/记忆治理工作区。
 * - 左栏：最近会话调用链列表 + 切换「场景与记忆治理」视图
 * - 右栏：交互式分层有向无环图（SVG DAG）+ 节点上下游链路高亮 + Sleep-Dream 一键沉淀
 */

const LAYER_ORDER = {
  session: 0,
  turn: 1,
  scene: 2,
  expert: 3,
  tool: 3,
  memory: 4,
  wiki: 4,
  document: 4,
  skill: 4,
  writeback: 5,
}

const KIND_META = {
  session: { label: '会话', bg: '#eef2ff', border: '#6366f1', fg: '#312e81' },
  turn: { label: '轮次', bg: '#f1f5f9', border: '#64748b', fg: '#1e293b' },
  scene: { label: '场景', bg: '#dbeafe', border: '#2563eb', fg: '#1e3a8a' },
  expert: { label: '专家', bg: '#f3e8ff', border: '#9333ea', fg: '#581c87' },
  tool: { label: '工具', bg: '#f3f4f6', border: '#4b5563', fg: '#111827' },
  memory: { label: '记忆', bg: '#fef3c7', border: '#d97706', fg: '#78350f' },
  wiki: { label: 'Wiki', bg: '#d1fae5', border: '#059669', fg: '#064e3b' },
  document: { label: '文档', bg: '#cffafe', border: '#0891b2', fg: '#164e63' },
  skill: { label: 'Skill', bg: '#ffe4e6', border: '#e11d48', fg: '#881337' },
  writeback: { label: '沉淀', bg: '#dcfce7', border: '#16a34a', fg: '#14532d' },
}

function esc(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

export function createSessionDagWorkspace({ api, element, actionButton }) {
  const root = element('div', { class: 'dag-workspace' })
  const state = {
    tab: 'dag', // 'dag' | 'scenes'
    loading: true,
    message: '',
    sessions: [],
    selectedSessionId: null,
    dag: null,
    selectedNodeId: null,
    scenes: [],
    memories: [],
  }

  async function loadAll() {
    state.loading = true
    render()
    try {
      const [sessRes, sceneRes, memRes] = await Promise.all([
        api('/trinity/dag?limit=40'),
        api('/trinity/scenes?includeDormant=true'),
        api('/trinity/memories?limit=60'),
      ])
      state.sessions = sessRes?.sessions || []
      state.scenes = sceneRes?.scenes || []
      state.memories = memRes?.memories || []
      if (!state.selectedSessionId && state.sessions.length > 0) {
        await selectSession(state.sessions[0].sessionId)
      } else if (state.selectedSessionId) {
        await selectSession(state.selectedSessionId)
      }
    } catch (error) {
      state.message = `读取失败：${error?.message || String(error)}`
    } finally {
      state.loading = false
      render()
    }
  }

  async function selectSession(sessionId) {
    state.selectedSessionId = sessionId
    state.selectedNodeId = null
    state.tab = 'dag'
    render()
    try {
      state.dag = await api(`/trinity/dag/${encodeURIComponent(sessionId)}`)
    } catch (error) {
      state.message = `加载 DAG 失败：${error?.message || String(error)}`
    }
    render()
  }

  async function triggerSleep() {
    state.message = '正在执行 Sleep-Dream 反熵整理…'
    render()
    try {
      const res = await api('/trinity/sleep', { method: 'POST', body: JSON.stringify({}) })
      const r = res?.report || {}
      state.message = `整理完成：归档记忆 ${r.archivedMemories ?? 0}，晋升场景 ${(r.promotedScenes || []).length}，合并场景 ${(r.mergedScenes || []).length}，休眠场景 ${(r.dormantScenes || []).length}`
      await loadAll()
    } catch (error) {
      state.message = `Sleep 整理失败：${error?.message || String(error)}`
      render()
    }
  }

  function renderDagSvg(dag) {
    const nodes = dag?.nodes || []
    const edges = dag?.edges || []
    if (nodes.length === 0) {
      return element('p', { class: 'obs-empty' }, '该会话暂无知识调用链节点。')
    }

    const layers = new Map()
    for (const node of nodes) {
      const l = LAYER_ORDER[node.nodeKind] ?? 4
      const arr = layers.get(l) || []
      arr.push(node)
      layers.set(l, arr)
    }
    const sortedLayers = [...layers.entries()].sort((a, b) => a[0] - b[0])
    const nodeW = 164
    const nodeH = 44
    const colGap = 205
    const rowGap = 62
    const padX = 24
    const padY = 24
    let maxRows = 1
    for (const [, arr] of sortedLayers) if (arr.length > maxRows) maxRows = arr.length
    const width = Math.max(680, padX * 2 + sortedLayers.length * colGap)
    const height = Math.max(300, padY * 2 + maxRows * rowGap)

    const pos = new Map()
    sortedLayers.forEach(([, arr], colIdx) => {
      const colH = arr.length * rowGap
      const startY = Math.max(padY, (height - colH) / 2)
      arr.forEach((node, rowIdx) => {
        pos.set(node.nodeId, { node, x: padX + colIdx * colGap, y: startY + rowIdx * rowGap, w: nodeW, h: nodeH })
      })
    })

    const highlighted = new Set()
    if (state.selectedNodeId) {
      highlighted.add(state.selectedNodeId)
      let changed = true
      while (changed) {
        changed = false
        for (const e of edges) {
          if (highlighted.has(e.fromNodeId) && !highlighted.has(e.toNodeId)) { highlighted.add(e.toNodeId); changed = true }
          if (highlighted.has(e.toNodeId) && !highlighted.has(e.fromNodeId)) { highlighted.add(e.fromNodeId); changed = true }
        }
      }
    }

    const wrap = element('div', { class: 'dag-canvas-wrap' })
    const parts = [
      `<svg width="${width}" height="${height}" class="dag-svg">`,
      '<defs>'
        + '<marker id="dag-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#94a3b8" /></marker>'
        + '<marker id="dag-arrow-hi" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#2563eb" /></marker>'
        + '</defs>',
    ]
    for (const edge of edges) {
      const a = pos.get(edge.fromNodeId)
      const b = pos.get(edge.toNodeId)
      if (!a || !b) continue
      const x1 = a.x + a.w
      const y1 = a.y + a.h / 2
      const x2 = b.x
      const y2 = b.y + b.h / 2
      const cx = (x1 + x2) / 2
      const hi = state.selectedNodeId && highlighted.has(edge.fromNodeId) && highlighted.has(edge.toNodeId)
      const dim = state.selectedNodeId && !hi
      parts.push(`<path d="M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}" fill="none" stroke="${hi ? '#2563eb' : '#94a3b8'}" stroke-width="${hi ? 2.2 : 1.4}" opacity="${dim ? 0.2 : 0.9}" marker-end="${hi ? 'url(#dag-arrow-hi)' : 'url(#dag-arrow)'}" />`)
    }
    for (const item of pos.values()) {
      const meta = KIND_META[item.node.nodeKind] || KIND_META.tool
      const isSel = state.selectedNodeId === item.node.nodeId
      const dim = state.selectedNodeId && !highlighted.has(item.node.nodeId)
      const label = (item.node.label || '').length > 16 ? item.node.label.slice(0, 15) + '…' : item.node.label
      parts.push(
        `<g class="dag-node" data-id="${esc(item.node.nodeId)}" transform="translate(${item.x}, ${item.y})" opacity="${dim ? 0.28 : 1}" style="cursor:pointer">`
        + `<rect width="${item.w}" height="${item.h}" rx="9" fill="${meta.bg}" stroke="${isSel ? '#1d4ed8' : meta.border}" stroke-width="${isSel ? 2.4 : 1.3}" />`
        + `<text x="10" y="15" font-size="10" font-weight="600" fill="${meta.border}">${esc(meta.label)}</text>`
        + `<text x="10" y="33" font-size="12" font-weight="500" fill="${meta.fg}">${esc(label)}</text>`
        + '</g>',
      )
    }
    parts.push('</svg>')
    wrap.innerHTML = parts.join('')
    wrap.querySelectorAll('.dag-node').forEach(el => {
      el.addEventListener('click', () => {
        const id = el.getAttribute('data-id')
        state.selectedNodeId = state.selectedNodeId === id ? null : id
        render()
      })
    })
    return wrap
  }

  function renderScenesGovernance() {
    const sceneCards = state.scenes.map(scene => element('div', { class: 'dag-gov-card' },
      element('div', { class: 'dag-gov-card-head' },
        element('strong', {}, `${scene.name} (${scene.id})`),
        element('span', { class: `wiki-status wiki-status-${scene.status === 'active' ? 'done' : 'partial'}` }, `${scene.status} · 活力 ${(scene.vitality ?? 0).toFixed(1)}`),
      ),
      element('p', { class: 'obs-muted' }, `专家：${scene.expertId} · 触发描述：${scene.triggerSummary}`),
      element('p', { class: 'obs-muted' }, `命中 ${scene.hitCount} 次${scene.aliases?.length ? ` · 别名：${scene.aliases.join(', ')}` : ''}`),
    ))
    const memRows = state.memories.map(m => element('div', { class: 'dag-gov-mem' },
      element('span', { class: 'obs-tag-pill' }, m.kind),
      element('span', { class: 'dag-gov-mem-text' }, m.summary),
      element('span', { class: 'obs-muted' }, m.sceneId),
    ))
    return element('div', { class: 'dag-gov-pane' },
      element('h3', {}, `场景与专家路由（共 ${state.scenes.length} 个，活跃上限 10）`),
      element('div', { class: 'dag-gov-grid' }, sceneCards.length ? sceneCards : [element('p', { class: 'obs-empty' }, '暂无场景')]),
      element('h3', {}, `长期记忆（${state.memories.length} 条活跃）`),
      element('div', { class: 'dag-gov-mem-list' }, memRows.length ? memRows : [element('p', { class: 'obs-empty' }, '暂无记忆，对话结束后将自动沉淀。')]),
    )
  }

  function render() {
    root.innerHTML = ''
    const toolbar = element('header', { class: 'obs-toolbar' },
      element('div', { class: 'obs-toolbar-left' },
        element('strong', { class: 'obs-brand' }, '会话调用链 DAG · 记忆与场景治理'),
        element('span', { class: 'obs-stats' }, `${state.sessions.length} 条会话链路 · ${state.scenes.length} 场景 · ${state.memories.length} 记忆`),
      ),
      element('div', { class: 'obs-toolbar-right' },
        state.message ? element('span', { class: 'obs-message' }, state.message) : null,
        actionButton(state.tab === 'scenes' ? '返回 DAG 视图' : '场景与记忆治理', () => {
          state.tab = state.tab === 'scenes' ? 'dag' : 'scenes'
          render()
        }, state.tab === 'scenes' ? 'primary small' : 'ghost small'),
        actionButton('立即 Sleep 沉淀', () => { void triggerSleep() }, 'primary small'),
        actionButton('刷新', () => { void loadAll() }, 'ghost small'),
      ),
    )

    const sessionList = element('aside', { class: 'dag-session-list' },
      element('div', { class: 'dag-list-head' }, '最近触发知识的会话'),
      state.sessions.length === 0
        ? element('p', { class: 'obs-empty' }, state.loading ? '正在加载…' : '暂无调用链记录。在 DSH 对话中激活知识后会自动记录。')
        : state.sessions.map(s => element('button', {
            type: 'button',
            class: 'obs-file-item' + (state.selectedSessionId === s.sessionId && state.tab === 'dag' ? ' is-active' : ''),
            onClick: () => { void selectSession(s.sessionId) },
          },
            element('span', { class: 'obs-file-title' }, `会话 ${String(s.sessionId).slice(0, 10)}`),
            element('span', { class: 'obs-muted' }, `${s.nodeCount} 节点`),
          )),
    )

    const selectedNode = state.selectedNodeId
      ? (state.dag?.nodes || []).find(n => n.nodeId === state.selectedNodeId)
      : null

    const mainPane = state.tab === 'scenes'
      ? element('main', { class: 'dag-main-pane' }, renderScenesGovernance())
      : element('main', { class: 'dag-main-pane' },
          state.dag ? renderDagSvg(state.dag) : element('p', { class: 'obs-empty' }, '请从左侧选择一个会话查看知识调用链 DAG。'),
          selectedNode ? element('div', { class: 'dag-node-inspector' },
            element('strong', {}, `[${(KIND_META[selectedNode.nodeKind] || KIND_META.tool).label}] ${selectedNode.label}`),
            element('p', { class: 'obs-muted' }, `Ref: ${selectedNode.refId || selectedNode.nodeId} · 第 ${selectedNode.turn} 轮`),
            selectedNode.meta && Object.keys(selectedNode.meta).length > 0
              ? element('pre', { class: 'obs-code-block' }, JSON.stringify(selectedNode.meta, null, 2))
              : null,
          ) : null,
        )

    root.append(toolbar, element('div', { class: 'dag-split' }, sessionList, mainPane))
  }

  void loadAll()
  return { root, reload: loadAll }
}
