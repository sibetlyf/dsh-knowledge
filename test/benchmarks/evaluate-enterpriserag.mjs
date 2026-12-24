import { createHash } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { LocalKnowledgeProvider } from '../../lib/local-provider.js'
import { tracedSearch } from './search-trace.mjs'
import { extractArtifactContent } from '../../lib/artifacts/text.js'
import { splitEntrySections } from '../../lib/wiki/sections.js'
import { validateWikiDraft } from '../../lib/wiki/compile.js'
import { WikiStore } from '../../lib/wiki/store.js'
import { exactExtractiveSections } from './qasper-official.mjs'

const { values: args } = parseArgs({ options: {
  dataset: { type: 'string', default: '.enterpriserag-results/enterprise-rag-lite' },
  output: { type: 'string', default: '.enterpriserag-results' },
} })
const dataset = resolve(args.dataset)
const output = resolve(args.output)
const manifest = JSON.parse(await readFile(join(dataset, 'manifest.json'), 'utf8'))
async function loadRows(file) {
  const bytes = await readFile(join(dataset, file))
  if (createHash('sha256').update(bytes).digest('hex') !== manifest.files[file]) throw Error(`Data mismatch: ${file}`)
  return bytes.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line))
}
const docs = await loadRows('documents.jsonl')
const queries = await loadRows('queries.jsonl')
if (docs.length !== manifest.documents || queries.length !== manifest.questions) throw Error('Incomplete dataset')
await mkdir(output, { recursive: true })
const root = await mkdtemp(join(output, 'retrieval-'))
console.error(`Run directory: ${root}`)
const provider = new LocalKnowledgeProvider(join(root, 'knowledge.sqlite'), { sourceSearchRoots: [root] })
const wiki = new WikiStore(provider.db)
const ids = new Map()
const mapping = []
const traces = []
const predictions = []
let base
const start = performance.now()
try {
  for (const [index, doc] of docs.entries()) {
    if (index % 180 === 0) {
      base = await provider.createKnowledgeBase({ name: `Enterprise ${index / 180 + 1}`, description: '',
        defaultTags: [], extractionInstructions: '', writebackPolicy: 'conservative' })
    }
    const parsed = extractArtifactContent('md', Buffer.from(doc.content, 'utf8'), 50_000)
    if (parsed.truncated || parsed.kind !== 'text') throw Error(`Parsing failed: ${doc.doc_id}`)
    const entry = await provider.create({ knowledgeBaseId: base.id, title: doc.title, body: parsed.text,
      group: doc.source_type, type: 'fact', confidence: 1, tags: [], scope: { kind: 'global' } })
    const sections = splitEntrySections(entry.body, entry.title)
    const slug = `enterprise-${doc.doc_id.slice(5)}`
    const draft = { title: entry.title, slug, links: [], summary: entry.body.replace(/\s+/gu, ' ').slice(0, 240),
      sections: exactExtractiveSections(entry.body, sections) }
    const gate = validateWikiDraft(draft, { knownChunkIds: new Set(sections.flatMap(s => s.chunks.map(c => c.id))),
      documentSections: sections.map(s => s.heading), existingSlugs: new Set() })
    if (gate.status !== 'done') throw Error(`Wiki failed: ${doc.doc_id} ${JSON.stringify(gate.issues)}`)
    wiki.upsertPage({ draft, kbId: base.id, status: gate.status, issues: gate.issues, pipelineVersion: 1,
      promptHash: 'enterprise-extractive-no-llm-v1', changeKind: 'ingest', meta: { sources: [entry.title] } })
    ids.set(entry.id, doc.doc_id)
    ids.set(`wiki:${slug}`, doc.doc_id)
    mapping.push({ doc_id: doc.doc_id, source: entry.id, wiki: `wiki:${slug}` })
    if ((index + 1) % 100 === 0) console.error(`Imported ${index + 1}/${docs.length}`)
  }
  const bases = await provider.listKnowledgeBases()
  const visible = (await Promise.all(bases.map(b => provider.listWikiPages(b.id)))).flat()
  if (visible.length !== docs.length || ids.size !== docs.length * 2) throw Error('Incomplete index')
  const ingestionMs = performance.now() - start
  await writeFile(join(root, 'mapping.json'), JSON.stringify(mapping, null, 2))
  const search = tracedSearch(provider, ids)
  const tool = search.tool
  for (const [index, q] of queries.entries()) {
    const session = `enterprise-${basename(root)}-${index}`
    const before = performance.now()
    const response = await tool.execute({ query: q.question, mode: 'full', limit: 10 }, {
      callId: session, signal: new AbortController().signal,
      agent: { session: { id: session, header: { cwd: root }, snapshotEvents: () => [] } },
    })
    const latencyMs = performance.now() - before
    const refs = provider.trinity.listRetrievalSnapshots(session, 1)[0]?.references ?? []
    const returned = [...response.matchAll(/^\[\d+\] .*?\| id: `([^`]+)`/gm)].map(m => m[1])
    if (returned.length !== refs.length || refs.some((r, i) => r.readId !== returned[i])) throw Error(`Snapshot mismatch: ${q.question_id}`)
    const document_ids = [...new Set(returned.map(id => {
      if (!ids.has(id)) throw Error(`Unknown reference: ${id}`)
      return ids.get(id)
    }))]
    predictions.push({ question_id: q.question_id, document_ids })
    traces.push({ ...q, latencyMs, session, returned, document_ids })
    await appendFile(join(root, 'search-traces.jsonl'), JSON.stringify({ row: traces.at(-1), trace: search.take(response) }) + '\n')
    if ((index + 1) % 50 === 0) console.error(`Queried ${index + 1}/${queries.length}`)
  }
  await writeFile(join(root, 'predictions.jsonl'), predictions.map(row => JSON.stringify(row)).join('\n') + '\n')
  await writeFile(join(root, 'traces.json'), JSON.stringify(traces, null, 2))
  await writeFile(join(root, 'run.json'), JSON.stringify({ dataset, revision: manifest.revision,
    documents: docs.length, wikiPages: visible.length, ingestionMs, limit: 10, query: 'raw', llmCalls: 0 }, null, 2))
  console.log(root)
} finally {
  await provider.close()
}
