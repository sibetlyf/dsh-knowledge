import assert from 'node:assert/strict'
import test from 'node:test'
import {
  FILTER_LEXICON_TTL_MS,
  FILTER_LEXICON_VERSION,
  RetrievalFilterLexiconStore,
  analyzeQueryFilters,
  compileFilterLexicon,
  corpusSignature,
  createEmptyLexiconData,
  describeDocumentTypes,
  learnFilterLexicon,
  matchTypeFilter,
  normalizeLexiconData,
} from '../lib/retrieval-filter-lexicon.js'

function memoryStorage(initial) {
  return {
    value: initial,
    writes: 0,
    read() { return this.value },
    write(json) { this.value = json; this.writes += 1 },
  }
}

const keyCorpus = {
  pages: [],
  documents: [
    { title: '课件.key', tags: ['slides'], group: '上传文件' },
    { title: '路演.key', tags: ['slides'], group: '上传文件' },
  ],
}

test('analyzeQueryFilters separates built-in file-type filters from substantive terms', () => {
  const spaced = analyzeQueryFilters('PPT 模板')
  assert.equal(spaced.hasFilters, true)
  assert.deepEqual(spaced.typeIds, ['ppt', 'template'])
  assert.deepEqual(spaced.substantiveTerms, [])
  assert.equal(spaced.residualQuery, '')
  assert.equal(spaced.filters[0].alias, 'ppt')

  const compact = analyzeQueryFilters('PPT模板')
  assert.deepEqual(compact.typeIds, ['ppt', 'template'])
  assert.deepEqual(compact.substantiveTerms, [])
  assert.deepEqual(compact.filters.map(filter => [filter.typeId, filter.alias]), spaced.filters.map(filter => [filter.typeId, filter.alias]))

  const three = analyzeQueryFilters('中国移动 PPT 模板')
  assert.deepEqual(three.typeIds, ['ppt', 'template'])
  assert.deepEqual(three.substantiveTerms, ['中国移动'])
  assert.equal(three.residualQuery, '中国移动')

  const noSpace = analyzeQueryFilters('中国移动PPT模板')
  assert.deepEqual(noSpace.typeIds, ['ppt', 'template'])
  assert.deepEqual(noSpace.substantiveTerms, ['中国移动'])

  const plain = analyzeQueryFilters('Transformer 架构')
  assert.equal(plain.hasFilters, false)
  assert.deepEqual(plain.typeIds, [])
  assert.deepEqual(plain.substantiveTerms, ['transformer', '架构'])

  // 最长别名优先：「电子表格」整体命中 spreadsheet，不会被「表格」重复匹配
  const sheet = analyzeQueryFilters('电子表格 模板')
  assert.deepEqual(sheet.typeIds, ['spreadsheet', 'template'])
  assert.deepEqual(sheet.substantiveTerms, [])
  assert.equal(sheet.filters.length, 2)

  for (const [query, typeIds, terms] of [
    ['PDF 报告', ['pdf'], ['报告']],
    ['Excel 财务', ['spreadsheet'], ['财务']],
    ['xlsx 预算', ['spreadsheet'], ['预算']],
    ['Word 合同', ['word'], ['合同']],
    ['docx 合同', ['word'], ['合同']],
    ['Markdown 笔记', ['markdown'], ['笔记']],
    ['md 笔记', ['markdown'], ['笔记']],
    ['截图 教程', ['image'], ['教程']],
    ['image 素材', ['image'], ['素材']],
    ['txt 日志', ['text'], ['日志']],
    ['html 页面', ['html'], ['页面']],
    ['幻灯片模板', ['ppt', 'template'], []],
    ['演示文稿模板', ['ppt', 'template'], []],
    ['pptx模板', ['ppt', 'template'], []],
  ]) {
    const analysis = analyzeQueryFilters(query)
    assert.deepEqual(analysis.typeIds, typeIds, query)
    assert.deepEqual(analysis.substantiveTerms, terms, query)
  }

  // ASCII 别名按词边界匹配：context 里的 text / apptemplate 里的 ppt 不算类型词
  assert.equal(analyzeQueryFilters('context 上下文').hasFilters, false)
  assert.deepEqual(analyzeQueryFilters('apptemplate 模板').typeIds, ['template'], 'apptemplate must not match the ASCII ppt alias')
  assert.equal(analyzeQueryFilters('PPTX汇报').typeIds.join(','), 'ppt')

  // 纯类型词查询：没有实质词，但仍标记 hasFilters
  const onlyType = analyzeQueryFilters('表格')
  assert.equal(onlyType.hasFilters, true)
  assert.deepEqual(onlyType.typeIds, ['spreadsheet'])
  assert.deepEqual(onlyType.substantiveTerms, [])

  // 语气词 / 纯时间词不作为实质词（与旧精度门控一致）
  assert.deepEqual(analyzeQueryFilters('PPT 什么 2026 模板').substantiveTerms, [])
})

