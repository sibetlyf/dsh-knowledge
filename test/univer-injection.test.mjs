import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

test('resolveUniver guards direct ctx.univer access for Cordis inject checks', async () => {
  const source = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8')
  assert.match(source, /if \(boundUniver !== undefined\) return boundUniver/)
  assert.match(source, /try \{\s*const direct = context\.univer\s*if \(direct !== undefined\) return direct as Parameters<typeof openUniverEditor>\[0\]\s*\} catch/s)
  const built = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8')
  assert.match(built, /const direct = context\.univer/)
  // The fallback must not be a bare top-level property read before try/catch.
  assert.doesNotMatch(source, /if \(boundUniver !== undefined\) return boundUniver\s*const context[^\n]*\n\s*const direct = context\.univer/)
})
