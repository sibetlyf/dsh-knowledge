/**
 * 文档读写与 AI 改写的 HTTP 接口（供 Web 控制台的"文件"工作区使用）。
 *
 * 设计要点：
 *  · 写入只有一个入口（provider.update + expectedVersion），版本不符返回 409；
 *  · AI 只**出提案**，不改盘；用户确认后再走同一个 PUT，避免两套写路径；
 *  · 改写必须给出选区（target），否则拒绝——不整篇重写用户文档。
 */
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { extname } from 'node:path'
import type { LocalKnowledgeProvider } from '../local-provider.js'
import type { ExternalDocConnectorManager } from '../connectors.js'
import { ExternalConnectorNotReadyError } from '../connectors.js'
import { applyDocEdits, summarizeDiff } from './anchored-edit.js'
import type { LlmLike } from '../runtime.js'

export interface DocsHttpDeps {
  provider: LocalKnowledgeProvider
  llm: LlmLike
  fallbackRoute?: { provider: string; model: string }
  onDelta?: (text: string) => void
  connectors?: ExternalDocConnectorManager
}

export interface DocsHttpResult {
  status: number
  body: unknown
}

function ok(body: unknown): DocsHttpResult {
  return { status: 200, body }
}

function fail(status: number, message: string): DocsHttpResult {
  return { status, body: { error: message } }
}

async function resolveRoute(
  deps: DocsHttpDeps,
  knowledgeBaseId: string,
  explicit: { provider?: string; model?: string },
): Promise<{ provider: string; model: string } | undefined> {
  if (typeof explicit.provider === 'string' && explicit.provider.length > 0 && typeof explicit.model === 'string' && explicit.model.length > 0) {
    return { provider: explicit.provider, model: explicit.model }
  }
  const base = await deps.provider.getKnowledgeBase(knowledgeBaseId)
  if (base !== undefined && base.writebackProvider !== undefined && base.writebackModel !== undefined) {
    return { provider: base.writebackProvider, model: base.writebackModel }
  }
  return deps.fallbackRoute
}

const DIRECT_TEXT_EXTS = new Set(['.md', '.markdown', '.txt', '.html', '.htm', '.json', '.csv', '.yaml', '.yml', '.xml', '.log'])

function isLegacyArtifactManifestBody(body: string): boolean {
  return /^- 源文件：/mu.test(body) && /^- 归档副本：/mu.test(body)
}

function resolveCleanDocumentBody(provider: LocalKnowledgeProvider, entry: { id: string; body: string }): string {
  const raw = entry.body || ''
  if (!isLegacyArtifactManifestBody(raw)) return raw

  // 1. 优先从已登记的本地原始文本文件（或旧清单里的文件路径）读取真实正文
  const linkedPath = provider.getDocumentSourcePath(entry.id)
  const manifestPath = raw.match(/^- 文件路径：`([^`]+)`/mu)?.[1]
  for (const candidate of [linkedPath, manifestPath]) {
    if (!candidate) continue
    const ext = extname(candidate).toLowerCase()
    if (!DIRECT_TEXT_EXTS.has(ext)) continue
    try {
      if (existsSync(candidate) && statSync(candidate).size <= 2 * 1024 * 1024) {
        const text = readFileSync(candidate, 'utf8')
        if (text.trim().length > 0) return text
      }
    } catch { /* 忽略不可读路径 */ }
  }

  // 2. 若旧正文里已有 "## 内容" 段，则直接提取真实正文部分
  const contentIdx = raw.indexOf('\n## 内容\n')
  if (contentIdx >= 0) {
    const extracted = raw.slice(contentIdx + '\n## 内容\n'.length).trim()
    if (extracted.length > 0) return extracted
  }

  // 3. 剥离旧版技术元信息清单与 "## 使用" 占位段
  const cleaned = raw
    .replace(/^#\s+[^\r\n]+\r?\n+/u, '')
    .replace(/^(?:- (?:源文件|归档副本|文件路径|大小|类型|SHA-256|来源|会话|论文分类|年份|arXiv|DOI|关键词|说明)：[^\r\n]*\r?\n?)+/gmu, '')
    .replace(/^> 数据库保存文件链接、元数据、摘要与关键词；完整内容保存在归档目录中的文件里。\r?\n*/gmu, '')
    .replace(/\r?\n*## 使用\r?\n+使用 read 工具读取 `[^`]+` 获取完整内容。\r?\n*/gmu, '')
    .trim()
  return cleaned || raw
}