test('describeDocumentTypes reads extension/tags/title/slug/citations metadata', () => {
  const pptx = describeDocumentTypes({ title: '南方雨雪情况调研.pptx' })
  assert.deepEqual(pptx.typeIds, ['ppt'])
  assert.deepEqual(pptx.extensions, ['pptx'])
  assert.equal(pptx.hasTypeMetadata, true)

  const odp = describeDocumentTypes({ title: '汇报模板合集.odp', slug: 'moban-odp' })
  assert.deepEqual(odp.typeIds, ['ppt'], 'odp is part of the PPT family')

  const untyped = describeDocumentTypes({ title: '商务模板', slug: 'moban-free' })
  assert.deepEqual(untyped.typeIds, [])
  assert.equal(untyped.hasTypeMetadata, false)

  const md = describeDocumentTypes({ title: '工作汇报.md', tags: ['artifact', 'upload', 'md'], group: '上传文件' })
  assert.deepEqual(md.typeIds, ['markdown'])

  const tagged = describeDocumentTypes({ title: '汇报', tags: ['pptx'] })
  assert.deepEqual(tagged.typeIds, ['ppt'])

  const titleAlias = describeDocumentTypes({ title: 'PPT 模板合集' })
  assert.deepEqual(titleAlias.typeIds, ['ppt', 'template'])

  const slugAlias = describeDocumentTypes({ title: '汇报', slug: 'ppt-template' })
  assert.deepEqual(slugAlias.typeIds, ['ppt'])

  const cited = describeDocumentTypes({ title: '某总结', citationsJson: '["source.pptx:1"]' })
  assert.deepEqual(cited.typeIds, ['ppt'])

  const sourced = describeDocumentTypes({ title: '某总结', sources: ['a.pdf'] })
  assert.deepEqual(sourced.typeIds, ['pdf'])
  assert.deepEqual(describeDocumentTypes({ title: '某扫描件', contentKind: 'image' }).typeIds, ['image'])

  const spreadsheet = describeDocumentTypes({ title: '数据', extension: '.xlsx' })
  assert.deepEqual(spreadsheet.typeIds, ['spreadsheet'])
  assert.deepEqual(spreadsheet.extensions, ['xlsx'])
})

test('matchTypeFilter: metadata first, lexical fallback only when a document has no type metadata', () => {
  const analysis = analyzeQueryFilters('PPT 模板')
  const lexicon = compileFilterLexicon(createEmptyLexiconData(0))
  const pptProfile = describeDocumentTypes({ title: '汇总模板.odp' })
  const mdProfile = describeDocumentTypes({ title: '方案模板.md' })
  const untypedProfile = describeDocumentTypes({ title: '商务模板' })

  const viaMeta = matchTypeFilter(analysis, pptProfile, lexicon, '这里只有模板两个字吗？不，正文没有提到格式。')
  assert.deepEqual(viaMeta, { matched: true, matchedTypes: ['ppt', 'template'], metadataMatchedTypes: ['ppt', 'template'] })

  const wrongMeta = matchTypeFilter(analysis, mdProfile, lexicon, '正文里写着 PPT 模板也不行')
  assert.equal(wrongMeta.matched, false, 'a document with .md metadata is not a PPT even if its body mentions PPT')

  // 带“模板”名称但没有任何 PPT 元数据的页面不是 PPT
  assert.equal(matchTypeFilter(analysis, untypedProfile, lexicon, '这套模板用于 PPT 展示').matched, false)

  // 纯 PPT 类型仍保留无类型元数据时的词法回退
  const pptOnly = analyzeQueryFilters('PPT')
  const untypedPpt = describeDocumentTypes({ title: '商务方案' })
  const fallbackHit = matchTypeFilter(pptOnly, untypedPpt, lexicon, '这套方案用于 PPT 展示')
  assert.deepEqual(fallbackHit, { matched: true, matchedTypes: ['ppt'], metadataMatchedTypes: [] })
  assert.equal(matchTypeFilter(pptOnly, untypedPpt, lexicon, '这套方案没有提到任何格式').matched, false)

  const plain = analyzeQueryFilters('模板')
  assert.deepEqual(matchTypeFilter(plain, mdProfile, lexicon, '模板'), { matched: true, matchedTypes: ['template'], metadataMatchedTypes: ['template'] })

  // 两个类型过滤词按 AND 处理
  const both = analyzeQueryFilters('Excel PDF 模板')
  assert.equal(matchTypeFilter(both, mdProfile, lexicon, 'Excel PDF 模板').matched, false)
})

