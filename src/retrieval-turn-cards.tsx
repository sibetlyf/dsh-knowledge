/**
 * 主会话回答结束后的两张卡片（conversation.chat.turnTail 槽）：
 *  1. 关系结构：按检索得到的知识关系画左→右分层有向图，点击可放大查看；
 *  2. 引用（N）：可折叠的编号引用列表 + 小型关系图（点击可放大）。
 * 只有该回合有成功检索快照时才显示。
 */
import { useEffect, useId, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { loadSessionRetrieval } from './knowledge-activity-api.js'
import { referenceSourceLabel, type RetrievalReference, type RetrievalSnapshot, type RetrievalRelationStructure } from './knowledge-retrieval.js'
import { RetrievalReferenceGraph } from './session-retrieval-view.js'

function deriveRelations(snapshot: RetrievalSnapshot): RetrievalRelationStructure {
  if (snapshot.relations !== undefined && snapshot.relations.nodes.length > 0) return snapshot.relations
  const nodes = new Map<string, RetrievalRelationStructure['nodes'][number]>()
  const edges = new Map<string, RetrievalRelationStructure['edges'][number]>()
  const refByTitle = new Map(snapshot.references.map(ref => [ref.title, ref]))
  for (const ref of snapshot.references) nodes.set(ref.id, { id: ref.id, title: ref.title, kind: 'reference', referenceId: ref.id })
  for (const ref of snapshot.references) {
    for (const title of ref.graphRelations ?? []) {
      const source = refByTitle.get(title)
      const sourceId = source === undefined ? `context:${title}` : source.id
      if (source === undefined && !nodes.has(sourceId)) nodes.set(sourceId, { id: sourceId, title, kind: 'context' })
      if (sourceId === ref.id) continue
      edges.set(`${sourceId}\u0000${ref.id}`, { source: sourceId, target: ref.id, relation: 'related' })
    }
  }
  return { nodes: [...nodes.values()], edges: [...edges.values()] }
}

interface PositionedNode {
  node: RetrievalRelationStructure['nodes'][number]
  x: number
  y: number
  w: number
  h: number
}

function truncateLabel(value: string, max = 40): string {
  const chars = [...value.trim().replace(/\s+/gu, ' ')]
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('')}…`
}

function estimateWidth(label: string): number {
  let width = 0
  for (const ch of label) width += /[\u0000-\u00ff]/u.test(ch) ? 7.2 : 14.4
  return width
}

function fitLabel(value: string, maxWidth: number): string {
  const chars = [...value.trim().replace(/\s+/gu, ' ')]
  let used = 0
  let out = ''
  for (const ch of chars) {
    const width = estimateWidth(ch)
    if (used + width > maxWidth) {
      const kept = [...out]
      while (kept.length > 0 && estimateWidth(kept.join('') + '…') > maxWidth) kept.pop()
      return kept.join('') + '…'
    }
    out += ch
    used += width
  }
  return out
}

function simplifyRelationEdges(structure: RetrievalRelationStructure): RetrievalRelationStructure['edges'] {
  const ids = new Set(structure.nodes.map(node => node.id))
  const seenPairs = new Set<string>()
  const outgoing = new Map<string, RetrievalRelationStructure['edges']>()
  for (const edge of structure.edges) {
    if (edge.source === edge.target || !ids.has(edge.source) || !ids.has(edge.target)) continue
    // 同一对页面之间的重复/反向边只留一条，避免同一对节点被多条线淹没。
    const pair = [edge.source, edge.target].sort().join('\u0000')
    if (seenPairs.has(pair)) continue
    seenPairs.add(pair)
    const list = outgoing.get(edge.source) ?? []
    list.push(edge)
    outgoing.set(edge.source, list)
  }
  for (const list of outgoing.values()) {
    list.sort((a, b) => (a.relation === b.relation ? 0 : a.relation === 'wikilink' ? -1 : 1) || a.target.localeCompare(b.target))
  }
  const incoming = new Map<string, number>()
  for (const list of outgoing.values()) for (const edge of list) incoming.set(edge.target, (incoming.get(edge.target) ?? 0) + 1)
  const visited = new Set<string>()
  const treeEdges: RetrievalRelationStructure['edges'] = []
  const visit = (id: string): void => {
    visited.add(id)
    for (const edge of outgoing.get(id) ?? []) {
      if (visited.has(edge.target)) continue
      treeEdges.push(edge)
      visit(edge.target)
    }
  }
  for (const node of structure.nodes) if ((incoming.get(node.id) ?? 0) === 0) visit(node.id)
  for (const node of structure.nodes) if (!visited.has(node.id)) visit(node.id)
  return treeEdges
}

function layoutRelations(structure: RetrievalRelationStructure): {
  positioned: PositionedNode[]
  edges: RetrievalRelationStructure['edges']
  width: number
  height: number
  labels: Map<string, string>
} {
  // 密集的 Wiki 交叉引用只保留一条生成树主线（每个节点一个父节点），
  // 重复边、反向边和交叉连线全部隐藏，避免一张图几十条线糊在一起。
  const edges = simplifyRelationEdges(structure)
  const layer = new Map(structure.nodes.map(node => [node.id, 0]))
  // 有向树分层（自上而下）；环已在生成树中消除。
  for (let i = 0; i < structure.nodes.length; i += 1) {
    let changed = false
    for (const edge of edges) {
      const from = layer.get(edge.source) ?? 0
      const to = layer.get(edge.target) ?? 0
      if (from + 1 > to) {
        layer.set(edge.target, from + 1)
        changed = true
      }
    }
    if (!changed) break
  }
  const maxLayer = Math.max(0, ...layer.values())
  const columns: Array<Array<RetrievalRelationStructure['nodes'][number]>> = Array.from({ length: maxLayer + 1 }, () => [])
  for (const node of structure.nodes) columns[layer.get(node.id) ?? 0]!.push(node)
  for (const column of columns) column.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN') || a.id.localeCompare(b.id))

  const labels = new Map(structure.nodes.map(node => [node.id, truncateLabel(node.title)]))
  const nodeWidth = Math.min(250, Math.max(124, ...[...labels.values()].map(label => estimateWidth(label) + 30)))
  const fittedLabels = new Map(structure.nodes.map(node => [node.id, fitLabel(node.title, nodeWidth - 22)]))
  const boxHeight = 38
  const nodeGapX = 16
  const rowGap = 14
  const layerGap = 46
  const padX = 22
  const padY = 22
  // 关键：不再无限横向铺开。固定最大内容宽度，节点多的层自动换行，
  // 默认图宽最多约 650px；高度随层数增长，由卡片内部纵向滚动承载。
  const MAX_CONTENT_WIDTH = 600
  const capacity = Math.max(1, Math.floor((MAX_CONTENT_WIDTH + nodeGapX) / (nodeWidth + nodeGapX)))
  const chunksByLayer = columns.map(column => {
    const chunks: Array<Array<RetrievalRelationStructure['nodes'][number]>> = []
    for (let i = 0; i < column.length; i += capacity) chunks.push(column.slice(i, i + capacity))
    return chunks
  })
  let maxUsedWidth = 0
  for (const chunks of chunksByLayer) {
    for (const chunk of chunks) {
      const rowWidth = chunk.length * nodeWidth + Math.max(0, chunk.length - 1) * nodeGapX
      if (rowWidth > maxUsedWidth) maxUsedWidth = rowWidth
    }
  }
  if (maxUsedWidth === 0) maxUsedWidth = nodeWidth
  const width = maxUsedWidth + padX * 2
  const positioned: PositionedNode[] = []
  let y = padY
  chunksByLayer.forEach((chunks, layerIndex) => {
    if (chunks.length === 0) return
    chunks.forEach((chunk, rowIndex) => {
      const rowWidth = chunk.length * nodeWidth + Math.max(0, chunk.length - 1) * nodeGapX
      const startX = padX + (maxUsedWidth - rowWidth) / 2
      chunk.forEach((node, columnIndex) => {
        positioned.push({
          node,
          x: startX + columnIndex * (nodeWidth + nodeGapX),
          y,
          w: nodeWidth,
          h: boxHeight,
        })
      })
      y += boxHeight + (rowIndex < chunks.length - 1 ? rowGap : 0)
    })
    if (layerIndex < chunksByLayer.length - 1) y += layerGap
  })
  const height = Math.max(110, y + padY)
  return { positioned, edges, width, height, labels: fittedLabels }
}

function RelationGraphSvg({
  layout,
  referenceById,
  markerId,
  scale = 1,
  onOpenReference,
}: {
  layout: ReturnType<typeof layoutRelations>
  referenceById: ReadonlyMap<string, RetrievalReference>
  markerId: string
  scale?: number
  onOpenReference: (reference: RetrievalReference) => void
}) {
  const positionById = useMemo(() => new Map(layout.positioned.map(item => [item.node.id, item])), [layout.positioned])
  return (
    <svg
      viewBox={`0 0 ${layout.width} ${layout.height}`}
      width={Math.round(layout.width * scale)}
      height={Math.round(layout.height * scale)}
      role="img"
      aria-label="检索资料关系结构"
      style={{ display: 'block', flexShrink: 0, maxWidth: 'none' }}
    >
      <defs>
        <marker id={markerId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M 0 0 L 10 5 L 0 10 z" fill="#475569" />
        </marker>
      </defs>
      {layout.edges.map(edge => {
        const from = positionById.get(edge.source)
        const to = positionById.get(edge.target)
        if (from === undefined || to === undefined) return null
        const x1 = from.x + from.w / 2
        const y1 = from.y + from.h
        const x2 = to.x + to.w / 2
        const y2 = to.y
        const bend = Math.max(26, Math.abs(y2 - y1) * 0.45)
        return (
          <path
            key={`${edge.source}->${edge.target}:${edge.relation}`}
            d={`M ${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${y2 - bend}, ${x2} ${y2}`}
            fill="none" stroke="#64748b" strokeWidth="1.15" markerEnd={`url(#${markerId})`}
          >
            <title>{edge.relation === 'wikilink' ? 'Wiki 链接' : '相关资料'}</title>
          </path>
        )
      })}
      {layout.positioned.map(({ node, x, y, w, h }) => {
        const reference = node.referenceId === undefined ? undefined : referenceById.get(node.referenceId)
        const clickable = reference !== undefined
        return (
          <g
            key={node.id}
            transform={`translate(${x}, ${y})`}
            style={{ cursor: clickable ? 'pointer' : 'default' }}
            onClick={() => { if (reference !== undefined) onOpenReference(reference) }}
          >
            <title>{`${node.title}${node.kind === 'context' ? '（关联上下文，不进入引用列表）' : ''}`}</title>
            <rect width={w} height={h} rx="4" ry="4" fill={node.kind === 'context' ? '#f8fafc' : '#f5f3ff'} stroke={node.kind === 'context' ? '#cbd5e1' : '#a99ae8'} strokeDasharray={node.kind === 'context' ? '4 3' : undefined} strokeWidth="1" />
            <text x={w / 2} y={h / 2 + 4.5} textAnchor="middle" fontSize="13.5" fontWeight="500" fill="var(--text, #1e293b)" style={{ pointerEvents: 'none' }}>
              {layout.labels.get(node.id) ?? truncateLabel(node.title, 40)}
            </text>
          </g>
        )
      })}
    </svg>
  )
}

