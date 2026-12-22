import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path'

/**
 * Locating a linked source document again after the machine, drive layout or
 * folder tree changed. Only path suffixes / the basename are reused; nothing
 * here scans a whole drive or follows symlinks out of a search root.
 */

export interface LinkedSourceLocatorInput {
  /** Path as recorded in knowledge_document_sources.source_path. */
  sourcePath: string
  /** sha256 recorded when the file was linked ('' / undefined when unknown). */
  sourceSha256?: string | undefined
  /** Extension recorded in the database (used when the stored path has none). */
  extension?: string | undefined
}

export interface LinkedSourceLocatorOptions {
  /** Plausible roots a relocated copy may live under. Defaults to cwd + homedir. */
  roots?: readonly string[] | undefined
  /** Platform semantics for path comparison (defaults to process.platform). */
  platform?: NodeJS.Platform | undefined
  /** Recursive depth below each root; 0 disables the recursive search. */
  maxDepth?: number | undefined
  /** Global cap on directory entries visited by the recursive search. */
  maxEntries?: number | undefined
  /** Files larger than this are never hashed. */
  maxHashBytes?: number | undefined
}

export interface LocatedLinkedSource {
  /** Absolute path of the located file (canonical root + relative suffix). */
  path: string
  /**
   * stored         - the recorded path itself exists (nothing was relocated)
   * root-relative  - a relative recorded path was found under a search root
   * sha256         - a candidate's content hash matches the recorded hash
   * basename       - no hash was recorded; exactly one basename match existed
   */
  match: 'stored' | 'root-relative' | 'sha256' | 'basename'
  sha256?: string
  size: number
  mtimeMs: number
  extension: string
}

const DEFAULT_MAX_DEPTH = 4
const DEFAULT_MAX_ENTRIES = 8000
const DEFAULT_MAX_HASH_BYTES = 128 * 1024 * 1024
const MAX_TAIL_SEGMENTS = 4

/** Directories that never hold a user's relocated documents and can be huge. */
const SKIPPED_DIRECTORY_NAMES = new Set([
  'node_modules', 'dist', 'build', 'out', 'target', 'coverage',
  'appdata', 'library', 'windows', 'program files', 'program files (x86)', 'programdata',
  '$recycle.bin', 'system volume information',
])

interface FileInfo {
  size: number
  mtimeMs: number
}

interface SearchRoot {
  root: string
}

interface Candidate {
  path: string
  info: FileInfo
}

function pathKey(value: string, insensitive: boolean): string {
  return insensitive ? value.toLowerCase() : value
}

function isWithin(child: string, parent: string, insensitive: boolean): boolean {
  const childKey = pathKey(resolve(child), insensitive)
  const parentKey = pathKey(resolve(parent), insensitive)
  if (childKey === parentKey) return true
  return childKey.startsWith(parentKey.endsWith(sep) ? parentKey : `${parentKey}${sep}`)
}

function normaliseExtension(value: string | undefined): string {
  return (value ?? '').trim().replace(/^\.+/u, '').toLowerCase()
}

/** stat/lstat wrapper: returns undefined for anything that is not a regular file. */
async function regularFile(path: string, followTerminalSymlink: boolean): Promise<FileInfo | undefined> {
  try {
    const info = followTerminalSymlink ? await stat(path) : await lstat(path)
    if (!info.isFile() || info.isSymbolicLink()) return undefined
    return { size: info.size, mtimeMs: Math.trunc(info.mtimeMs) }
  } catch {
    return undefined
  }
}

async function hashFile(path: string, maxBytes: number): Promise<string | undefined> {
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes) return undefined
    const hash = createHash('sha256')
    const stream = createReadStream(path)
    for await (const chunk of stream) hash.update(chunk as Buffer)
    return hash.digest('hex')
  } catch {
    return undefined
  }
}

