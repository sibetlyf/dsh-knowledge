import { tmpdir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

interface UniverServiceLike {
  ensureGateway?(): Promise<{ ok: true; gateway: string } | { ok: false; reason: string }>
  newFile(request: { workspace: string; file: string }): Promise<unknown>
  worktree(request: { workspace: string; file: string; action: 'create'; name?: string }): Promise<unknown>
  importUnitContent(request: { workspace: string; file: string; source: string; sourceWorkspace: string; worktreeId: string; name: string }): Promise<unknown>
  fileState(request: { workspace: string; file: string }): Promise<{ viewerUrl?: string | null }>
  exportUnitContent(request: { workspace: string; file: string; output: string; outputWorkspace: string; unitId: string; worktreeId?: string }): Promise<unknown>
}

export interface UniverEditResult {
  url: string
  file: string
  worktreeId: string
  unitId: string
}

function resultUnitId(value: unknown): string {
  if (value === null || typeof value !== 'object') throw new Error('Univer 没有返回单元')
  const result = (value as { result?: unknown }).result
  if (result === null || typeof result !== 'object') throw new Error('Univer 没有返回单元')
  const id = (result as { unitId?: unknown }).unitId
  if (typeof id !== 'string' || id.length === 0) throw new Error('Univer 没有返回单元 ID')
  return id
}

function resultWorktreeId(value: unknown): string {
  if (value === null || typeof value !== 'object') throw new Error('Univer 没有返回工作树')
  const result = (value as { result?: unknown }).result
  if (result === null || typeof result !== 'object') throw new Error('Univer 没有返回工作树')
  const id = (result as { worktreeId?: unknown }).worktreeId
  if (typeof id !== 'string' || id.length === 0) throw new Error('Univer 没有返回工作树 ID')
  return id
}

/** Import an Office file into a draft .univer worktree and return its embedded Viewer URL. */
export async function openUniverEditor(service: UniverServiceLike, sourcePath: string, title: string): Promise<UniverEditResult> {
  const baseName = title.replace(/\.[^.]+$/u, '') || '未命名'
  const target = join(dirname(sourcePath), `${baseName.replace(/[\\/:*?"<>|]/gu, '_')}.univer`)
  const workspace = dirname(sourcePath)
  if (!existsSync(target)) await service.newFile({ workspace, file: target })
  const created = await service.worktree({ workspace, file: target, action: 'create', name: `编辑 ${title}` })
  const worktreeId = resultWorktreeId(created)
  const imported = await service.importUnitContent({
    workspace,
    file: target,
    source: sourcePath,
    sourceWorkspace: dirname(sourcePath),
    worktreeId,
    name: title,
  })
  const unitId = resultUnitId(imported)
  const state = await service.fileState({ workspace, file: target })
  const base = state.viewerUrl
  if (typeof base !== 'string' || !base.startsWith('/') || base.startsWith('//')) {
    throw new Error('Univer 未返回可用的内嵌查看地址')
  }
  const viewer = new URL(base, 'http://localhost')
  if (viewer.origin !== 'http://localhost') throw new Error('Univer 查看地址不属于当前宿主')
  viewer.searchParams.set('worktree', worktreeId)
  viewer.searchParams.set('unit', unitId)
  viewer.searchParams.set('mode', 'embedded')
  viewer.searchParams.set('scope', 'worktree')
  return {
    url: `${viewer.pathname}${viewer.search}`,
    file: target,
    worktreeId,
    unitId,
  }
}

const OFFICE_UNIT_TYPES: Readonly<Record<string, number>> = { '.docx': 1, '.xlsx': 2, '.csv': 2, '.tsv': 2, '.pptx': 3 }

/** Use the same trunk exchange as the Univer Ribbon, in a new user editing copy. */
export async function openUniverOfficeCopy(
  service: UniverServiceLike,
  input: { workspace: string; sessionId: string; name: string; bytes: Uint8Array },
): Promise<{ url: string; file: string; unitId: string; directory: string }> {
  const unitType = OFFICE_UNIT_TYPES[extname(input.name).toLowerCase()]
  if (unitType === undefined) throw new Error('Univer 编辑支持 DOCX、XLSX、PPTX、CSV 和 TSV')
  const gateway = await service.ensureGateway?.()
  if (gateway?.ok !== true) throw new Error('Univer Office 编辑服务不可用')
  const origin = new URL(gateway.gateway)
  if (origin.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(origin.hostname)) {
    throw new Error('Univer 编辑服务地址无效')
  }
  const workspace = await realpath(input.workspace)
  // Office documents are ZIP containers. A blob without the ZIP magic means the
  // archive stored different content under an Office name.
  if (input.bytes.byteLength < 4 || input.bytes[0] !== 0x50 || input.bytes[1] !== 0x4b) {
    throw new Error('该制品保存的内容不是有效的 Office 文件（归档内容与扩展名不符，需要重新导入原文件）')
  }
  const target = await realpath(await mkdtemp(join(workspace, '.knowledge-office-')))
  const directory = target
  const file = join(target, 'office.univer')
  try {
    await service.newFile({ workspace, file })
    const { viewerUrl } = await service.fileState({ workspace, file })
    if (typeof viewerUrl !== 'string' || !viewerUrl.startsWith('/univer-viewer/')) {
      throw new Error('Univer 未返回查看地址')
    }
    const viewer = new URL(viewerUrl, 'http://localhost')
    const key = viewer.searchParams.get('file')
    if (key === null || !/^[A-Za-z0-9_-]+$/u.test(key)) throw new Error('Univer 文件标识无效')
    const exchange = new URL(`/uf/${key}/universer-api/`, origin)
    const signal = AbortSignal.timeout(90_000)
    const request = async (path: string, init?: RequestInit): Promise<Record<string, unknown>> => {
      const response = await fetch(new URL(path, exchange), { ...init, signal, redirect: 'error' })
      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        const reason = detail.replace(/\s+/gu, ' ').trim().slice(0, 200)
        throw new Error(`Univer Office 导入失败（HTTP ${response.status}）${reason.length > 0 ? `：${reason}` : ''}`)
      }
      return await response.json() as Record<string, unknown>
    }
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(input.bytes)]), basename(input.name))
    const posted = await request(`stream/file/upload?source=1&flate=false&size=${input.bytes.byteLength}`, { method: 'POST', body: form })
    if (typeof posted.FileId !== 'string') throw new Error('Univer 未返回上传标识')
    const started = await request(`exchange/${unitType}/import`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fileID: posted.FileId, outputType: 1 }),
    })
    if (typeof started.taskID !== 'string') throw new Error('Univer 未返回导入任务')
    for (;;) {
      const task = await request(`exchange/task/${encodeURIComponent(started.taskID)}`)
      if (task.status === 'done') {
        const result = task.import as { unitID?: unknown } | undefined
        if (typeof result?.unitID !== 'string' || result.unitID.length === 0) throw new Error('Univer 未返回导入单元')
        viewer.searchParams.set('sessionId', input.sessionId)
        viewer.searchParams.set('unit', result.unitID)
        viewer.searchParams.set('mode', 'embedded')
        viewer.searchParams.set('scope', 'trunk')
        viewer.searchParams.set('editable', 'true')
        return { url: `${viewer.pathname}${viewer.search}`, file, unitId: result.unitID, directory }
      }
      if (task.status !== 'pending' && task.status !== 'running' && task.status !== 'processing') {
        const detail = JSON.stringify(task).replace(/\s+/gu, ' ').slice(0, 300)
        throw new Error(`Univer 未能完成 Office 转换：${detail}`)
      }
      await delay(250, undefined, { signal })
    }
  } catch (error) {
    // The directory belongs exclusively to this failed import.
    await rm(directory, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

/** Export the edited trunk Unit of an Office copy back to Office bytes. */
export async function exportUniverTrunk(
  service: UniverServiceLike,
  input: { file: string; unitId: string; extension: string },
): Promise<Buffer> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'dsh-knowledge-univer-export-')))
  const output = join(directory, `output${input.extension}`)
  try {
    await service.exportUnitContent({
      workspace: dirname(input.file),
      file: input.file,
      output,
      outputWorkspace: directory,
      unitId: input.unitId,
    })
    return await readFile(output)
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {})
  }
}

/** Remove an abandoned editing copy created by {@link openUniverOfficeCopy}. */
export async function discardUniverCopy(directory: string): Promise<void> {
  await rm(directory, { recursive: true, force: true })
}

/** Export a draft unit back to the original Office path. */
export async function exportUniverSource(
  service: UniverServiceLike,
  input: { file: string; worktreeId: string; unitId: string; output: string },
): Promise<void> {
  await service.exportUnitContent({
    workspace: dirname(input.file),
    file: input.file,
    output: input.output,
    outputWorkspace: dirname(input.output),
    unitId: input.unitId,
    worktreeId: input.worktreeId,
  })
}
