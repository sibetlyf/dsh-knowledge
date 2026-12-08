import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { atomicWriteFile } from './atomic-file.js'
import { defaultKnowledgeDirectory, type Config } from './config.js'

export type ConfigOverrides = Record<string, unknown>

export function configOverridesPath(config: Config): string {
  const connection = config.connectionPath ?? (config.databasePath === undefined ? join(defaultKnowledgeDirectory(), 'connection.json') : `${config.databasePath}.connection.json`)
  return `${connection}.config.json`
}

export function loadConfigOverrides(path: string): ConfigOverrides {
  let value: unknown
  try {
    value = JSON.parse(readFileSync(path, 'utf8')) as unknown
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new Error(`failed to read knowledge config overrides: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('knowledge config overrides must be a JSON object')
  return value as ConfigOverrides
}

export async function storeConfigOverrides(path: string, overrides: ConfigOverrides): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await atomicWriteFile(path, `${JSON.stringify(overrides, null, 2)}\n`, { mode: 0o600 })
}
