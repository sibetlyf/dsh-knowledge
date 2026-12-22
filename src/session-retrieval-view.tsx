/**
 * 对话侧边栏的检索引用与关系结构。
 * 数据来自 kb_search / kb_source_search / kb_graph_search 成功写入会话 DAG 的检索快照；
 * 没有成功命中时保留上一次成功的快照，不展示空面板。
 */
import { useEffect, useMemo, useState } from 'react'
import { loadActivityWikiTasks, loadSessionRetrieval, type ActivityWikiTask } from './knowledge-activity-api.js'
import { referenceSourceLabel, type RetrievalReference, type RetrievalSnapshot } from './knowledge-retrieval.js'

interface RelationNode {
  id: string
  label: string
  reference?: RetrievalReference
  graphResult: boolean
}

interface RelationGraphData {
  nodes: RelationNode[]
  edges: Array<{ source: string; target: string }>
}

function buildRelationGraph(references: readonly RetrievalReference[]): RelationGraphData {
  const byTitle = new Map(references.map(reference => [reference.title, reference]))
  const nodes = new Map<string, RelationNode>()
  const edges = new Map<string, { source: string; target: string }>()
  for (const target of references) {
    if (!target.graphRelations || target.graphRelations.length === 0) continue
    nodes.set(target.id, { id: target.id, label: target.title, reference: target, graphResult: true })
    for (const title of target.graphRelations) {
      const source = byTitle.get(title)
      const sourceId = source === undefined ? `relation:${title}` : source.id
      if (!nodes.has(sourceId)) nodes.set(sourceId, { id: sourceId, label: title, ...(source === undefined ? {} : { reference: source }), graphResult: false })
      const key = [sourceId, target.id].sort().join('\u0000')
      edges.set(key, { source: sourceId, target: target.id })
    }
  }
  const allNodes = [...nodes.values()]
  const kept = new Set(allNodes.slice(0, 14).map(node => node.id))
  return {
    nodes: allNodes.filter(node => kept.has(node.id)),
    edges: [...edges.values()].filter(edge => kept.has(edge.source) && kept.has(edge.target)),
  }
}