test('learnFilterLexicon learns new extensions, high-purity synonyms and generic tokens deterministically', () => {
  const learned = learnFilterLexicon(keyCorpus, { now: Date.UTC(2026, 0, 1) })
  assert.equal(learned.version, FILTER_LEXICON_VERSION)
  assert.equal(learned.updatedAt, '2026-01-01T00:00:00.000Z')
  assert.deepEqual(learned.learnedTypes, [{
    id: 'ext:key', label: 'KEY', aliases: ['key'], extensions: ['key'], support: 2,
  }])
  assert.deepEqual(learned.learnedAliases, { 'ext:key': ['slides'] })
  assert.deepEqual(learned.genericTokens, [{ token: 'slides', support: 2, typeId: 'ext:key' }])
  assert.equal(learned.corpusSignature, corpusSignature(keyCorpus))
  // deterministic
  assert.deepEqual(learnFilterLexicon(keyCorpus, { now: Date.UTC(2026, 0, 1) }), learned)
  const compiled = compileFilterLexicon(learned)
  assert.deepEqual(analyzeQueryFilters('key 模板', compiled).typeIds, ['ext:key', 'template'])
  assert.deepEqual(analyzeQueryFilters('slides 模板', compiled).typeIds, ['ext:key', 'template'])
})

test('learnFilterLexicon attaches a new extension to a known type and ignores bookkeeping tags', () => {
  const aliasCorpus = {
    pages: [],
    documents: [
      { title: '路演 A.pptx', tags: ['slides', 'artifact', 'upload'] },
      { title: '路演 B.pptx', tags: ['slides', 'artifact', 'upload'] },
    ],
  }
  const aliasLearned = learnFilterLexicon(aliasCorpus, { now: 0 })
  assert.deepEqual(aliasLearned.learnedTypes, [])
  assert.deepEqual(aliasLearned.learnedAliases, { ppt: ['slides'] })
  assert.deepEqual(analyzeQueryFilters('slides 模板', aliasLearned).typeIds, ['ppt', 'template'])
  assert.deepEqual(analyzeQueryFilters('upload 模板', aliasLearned).typeIds, ['template'], 'bookkeeping tags must not become filter synonyms')
  assert.deepEqual(analyzeQueryFilters('artifact 模板', aliasLearned).typeIds, ['template'])

  const keyAsPpt = {
    pages: [],
    documents: [
      { title: '宣讲.key', tags: ['演示'] },
      { title: '培训.key', tags: ['演示'] },
    ],
  }
  const attached = learnFilterLexicon(keyAsPpt, { now: 0 })
  assert.deepEqual(attached.learnedTypes, [], 'a .key tagged as 演示 is attached to the built-in ppt type')
  assert.deepEqual(attached.learnedExtensions, { ppt: ['key'] })
  assert.deepEqual(analyzeQueryFilters('key 模板', attached).typeIds, ['ppt', 'template'])

  // 类型混杂的高频 tag 只记录为通用过滤词候选，不绑定到某一类型
  const mixed = {
    pages: [],
    documents: [
      { title: 'A.pptx', tags: ['mixed'] },
      { title: 'B.pdf', tags: ['mixed'] },
      { title: 'C.docx', tags: ['mixed'] },
    ],
  }
  const mixedLearned = learnFilterLexicon(mixed, { now: 0 })
  assert.deepEqual(mixedLearned.learnedAliases, {})
  assert.deepEqual(mixedLearned.genericTokens, [{ token: 'mixed', support: 3 }])
  assert.deepEqual(analyzeQueryFilters('mixed 模板', mixedLearned).typeIds, ['template'])
})

