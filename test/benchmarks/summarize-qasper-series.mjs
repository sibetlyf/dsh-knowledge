import { readFile, readdir, writeFile } from 'node:fs/promises'
import { resolve, join, relative } from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: {
  series: { type: 'string', default: '.qasper-results/fix-series' },
  baseline: { type: 'string', default: '.qasper-results/qasper-test-Zxu627' },
} })
const series = resolve(values.series)
const baseline = resolve(values.baseline)
const read = async path => JSON.parse(await readFile(path, 'utf8'))
const panelIds = await read(join(series, 'panel-200.json'))
const panelSet = new Set(panelIds)
const reports = new Map()
for (const dir of await readdir(series, { withFileTypes: true })) {
  if (!dir.isDirectory()) continue
  const path = join(series, dir.name)
  try {
    const report = await read(join(path, 'report.json'))
    if (reports.has(report.label)) throw Error(`Duplicate report label: ${report.label}`)
    reports.set(report.label, { path, report })
  } catch (error) { if (error.code !== 'ENOENT') throw error }
}

const average = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null
function summarize(rows) {
  const answerable = rows.filter(row => row.answerable)
  const scorable = rows.filter(row => row.evidenceScorable)
  const latency = rows.map(row => row.latencyMs).sort((a, b) => a - b)
  const p = q => latency[Math.max(0, Math.ceil(latency.length * q) - 1)] ?? null
  return {
    paperPrecision: average(answerable.map(row => row.paperPrecision)), paperRecall: average(answerable.map(row => row.paperRecall)),
    hitAt5: average(answerable.map(row => row.paperHitAt5)), answerableEmptyRate: average(answerable.map(row => Number(row.empty))),
    reachableEvidence: Object.fromEntries(['precision', 'recall', 'f1', 'complete'].map(key => [key, average(scorable.map(row => row.evidence[key]))])),
    highlightedSnippetRecall: average(scorable.map(row => row.highlightedSnippetRecall).filter(value => value !== null)),
    latencyP50Ms: p(.5), latencyP95Ms: p(.95), meanReturned: average(rows.map(row => row.returned)), meanResponseChars: average(rows.map(row => row.responseChars)),
  }
}
const pct = value => value == null ? 'N/A' : `${(value * 100).toFixed(2)}%`
const ms = value => value == null ? 'N/A' : value.toFixed(1)
const markdownCell = value => String(value ?? '').replace(/\|/gu, '\\|').replace(/\r?\n/gu, ' ')
const names = {
  '00-baseline': '原始实现', '01-confidence': '单路置信度标尺', '02-source-fusion': '同源 RRF 融合',
  '03-keyword-coverage': '词形扩展与部分关键词召回', '04-bm25': 'BM25 二次排序', '05-cache': '解析与图谱缓存',
  '06-passages': '多段证据与可读取位置', '07-adaptive': '覆盖率感知的 Adaptive-k',
  '08-fastpath': '无类型过滤快路径及出处缓存', '09-balanced-full': '校准英文查询的精确率/召回率平衡',
}
const stages = []
const metricsRow = (name, metric) => `| ${name} | ${pct(metric.paperPrecision)} | ${pct(metric.paperRecall)} | ${pct(metric.reachableEvidence.precision)} | ${pct(metric.reachableEvidence.recall)} | ${pct(metric.reachableEvidence.complete)} | ${pct(metric.highlightedSnippetRecall)} | ${ms(metric.latencyP50Ms)} | ${ms(metric.latencyP95Ms)} | ${ms(metric.meanReturned)} |`
const header = '| 阶段 | 论文查准率 | 论文查全率 | 可读证据查准率 | 可读证据查全率 | 全部证据可读率 | 可见标注证据召回 | P50 ms | P95 ms | 平均返回引用 |'
const divider = '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|'

for (const [label, name] of Object.entries(names)) {
  const run = reports.get(label)
  if (!run) continue
  const rows = await read(join(run.path, 'queries.json'))
  const panel = rows.filter(row => panelSet.has(row.questionId))
  if (panel.length !== panelIds.length || panel.some((row, index) => row.questionId !== panelIds[index])) throw Error(`Panel mismatch: ${label}`)
  stages.push({ label, name, path: relative(series, run.path).replaceAll('\\', '/'), fingerprint: run.report.sourceFingerprint, metrics: summarize(panel) })
}