function RelationStructureCard({
  layout,
  totalEdges,
  referenceById,
  onZoom,
}: {
  layout: ReturnType<typeof layoutRelations>
  totalEdges: number
  referenceById: ReadonlyMap<string, RetrievalReference>
  onZoom: () => void
}) {
  const markerId = `kb-arrow-${useId().replace(/[^a-zA-Z0-9_-]/gu, '')}`
  if (layout.positioned.length === 0) return null
  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: 6 }} data-knowledge-relation-structure="1">
      <h4 style={{ margin: 0, fontSize: 15, fontWeight: 700, letterSpacing: '.01em' }}>关系结构</h4>
      <div
        role="button"
        tabIndex={0}
        onClick={onZoom}
        onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onZoom() } }}
        title="点击放大关系图"
        aria-label="关系结构图，点击放大"
        style={{ position: 'relative', border: '1px solid var(--border, #e2e8f0)', borderRadius: 10, background: 'var(--background, #fff)', overflow: 'hidden', cursor: 'zoom-in' }}
      >
        <div style={{ overflowX: 'auto', overflowY: 'auto', maxHeight: 520, padding: '10px 8px' }}>
          <RelationGraphSvg layout={layout} referenceById={referenceById} markerId={markerId} onOpenReference={onZoom} />
        </div>
        <span style={{ position: 'absolute', top: 8, right: 10, display: 'inline-flex', alignItems: 'center', gap: 3, padding: '2px 7px', borderRadius: 999, background: 'var(--knowledge-surface-2, rgba(248,250,252,0.92))', border: '1px solid var(--border, #e2e8f0)', fontSize: 10.5, color: 'var(--text-secondary, #64748b)', pointerEvents: 'none' }}>⤢ 点击放大</span>
        <div style={{ padding: '0 12px 7px', fontSize: 10.5, color: 'var(--text-secondary, #64748b)' }}>
          {layout.edges.length < totalEdges ? `已自动简化关系主线（${layout.edges.length}/${totalEdges} 条），隐藏重复与交叉连线；` : ''}{layout.height > 500 ? '可在卡片内上下滚动；' : ''}点击任意位置放大，放大后可继续缩放查看全部节点。
        </div>
      </div>
    </section>
  )
}

