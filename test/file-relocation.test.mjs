import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, rename, rm, realpath, symlink, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { LocalKnowledgeProvider } from '../lib/local-provider.js'
import { locateLinkedSource } from '../lib/document-locator.js'

const sha256 = text => createHash('sha256').update(text).digest('hex')

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-file-relocation-'))
  const dbDir = join(root, 'db')
  await mkdir(dbDir, { recursive: true })
  const dbPath = join(dbDir, 'knowledge.sqlite')
  const providers = []
  t.after(async () => {
    for (const provider of providers.reverse()) await provider.close().catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  })
  const openProvider = async (roots) => {
    const provider = new LocalKnowledgeProvider(dbPath, { sourceSearchRoots: roots })
    providers.push(provider)
    return provider
  }
  const withDb = (fn) => {
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('PRAGMA busy_timeout = 5000')
      return fn(db)
    } finally {
      db.close()
    }
  }
  const readRow = entryId => withDb(db => db.prepare(
    'SELECT source_path,source_sha256,source_mtime_ms,source_size,extension FROM knowledge_document_sources WHERE entry_id=?',
  ).get(entryId))
  const editRow = (entryId, sql, ...args) => withDb(db => db.prepare(sql).run(...args, entryId))
  return { root, dbDir, dbPath, openProvider, readRow, editRow }
}

async function linkSource(provider, filePath, knowledgeBaseId) {
  let baseId = knowledgeBaseId
  if (baseId === undefined) {
    const base = await provider.createKnowledgeBase({
      name: 'Relocation', description: '', defaultTags: [], extractionInstructions: '', writebackPolicy: 'conservative',
    })
    baseId = base.id
  }
  return provider.linkSource({ path: filePath, knowledgeBaseId: baseId })
}

async function writeFileAt(path, text) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
  return path
}

test('relocates a moved linked file by its path tail, verifies sha256 and persists the new path', async t => {
  const { root, openProvider, readRow } = await setup(t)
  const content = '# Design spec\n\nmoved across machines\n'
  const oldFile = await writeFileAt(join(root, 'old-machine', 'projects', 'alpha', 'spec.md'), content)
  const provider = await openProvider([join(root, 'new-machine')])
  const linked = await linkSource(provider, oldFile)
  const before = readRow(linked.entryId)
  assert.equal(before.source_path, oldFile)
  assert.equal(before.source_sha256, sha256(content))

  const newFile = join(root, 'new-machine', 'projects', 'alpha', 'spec.md')
  await mkdir(dirname(newFile), { recursive: true })
  await rename(oldFile, newFile)

  const located = await provider.linkedSourcePath(linked.entryId)
  assert.equal(located, await realpath(newFile))

  const after = readRow(linked.entryId)
  assert.equal(after.source_path, located)
  assert.equal(after.source_sha256, sha256(content))
  assert.equal(after.source_size, Buffer.byteLength(content))

  // A fresh provider with no search roots (or with a different machine layout)
  // still resolves immediately because the healed path was written back.
  const reopened = await openProvider([])
  assert.equal(await reopened.linkedSourcePath(linked.entryId), located)
})

test('hash match wins over same-named decoys that are tried earlier', async t => {
  const { root, openProvider, readRow } = await setup(t)
  const content = 'real moved content\n'
  const oldFile = await writeFileAt(join(root, 'old', 'machine', 'docs', 'notes.md'), content)
  const newRoot = join(root, 'new')
  const provider = await openProvider([newRoot])
  const linked = await linkSource(provider, oldFile)

  // Decoys sit at shorter, higher-priority tails under the new root.
  await writeFileAt(join(newRoot, 'notes.md'), 'decoy at root\n')
  await writeFileAt(join(newRoot, 'docs', 'notes.md'), 'decoy with matching tail\n')
  const realFile = await writeFileAt(join(newRoot, 'archive', '2026', 'notes.md'), content)
  await rm(oldFile)

  const located = await provider.linkedSourcePath(linked.entryId)
  assert.equal(located, await realpath(realFile))
  assert.equal(readRow(linked.entryId).source_path, located)
  assert.equal(readRow(linked.entryId).source_sha256, sha256(content))
})

test('a recorded hash that matches nothing is not replaced by a same-named file', async t => {
  const { root, openProvider, readRow } = await setup(t)
  const oldFile = await writeFileAt(join(root, 'old', 'reports', 'q1.md'), 'original\n')
  const newRoot = join(root, 'new')
  const provider = await openProvider([newRoot])
  const linked = await linkSource(provider, oldFile)
  await rm(oldFile)
  await writeFileAt(join(newRoot, 'reports', 'q1.md'), 'different content\n')

  assert.equal(await provider.linkedSourcePath(linked.entryId), undefined)
  const row = readRow(linked.entryId)
  assert.equal(row.source_path, oldFile, 'row must stay untouched when no candidate matches')
  assert.equal(row.source_sha256, sha256('original\n'))
})

