import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { LocalKnowledgeProvider } from '../lib/local-provider.js'
import { registerMinimalKbTools } from '../lib/kb-tools.js'
import { stripHashPrefix } from '../lib/artifacts/archive.js'
import { WikiSkillService } from '../lib/wiki/service.js'
import { parseWikiDraft } from '../lib/wiki/compile.js'

test('stripHashPrefix: 剥离随机十六进制哈希前缀但不误伤正常文件名', () => {
  assert.equal(
    stripHashPrefix('2e46d547b035d7a5b67f0c2d-WikiSkill.pdf'),
    'WikiSkill.pdf',
  )
  assert.equal(
    stripHashPrefix('65afc6e12f6f707483fe1b79a97ab67c03abf4b4992f82fde03eb7b8d9ad4a69_报告.docx'),
    '报告.docx',
  )
  assert.equal(stripHashPrefix('2026-12-17-周报.md'), '2026-12-17-周报.md')
  assert.equal(stripHashPrefix('readme.md'), 'readme.md')
})

test('registerMinimalKbTools: 默认纯只读 (kb_search + kb_read)，按需开启 kb_save，且文档增删改触发钩子', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-kb-minimal-test-'))
  const dbPath = join(dir, 'knowledge.sqlite')
  const provider = new LocalKnowledgeProvider(dbPath)
  const mutated = []
  provider.onEntryMutated = event => mutated.push(event)

  try {
    const base = await provider.createKnowledgeBase({
      name: '我的资料',
      description: '测试资料库',
      defaultTags: [],
      extractionInstructions: '',
      writebackPolicy: 'conservative',
    })
    const doc = await provider.create({
      knowledgeBaseId: base.id,
      title: '扩散模型笔记',
      body: 'Classifier-Free Guidance 通过条件 dropout 实现无分类器引导，显著提升生成质量。',
      group: '上传文件/论文',
      type: 'fact',
      tags: ['论文'],
      scope: { kind: 'global' },
      confidence: 0.9,
    })

    // 写入一页仅来源于该文档的 Wiki 页
    const rawDb = new DatabaseSync(dbPath)
    try {
      const wikiSvc = new WikiSkillService(rawDb)
      const draft = parseWikiDraft(`---
title: CFG 引导机制
summary: 扩散模型条件引导原理
sources: [${doc.id}]
links: []
---
## 机制
来自文档 ${doc.id} 的核心总结。
`).draft
      wikiSvc.wiki.upsertPage({ draft, kbId: base.id, status: 'done', issues: [], pipelineVersion: 1, promptHash: 'test' })
    } finally {
      rawDb.close()
    }

    // 1) 默认只读：只注册 kb_search 和 kb_read，不注册 kb_save
    const registered = new Map()
    const runtimeStub = {
      tools: {
        register(tool) {
          registered.set(tool.name, tool)
          return () => registered.delete(tool.name)
        },
      },
    }
    const disposeReadOnly = registerMinimalKbTools(runtimeStub, provider, { allowSave: false })
    assert.deepEqual([...registered.keys()].sort(), ['kb_graph_search', 'kb_read', 'kb_search', 'kb_source_search'])

    const exec = { signal: new AbortController().signal }
    const searchOut = await registered.get('kb_search').execute({ query: '扩散模型' }, exec)
    assert.match(searchOut, /CFG 引导机制/)
    assert.match(searchOut, /扩散模型笔记/)

    const wikiBody = await registered.get('kb_read').execute({ id: 'wiki:cfg-引导机制' }, exec)
    const docBody = await registered.get('kb_read').execute({ id: doc.id }, exec)
    assert.match(docBody, /Classifier-Free Guidance/)
    assert.ok(typeof wikiBody === 'string')
    disposeReadOnly()
    assert.equal(registered.size, 0)

    // 2) 开启 allowSave 后注册 kb_save 并写入「我的收藏 / 对话收藏」
    const disposeWithSave = registerMinimalKbTools(runtimeStub, provider, { allowSave: true })
    assert.deepEqual([...registered.keys()].sort(), ['kb_graph_search', 'kb_read', 'kb_save', 'kb_search', 'kb_source_search'])
    const saveOut = await registered.get('kb_save').execute({ title: '重点结论', content: '这是用户明确要求保存的结论。' }, exec)
    assert.match(saveOut, /我的收藏/)
    disposeWithSave()

    // 3) 删除文档后，onEntryMutated 记录 delete 且 pruneWikiForRemovedEntry 自动清理孤立 Wiki 页
    await provider.delete(doc.id)
    assert.ok(mutated.some(e => e.kind === 'create' && e.entryId === doc.id))
    assert.ok(mutated.some(e => e.kind === 'delete' && e.entryId === doc.id))
    const pruned = await provider.pruneWikiForRemovedEntry(doc.id, base.id)
    assert.equal(pruned.removedSlugs.length, 1)
  } finally {
    await provider.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
