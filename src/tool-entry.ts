import { Ajv } from 'ajv'
import type { ToolDefinitionLike } from './runtime.js'

export const KNOWLEDGE_ENTRY = 'knowledge'
export const KNOWLEDGE_ENTRY_GUIDE = 'Knowledge operations use ONE tool: knowledge. The four core operations are knowledge_add, knowledge_delete, knowledge_update and knowledge_search. Use action=list for the four core operations and the extension categories, action=list with category=<name|all> to expand extensions, action=describe with tool=<operation> for full parameters, then action=call with tool=<operation> and arguments={...}. knowledge_search handles search (default, across mounted bases), bases (locate knowledge bases) and read (continue with a search handle). Prefer searching before adding; never invent ids or handles. Discovering an operation does not grant write access; scope, permissions and review still apply.'

/** Private dispatch only: never manufacture a nested host call or approval identity. */
const PRIMARY_OPERATIONS = ['knowledge_add', 'knowledge_delete', 'knowledge_update', 'knowledge_search'] as const

/** Catalog group for an extension operation. */
export function operationCategory(name: string): string {
  if (name.startsWith('knowledge_note_')) return 'notes'
  if (name === 'wiki_save_answer' || name.startsWith('wiki_') || name.startsWith('knowledge_wiki_')) return 'wiki'
  if (name.startsWith('skill_') || name === 'knowledge_skill_fuel') return 'skills'
  if (name.startsWith('knowledge_worklog_')) return 'worklog'
  if (name === 'knowledge_calendar') return 'calendar'
  if (name === 'knowledge_memory_recall' || name === 'knowledge_memory_save' || name === 'knowledge_activate_expert' || name === 'knowledge_explore_state' || name === 'knowledge_sleep_consolidate') return 'memory'
  if (name.startsWith('knowledge_document_group')) return 'groups'
  if (name === 'knowledge_record_incident') return 'incidents'
  if (name.startsWith('knowledge_base_')) return 'bases'
  if (name === 'knowledge_read') return 'query'
  if (name === 'knowledge_document_status' || name === 'knowledge_doc_link' || name === 'knowledge_doc_refresh' || name === 'knowledge_save_markdown' || name === 'knowledge_office_query' || name === 'knowledge_artifact_archive' || name.startsWith('doc_')) return 'documents'
  return 'other'
}

/** 已合并旧工具名的向后兼容映射（不出现在 action=list 中，但旧调用方仍可无感调用）。 */
const LEGACY_OPERATION_ALIASES: Readonly<Record<string, { target: string; patch?: Record<string, unknown> }>> = {
  knowledge_wiki_archive_answer: { target: 'wiki_save_answer' },
  knowledge_wiki_index: { target: 'wiki_search', patch: { mode: 'index' } },
  wiki_graph_neighbors: { target: 'wiki_graph', patch: { action: 'neighbors' } },
  wiki_graph_insights: { target: 'wiki_graph', patch: { action: 'insights' } },
}

function resolveOperation(operations: ReadonlyMap<string, ToolDefinitionLike>, name: string | undefined): { operation: ToolDefinitionLike; patch?: Record<string, unknown> } | undefined {
  if (!name) return undefined
  const direct = operations.get(name)
  if (direct) return { operation: direct }
  const alias = LEGACY_OPERATION_ALIASES[name]
  if (!alias) return undefined
  const target = operations.get(alias.target)
  return target ? { operation: target, ...(alias.patch ? { patch: alias.patch } : {}) } : undefined
}

