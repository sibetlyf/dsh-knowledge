import { createHash } from 'node:crypto'
import { appendFile, readFile, writeFile, mkdir, mkdtemp, rename, copyFile } from 'node:fs/promises'
import { resolve, join, basename } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { parseArgs } from 'node:util'
import { execFileSync } from 'node:child_process'
import { LocalKnowledgeProvider } from '../../lib/local-provider.js'
import { tracedSearch } from './search-trace.mjs'
import { extractArtifactContent } from '../../lib/artifacts/text.js'
import { splitEntrySections } from '../../lib/wiki/sections.js'
import { validateWikiDraft } from '../../lib/wiki/compile.js'
import { WikiStore } from '../../lib/wiki/store.js'
import { unitsFor } from './qasper-units.mjs'
import { exactExtractiveSections, evidenceRanges, selectOfficialEvidence, officialReferenceMetrics, runOfficialEvaluator } from './qasper-official.mjs'

const { values: options } = parseArgs({ options: {
  split: { type: 'string', default: 'test' },
  cache: { type: 'string', default: '.qasper-cache' },
  output: { type: 'string', default: '.qasper-results' },
  papers: { type: 'string' },
  questions: { type: 'string' },
  query: { type: 'string' },
  protocol: { type: 'string', default: 'native' },
  python: { type: 'string', default: 'python' },
  'prepare-official': { type: 'boolean', default: false },
  unit: { type: 'string', default: 'paper' },
  'source-only': { type: 'boolean', default: false },
  limit: { type: 'string' },
  'existing-db': { type: 'string' },
  'question-ids-file': { type: 'string' },
  'query-overrides': { type: 'string' },
  label: { type: 'string', default: 'standalone' },
} })
const split = options.split
if (!['native', 'official'].includes(options.protocol)) throw Error('protocol must be native or official')
const official = options.protocol === 'official'
options.query ??= official ? 'raw' : 'keywords'
if (!['train', 'dev', 'test'].includes(split)) throw Error('split must be train, dev or test')
if (!['raw', 'keywords', 'context'].includes(options.query)) throw Error('query must be raw, keywords or context')
if (!['paper', 'section'].includes(options.unit)) throw Error('unit must be paper or section')
const positiveInt = (value, fallback) => {
  if (value === undefined) return fallback
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < 1) throw Error(`Expected positive integer: ${value}`)
  return number
}
const paperLimit = positiveInt(options.papers, Infinity)
const questionLimit = positiveInt(options.questions, Infinity)
const limit = options.limit === undefined ? undefined : positiveInt(options.limit)
if (limit > 10) throw Error('full-mode limit must be at most 10; omit for adaptive default')
if (options['existing-db'] && (options['source-only'] || options.unit !== 'paper' || options.papers)) throw Error('Existing DB replay requires the complete paper corpus with Wiki enabled')
if (official && options['existing-db']) throw Error('Official mode requires a freshly ingested paper-scoped corpus')
const requestedIds = options['question-ids-file'] ? JSON.parse(await readFile(options['question-ids-file'], 'utf8')) : undefined
if (requestedIds && (!Array.isArray(requestedIds) || new Set(requestedIds).size !== requestedIds.length || requestedIds.some(id => typeof id !== 'string'))) throw Error('Question IDs must be a unique JSON string array')
const queryOverrides = options['query-overrides'] ? JSON.parse(await readFile(options['query-overrides'], 'utf8')) : {}
if (!queryOverrides || typeof queryOverrides !== 'object' || Array.isArray(queryOverrides) || Object.values(queryOverrides).some(query => typeof query !== 'string' || !query.trim())) throw Error('Query overrides must map question IDs to nonempty strings')

