import { BASE_FAVORITES, FOLDER_FAVORITE_CHAT, isAiKnowledgeBaseName } from './default-bases.js'
import { normalizeDraft } from './domain.js'
import type { KnowledgeProvider } from './provider.js'
import type { RuntimeContextLike, ToolDefinitionLike, ToolRunContextLike } from './runtime.js'
import { passesTermCooccurrence } from './wiki/search.js'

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

  const kbSearch: ToolDefinitionLike = {
    name: 'kb_search',
    description: '检索用户资料库（上传文件、PDF/Office/OCR、论文、会议纪要、网页剪藏、在线文档、收藏、历史会话文件与结构化 Wiki）。当用户查找某份文档、资料、之前保存的文件或历史结论时，先用此工具查资料库（未命中再回退查本地目录）。不确定库里有哪些文件时，传 query="目录" 查看资料库与文件总览。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '检索关键词、文件名或问题；传「目录」可查看全部资料库与最近文件列表。' },
        limit: { type: 'integer', description: '返回条数，默认 5，最大 10。' },
      },
      required: ['query'],
    },
    output: textOutput,
    isConcurrencySafe: () => true,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<string> {
      const args = asRecord(raw)
      const query = typeof args.query === 'string' ? args.query.trim() : ''
      if (query.length === 0) throw new Error('query 不能为空')
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit)
        ? Math.max(1, Math.min(10, Math.round(args.limit)))
        : 5

      const bases = (await provider.listKnowledgeBases(exec.signal)).filter(b => b.status === 'active')
      const baseNameById = new Map(bases.map(b => [b.id, b.name]))

      // 总览模式：返回资料库目录 + 最近文件清单，避免模型为“看有哪些文件”去调 bash
      if (/^(?:index|目录|总览|list|文件列表|全部文件)$/iu.test(query)) {
        const lines = ['## 知识库目录']
        // 「AI 知识库」默认对用户隐藏；仅在设置里明确开启展示时出现在目录里（仍可被检索命中）。
        const shownBases = bases.filter(base => options.showAiKnowledgeBase?.() === true || !isAiKnowledgeBaseName(base.name))
        for (const base of shownBases) {
          const wikiCount = provider.listWikiPages?.(base.id)?.length ?? 0
          lines.push(`- **${base.name}**（${wikiCount} 页 Wiki）${base.description ? `：${base.description.slice(0, 60)}` : ''}`)
        }
        const recent = await provider.list({ status: 'active', limit: 25 }, exec.signal).catch(() => ({ items: [] }))
        const visibleDocs = recent.items.filter(item => {
          const kbName = baseNameById.get(item.knowledgeBaseId) ?? ''
          return options.showAiKnowledgeBase?.() === true || !isAiKnowledgeBaseName(kbName)
        })
        if (visibleDocs.length > 0) {
          lines.push('', `## 最近文档列表（展示 ${visibleDocs.length} 篇，可直接用 kb_read 读取）`)
          for (const entry of visibleDocs.slice(0, 25)) {
            const kbName = baseNameById.get(entry.knowledgeBaseId) ?? entry.knowledgeBaseId
            const folder = entry.group ? ` / ${entry.group}` : ''
            lines.push(`- **${entry.title}** | id: \`${entry.id}\` | 位置: ${kbName}${folder}`)
          }
        }
        const wikiIndex = provider.wikiIndexMarkdown?.()
        if (wikiIndex) {
          lines.push('', '## Wiki 索引节选', wikiIndex.slice(0, 1800))
        }
        return lines.join('\n')
      }

      const [wikiHits, rawDocHits] = await Promise.all([
        provider.searchWiki
          ? provider.searchWiki(query, { kbIds: bases.map(b => b.id), limit: Math.min(limit, 5) }, exec.signal).catch(() => [])
          : Promise.resolve([]),
        provider.search({ text: query, includePassage: true, limit }, exec.signal).catch(() => []),
      ])

      // 过滤掉仅撞了单个年份/泛词的低相关文档命中，避免噪音误导模型
      const docHits = rawDocHits.filter(hit => {
        const hay = `${hit.entry.title}\n${hit.entry.group ?? ''}\n${hit.entry.tags.join(' ')}\n${hit.passage?.text ?? ''}\n${hit.entry.body.slice(0, 4000)}`
        return passesTermCooccurrence(query, hay)
      })
      if (docHits.length < limit) {
        const seenIds = new Set(docHits.map(h => h.entry.id))
        const tokens = query.toLowerCase().split(/\s+/u).filter(t => t.length >= 2)
        if (tokens.length > 0) {
          const allRecent = await provider.list({ status: 'active', limit: 200 }, exec.signal).catch(() => ({ items: [] }))
          for (const entry of allRecent.items) {
            if (seenIds.has(entry.id)) continue
            const hay = `${entry.title} ${entry.group ?? ''} ${entry.tags.join(' ')}`.toLowerCase()
            if (tokens.every(tok => hay.includes(tok))) {
              docHits.push({ entry, score: 0.5 } as typeof docHits[number])
              seenIds.add(entry.id)
              if (docHits.length >= limit) break
            }
          }
        }
      }

      const sections: string[] = []
      if (wikiHits.length > 0) {
        sections.push('## Wiki 结构化命中（可直接用 kb_read 读取）')
        for (const hit of wikiHits) {
          const kbName = baseNameById.get(hit.kbId) ?? hit.kbId
          const summary = (hit.summary || hit.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 220)
          sections.push(`- **${hit.title}** | id: \`wiki:${hit.slug}\` | 库: ${kbName}\n  ${summary}`)
        }
      }

      if (docHits.length > 0) {
        sections.push('## 原始文档命中（可直接用 kb_read 读取）')
        for (const hit of docHits.slice(0, limit)) {
          const entry = hit.entry
          const kbName = baseNameById.get(entry.knowledgeBaseId) ?? entry.knowledgeBaseId
          const folder = entry.group ? ` / ${entry.group}` : ''
          const snippet = (hit.passage?.text || entry.body.slice(0, 200)).replace(/\s+/g, ' ').trim().slice(0, 220)
          sections.push(`- **${entry.title}** | id: \`${entry.id}\` | 位置: ${kbName}${folder}\n  ${snippet}`)
        }
      }

      if (sections.length === 0) {
        return `未在知识库中找到与「${query}」相关的内容。`
      }
      return sections.join('\n\n')
    },
  }

  const kbRead: ToolDefinitionLike = {
    name: 'kb_read',
    description: '读取 kb_search 返回的 id 对应正文（Wiki 页面或原始文档）。仅在摘要不足或需要引用原文时调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'kb_search 返回的 id（如 wiki:xxx 或文档 ID），原样传入，不要自行构造。' },
        maxChars: { type: 'integer', description: '最多返回字符数，默认 12000，最大 40000。' },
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

      const wikiSlug = id.startsWith('wiki:') ? id.slice(5).trim() : id
      const wikiPage = await provider.getWikiPage?.(wikiSlug, exec.signal)
      if (wikiPage !== undefined) {
        const body = wikiPage.contentMd.length > maxChars
          ? `${wikiPage.contentMd.slice(0, maxChars)}\n\n…（已截断，共 ${wikiPage.contentMd.length} 字）`
          : wikiPage.contentMd
        return `# ${wikiPage.title} (Wiki: ${wikiPage.slug})\n\n${body}`
      }

      const entry = await provider.get(id, exec.signal)
      if (entry !== undefined) {
        const body = entry.body.length > maxChars
          ? `${entry.body.slice(0, maxChars)}\n\n…（已截断，共 ${entry.body.length} 字）`
          : entry.body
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

  disposers.push(ctx.tools.register(kbSearch))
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
