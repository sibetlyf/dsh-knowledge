/**
 * Reveal a local file in the operating system's file manager.
 *
 * The caller must resolve the path from trusted server state (a linked source
 * record or an archived blob), never from a client-supplied string.
 */
import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'

export interface RevealResult {
  revealed: boolean
  path: string
}

export async function revealLocalPath(rawPath: string): Promise<RevealResult> {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) throw new Error('路径不能为空')
  const path = resolve(rawPath.trim())
  if (!isAbsolute(path)) throw new Error('需要绝对路径')
  const info = await stat(path).catch(() => undefined)
  if (info === undefined) throw new Error('文件已不存在，无法在资源管理器中定位')
  const platform = process.platform
  const command = platform === 'win32' ? 'explorer.exe' : platform === 'darwin' ? 'open' : 'xdg-open'
  const args = platform === 'win32'
    ? ['/select,', path]
    : platform === 'darwin' ? ['-R', path] : [info.isDirectory() ? path : dirname(path)]
  await new Promise<void>((done, fail) => {
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      windowsVerbatimArguments: platform === 'win32',
    })
    child.on('error', fail)
    child.on('spawn', () => {
      child.unref()
      done()
    })
  })
  return { revealed: true, path }
}