const archiveName = split === 'test' ? 'qasper-test-and-evaluator-v0.3.tgz' : 'qasper-train-dev-v0.3.tgz'
const sourceUrl = `https://qasper-dataset.s3.us-west-2.amazonaws.com/${archiveName}`
const cache = resolve(options.cache)
const output = resolve(options.output)
await mkdir(cache, { recursive: true })
await mkdir(output, { recursive: true })
const runRoot = await mkdtemp(join(output, `qasper-${split}-`))
if (options['existing-db']) await copyFile(resolve(options['existing-db']), join(runRoot, 'knowledge.sqlite'))
const sourceFingerprint = createHash('sha256')
for (const file of ['knowledge-retrieval.ts', 'kb-search-tools.ts', 'local-provider.ts', 'retrieval-passages.ts', 'retrieval/adaptive-search.ts', 'kb-tools.ts', 'domain.ts']) {
  sourceFingerprint.update(await readFile(new URL(`../../src/${file}`, import.meta.url)))
}

async function getArchive(name) {
  const archivePath = join(cache, name)
  let archive
  try { archive = await readFile(archivePath) } catch (error) {
    if (error.code !== 'ENOENT') throw error
    const url = `https://qasper-dataset.s3.us-west-2.amazonaws.com/${name}`
    console.error(`Downloading ${url}`)
    const response = await fetch(url, { signal: AbortSignal.timeout(180_000) })
    if (!response.ok) throw Error(`QASPER download failed: HTTP ${response.status}`)
    archive = Buffer.from(await response.arrayBuffer())
    const partial = `${archivePath}.${process.pid}.partial`
    await writeFile(partial, archive)
    await rename(partial, archivePath)
  }
  return archive
}

function tarMember(archive, member) {
  // Extract only the named member, without writing archive paths to disk.
  const tar = gunzipSync(archive)
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512)
    const name = header.subarray(0, 100).toString().split('\0')[0]
    if (!name) break
    const size = parseInt(header.subarray(124, 136).toString().replace(/\0/g, '').trim(), 8)
    if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > tar.length) throw Error('Invalid QASPER tar member')
    if (basename(name) === member) {
      return tar.subarray(offset + 512, offset + 512 + size)
    }
    offset += 512 + Math.ceil(size / 512) * 512
  }
  throw Error(`Archive missing ${member}`)
}