test('without a recorded hash only an unambiguous basename match is accepted', async t => {
  const { root, openProvider, readRow, editRow } = await setup(t)
  const content = 'no hash recorded\n'
  const oldFile = await writeFileAt(join(root, 'old', 'docs', 'memo.md'), content)
  const newRoot = join(root, 'new')
  const provider = await openProvider([newRoot])
  const linked = await linkSource(provider, oldFile)
  editRow(linked.entryId, "UPDATE knowledge_document_sources SET source_sha256='' WHERE entry_id=?")
  await rm(oldFile)

  // Two candidates with the same basename are ambiguous.
  const first = await writeFileAt(join(newRoot, 'a', 'memo.md'), 'candidate one\n')
  const second = await writeFileAt(join(newRoot, 'b', 'memo.md'), 'candidate two\n')
  assert.equal(await provider.linkedSourcePath(linked.entryId), undefined)
  assert.equal(readRow(linked.entryId).source_path, oldFile)

  // Removing one leaves exactly one candidate, which is accepted and hashed.
  await rm(second)
  const located = await provider.linkedSourcePath(linked.entryId)
  assert.equal(located, await realpath(first))
  const row = readRow(linked.entryId)
  assert.equal(row.source_path, located)
  assert.equal(row.source_sha256, sha256('candidate one\n'))
})

test('a relative recorded path is anchored at search roots and saved as absolute', async t => {
  const { root, openProvider, readRow, editRow } = await setup(t)
  const content = 'relative source row\n'
  const file = await writeFileAt(join(root, 'relocated-root', 'moved-docs', 'guide.md'), content)
  const provider = await openProvider([join(root, 'relocated-root')])
  const linked = await linkSource(provider, file)
  const relative = 'moved-docs/guide.md'
  editRow(linked.entryId, 'UPDATE knowledge_document_sources SET source_path=? WHERE entry_id=?', relative)

  assert.equal(readRow(linked.entryId).source_path, relative)
  const located = await provider.linkedSourcePath(linked.entryId)
  assert.equal(located, await realpath(file))
  assert.equal(readRow(linked.entryId).source_path, located)
})

test('concurrent resolution calls share one relocation and all return the new path', async t => {
  const { root, openProvider, readRow } = await setup(t)
  const content = 'concurrent relocation\n'
  const oldFile = await writeFileAt(join(root, 'old', 'team', 'plan.md'), content)
  const newRoot = join(root, 'new')
  const provider = await openProvider([newRoot])
  const linked = await linkSource(provider, oldFile)
  const newFile = join(newRoot, 'team', 'plan.md')
  await mkdir(dirname(newFile), { recursive: true })
  await rename(oldFile, newFile)

  const expected = await realpath(newFile)
  const results = await Promise.all([
    provider.linkedSourcePath(linked.entryId),
    provider.linkedSourcePath(linked.entryId),
    provider.linkedSourcePath(linked.entryId),
  ])
  assert.deepEqual(results, [expected, expected, expected])
  assert.equal(readRow(linked.entryId).source_path, expected)
})

test('refreshLinkedSourceIfChanged heals a moved, modified source before refreshing', async t => {
  const { root, openProvider, readRow } = await setup(t)
  const content = 'version one\n'
  const oldFile = await writeFileAt(join(root, 'old', 'guides', 'handbook.md'), content)
  const newRoot = join(root, 'new')
  const provider = await openProvider([newRoot])
  const linked = await linkSource(provider, oldFile)
  const newFile = join(newRoot, 'guides', 'handbook.md')
  await mkdir(dirname(newFile), { recursive: true })
  await rename(oldFile, newFile)
  const future = new Date(Date.now() + 60_000)
  await utimes(newFile, future, future)

  const refreshed = await provider.refreshLinkedSourceIfChanged(linked.entryId)
  assert.ok(refreshed, 'changed mtime at the relocated path must trigger a refresh')
  assert.equal(refreshed.sourcePath, await realpath(newFile))
  assert.equal(refreshed.refreshed, true)
  const row = readRow(linked.entryId)
  assert.equal(row.source_path, await realpath(newFile))
  assert.equal(row.source_sha256, sha256(content))

  // Same size + mtime as recorded: relocation happens but no re-parse is needed.
  const second = await writeFileAt(join(root, 'old2', 'guides', 'handbook.md'), 'version two\n')
  const linked2 = await linkSource(provider, second, refreshed.knowledgeBaseId)
  const moved2 = join(newRoot, 'guides', 'handbook.md')
  await rm(moved2)
  await rename(second, moved2)
  const before = readRow(linked2.entryId)
  assert.equal(await provider.refreshLinkedSourceIfChanged(linked2.entryId), undefined)
  const after = readRow(linked2.entryId)
  assert.equal(after.source_path, await realpath(moved2))
  assert.equal(after.source_mtime_ms, before.source_mtime_ms)
})

