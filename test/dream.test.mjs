import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  cleanSessionText,
  collectTurnText,
  DreamStore,
  dreamDue,
  localClock,
  renderDreamPrompt,
  runDream,
} from '../lib/dream.js'

const shanghai = 'Asia/Shanghai'

test('the digest is due once per local day, only after the configured time', () => {
  // 2026-12-10 23:10 Asia/Shanghai
  const at = Date.parse('2026-12-10T23:10:00+08:00')
  const settings = { enabled: true, time: '23:30', timeZone: shanghai, baseName: '每日整理', maxInputChars: 10_000, retentionDays: 14 }
  assert.equal(localClock(at, shanghai).day, '2026-12-10')
  assert.equal(dreamDue(at, settings, {}), false, 'not yet 23:30')
  assert.equal(dreamDue(at + 30 * 60_000, settings, {}), true)
  assert.equal(dreamDue(at + 30 * 60_000, settings, { lastRunDay: '2026-12-10' }), false, 'already ran today')
  assert.equal(dreamDue(at + 30 * 60_000, { ...settings, enabled: false }, {}), false, 'disabled')
  assert.equal(dreamDue(at + 30 * 60_000, settings, { lastRunDay: '2026-12-09' }), true, 'yesterday ran, today not')
})

test('only prose is kept: attachment markers and file lists are dropped', () => {
  const raw = [
    '看一下这个',
    '![截图](attachment://sha256:abc)',
    '- `报告.pdf`',
    '- `notes.md`',
    '然后继续讨论日报的结构',
  ].join('\n')
  const cleaned = cleanSessionText(raw, 1000)
  assert.match(cleaned, /看一下这个/u)
  assert.match(cleaned, /日报的结构/u)
  assert.doesNotMatch(cleaned, /attachment:|报告\.pdf|notes\.md/u)
})

test('one turn keeps text blocks and ignores files, images and tool output', () => {
  const events = [
    { type: 'user/message', data: { turn: 1, message: { content: [
      { type: 'text', text: '整理一下今天的会议' },
      { type: 'file', attachment: { name: 'a.pdf' } },
      { type: 'image', attachment: { mediaType: 'image/png' } },
    ] } } },
    { type: 'tool/result', data: { turn: 1, message: { content: [{ type: 'text', text: '工具输出不应出现' }] } } },
    { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '好的，先按主题分组。' }] } } },
    { type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: '另一轮' }] } } },
  ]
  assert.deepEqual(collectTurnText(events, 1), { user: '整理一下今天的会议', assistant: '好的，先按主题分组。' })
})

