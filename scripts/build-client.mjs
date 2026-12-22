import { writeFile, readFile, mkdir } from 'node:fs/promises'
import { knowledgeDesignCss } from '../lib/design-tokens.js'
import { build } from 'esbuild'

const pluginId = '@cmjt/dsh-knowledge'
const packageVersion = JSON.parse(await readFile('package.json', 'utf8')).version

await build({ entryPoints: ['worklog/index.js'], outfile: 'lib/worklog-runtime.js', bundle: true,
  platform: 'node', format: 'esm', target: 'node22', external: ['@deepseek-ai/schemastery'] })
await mkdir('lib/worklog', { recursive: true })
await build({ entryPoints: ['worklog/web-entry.jsx'], outfile: 'lib/worklog/workspace.js', bundle: true,
  platform: 'browser', format: 'esm', target: 'es2022', jsx: 'automatic', minify: true,
  define: { 'process.env.NODE_ENV': '"production"' } })
await writeFile('lib/worklog/workspace.css', await readFile('worklog/client.css', 'utf8') + '\n' + await readFile('worklog/web-embedded.css', 'utf8') + '\n' + await readFile('web/discard-confirmation.css', 'utf8'))

await build({
  entryPoints: ['src/client.tsx'],
  outfile: 'lib/client.js',
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  sourcemap: true,
  external: [
    'react',
    'react/jsx-runtime',
    'react-dom',
    'react-dom/client',
    'react-dom/server',
    'scheduler',
    '@deepseek-ai/dsh-client-ui-primitives',
    '@deepseek-ai/dsh-client-ui-settings-plugins/client',
  ],
  loader: { '.css': 'text' },
  define: { __DSH_KNOWLEDGE_VERSION__: JSON.stringify(packageVersion) },
  banner: {
    js: `window.__ModuleLoader__.load({ id: ${JSON.stringify(pluginId)}, factory: (require) => { var module = { exports: {} }; var exports = module.exports;`,
  },
  footer: {
    js: 'return module.exports; } });',
  },
})

await build({
  entryPoints: ['src/web-markdown-preview.ts'],
  outfile: 'web/markdown-preview.js',
  bundle: true,
  format: 'iife',
  globalName: 'DshKnowledgeMarkdown',
  platform: 'browser',
  target: 'es2022',
  minify: true,
})

await writeFile('web/design-tokens.css', knowledgeDesignCss() + '\n')

await build({
  entryPoints: ['src/web-note-editor.ts'],
  outfile: 'web/note-editor.js',
  bundle: true,
  format: 'iife',
  globalName: 'DshKnowledgeNoteEditor',
  platform: 'browser',
  target: 'es2022',
  minify: true,
})

await build({
  entryPoints: ['src/web-note-history.ts'],
  outfile: 'web/note-history.js',
  bundle: true,
  format: 'iife',
  globalName: 'DshKnowledgeNoteHistory',
  platform: 'browser',
  target: 'es2022',
  minify: true,
})

await build({
  entryPoints: ['src/web-change-review.ts'],
  outfile: 'web/change-review.js',
  bundle: true,
  format: 'iife',
  globalName: 'DshKnowledgeReview',
  platform: 'browser',
  target: 'es2022',
  minify: true,
})

const emptyNodePlugin = {
  name: 'empty-node',
  setup(b) {
    b.onResolve({ filter: /^(fs|path|os|util|buffer|url|http|https|crypto|assert|events|stream(\/.*)?)$/ }, () => ({ path: 'empty', namespace: 'empty' }))
    b.onResolve({ filter: /^(@napi-rs\/canvas.*|ag-psd|safer-buffer|safe-buffer|sharp)$/ }, () => ({ path: 'empty', namespace: 'empty' }))
    b.onLoad({ filter: /.*/, namespace: 'empty' }, () => ({
      contents: 'const e={};export default e;export const readFileSync=()=>{throw new Error("browser")};export const readFile=async()=>{throw new Error("browser")};export const inspect=(v)=>String(v);export const join=(...a)=>a.join("/");export const resolve=(...a)=>a.join("/");export const platform=()=>"browser";export const homedir=()=>"/";export class Readable{};export const Buffer=globalThis.Buffer;export const URL=globalThis.URL;',
      loader: 'js',
    }))
  },
}

// PDF worker 源码注入：让预览器在离线环境也能解析 PDF（不依赖 CDN）
let pdfWorkerFile = ''
try {
  await writeFile('web/open-file-worker.mjs', await readFile('node_modules/pdfjs-dist/build/pdf.worker.min.mjs'))
  pdfWorkerFile = 'open-file-worker.mjs'
} catch {
  pdfWorkerFile = ''
}

await build({
  entryPoints: ['src/web-open-file.ts'],
  outfile: 'web/open-file.js',
  bundle: true,
  format: 'iife',
  globalName: 'DshKnowledgeOpenFile',
  platform: 'browser',
  define: { __PDF_WORKER_FILE__: JSON.stringify(pdfWorkerFile) },
  target: 'es2022',
  minify: true,
  plugins: [emptyNodePlugin],
})

// 预览器样式单独下发（core 的 dist/style.css）
await writeFile('web/open-file.css', await readFile('node_modules/@open-file-viewer/core/dist/style.css', 'utf8'))

// BlockNote 编辑器（React + Mantine 主题）：块编辑器全套交互
await build({
  entryPoints: ['src/blocknote-entry.tsx'],
  outfile: 'web/blocknote.js',
  bundle: true,
  format: 'iife',
  globalName: 'DshKnowledgeBlockNote',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
})

await writeFile('web/blocknote.css',
  (await readFile('node_modules/@blocknote/core/dist/style.css', 'utf8')) + '\n' +
  (await readFile('node_modules/@blocknote/mantine/dist/style.css', 'utf8')),
)
