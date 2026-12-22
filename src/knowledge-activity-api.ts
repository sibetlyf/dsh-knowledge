import type {
  KnowledgeDocument,
  KnowledgeDocumentIndexResult,
  ResolvedKnowledgeMount,
} from './domain.js'
import type { NoteNode } from './notes/domain.js'

export interface KnowledgeActivityNoteContent {
  node: NoteNode
  content: string
}

export interface ActivityDagNode {
  sessionId: string
  nodeId: string
  turn: number
  step: number
  nodeKind: string
  label: string
  refId?: string
  meta?: Record<string, unknown>
  createdAt: string
}

export interface ActivityDagEdge {
  sessionId: string
  fromNodeId: string
  toNodeId: string
  relation: string
  turn: number
  createdAt: string
}

export interface ActivitySessionDag {
  sessionId: string
  supported: boolean
  nodes: ActivityDagNode[]
  edges: ActivityDagEdge[]
  summary?: {
    nodeCount: number
    edgeCount: number
    scenes: string[]
    experts: string[]
    memories: number
    wikis: number
    documents: number
    skills: number
  }
}

import { withBrowserBasePath } from './base-path.js'
import { CLIENT_VERSION_HEADER, PLUGIN_VERSION, VERSION_HEADER, isVersionMismatch, restartHostHint } from './plugin-version.js'
import type { RetrievalSnapshot } from './knowledge-retrieval.js'

const API_PREFIX = '/knowledge-control/v1/activity'
const CLIENT_HEADER = 'conversation-web'

export async function loadMountedKnowledge(
  sessionId: string,
  projectId: string | undefined,
  signal?: AbortSignal,
): Promise<ResolvedKnowledgeMount[]> {
  const params = new URLSearchParams({ sessionId })
  if (projectId !== undefined) params.set('projectId', projectId)
  const value = await request(`mounts?${params}`, signal)
  if (!Array.isArray(value)) throw new Error('知识库挂载接口返回了无效数据。')
  return value.filter(isResolvedMount)
}

export async function loadKnowledgeDocumentIndex(input: {
  sessionId: string
  projectId?: string
  knowledgeBaseIds: string[]
  query?: string
  cursor?: string
  signal?: AbortSignal
}): Promise<KnowledgeDocumentIndexResult> {
  const params = new URLSearchParams({ sessionId: input.sessionId, limit: '60' })
  if (input.projectId !== undefined) params.set('projectId', input.projectId)
  for (const id of input.knowledgeBaseIds) params.append('knowledgeBaseId', id)
  if (input.query?.trim()) params.set('q', input.query.trim())
  if (input.cursor !== undefined) params.set('cursor', input.cursor)
  const value = await request(`documents?${params}`, input.signal)
  if (!isDocumentIndex(value)) throw new Error('知识文档目录返回了无效数据。')
  return value
}

export async function loadNoteIndex(input: {
  sessionId: string
  projectId?: string
  parentId?: string | null
  query?: string
  signal?: AbortSignal
}): Promise<NoteNode[]> {
  const params = new URLSearchParams({ sessionId: input.sessionId, limit: '200' })
  if (input.projectId !== undefined) params.set('projectId', input.projectId)
  if (input.query?.trim()) params.set('q', input.query.trim())
  else if (input.parentId !== undefined && input.parentId !== null) params.set('parentId', input.parentId)
  const value = await request(`notes?${params}`, input.signal)
  if (!Array.isArray(value) || !value.every(isNoteNode)) throw new Error('笔记目录返回了无效数据。')
  return value
}

export async function loadNoteContent(input: {
  id: string
  sessionId: string
  projectId?: string
  signal?: AbortSignal
}): Promise<KnowledgeActivityNoteContent> {
  const params = new URLSearchParams({ sessionId: input.sessionId })
  if (input.projectId !== undefined) params.set('projectId', input.projectId)
  const value = await request(`notes/${encodeURIComponent(input.id)}/content?${params}`, input.signal)
  if (!isRecord(value) || !isNoteNode(value.node) || typeof value.content !== 'string') {
    throw new Error('笔记正文接口返回了无效数据。')
  }
  return value as unknown as KnowledgeActivityNoteContent
}

export async function loadKnowledgeDocument(input: {
  id: string
  sessionId: string
  projectId?: string
  signal?: AbortSignal
}): Promise<KnowledgeDocument> {
  const params = new URLSearchParams({ sessionId: input.sessionId })
  if (input.projectId !== undefined) params.set('projectId', input.projectId)
  const value = await request(`documents/${encodeURIComponent(input.id)}?${params}`, input.signal)
  if (!isDocument(value)) throw new Error('知识文档接口返回了无效数据。')
  return value
}

export async function loadSessionKnowledgeDag(
  sessionId: string,
  signal?: AbortSignal,
): Promise<ActivitySessionDag> {
  const params = new URLSearchParams({ sessionId })
  const value = await request(`dag?${params}`, signal)
  if (!isRecord(value) || !Array.isArray(value.nodes) || !Array.isArray(value.edges)) {
    throw new Error('会话调用链 DAG 接口返回了无效数据。')
  }
  return value as unknown as ActivitySessionDag
}

export interface SessionRetrievalPayload {
  sessionId: string
  supported: boolean
  snapshot: RetrievalSnapshot | null
}

