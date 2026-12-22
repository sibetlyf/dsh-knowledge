/** Browser/client-side plugin version, injected by scripts/build-client.mjs from package.json. */
declare const __DSH_KNOWLEDGE_VERSION__: string | undefined

export const PLUGIN_VERSION = typeof __DSH_KNOWLEDGE_VERSION__ === 'string'
  ? __DSH_KNOWLEDGE_VERSION__
  : 'dev'

export const VERSION_HEADER = 'x-dsh-knowledge-version'
export const CLIENT_VERSION_HEADER = 'x-dsh-knowledge-client-version'

/** True when the Host explicitly reports a different plugin version than this client bundle. */
export function isVersionMismatch(serverVersion: string | null | undefined): boolean {
  if (serverVersion === null || serverVersion === undefined || serverVersion.length === 0) return false
  return PLUGIN_VERSION !== 'dev' && serverVersion !== PLUGIN_VERSION
}

export function restartHostHint(clientVersion: string, serverVersion?: string | null): string {
  const hostLabel = serverVersion === null || serverVersion === undefined || serverVersion.length === 0 ? '旧版' : serverVersion
  return `插件已更新（客户端 ${clientVersion} / Host ${hostLabel}），正在运行的 DSH Host 还是旧版本，请重启 DSH Host 后再试。`
}