async function canonicalRoots(roots: readonly string[], insensitive: boolean): Promise<SearchRoot[]> {
  const result: SearchRoot[] = []
  const seen = new Set<string>()
  for (const candidate of roots) {
    if (typeof candidate !== 'string' || candidate.trim().length === 0) continue
    try {
      const canonical = await realpath(resolve(candidate))
      if (!(await stat(canonical)).isDirectory()) continue
      const key = pathKey(canonical, insensitive)
      if (seen.has(key)) continue
      seen.add(key)
      result.push({ root: canonical })
    } catch {
      // missing / unreadable roots are simply not searchable
    }
  }
  return result
}

/** Path tails from most specific (up to 4 segments) down to the basename alone. */
function pathTails(sourcePath: string): string[][] {
  const segments = sourcePath.replace(/\\/gu, '/').split('/').filter(segment => segment.length > 0 && segment !== '.')
  const tails: string[][] = []
  const max = Math.min(MAX_TAIL_SEGMENTS, segments.length)
  for (let length = max; length >= 1; length -= 1) {
    const tail = segments.slice(segments.length - length)
    // A drive letter / parent traversal is never a meaningful relative tail.
    if (tail.some(segment => segment === '..' || /^[A-Za-z]:$/u.test(segment))) continue
    tails.push(tail)
  }
  return tails
}

/**
 * A direct root+suffix candidate is only trusted when it is a regular,
 * non-symlink file and its real directory still lives inside the canonical
 * root (so an intermediate symlinked folder cannot escape the search root).
 */
async function safeDirectCandidate(candidate: string, root: string, insensitive: boolean): Promise<FileInfo | undefined> {
  if (!isWithin(candidate, root, insensitive)) return undefined
  const info = await regularFile(candidate, false)
  if (info === undefined) return undefined
  try {
    const directoryReal = await realpath(dirname(candidate))
    if (!isWithin(directoryReal, root, insensitive)) return undefined
    const fileReal = await realpath(candidate)
    if (!isWithin(fileReal, root, insensitive)) return undefined
  } catch {
    return undefined
  }
  return info
}

/**
 * Breadth-first, symlink-free walk bounded by depth and a global entry budget.
 * Only file names matching `matches` are stat'ed and returned.
 */
async function collectByWalk(
  root: string,
  matches: (path: string) => boolean,
  maxDepth: number,
  budget: { remaining: number },
  insensitive: boolean,
  seen: Set<string>,
  found: Candidate[],
): Promise<void> {
  if (maxDepth <= 0 || budget.remaining <= 0) return
  // Never recursively crawl a filesystem root (C:\ or /).
  if (dirname(root) === root) return
  let level: string[] = [root]
  for (let depth = 1; depth <= maxDepth && level.length > 0 && budget.remaining > 0; depth += 1) {
    const next: string[] = []
    for (const directory of level) {
      if (budget.remaining <= 0) break
      let entries
      try {
        entries = await readdir(directory, { withFileTypes: true })
      } catch {
        continue
      }
      budget.remaining -= entries.length
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue
        const full = join(directory, entry.name)
        if (entry.isDirectory()) {
          if (entry.name.startsWith('.') || SKIPPED_DIRECTORY_NAMES.has(entry.name.toLowerCase())) continue
          if (depth < maxDepth) next.push(full)
          continue
        }
        if (!entry.isFile() || !matches(full)) continue
        const key = pathKey(full, insensitive)
        if (seen.has(key)) continue
        const info = await regularFile(full, false)
        if (info === undefined) continue
        seen.add(key)
        found.push({ path: full, info })
      }
    }
    level = next
  }
}