export async function handleDocsHttp(
  deps: DocsHttpDeps,
  method: string,
  segments: readonly string[],
  body: () => Promise<Record<string, unknown>>,
  signal?: AbortSignal,
): Promise<DocsHttpResult> {
  const id = segments[1]
  const action = segments[2]
  if (id === undefined || id.length === 0) return fail(400, 'document id is required')

  const entry = await deps.provider.get(id)
  if (entry === undefined) return fail(404, `document ${id} was not found`)

  if (method === 'GET' && action === 'text' && segments.length === 3) {
    const remoteSource = deps.provider.remoteSources.getByEntry(entry.id)
    const sourceSessionId = entry.source?.sessionId && entry.source.sessionId !== 'manual-upload'
      ? entry.source.sessionId
      : undefined
    return ok({
      id: entry.id,
      title: entry.title,
      knowledgeBaseId: entry.knowledgeBaseId,
      version: entry.version,
      body: resolveCleanDocumentBody(deps.provider, entry),
      editable: true,
      ...(sourceSessionId ? { sourceSessionId } : {}),
      ...(entry.source?.origin ? { sourceOrigin: entry.source.origin } : {}),
      ...(typeof entry.source?.turn === 'number' ? { sourceTurn: entry.source.turn } : {}),
      ...(remoteSource ? { remoteSource } : {}),
    })
  }

  if (method === 'POST' && action === 'sync-remote' && segments.length === 3) {
    if (deps.connectors === undefined) return fail(501, '外部文档连接器未启用')
    try {
      const synced = await deps.connectors.syncEntry(entry.id, signal)
      const latest = await deps.provider.get(entry.id)
      return ok({
        id: synced.entryId,
        title: latest?.title ?? synced.title,
        version: latest?.version ?? entry.version,
        body: latest?.body ?? entry.body,
        action: synced.action,
        remoteSource: synced.remoteSource,
      })
    } catch (error) {
      if (error instanceof ExternalConnectorNotReadyError) {
        return { status: 422, body: { error: error.message, code: error.code, connector: error.connector } }
      }
      return fail(500, error instanceof Error ? error.message : String(error))
    }
  }

  if (method === 'GET' && action === 'revision-tree' && segments.length === 3) {
    const nodes = deps.provider.revisionTree.listByEntry(entry.id)
    return ok({
      entryId: entry.id,
      title: entry.title,
      currentVersion: entry.version,
      nodes,
    })
  }

  if (method === 'POST' && action === 'revision-tree' && segments[3] === 'restore' && segments.length === 4) {
    const input = await body()
    const nodeId = typeof input.nodeId === 'string' ? input.nodeId.trim() : ''
    if (nodeId.length === 0) return fail(400, 'nodeId is required')
    const targetNode = deps.provider.revisionTree.getNode(nodeId)
    if (targetNode === undefined || targetNode.entryId !== entry.id) {
      return fail(404, '找不到指定的历史修改节点')
    }
    const draft = {
      knowledgeBaseId: entry.knowledgeBaseId,
      title: entry.title,
      body: targetNode.bodySnapshot,
      ...(entry.group === undefined ? {} : { group: entry.group }),
      type: entry.type,
      tags: entry.tags,
      scope: entry.scope,
      confidence: entry.confidence,
    }
    const updated = await deps.provider.update(entry.id, draft, signal, entry.version)
    const restoredNode = deps.provider.revisionTree.record({
      entryId: updated.id,
      parentId: targetNode.id,
      version: updated.version,
      actor: 'human',
      action: 'restore',
      summary: `恢复自 v${targetNode.version}（${targetNode.actor === 'human' ? '人工' : 'Agent'}）`,
      body: updated.body,
    })
    return ok({ id: updated.id, version: updated.version, body: updated.body, node: restoredNode })
  }

  if (method === 'PUT' && action === 'text' && segments.length === 3) {
    const input = await body()
    if (typeof input.body !== 'string') return fail(400, 'body must be a string')
    if (typeof input.expectedVersion !== 'number') return fail(400, 'expectedVersion is required')
    if (input.body.trim().length === 0) return fail(400, '正文内容不能为空')
    if (entry.status !== 'active') return fail(409, '已归档资料请先取消归档后再编辑')
    const draft = {
      knowledgeBaseId: entry.knowledgeBaseId,
      title: typeof input.title === 'string' && input.title.trim().length > 0 ? input.title.trim() : entry.title,
      body: input.body,
      ...(entry.group !== undefined && entry.group.trim().length > 0 ? { group: entry.group } : {}),
      type: entry.type,
      tags: entry.tags,
      scope: entry.scope,
      confidence: entry.confidence,
    }
    try {
      // 若首次人工编辑前修改树尚空，先记录编辑前的基线版本，确保可直接对比 v1 -> v2
      try {
        if (deps.provider.revisionTree.latestNode(entry.id) === undefined) {
          deps.provider.revisionTree.record({
            entryId: entry.id,
            parentId: null,
            version: entry.version,
            actor: 'human',
            action: 'create',
            summary: '初始版本',
            body: entry.body,
          })
        }
      } catch { /* 修改树记录失败不阻断正文保存 */ }
      const updated = await deps.provider.update(entry.id, draft, signal, input.expectedVersion)
      try {
        deps.provider.revisionTree.record({
          entryId: updated.id,
          version: updated.version,
          actor: 'human',
          action: 'edit',
          summary: typeof input.summary === 'string' && input.summary.trim() ? input.summary.trim() : '人工编辑保存',
          body: updated.body,
        })
      } catch { /* 修改树记录失败不阻断正文保存 */ }
      try {
        deps.provider.v14?.upsertEntryMeta(updated.id, {
          charCount: updated.body.length,
          updatedBy: '当前账号',
        })
      } catch {}
      // 若关联了纯文本原文件（如 .md/.txt/.html），同步写回磁盘，保证下载/HTML预览与编辑内容一致
      try {
        const linkedPath = deps.provider.getDocumentSourcePath(updated.id)
        if (linkedPath && DIRECT_TEXT_EXTS.has(extname(linkedPath).toLowerCase()) && existsSync(linkedPath)) {
          writeFileSync(linkedPath, updated.body, 'utf8')
        }
      } catch {}
      return ok({ id: updated.id, version: updated.version, body: updated.body })
    } catch (error) {
      const code = (error as { code?: string }).code
      const message = error instanceof Error ? error.message : 'write failed'
      if (code === 'CONFLICT' || /已被修改|finalized|archived/iu.test(message)) return fail(409, message)
      return fail(400, message)
    }
  }

  if (method === 'POST' && (action === 'ai-edit' || action === 'ai-edit-stream') && segments.length === 3) {
    const input = await body()
    const instruction = typeof input.instruction === 'string' ? input.instruction.trim() : ''
    if (instruction.length === 0) return fail(400, 'instruction is required')
    const selection = typeof input.selection === 'string' ? input.selection : ''
    if (selection.trim().length === 0) return fail(400, 'selection is required: 请先在文档里选中要改写的段落')

    const route = await resolveRoute(deps, entry.knowledgeBaseId, {
      ...(typeof input.provider === 'string' ? { provider: input.provider } : {}),
      ...(typeof input.model === 'string' ? { model: input.model } : {}),
    })
    if (route === undefined) {
      return fail(409, '没有可用的模型路由：请先给该知识库设置 writeback 模型，或在请求里显式指定 provider/model')
    }

    const system = [
      '你是文档编辑助手。只改写给定片段，保持原意与事实不变。',
      '要求：',
      '1. 只输出改写后的片段正文，不要解释、不要 Markdown 代码围栏、不要重复原片段以外的内容。',
      '2. 不新增用户没有的事实；不确定就保留原文措辞。',
      '3. 保留 Markdown 结构（标题/列表/表格/引用）与其中的数字、专有名词、代码。',
    ].join('\n')
    const user = [`## 需要改写的片段`, selection, '', `## 改写要求`, instruction].join('\n')

    let rewritten = ''
    try {
      for await (const chunk of deps.llm.stream({
        provider: route.provider,
        model: route.model,
        system,
        messages: [{ id: randomUUID(), role: 'user', content: [{ type: 'text', text: user }], source: { kind: 'plugin', plugin: 'dsh-knowledge:doc-edit' } }],
        temperature: 0.2,
        maxTokens: 1200,
        ...(signal === undefined ? {} : { signal }),
      })) {
        if (chunk.type === 'text-delta' && typeof (chunk as { text?: string }).text === 'string') {
          rewritten += (chunk as { text: string }).text
          deps.onDelta?.((chunk as { text: string }).text)
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return fail(422, `AI 改写失败：${message}`)
    }
    rewritten = rewritten.replace(/^```[a-zA-Z]*\n?/, '').replace(/\n?```\s*$/, '').trim()
    if (rewritten.length === 0) return fail(502, '模型没有返回内容，请重试或换一个模型')

    const applied = applyDocEdits(entry.body, [{ target: selection, content: rewritten }])
    if (!applied.ok) {
      const reason = applied.failed?.reason === 'ambiguous' ? '选区在正文里出现了多次，无法唯一定位' : applied.failed?.reason === 'missing' ? '选区与正文不一致（可能已被修改），请重新选中' : '选区为空'
      return fail(409, reason)
    }
    return ok({
      provider: route.provider,
      model: route.model,
      before: selection,
      after: rewritten,
      preview: applied.text,
      diff: summarizeDiff(entry.body, applied.text),
      baseVersion: entry.version,
    })
  }

  return fail(404, 'unknown document route')
}
