import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

test('dsh-univer-office is a required runtime dependency and activated by the bundle patch', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.ok(pkg.dependencies['dsh-univer-office'], 'must be in dependencies (not only peer/dev)')
  assert.equal(pkg.peerDependencies['dsh-univer-office'], undefined)
  assert.equal(pkg.devDependencies['dsh-univer-office'], undefined)
  const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  const univerIndex = patch.indexOf("name: 'dsh-univer-office'")
  const knowledgeIndex = patch.indexOf("name: '@cmjt/dsh-knowledge'")
  assert.ok(univerIndex >= 0, 'cordis.patch.yml inserts the univer row')
  assert.ok(knowledgeIndex >= 0)
  assert.ok(univerIndex < knowledgeIndex, 'univer row is inserted before dsh-knowledge')
  assert.match(patch, /- id: univer\s+name: 'dsh-univer-office'/)

  const source = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8')
  assert.match(source, /export const inject = \[[^\]]*'univer'[^\]]*\]/)
  const built = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8')
  assert.match(built, /const inject = \[[^\]]*"univer"[^\]]*\]|const inject = \[[^\]]*'univer'[^\]]*\]/)
})
