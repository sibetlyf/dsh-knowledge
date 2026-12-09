import { useCallback, useEffect, useState } from 'react'

/** Message the DSH host posts into the management iframe to open a document. */
export const KNOWLEDGE_OPEN_DOCUMENT_MESSAGE = '@sibetlyf/dsh-knowledge/open-document'

/** Same-origin management API client identity; the host page must send it too. */
const CLIENT_HEADERS = { accept: 'application/json', 'x-dsh-knowledge-client': 'management-web' } as const
const DOCUMENT_PAGE_LIMIT = 200

interface KnowledgeBaseEntry {
  id: string
  name: string
  count: number
}

interface DocumentGroupEntry {
  /** Raw server group name; '' is the server's "未分组" bucket. */
  name: string
  label: string
  count: number
}

interface DocumentEntry {
  id: string
  title: string
  sourcePath?: string
}

interface DocumentPage {
  items: DocumentEntry[]
  total: number
}

/** Minimal document reference handed back to the workspace. */
export interface KnowledgeTreeDocument {
  id: string
  sourcePath?: string | undefined
}

export interface KnowledgeFileTreeProps {
  /** Same-origin management API prefix resolved from the embedded page. */
  apiBase: string
  /** True once the workspace probe reported a usable management page. */
  enabled: boolean
  /** Opens the selected document inside the iframe; the iframe stays authoritative. */
  onOpenDocument: (document: KnowledgeTreeDocument) => void
}

function asArray(value: unknown, keys: readonly string[] = ['items']): unknown[] {
  if (Array.isArray(value)) return value
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    for (const key of keys) {
      const candidate = record[key]
      if (Array.isArray(candidate)) return candidate
    }
  }
  return []
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function asCount(value: unknown): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message.trim() : ''
  return message.length === 0 ? '读取知识库文件失败' : message
}

async function requestJson(apiBase: string, path: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(`${apiBase}/${path}`, {
    credentials: 'include',
    headers: { ...CLIENT_HEADERS },
    signal,
  })
  if (!response.ok) {
    let message = `读取失败（HTTP ${response.status}）`
    try {
      const payload = await response.json() as { error?: unknown }
      const detail = asText(payload.error)
      if (detail.length > 0) message = detail
    } catch { /* keep the status based message */ }
    throw new Error(message)
  }
  return response.json() as Promise<unknown>
}

