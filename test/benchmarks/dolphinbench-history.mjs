import { evidenceRanges } from './qasper-official.mjs'

function weekStart(date) {
  const day = new Date(`${date.slice(0, 10)}T00:00:00Z`)
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7))
  return day.toISOString().slice(0, 10)
}

// Histories are frozen before queries. Only message content and timestamps enter
// DSH; fact labels, expected actions, and test requests never enter the index.
export function historyUnits(messages) {
  const units = []
  let current
  for (const message of [...messages].sort((a, b) => a.message_id.localeCompare(b.message_id))) {
    const week = weekStart(message.date)
    const text = String(message.content).replace(/\r\n?/gu, '\n').trim()
    if (!text) throw Error(`Empty message: ${message.message_id}`)
    const block = `## ${message.date}\n\n${text}`
    if (!current || current.week !== week || current.body.length + block.length + 2 > 45_000) {
      current = { index: units.length, week, body: '', messages: [] }
      units.push(current)
    }
    if (current.body) current.body += '\n\n'
    current.body += block
    current.messages.push({ text, original: message.message_id, date: message.date, heading: false })
  }
  return units
}

const stopwords = new Set('a an the is are was were be being been do does did have has had can could would should will shall may might what which who whom whose how why when where whether to of in on at as for from by and or but if than that this these those it its they them their we our you your there here i me my mine us just please now then also all some one two any about into out up down around through with without include make create send draft write add update use using used need want like ensure get set put check let keep based'.split(' '))
function queryTokens(text) {
  return [...new Set((text.toLowerCase().match(/[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*/gu) ?? [])
    .filter(term => term.length > 1 && !stopwords.has(term)))]
}

export function keywordQueryBuilder(units) {
  const frequencies = new Map()
  for (const unit of units) for (const token of queryTokens(unit.body)) frequencies.set(token, (frequencies.get(token) ?? 0) + 1)
  return request => {
    const terms = queryTokens(request).map((term, index) => ({ term, index, df: frequencies.get(term) }))
      .filter(item => item.df !== undefined).sort((a, b) => a.df - b.df || a.index - b.index).slice(0, 3)
      .sort((a, b) => a.index - b.index).map(item => item.term)
    return terms.join(' ') || request
  }
}

export function messageRanges(body, messages, wiki = false) {
  const exact = evidenceRanges(body, messages, wiki)
  if (!exact.missing.length) return exact
  // Embedded Markdown headings can cause WikiStore to insert citation lines
  // within a message. Its surrounding, ordered timestamp headings still
  // identify the entire original message without any relevance annotations.
  let cursor = 0
  const starts = messages.map(message => {
    const marker = `## ${message.date}\n`
    let index = body.indexOf(marker, cursor)
    while (index > 0 && body[index - 1] !== '\n') index = body.indexOf(marker, index + marker.length)
    if (index < 0) return null
    cursor = index + marker.length
    return { index, start: cursor }
  })
  const missing = new Set(exact.missing)
  const ranges = [...exact.ranges]
  for (const [index, message] of messages.entries()) {
    if (!missing.has(message.original) || !starts[index]) continue
    const next = starts[index + 1]
    if (!next && index + 1 < messages.length) continue
    const start = starts[index].start
    const end = next?.index ?? body.length
    ranges.push({ text: message.original, content: message.text, heading: false,
      start: Array.from(body.slice(0, start)).length, end: Array.from(body.slice(0, end)).length })
    missing.delete(message.original)
  }
  return { ranges, missing: [...missing] }
}

export function retrievalMetrics(predictions, facts) {
  const predicted = new Set(predictions)
  const gold = new Set(facts.flatMap(fact => fact.source_message_ids))
  const correct = [...predicted].filter(id => gold.has(id)).length
  const precision = predicted.size ? correct / predicted.size : 0
  const recall = correct / gold.size
  const f1 = precision + recall ? 2 * precision * recall / (precision + recall) : 0
  const factsCovered = facts.filter(fact => fact.source_message_ids.every(id => predicted.has(id))).length
  return { precision, recall, f1, complete: Number(correct === gold.size), factRecall: factsCovered / facts.length,
    predicted: predicted.size, correct, gold: gold.size }
}