test('the prompt groups turns by session and honours the character budget', () => {
  const entries = [
    { day: '2026-12-10', sessionId: 's1', sessionTitle: '日报结构', turn: 1, user: '先看数据', assistant: '好', at: 1 },
    { day: '2026-12-10', sessionId: 's1', sessionTitle: '日报结构', turn: 2, user: '再加结论', assistant: '已加', at: 2 },
    { day: '2026-12-10', sessionId: 's2', turn: 1, user: '另一条会话', assistant: '', at: 3 },
    { day: '2026-12-09', sessionId: 's1', turn: 9, user: '昨天的内容', assistant: '不应出现', at: 4 },
  ]
  const prompt = renderDreamPrompt(entries, '2026-12-10', 10_000)
  assert.equal(prompt.sessions, 2)
  assert.equal(prompt.turns, 3)
  assert.match(prompt.text, /## 会话：日报结构/u)
  assert.match(prompt.text, /### 第 2 轮/u)
  assert.doesNotMatch(prompt.text, /昨天的内容/u)
  const cut = renderDreamPrompt(entries, '2026-12-10', 40)
  assert.ok(cut.text.endsWith('（后续内容已省略）'))
})

test('entries survive a store round trip and prune drops old days', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kn-dream-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new DreamStore(root)
  const entry = { day: '2026-12-10', sessionId: 's1', turn: 1, user: '你好', assistant: '在', at: Date.now() }
  await store.append(entry)
  await store.append({ ...entry, day: '2026-11-01', turn: 2 })
  assert.equal((await store.readDay('2026-12-10')).length, 1)
  assert.equal((await store.readDay('2026-11-01')).length, 1)
  await store.prune(14, '2026-12-10')
  assert.equal((await store.readDay('2026-11-01')).length, 0)
  assert.equal((await store.readDay('2026-12-10')).length, 1)
  assert.match(await readFile(join(root, 'dream', 'entries.jsonl'), 'utf8'), /你好/u)
})

test('a run publishes once, records the day, and a second call skips', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kn-dream-run-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new DreamStore(root)
  const at = Date.parse('2026-12-10T23:40:00+08:00')
  await store.append({ day: '2026-12-10', sessionId: 's1', turn: 1, user: '讨论日报', assistant: '给出结构', at })
  const published = []
  const deps = {
    store,
    settings: { enabled: true, time: '23:30', timeZone: shanghai, baseName: '每日整理', maxInputChars: 10_000, retentionDays: 14 },
    now: () => at,
    async complete({ system, user }) {
      assert.match(system, /每日整理/u)
      assert.match(user, /讨论日报/u)
      return '# 每日整理 · 2026-12-10\n\n## 今天做了什么\n- 讨论了日报结构'
    },
    async publish(input) { published.push(input); return 'doc-1' },
    log() {},
  }
  const first = await runDream(deps)
  assert.equal(first.status, 'written')
  assert.equal(first.sessions, 1)
  assert.equal(published.length, 1)
  assert.equal(published[0].title, '每日整理 · 2026-12-10')
  assert.match(published[0].body, /日报结构/u)
  assert.equal((await store.state()).lastRunDay, '2026-12-10')

  const second = await runDream(deps)
  assert.equal(second.status, 'skipped')
  assert.equal(published.length, 1)
})

test('a failed model call leaves the day unrecorded so the next tick retries', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kn-dream-fail-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new DreamStore(root)
  const at = Date.parse('2026-12-10T23:40:00+08:00')
  await store.append({ day: '2026-12-10', sessionId: 's1', turn: 1, user: '内容', assistant: '回答', at })
  const result = await runDream({
    store,
    settings: { enabled: true, time: '23:30', timeZone: shanghai, baseName: '每日整理', maxInputChars: 10_000, retentionDays: 14 },
    now: () => at,
    async complete() { throw new Error('模型超时') },
    async publish() { throw new Error('should not publish') },
    log() {},
  })
  assert.equal(result.status, 'failed')
  assert.match(result.reason, /模型超时/u)
  assert.equal((await store.state()).lastRunDay, undefined)
  assert.match((await store.state()).lastError, /模型超时/u)
})

test('an empty run does not stamp lastRunDay, so a later run the same day still fires', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kn-dream-empty-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new DreamStore(root)
  const at = Date.parse('2026-12-15T07:57:00+08:00')
  const deps = {
    store,
    settings: { enabled: true, time: '19:00', timeZone: shanghai, baseName: '每日整理', maxInputChars: 10_000, retentionDays: 14 },
    now: () => Date.now(),
    async complete() { return '# 每日整理' },
    async publish() { return 'doc-1' },
    log() {},
  }
  // 模拟早上（未到 19:00）手动触发了一次空运行。
  const early = await runDream({ ...deps, now: () => at }, true)
  assert.equal(early.status, 'skipped')
  assert.equal(early.reason, 'no entries')
  assert.equal((await store.state()).lastRunDay, undefined, 'empty run must not block the day')
  await store.append({ day: '2026-12-15', sessionId: 's1', turn: 1, user: '早上的对话', assistant: '回答', at: at + 3600_000 })
  const evening = Date.parse('2026-12-15T19:01:00+08:00')
  const later = await runDream({ ...deps, now: () => evening })
  assert.equal(later.status, 'written')
  assert.equal((await store.state()).lastRunDay, '2026-12-15')
  assert.ok((await store.state()).doneDays.includes('2026-12-15'))
})