const normalize = text => String(text ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim().toLowerCase()
const words = text => String(text).match(/[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*/gu) ?? []
const stopwords = new Set('a an the is are was were be being been do does did have has had can could would should will shall may might what which who whom whose how why when where whether to of in on at as for from with by and or but if than that this these those it its they them their we our you your there here paper study work authors author researchers research results model models method methods approach approaches use used using proposed dataset data'.split(' '))
const tokens = text => [...new Set(words(text).map(word => word.toLowerCase()).filter(word => word.length > 1 && !stopwords.has(word)))]
const key = (paperId, text) => `${paperId}:${createHash('sha256').update(normalize(text)).digest('hex')}`
const archive = await getArchive(archiveName)
const dataset = JSON.parse(tarMember(archive, `qasper-${split}-v0.3.json`).toString('utf8'))
const sha256 = createHash('sha256').update(archive).digest('hex')
const evaluator = official ? tarMember(split === 'test' ? archive : await getArchive('qasper-test-and-evaluator-v0.3.tgz'), 'qasper_evaluator.py') : undefined
const papers = Object.entries(dataset).slice(0, paperLimit)
const frequencies = new Map()
for (const [, paper] of papers) {
  for (const token of tokens([paper.title, paper.abstract, ...paper.full_text.flatMap(section => section.paragraphs)].join(' '))) {
    frequencies.set(token, (frequencies.get(token) ?? 0) + 1)
  }
}
function keywords(text, count) {
  const terms = tokens(text)
  return terms.map((term, index) => ({ term, index, df: frequencies.get(term) ?? Infinity }))
    .sort((a, b) => a.df - b.df || a.index - b.index).slice(0, count)
    .sort((a, b) => a.index - b.index).map(item => item.term)
}
function queryFor(paper, question) {
  if (options.query === 'raw') return question.trim()
  const terms = keywords(question, 3)
  if (options.query === 'context') terms.unshift(...keywords(paper.title, 2))
  return [...new Set(terms)].join(' ') || question.trim()
}

const provider = new LocalKnowledgeProvider(join(runRoot, 'knowledge.sqlite'), { sourceSearchRoots: [runRoot] })
const wiki = new WikiStore(provider.db)
const references = new Map()
const paragraphIds = new Map()
const paperBases = new Map()
const officialRanges = new Map()
const statistics = { entries: 0, wikiPages: 0, parsedSections: 0, parsedChunks: 0, paragraphs: 0, textEvidenceUnits: 0, truncated: 0, wikiGateFailures: 0, knowledgeBases: 0 }
const ingestionStart = performance.now()
let base
let countInBase = 0
async function nextBase(paperId) {
  // listWikiPages currently exposes at most 200 pages per knowledge base.
  base = await provider.createKnowledgeBase({ name: `QASPER ${++statistics.knowledgeBases}`, description: '', defaultTags: [], extractionInstructions: '', writebackPolicy: 'conservative' })
  countInBase = 0
  if (official) paperBases.set(paperId, [...(paperBases.get(paperId) ?? []), base])
}

function createExtractiveWiki(entry, unit, sections) {
  const slug = `qasper-${createHash('sha256').update(unit.id).digest('hex').slice(0, 24)}`
  const draft = {
    title: entry.title, slug, summary: unit.paragraphs[0].text.replace(/\s+/g, ' ').slice(0, 240), links: [],
    sections: official ? exactExtractiveSections(entry.body, sections)
      : sections.map(section => ({ heading: section.heading, body: section.chunks.map(chunk => chunk.text).join('\n\n'), citations: section.chunks.map(chunk => chunk.id) })),
  }
  const gate = validateWikiDraft(draft, {
    knownChunkIds: new Set(sections.flatMap(section => section.chunks.map(chunk => chunk.id))),
    documentSections: sections.map(section => section.heading), existingSlugs: new Set(),
  })
  if (gate.status !== 'done') { statistics.wikiGateFailures++; throw Error(`Extractive Wiki gate: ${JSON.stringify(gate.issues)}`) }
  wiki.upsertPage({ draft, kbId: entry.knowledgeBaseId, status: gate.status, issues: gate.issues,
    pipelineVersion: 1, promptHash: official ? 'qasper-extractive-exact-no-llm-v1' : 'qasper-extractive-no-llm-v1', changeKind: 'ingest', meta: { sources: [entry.title] } })
  const stored = wiki.getPage(slug)
  if (!stored) throw Error(`Wiki page missing after write: ${slug}`)
  return { slug, content: stored.contentMd }
}

function existingExtractiveWiki(unit) {
  const slug = `qasper-${createHash('sha256').update(unit.id).digest('hex').slice(0, 24)}`
  const page = wiki.getPage(slug)
  if (!page || page.status !== 'done') throw Error(`Frozen corpus Wiki page missing: ${slug}`)
  return { slug, content: page.contentMd }
}

function registerReference(readId, unit, body, kind) {
  const norm = normalize(body)
  const covered = new Set([...unit.paragraphs, ...unit.headings].filter(p => norm.includes(normalize(p.text))).map(p => p.id))
  references.set(readId, { unitId: unit.id, paperId: unit.paperId, covered, kind })
  if (official) officialRanges.set(readId, evidenceRanges(body, unit.orderedEvidence, kind === 'wiki'))
}
const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null
function metric(predicted, gold) {
  const correct = [...predicted].filter(id => gold.has(id)).length
  const precision = predicted.size ? correct / predicted.size : 0
  const recall = gold.size ? correct / gold.size : 0
  return { correct, gold: gold.size, precision, recall, f1: precision + recall ? 2 * precision * recall / (precision + recall) : 0, complete: recall === 1 ? 1 : 0 }
}
function bestAnnotation(predicted, annotations) {
  return annotations.map(gold => metric(predicted, gold)).sort((a, b) => b.f1 - a.f1 || b.recall - a.recall)[0] ?? null
}
const percentile = (sorted, p) => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? null

try {
  for (const [paperIndex, [paperId, paper]] of papers.entries()) {
    const units = unitsFor(paperId, paper, official, options.unit)
    const ids = new Set(), paragraphSet = new Set()
    if (official) await nextBase(paperId)
    for (const unit of units) {
      if (!options['existing-db'] && (!base || countInBase >= 180)) await nextBase(paperId)
      countInBase++
      const parsed = extractArtifactContent('md', Buffer.from(unit.body, 'utf8'), 50_000)
      if (parsed.kind !== 'text' || parsed.truncated) { statistics.truncated++; throw Error(`DSH parse failed: ${unit.id}`) }
      const title = unit.title.replace(/\s+/g, ' ').slice(0, 175) + (units.length > 1 ? ` [${unit.id.split(':').at(-1)}]` : '')
      let entry
      if (options['existing-db']) {
        const matches = provider.db.prepare('SELECT id FROM knowledge_entries WHERE title=? AND body=? AND status=\'active\'').all(title, parsed.text)
        if (matches.length !== 1) throw Error(`Frozen corpus source match count ${matches.length}: ${unit.id}`)
        entry = await provider.get(matches[0].id)
      } else {
        entry = await provider.create({ knowledgeBaseId: base.id, group: 'QASPER', type: 'fact', confidence: 1,
          title, body: parsed.text, tags: [], scope: { kind: 'global' } })
      }
      statistics.entries++
      const sections = splitEntrySections(entry.body, entry.title)
      statistics.parsedSections += sections.length
      statistics.parsedChunks += sections.reduce((sum, section) => sum + section.chunks.length, 0)
      for (const paragraph of unit.paragraphs) { ids.add(paragraph.id); paragraphSet.add(paragraph.id) }
      for (const heading of unit.headings) ids.add(heading.id)
      registerReference(entry.id, unit, entry.body, 'source')
      if (!options['source-only']) {
        const page = options['existing-db'] ? existingExtractiveWiki(unit) : createExtractiveWiki(entry, unit, sections)
        registerReference(`wiki:${page.slug}`, unit, page.content, 'wiki')
        statistics.wikiPages++
      }
    }
    paragraphIds.set(paperId, ids)
    statistics.paragraphs += paragraphSet.size
    statistics.textEvidenceUnits += ids.size
    if ((paperIndex + 1) % 50 === 0) console.error(`Imported ${paperIndex + 1}/${papers.length} papers, ${statistics.wikiPages} Wiki pages`)
  }
  const activeBases = await provider.listKnowledgeBases()
  const visibleWikiPages = (await Promise.all(activeBases.filter(base => base.status === 'active').map(base => provider.listWikiPages(base.id)))).flat().length
  if (visibleWikiPages !== statistics.wikiPages) throw Error(`Wiki visibility mismatch: ${visibleWikiPages}/${statistics.wikiPages}`)
  if (options['existing-db']) {
    const count = provider.db.prepare("SELECT count(*) AS n FROM knowledge_entries WHERE status='active'").get().n
    if (count !== statistics.entries) throw Error(`Frozen corpus entry count mismatch: ${count}/${statistics.entries}`)
    statistics.knowledgeBases = provider.db.prepare('SELECT count(DISTINCT knowledge_base_id) AS n FROM knowledge_entries').get().n
    statistics.reusedCorpus = true
  }
  statistics.ingestionMs = Math.round(performance.now() - ingestionStart)
  let targetBases = []
  const scopedProvider = official ? new Proxy(provider, { get(target, property) {
    if (property === 'listKnowledgeBases') return async () => targetBases
    if (property === 'list') return async request => {
      const results = await Promise.all(targetBases.map(base => target.list({ ...request, knowledgeBaseId: base.id })))
      return { items: results.flatMap(result => result.items).slice(0, request.limit) }
    }
    const value = Reflect.get(target, property, target)
    return typeof value === 'function' ? value.bind(target) : value
  } }) : provider
  const search = tracedSearch(scopedProvider)
  const tool = search.tool
  if (!tool) throw Error('kb_search registration missing')
  const allQuestions = papers.flatMap(([paperId, paper]) => paper.qas.map(qa => ({ paperId, paper, qa })))
  const questionById = new Map(allQuestions.map(item => [item.qa.question_id, item]))
  const questions = (requestedIds ? requestedIds.map(id => {
    if (!questionById.has(id)) throw Error(`Unknown question ID: ${id}`)
    return questionById.get(id)
  }) : allQuestions).slice(0, questionLimit)
  const rows = []
  let unmappedEvidence = 0, figureEvidence = 0, excludedQuestions = 0
  for (const [index, { paperId, paper, qa }] of questions.entries()) {
    if (official) targetBases = paperBases.get(paperId) ?? []
    const annotations = []
    const highlights = []
    let allUnanswerable = true
    for (const { answer } of qa.answers) {
      if (answer.unanswerable) continue
      allUnanswerable = false
      const gold = new Set()
      for (const evidence of answer.evidence ?? []) {
        if (evidence.startsWith('FLOAT SELECTED')) { figureEvidence++; continue }
        const id = key(paperId, evidence)
        if (!paragraphIds.get(paperId).has(id)) unmappedEvidence++
        gold.add(id)
      }
      if (gold.size) { annotations.push(gold); highlights.push((answer.highlighted_evidence ?? []).filter(text => !text.startsWith('FLOAT SELECTED')).map(normalize).filter(Boolean)) }
    }
    if (!allUnanswerable && !annotations.length) excludedQuestions++
    const query = queryOverrides[qa.question_id] ?? queryFor(paper, qa.question)
    const sessionId = `qasper-${basename(runRoot)}-${index}`
    const start = performance.now()
    const response = await tool.execute({ query, mode: 'full', ...(limit === undefined ? {} : { limit }) }, {
      callId: sessionId, signal: new AbortController().signal, agent: { session: { id: sessionId, header: { cwd: runRoot }, snapshotEvents: () => [] } },
    })
    const latencyMs = performance.now() - start
    const ids = [...response.matchAll(/^\[\d+\] .*?\| id: `([^`]+)`/gm)].map(match => match[1])
    const snapshot = provider.trinity.listRetrievalSnapshots(sessionId, 1)[0]
    if (ids.length !== (snapshot?.references.length ?? 0) || ids.some((id, rank) => snapshot.references[rank].readId !== id)) throw Error(`Returned references differ from snapshot: ${qa.question_id}`)
    const returned = ids.map(id => { if (!references.has(id)) throw Error(`Unknown reference ${id}`); return references.get(id) })
    const evidencePredicted = new Set(returned.flatMap(ref => [...ref.covered]))
    const snippets = response.split('\n').filter(line => /^    \S/.test(line)).map(normalize)
    const highlightRecall = highlights.filter(list => list.length).map(list => list.filter(text => snippets.some(snippet => snippet.includes(text))).length / list.length)
    const evidence = bestAnnotation(evidencePredicted, annotations)
    const rank = returned.findIndex(ref => ref.paperId === paperId)
    const uniquePapers = [...new Set(returned.map(ref => ref.paperId))]
    const row = { questionId: qa.question_id, paperId, question: qa.question, query, answerable: !allUnanswerable, evidenceScorable: annotations.length > 0,
      returned: ids.length, returnedIds: ids, returnedPapers: uniquePapers, wikiReturned: returned.filter(ref => ref.kind === 'wiki').length,
      firstPaperRank: rank < 0 ? null : rank + 1, paperPrecision: uniquePapers.includes(paperId) ? 1 / uniquePapers.length : 0,
      paperHitAt5: rank >= 0 && rank < 5 ? 1 : 0, paperHitAt10: rank >= 0 && rank < 10 ? 1 : 0,
      paperRecall: rank >= 0 ? 1 : 0, reciprocalRank: rank >= 0 ? 1 / (rank + 1) : 0,
      evidence, evidenceAt5: bestAnnotation(new Set(returned.slice(0, 5).flatMap(ref => [...ref.covered])), annotations),
      highlightedSnippetRecall: highlightRecall.length ? Math.max(...highlightRecall) : null,
      predictedEvidenceUnits: evidencePredicted.size, goldEvidenceUnits: annotations.map(set => set.size), latencyMs, responseChars: response.length,
      empty: ids.length === 0, graphHits: snapshot?.counts.graphHits ?? 0 }
    if (official) {
      if (returned.some(ref => ref.paperId !== paperId)) throw Error(`Official scope leaked across papers: ${qa.question_id}`)
      const selected = selectOfficialEvidence(snapshot, officialRanges, limit === undefined ? 6 : ids.length)
      row.officialEvidence = selected.evidence
      row.officialUnmappedPassages = selected.unmapped
      row.officialAll = officialReferenceMetrics(selected.evidence, qa.answers, false)
      row.officialText = officialReferenceMetrics(selected.evidence, qa.answers, true)
    }
    rows.push(row)
    await appendFile(join(runRoot, 'search-traces.jsonl'), JSON.stringify({ row, trace: search.take(response) }) + '\n')
    if ((index + 1) % 50 === 0) console.error(`Queried ${index + 1}/${questions.length}; ${Math.round(latencyMs)} ms last query`)
    if ((index + 1) % 100 === 0) await writeFile(join(runRoot, 'queries.partial.json'), JSON.stringify(rows))
  }
  const answerable = rows.filter(row => row.answerable)
  const scorable = rows.filter(row => row.evidenceScorable)
  const unanswerable = rows.filter(row => !row.answerable)
  const latencies = rows.map(row => row.latencyMs).sort((a, b) => a - b)
  const evidenceSummary = field => Object.fromEntries(['precision', 'recall', 'f1', 'complete'].map(name => [name, mean(scorable.map(row => row[field][name]))]))
  const metrics = { paperPrecision: mean(answerable.map(row => row.paperPrecision)), paperRecall: mean(answerable.map(row => row.paperRecall)),
    hitAt5: mean(answerable.map(row => row.paperHitAt5)), hitAt10: mean(answerable.map(row => row.paperHitAt10)), mrr: mean(answerable.map(row => row.reciprocalRank)),
    reachableEvidence: evidenceSummary('evidence'), reachableEvidenceAt5: evidenceSummary('evidenceAt5'),
    highlightedSnippetRecall: mean(scorable.map(row => row.highlightedSnippetRecall).filter(value => value !== null)),
    unanswerableEmptyRate: mean(unanswerable.map(row => Number(row.empty))), answerableEmptyRate: mean(answerable.map(row => Number(row.empty))),
    meanReturned: mean(rows.map(row => row.returned)), meanWikiReturned: mean(rows.map(row => row.wikiReturned)), graphHits: rows.reduce((sum, row) => sum + row.graphHits, 0),
    latencyP50Ms: percentile(latencies, .5), latencyP95Ms: percentile(latencies, .95), meanResponseChars: mean(rows.map(row => row.responseChars)) }
  if (official) {
    metrics.official = await runOfficialEvaluator({ runRoot, dataset, rows, evaluator, python: options.python, prepareOnly: options['prepare-official'] })
    statistics.officialEvaluatorVerified = !options['prepare-official']
    statistics.officialUnmappedCandidates = [...officialRanges.values()].reduce((sum, value) => sum + value.missing.length, 0)
    statistics.officialUnmappedPassages = rows.reduce((sum, row) => sum + row.officialUnmappedPassages, 0)
  }
  let commit = 'unknown'
  try {
    commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  } catch {
    try {
      const head = (await readFile(new URL('../../.git/HEAD', import.meta.url), 'utf8')).trim()
      commit = head.startsWith('ref: ') ? (await readFile(new URL(`../../.git/${head.slice(5)}`, import.meta.url), 'utf8')).trim() : head
    } catch { /* source archive */ }
  }
  const report = { source: sourceUrl, archiveSha256: sha256, split, commit, node: process.version, runAt: new Date().toISOString(), label: options.label,
    sourceFingerprint: sourceFingerprint.digest('hex'), questionIdsSha256: createHash('sha256').update(JSON.stringify(questions.map(q => q.qa.question_id))).digest('hex'),
    options: { protocol: options.protocol, query: options.query, overriddenQueries: Object.keys(queryOverrides).length, unit: options.unit, limit: limit ?? 'adaptive', wiki: options['source-only'] ? 'none' : official ? 'exact-extractive-no-llm' : 'extractive-no-llm', llmCalls: 0, reusedCorpus: !!options['existing-db'] },
    fullSplitPapers: Object.keys(dataset).length, fullSplitQuestions: Object.values(dataset).reduce((sum, paper) => sum + paper.qas.length, 0),
    papers: papers.length, questions: rows.length, answerable: answerable.length, unanswerable: unanswerable.length, scorableEvidenceQuestions: scorable.length,
    excludedQuestions, unmappedEvidence, figureEvidence, statistics, metrics }
  await writeFile(join(runRoot, 'report.json'), JSON.stringify(report, null, 2))
  await writeFile(join(runRoot, 'queries.json'), JSON.stringify(rows, null, 2))
  const pct = value => value === null ? 'N/A' : `${(value * 100).toFixed(2)}%`
  const num = value => value === null ? 'N/A' : value.toFixed(2)
  const markdown = [
    '# QASPER — DSH Knowledge kb_search evaluation', '',
    `- Commit: ${commit}; stage: ${options.label}; source fingerprint: ${report.sourceFingerprint}`, `- Dataset: QASPER v0.3 ${split}; SHA-256 ${sha256}`,
    `- Papers: ${report.papers}/${report.fullSplitPapers}; questions: ${report.questions}/${report.fullSplitQuestions}`,
    `- Answerable: ${report.answerable}; unanswerable: ${report.unanswerable}; evidence-scorable: ${report.scorableEvidenceQuestions}`,
    `- Query: ${options.query}; unit: ${options.unit}; limit: ${limit ?? 'adaptive'}; LLM calls: 0`,
    `- Entries: ${statistics.entries}; Wiki pages: ${statistics.wikiPages}; parsed sections/chunks: ${statistics.parsedSections}/${statistics.parsedChunks}; unique paragraphs: ${statistics.paragraphs}; text evidence units (paragraphs + headings): ${statistics.textEvidenceUnits}`,
    `- Wiki gate failures: ${statistics.wikiGateFailures}; parser truncation failures: ${statistics.truncated}; ingestion time: ${(statistics.ingestionMs / 1000).toFixed(2)} s`, '',
    '| Metric | Value |', '|---|---:|',
    `| Paper precision (unique papers) | ${pct(metrics.paperPrecision)} |`, `| Paper recall (target paper) | ${pct(metrics.paperRecall)} |`,
    `| Paper Hit@5 / Hit@10 | ${pct(metrics.hitAt5)} / ${pct(metrics.hitAt10)} |`, `| Paper MRR | ${num(metrics.mrr)} |`,
    `| Reachable evidence precision | ${pct(metrics.reachableEvidence.precision)} |`, `| Reachable evidence recall | ${pct(metrics.reachableEvidence.recall)} |`,
    `| Reachable evidence F1 | ${pct(metrics.reachableEvidence.f1)} |`, `| All gold text evidence reachable | ${pct(metrics.reachableEvidence.complete)} |`,
    `| Reachable evidence @5 P / R / F1 | ${pct(metrics.reachableEvidenceAt5.precision)} / ${pct(metrics.reachableEvidenceAt5.recall)} / ${pct(metrics.reachableEvidenceAt5.f1)} |`,
    `| Highlighted sentence recall in visible snippets | ${pct(metrics.highlightedSnippetRecall)} |`,
    `| Unanswerable empty / answerable empty | ${pct(metrics.unanswerableEmptyRate)} / ${pct(metrics.answerableEmptyRate)} |`,
    `| Mean returned references / Wiki refs | ${num(metrics.meanReturned)} / ${num(metrics.meanWikiReturned)} |`, `| Graph neighbor hits (total) | ${metrics.graphHits} |`,
    `| Latency P50 / P95 (ms) | ${num(metrics.latencyP50Ms)} / ${num(metrics.latencyP95Ms)} |`, `| Mean returned text characters | ${num(metrics.meanResponseChars)} |`, '',
    ...(official ? ['## Official QASPER evaluation (target paper provided)', '',
      '| Official evaluator protocol | Precision | Recall | Evidence F1 | Complete evidence |', '|---|---:|---:|---:|---:|',
      ...Object.entries(metrics.official).map(([label, metric]) => `| ${label} | ${pct(metric.precision)} | ${pct(metric.recall)} | ${pct(metric.f1)} | ${pct(metric.complete)} |`), '',
      `- ${options['prepare-official'] ? 'Official evaluator pending.' : `The archived, unmodified QASPER evaluator scored all ${rows.length} questions.`} Answer F1 is intentionally unmeasured (empty answer predictions).`,
      '- The default official score includes figure/table annotations; the official text-only switch excludes them. Figure pixels are not ingested.',
      '- DSH evidence passage coordinates map to original candidate strings without using gold annotations. Displayed heading labels count as selected evidence; unaligned excerpts remain predictions.',
      `- Unmapped candidate intervals: ${statistics.officialUnmappedCandidates}; unmapped displayed excerpts: ${statistics.officialUnmappedPassages}.`,
      '- Original full_text candidates and known-paper scope match the original baseline; raw queries are the default. Paper-level metrics above are supplemental.', ''] : []),
    '## Protocol and limitations', '',
    '- Real isolated SQLite provider, DSH Markdown extraction/section parser, real Wiki validator/store, real kb_search tool and persisted retrieval snapshots. Wiki is deterministic extractive text with chunk citations; the production LLM compiler and semantic entity extraction are not tested.',
    '- Corpus units contain only paper text and titles. Question/answer annotations are used only for query construction and scoring; keyword mode chooses up to three rare in-corpus question terms without gold answers, context mode also uses title terms. No LLM, embeddings or answer generation.',
    '- Paper precision deduplicates returned source/Wiki references by paper. Reachable evidence scores full paragraphs and section headings contained in returned references, including irrelevant text; it measures read-through coverage. Visible snippets are measured by exact normalized highlighted-evidence matches.',
    '- Evidence metrics use the best-F1 nonempty textual annotation per question; figure/table evidence and questions without textual labels are excluded from evidence scoring. Unmapped textual labels remain in the denominator. Unanswerable empty rate is diagnostic because QASPER unanswerability is paper-specific; other papers may be relevant.',
    `- Figure/table evidence annotations excluded: ${figureEvidence}; unmapped textual evidence annotations: ${unmappedEvidence}; answerable questions without textual evidence: ${excludedQuestions}.`,
    '- Full-corpus questions have an annotated target paper, but relevance of other papers is unjudged. Scores are target-based retrieval diagnostics, not exhaustive cross-paper relevance judgments.',
    official ? '- Each target paper gets a separate knowledge base. kb_search searches only that paper in official mode. Source and Wiki duplicates retain their actual ranking and are deduplicated for set metrics.'
      : '- Wiki pages are sharded across bases, 180 pages maximum per base, to honor the current provider’s 200-page listing cap; kb_search searches all active bases. Source and Wiki duplicates retain their actual ranking and are deduplicated for set metrics.',
    '', 'Per-query results are available in `queries.json`; machine-readable aggregates are in `report.json`.', '',
  ].join('\n')
  await writeFile(join(runRoot, 'report.md'), markdown)
  console.log(JSON.stringify({ report: join(runRoot, 'report.md'), ...report }, null, 2))
} finally { await provider.close() }
