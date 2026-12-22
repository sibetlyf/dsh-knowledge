import assert from 'node:assert/strict'
import test from 'node:test'
import { registerKnowledgeRecall } from '../lib/recall.js'
import { KnowledgeHandleCodec } from '../lib/retrieval.js'

function userMessage(id, text) {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

test('auto recall fires on later turns, falls back to active bases, and appends only once per turn', async () => {
  let listener
  const ctx = {
    on(name, fn) { if (name === 'agent/pre-step') listener = fn; return () => {} },
    logger: { warn() {}, info() {}, debug() {}, error() {} },
    get() { return undefined },
  }
  const queries = []
  const provider = {
    async resolveMounts() { return [] },
    async listKnowledgeBases() {
      return [{ id: 'kb-papers', name: '我的上传', status: 'active', createdAt: '2026-01-01', updatedAt: '2026-01-01' }]
    },
    async searchWiki(query) {
      queries.push(query)
      return [{ slug: 'paper-x', kbId: 'kb-papers', title: '论文 X', summary: '关于 X 的方法', snippet: 'X', status: 'done', score: 0.9 }]
    },
  }
  const config = { autoRecallLimit: 3, autoRecallMinScore: 0.2, recallMaxChars: 5000 }
  registerKnowledgeRecall(ctx, provider, config, new KnowledgeHandleCodec(Buffer.alloc(32, 1)))
  assert.equal(typeof listener, 'function')
  const signal = new AbortController().signal
  const agent = { session: { id: 's-auto-recall', header: { cwd: 'G:\\dsh-test' } } }
  const nextWith = messages => async () => ({ kind: 'enter', messages })

  // Turn 1: mounts are empty, so all active bases are used as fallback.
  const turn1Messages = [userMessage('u1', '请参考知识库里的论文《论文 X》')]
  const first = await listener({ agent, turn: 1, step: 1, signal }, nextWith(turn1Messages))
  assert.equal(first.kind, 'enter')
  assert.equal(first.messages.length, 2)
  assert.equal(first.messages[1].source.form, 'recall')
  assert.match(first.messages[1].content[0].text, /论文 X/)

  // Turn 2: the old turn-1 recall must not block a new recall for "use those papers to make a PPT".
  const history = [userMessage('u1', '请参考知识库里的论文《论文 X》'), first.messages[1]]
  const second = await listener({ agent, turn: 2, step: 1, signal }, nextWith([...history, userMessage('u2', '按照这些论文做一份PPT')]))
  assert.equal(second.kind, 'enter')
  assert.equal(second.messages.length, 4)
  assert.equal(second.messages.at(-1).source.form, 'recall')
  // The short follow-up carries the previous user topic into the recall query.
  assert.match(queries.at(-1), /论文 X/)
  assert.match(queries.at(-1), /做一份PPT/)

  // Step 2 of the same turn must not inject a second time.
  const step2 = await listener({ agent, turn: 2, step: 2, signal }, nextWith(second.messages))
  assert.equal(step2.messages.length, 4)

  // If this turn's user message is already followed by a recall notice, do not duplicate it.
  const already = await listener({ agent, turn: 2, step: 1, signal }, nextWith(second.messages))
  assert.equal(already.messages.length, 4)

  // Pure verbal acknowledgements do not trigger a search.
  const skipped = await listener({ agent, turn: 3, step: 1, signal }, nextWith([...second.messages, userMessage('u3', '继续')]))
  assert.equal(skipped.messages.length, 5)
})
