import { readFileSync } from 'node:fs'

/** Host-side plugin version read from the installed package.json (no build define needed). */
function readVersion(): string {
  try {
    const parsed = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown }
    return typeof parsed.version === 'string' ? parsed.version : 'unknown'
  } catch {
    return 'unknown'
  }
}

export const HOST_PLUGIN_VERSION = readVersion()