/** 读取当前会话最近一次成功检索的引用与关系快照。 */
export async function loadSessionRetrieval(
  sessionId: string,
  signal?: AbortSignal,
  turn?: number,
): Promise<SessionRetrievalPayload> {
  const params = new URLSearchParams({ sessionId })
  if (turn !== undefined) params.set('turn', String(turn))
  const value = await request(`retrieval?${params}`, signal)
  if (!isRecord(value) || typeof value.sessionId !== 'string') {
    throw new Error('会话检索引用接口返回了无效数据。')
  }
  return value as unknown as SessionRetrievalPayload
}

export interface ActivityReferenceContent {
  kind: 'wiki' | 'document'
  id: string
  title: string
  content: string
  relPath?: string
  summary?: string
  slug?: string
  group?: string
  knowledgeBaseId?: string
  updatedAt?: string
}

/** 读取引用卡片指向的知识文档 / Wiki 页面，用于在会话侧栏只读预览。 */
export async function loadActivityReference(
  sessionId: string,
  kind: 'wiki' | 'document',
  id: string,
  signal?: AbortSignal,
): Promise<ActivityReferenceContent> {
  const params = new URLSearchParams({ sessionId, kind, id })
  const value = await request(`reference?${params}`, signal)
  if (!isRecord(value) || typeof value.title !== 'string' || typeof value.content !== 'string') {
    throw new Error('引用预览接口返回了无效数据。')
  }
  return value as unknown as ActivityReferenceContent
}

export interface ActivityWikiTask {
  id: string
  kind?: string
  title: string
  progress?: number
  status?: string
  detail?: string
  error?: string
}

/** 读取当前 Host 的后台任务列表（会话侧栏只显示 wiki-build 进度）。 */
export async function loadActivityWikiTasks(
  sessionId: string,
  signal?: AbortSignal,
): Promise<ActivityWikiTask[]> {
  const params = new URLSearchParams({ sessionId })
  const value = await request(`tasks?${params}`, signal)
  if (!isRecord(value) || !Array.isArray(value.tasks)) return []
  return (value.tasks as unknown[]).filter((task): task is ActivityWikiTask =>
    isRecord(task) && task.kind === 'wiki-build' && typeof task.id === 'string' && typeof task.title === 'string')
}

export interface ActivityVersionInfo {
  version: string
  mismatch: boolean
}

/** Handshake with the Host without throwing: mismatch is reported to the caller for a UI banner. */
export async function loadActivityVersion(signal?: AbortSignal): Promise<ActivityVersionInfo | undefined> {
  try {
    const response = await fetch(withBrowserBasePath(`${API_PREFIX}/version`), {
      headers: { accept: 'application/json', 'x-dsh-knowledge-client': CLIENT_HEADER, [CLIENT_VERSION_HEADER]: PLUGIN_VERSION },
      ...signal === undefined ? {} : { signal },
    })
    const body = await response.json().catch(() => undefined) as unknown
    if (!response.ok || !isRecord(body) || typeof body.version !== 'string') return undefined
    return { version: body.version, mismatch: isVersionMismatch(body.version) }
  } catch {
    return undefined
  }
}

async function request(path: string, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(withBrowserBasePath(`${API_PREFIX}/${path}`), {
    headers: { accept: 'application/json', 'x-dsh-knowledge-client': CLIENT_HEADER, [CLIENT_VERSION_HEADER]: PLUGIN_VERSION },
    ...signal === undefined ? {} : { signal },
  })
  const body = await response.json().catch(() => undefined) as unknown
  if (!response.ok) {
    const message = isRecord(body) && typeof body.error === 'string'
      ? body.error
      : `知识库接口返回 HTTP ${response.status}`
    const serverVersion = response.headers.get(VERSION_HEADER)
    if (response.status === 404 && (message.includes('接口不存在') || isVersionMismatch(serverVersion))) {
      throw new Error(restartHostHint(PLUGIN_VERSION, serverVersion))
    }
    throw new Error(message)
  }
  return body
}

function isResolvedMount(value: unknown): value is ResolvedKnowledgeMount {
  return isRecord(value)
    && typeof value.knowledgeBaseId === 'string'
    && typeof value.enabled === 'boolean'
    && isRecord(value.base)
    && typeof value.base.id === 'string'
    && typeof value.base.name === 'string'
}

function isDocumentIndex(value: unknown): value is KnowledgeDocumentIndexResult {
  return isRecord(value)
    && Array.isArray(value.items)
    && value.items.every(isDocumentSummary)
    && Number.isInteger(value.total)
    && (value.nextCursor === undefined || typeof value.nextCursor === 'string')
}

function isDocumentSummary(value: unknown): boolean {
  return isRecord(value)
    && typeof value.id === 'string'
    && typeof value.knowledgeBaseId === 'string'
    && typeof value.relPath === 'string'
    && typeof value.title === 'string'
    && typeof value.updatedAt === 'string'
    && (value.documentState === 'open' || value.documentState === 'resolved' || value.documentState === 'complete')
}

function isDocument(value: unknown): value is KnowledgeDocument {
  return isDocumentSummary(value) && isRecord(value) && typeof value.content === 'string'
}

function isNoteNode(value: unknown): value is NoteNode {
  return isRecord(value)
    && typeof value.id === 'string'
    && (value.parentId === null || typeof value.parentId === 'string')
    && (value.kind === 'folder' || value.kind === 'document' || value.kind === 'file')
    && typeof value.name === 'string'
    && (value.mediaType === null || typeof value.mediaType === 'string')
    && typeof value.editable === 'boolean'
    && typeof value.size === 'number'
    && typeof value.version === 'number'
    && typeof value.updatedAt === 'string'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
