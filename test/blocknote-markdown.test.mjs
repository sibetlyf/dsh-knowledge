import assert from 'node:assert/strict'
import test from 'node:test'
import { fallbackPlainTaskLists, prepareMarkdownForBlockNote } from '../lib/blocknote-markdown.js'

test('BlockNote workaround tightens loose task lists without touching other blank lines', () => {
  const looseTasks = '- [ ] 第一项\n\n- [x] 第二项'
  assert.equal(prepareMarkdownForBlockNote(looseTasks), '- [ ] 第一项\n- [x] 第二项')

  const taskWithImage = '- [ ] 调研\n\n  ![BlockNote image](https://example.com/a.png)\n\n- [ ] 下一步'
  assert.equal(
    prepareMarkdownForBlockNote(taskWithImage),
    '- [ ] 调研\n  ![BlockNote image](https://example.com/a.png)\n- [ ] 下一步',
  )

  const nested = '- 普通项\n\n  - [ ] 子任务一\n\n  - [ ] 子任务二\n\n普通段落\n\n- 普通列表\n\n- 另一项'
  const normalized = prepareMarkdownForBlockNote(nested)
  assert.match(normalized, /  - \[ \] 子任务一\n  - \[ \] 子任务二/)
  assert.match(normalized, /子任务二\n\n普通段落/) // list ends: keep the blank line before paragraph
  assert.match(normalized, /- 普通列表\n\n- 另一项/) // plain bullet list is untouched

  const code = '- [ ] 任务\n\n  ```js\n  const a = 1\n\n  const b = 2\n  ```'
  assert.equal(
    prepareMarkdownForBlockNote(code),
    '- [ ] 任务\n  ```js\n  const a = 1\n\n  const b = 2\n  ```',
  )
  assert.equal(prepareMarkdownForBlockNote(''), '')
  assert.equal(prepareMarkdownForBlockNote('普通文本\n\n\n段落'), '普通文本\n\n\n段落')
})

test('fallback removes checkbox markers but keeps ordinary list items', () => {
  assert.equal(
    fallbackPlainTaskLists('- [ ] 一\n  - [x] 二\n- 普通项\n1. [ ] 三'),
    '- 一\n  - 二\n- 普通项\n1. 三',
  )
})
