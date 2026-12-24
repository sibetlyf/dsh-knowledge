import { createKbSearchTools } from '../../lib/kb-search-tools.js'

export function tracedSearch(provider, ids = new Map()) {
  let trace
  function capture({ snapshot, analysis, sourceEntries, wiki, source, ranked, direct, ...settings }) {
    const returned = new Map(snapshot.references.map((r, i) => [r.id, i + 1]))
    const kept = new Set(direct.map(r => r.id))
    const candidates = refs => refs.map((r, index) => ({
      rank: index + 1, id: r.readId, title: r.title, doc: ids.get(r.readId),
      channels: r.channels, terms: r.matchedTerms, keywordScore: r.keywordScore,
      score: r.score, confidence: r.confidence, hybridConfidence: r.hybridConfidence,
      sourceReadId: r.sourceReadId, kept: kept.has(r.id), returnedRank: returned.get(r.id),
    }))
    trace = {
      ...settings, analysis, snapshot,
      providerHits: sourceEntries.map(e => ({ id: e.id, title: e.title, doc: ids.get(e.id),
        bm25Score: e.bm25Score, providerScore: e.providerScore })),
      wiki: candidates(wiki), source: candidates(source), ranked: candidates(ranked),
    }
  }
  const tool = createKbSearchTools({}, provider, { onSearchTrace: capture }).find(item => item.name === 'kb_search')
  return {
    tool,
    take(output) {
      if (!trace) throw Error('Missing kb_search trace')
      const result = { ...trace, output }
      trace = null
      return result
    },
  }
}
