import { createHash } from 'node:crypto'

const normalize = text => String(text ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim().toLowerCase()
const key = (paperId, text) => `${paperId}:${createHash('sha256').update(normalize(text)).digest('hex')}`

// Preserve the original paragraph identities, headings and text; split only when
// needed for the plugin's 50,000-character entry limit. Never use QA labels here.
export function unitsFor(paperId, paper, official, unitMode) {
  // The original full-text LED reader uses full_text headings and paragraphs.
  const sections = official ? paper.full_text : [{ section_name: 'Abstract', paragraphs: [paper.abstract] }, ...paper.full_text]
  const units = []
  let blocks = [], paragraphs = [], headings = [], orderedEvidence = [], size = 0
  const flush = () => {
    if (!paragraphs.length) return
    const index = units.length
    units.push({ id: `${paperId}:${index}`, paperId, title: paper.title, body: blocks.join('\n\n'), paragraphs, headings, orderedEvidence })
    blocks = []; paragraphs = []; headings = []; orderedEvidence = []; size = 0
  }
  for (const section of sections) {
    const heading = String(section.section_name || 'Body').replace(/\s+/g, ' ').trim()
    if (unitMode === 'section') flush()
    let started = false
    for (const paragraph of section.paragraphs) {
      const text = String(paragraph ?? '').trim()
      if (!text) continue
      if (text.length > 40_000) throw Error(`Oversized QASPER paragraph in ${paperId}`)
      if (size + text.length + heading.length + 8 > 45_000) { flush(); started = false }
      if (!started) {
        blocks.push(`## ${heading}`); headings.push({ id: key(paperId, heading), text: heading }); size += heading.length + 5; started = true
        if (section.section_name) orderedEvidence.push({ text: heading, original: section.section_name, heading: true })
      }
      blocks.push(text); size += text.length + 2
      paragraphs.push({ id: key(paperId, text), text })
      orderedEvidence.push({ text, original: paragraph, heading: false })
    }
  }
  flush()
  return units
}
