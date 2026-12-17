import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalKnowledgeProvider } from '../lib/local-provider.js'
import { renderKnowledgePrompt, knowledgePromptTemplate } from '../lib/knowledge-prompt.js'
import { registerKnowledgeCatalog } from '../lib/recall.js'

test('knowledge prompt template renders placeholders and mode-specific notes', () => {
  const template = knowledgePromptTemplate()
  assert.match(template, /\{\{baseCatalog\}\}/)
  assert.match(template, /kb_search/)
  const normal = renderKnowledgePrompt({ mode: 'default', baseCatalog: '- **我的资料**（2 篇）：测试资料' })
  assert.match(normal, /kb_search/)
  assert.match(normal, /kb_read/)
  assert.match(normal, /我的资料/)
  assert.doesNotMatch(normal, /Ciri 模式/)
  assert.doesNotMatch(normal, /\{\{/)
  assert.doesNotMatch(normal, /kb_save/)
  const ciri = renderKnowledgePrompt({ mode: 'ciri', baseCatalog: '', hasSave: true })
  assert.match(ciri, /Ciri 模式/)
  assert.match(ciri, /kb_save/)
  assert.match(ciri, /没有可检索的资料库/)
  const custom = renderKnowledgePrompt({ mode: 'default', baseCatalog: 'X', template: 'A {{baseCatalog}} B {{saveNote}}' })
  assert.equal(custom.trim(), 'A X B')
})

test('registerKnowledgeCatalog injects a compact L0 catalog and excludes empty bases from main list', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-kb-prompt-test-'))
  const provider = new LocalKnowledgeProvider(join(dir, 'knowledge.sqlite'))
  t.after(async () => { await provider.close(); rmSync(dir, { recursive: true, force: true }) })
  const materials = await provider.createKnowledgeBase({
    name: '我的资料', description: '上传文档与资料', defaultTags: [], extractionInstructions: '', writebackPolicy: 'conservative',
  })
  await provider.createKnowledgeBase({
    name: '空资料库', description: '暂时没有内容', defaultTags: [], extractionInstructions: '', writebackPolicy: 'conservative',
  })
  const ciri = await provider.createKnowledgeBase({
    name: 'Ciri 知识库', description: 'Ciri 大脑镜像', defaultTags: [], extractionInstructions: '', writebackPolicy: 'conservative',
  })
  await provider.create({
    knowledgeBaseId: materials.id, title: '扩散模型笔记', body: '条件引导的核心结论。', group: '上传文件/论文',
    type: 'fact', tags: ['论文'], scope: { kind: 'global' }, confidence: 0.9,
  })

  const listeners = new Map()
  const makeCtx = (preset) => ({
    on(name, listener) { listeners.set(name, listener); return () => listeners.delete(name) },
    logger: { warn() {} },
    get(name) { return name === 'agentPresets' ? { presetForSession: () => preset } : undefined },
  })
  const listen = (ctx) => registerKnowledgeCatalog(ctx, provider, {}, {
    preferCiri: () => true, ciriBaseName: () => 'Ciri 知识库', ciriBaseId: () => ciri.id,
  }, { allowSave: () => true })
  const dispose = listen(makeCtx('default'))
  const run = async () => {
    const empty = { sections: [], contexts: [], tools: [], variables: {} }
    return await listeners.get('system-prompt/assemble')(empty, {
      agent: { session: { id: 's-prompt', header: {} } }, signal: new AbortController().signal,
    }, async () => empty)
  }
  const assembled = await run()
  const section = assembled.sections.find(item => item.name === 'dsh-knowledge:mounts')
  assert.ok(section)
  assert.match(section.text, /我的资料/)
  assert.match(section.text, /1 篇/)
  assert.match(section.text, /空库（暂无可检索内容）：空资料库/)
  assert.match(section.text, /kb_save/)
  assert.match(section.text, /Ciri 知识库/)
  assert.doesNotMatch(section.text, new RegExp(materials.id))
  assert.equal(assembled.contexts.some(item => item.name === 'dsh-knowledge:mounts'), false)
  dispose()

  // Ciri 会话：只保留 Ciri 模式提示，不列出 Ciri 大脑镜像库。
  listen(makeCtx('ciri'))
  const ciriAssembled = await run()
  const ciriSection = ciriAssembled.sections.find(item => item.name === 'dsh-knowledge:mounts')
  assert.match(ciriSection.text, /Ciri 模式/)
  assert.doesNotMatch(ciriSection.text, /\*\*Ciri 知识库\*\*/)
})
