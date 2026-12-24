import { BASE_FAVORITES, FOLDER_FAVORITE_CHAT, isAiKnowledgeBaseName } from './default-bases.js'
import { normalizeDraft } from './domain.js'
import type { KnowledgeProvider } from './provider.js'
import type { RuntimeContextLike, ToolDefinitionLike, ToolRunContextLike } from './runtime.js'
import { createKbSearchTools } from './kb-search-tools.js'

const textOutput = {
  schema: { type: 'string' },
  render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
} as const

function asRecord(raw: unknown): Record<string, unknown> {
  return raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : {}
}

/**
 * 极简知识库工具集（只读为主，零嵌套套娃）：
 * - `kb_search(query, limit?)`：后端并发检索 Wiki 结构化页 + 原文 FTS5，自动融合排序返回摘要与可读 ID。
 * - `kb_read(id, maxChars?)`：自动兼容 `wiki:<slug>`、纯 `slug` 或文档 `entryId`，一调即读。
 * - `kb_save(title, content, folder?)`：默认关闭；仅当用户在配置中开启 `allowAgentSave` 时注册。
 */
export function registerMinimalKbTools(
  ctx: RuntimeContextLike,
  provider: KnowledgeProvider,
  options: { allowSave?: boolean; showAiKnowledgeBase?: () => boolean } = {},
): () => void {
  const disposers: Array<() => void> = []

  const searchTools = createKbSearchTools(ctx, provider, options.showAiKnowledgeBase === undefined ? {} : { showAiKnowledgeBase: options.showAiKnowledgeBase })
  for (const tool of searchTools) disposers.push(ctx.tools.register(tool))

  const kbRead: ToolDefinitionLike = {
    name: 'kb_read',
    description: '读取 kb_search 返回的 id 对应正文（Wiki 页面或原始文档）。仅在摘要不足或需要引用原文时调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'kb_search 返回的 id（如 wiki:xxx 或文档 ID），原样传入，不要自行构造。' },
        maxChars: { type: 'integer', description: '最多返回字符数，默认 12000，最大 40000。' },
        offset: { type: 'integer', description: '正文 Unicode 码点起始位置，可使用 kb_search 证据返回的 offset，默认 0。' },
        includeHistory: { type: 'boolean', description: '是否附带该文档的人与 Agent 修改树摘要，默认 false。' },
      },
      required: ['id'],
    },
    output: textOutput,
    isConcurrencySafe: () => true,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      const args = asRecord(raw)
      const id = typeof args.id === 'string' ? args.id.trim() : ''
      if (id.length === 0) throw new Error('id 不能为空')
      const maxChars = typeof args.maxChars === 'number' && Number.isFinite(args.maxChars)
        ? Math.max(500, Math.min(40_000, Math.round(args.maxChars)))
        : 12_000
      const offset = typeof args.offset === 'number' && Number.isFinite(args.offset) ? Math.max(0, Math.trunc(args.offset)) : 0
      const readRange = (text: string): string => {
        const chars = Array.from(text)
        const start = Math.min(offset, chars.length)
        const end = Math.min(start + maxChars, chars.length)
        const excerpt = chars.slice(start, end).join('')
        return `${offset > 0 ? `> 正文范围 ${start}–${end} / ${chars.length}\n\n` : ''}${excerpt}${end < chars.length ? `\n\n…（已截断，共 ${chars.length} 字；下一位置 ${end}）` : ''}`
      }

      const wikiSlug = id.startsWith('wiki:') ? id.slice(5).trim() : id
      const wikiPage = await provider.getWikiPage?.(wikiSlug, exec.signal)
      if (wikiPage !== undefined) {
        const body = readRange(wikiPage.contentMd)
        return `# ${wikiPage.title} (Wiki: ${wikiPage.slug})\n\n${body}`
      }

      const entry = await provider.get(id, exec.signal)
      if (entry !== undefined) {
        const body = readRange(entry.body)
        const folder = entry.group ? ` | 文件夹: ${entry.group}` : ''
        let historyBlock = ''
        if (args.includeHistory === true) {
          const tree = (provider as unknown as { revisionTree?: { listByEntry(eid: string, limit?: number): Array<{ id: string; parentId: string | null; version: number; actor: string; action: string; summary: string; createdAt: string }> } }).revisionTree
          const nodes = tree?.listByEntry(entry.id, 15) ?? []
          if (nodes.length > 0) {
            const lines = nodes.map(n => `- v${n.version} [${n.actor === 'human' ? '人工' : 'Agent'}/${n.action}] ${n.createdAt.slice(0, 16).replace('T', ' ')}：${n.summary}`)
            historyBlock = `\n\n## 修改树（仅记录人与 Agent 修改）\n${lines.join('\n')}`
          }
        }
        return `# ${entry.title}\n> ID: ${entry.id}${folder} | 更新: ${entry.updatedAt}\n\n${body}${historyBlock}`
      }

      return `未找到 ID 为「${id}」的 Wiki 页面或文档。`
    },
  }

  disposers.push(ctx.tools.register(kbRead))

  let saveDisposer: (() => void) | undefined
  const kbSave: ToolDefinitionLike = {
    name: 'kb_save',
    description: '将高价值结论或笔记保存到用户的「我的收藏」知识库。仅在用户明确要求保存时调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string', description: '标题。' },
        content: { type: 'string', description: 'Markdown 正文内容。' },
        folder: { type: 'string', description: '目标文件夹，默认「对话收藏」。' },
      },
      required: ['title', 'content'],
    },
    output: textOutput,
    isConcurrencySafe: () => false,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      const args = asRecord(raw)
      const title = typeof args.title === 'string' ? args.title.trim() : ''
      const content = typeof args.content === 'string' ? args.content.trim() : ''
      const folder = typeof args.folder === 'string' && args.folder.trim() ? args.folder.trim() : FOLDER_FAVORITE_CHAT
      if (!title || !content) throw new Error('title 和 content 不能为空')
      const bases = await provider.listKnowledgeBases(exec.signal)
      let base = bases.find(b => b.name === BASE_FAVORITES)
      if (base === undefined) {
        base = await provider.createKnowledgeBase({
          name: BASE_FAVORITES,
          description: '用户收藏与主动保存的重点内容。',
          defaultTags: ['我的收藏'],
          extractionInstructions: '只收录用户显式保存的内容。',
          writebackPolicy: 'conservative',
        }, exec.signal)
      }
      const created = await provider.create(normalizeDraft({
        knowledgeBaseId: base.id,
        title,
        body: content,
        group: folder,
        type: 'fact',
        tags: ['我的收藏', folder],
        scope: { kind: 'global' },
        confidence: 0.9,
      }), exec.signal)
      const tree = (provider as unknown as { revisionTree?: { record(i: unknown): unknown } }).revisionTree
      tree?.record({
        entryId: created.id,
        version: created.version,
        actor: 'agent',
        action: 'create',
        summary: `Agent 通过 kb_save 保存至「${folder}」`,
        body: created.body,
      })
      return `已保存到「${BASE_FAVORITES} / ${folder}」（ID: ${created.id}）。`
    },
  }

  if (options.allowSave === true) {
    saveDisposer = ctx.tools.register(kbSave)
  }

  return () => {
    saveDisposer?.()
    for (const dispose of disposers) dispose()
  }
}
