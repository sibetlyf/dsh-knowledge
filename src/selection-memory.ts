/**
 * Persist a selection from the main conversation into the knowledge base.
 *
 * A small floating chip appears next to the selection; clicking it writes the
 * text as a knowledge document through the same management API the library
 * uses, so it is immediately searchable as durable memory.
 */
import { withBrowserBasePath } from './base-path.js'

const API = '/knowledge-local/v1'
const HEADERS = { 'x-dsh-knowledge-client': 'management-web', 'content-type': 'application/json', accept: 'application/json' }

/** Current conversation identity, refreshed by an always-mounted conversation component. */
let memorySession: { sessionId?: string; turn?: number } = {}

export function setMemorySession(sessionId: string | undefined, turn?: number): void {
  memorySession = { ...(sessionId === undefined ? {} : { sessionId }), ...(turn === undefined ? {} : { turn }) }
}

function firstTitle(text: string): string {
  const line = text.split('\n').find(item => item.trim().length > 0)?.trim() ?? '对话片段'
  return line.length > 48 ? `${line.slice(0, 48)}…` : line
}

export function installSelectionMemory(): () => void {
  let chip: HTMLDivElement | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  const hide = (): void => {
    if (chip !== undefined) { chip.remove(); chip = undefined }
  }

  const show = (): void => {
    const selection = window.getSelection()
    const text = selection?.toString().trim() ?? ''
    if (text.length < 2 || text.length > 12_000) { hide(); return }
    const anchor = selection?.anchorNode
    if (anchor !== null && anchor !== undefined && anchor.nodeType === Node.ELEMENT_NODE) {
      const element = anchor as Element
      if (element.closest('.dsh-knowledge-workspace') !== null) { hide(); return }
    }
    const rect = selection?.rangeCount === 0 || selection === null ? undefined : selection.getRangeAt(0).getBoundingClientRect()
    if (rect === undefined || rect.width === 0) { hide(); return }
    if (chip === undefined) {
      chip = document.createElement('div')
      chip.className = 'dsh-knowledge-memory-chip'
      chip.setAttribute('role', 'button')
      chip.tabIndex = 0
      chip.textContent = '★ 收藏'
      chip.addEventListener('mousedown', event => {
        event.preventDefault()
        void persist(text)
      })
      chip.addEventListener('keydown', event => {
        if (event.key === 'Enter') { event.preventDefault(); void persist(text) }
      })
      document.body.append(chip)
    }
    chip.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 120))}px`
    chip.style.top = `${Math.max(8, rect.bottom + 6)}px`
  }

  const persist = async (text: string): Promise<void> => {
    hide()
    try {
      const baseId = await ensureBase()
      const trace = memorySession.sessionId === undefined
        ? `trace:${new Date().toISOString()}`
        : `trace:session:${memorySession.sessionId}`
      const response = await fetch(withBrowserBasePath(`${API}/entries`), {
        method: 'POST',
        credentials: 'include',
        headers: HEADERS,
        body: JSON.stringify({ draft: { title: firstTitle(text), body: text, group: '对话收藏', knowledgeBaseId: baseId, type: 'fact', scope: { kind: 'global' }, confidence: 0.9, tags: ['我的收藏', '对话收藏', trace], source: { ...(memorySession.sessionId === undefined ? {} : { sessionId: memorySession.sessionId }), ...(memorySession.turn === undefined ? {} : { turn: memorySession.turn }), evidence: 'explicit' } } }),
      })
      if (!response.ok) {
        const payload = await response.json().catch(() => ({})) as { error?: unknown }
        throw new Error(typeof payload.error === 'string' ? payload.error : `HTTP ${response.status}`)
      }
      toast('已收藏到「我的收藏 / 对话收藏」')
    } catch (error) {
      toast(`存入失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Reuse the dedicated base, creating it on first use. */
  const ensureBase = async (): Promise<string> => {
    const listed = await fetch(withBrowserBasePath(`${API}/knowledge-bases`), { credentials: 'include', headers: HEADERS })
    const bases = listed.ok ? (await listed.json().catch(() => [])) as Array<{ id?: string; name?: string }> : []
    const existing = Array.isArray(bases) ? bases.find(base => base.name === '我的收藏') : undefined
    if (existing?.id !== undefined) return existing.id
    const created = await fetch(withBrowserBasePath(`${API}/knowledge-bases`), {
      method: 'POST',
      credentials: 'include',
      headers: HEADERS,
      body: JSON.stringify({ draft: { name: '我的收藏', description: '用户点击收藏按钮主动保存的对话摘录与重点文档（按 对话收藏 / 文档收藏 分层）。', defaultTags: ['我的收藏'], extractionInstructions: '只收录用户显式收藏的内容，不自动改写。', writebackPolicy: 'conservative' } }),
    })
    if (!created.ok) {
      const payload = await created.json().catch(() => ({})) as { error?: unknown }
      throw new Error(typeof payload.error === 'string' ? payload.error : `创建「我的收藏」失败（HTTP ${created.status}）`)
    }
    const base = await created.json().catch(() => ({})) as { id?: string }
    if (typeof base.id !== 'string' || base.id.length === 0) throw new Error('创建「我的收藏」后未返回标识')
    return base.id
  }

  const toast = (message: string): void => {
    const node = document.createElement('div')
    node.className = 'dsh-knowledge-memory-toast'
    node.textContent = message
    document.body.append(node)
    globalThis.setTimeout(() => node.remove(), 2400)
  }

  const onMouseUp = (): void => {
    if (timer !== undefined) globalThis.clearTimeout(timer)
    timer = globalThis.setTimeout(show, 200)
  }
  const onKeyUp = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') hide()
  }
  const onPointerDown = (event: MouseEvent): void => {
    if (chip !== undefined && event.target instanceof Node && !chip.contains(event.target)) hide()
  }

  document.addEventListener('mouseup', onMouseUp)
  document.addEventListener('keyup', onKeyUp)
  document.addEventListener('mousedown', onPointerDown, true)
  return () => {
    if (timer !== undefined) globalThis.clearTimeout(timer)
    hide()
    document.removeEventListener('mouseup', onMouseUp)
    document.removeEventListener('keyup', onKeyUp)
    document.removeEventListener('mousedown', onPointerDown, true)
  }
}
