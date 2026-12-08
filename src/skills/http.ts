/**
 * 技能库 HTTP 接口（供控制台与工具使用）。
 *
 * 只做"读 + 审核 + 回滚"：生成提案需要模型，由工具层（会话模型）或后续
 * `POST /skills/propose` 的模型注入完成，这里不偷用别的模型。
 */
import type { LocalKnowledgeProvider } from '../local-provider.js'

export interface SkillsHttpDeps {
  provider: LocalKnowledgeProvider
}

export interface SkillsHttpResult {
  status: number
  body: unknown
}

function ok(body: unknown): SkillsHttpResult {
  return { status: 200, body }
}

function fail(status: number, message: string): SkillsHttpResult {
  return { status, body: { error: message } }
}

const STATUSES = new Set(['candidate', 'active', 'rejected', 'deprecated'])

export async function handleSkillsHttp(
  deps: SkillsHttpDeps,
  method: string,
  segments: readonly string[],
  query: URLSearchParams,
  body: () => Promise<Record<string, unknown>>,
): Promise<SkillsHttpResult> {
  const resource = segments[1]

  if (method === 'GET' && resource === undefined) {
    const status = query.get('status')
    if (status !== null && !STATUSES.has(status)) return fail(400, `unknown skill status: ${status}`)
    const skills = deps.provider.listSkills(status === null ? undefined : (status as 'candidate' | 'active' | 'rejected' | 'deprecated'))
    return ok({ skills })
  }

  if (method === 'GET' && resource === 'proposals') {
    const name = query.get('name') ?? undefined
    const limit = Math.max(1, Math.min(Number(query.get('limit') ?? 30) || 30, 200))
    return ok({ proposals: deps.provider.listSkillProposals(name, limit) })
  }

  const name = resource
  const action = segments[2]

  if (method === 'POST' && name !== undefined && action === 'promote') {
    const result = await deps.provider.promoteSkill(name)
    return ok(result)
  }

  if (method === 'POST' && name !== undefined && action === 'deprecate') {
    const changed = deps.provider.deprecateSkill(name)
    if (!changed) return fail(404, `skill ${name} was not found`)
    return ok({ name, status: 'deprecated' })
  }

  if (method === 'POST' && name !== undefined && action === 'rollback') {
    const input = await body()
    const version = Number(input.version)
    if (!Number.isInteger(version) || version < 1) return fail(400, 'version must be a positive integer')
    const result = await deps.provider.rollbackSkill(name, version)
    return ok(result)
  }

  if (method === 'POST' && name !== undefined && action === 'apply') {
    const input = await body()
    const contentMd = typeof input.contentMd === 'string' ? input.contentMd : ''
    if (contentMd.trim().length === 0) return fail(400, 'contentMd is required')
    const kind = input.action === 'update' ? 'update' : 'create'
    try {
      const result = await deps.provider.applySkillProposal({ name, action: kind, contentMd })
      return ok(result)
    } catch (error) {
      const status = (error as { status?: number }).status
      return fail(status === 400 ? 400 : 500, error instanceof Error ? error.message : 'apply failed')
    }
  }

  return fail(404, 'unknown skill route')
}
