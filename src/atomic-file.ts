import { randomUUID } from 'node:crypto'
import { open, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

export interface AtomicWriteOptions {
  mode?: number
  replace?: boolean
  sync?: boolean
}

/** Windows 上杀毒 / 索引 / Office 预览可能短时间持有文件句柄：按退避重试后再降级。 */
const WINDOWS_REPLACE_RETRY_DELAYS_MS = [25, 50, 100, 200, 400, 800, 1200]

/**
 * Durably replace one file without exposing partially written content.
 *
 * Windows cannot rename over an existing file and requires a writable handle
 * for FlushFileBuffers. POSIX uses the normal atomic rename + directory fsync
 * path. Callers own creation of the parent directory.
 */
export async function atomicWriteFile(
  target: string,
  content: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const replace = options.replace ?? true
  const synchronize = options.sync ?? true
  const temporary = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, content, {
      flag: 'wx',
      mode: options.mode ?? 0o600,
    })
    if (synchronize) await syncFile(temporary)
    if (!replace) await reserveTarget(target)
    await replaceWithTemporary(temporary, target, replace, content)
    if (synchronize) await syncParentDirectory(target)
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
}

async function reserveTarget(target: string): Promise<void> {
  try {
    const handle = await open(target, 'wx', 0o600)
    await handle.close()
  } catch (error) {
    if (isNodeError(error, 'EEXIST')) throw conflict(`file ${basename(target)} already exists`)
    throw error
  }
  await unlink(target)
}

async function replaceWithTemporary(temporary: string, target: string, replace: boolean, content: string | Uint8Array): Promise<void> {
  try {
    await rename(temporary, target)
    return
  } catch (error) {
    if (!isWindowsReplaceError(error, replace, process.platform)) throw error
  }
  let lastError: unknown
  for (const delay of WINDOWS_REPLACE_RETRY_DELAYS_MS) {
    try {
      await unlink(target).catch(unlinkError => {
        if (!isNodeError(unlinkError, 'ENOENT')) throw unlinkError
      })
      await rename(temporary, target)
      return
    } catch (error) {
      lastError = error
      if (!isWindowsLockError(error)) throw error
      await new Promise(resolve => setTimeout(resolve, delay))
    }
  }
  // 文件允许写入但不允许删除时（部分同步盘 / 预览器），原地覆盖比直接失败更有用。
  try {
    await writeFile(target, content)
    return
  } catch (error) {
    lastError = error
  }
  throw Object.assign(
    new Error(`文件「${basename(target)}」正被其他程序占用，无法写入。请关闭占用该文件的 Office / 预览程序后重试。`, { cause: lastError }),
    { code: 'EBUSY' },
  )
}

function isWindowsLockError(error: unknown): boolean {
  return isNodeError(error, 'EBUSY') || isNodeError(error, 'EACCES') || isNodeError(error, 'EPERM')
}

export function isWindowsReplaceError(error: unknown, replace: boolean, platform: NodeJS.Platform): boolean {
  return replace
    && platform === 'win32'
    && (isNodeError(error, 'EPERM') || isNodeError(error, 'EEXIST') || isNodeError(error, 'EACCES') || isNodeError(error, 'EBUSY'))
}

async function syncFile(path: string): Promise<void> {
  const handle = await open(path, 'r+')
  try { await handle.sync() } finally { await handle.close() }
}

async function syncParentDirectory(target: string): Promise<void> {
  if (!supportsDirectorySync(process.platform)) return
  const handle = await open(dirname(target), 'r')
  try { await handle.sync() } finally { await handle.close() }
}

export function supportsDirectorySync(platform: NodeJS.Platform): boolean {
  return platform !== 'win32'
}

function conflict(message: string): Error {
  return Object.assign(new Error(message), { code: 'CONFLICT' })
}

function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code
}