function normalizeBases(value: unknown): KnowledgeBaseEntry[] {
  const entries: KnowledgeBaseEntry[] = []
  for (const item of asArray(value, ['knowledgeBases'])) {
    if (item === null || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const id = asText(record.id).trim()
    if (id.length === 0) continue
    entries.push({ id, name: asText(record.name).trim() || id, count: 0 })
  }
  return entries
}

function normalizeStats(value: unknown): Map<string, number> {
  const counts = new Map<string, number>()
  for (const item of asArray(value)) {
    if (item === null || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const id = asText(record.knowledgeBaseId).trim()
    if (id.length === 0) continue
    counts.set(id, (counts.get(id) ?? 0) + asCount(record.count))
  }
  return counts
}

function normalizeGroups(value: unknown): DocumentGroupEntry[] {
  const entries: DocumentGroupEntry[] = []
  for (const item of asArray(value, ['groups'])) {
    if (item === null || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const name = asText(record.name)
    entries.push({ name, label: name.trim().length === 0 ? '未分组' : name, count: asCount(record.count) })
  }
  return entries
}

function normalizeDocuments(value: unknown): DocumentPage {
  const items: DocumentEntry[] = []
  for (const item of asArray(value, ['items', 'documents'])) {
    if (item === null || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const id = asText(record.id).trim()
    if (id.length === 0) continue
    const sourcePath = asText(record.sourcePath).trim()
    const title = asText(record.title).trim() || asText(record.relPath).trim() || id
    items.push({ id, title, ...(sourcePath.length === 0 ? {} : { sourcePath }) })
  }
  const total = value !== null && typeof value === 'object' ? (value as Record<string, unknown>).total : undefined
  return { items, total: Math.max(asCount(total), items.length) }
}

/**
 * Read-only native knowledge file tree.
 *
 * It only reads the same-origin management API and asks the host to open the
 * selected document inside the existing iframe, so the management app remains
 * the single source of truth for editing, previews and AI actions.
 */
export function KnowledgeFileTree({ apiBase, enabled, onOpenDocument }: KnowledgeFileTreeProps) {
  const [collapsed, setCollapsed] = useState(false)
  const [level, setLevel] = useState<'bases' | 'groups' | 'documents'>('bases')
  const [bases, setBases] = useState<KnowledgeBaseEntry[]>([])
  const [base, setBase] = useState<KnowledgeBaseEntry>()
  const [groups, setGroups] = useState<DocumentGroupEntry[]>([])
  const [group, setGroup] = useState<DocumentGroupEntry>()
  const [documents, setDocuments] = useState<DocumentEntry[]>([])
  const [documentTotal, setDocumentTotal] = useState(0)
  const [activeDocumentId, setActiveDocumentId] = useState<string>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [basesToken, setBasesToken] = useState(0)
  const [groupsToken, setGroupsToken] = useState(0)
  const [documentsToken, setDocumentsToken] = useState(0)
  // Refresh only the current level, so a retry never resets the navigation path.
  const retry = useCallback(() => {
    if (level === 'bases') setBasesToken(value => value + 1)
    else if (level === 'groups') setGroupsToken(value => value + 1)
    else setDocumentsToken(value => value + 1)
  }, [level])
  const baseId = base?.id
  const groupName = group?.name

  useEffect(() => {
    if (!enabled) {
      setLoading(false)
      setError('')
      return
    }
    const controller = new AbortController()
    setLoading(true)
    setError('')
    void (async () => {
      try {
        // Counts are best-effort: a stats failure must never hide the bases.
        const [basesValue, statsValue] = await Promise.all([
          requestJson(apiBase, 'knowledge-bases', controller.signal),
          requestJson(apiBase, 'documents/stats', controller.signal).catch(() => undefined),
        ])
        if (controller.signal.aborted) return
        const counts = normalizeStats(statsValue)
        setBases(normalizeBases(basesValue).map(entry => ({ ...entry, count: counts.get(entry.id) ?? 0 })))
        setBase(undefined)
        setGroups([])
        setGroup(undefined)
        setDocuments([])
        setDocumentTotal(0)
        setLevel('bases')
      } catch (failure) {
        if (!controller.signal.aborted) setError(errorMessage(failure))
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    })()
    return () => { controller.abort() }
  }, [apiBase, enabled, basesToken])

  useEffect(() => {
    if (!enabled || baseId === undefined || level !== 'groups') return
    const controller = new AbortController()
    setLoading(true)
    setError('')
    void (async () => {
      try {
        const value = await requestJson(apiBase, `document-groups?knowledgeBaseId=${encodeURIComponent(baseId)}`, controller.signal)
        if (controller.signal.aborted) return
        setGroups(normalizeGroups(value))
      } catch (failure) {
        if (!controller.signal.aborted) setError(errorMessage(failure))
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    })()
    return () => { controller.abort() }
  }, [apiBase, baseId, enabled, level, groupsToken])

  useEffect(() => {
    if (!enabled || baseId === undefined || groupName === undefined || level !== 'documents') return
    const controller = new AbortController()
    setLoading(true)
    setError('')
    void (async () => {
      try {
        const value = await requestJson(
          apiBase,
          `documents?index=1&knowledgeBaseId=${encodeURIComponent(baseId)}&group=${encodeURIComponent(groupName)}&limit=${DOCUMENT_PAGE_LIMIT}`,
          controller.signal,
        )
        if (controller.signal.aborted) return
        const page = normalizeDocuments(value)
        setDocuments(page.items)
        setDocumentTotal(page.total)
      } catch (failure) {
        if (!controller.signal.aborted) setError(errorMessage(failure))
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    })()
    return () => { controller.abort() }
  }, [apiBase, baseId, enabled, groupName, level, documentsToken])

  const enterBase = useCallback((entry: KnowledgeBaseEntry) => {
    setLoading(false)
    setBase(entry)
    setGroup(undefined)
    setDocuments([])
    setDocumentTotal(0)
    setActiveDocumentId(undefined)
    setError('')
    setLevel('groups')
  }, [])

  const enterGroup = useCallback((entry: DocumentGroupEntry) => {
    setLoading(false)
    setGroup(entry)
    setDocuments([])
    setDocumentTotal(0)
    setActiveDocumentId(undefined)
    setError('')
    setLevel('documents')
  }, [])

  const leaveBase = useCallback(() => {
    setLoading(false)
    setBase(undefined)
    setGroups([])
    setGroup(undefined)
    setDocuments([])
    setDocumentTotal(0)
    setActiveDocumentId(undefined)
    setError('')
    setLevel('bases')
  }, [])

  const leaveGroup = useCallback(() => {
    setLoading(false)
    setGroup(undefined)
    setDocuments([])
    setDocumentTotal(0)
    setActiveDocumentId(undefined)
    setError('')
    setLevel('groups')
  }, [])

  const openDocument = useCallback((entry: DocumentEntry) => {
    setActiveDocumentId(entry.id)
    onOpenDocument(entry.sourcePath === undefined ? { id: entry.id } : { id: entry.id, sourcePath: entry.sourcePath })
  }, [onOpenDocument])

  if (collapsed) {
    return (
      <aside className="dsh-knowledge-file-tree is-collapsed" data-native-file-tree="true" aria-label="知识文件树">
        <button
          type="button"
          className="dsh-knowledge-file-tree-toggle"
          aria-expanded={false}
          aria-label="展开知识文件树"
          title="展开知识文件树"
          onClick={() => setCollapsed(false)}
        >
          <span aria-hidden="true">▸</span>
          <span className="dsh-knowledge-file-tree-rail" aria-hidden="true">文件</span>
        </button>
      </aside>
    )
  }

  const emptyMessage = disabledMessage(enabled)
  return (
    <aside className="dsh-knowledge-file-tree" data-native-file-tree="true" aria-label="知识文件树">
      <header className="dsh-knowledge-file-tree-head">
        <button
          type="button"
          className="dsh-knowledge-file-tree-toggle"
          aria-expanded={true}
          aria-label="收起知识文件树"
          title="收起知识文件树"
          onClick={() => setCollapsed(true)}
        >
          <span aria-hidden="true">▾</span>
        </button>
        <strong className="dsh-knowledge-file-tree-title">文件</strong>
        <button
          type="button"
          className="dsh-knowledge-file-tree-refresh"
          disabled={!enabled || loading}
          aria-label="刷新文件树"
          title="刷新文件树"
          onClick={retry}
        >⟳</button>
      </header>
      <nav className="dsh-knowledge-file-tree-crumbs" aria-label="文件目录">
        <button type="button" className={level === 'bases' ? 'is-active' : ''} onClick={leaveBase}>全部</button>
        {base !== undefined && <span aria-hidden="true">/</span>}
        {base !== undefined && <button type="button" className={level === 'groups' ? 'is-active' : ''} title={base.name} onClick={leaveGroup}>{base.name}</button>}
        {group !== undefined && <span aria-hidden="true">/</span>}
        {group !== undefined && <span className="dsh-knowledge-file-tree-crumb-current" title={group.label}>{group.label}</span>}
      </nav>
      <div className="dsh-knowledge-file-tree-body">
        {error.length > 0
          ? <div className="dsh-knowledge-file-tree-error" role="alert">
            <p>{error}</p>
            <button type="button" onClick={retry}>重试</button>
          </div>
          : emptyMessage !== undefined
            ? <p className="dsh-knowledge-file-tree-hint" role="status">{emptyMessage}</p>
            : loading && isEmptyLevel(level, bases, groups, documents)
              ? <p className="dsh-knowledge-file-tree-hint" role="status">正在读取…</p>
              : <>
                {level === 'bases' && (bases.length === 0
                  ? <p className="dsh-knowledge-file-tree-hint">还没有知识库。</p>
                  : <ul className="dsh-knowledge-file-tree-list">
                    {bases.map(entry => <li key={entry.id}>
                      <button type="button" className="dsh-knowledge-file-tree-row" title={entry.name} onClick={() => enterBase(entry)}>
                        <span className="dsh-knowledge-file-tree-row-glyph" aria-hidden="true">▤</span>
                        <span className="dsh-knowledge-file-tree-row-label">{entry.name}</span>
                        <span className="dsh-knowledge-file-tree-row-count">{entry.count}</span>
                      </button>
                    </li>)}
                  </ul>)}
                {level === 'groups' && (groups.length === 0
                  ? <p className="dsh-knowledge-file-tree-hint">这个知识库还没有分组。</p>
                  : <ul className="dsh-knowledge-file-tree-list">
                    {groups.map(entry => <li key={`${entry.name}\u0000${entry.label}`}>
                      <button type="button" className="dsh-knowledge-file-tree-row" title={entry.label} onClick={() => enterGroup(entry)}>
                        <span className="dsh-knowledge-file-tree-row-glyph" aria-hidden="true">▸</span>
                        <span className="dsh-knowledge-file-tree-row-label">{entry.label}</span>
                        <span className="dsh-knowledge-file-tree-row-count">{entry.count}</span>
                      </button>
                    </li>)}
                  </ul>)}
                {level === 'documents' && (documents.length === 0
                  ? <p className="dsh-knowledge-file-tree-hint">这个目录没有文档。</p>
                  : <>
                    <ul className="dsh-knowledge-file-tree-list">
                      {documents.map(entry => <li key={entry.id}>
                        <button
                          type="button"
                          className={`dsh-knowledge-file-tree-row${activeDocumentId === entry.id ? ' is-active' : ''}`}
                          aria-current={activeDocumentId === entry.id ? 'page' : undefined}
                          title={entry.sourcePath === undefined ? entry.title : `${entry.title}\n${entry.sourcePath}`}
                          onClick={() => openDocument(entry)}
                        >
                          <span className="dsh-knowledge-file-tree-row-label">{entry.title}</span>
                        </button>
                      </li>)}
                    </ul>
                    {documentTotal > documents.length && <p className="dsh-knowledge-file-tree-foot">仅显示前 {documents.length} 篇，共 {documentTotal} 篇</p>}
                  </>)}
              </>}
      </div>
    </aside>
  )
}

function disabledMessage(enabled: boolean): string | undefined {
  return enabled ? undefined : '知识库连接后显示文件。'
}

function isEmptyLevel(
  level: 'bases' | 'groups' | 'documents',
  bases: readonly KnowledgeBaseEntry[],
  groups: readonly DocumentGroupEntry[],
  documents: readonly DocumentEntry[],
): boolean {
  if (level === 'bases') return bases.length === 0
  if (level === 'groups') return groups.length === 0
  return documents.length === 0
}
