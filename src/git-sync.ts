import { cp, mkdir, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

export interface GitSyncOptions {
  root: string
  documentsPath: string
  remoteUrl?: string
  branch: string
  token?: string
  authorName: string
  authorEmail: string
}

export interface GitSyncStatus {
  configured: boolean
  root: string
  remoteUrl: string
  branch: string
  exists: boolean
  dirty: boolean
  lastCommit: string
  ahead: number
  behind: number
}

/** Git/Gitee outbound mirror of the Markdown projection. Never stores the token in .git/config. */
export class GitSyncService {
  constructor(private readonly options: GitSyncOptions) {}

  private get repo(): string { return this.options.root }

  private env(): NodeJS.ProcessEnv {
    return { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo' }
  }

  private remoteForPush(): string {
    const remote = this.options.remoteUrl ?? ''
    const token = this.options.token
    if (token === undefined || token.length === 0 || !remote.startsWith('https://')) return remote
    try {
      const url = new URL(remote)
      url.username = 'oauth2'
      url.password = token
      return url.toString()
    } catch {
      return remote
    }
  }

  private async run(args: string[], options: { allowFailure?: boolean } = {}): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn('git', args, { cwd: this.repo, env: this.env(), stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      child.stdout?.on('data', chunk => { stdout += String(chunk) })
      child.stderr?.on('data', chunk => { stderr += String(chunk) })
      child.on('error', reject)
      child.on('close', code => {
        if (code === 0 || options.allowFailure === true) resolve(stdout.trim())
        else reject(new Error(gitError(stderr, `git ${args[0] ?? ''}`)))
      })
    })
  }

  async ensure(): Promise<void> {
    await mkdir(this.repo, { recursive: true })
    let isRepo = false
    try { await stat(join(this.repo, '.git')); isRepo = true } catch {}
    if (!isRepo) await this.run(['init', '-b', this.options.branch])
    await this.run(['config', 'user.name', this.options.authorName])
    await this.run(['config', 'user.email', this.options.authorEmail])
    if (this.options.remoteUrl !== undefined && this.options.remoteUrl.length > 0) {
      const current = await this.run(['remote', 'get-url', 'origin'], { allowFailure: true })
      if (current.length === 0) await this.run(['remote', 'add', 'origin', this.options.remoteUrl])
      else if (current !== this.options.remoteUrl) await this.run(['remote', 'set-url', 'origin', this.options.remoteUrl])
    }
  }

  async status(): Promise<GitSyncStatus> {
    const configured = (this.options.remoteUrl ?? '').length > 0
    let exists = false
    try { await stat(join(this.repo, '.git')); exists = true } catch {}
    if (!exists) return { configured, root: this.repo, remoteUrl: this.options.remoteUrl ?? '', branch: this.options.branch, exists: false, dirty: false, lastCommit: '', ahead: 0, behind: 0 }
    const dirty = (await this.run(['status', '--porcelain'])).length > 0
    const lastCommit = await this.run(['log', '-1', '--pretty=%h %s'], { allowFailure: true })
    const ahead = Number(await this.run(['rev-list', '--count', `origin/${this.options.branch}..HEAD`], { allowFailure: true })) || 0
    const behind = Number(await this.run(['rev-list', '--count', `HEAD..origin/${this.options.branch}`], { allowFailure: true })) || 0
    return { configured, root: this.repo, remoteUrl: this.options.remoteUrl ?? '', branch: this.options.branch, exists, dirty, lastCommit, ahead, behind }
  }

  async push(message = 'knowledge sync'): Promise<{ committed: boolean; pushed: boolean; status: GitSyncStatus }> {
    await this.ensure()
    await syncDocuments(this.options.documentsPath, join(this.repo, 'docs'))
    await this.run(['add', '-A'])
    const staged = (await this.run(['status', '--porcelain'])).length > 0
    let committed = false
    if (staged) {
      await this.run(['commit', '-m', message])
      committed = true
    }
    if ((this.options.remoteUrl ?? '').length > 0) {
      await this.run(['push', '-u', this.remoteForPush(), `HEAD:${this.options.branch}`])
    }
    return { committed, pushed: (this.options.remoteUrl ?? '').length > 0, status: await this.status() }
  }

  async pull(): Promise<{ pulled: boolean; status: GitSyncStatus }> {
    await this.ensure()
    if ((this.options.remoteUrl ?? '').length === 0) throw new Error('未配置 Git/Gitee 远端地址')
    await this.run(['pull', '--rebase', '--autostash', this.remoteForPush(), this.options.branch])
    return { pulled: true, status: await this.status() }
  }
}

async function syncDocuments(source: string, destination: string): Promise<void> {
  let entries: string[] = []
  try { entries = await readdir(source) } catch { return }
  await rm(destination, { recursive: true, force: true })
  await mkdir(destination, { recursive: true })
  for (const entry of entries) {
    const from = join(source, entry)
    try {
      if ((await stat(from)).isDirectory()) await cp(from, join(destination, entry), { recursive: true })
      else await cp(from, join(destination, entry))
    } catch {}
  }
}

function gitError(stderr: string, prefix: string): string {
  const text = stderr.trim().split(/\r?\n/u).slice(-3).join(' ')
  const redacted = text.replace(/https:\/\/[^@\s]+@/gu, 'https://***@')
  return redacted.length === 0 ? prefix : `${prefix}: ${redacted}`
}
