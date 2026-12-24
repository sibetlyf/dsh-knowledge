import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFile, readFile, writeFile, mkdir, mkdtemp, copyFile } from 'node:fs/promises'
import { resolve, join, basename } from 'node:path'
import { parseArgs } from 'node:util'
import { LocalKnowledgeProvider } from '../../lib/local-provider.js'
import { tracedSearch } from './search-trace.mjs'
import { extractArtifactContent } from '../../lib/artifacts/text.js'
import { splitEntrySections } from '../../lib/wiki/sections.js'
import { validateWikiDraft } from '../../lib/wiki/compile.js'
import { WikiStore } from '../../lib/wiki/store.js'
import { historyUnits, keywordQueryBuilder, messageRanges, retrievalMetrics } from './dolphinbench-history.mjs'
import { exactExtractiveSections, selectOfficialEvidence } from './qasper-official.mjs'

const { values: options } = parseArgs({ options: {
  dataset: { type: 'string' }, output: { type: 'string', default: '.dolphinbench-results' },
  persona: { type: 'string' }, questions: { type: 'string' }, limit: { type: 'string' },
  query: { type: 'string', default: 'raw' }, 'existing-run': { type: 'string' },
  'source-only': { type: 'boolean', default: false },
} })
if (!options.dataset) throw Error('Run test/benchmarks/evaluate-dolphinbench.py to prepare the dataset')
const data = JSON.parse(await readFile(resolve(options.dataset), 'utf8'))
const positiveInt = value => {
  if (value === undefined) return undefined
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < 1) throw Error(`Expected positive integer: ${value}`)
  return number
}
const questionLimit = positiveInt(options.questions)
const limit = positiveInt(options.limit)
if (limit > 10) throw Error('Full-mode limit must be at most 10')
if (!['raw', 'keywords'].includes(options.query)) throw Error('query must be raw or keywords')
if (options['existing-run'] && options['source-only']) throw Error('Existing run replays require Wiki pages')
const personas = [...new Set(data.messages.map(message => message.persona))].sort()
const selectedPersonas = options.persona ? [options.persona] : personas
if (selectedPersonas.some(persona => !personas.includes(persona))) throw Error(`Unknown persona: ${options.persona}`)
const output = resolve(options.output)
await mkdir(output, { recursive: true })
const runRoot = await mkdtemp(join(output, 'dolphinbench-'))

const fingerprint = createHash('sha256')
for (const file of ['knowledge-retrieval.ts', 'kb-search-tools.ts', 'local-provider.ts', 'retrieval-passages.ts', 'retrieval/adaptive-search.ts', 'wiki/sections.ts']) {
  fingerprint.update(await readFile(new URL(`../../src/${file}`, import.meta.url)))
}
const codeFingerprint = fingerprint.digest('hex')
let commit = 'unknown'
try {
  const head = (await readFile(new URL('../../.git/HEAD', import.meta.url), 'utf8')).trim()
  commit = head.startsWith('ref: ') ? (await readFile(new URL(`../../.git/${head.slice(5)}`, import.meta.url), 'utf8')).trim() : head
} catch { /* source archive */ }

