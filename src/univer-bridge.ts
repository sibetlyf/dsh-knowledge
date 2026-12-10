import { dirname, join } from 'node:path'
import { existsSync } from 'node:fs'

interface UniverServiceLike {
  newFile(request: { workspace: string; file: string }): Promise<unknown>
  worktree(request: { workspace: string; file: string; action: 'create'; name?: string }): Promise<unknown>
  importUnitContent(request: { workspace: string; file: string; source: string; sourceWorkspace: string; worktreeId: string; name: string }): Promise<unknown>
  fileState(request: { workspace: string; file: string }): Promise<{ viewerUrl?: string | null }>
  exportUnitContent(request: { workspace: string; file: string; output: string; unitId: string; worktreeId?: string }): Promise<unknown>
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
  const base = typeof state.viewerUrl === 'string' && state.viewerUrl.length > 0
    ? state.viewerUrl
    : `/univer-viewer/?file=${Buffer.from(target, 'utf8').toString('base64url')}`
  const joiner = base.includes('?') ? '&' : '?'
  return {
    url: `${base}${joiner}worktree=${encodeURIComponent(worktreeId)}&mode=embedded&scope=worktree`,
    file: target,
    worktreeId,
    unitId,
  }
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
    unitId: input.unitId,
    worktreeId: input.worktreeId,
  })
}