export function knowledgeEntry(definitions: ReadonlyMap<string, ToolDefinitionLike>): ToolDefinitionLike {
  const operations = new Map(definitions)
  // Compile once, without coercion/default insertion or stripping extra fields.
  // Internal schemas retain bounds unsupported by the host's smaller schema DSL.
  const validator = new Ajv({ allErrors: true, strict: true, ownProperties: true })
  const validators = new Map([...operations].map(([name, tool]) => [name, validator.compile(tool.parameters)]))
  for (const operation of operations.values()) {
    if (operation.name === KNOWLEDGE_ENTRY) throw new Error('Recursive knowledge entry is not allowed')
  }
  const parameters: Record<string, unknown> = {
    type: 'object', additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['list', 'describe', 'call'] },
      category: { type: 'string', description: 'Only for action=list: core (default, four operations), a category name from the list, or all.' },
      tool: { type: 'string', description: 'Exact operation name from list; required for describe and call.' },
      arguments: { type: 'object', additionalProperties: true, description: 'Parameters from describe, only for action=call.' },
    },
    required: ['action'],
  }
  const validateEntry = validator.compile(parameters)
  return {
    name: KNOWLEDGE_ENTRY,
    description: KNOWLEDGE_ENTRY_GUIDE,
    parameters,
    output: {
      schema: { type: 'string' },
      render(raw, value) {
        const args = raw as { action?: string; tool?: string; arguments?: unknown } | undefined
        const operation = args?.action === 'call' && args.tool ? operations.get(args.tool) : undefined
        // Preserve rich note previews and all existing output formatting.
        return operation ? operation.output.render(args?.arguments ?? {}, value) : [{ type: 'text', text: String(value) }]
      },
    },
    // Serialize calls conservatively, including preview/confirm state changes.
    isConcurrencySafe: raw => {
      const args = raw as { action?: string } | null
      return args?.action === 'list' || args?.action === 'describe'
    },
    async execute(raw, exec) {
      exec.signal.throwIfAborted()
      if (!exec.agent) throw new Error('knowledge requires an owning DSH session')
      if (!validateEntry(raw)) throw new Error(validator.errorsText(validateEntry.errors))
      const args = raw as { action: string; tool?: string; arguments?: Record<string, unknown>; category?: string }
      if (args.action !== 'call' && args.arguments !== undefined) throw new Error('arguments is only accepted for action=call')
      if (args.action === 'list') {
        if (args.tool !== undefined) throw new Error('tool is only accepted for describe/call')
        // Public operation metadata only: no provider I/O, document names or handles.
        const all = [...operations.values()]
        const category = typeof args.category === 'string' && args.category.trim().length > 0 ? args.category.trim() : 'core'
        const summary = (list: typeof all) => list.map(tool => ({ name: tool.name, summary: tool.description.split(/\.\s/)[0] }))
        if (category === 'all') return JSON.stringify({ operations: summary(all), next: 'describe one operation, then call it. Availability is not authorization; scope and permissions are checked at execution.' })
        if (category === 'core') {
          const core = all.filter(tool => (PRIMARY_OPERATIONS as readonly string[]).includes(tool.name))
          const groups = new Map<string, number>()
          for (const tool of all) {
            if ((PRIMARY_OPERATIONS as readonly string[]).includes(tool.name)) continue
            const group = operationCategory(tool.name)
            groups.set(group, (groups.get(group) ?? 0) + 1)
          }
          return JSON.stringify({
            operations: summary(core),
            categories: [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, count]) => ({ name, count })),
            next: 'Call action=list with category=<name|all> to expand extension operations; describe one operation, then call it. Availability is not authorization; scope and permissions are checked at execution.',
          })
        }
        const grouped = all.filter(tool => operationCategory(tool.name) === category)
        if (grouped.length === 0) throw new Error(`Unknown knowledge category: ${category}; use the names from action=list`)
        return JSON.stringify({ category, operations: summary(grouped), next: 'describe one operation, then call it. Availability is not authorization; scope and permissions are checked at execution.' })
      }
      const resolved = resolveOperation(operations, args.tool)
      if (!resolved) throw new Error('Unknown knowledge operation; use action=list first')
      const { operation, patch } = resolved
      if (args.action === 'describe') return JSON.stringify({ name: operation.name, description: operation.description, parameters: operation.parameters })
      const input = patch ? { ...patch, ...(args.arguments ?? {}) } : (args.arguments ?? {})
      const validate = validators.get(operation.name)!
      if (!validate(input)) throw new Error(`${operation.name}: ${validator.errorsText(validate.errors)}`)
      // Same agent, cancellation and original business implementation: mounts,
      // session handles, versions, remote credentials, review and consent remain live.
      return operation.execute(input, exec)
    },
  }
}
