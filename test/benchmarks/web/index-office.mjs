import { readFile, writeFile, mkdtemp, rename } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { LocalKnowledgeProvider } from '../../../lib/local-provider.js'
import { extractArtifactContent } from '../../../lib/artifacts/text.js'
import { splitEntrySections } from '../../../lib/wiki/sections.js'
import { validateWikiDraft } from '../../../lib/wiki/compile.js'
import { WikiStore } from '../../../lib/wiki/store.js'
import { exactExtractiveSections } from '../qasper-official.mjs'

for (const kind of process.argv.slice(2)) {
  if (!['qmsum', 'cuad', 'finance'].includes(kind)) throw Error('Unknown dataset')
  const folder = resolve('.office-results', kind)
  const docs = JSON.parse(await readFile(join(folder, 'documents.json'), 'utf8'))
  if (existsSync(join(folder, 'index', 'mapping.json'))) {
    const mapping = JSON.parse(await readFile(join(folder, 'index', 'mapping.json'), 'utf8'))
    if (mapping.length !== docs.length || mapping.some((row, i) => row.doc_id !== docs[i].doc_id)) {
      throw Error('Existing index mismatch: ' + kind)
    }
    console.log(kind, 'using existing index')
    continue
  }
  const staging = await mkdtemp(join(folder, 'index-'))
  const provider = new LocalKnowledgeProvider(join(staging, 'knowledge.sqlite'), { sourceSearchRoots: [staging] })
  const wiki = new WikiStore(provider.db)
  const mapping = []
  const bases = new Map()
  try {
    for (const doc of docs) {
      if (!bases.has(doc.scope)) {
        const base = await provider.createKnowledgeBase({ name: doc.scope || kind, description: '', defaultTags: [],
          extractionInstructions: '', writebackPolicy: 'conservative' })
        bases.set(doc.scope, base)
      }
      const base = bases.get(doc.scope)
      const parsed = extractArtifactContent('md', Buffer.from(doc.content, 'utf8'), 50_000)
      if (parsed.kind !== 'text' || parsed.truncated) throw Error('Invalid document: ' + doc.doc_id)
      const entry = await provider.create({ knowledgeBaseId: base.id, title: doc.title, body: parsed.text,
        group: kind, type: 'fact', confidence: 1, tags: [], scope: { kind: 'global' } })
      const sections = splitEntrySections(entry.body, entry.title)
      const slug = 'office-' + mapping.length
      const draft = { title: entry.title, slug, links: [], summary: entry.body.replace(/\s+/gu, ' ').slice(0, 240),
        sections: exactExtractiveSections(entry.body, sections) }
      const gate = validateWikiDraft(draft, { knownChunkIds: new Set(sections.flatMap(s => s.chunks.map(c => c.id))),
        documentSections: sections.map(s => s.heading), existingSlugs: new Set() })
      if (gate.status !== 'done') throw Error('Wiki validation failed: ' + doc.doc_id)
      wiki.upsertPage({ draft, kbId: base.id, status: gate.status, issues: gate.issues, pipelineVersion: 1,
        promptHash: 'office-extractive-v1', changeKind: 'ingest', meta: { sources: [entry.title] } })
      mapping.push({ doc_id: doc.doc_id, source: entry.id, wiki: 'wiki:' + slug, scope: doc.scope, base: base.id })
      if (mapping.length % 250 === 0) console.error(kind, mapping.length, docs.length)
    }
    const pages = (await Promise.all([...bases.values()].map(base => provider.listWikiPages(base.id)))).flat()
    if (pages.length !== docs.length) throw Error('Incomplete Wiki index')
    await writeFile(join(staging, 'mapping.json'), JSON.stringify(mapping))
  } finally {
    await provider.close()
  }
  await rename(staging, join(folder, 'index'))
  console.log(kind, mapping.length, 'indexed')
}
