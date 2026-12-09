/**
 * DSH 原生 React 会话知识调用链 DAG 面板。
 * 严格使用 DSH 宿主外置的 React，无任何额外第三方图库依赖，
 * 以分层有向无环图（SVG）展示当前会话触发的场景、专家、记忆、Wiki、文档、Skill 与回写链路。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { IconRefreshOutlineRegular as IconRefreshOutline14 } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  loadSessionKnowledgeDag,
  type ActivityDagNode,
  type ActivitySessionDag,
} from './knowledge-activity-api.js'

const LAYER_ORDER: Record<string, number> = {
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

const KIND_STYLE: Record<string, { label: string; bg: string; border: string; fg: string }> = {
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

interface PositionedNode {
  node: ActivityDagNode
  x: number
  y: number
  w: number
  h: number
}

export function KnowledgeActivityDag({ sessionId }: { sessionId: string }): JSX.Element {
  const [dag, setDag] = useState<ActivitySessionDag>()
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState('')
  const [selectedId, setSelectedId] = useState<string>()

  const refresh = useCallback(async (signal?: AbortSignal): Promise<void> => {
    setState('loading')
    setError('')
    try {
      const next = await loadSessionKnowledgeDag(sessionId, signal)
      if (signal?.aborted) return
      setDag(next)
      setState('ready')
    } catch (reason) {
      if (signal?.aborted) return
      setState('error')
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [sessionId])

  useEffect(() => {
    const controller = new AbortController()
    void refresh(controller.signal)
    return () => { controller.abort() }
  }, [refresh])

  const layout = useMemo(() => {
    const nodes = dag?.nodes ?? []
    const edges = dag?.edges ?? []
    const layers = new Map<number, ActivityDagNode[]>()
    for (const node of nodes) {
      const layer = LAYER_ORDER[node.nodeKind] ?? 4
      const bucket = layers.get(layer) ?? []
      bucket.push(node)
      layers.set(layer, bucket)
    }
    const sortedLayers = [...layers.entries()].sort((a, b) => a[0] - b[0])
    const nodeW = 148
    const nodeH = 40
    const colGap = 178
    const rowGap = 56
    const padX = 16
    const padY = 18

    const positioned = new Map<string, PositionedNode>()
    let maxRows = 1
    for (const [, bucket] of sortedLayers) {
      if (bucket.length > maxRows) maxRows = bucket.length
    }
    const height = Math.max(180, padY * 2 + maxRows * rowGap)
    const width = Math.max(320, padX * 2 + Math.max(1, sortedLayers.length) * colGap)

    sortedLayers.forEach(([, bucket], colIdx) => {
      const colHeight = bucket.length * rowGap
      const startY = Math.max(padY, (height - colHeight) / 2)
      bucket.forEach((node, rowIdx) => {
        positioned.set(node.nodeId, {
          node,
          x: padX + colIdx * colGap,
          y: startY + rowIdx * rowGap,
          w: nodeW,
          h: nodeH,
        })
      })
    })

    return { positioned, edges, width, height }
  }, [dag])

  // 计算选中节点的上下游高亮集合
  const highlighted = useMemo(() => {
    if (!selectedId || !dag) return new Set<string>()
    const set = new Set<string>([selectedId])
    let changed = true
    while (changed) {
      changed = false
      for (const edge of dag.edges) {
        if (set.has(edge.fromNodeId) && !set.has(edge.toNodeId)) {
          set.add(edge.toNodeId)
          changed = true
        }
        if (set.has(edge.toNodeId) && !set.has(edge.fromNodeId)) {
          set.add(edge.fromNodeId)
          changed = true
        }
      }
    }
    return set
  }, [dag, selectedId])

  const selectedNode = selectedId ? layout.positioned.get(selectedId)?.node : undefined
  const summary = dag?.summary

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '10px 12px', height: '100%', overflow: 'auto' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ fontSize: 12, color: 'var(--text-secondary, #64748b)' }}>
          {summary
            ? `节点 ${summary.nodeCount} · 边 ${summary.edgeCount} · 场景 ${summary.scenes.length} · Wiki ${summary.wikis} · 记忆 ${summary.memories}`
            : '当前会话知识调用链'}
        </div>
        <button
          type="button"
          className="dsh-knowledge-activity-icon-button"
          aria-label="刷新调用链 DAG"
          title="刷新"
          onClick={() => { void refresh() }}
        >
          <IconRefreshOutline14 size={14} />
        </button>
      </div>

      {state === 'loading' && !dag ? (
        <p className="dsh-knowledge-activity-state" role="status">正在加载知识调用链…</p>
      ) : state === 'error' ? (
        <div className="dsh-knowledge-activity-error" role="alert">
          <strong>无法读取调用链</strong>
          <p>{error}</p>
          <button type="button" onClick={() => { void refresh() }}>重试</button>
        </div>
      ) : !dag || dag.nodes.length === 0 ? (
        <div className="dsh-knowledge-activity-empty">
          <strong>本会话尚未触发知识调用</strong>
          <p>当模型激活场景专家、检索 Wiki/记忆或调用知识工具时，这里会实时绘制完整调用链 DAG。</p>
        </div>
      ) : (
        <>
          <div style={{ border: '1px solid var(--border-subtle, #e2e8f0)', borderRadius: 10, background: 'var(--bg-subtle, #f8fafc)', overflow: 'auto', minHeight: 210 }}>
            <svg width={layout.width} height={layout.height} style={{ display: 'block' }}>
              <defs>
                <marker id="dsh-dag-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M 0 1 L 10 5 L 0 9 z" fill="#94a3b8" />
                </marker>
                <marker id="dsh-dag-arrow-hi" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M 0 1 L 10 5 L 0 9 z" fill="#2563eb" />
                </marker>
              </defs>
              {layout.edges.map((edge, idx) => {
                const from = layout.positioned.get(edge.fromNodeId)
                const to = layout.positioned.get(edge.toNodeId)
                if (!from || !to) return null
                const x1 = from.x + from.w
                const y1 = from.y + from.h / 2
                const x2 = to.x
                const y2 = to.y + to.h / 2
                const cx = (x1 + x2) / 2
                const isHi = selectedId !== undefined && highlighted.has(edge.fromNodeId) && highlighted.has(edge.toNodeId)
                const dimmed = selectedId !== undefined && !isHi
                return (
                  <g key={`${edge.fromNodeId}->${edge.toNodeId}:${idx}`} opacity={dimmed ? 0.22 : 1}>
                    <path
                      d={`M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`}
                      fill="none"
                      stroke={isHi ? '#2563eb' : '#94a3b8'}
                      strokeWidth={isHi ? 2 : 1.4}
                      markerEnd={isHi ? 'url(#dsh-dag-arrow-hi)' : 'url(#dsh-dag-arrow)'}
                    />
                  </g>
                )
              })}
              {[...layout.positioned.values()].map(item => {
                const style = KIND_STYLE[item.node.nodeKind] ?? KIND_STYLE.tool!
                const isSelected = selectedId === item.node.nodeId
                const dimmed = selectedId !== undefined && !highlighted.has(item.node.nodeId)
                const shortLabel = item.node.label.length > 14 ? `${item.node.label.slice(0, 13)}…` : item.node.label
                return (
                  <g
                    key={item.node.nodeId}
                    transform={`translate(${item.x}, ${item.y})`}
                    style={{ cursor: 'pointer' }}
                    opacity={dimmed ? 0.3 : 1}
                    onClick={() => setSelectedId(prev => prev === item.node.nodeId ? undefined : item.node.nodeId)}
                  >
                    <rect
                      width={item.w}
                      height={item.h}
                      rx={8}
                      fill={style.bg}
                      stroke={isSelected ? '#1d4ed8' : style.border}
                      strokeWidth={isSelected ? 2.2 : 1.2}
                    />
                    <text x={8} y={14} fontSize={9.5} fontWeight={600} fill={style.border}>{style.label}</text>
                    <text x={8} y={30} fontSize={11.5} fontWeight={500} fill={style.fg}>{shortLabel}</text>
                  </g>
                )
              })}
            </svg>
          </div>

          {selectedNode && (
            <div style={{ border: '1px solid var(--border-subtle, #e2e8f0)', borderRadius: 8, padding: '8px 10px', fontSize: 12, background: 'var(--bg-surface, #ffffff)' }}>
              <div style={{ fontWeight: 600, marginBottom: 4 }}>
                [{(KIND_STYLE[selectedNode.nodeKind] ?? KIND_STYLE.tool!).label}] {selectedNode.label}
              </div>
              <div style={{ color: 'var(--text-secondary, #64748b)', wordBreak: 'break-all' }}>
                ID: {selectedNode.refId ?? selectedNode.nodeId} · 第 {selectedNode.turn} 轮
              </div>
              {selectedNode.meta && Object.keys(selectedNode.meta).length > 0 && (
                <pre style={{ margin: '6px 0 0', padding: 6, borderRadius: 6, background: '#f8fafc', fontSize: 11, overflow: 'auto', maxHeight: 110 }}>
                  {JSON.stringify(selectedNode.meta, null, 2)}
                </pre>
              )}
            </div>
          )}
        </>
      )}
    </div>
  )
}