const scopes = [], rows = []
for (const persona of selectedPersonas) {
  const messages = data.messages.filter(message => message.persona === persona)
  const facts = new Map(data.facts.filter(fact => fact.persona === persona).map(fact => [fact.fact_id, fact]))
  const tests = data.tests.filter(test => test.persona === persona).slice(0, questionLimit)
  const messageIds = new Set(messages.map(message => message.message_id))
  if (messageIds.size !== messages.length) throw Error(`Duplicate message ID: ${persona}`)
  for (const test of tests) {
    if (!test.required_fact_ids.length || test.required_fact_ids.some(id => !facts.has(id))) throw Error(`Invalid required facts: ${persona}/${test.test_id}`)
    for (const id of test.required_fact_ids) {
      const sources = facts.get(id).source_message_ids
      if (!sources.length || sources.some(source => !messageIds.has(source))) throw Error(`Missing source message: ${persona}/${test.test_id}/${id}`)
    }
  }

  const dbRoot = join(runRoot, persona)
  await mkdir(dbRoot, { recursive: true })
  if (options['existing-run']) await copyFile(join(resolve(options['existing-run']), persona, 'knowledge.sqlite'), join(dbRoot, 'knowledge.sqlite'))
  const provider = new LocalKnowledgeProvider(join(dbRoot, 'knowledge.sqlite'), { sourceSearchRoots: [dbRoot] })
  const wiki = new WikiStore(provider.db)
  const references = new Map(), ranges = new Map()
  const units = historyUnits(messages)
  const queryFor = options.query === 'keywords' ? keywordQueryBuilder(units) : request => request
  const stats = { persona, messages: messages.length, facts: facts.size, tests: tests.length, entries: 0,
    wikiPages: 0, bases: 0, parsedSections: 0, parsedChunks: 0, unmappedCandidateIntervals: 0, unmappedPassages: 0 }
  const start = performance.now()
  let base, pagesInBase = 0
  try {
    for (const unit of units) {
      if (!options['existing-run'] && (!base || pagesInBase >= 180)) {
        base = await provider.createKnowledgeBase({ name: `${persona} history ${++stats.bases}`, description: '', defaultTags: [],
          extractionInstructions: '', writebackPolicy: 'conservative' })
        pagesInBase = 0
      }
      const title = `History ${unit.week} (${unit.index + 1})`
      const parsed = extractArtifactContent('md', Buffer.from(unit.body, 'utf8'), 50_000)
      if (parsed.kind !== 'text' || parsed.truncated) throw Error(`DSH parsing failed: ${persona}/${unit.index}`)
      let entry
      if (options['existing-run']) {
        const matches = provider.db.prepare("SELECT id FROM knowledge_entries WHERE title=? AND body=? AND status='active'").all(title, parsed.text)
        if (matches.length !== 1) throw Error(`Frozen history does not match ${persona}/${unit.index}`)
        entry = await provider.get(matches[0].id)
      } else entry = await provider.create({ knowledgeBaseId: base.id, group: 'History', type: 'fact', confidence: 1,
        title, body: parsed.text, tags: [], scope: { kind: 'global' } })
      const sections = splitEntrySections(entry.body, entry.title)
      stats.entries++
      stats.parsedSections += sections.length
      stats.parsedChunks += sections.reduce((sum, section) => sum + section.chunks.length, 0)
      const ids = unit.messages.map(message => message.original)
      const sourceRanges = messageRanges(entry.body, unit.messages)
      stats.unmappedCandidateIntervals += sourceRanges.missing.length
      references.set(entry.id, ids)
      ranges.set(entry.id, sourceRanges)

      if (!options['source-only']) {
        const slug = `dolphin-${createHash('sha256').update(`${persona}:${unit.index}`).digest('hex').slice(0, 24)}`
        const draft = { title, slug, summary: unit.messages[0].text.replace(/\s+/gu, ' ').slice(0, 240), links: [],
          sections: exactExtractiveSections(entry.body, sections) }
        const gate = validateWikiDraft(draft, { knownChunkIds: new Set(sections.flatMap(section => section.chunks.map(chunk => chunk.id))),
          documentSections: sections.map(section => section.heading), existingSlugs: new Set() })
        if (gate.status !== 'done') throw Error(`Wiki gate failed ${persona}/${unit.index}: ${JSON.stringify(gate.issues)}`)
        if (!options['existing-run']) wiki.upsertPage({ draft, kbId: base.id, status: gate.status, issues: gate.issues, pipelineVersion: 1,
          promptHash: 'dolphinbench-extractive-no-llm-v1', changeKind: 'ingest', meta: { sources: [title] } })
        const page = wiki.getPage(slug)
        if (!page || page.title !== title || page.kbId !== entry.knowledgeBaseId || page.status !== 'done') throw Error(`Wiki page not stored: ${slug}`)
        const wikiRanges = messageRanges(page.contentMd, unit.messages, true)
        stats.unmappedCandidateIntervals += wikiRanges.missing.length
        references.set(`wiki:${slug}`, ids)
        ranges.set(`wiki:${slug}`, wikiRanges)
        stats.wikiPages++
        pagesInBase++
      }
    }
    const bases = await provider.listKnowledgeBases()
    const visible = (await Promise.all(bases.filter(base => base.status === 'active').map(base => provider.listWikiPages(base.id)))).flat().length
    if (visible !== stats.wikiPages) throw Error(`Wiki visibility mismatch: ${persona}`)
    if (options['existing-run']) {
      if (provider.db.prepare("SELECT count(*) AS n FROM knowledge_entries WHERE status='active'").get().n !== units.length) throw Error(`Frozen source count mismatch: ${persona}`)
      stats.bases = provider.db.prepare("SELECT count(DISTINCT knowledge_base_id) AS n FROM knowledge_entries WHERE status='active'").get().n
    }
    if (stats.unmappedCandidateIntervals) console.error(`${persona}: ${stats.unmappedCandidateIntervals} candidate intervals could not align`)
    stats.ingestionMs = performance.now() - start
    console.error(`${persona}: ingested ${messages.length} messages into ${stats.entries} entries, ${stats.wikiPages} Wiki pages`)
    const search = tracedSearch(provider)
    const tool = search.tool
    if (!tool) throw Error('kb_search registration missing')
    for (const [index, test] of tests.entries()) {
      const requiredFacts = test.required_fact_ids.map(id => facts.get(id))
      const sessionId = `dolphin-${basename(runRoot)}-${persona}-${test.test_id}`
      const query = queryFor(test.request)
      const begin = performance.now()
      const response = await tool.execute({ query, mode: 'full', ...(limit === undefined ? {} : { limit }) },
        { callId: sessionId, signal: new AbortController().signal, agent: { session: { id: sessionId, header: { cwd: dbRoot }, snapshotEvents: () => [] } } })
      const latencyMs = performance.now() - begin
      const snapshot = provider.trinity.listRetrievalSnapshots(sessionId, 1)[0]
      const returned = [...response.matchAll(/^\[\d+\] .*?\| id: `([^`]+)`/gm)].map(match => match[1])
      if (returned.length !== (snapshot?.references.length ?? 0) || returned.some((id, rank) => snapshot.references[rank].readId !== id)) {
        throw Error(`Snapshot mismatch: ${persona}/${test.test_id}`)
      }
      const reachable = new Set(returned.flatMap(id => {
        if (!references.has(id)) throw Error(`Unknown returned reference: ${id}`)
        return references.get(id)
      }))
      const top10 = new Set(returned.slice(0, 10).flatMap(id => references.get(id)))
      const selected = selectOfficialEvidence(snapshot, ranges, limit === undefined ? 6 : returned.length)
      stats.unmappedPassages += selected.unmapped
      const visibleIds = [...new Set(selected.evidence)]
      const goldMessageIds = [...new Set(requiredFacts.flatMap(fact => fact.source_message_ids))]
      const firstHit = returned.findIndex(id => references.get(id).some(messageId => goldMessageIds.includes(messageId)))
      rows.push({ persona, testId: test.test_id, date: test.date, request: test.request, query,
        requiredFactIds: test.required_fact_ids, goldMessageIds, returned, reachableMessageIds: [...reachable],
        visibleMessageIds: visibleIds, reachable: retrievalMetrics(reachable, requiredFacts),
        reachableAt10: retrievalMetrics(top10, requiredFacts), visible: retrievalMetrics(visibleIds, requiredFacts),
        firstHitRank: firstHit < 0 ? null : firstHit + 1, latencyMs, responseChars: response.length, counts: snapshot?.counts ?? null })
      await appendFile(join(runRoot, 'search-traces.jsonl'), JSON.stringify({ row: rows.at(-1), trace: search.take(response) }) + '\n')
      if ((index + 1) % 25 === 0) {
        console.error(`${persona}: queried ${index + 1}/${tests.length}; ${Math.round(latencyMs)} ms last query`)
        await writeFile(join(runRoot, 'queries.partial.json'), JSON.stringify(rows))
      }
    }
    scopes.push(stats)
  } finally { await provider.close() }
}

function aggregate(items) {
  const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length
  const scores = field => Object.fromEntries(['precision', 'recall', 'f1', 'complete', 'factRecall'].map(key =>
    [key, mean(items.map(row => row[field][key]))]))
  const latency = items.map(row => row.latencyMs).sort((a, b) => a - b)
  const percentile = p => latency[Math.max(0, Math.ceil(latency.length * p) - 1)]
  return { tests: items.length, reachable: scores('reachable'), reachableAt10: scores('reachableAt10'), visible: scores('visible'),
    hitAt10: mean(items.map(row => Number(row.firstHitRank !== null && row.firstHitRank <= 10))),
    emptyRate: mean(items.map(row => Number(row.returned.length === 0))), meanReferences: mean(items.map(row => row.returned.length)), latencyP50Ms: percentile(.5), latencyP95Ms: percentile(.95) }
}
const metrics = { all: aggregate(rows), ...Object.fromEntries(selectedPersonas.map(persona => [persona, aggregate(rows.filter(row => row.persona === persona))])) }
const report = { benchmark: 'DolphinBench retrieval diagnostic', source: data.source, revision: data.revision, datasetFiles: data.files,
  commit, sourceFingerprint: codeFingerprint, runAt: new Date().toISOString(), options: { personas: selectedPersonas,
    query: options.query === 'raw' ? 'raw task request' : 'three lowest-frequency in-corpus request keywords', unit: 'chronological week, split at 45000 characters', limit: limit ?? 'adaptive',
    reusedCorpus: !!options['existing-run'],
    wiki: options['source-only'] ? 'none' : 'exact-extractive-no-llm', llmCalls: 0 }, scopes, metrics }
await writeFile(join(runRoot, 'report.json'), JSON.stringify(report, null, 2))
await writeFile(join(runRoot, 'queries.json'), JSON.stringify(rows, null, 2))
const pct = value => `${(value * 100).toFixed(2)}%`
const markdown = ['# DolphinBench — DSH no-LLM historical message retrieval', '',
  `- Dataset revision: ${data.revision}; source: ${data.source}`, `- Commit: ${commit}; source fingerprint: ${codeFingerprint}`,
  `- Messages: ${scopes.reduce((sum, scope) => sum + scope.messages, 0)}; tests: ${rows.length}; LLM calls: 0`,
  `- Query: ${report.options.query}; chronological weekly documents; limit ${limit ?? 'adaptive'}; Wiki: ${report.options.wiki}`, '',
  '| Persona | Tasks | Reachable P | Reachable R | Visible P | Visible R | Visible F1 | All messages visible | Complete-fact recall (visible) | P50 ms | P95 ms |',
  '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ...Object.entries(metrics).map(([persona, m]) => `| ${persona} | ${m.tests} | ${pct(m.reachable.precision)} | ${pct(m.reachable.recall)} | ${pct(m.visible.precision)} | ${pct(m.visible.recall)} | ${pct(m.visible.f1)} | ${pct(m.visible.complete)} | ${pct(m.visible.factRecall)} | ${m.latencyP50Ms.toFixed(2)} | ${m.latencyP95Ms.toFixed(2)} |`), '',
  '## Protocol', '',
  '- Each persona has a separate SQLite knowledge base and only their released history messages are ingested. History is frozen before all tasks.',
  '- Required fact IDs and their source message IDs are read only by the evaluator. Related messages, test grading criteria, app state and fact statements are not used by retrieval.',
  '- Keyword mode selects up to three rare request terms that occur in the history corpus, excluding ordinary stopwords. It uses neither fact statements nor gold message IDs.',
  '- Reachable evidence counts every message in returned source/Wiki references. Visible evidence maps actual displayed passages to source message IDs via precomputed coordinates, deduplicated by message ID. Unmapped excerpts are counted as false positives.',
  '- Metrics use the union of source message IDs for required facts, macro-averaged over tasks. A fact counts as covered only if all its annotated source messages are returned. `reachableAt10` uses the first ten reference positions.',
  '- This retrieval diagnostic does not execute simulated apps, generate answers, or calculate official DolphinBench action success or agent cost.', '',
  '| Persona | Entries | Wiki pages | Unmapped intervals | Unmapped excerpts | Ingestion seconds |', '|---|---:|---:|---:|---:|---:|',
  ...scopes.map(s => `| ${s.persona} | ${s.entries} | ${s.wikiPages} | ${s.unmappedCandidateIntervals} | ${s.unmappedPassages} | ${(s.ingestionMs / 1000).toFixed(2)} |`), '',
  'Per-task predictions and gold source IDs are in `queries.json`; complete metrics and source provenance are in `report.json`.', ''].join('\n')
await writeFile(join(runRoot, 'report.md'), markdown)
console.log(JSON.stringify({ report: join(runRoot, 'report.md'), ...report }, null, 2))
