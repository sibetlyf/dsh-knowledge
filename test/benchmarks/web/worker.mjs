import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { LocalKnowledgeProvider } from '../../../lib/local-provider.js'
import { tracedSearch } from '../search-trace.mjs'
import { unitsFor } from '../qasper-units.mjs'
import { historyUnits, messageRanges } from '../dolphinbench-history.mjs'
import { evidenceRanges, selectOfficialEvidence } from '../qasper-official.mjs'

const [dataset, root, path, persona] = process.argv.slice(2)
const data = JSON.parse(readFileSync(path, 'utf8'))
const provider = new LocalKnowledgeProvider(join(root, 'knowledge.sqlite'), { sourceSearchRoots: [root] })
const ranges = new Map()
const ids = new Map()
const paperBases = new Map()
const documentMode = !['qasper', 'dolphin'].includes(dataset)
const bases = await provider.listKnowledgeBases()
const sources = provider.db.prepare("SELECT id,title,body,knowledge_base_id FROM knowledge_entries WHERE status='active'").all()
const pages = provider.db.prepare('SELECT slug,title,content_md,kb_id FROM wiki_pages').all()
const pageIndex = new Map(pages.map(page => [page.slug, page]))
const byTitle = new Map(sources.map(row => [row.title, row]))
function indexUnit(slug, candidates, paperId) {
  const page = pageIndex.get(slug)
  const source = byTitle.get(page.title)
  if (!source || source.knowledge_base_id !== page.kb_id) throw Error('Source mapping mismatch')
  const locate = paperId ? evidenceRanges : messageRanges
  ranges.set(source.id, locate(source.body, candidates))
  ranges.set('wiki:' + slug, locate(page.content_md, candidates, true))
  if (paperId) paperBases.set(paperId, bases.filter(base => base.id === page.kb_id))
}
if (documentMode) {
  for (const entry of data) {
    ids.set(entry.source, entry.doc_id)
    ids.set(entry.wiki, entry.doc_id)
    if (entry.scope) paperBases.set(entry.scope, bases.filter(base => base.id === entry.base))
  }
  if (ids.size !== sources.length + pages.length) throw Error('Incomplete document mapping')
} else if (dataset === 'qasper') {
  for (const [paperId, paper] of Object.entries(data)) {
    for (const unit of unitsFor(paperId, paper, true, 'paper')) {
      const slug = 'qasper-' + createHash('sha256').update(unit.id).digest('hex').slice(0, 24)
      indexUnit(slug, unit.orderedEvidence, paperId)
    }
  }
} else {
  for (const unit of historyUnits(data.messages.filter(m => m.persona === persona))) {
    const slug = 'dolphin-' + createHash('sha256').update(persona + ':' + unit.index).digest('hex').slice(0, 24)
    indexUnit(slug, unit.messages)
  }
}
if (!documentMode && ranges.size !== sources.length + pages.length) throw Error('Incomplete provenance')
let active = bases
const scoped = paperBases.size ? new Proxy(provider, { get(target, prop) {
  if (prop === 'listKnowledgeBases') return async () => active
  if (prop === 'list') return request => target.list({ ...request, knowledgeBaseId: active[0].id })
  const value = Reflect.get(target, prop, target)
  return typeof value === 'function' ? value.bind(target) : value
} }) : provider
const search = tracedSearch(scoped, ids)
const stream = createInterface({ input: process.stdin, crlfDelay: Infinity })
let sequence = 0
try {
  for await (const line of stream) {
    const { query, paper } = JSON.parse(line)
    if (paperBases.size) {
      active = paperBases.get(paper)
      if (!active?.length) throw Error('Missing target paper')
    }
    const session = 'web-' + (++sequence)
    const start = performance.now()
    const output = await search.tool.execute({ query, mode: 'full', ...(documentMode ? { limit: 10 } : {}) }, {
      callId: session, signal: new AbortController().signal,
      agent: { session: { id: session, header: { cwd: root }, snapshotEvents: () => [] } },
    })
    const ms = performance.now() - start
    const trace = search.take(output)
    const snap = trace.snapshot
    trace.scope = { paper, persona, bases: active.map(b => b.id) }
    const refs = snap?.references ?? []
    if (paperBases.size && refs.some(r => !active.some(b => b.id === r.knowledgeBaseId))) throw Error('Scope mismatch')
    const visible = documentMode ? null : selectOfficialEvidence(snap, ranges, 6)
    if (visible) trace.unmapped = visible.unmapped
    const predicted = documentMode
      ? [...new Set(refs.map(r => {
        if (!ids.has(r.readId)) throw Error('Unknown document')
        return ids.get(r.readId)
      }))]
      : visible.evidence
    process.stdout.write(JSON.stringify({ ms, trace, predicted }) + '\n')
  }
} finally {
  await provider.close()
}
