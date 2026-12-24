const $ = id => document.getElementById(id)
const state = { kind: 'enterprise', run: '', selected: 0, data: null, config: { mode: 'off' }, revision: 0 }
const categories = { basic: '基础', semantic: '语义', intra_document_reasoning: '文档内推理', project_related: '跨文档',
  constrained: '限定条件', conflicting_info: '冲突信息', completeness: '完整性', miscellaneous: '其他' }
const descriptions = {
  qmsum: '35 场会议 · 244 道有发言标注的题 · 在对应会议内检索，每 12 条发言为一个证据块',
  cuad: '102 份合同 · 1,244 道有条款标注的题 · 在对应合同内检索，按原文位置匹配约 1,800 字符的证据块',
  finance: '150 道财报问题 · 在 168 份标注页中检索 · 只收录有证据标注的页面',
  enterprise: '722 份标注文档 · 前 10 条引用按文档 ID 去重 · 固定发布版标注，空返回计 0 分',
  qasper: '416 篇论文 · 仅在目标论文内检索 · 按最佳人工标注计算官方 Evidence F1，含图表标注',
  dolphin: '3 位角色 · 13,539 条历史消息 · 按实际展示片段定位消息 ID，计算标注消息召回率',
}
const office = ['qmsum', 'cuad', 'finance']
const scenes = {
  enterprise: { '邮件': ['gmail'], '会议记录': ['fireflies'], '项目与工单': ['jira','linear'],
    '团队沟通': ['slack'], '文档与知识库': ['google_drive','confluence'], '客户管理': ['hubspot'], '代码协作': ['github'] },
  dolphin: { '邮件': ['send_email','list_inbox','archive_email'], '日程': ['create_calendar_event','update_calendar_event','list_calendar_events'],
    '文档与演示': ['create_doc','post_doc_comment','update_deck_slide'], '团队沟通': ['send_slack_dm','send_slack_message'],
    '代码评审': ['get_pr','post_pr_comment','review_pr'], '客户管理': ['update_crm_row','add_crm_row'] },
}
function sceneRows() {
  const source = scenes[state.kind]?.[$('scenario').value]
  return source ? state.data.rows.filter(r => r.sources?.some(type => source.includes(type))) : state.data.rows
}
function setupScenes() {
  const el = $('scenario')
  el.replaceChildren(new Option('全部场景', ''))
  el.hidden = !scenes[state.kind]
  for (const [name, types] of Object.entries(scenes[state.kind] || {})) {
    const n = state.data.rows.filter(r => r.sources?.some(t => types.includes(t))).length
    if (n) el.add(new Option(name + ' · ' + n, name))
  }
}
const modeNames = { off: '模型关闭', rewrite: '改写检索词', answer: '生成答案', both: '改写并生成' }
const percent = value => (value * 100).toFixed(2) + '%'
const millis = value => Math.round(value) + ' ms'
function element(tag, text, className) {
  const node = document.createElement(tag)
  if (text != null) node.textContent = text
  if (className) node.className = className
  return node
}
function message(text, error = false) {
  $('notice').textContent = text
  $('notice').className = error ? 'error' : ''
}
async function api(path, body) {
  const response = await fetch('/api/' + path, { method: body ? 'POST' : 'GET',
    headers: { 'X-DSH': 'bench', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
  const value = await response.json()
  if (!response.ok) throw Error(value.error)
  return value
}
function params() {
  return new URLSearchParams({ kind: state.kind, run: state.run }).toString()
}
function resultType(row) {
  if (row.status !== 'done') return 'pending'
  if (row.score === 0) return 'miss'
  return row.hit === row.total ? 'full' : 'partial'
}
function filtered() {
  const search = $('search').value.trim().toLowerCase()
  const filter = $('filter').value
  return sceneRows().filter(r => {
    const match = (r.id + ' ' + r.question + ' ' + r.category + ' ' + (categories[r.category] || '')).toLowerCase().includes(search)
    return match && (filter === 'all' || (filter === 'empty' ? r.empty : resultType(r) === filter))
  })
}
function plot(title, labels, values, format, color) {
  const panel = element('section', null, 'plot')
  panel.append(element('h3', title))
  const max = Math.max(1, ...values)
  values.forEach((value, i) => {
    const row = element('div', null, 'plotRow')
    const track = element('div', null, 'track')
    const bar = element('i')
    bar.style.width = percent(value / max)
    bar.style.backgroundColor = color
    track.append(bar)
    row.append(element('span', labels[i]), track, element('strong', format(value)))
    panel.append(row)
  })
  $('plots').append(panel)
}
function showCharts() {
  const { charts, metric, rows } = state.data
  if (!charts) return
  $('chartSummary').textContent = $('dataset').selectedOptions[0].text + ' · 已测 ' + charts.size + ' / ' +
    rows.length + ' 题 · ' + metric + ' ' + percent(charts.mean) + ' · 全次评测'
  $('plots').replaceChildren()
  const count = n => n + ' 题'
  plot('得分分布', ['0–<20%', '20–<40%', '40–<60%', '60–<80%', '80–100%'], charts.scores, count, '#087767')
  plot('证据命中情况', ['完整命中', '部分命中', '未命中', '空返回'], charts.hits, count, '#35699e')
  plot('检索延迟', ['P50', 'P90', 'P95', 'P99', '最大值'], charts.latency, millis, '#916329')
  $('charts').showModal()
}
$('report').onclick = showCharts
$('closeCharts').onclick = () => $('charts').close()
$('export').onclick = async () => {
  const name = state.kind + '-' + state.run + '.json'
  try {
    const report = await api('export?' + params())
    const link = element('a')
    link.href = URL.createObjectURL(new Blob([JSON.stringify(report)], {type: 'application/json'}))
    link.download = name
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 10000)
  } catch (error) { message(error.message, true) }
}
function renderSummary() {
  const data = state.data
  const rows = sceneRows()
  const done = rows.filter(r => r.status === 'done')
  const mean = done.reduce((sum, r) => sum + r.score, 0) / done.length
  const full = done.filter(r => resultType(r) === 'full').length
  const empty = done.filter(r => r.empty).length
  const timing = done.map(r => r.ms).sort((a, b) => a - b)
  const p = value => timing[Math.ceil(timing.length * value) - 1]
  $('metric').textContent = data.metric
  $('metricHead').textContent = state.kind === 'qasper' ? 'F1' : '召回率'
  $('score').textContent = done.length ? percent(mean) : '—'
  $('bar').style.width = done.length ? percent(mean) : '0%'
  $('complete').textContent = full + ' 题'
  $('completeRatio').textContent = done.length ? percent(full / done.length) : '等待结果'
  $('empty').textContent = empty + ' 题'
  $('emptyRatio').textContent = done.length ? percent(empty / done.length) : '等待结果'
  $('p50').textContent = done.length ? millis(p(.5)) : '—'
  $('p95').textContent = done.length ? 'P95  ' + millis(p(.95)) : '等待结果'
  $('progress').textContent = done.length + ' / ' + rows.length
  $('state').textContent = { ready: '待评测', archive: '历史基线', running: '评测中', done: '已完成', stopped: '已停止', error: '运行失败' }[data.status]
  if (data.mode !== 'off') $('state').textContent += ' · ' + data.model
  $('report').disabled = $('export').disabled = !data.charts
  $('start').textContent = data.active ? '停止评测' : '▶　开始评测'
  $('start').classList.toggle('stop', !!data.active)
  $('retry').disabled = !!data.active || state.selected == null
  $('dataset').disabled = !!data.active
  $('history').disabled = !!data.active
  $('scope').disabled = !!data.active
  $('input').disabled = !!data.active || state.config.mode === 'rewrite' || state.config.mode === 'both'
  $('settings').disabled = !!data.active
  message(data.error || descriptions[state.kind], !!data.error)
}
function renderList() {
  const list = $('list')
  const rows = filtered()
  const scroll = list.scrollTop
  $('count').textContent = rows.length + ' 题'
  const fragment = document.createDocumentFragment()
  for (const row of rows) {
    const button = element('button', null, 'row' + (state.selected === row.index ? ' selected' : ''))
    button.dataset.index = row.index
    const first = element('span')
    const label = state.kind === 'qasper' ? '第 ' + (row.index + 1) + ' 题' : row.id
    first.append(element('small', label + '  ·  ' + (categories[row.category] || row.category)), element('span', row.question, 'question'))
    const type = resultType(row)
    const score = row.status === 'done' ? percent(row.score) : row.status === 'running' ? '运行中' : '待测'
    const badge = element('span')
    badge.append(element('span', score, 'badge ' + type))
    button.append(first, element('span', row.status === 'done' ? row.hit + '/' + row.total : '—'), badge, element('span', row.ms != null ? Math.round(row.ms) : '—'))
    fragment.append(button)
  }
  list.replaceChildren(fragment)
  if (!rows.length) list.append(element('p', '没有匹配的题目', 'message'))
  list.scrollTop = scroll
}
function stage(parent, title) {
  const node = element('div', null, 'stage')
  node.append(element('h3', title))
  parent.append(node)
  return node
}
function badge(hit) {
  return element('span', hit ? '命中' : '遗漏', 'badge ' + (hit ? 'full' : 'miss'))
}
function renderTrace(pane, trace) {
  const panel = stage(pane, '检索轨迹')
  if (!trace?.analysis) {
    panel.append(element('p', '历史记录仅保留最终结果。重测此题可记录各阶段候选。', 'box'))
    return
  }
  const { analysis, cutoff, ranked, snapshot } = trace
  const reason = { empty: '没有候选', below_floor: '低于阈值', score_gap: '分数断层', relative_ratio: '相对阈值',
    all_qualified: '全部合格', max_cap: '达到上限' }
  const kept = ranked.filter(r => r.kept).length
  panel.append(element('p', '关键词 ' + (analysis.substantiveTerms.join(' / ') || '无') +
    (analysis.typeIds.length ? ' · 类型 ' + analysis.typeIds.join(' / ') : ''), 'box'))
  panel.append(element('p', '融合 ' + ranked.length + ' → 直接命中 ' + kept + ' → 最终引用 ' +
    snapshot.counts.returned + ' · ' + (cutoff ? reason[cutoff.cutoffReason] + ' · 过线 ' + cutoff.totalQualified : '固定上限 ' + trace.limit)))
  const score = value => value == null ? '—' : Number(value.toFixed(6))
  for (const [name, list] of [['融合排序', ranked], ['Wiki 候选', trace.wiki], ['原文候选', trace.source], ['原文初筛', trace.providerHits]]) {
    const group = element('details', null, 'evidence')
    group.append(element('summary', name + ' · ' + list.length + ' 项'))
    group.ontoggle = () => {
      if (!group.open || group.childElementCount > 1) return
      for (const [i, ref] of list.entries()) {
        const item = element('div', null, 'candidate')
        const status = ref.returnedRank ? '返回第 ' + ref.returnedRank + ' 位' : ref.kept ? '直接命中' : '未返回'
        const head = element('strong')
        if (ref.gold) head.append(element('span', '标注', 'badge full'))
        head.append(document.createTextNode((i + 1) + ' · ' + ref.title))
        item.append(head, element('div', ref.doc || ref.id, 'location'))
        const info = name === '原文初筛' ? 'BM25 ' + score(ref.bm25Score) + ' · 原文分 ' + score(ref.providerScore)
          : status + ' · 关键词分 ' + score(ref.keywordScore) + ' · 排序分 ' + score(ref.score) +
            (ref.hybridConfidence == null ? '' : ' · 混合置信度 ' + score(ref.hybridConfidence))
        item.append(element('div', info, 'location'))
        if (ref.terms?.length) item.append(element('div', ref.terms.join(' / '), 'location'))
        group.append(item)
      }
    }
    panel.append(group)
  }
}
function renderDetails(row, data) {
  const pane = $('detail')
  pane.replaceChildren()
  pane.scrollTop = 0
  const meta = element('div', null, 'meta')
  meta.append(element('span', row.id), element('span', categories[row.category] || row.category))
  pane.append(meta, element('p', row.question, 'title'))
  if (!data) {
    pane.append(element('p', row.status === 'running' ? '正在执行检索…' : '等待评测', 'message'))
    return
  }
  const query = stage(pane, '实际查询')
  query.append(element('p', data.query, 'box'))
  renderTrace(pane, data.trace)
  const search = stage(pane, '检索结果 · ' + data.refs.length + ' 条引用')
  const tags = element('div', null, 'tagrow')
  if (data.counts) {
    for (const [k, label] of [['tokenHits','Wiki'],['sourceHits','原文'],['graphHits','图谱']]) {
      tags.append(element('span', label + ' ' + data.counts[k]))
    }
  }
  tags.append(element('span', '检索 ' + millis(row.ms)))
  if (data.elapsed) tags.append(element('span', '端到端 ' + millis(data.elapsed)))
  search.append(tags)
  if (!data.refs.length) search.append(element('p', '没有返回引用', 'box'))
  for (const [i, ref] of data.refs.entries()) {
    const card = element('details', null, 'ref')
    const header = element('summary')
    header.append(element('span', String(i + 1).padStart(2, '0'), 'rank'))
    if (ref.hit) header.append(badge(true))
    header.append(document.createTextNode(ref.title))
    const metrics = element('div', null, 'meta')
    const channels = ref.channels.map(c => ({source:'原文',wiki:'Wiki',graph:'图谱'})[c] || c).join(' + ')
    metrics.append(element('span', channels + (ref.terms.length ? ' · ' + ref.terms.join(' / ') : '')),
      element('span', '置信度 ' + (ref.confidence == null ? '—' : ref.confidence.toFixed(3))))
    const bar = element('div', null, 'bar')
    const fill = element('i', null, ref.hit ? 'hit' : '')
    fill.style.width = percent(Math.min(1, Math.max(0, ref.confidence || 0)))
    bar.append(fill)
    card.append(header, metrics, bar, element('div', ref.doc || ref.id, 'location'))
    if (ref.score != null) card.append(element('div', '排序分 ' + ref.score.toFixed(5), 'location'))
    for (const pass of ref.passages) {
      card.append(element('span', (pass.heading || '正文') + ' · ' + pass.offset + '–' + pass.endOffset, 'location'), element('p', pass.text))
    }
    if (!ref.passages.length && ref.snippet) card.append(element('p', ref.snippet))
    search.append(card)
  }
  const grading = stage(pane, state.data.metric + '  ' + percent(data.score))
  const explanation = state.kind === 'qasper'
    ? '匹配 ' + data.hit + ' 段 · 预测 ' + data.predicted.length + ' 段 · 标注 ' + data.total + ' 段'
    : '命中 ' + data.hit + ' / ' + data.total + ({ enterprise: ' 份标准文档', finance: ' 页财报', dolphin: ' 条标注消息' }[state.kind] || ' 个证据块')
  const formula = state.kind === 'qasper'
    ? (data.total + data.predicted.length ? '2 × ' + data.hit + ' ÷ (' + data.predicted.length + ' + ' + data.total + ')' : '预测和标注均为空，得满分')
    : data.hit + ' ÷ ' + data.total
  grading.append(element('p', explanation + ' · ' + formula + ' = ' + percent(data.score), 'box'))
  if (data.scoring?.annotationScores) {
    grading.append(element('p', '选用标注 ' + (data.scoring.annotation + 1) + ' · 各标注 F1 ' +
      data.scoring.annotationScores.map(percent).join(' / ')))
  }
  for (const [i, item] of data.evidence.entries()) {
    const detail = element('details', null, 'evidence')
    const header = element('summary')
    header.append(badge(item.hit), document.createTextNode(item.content ? item.text : state.kind === 'dolphin' ? '消息 ' + item.id : '证据 ' + (i + 1)))
    detail.append(header, element('p', item.content ? item.id : item.text))
    if (item.content) detail.append(element('p', item.content))
    grading.append(detail)
  }
  if (['dolphin','qasper'].includes(state.kind) && data.predicted.length) {
    const prediction = element('details', null, 'evidence')
    prediction.append(element('summary', '实际预测 · ' + data.predicted.length + ' 项'))
    for (const value of data.predicted) prediction.append(element('p', value))
    grading.append(prediction)
  }
  if (data.answer) stage(pane, '模型答案' + (data.answerScore != null ? ' · Answer F1 ' + percent(data.answerScore) : '')).append(element('p', data.answer, 'answer'))
  if (data.answers.length) {
    const answers = stage(pane, '参考答案')
    for (const answer of new Set(data.answers)) answers.append(element('p', answer, 'box'))
    if (data.facts.length) {
      const facts = element('details', null, 'evidence')
      facts.append(element('summary', ({qmsum:'标注发言范围',cuad:'合同名称',finance:'答案依据'}[state.kind] || '事实标注') + ' · ' + data.facts.length + ' 条'))
      for (const fact of data.facts) facts.append(element('p', fact))
      answers.append(facts)
    }
  }
}
let detailRequest = 0
async function select(index) {
  state.selected = index
  const request = ++detailRequest
  const row = state.data.rows.find(r => r.index === index)
  $('retry').disabled = !row || !!state.data.active
  if (!row) {
    $('detail').replaceChildren(element('p', '请选择一道题', 'message'))
    return
  }
  if (row.status !== 'done') return renderDetails(row, null)
  $('detail').replaceChildren(element('p', '读取检索记录…', 'message'))
  try {
    const data = await api('detail?' + params() + '&index=' + index)
    if (request === detailRequest) renderDetails(row, data)
  } catch (error) { message(error.message, true) }
}
let timer
async function refresh(reset = false) {
  clearTimeout(timer)
  const rev = ++state.revision
  try {
    let data = await api('view?' + params())
    if (rev !== state.revision) return
    if (data.status === 'ready' && office.includes(state.kind) && !state.run) {
      const baseline = data.history.find(r => r.size === data.size && r.mode === 'off' && r.status === 'done')
      if (baseline) {
        state.run = baseline.id
        data = await api('view?' + params())
        if (rev !== state.revision) return
      }
    }
    const finished = state.autoReport === state.run && data.status === 'done'
    const previous = state.data?.rows.find(r => r.index === state.selected)
    state.data = data
    $('start').disabled = false
    const history = $('history')
    history.replaceChildren(new Option((office.includes(state.kind) ? '全部题目' : '历史基线') + ' · ' + data.size + ' 题', ''))
    for (const run of data.history) {
      const label = run.model || (run.input === 'clause' ? '条款名称' : run.input === 'raw' ? '原始请求' : state.kind === 'dolphin' ? '关键词' : '原始问题')
      history.add(new Option(run.started.slice(5, 16) + ' · ' + run.size + ' 题 · ' + label, run.id))
    }
    if (reset) $('input').value = data.input
    history.value = state.run
    const row = data.rows.find(r => r.index === state.selected)
    if (reset || !row) state.selected = data.rows[0]?.index
    if (reset) setupScenes()
    renderSummary()
    renderList()
    if (reset || !row || row.status !== previous?.status) select(state.selected)
    if (finished) {
      state.autoReport = null
      showCharts()
    }
    if (data.active) timer = setTimeout(() => refresh(), 800)
  } catch (error) {
    if (rev !== state.revision) return
    message(error.message, true)
    state.data = null
    for (const id of ['list','detail','history','scenario']) $(id).replaceChildren()
    for (const id of ['report','export','start','retry']) $(id).disabled = true
    for (const id of ['score','complete','empty','p50','progress','state','count','p95','completeRatio','emptyRatio']) $(id).textContent = '—'
    $('bar').style.width = '0%'
  }
}
function resetFilters() {
  $('search').value = ''
  $('filter').value = 'all'
  $('list').scrollTop = 0
}
$('dataset').onchange = () => {
  state.kind = $('dataset').value
  state.run = ''
  $('input').replaceChildren(new Option(state.kind === 'dolphin' ? '关键词提取' : '原始问题', 'original'))
  if (state.kind === 'dolphin') $('input').add(new Option('原始请求', 'raw'))
  if (state.kind === 'cuad') $('input').add(new Option('条款名称', 'clause'))
  resetFilters()
  refresh(true)
}
$('history').onchange = () => {
  state.run = $('history').value
  resetFilters()
  refresh(true)
}
$('list').onclick = event => {
  const row = event.target.closest('button[data-index]')
  if (!row) return
  $('list').querySelector('.selected')?.classList.remove('selected')
  row.classList.add('selected')
  select(Number(row.dataset.index))
  if (innerWidth <= 800) $('detail').parentElement.scrollIntoView({ block: 'start' })
}
function filterRows() {
  const rows = filtered()
  if (!rows.some(item => item.index === state.selected)) select(rows[0]?.index)
  renderList()
  $('list').scrollTop = 0
}
$('search').oninput = filterRows
$('filter').onchange = filterRows
$('scenario').onchange = () => {
  renderSummary()
  filterRows()
}
async function start(single) {
  $('start').disabled = true
  try {
    if (state.data.active) {
      await api('stop', { id: state.data.active })
      message('正在停止，当前请求完成后将保留已测结果。')
      return
    }
    const scope = $('scope').value
    const indices = single ? [state.selected] : scope === 'filtered' ? filtered().map(r => r.index)
      : $('scenario').value ? sceneRows().slice(0, scope === 'all' ? undefined : Number(scope)).map(r => r.index)
      : Array.from({length: scope === 'all' ? state.data.size : Math.min(Number(scope), state.data.size)}, (_, i) => i)
    if (!indices.length) throw Error('当前筛选没有题目')
    const run = await api('run', { ...state.config, kind: state.kind, indices, input: $('input').value })
    state.run = run.id
    state.autoReport = run.id
    resetFilters()
    await refresh(true)
  } catch (error) { message(error.message, true) }
  finally { $('start').disabled = false }
}
$('start').onclick = () => start(false)
$('retry').onclick = () => start(true)
const config = () => ({ mode: $('mode').value, url: $('url').value.trim(), model: $('model').value.trim(), key: $('key').value })
function updateMode() {
  $('credentials').hidden = $('mode').value === 'off'
  $('test').hidden = $('credentials').hidden
  $('connection').textContent = ''
}
$('settings').onclick = () => {
  for (const [key, value] of Object.entries(state.config)) $(key).value = value
  updateMode()
  $('config').showModal()
}
$('close').onclick = () => $('config').close()
$('mode').onchange = updateMode
$('test').onclick = async () => {
  $('test').disabled = true
  $('connection').textContent = '连接中…'
  $('connection').className = ''
  try {
    await api('test', config())
    $('connection').textContent = '连接成功'
  } catch (error) {
    $('connection').textContent = error.message
    $('connection').className = 'error'
  } finally { $('test').disabled = false }
}
$('modelForm').onsubmit = event => {
  event.preventDefault()
  const value = config()
  if (value.mode !== 'off' && (!value.model || !value.url)) {
    $('connection').textContent = '请填写模型名称和 API 地址'
    return
  }
  state.config = value.mode === 'off' ? { mode: 'off' } : value
  if (value.mode === 'off') $('key').value = ''
  $('modelLabel').textContent = value.mode === 'off' ? modeNames.off : value.model + ' · ' + modeNames[value.mode]
  $('input').disabled = value.mode === 'rewrite' || value.mode === 'both'
  $('config').close()
}
refresh(true)