export async function locateLinkedSource(
  input: LinkedSourceLocatorInput,
  options: LinkedSourceLocatorOptions = {},
): Promise<LocatedLinkedSource | undefined> {
  try {
    const sourcePath = typeof input.sourcePath === 'string' ? input.sourcePath.trim() : ''
    if (sourcePath.length === 0 || sourcePath.includes('\0')) return undefined
    const platform = options.platform ?? process.platform
    const insensitive = platform === 'win32'
    const maxDepth = Math.max(0, Math.trunc(options.maxDepth ?? DEFAULT_MAX_DEPTH))
    const maxEntries = Math.max(0, Math.trunc(options.maxEntries ?? DEFAULT_MAX_ENTRIES))
    const maxHashBytes = Math.max(0, Math.trunc(options.maxHashBytes ?? DEFAULT_MAX_HASH_BYTES))
    const searchRoots = await canonicalRoots(options.roots ?? [process.cwd(), homedir()], insensitive)

    const expectedBase = sourcePath.replace(/\\/gu, '/').split('/').filter(segment => segment.length > 0 && segment !== '.').pop() ?? ''
    if (expectedBase.length === 0 || expectedBase === '..') return undefined
    const recordedExt = normaliseExtension(input.extension)
    const expectedExt = normaliseExtension(extname(expectedBase)) || recordedExt
    const storedSha = typeof input.sourceSha256 === 'string' ? input.sourceSha256.trim().toLowerCase().replace(/^sha256:/u, '') : ''

    const makeResult = (path: string, info: FileInfo, match: LocatedLinkedSource['match'], sha256?: string): LocatedLinkedSource => ({
      path,
      match,
      size: info.size,
      mtimeMs: info.mtimeMs,
      extension: normaliseExtension(extname(path)),
      ...(sha256 === undefined || sha256.length === 0 ? {} : { sha256 }),
    })

    // 1) The recorded path itself, exactly as historically read (relative to cwd).
    const direct = resolve(sourcePath)
    const directInfo = await regularFile(direct, true)
    if (directInfo !== undefined) return makeResult(direct, directInfo, 'stored')

    // 2) A relative recorded path may be anchored at one of the supplied roots.
    if (!isAbsolute(sourcePath)) {
      for (const { root } of searchRoots) {
        const anchored = resolve(root, sourcePath)
        if (!isWithin(anchored, root, insensitive)) continue
        const info = await regularFile(anchored, true)
        if (info !== undefined) return makeResult(anchored, info, 'root-relative')
      }
    }

    const tails = pathTails(sourcePath)
    if (tails.length === 0) return undefined
    const baseMatches = (candidatePath: string): boolean => {
      const candidateBase = basename(candidatePath)
      const same = candidateBase === expectedBase
        || (insensitive && candidateBase.toLowerCase() === expectedBase.toLowerCase())
      if (!same) return false
      if (expectedExt.length > 0 && normaliseExtension(extname(candidateBase)) !== expectedExt) return false
      return true
    }

    // 3) Direct root + suffix combinations (longest, most specific suffix first).
    const candidates: Candidate[] = []
    const seen = new Set<string>()
    for (const tail of tails) {
      const tailBase = tail[tail.length - 1] ?? ''
      if (expectedExt.length > 0 && normaliseExtension(extname(tailBase)) !== expectedExt) continue
      for (const { root } of searchRoots) {
        const candidate = join(root, ...tail)
        const key = pathKey(candidate, insensitive)
        if (seen.has(key)) continue
        const info = await safeDirectCandidate(candidate, root, insensitive)
        if (info === undefined) continue
        seen.add(key)
        candidates.push({ path: candidate, info })
      }
    }

    // 4) Cheap bounded walk below each root for copies that also got re-foldered.
    const budget = { remaining: maxEntries }
    for (const { root } of searchRoots) {
      if (budget.remaining <= 0) break
      await collectByWalk(root, baseMatches, maxDepth, budget, insensitive, seen, candidates)
    }
    if (candidates.length === 0) return undefined

    // 5) Match. A recorded hash is authoritative: a same-named file with other
    //    content is never accepted. Without a hash only a unique candidate is.
    if (storedSha.length > 0) {
      for (const candidate of candidates) {
        const digest = await hashFile(candidate.path, maxHashBytes)
        if (digest !== undefined && digest === storedSha) return makeResult(candidate.path, candidate.info, 'sha256', digest)
      }
      return undefined
    }
    if (candidates.length !== 1) return undefined
    const only = candidates[0]
    if (only === undefined) return undefined
    const digest = await hashFile(only.path, maxHashBytes)
    return makeResult(only.path, only.info, 'basename', digest)
  } catch {
    return undefined
  }
}