function truncateLabel(value: string, max = 16): string {
  const chars = [...value.trim()]
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('')}…`
}

export function RetrievalReferenceGraph({
  references,
  onOpenReference,
}: {
  references: readonly RetrievalReference[]
  onOpenReference: (reference: RetrievalReference) => void
}) {
  const data = useMemo(() => buildRelationGraph(references), [references])
  const positions = useMemo(() => {
    const count = Math.max(1, data.nodes.length)
    return data.nodes.map((node, index) => {
      const angle = (index / count) * Math.PI * 2 - Math.PI / 2
      return { node, x: 260 + Math.cos(angle) * 172, y: 108 + Math.sin(angle) * 68 }
    })
  }, [data.nodes])
  if (data.nodes.length < 2 || data.edges.length === 0) return null
  const positionById = new Map(positions.map(item => [item.node.id, item]))
  return (
    <div style={{ margin: '2px 0 6px', border: '1px solid var(--border, #e2e8f0)', borderRadius: 8, background: 'var(--knowledge-surface-2, rgba(248,250,252,0.55))', overflow: 'hidden' }} data-knowledge-retrieval-graph="1">
      <div style={{ overflowX: 'auto' }}>
      <svg viewBox="0 0 520 216" width={520} height={216} role="img" aria-label="检索引用关系图" style={{ display: 'block', flexShrink: 0, maxWidth: 'none' }}>
        {data.edges.map(edge => {
          const from = positionById.get(edge.source)
          const to = positionById.get(edge.target)
          if (from === undefined || to === undefined) return null
          return <line key={`${edge.source}|${edge.target}`} x1={from.x} y1={from.y} x2={to.x} y2={to.y} stroke="rgba(100,116,139,0.55)" strokeWidth="1.3" />
        })}
        {positions.map(({ node, x, y }) => (
          <g
            key={node.id}
            transform={`translate(${x}, ${y})`}
            style={{ cursor: node.reference === undefined ? 'default' : 'pointer' }}
            onClick={() => { if (node.reference !== undefined) onOpenReference(node.reference) }}
          >
            <title>{node.reference === undefined ? node.label : `${node.label} · ${referenceSourceLabel(node.reference)}`}</title>
            <circle r={node.graphResult ? 8.5 : 7} fill={node.graphResult ? '#2dd4bf' : '#60a5fa'} stroke="var(--background, #fff)" strokeWidth="1.2" />
            <text y={21} textAnchor="middle" fontSize="12.5" fontWeight="600" fill="var(--text-secondary, #475569)" style={{ pointerEvents: 'none' }}>
              {truncateLabel(node.label)}
            </text>
          </g>
        ))}
      </svg>
      </div>
    </div>
  )
}

export function SessionRetrievalSection({
  sessionId,
  onOpenReference,
}: {
  sessionId: string
  onOpenReference: (reference: RetrievalReference) => void
}) {
  const [snapshot, setSnapshot] = useState<RetrievalSnapshot | null>(null)

  useEffect(() => {
    let stopped = false
    const controller = new AbortController()
    setSnapshot(null)
    const load = async (): Promise<void> => {
      try {
        const payload = await loadSessionRetrieval(sessionId, controller.signal)
        if (!stopped) setSnapshot(payload.snapshot)
      } catch { /* 侧边栏加载失败不影响会话 */ }
    }
    void load()
      const timer = setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        void load()
      }, 2500)
      const onVisible = (): void => { if (document.visibilityState === 'visible') void load() }
      document.addEventListener('visibilitychange', onVisible)
      return () => {
        stopped = true
        clearInterval(timer)
        document.removeEventListener('visibilitychange', onVisible)
        controller.abort()
      }
  }, [sessionId])

  if (snapshot === null || snapshot.references.length === 0) return null
  const { references, counts, mode } = snapshot
  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '4px 0 8px', borderBottom: '1px solid var(--border, #e2e8f0)' }} data-knowledge-retrieval="1">
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, fontSize: 12.5 }}>
        <strong style={{ fontWeight: 600 }}>引用（{references.length}）</strong>
        <span style={{ fontSize: 10.5, color: 'var(--text-secondary, #64748b)' }} title={`RRF k=60 · 模式 ${mode}`}>
          {mode} · Wiki {counts.tokenHits} · 资料 {counts.sourceHits} · 图谱 {counts.graphHits}
        </span>
      </div>
      <RetrievalReferenceGraph references={references} onOpenReference={onOpenReference} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        {references.map((reference, index) => (
          <button
            key={reference.id}
            type="button"
            onClick={() => onOpenReference(reference)}
            title={`${reference.title} · ${referenceSourceLabel(reference)} · score ${reference.score.toFixed(4)}`}
            style={{ display: 'flex', alignItems: 'flex-start', gap: 5, width: '100%', textAlign: 'left', padding: '4px 6px', borderRadius: 6, border: 0, background: 'transparent', cursor: 'pointer', color: 'inherit', fontSize: 12 }}
          >
            <span style={{ width: 22, flexShrink: 0, textAlign: 'right', color: 'var(--text-secondary, #64748b)', fontSize: 10.5, lineHeight: '18px' }}>[{index + 1}]</span>
            <span style={{ minWidth: 0, flex: 1 }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 500 }}>{reference.title}</span>
                <span style={{ flexShrink: 0, fontSize: 9.5, lineHeight: '14px', padding: '0 4px', borderRadius: 4, border: '1px solid var(--border, #e2e8f0)', color: 'var(--text-secondary, #64748b)' }}>{referenceSourceLabel(reference)}</span>
              </span>
              {reference.snippet.trim().length > 0 && (
                <span style={{ marginTop: 1, fontSize: 10.5, lineHeight: '15px', color: 'var(--text-secondary, #64748b)', overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' }}>
                  {reference.snippet.trim().slice(0, 180)}
                </span>
              )}
            </span>
          </button>
        ))}
      </div>
    </section>
  )
}

/**
 * 会话侧栏里的 Wiki 编译进度：每 2 秒读取 Host 的 TaskStore，
 * 只显示 kind=wiki-build 的任务；进行中的任务排前面，完成的短暂展示后自动消失。
 */
export function SessionWikiTasks({ sessionId }: { sessionId: string }) {
  const [tasks, setTasks] = useState<ActivityWikiTask[]>([])
  useEffect(() => {
    let stopped = false
    const controller = new AbortController()
    const load = async (): Promise<void> => {
      try {
        const next = await loadActivityWikiTasks(sessionId, controller.signal)
        if (!stopped) setTasks(next.slice(0, 4))
      } catch { /* 任务接口暂不可用时不打断会话 */ }
    }
    void load()
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void load()
    }, 2000)
    const onVisible = (): void => { if (document.visibilityState === 'visible') void load() }
    document.addEventListener('visibilitychange', onVisible)
    return () => { stopped = true; clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); controller.abort() }
  }, [sessionId])
  if (tasks.length === 0) return null
  const activeCount = tasks.filter(task => task.status === 'queued' || task.status === 'running').length
  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '4px 0 8px', borderBottom: '1px solid var(--border, #e2e8f0)' }} data-knowledge-wiki-tasks="1" aria-label="Wiki 编译进度">
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, fontSize: 12.5 }}>
        <strong style={{ fontWeight: 600 }}>Wiki 编译</strong>
        <span style={{ fontSize: 10.5, color: activeCount > 0 ? 'var(--accent, #2563eb)' : 'var(--text-secondary, #64748b)' }}>
          {activeCount > 0 ? `${activeCount} 个进行中` : '最近任务'}
        </span>
      </div>
      {tasks.map(task => {
        const progress = Math.max(0, Math.min(1, Number(task.progress) || 0))
        const done = task.status === 'done'
        const failed = task.status === 'failed'
        return (
          <div key={task.id} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11.5 }}>
              <span style={{ minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={task.title}>{task.title}</span>
              <span style={{ flexShrink: 0, fontSize: 10, color: failed ? '#dc2626' : 'var(--text-secondary, #64748b)' }}>
                {failed ? '失败' : done ? '完成' : task.status === 'queued' ? '排队中' : `${Math.round(progress * 100)}%`}
              </span>
            </div>
            <div aria-hidden="true" style={{ height: 4, borderRadius: 999, overflow: 'hidden', background: 'var(--border, #e2e8f0)' }}>
              <div style={{ height: '100%', width: `${Math.round(progress * 100)}%`, background: failed ? '#ef4444' : done ? '#16a34a' : '#2563eb', transition: 'width .3s ease' }} />
            </div>
            {(task.detail || task.error) && (
              <span style={{ fontSize: 10.5, color: failed ? '#dc2626' : 'var(--text-secondary, #64748b)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={task.error ?? task.detail}>
                {failed ? (task.error ?? task.detail ?? '编译失败') : task.detail}
              </span>
            )}
          </div>
        )
      })}
    </section>
  )
}
