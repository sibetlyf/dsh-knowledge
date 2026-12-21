import type { InputTriggerSource } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import { withBrowserBasePath } from './base-path.js'

export const KB_DOCUMENT_MENTION_SOURCE = 'knowledge-documents'
const PATH = '/knowledge-control/v1/activity/document-mentions'

interface KbDocumentMention {
  id: string
  title: string
  knowledgeBaseId: string
  baseName: string
  sessionId: string
  sourceKey: string
}

interface KbDocumentMentionItem {
  id: string
  title: string
  knowledgeBaseId: string
  baseName: string
  group?: string
  relPath?: string
}

function escapeMarkdownLabel(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('[', '\\[').replaceAll(']', '\\]')
}

export function kbDocumentMentionMarkdown(doc: Pick<KbDocumentMention, 'id' | 'title'>): string {
  return `@[${escapeMarkdownLabel(doc.title)}](knowledge://${encodeURIComponent(doc.id)})`
}

/**
 * 主会话的 @ 知识库文件来源：候选来自资料库文档索引，选中后插入引用 chip；
 * 提交消息时 codec.serialize 把选中文件展开为带 ID 的只读参考内容。
 */
export function createKbDocumentMentionSource(
  openDocument: (documentId: string, knowledgeBaseId: string) => void,
  request: typeof fetch = fetch,
): InputTriggerSource {
  async function read(path: string, signal: AbortSignal): Promise<unknown> {
    const response = await request(withBrowserBasePath(path), {
      credentials: 'include',
      cache: 'no-store',
      signal,
      headers: { accept: 'application/json', 'x-dsh-knowledge-client': 'conversation-web' },
    })
    const body: unknown = await response.json().catch(() => undefined)
    if (!response.ok) throw new Error(isObject(body) && typeof body.error === 'string' ? body.error : `知识库文件引用请求失败（HTTP ${response.status}）`)
    signal.throwIfAborted()
    return body
  }
  return {
    trigger: '@',
    name: KB_DOCUMENT_MENTION_SOURCE,
    order: 21,
    showGroupTitle: false,
    async candidates(session, { query, quoted, drilled, signal }) {
      if (quoted || drilled || query.length > 255) return []
      // 宿主会在查询变化时 abort 上一请求；短暂去抖，避免每次按键都查索引。
      await pause(120, signal)
      const params = new URLSearchParams({ sessionId: session.sessionId, q: query.trim() })
      const body = await read(`${PATH}?${params}`, signal)
      if (!isObject(body) || typeof body.sourceKey !== 'string' || !Array.isArray(body.items)) {
        throw new Error('知识库文件搜索返回了无效数据。')
      }
      const sourceKey = body.sourceKey
      if (!/^[a-f0-9]{64}$/u.test(sourceKey)) throw new Error('知识库文件搜索返回了无效的来源标识。')
      return body.items.slice(0, 20).flatMap((raw: unknown) => {
        if (!isObject(raw) || typeof raw.id !== 'string' || raw.id.length === 0 || raw.id.length > 128
          || typeof raw.title !== 'string' || raw.title.length === 0 || raw.title.length > 255
          || typeof raw.knowledgeBaseId !== 'string' || raw.knowledgeBaseId.length === 0
          || typeof raw.baseName !== 'string' || raw.baseName.length === 0) return []
        const item: KbDocumentMentionItem = {
          id: raw.id,
          title: raw.title,
          knowledgeBaseId: raw.knowledgeBaseId,
          baseName: raw.baseName,
          ...(typeof raw.group === 'string' && raw.group.length > 0 ? { group: raw.group } : {}),
          ...(typeof raw.relPath === 'string' && raw.relPath.length > 0 ? { relPath: raw.relPath } : {}),
        }
        const mention: KbDocumentMention = {
          id: item.id, title: item.title, knowledgeBaseId: item.knowledgeBaseId, baseName: item.baseName,
          sessionId: session.sessionId, sourceKey,
        }
        return [{
          name: item.title,
          label: item.title,
          icon: 'file' as const,
          section: '知识库文件',
          description: `${item.baseName}${item.group ? ` / ${item.group}` : ''}`,
          ...(item.relPath === undefined ? {} : { hint: item.relPath }),
          value: JSON.stringify(mention),
        }]
      })
    },
    onPick({ candidate, session, action }) {
      if (action !== 'pick') return undefined
      const mention = parseMention(candidate.value)
      if (!mention || mention.sessionId !== session.sessionId) return undefined
      return { insert: {
        source: KB_DOCUMENT_MENTION_SOURCE,
        ref: candidate.value!,
        label: mention.title,
        appearance: 'file',
        clipboardText: kbDocumentMentionMarkdown(mention),
      } }
    },
    openReference(session, { ref }) {
      const mention = parseMention(ref)
      if (!mention || mention.sessionId !== session.sessionId) return false
      openDocument(mention.id, mention.knowledgeBaseId)
      return true
    },
    codec: {
      clipboardText(ref) {
        const mention = parseMention(ref)
        if (!mention) throw new Error('知识库文件引用无效，请重新选择。')
        return kbDocumentMentionMarkdown(mention)
      },
      async serialize(ref, signal) {
        const mention = parseMention(ref)
        if (!mention) throw new Error('知识库文件引用无效，请重新选择。')
        const params = new URLSearchParams({ sessionId: mention.sessionId, sourceKey: mention.sourceKey })
        const body = await read(`${PATH}/${encodeURIComponent(mention.id)}?${params}`, signal)
        if (!isObject(body) || typeof body.text !== 'string') throw new Error('知识库文件引用返回了无效数据。')
        return body.text
      },
    },
  }
}

function parseMention(raw: string | undefined): KbDocumentMention | undefined {
  if (!raw || raw.length > 8192) return undefined
  try {
    const value: unknown = JSON.parse(raw)
    if (isObject(value)
      && typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 128
      && typeof value.title === 'string' && value.title.length > 0 && value.title.length <= 255
      && typeof value.knowledgeBaseId === 'string' && value.knowledgeBaseId.length > 0
      && typeof value.baseName === 'string' && value.baseName.length > 0
      && typeof value.sessionId === 'string' && value.sessionId.length > 0
      && typeof value.sourceKey === 'string' && /^[a-f0-9]{64}$/u.test(value.sourceKey)) {
      return value as unknown as KbDocumentMention
    }
  } catch { /* 无效的剪贴板/草稿负载：绝不猜测其它文件 */ }
  return undefined
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = (): void => { clearTimeout(timer); reject(signal.reason) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, ms)
    signal.addEventListener('abort', abort, { once: true })
  })
}
