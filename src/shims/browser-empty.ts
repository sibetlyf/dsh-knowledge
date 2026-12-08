/**
 * 浏览器打包用的空实现占位。
 *
 * 用途：`@open-file-viewer/core` 的可选插件会静态引用 Node 专有依赖
 * （`@napi-rs/canvas`、`ag-psd`、`fs/os/path/...`）。在浏览器打包时用本文件
 * 顶替它们，让这些格式走「下载」兜底，而不是把整个 Node 运行时塞进前端。
 */
const empty = {}
export default empty
export const readFileSync = (): never => {
  throw new Error('not available in the browser build')
}
export const readFile = async (): Promise<never> => {
  throw new Error('not available in the browser build')
}
export const inspect = (value: unknown): string => String(value)
export const join = (...parts: string[]): string => parts.join('/')
export const resolve = (...parts: string[]): string => parts.join('/')
export const platform = (): string => 'browser'
export const homedir = (): string => '/'
export const Readable = class {}
export const Buffer = globalThis.Buffer
export const URL = globalThis.URL
export const createRequire = (): never => {
  throw new Error('not available in the browser build')
}
