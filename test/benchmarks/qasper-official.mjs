import { execFileSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const normalize = text => String(text ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim()
const codepoints = text => Array.from(text).length

// Keep every original character between the native parser's chunks, including
// the boundaries of words split at its maximum chunk length.
export function exactExtractiveSections(body, sections) {
  let cursor = 0
  return sections.map(section => {
    let start = -1
    for (const chunk of section.chunks) {
      const offset = body.indexOf(chunk.text, cursor)
      if (offset < 0) throw Error(`Cannot locate source chunk ${chunk.id}`)
      if (start < 0) start = offset
      cursor = offset + chunk.text.length
    }
    return { heading: section.heading, body: body.slice(start, cursor), citations: section.chunks.map(chunk => chunk.id) }
  })
}

// Establish source-coordinate provenance before looking at any QA annotations.
// Every interval has the verbatim candidate string required by the evaluator.
export function evidenceRanges(body, candidates, wiki = false) {
  let cursor = wiki ? Math.max(0, body.indexOf('\n## ') + 1) : 0
  const ranges = [], missing = []
  for (const candidate of candidates) {
    const text = candidate.text.replace(/\r\n?/gu, '\n')
    const needle = candidate.heading ? `## ${text}` : text
    const found = body.indexOf(needle, cursor)
    if (found < 0) { missing.push(candidate.original); continue }
    const start = found + (candidate.heading ? 3 : 0)
    cursor = found + needle.length
    ranges.push({ text: candidate.original, content: candidate.text, heading: candidate.heading, start: codepoints(body.slice(0, start)), end: codepoints(body.slice(0, cursor)) })
  }
  return { ranges, missing }
}

export function selectOfficialEvidence(snapshot, referenceRanges, detailLimit) {
  const predicted = new Set()
  let unmapped = 0
  for (const ref of (snapshot?.references ?? []).slice(0, detailLimit)) {
    if (ref.evidencePassages?.length) {
      for (const passage of ref.evidencePassages) {
        const ranges = referenceRanges.get(passage.readId)?.ranges ?? []
        const headings = (passage.heading ?? '').split(' / ').map(normalize)
        const matches = ranges.filter(range => (range.start < passage.endOffset && range.end > passage.offset)
          || (range.heading && headings.includes(normalize(range.text))))
        if (matches.length) for (const range of matches) predicted.add(range.text)
        else { const text = normalize(passage.text); if (text) predicted.add(text); unmapped++ }
      }
    } else {
      const excerpt = normalize(ref.snippet).slice(0, 220)
      if (!excerpt) continue
      const ranges = referenceRanges.get(ref.readId)?.ranges ?? []
      const matches = [...new Set(ranges.filter(range => normalize(range.content).includes(excerpt)).map(range => range.text))]
      if (matches.length === 1) predicted.add(matches[0])
      else { predicted.add(excerpt); unmapped++ }
    }
  }
  return { evidence: [...predicted], unmapped }
}

export function officialReferenceMetrics(predicted, answers, textOnly) {
  const references = answers.map(({ answer }) => answer.unanswerable ? []
    : (answer.evidence ?? []).filter(text => !textOnly || !text.includes('FLOAT SELECTED')))
  let best
  for (const gold of references) {
    const correct = new Set(gold.filter(text => predicted.includes(text))).size
    const bothEmpty = predicted.length === 0 && gold.length === 0
    const precision = bothEmpty ? 1 : predicted.length ? correct / predicted.length : 0
    const recall = bothEmpty ? 1 : gold.length ? correct / gold.length : 0
    const f1 = precision + recall ? 2 * precision * recall / (precision + recall) : 0
    const value = { precision, recall, f1, complete: Number(recall === 1), correct, predicted: predicted.length, gold: gold.length }
    if (!best || value.f1 > best.f1) best = value
  }
  if (!best) throw Error('QASPER question missing answer annotations')
  return best
}

export async function runOfficialEvaluator({ runRoot, dataset, rows, evaluator, python, prepareOnly = false }) {
  const byQuestion = new Map(rows.map(row => [row.questionId, row]))
  const gold = Object.fromEntries(Object.entries(dataset).flatMap(([paperId, paper]) => {
    const qas = paper.qas.filter(qa => byQuestion.has(qa.question_id))
    return qas.length ? [[paperId, { ...paper, qas }]] : []
  }))
  const goldPath = join(runRoot, 'official-gold.json')
  const evaluatorPath = join(runRoot, 'qasper_evaluator.py')
  const predictionsPath = join(runRoot, 'official-predictions.jsonl')
  await writeFile(goldPath, JSON.stringify(gold))
  await writeFile(evaluatorPath, evaluator)
  await writeFile(predictionsPath, rows.map(row => JSON.stringify({ question_id: row.questionId,
    predicted_answer: '', predicted_evidence: row.officialEvidence })).join('\n') + '\n')

  const result = {}
  for (const [label, flag, field] of [['allEvidence', [], 'officialAll'], ['textOnly', ['--text_evidence_only'], 'officialText']]) {
    const metrics = Object.fromEntries(['precision', 'recall', 'f1', 'complete'].map(key =>
      [key, rows.reduce((sum, row) => sum + row[field][key], 0) / rows.length]))
    if (prepareOnly) { result[label] = { ...metrics, missingPredictions: null }; continue }
    const stdout = execFileSync(python, [evaluatorPath, '--gold', goldPath, '--predictions', predictionsPath, ...flag],
      { encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' } })
    const scored = JSON.parse(stdout)
    if (scored['Missing predictions'] !== 0 || Math.abs(metrics.f1 - scored['Evidence F1']) > 1e-10) {
      throw Error(`Official evaluator mismatch: ${label}`)
    }
    await writeFile(join(runRoot, `official-${label}.json`), JSON.stringify(scored, null, 2))
    result[label] = { ...metrics, f1: scored['Evidence F1'], missingPredictions: scored['Missing predictions'] }
  }
  return result
}
