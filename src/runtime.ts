import { randomUUID } from 'node:crypto'

export interface TextBlockLike { type: string; text?: string; attachment?: unknown }
export type ContentBlockLike = TextBlockLike

export interface MessageLike {
  id: string
  role: string
  content: TextBlockLike[]
  source: { kind: string; provider?: string; model?: string; plugin?: string; form?: string; summary?: string }
}

export interface SessionEventLike {
  type: string
  seq: number
  data: Record<string, unknown>
}

export interface SessionLike {
  id: string
  header: { cwd?: string; agentPreset?: string }
  snapshotEvents(): readonly SessionEventLike[]
}

export interface AgentLike {
  session: SessionLike
}

export interface ToolRunContextLike {
  agent?: AgentLike
  callId?: string
  signal: AbortSignal
}

export interface ToolDefinitionLike {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render(args: unknown, value: unknown): TextBlockLike[]
  }
  execute(args: unknown, exec: ToolRunContextLike): Promise<unknown>
  isConcurrencySafe?(args: unknown): boolean
}

export interface ToolRuntimeLike {
  register(definition: ToolDefinitionLike): () => void
}

export interface PromptAssemblyLike {
  sections: Array<{ name: string; order?: number; text: string; interpolate?: boolean }>
  contexts: Array<{ name: string; order?: number; text: string; interpolate?: boolean }>
  tools: unknown[]
  variables: Record<string, string | undefined>
}

export interface AssembleContextLike {
  agent?: AgentLike
  signal?: AbortSignal
}

export type PreStepDecision =
  | { kind: 'reject' }
  | { kind: 'enter'; messages: MessageLike[] }

export interface PreStepPayload {
  agent: AgentLike
  messages: MessageLike[]
  turn: number
  step: number
  signal: AbortSignal
}

export type StreamChunkLike =
  | { type: 'text-delta'; text: string }
  | { type: 'block-end'; block: TextBlockLike }
  | { type: 'finish'; reason: { kind: string; failure?: { message?: string; code?: string } } }
  | { type: string }

/** 工具声明（与 DSH `GenerateOptions.tools` 对齐，供技能提案等可调用工具的链路使用） */
export interface ToolSchemaLike {
  name: string
  description: string
  parameters: Record<string, unknown>
}

/** 保留了发生过的工具声明历史（DSH 的 toolHistory 语义，插件侧只透传） */
export interface ToolHistoryLike {
  readonly tools: readonly ToolSchemaLike[]
  readonly updates: readonly unknown[]
}

/**
 * 与 DSH `@deepseek-ai/dsh-llm` 的 `GenerateOptions` 对齐的最小垫片。
 *
 * 注意：字段缺失会让新能力（tools / stop / 图片附件）无法透传，
 * `test/model-boundary.test.mjs` 会断言这里覆盖了 DSH 的关键字段，防止再次落后。
 */
export interface GenerateOptionsLike {
  provider: string
  model: string
  messages: MessageLike[]
  system?: string
  maxTokens?: number
  temperature?: number
  reasoningEffort?: 'low' | 'medium' | 'high'
  /** 工具声明：适配器映射到 provider 的 tools 字段 */
  tools?: readonly ToolSchemaLike[]
  /** 已发生的工具声明历史（仅透传，插件不解释） */
  toolHistory?: ToolHistoryLike
  /** 停止序列 */
  stop?: readonly string[]
  signal?: AbortSignal
  sessionId?: string
}

export interface LlmLike {
  stream(options: GenerateOptionsLike): AsyncIterable<StreamChunkLike>
  listProviders(): Array<{ id: string; name: string }>
  listModels(provider: string): Promise<Array<{ provider: string; id: string; name: string; description?: string; inputModalities?: readonly string[]; contextWindow?: number; maxTokens?: number }>>
  resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<{ provider: string; id: string; name: string; inputModalities?: readonly string[] }>
}

export interface WebServerLike {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): void | Promise<void>
  }): () => void
}

export interface RuntimeContextLike {
  llm: LlmLike
  tools: ToolRuntimeLike
  provide?(name: string, value: unknown): () => void
  webServer?: WebServerLike
  settings?: {
    configure(options: { auto: boolean }, owner?: unknown): () => void
  }
  logger: {
    debug(message: unknown): void
    info(message: unknown): void
    warn(message: unknown): void
    error(message: unknown): void
  }
  on(name: 'session/event', listener: (session: SessionLike, event: SessionEventLike) => void): () => void
  on(name: 'agent/pre-step', listener: (
    payload: PreStepPayload,
    next: () => Promise<PreStepDecision>,
  ) => Promise<PreStepDecision>): () => void
  on(name: 'agent/turn-stopping', listener: (payload: {
    agent: AgentLike
    turn: number
    signal: AbortSignal
  }) => void | Promise<void>): () => void
  on(name: 'system-prompt/assemble', listener: (
    assembly: PromptAssemblyLike,
    context: AssembleContextLike,
    next: () => Promise<PromptAssemblyLike>,
  ) => Promise<PromptAssemblyLike>): () => void
  effect(factory: () => (() => void | Promise<void>), label?: string): void
  inject?(services: string[], callback: (ctx: RuntimeContextLike) => void): unknown
  get(name: string): unknown
}

export function messageText(message: MessageLike): string {
  return message.content
    .filter(block => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text ?? '')
    .join('\n')
    .trim()
}

export function createRecallMessage(text: string): MessageLike {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    // DSH 0.1.7 retired the { kind: 'plugin', plugin } wrapper on durable
    // messages ("format v4 message requires a producer-owned source kind");
    // producers carry their own kind and keep non-identity metadata.
    source: { kind: 'plugin:dsh-knowledge', form: 'recall' },
  }
}