test('failures return undefined instead of throwing', async t => {
  const { root, openProvider } = await setup(t)
  const oldFile = await writeFileAt(join(root, 'old', 'gone.md'), 'missing\n')
  const provider = await openProvider([join(root, 'nowhere')])
  const linked = await linkSource(provider, oldFile)
  await rm(oldFile)

  assert.equal(await provider.linkedSourcePath(linked.entryId), undefined)
  assert.equal(await provider.linkedSourcePath('no-such-entry'), undefined)
  assert.equal(await provider.linkedSourcePath(''), undefined)
  assert.equal(await locateLinkedSource({ sourcePath: root }), undefined, 'a directory is not a source file')

  const second = await openProvider([join(root, 'nowhere')])
  await second.close()
  assert.equal(await second.linkedSourcePath(linked.entryId), undefined)
})

test('does not accept a symlink candidate that points outside the search root', async t => {
  const { root, openProvider, readRow } = await setup(t)
  const content = 'outside the root\n'
  const outside = await writeFileAt(join(root, 'outside', 'secret.md'), content)
  const newRoot = join(root, 'new-root')
  await mkdir(join(newRoot, 'docs'), { recursive: true })
  const linkPath = join(newRoot, 'docs', 'secret.md')
  try {
    await symlink(outside, linkPath, 'file')
  } catch (error) {
    t.diagnostic(`symlink creation unavailable: ${error?.code ?? error}`)
    return
  }
  const oldFile = await writeFileAt(join(root, 'old', 'docs', 'secret.md'), content)
  const provider = await openProvider([newRoot])
  const linked = await linkSource(provider, oldFile)
  await rm(oldFile)

  assert.equal(await provider.linkedSourcePath(linked.entryId), undefined)
  assert.equal(readRow(linked.entryId).source_path, oldFile)
})

test('does not escape the search root through a directory symlink or junction', async t => {
  const { root, openProvider, readRow } = await setup(t)
  const content = 'outside the root through a directory link\n'
  const outsideDir = join(root, 'outside-dir')
  await writeFileAt(join(outsideDir, 'moved.md'), content)
  const newRoot = join(root, 'new-root')
  await mkdir(newRoot, { recursive: true })
  try {
    // Junctions work for unprivileged Windows users; plain dir symlinks elsewhere.
    await symlink(outsideDir, join(newRoot, 'docs'), process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    t.diagnostic(`directory link creation unavailable: ${error?.code ?? error}`)
    return
  }
  const oldFile = await writeFileAt(join(root, 'old', 'docs', 'moved.md'), content)
  const provider = await openProvider([newRoot])
  const linked = await linkSource(provider, oldFile)
  await rm(oldFile)

  assert.equal(await provider.linkedSourcePath(linked.entryId), undefined)
  assert.equal(readRow(linked.entryId).source_path, oldFile)
})

test('locateLinkedSource: backslash paths, bounded depth and extension handling', async t => {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-locator-unit-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const content = 'windows style stored path\n'
  const file = await writeFileAt(join(root, 'team', 'plan.md'), content)

  // A Windows-style recorded path on a moved machine: only the tail is reused.
  const located = await locateLinkedSource(
    { sourcePath: 'D:\\Users\\old\\team\\plan.md', sourceSha256: sha256(content) },
    { roots: [root] },
  )
  assert.ok(located)
  assert.equal(located.path, await realpath(file))
  assert.equal(located.match, 'sha256')
  assert.equal(located.sha256, sha256(content))

  // Without a hash a unique basename is accepted.
  const byName = await locateLinkedSource({ sourcePath: 'D:\\Users\\old\\team\\plan.md' }, { roots: [root] })
  assert.equal(byName?.path, await realpath(file))
  assert.equal(byName?.match, 'basename')

  // Recursive search is bounded by maxDepth under the supplied roots.
  const deepContent = 'deep\n'
  const deep = await writeFileAt(join(root, 'a', 'b', 'c', 'd', 'e', 'deep.md'), deepContent)
  const storedDeep = 'Z:\\elsewhere\\deep.md'
  assert.equal(await locateLinkedSource({ sourcePath: storedDeep, sourceSha256: sha256(deepContent) }, { roots: [root], maxDepth: 4 }), undefined)
  const foundDeep = await locateLinkedSource({ sourcePath: storedDeep, sourceSha256: sha256(deepContent) }, { roots: [root], maxDepth: 6 })
  assert.equal(foundDeep?.path, await realpath(deep))

  // Extension recorded in the database is used when the stored path has none:
  // a hashless file whose actual extension differs is not accepted.
  await writeFileAt(join(root, 'plain.txt'), 'not a pdf\n')
  const wrongExtension = await locateLinkedSource({ sourcePath: 'C:\\old\\plain', extension: 'pdf' }, { roots: [root] })
  assert.equal(wrongExtension, undefined)
})