function RelationGraphModal({
  layout,
  totalEdges,
  referenceById,
  onClose,
  onOpenReference,
}: {
  layout: ReturnType<typeof layoutRelations>
  totalEdges: number
  referenceById: ReadonlyMap<string, RetrievalReference>
  onClose: () => void
  onOpenReference: (reference: RetrievalReference) => void
}) {
  const markerId = `kb-arrow-modal-${useId().replace(/[^a-zA-Z0-9_-]/gu, '')}`
  const [zoom, setZoom] = useState(1.5)
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => { if (event.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  const fit = (): void => {
    const width = typeof window === 'undefined' ? 1200 : window.innerWidth
    const height = typeof window === 'undefined' ? 800 : window.innerHeight
    setZoom(Math.max(0.6, Math.min(3, Math.min((width * 0.86) / layout.width, (height * 0.68) / layout.height))))
  }
  if (typeof document === 'undefined') return null
  const buttonStyle = { border: '1px solid var(--border, #e2e8f0)', background: 'transparent', color: 'inherit', borderRadius: 6, padding: '3px 9px', fontSize: 12, cursor: 'pointer', lineHeight: '18px' } as const
  return createPortal(
    <div
      onClick={onClose}
      style={{ position: 'fixed', inset: 0, zIndex: 2147483000, background: 'rgba(15,23,42,.58)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}
      data-knowledge-relation-zoom="1"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="关系结构放大视图"
        onClick={event => event.stopPropagation()}
        style={{ width: 'min(1420px, 95vw)', height: 'min(88vh, 920px)', display: 'flex', flexDirection: 'column', background: 'var(--background, #fff)', color: 'var(--text, #0f172a)', borderRadius: 14, boxShadow: '0 24px 70px rgba(15,23,42,.35)', overflow: 'hidden' }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 14px', borderBottom: '1px solid var(--border, #e2e8f0)', flexShrink: 0 }}>
          <strong style={{ fontSize: 15 }}>关系结构</strong>
          <span style={{ fontSize: 11, color: 'var(--text-secondary, #64748b)' }}>{layout.positioned.length} 个节点 · 主线 {layout.edges.length} 条{totalEdges > layout.edges.length ? `（已从 ${totalEdges} 条中简化，隐藏重复与交叉关系）` : ' 关系'} · 点击节点打开引用；Esc 关闭</span>
          <div style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <button type="button" style={buttonStyle} aria-label="缩小关系图" onClick={() => setZoom(value => Math.max(0.6, Math.round((value - 0.2) * 10) / 10))}>−</button>
            <span style={{ minWidth: 42, textAlign: 'center', fontSize: 12 }}>{Math.round(zoom * 100)}%</span>
            <button type="button" style={buttonStyle} aria-label="放大关系图" onClick={() => setZoom(value => Math.min(3, Math.round((value + 0.2) * 10) / 10))}>＋</button>
            <button type="button" style={buttonStyle} onClick={fit}>适应窗口</button>
            <button type="button" style={{ ...buttonStyle, marginLeft: 4 }} aria-label="关闭放大视图" onClick={onClose}>关闭 ✕</button>
          </div>
        </div>
        <div style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: 18, background: 'var(--knowledge-surface-2, rgba(248,250,252,0.65))' }}>
          <RelationGraphSvg
            layout={layout}
            referenceById={referenceById}
            markerId={markerId}
            scale={zoom}
            onOpenReference={reference => { onClose(); onOpenReference(reference) }}
          />
        </div>
      </div>
    </div>,
    document.body,
  )
}

function ReferenceTypeBadge({ reference }: { reference: RetrievalReference }) {
  const isWiki = reference.kind === 'wiki'
  return (
    <span aria-hidden="true" style={{
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
      width: 16, height: 16, borderRadius: 4, fontSize: 9.5, fontWeight: 700, lineHeight: 1,
      color: isWiki ? '#7c3aed' : '#0f766e', background: isWiki ? '#f3e8ff' : '#ccfbf1',
      border: `1px solid ${isWiki ? '#d8b4fe' : '#99f6e4'}`,
    }}>{isWiki ? 'W' : 'S'}</span>
  )
}

function ReferencesCard({
  references,
  snapshot,
  onOpenReference,
  onZoom,
}: {
  references: readonly RetrievalReference[]
  snapshot: RetrievalSnapshot
  onOpenReference: (reference: RetrievalReference) => void
  onZoom: () => void
}) {
  const [expanded, setExpanded] = useState(true)
  const hasMiniGraph = useMemo(() => references.some(ref => (ref.graphRelations?.length ?? 0) > 0), [references])
  return (
    <section style={{ border: '1px solid var(--border, #e2e8f0)', borderRadius: 10, background: 'var(--knowledge-surface-2, rgba(248,250,252,0.65))', overflow: 'hidden' }} data-knowledge-citations="1">
      <button
        type="button"
        onClick={() => setExpanded(value => !value)}
        aria-expanded={expanded}
        style={{ display: 'flex', alignItems: 'center', gap: 6, width: '100%', padding: '8px 12px', border: 0, background: 'transparent', cursor: 'pointer', color: 'inherit', textAlign: 'left', fontSize: 12.5 }}
      >
        <span aria-hidden="true" style={{ width: 12, fontSize: 11, color: 'var(--text-secondary, #64748b)' }}>{expanded ? '▾' : '▸'}</span>
        <span aria-hidden="true" style={{ display: 'inline-flex', alignItems: 'center', color: 'var(--text-secondary, #64748b)' }}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" /><path d="M8 13h8M8 17h6" /></svg>
        </span>
        <span style={{ fontWeight: 600 }}>引用（{references.length}）</span>
        <span style={{ marginLeft: 'auto', fontSize: 10.5, color: 'var(--text-secondary, #64748b)' }}>
          {snapshot.mode} · Wiki {snapshot.counts.tokenHits} · 资料 {snapshot.counts.sourceHits} · 图谱 {snapshot.counts.graphHits}
        </span>
      </button>
      {expanded && (
        <div style={{ padding: '0 12px 10px' }}>
          {hasMiniGraph && (
            <div
              role="button"
              tabIndex={0}
              onClick={onZoom}
              onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onZoom() } }}
              title="点击放大关系图"
              aria-label="引用关系图，点击放大"
              style={{ position: 'relative', padding: '2px 0 6px', borderBottom: '1px solid var(--border, #e2e8f0)', marginBottom: 4, cursor: 'zoom-in' }}
            >
              <RetrievalReferenceGraph references={references} onOpenReference={onZoom} />
              <span style={{ position: 'absolute', top: 8, right: 10, padding: '2px 7px', borderRadius: 999, background: 'var(--background, #fff)', border: '1px solid var(--border, #e2e8f0)', fontSize: 10.5, color: 'var(--text-secondary, #64748b)', pointerEvents: 'none' }}>⤢ 点击放大</span>
            </div>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
            {references.map((reference, index) => (
              <button
                key={reference.id}
                type="button"
                onClick={() => onOpenReference(reference)}
                title={`${reference.title} · ${referenceSourceLabel(reference)} · ${reference.snippet.trim().slice(0, 300)}`}
                style={{ display: 'flex', alignItems: 'center', gap: 7, width: '100%', padding: '4px 4px', border: 0, borderRadius: 6, background: 'transparent', cursor: 'pointer', color: 'inherit', textAlign: 'left', fontSize: 12.5 }}
              >
                <span style={{ width: 24, flexShrink: 0, textAlign: 'right', fontSize: 11, color: 'var(--text-secondary, #64748b)' }}>[{index + 1}]</span>
                <ReferenceTypeBadge reference={reference} />
                <span style={{ minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{reference.title}</span>
                <span style={{ flexShrink: 0, fontSize: 9.5, padding: '0 4px', borderRadius: 4, border: '1px solid var(--border, #e2e8f0)', color: 'var(--text-secondary, #64748b)' }}>{referenceSourceLabel(reference)}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  )
}

export function RetrievalTurnCards({
  sessionId,
  turn,
  onOpenReference,
}: {
  sessionId: string
  turn: number
  onOpenReference: (reference: RetrievalReference) => void
}) {
  const [snapshot, setSnapshot] = useState<RetrievalSnapshot | null>(null)
  const [zoomOpen, setZoomOpen] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    setSnapshot(null)
    setZoomOpen(false)
    void loadSessionRetrieval(sessionId, controller.signal, turn).then(payload => {
      if (!controller.signal.aborted) setSnapshot(payload.snapshot)
    }).catch(() => { /* 没有检索快照或服务暂不可用时不显示卡片 */ })
    return () => { controller.abort() }
  }, [sessionId, turn])
  const structure = useMemo(() => snapshot === null ? { nodes: [], edges: [] } : deriveRelations(snapshot), [snapshot])
  const layout = useMemo(() => layoutRelations(structure), [structure])
  const referenceById = useMemo(() => new Map((snapshot?.references ?? []).map(ref => [ref.id, ref])), [snapshot])
  if (snapshot === null || snapshot.references.length === 0) return null
  return (
    <div data-knowledge-retrieval-cards="1" style={{ display: 'flex', flexDirection: 'column', gap: 12, margin: '10px 0 4px' }}>
      {snapshot.searchMode !== 'compact' && <RelationStructureCard layout={layout} totalEdges={structure.edges.length} referenceById={referenceById} onZoom={() => setZoomOpen(true)} />}
      <ReferencesCard references={snapshot.references} snapshot={snapshot} onOpenReference={onOpenReference} onZoom={() => setZoomOpen(true)} />
      {zoomOpen && layout.positioned.length > 0 && (
        <RelationGraphModal
          layout={layout}
          totalEdges={structure.edges.length}
          referenceById={referenceById}
          onClose={() => setZoomOpen(false)}
          onOpenReference={onOpenReference}
        />
      )}
    </div>
  )
}