const lines = ['# DSH Knowledge — QASPER 逐项修复对照报告', '',
  '全部阶段使用同一份 416 篇论文、432 个原文条目、432 个无模型抽取式 Wiki 的隔离数据库副本，保留原始条目 ID。固定 200 道问题按 ID 哈希抽样，190 道可回答，183 道有文本证据。每阶段运行真实 `kb_search`，查询延迟为工具调用耗时。', '',
  '## 固定 200 题逐项复测', '', header, divider, ...stages.map(stage => metricsRow(stage.name, stage.metrics)), '',
  '查准率按目标论文及对应金标准证据计算，跨论文相关性未被穷举标注。可读证据指标将完整引用正文中全部段落及标题作为预测集合；可见标注证据召回直接考察实际返回文本。二者的粒度不同。', '',
  '200 题面板用于连续改动与阈值校准，重复观察可能影响选择；全测试集包含该面板。', '',
  '## 每阶段原始报告', '', ...stages.map(s => `- [${s.name}](${s.path}/report.md) · 源码指纹 ${s.fingerprint}`), '',
]
let full
const final = reports.get('09-balanced-full')
if (final) {
  const originalReport = await read(join(baseline, 'report.json'))
  const originalRows = await read(join(baseline, 'queries.json'))
  const finalRows = await read(join(final.path, 'queries.json'))
  const originalIds = new Set(originalRows.map(row => row.questionId))
  if (finalRows.length !== originalRows.length || finalRows.some(row => !originalIds.has(row.questionId)) || final.report.archiveSha256 !== originalReport.archiveSha256) throw Error('Full split mismatch')
  const nonPanelOriginal = summarize(originalRows.filter(row => !panelSet.has(row.questionId)))
  const nonPanelFinal = summarize(finalRows.filter(row => !panelSet.has(row.questionId)))
  full = { original: originalReport.metrics, final: final.report.metrics, nonPanelOriginal, nonPanelFinal, questions: finalRows.length }
  lines.push('## 完整官方 test split 复测', '', header, divider,
    metricsRow('原始实现（1,451 题）', full.original), metricsRow('最终实现（1,451 题）', full.final),
    metricsRow('原始实现（非面板 1,251 题）', nonPanelOriginal), metricsRow('最终实现（非面板 1,251 题）', nonPanelFinal), '',
    `最终完整测试按面板顺序先跑 200 道题，再查询其余全部问题。 [最终完整报告](${relative(series, final.path).replaceAll('\\', '/')}/report.md)`, '')
  lines.push('### 全量结果解读', '',
    `- 论文查准率 ${pct(full.original.paperPrecision)} → ${pct(full.final.paperPrecision)}，论文查全率 ${pct(full.original.paperRecall)} → ${pct(full.final.paperRecall)}。`,
    `- 全部标注文本证据可读率 ${pct(full.original.reachableEvidence.complete)} → ${pct(full.final.reachableEvidence.complete)}，实际展示高亮证据召回 ${pct(full.original.highlightedSnippetRecall)} → ${pct(full.final.highlightedSnippetRecall)}。`,
    `- P50 ${ms(full.original.latencyP50Ms)} → ${ms(full.final.latencyP50Ms)} ms，P95 ${ms(full.original.latencyP95Ms)} → ${ms(full.final.latencyP95Ms)} ms；平均返回字符数 ${ms(full.original.meanResponseChars)} → ${ms(full.final.meanResponseChars)}。`,
    `- 可回答问题空结果率 ${pct(full.original.answerableEmptyRate)} → ${pct(full.final.answerableEmptyRate)}，不可回答问题空结果率 ${pct(full.original.unanswerableEmptyRate)} → ${pct(full.final.unanswerableEmptyRate)}。不可回答标签针对指定论文，其他论文可能包含相关资料，因此后者作为拒答诊断。`, '')
}

