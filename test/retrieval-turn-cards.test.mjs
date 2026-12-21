import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

test('end-of-turn retrieval cards are registered on the conversation turnTail slot', async () => {
  const client = await readFile(new URL('../src/client.tsx', import.meta.url), 'utf8')
  assert.match(client, /ctx\.slots\.inject\('conversation\.chat\.turnTail'/)
  assert.match(client, /RetrievalTurnCards/)
  assert.match(client, /turn=\{props\.turn\.turn\}/)
  const cards = await readFile(new URL('../src/retrieval-turn-cards.tsx', import.meta.url), 'utf8')
  assert.match(cards, />关系结构</)
  assert.match(cards, /引用（\{references\.length\}）/)
  assert.match(cards, /data-knowledge-retrieval-cards/)
  assert.match(cards, /data-knowledge-relation-structure/)
  assert.match(cards, /data-knowledge-relation-zoom/)
  assert.match(cards, /点击放大/)
  assert.match(cards, /适应窗口/)
  assert.match(cards, /loadSessionRetrieval\(sessionId, controller\.signal, turn\)/)
  const bundle = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.match(bundle, /data-knowledge-retrieval-cards/)
  assert.match(bundle, /data-knowledge-relation-structure/)
  assert.match(bundle, /data-knowledge-relation-zoom/)
})
