import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalKnowledgeProvider } from '../lib/local-provider.js'
import { createRulesSettingsStore } from '../lib/rules-settings.js'
import { registerMinimalKbTools } from '../lib/kb-tools.js'
import { registerKnowledgeCatalog } from '../lib/recall.js'

function toolRig(provider, options = {}) {
  const registered = new Map()
  const ctx = { tools: { register(tool) { registered.set(tool.name, tool); return () => registered.delete(tool.name) } } }
  const dispose = registerMinimalKbTools(ctx, provider, options)
  return { registered, dispose }
}

test('rules settings default: AI writeback off and AI knowledge base hidden', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ai-defaults-'))
  try {
    const dbPath = join(dir, 'knowledge.sqlite')
    const store = createRulesSettingsStore(dbPath)
    assert.equal(store.read().autoIngest, false, 'AI auto-ingest/writeback must default to off')
    assert.equal(store.read().showAiKnowledgeBase, false, 'AI base must be hidden by default')
    assert.equal(store.read().archiveFinalOnly, true, 'auto archive defaults to final deliverables only')
    store.write({ autoIngest: true, showAiKnowledgeBase: true })
    const reloaded = createRulesSettingsStore(dbPath).read()
    assert.equal(reloaded.autoIngest, true)
    assert.equal(reloaded.showAiKnowledgeBase, true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('AI knowledge base is hidden from kb_search("目录") and the prompt catalog unless enabled', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ai-visibility-'))
  const provider = new LocalKnowledgeProvider(join(dir, 'knowledge.sqlite'))
  t.after(async () => { await provider.close(); rmSync(dir, { recursive: true, force: true }) })
  const ai = await provider.createKnowledgeBase({
    name: 'AI 知识库', description: 'AI 自动抽取', defaultTags: [], extractionInstructions: '', writebackPolicy: 'conservative',
  })
  await provider.create({
    knowledgeBaseId: ai.id, title: '扩散模型笔记', body: '条件引导用于自动沉淀的结论。', group: '会话抽取',
    type: 'fact', tags: [], scope: { kind: 'global' }, confidence: 0.9,
  })

  // 目录：默认隐藏
  const hiddenRig = toolRig(provider)
  const hiddenListing = await hiddenRig.registered.get('kb_search').execute({ query: '目录' }, { signal: new AbortController().signal })
  assert.doesNotMatch(hiddenListing, /AI 知识库/)
  // 检索仍可命中隐藏库的知识，不影响模型使用
  const hiddenHit = await hiddenRig.registered.get('kb_search').execute({ query: '扩散模型' }, { signal: new AbortController().signal })
  assert.match(hiddenHit, /扩散模型笔记/)
  hiddenRig.dispose()

  // 目录：开启展示后出现
  const shownRig = toolRig(provider, { showAiKnowledgeBase: () => true })
  const shownListing = await shownRig.registered.get('kb_search').execute({ query: '目录' }, { signal: new AbortController().signal })
  assert.match(shownListing, /AI 知识库/)
  shownRig.dispose()

  // 提示词 L0 目录：默认隐藏；开启后出现
  const listeners = new Map()
  const ctx = {
    on(name, fn) { listeners.set(name, fn); return () => listeners.delete(name) },
    logger: { warn() {} },
    get() { return undefined },
  }
  let showAi = false
  registerKnowledgeCatalog(ctx, provider, {}, undefined, { showAiKnowledgeBase: () => showAi })
  const empty = { sections: [], contexts: [], tools: [], variables: {} }
  const run = async () => await listeners.get('system-prompt/assemble')(empty, {
    agent: { session: { id: 's-ai-hidden', header: {} } }, signal: new AbortController().signal,
  }, async () => empty)
  const hiddenPrompt = (await run()).sections.find(item => item.name === 'dsh-knowledge:mounts')
  assert.doesNotMatch(hiddenPrompt.text, /\*\*AI 知识库\*\*/)
  showAi = true
  const shownPrompt = (await run()).sections.find(item => item.name === 'dsh-knowledge:mounts')
  assert.match(shownPrompt.text, /\*\*AI 知识库\*\*/)
})