test('lexicon store persists, reloads, and refreshes on TTL or corpus change', () => {
  const storage = memoryStorage()
  let clock = Date.UTC(2026, 0, 1)
  const store = new RetrievalFilterLexiconStore({ storage, now: () => clock })
  assert.deepEqual(store.analyze('key 模板').typeIds, ['template'], 'before refresh only built-in types are known')
  assert.equal(store.isStale(), true)

  assert.equal(store.refreshIfStale(keyCorpus), true)
  assert.deepEqual(store.analyze('key 模板').typeIds, ['ext:key', 'template'])
  assert.deepEqual(store.analyze('slides 模板').typeIds, ['ext:key', 'template'])
  assert.equal(store.isStale(keyCorpus), false)
  assert.equal(storage.writes, 1)
  const persisted = JSON.parse(storage.value)
  assert.equal(persisted.version, FILTER_LEXICON_VERSION)
  assert.equal(persisted.corpusSignature, corpusSignature(keyCorpus))
  assert.ok(persisted.learnedTypes.some(type => type.id === 'ext:key'))

  // same corpus before TTL -> no recompute
  clock += 60 * 1000
  assert.equal(store.refreshIfStale(keyCorpus), false)
  assert.equal(storage.writes, 1)

  // a fresh store loads the persisted JSON and immediately knows the learned type
  const reloaded = new RetrievalFilterLexiconStore({ storage, now: () => clock })
  assert.deepEqual(reloaded.analyze('key 模板').typeIds, ['ext:key', 'template'])
  assert.equal(reloaded.isStale(keyCorpus), false)
  assert.deepEqual(reloaded.load(), persisted)

  // TTL expiry triggers recompute
  clock += FILTER_LEXICON_TTL_MS
  assert.equal(store.isStale(keyCorpus), true)
  assert.equal(store.refreshIfStale(keyCorpus), true)
  assert.equal(storage.writes, 2)

  // corpus changes before TTL -> lazy refresh immediately picks up the new extension/type synonyms
  clock += 1000
  const nextCorpus = {
    pages: [],
    documents: [
      ...keyCorpus.documents,
      { title: '手册.epub', tags: ['book'], group: '电子书' },
      { title: '指南.epub', tags: ['book'], group: '电子书' },
    ],
  }
  assert.equal(store.isStale(nextCorpus), true)
  assert.equal(store.refreshIfStale(nextCorpus), true)
  assert.deepEqual(store.analyze('epub 手册').typeIds, ['ext:epub'])
  assert.deepEqual(store.analyze('book 指南').typeIds, ['ext:epub'])
  const persisted2 = JSON.parse(storage.value)
  assert.ok(persisted2.learnedTypes.some(type => type.id === 'ext:epub'))
  assert.deepEqual(persisted2.learnedAliases['ext:epub'], ['book'])
  assert.equal(storage.writes, 3)
})

test('lexicon store survives corrupt/legacy JSON and keeps built-in filters', () => {
  assert.equal(normalizeLexiconData('not json'), undefined)
  assert.equal(normalizeLexiconData(JSON.stringify({ version: 999 })), undefined)
  assert.equal(normalizeLexiconData(null), undefined)
  const storage = memoryStorage('not json')
  const store = new RetrievalFilterLexiconStore({ storage, now: () => 0 })
  assert.deepEqual(store.analyze('PPT 模板').typeIds, ['ppt', 'template'])
  assert.deepEqual(store.analyze('PDF 报告').typeIds, ['pdf'])
  assert.equal(store.data.updatedAt, new Date(0).toISOString())

  // a valid persisted file whose learned section is malformed still keeps built-ins
  storage.value = JSON.stringify({
    version: FILTER_LEXICON_VERSION,
    updatedAt: '2026-02-01T00:00:00.000Z',
    corpusSignature: 'x',
    learnedAliases: { ppt: 'not-an-array', 'ext:x': ['  Alias  '] },
    learnedExtensions: null,
    learnedTypes: [{ id: 'ext:x', label: '', aliases: ['x'], extensions: ['x'], support: 'bad' }],
    genericTokens: [{ token: 'rare', support: 2 }],
  })
  const reloaded = new RetrievalFilterLexiconStore({ storage, now: () => Date.UTC(2026, 1, 1) })
  assert.deepEqual(reloaded.analyze('x 模板').typeIds, ['ext:x', 'template'])
  assert.deepEqual(reloaded.analyze('alias 模板').typeIds, ['ext:x', 'template'])
  assert.deepEqual(reloaded.analyze('PPT 模板').typeIds, ['ppt', 'template'])
})