const without = reports.get('llm-10-without')
const withLlm = reports.get('llm-10-codex-query')
let llm
if (without && withLlm) {
  const a = await read(join(without.path, 'queries.json'))
  const b = await read(join(withLlm.path, 'queries.json'))
  const cases = await read(join(series, 'llm-cases.json'))
  if (a.length !== 10 || b.length !== 10 || a.some((row, index) => row.questionId !== b[index].questionId) || without.report.sourceFingerprint !== withLlm.report.sourceFingerprint) throw Error('LLM case set or code mismatch')
  llm = { without: summarize(a), withLlm: summarize(b), cases: a.map((row, index) => ({ question: row.question, baselineCategory: cases[index]?.baselineCategory, without: row, withLlm: b[index] })) }
  const wins = llm.cases.filter(c => (c.withLlm.evidence?.recall ?? 0) > (c.without.evidence?.recall ?? 0)).length
  const losses = llm.cases.filter(c => (c.withLlm.evidence?.recall ?? 0) < (c.without.evidence?.recall ?? 0)).length
  const changed = llm.cases.filter(c => c.withLlm.evidence?.recall !== c.without.evidence?.recall)
  lines.push('## 10 道题 LLM 查询改写对照', '',
    '按原始错误类别固定选择：关键词门控 3 题、低置信度 2 题、候选池 1 题、排序 2 题、原正确命中 2 题。DSH 默认 DeepSeek 路由缺少凭据，本轮由 Codex 模型根据原始问题生成关键词，不提供目标论文、标准答案或证据。两组均执行相同的最终插件版本与无模型 Wiki。延迟只计数据库工具执行，模型改写时间未单独测量。', '',
    header, divider, metricsRow('无模型关键词', llm.without), metricsRow('Codex 模型改写关键词', llm.withLlm), '',
    `证据查全率逐题胜 ${wins}、负 ${losses}、持平 ${10 - wins - losses}。10 道为诊断案例，不能外推到完整测试集。`, '',
    '| 原问题 | 无 LLM query | LLM query | 目标排名（前→后） | 证据查全率（前→后） | 完整率（前→后） | 检索 ms（前→后） |', '|---|---|---|---:|---:|---:|---:|',
    ...llm.cases.map(c => `| ${markdownCell(c.question)} | ${markdownCell(c.without.query)} | ${markdownCell(c.withLlm.query)} | ${c.without.firstPaperRank ?? '未命中'} → ${c.withLlm.firstPaperRank ?? '未命中'} | ${pct(c.without.evidence?.recall)} → ${pct(c.withLlm.evidence?.recall)} | ${pct(c.without.evidence?.complete)} → ${pct(c.withLlm.evidence?.complete)} | ${ms(c.without.latencyMs)} → ${ms(c.withLlm.latencyMs)} |`), '',
    ...changed.map(c => `- ${markdownCell(c.question)} 的证据召回随改写 ${pct(c.without.evidence?.recall)} → ${pct(c.withLlm.evidence?.recall)}。`), '',
    `逐题原始结果：[无模型](${relative(series, without.path).replaceAll('\\', '/')}/queries.json) / [LLM 改写](${relative(series, withLlm.path).replaceAll('\\', '/')}/queries.json)。`, '')
}
let visibleParagraphs
try {
  visibleParagraphs = await read(join(series, 'visible-paragraphs.json'))
  lines.push('## 实际展示证据的段落定位', '',
    '以同一论文内完整文本包含或至少两个连续八词片段重合对齐证据段落，无法定位的展示片段计入误召回。这一诊断衡量段落定位能力，完整高亮证据匹配另见前表。', '',
    '| 阶段 | 段落查准率 | 段落查全率 | 段落 F1 | 全部标注段落定位率 |', '|---|---:|---:|---:|---:|',
    ...Object.entries(visibleParagraphs).sort(([a], [b]) => a.localeCompare(b)).map(([label, v]) => `| ${names[label] ?? label} | ${pct(v.precision)} | ${pct(v.recall)} | ${pct(v.f1)} | ${pct(v.complete)} |`), '',
    '[独立的段落定位报告](visible-paragraphs.md)', '')
} catch (error) { if (error.code !== 'ENOENT') throw error }
let verification, regression
try {
  verification = await read(join(series, 'verification.json'))
  regression = await read(join(series, 'regression-verification.json'))
  lines.push('## 复核与回归测试', '',
    `- 原版和最终版 ${verification.sameQuestionQueries} 道题的实际无模型 query 完全一致；有效检索快照 ${verification.finalSnapshots} 条。`,
    `- ${verification.validEvidenceLocators} 个证据偏移与原文逐字符核对，错位 ${verification.locatorMismatches} 个。固定 10 题的无模型返回与全量测试一致 ${verification.same10BaselineResults}/10。`,
    `- 检索相关专项测试 ${regression.targetedTests.passed}/${regression.targetedTests.total} 通过。扩展回归原始版本和最终版本均通过 ${regression.extendedTests.finalPassed}/${regression.extendedTests.total}。`,
    ...regression.sameFailures.map(failure => `  - ${failure.test}：${failure.reason}`), '',
    `[原版扩展测试日志](${regression.baselineLog}) / [最终扩展测试日志](${regression.finalLog})。`, '')
} catch (error) { if (error.code !== 'ENOENT') throw error }
await writeFile(join(series, 'comparison.json'), JSON.stringify({ stages, full, llm, visibleParagraphs, verification, regression }, null, 2))
await writeFile(join(series, 'comparison.md'), lines.join('\n'))
console.log(join(series, 'comparison.md'))
