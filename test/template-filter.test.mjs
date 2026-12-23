import assert from 'node:assert/strict'
import test from 'node:test'
import { searchSourceKeyword, searchWikiKeyword } from '../lib/knowledge-retrieval.js'
import { analyzeQueryFilters } from '../lib/retrieval-filter-lexicon.js'

test('模板 is a metadata filter: plain text mentions do not match, real template files and template-sourced Wiki pages do', () => {
  const wiki = [
    {
      slug: 'slides-summary', kbId: 'kb', title: '演示文稿1.pptx（经营数据化模板）', summary: 'PPT 模板解读',
      contentMd: '---\nsources: [演示文稿1.pptx]\n---\n正文多次提到模板，但它不是模板文件。', status: 'done',
    },
    {
      slug: 'real-template-wiki', kbId: 'kb', title: '营销方案模板逐页说明', summary: '模板说明',
      contentMd: '---\nsources: [营销方案模板.pptx]\n---\n这是一份模板的说明页。', status: 'done',
    },
    {
      slug: 'prompt-template', kbId: 'kb', title: 'knowledge.md（检索提示词模板）', summary: '提示词模板',
      contentMd: '---\nsources: [knowledge.md]\n---\n这是提示词模板。', status: 'done',
    },
  ]
  const wikiHits = searchWikiKeyword(wiki, '模板', 10)
  assert.deepEqual(wikiHits.map(hit => hit.wikiSlug), ['real-template-wiki'])

  const docs = [
    { id: 'doc-normal', knowledgeBaseId: 'kb', title: '汇报.pptx', body: '内容里只是提到模板两字。', extension: 'pptx', relPath: '汇报.pptx', tags: [] },
    { id: 'doc-template', knowledgeBaseId: 'kb', title: '营销模板.pptx', body: '模板内容', extension: 'pptx', relPath: '营销模板.pptx', tags: [] },
    { id: 'doc-potx', knowledgeBaseId: 'kb', title: '版式.potx', body: '模板占位', extension: 'potx', relPath: '版式.potx', tags: [] },
  ]
  const docHits = searchSourceKeyword(docs, 'PPT 模板', 10)
  assert.deepEqual(new Set(docHits.map(hit => hit.readId)), new Set(['doc-template', 'doc-potx']))
  assert.equal(searchSourceKeyword(docs, '模板', 10).some(hit => hit.readId === 'doc-normal'), false)

  // A query with only the template filter is recognized as a type filter, not a substantive keyword.
  const analysis = analyzeQueryFilters('模板')
  assert.ok(analysis.typeIds.includes('template'))
  assert.equal(analysis.substantiveTerms.includes('模板'), false)
})
