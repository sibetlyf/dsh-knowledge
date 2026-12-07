/**
 * 模型路由与调用参数降级。
 *
 * 设计约束（来自 DSH 真实类型与线上事故）：
 *  · 模型只能来自宿主 `ctx.llm.listProviders()/listModels()`，插件不存 Key、不存 baseUrl；
 *  · `GenerateOptions` 支持 `tools/stop/toolHistory`，但不同 provider 对
 *    `reasoningEffort` / `temperature` / `maxTokens` 的支持不同 —— 传错会整条链路失败；
 *  · 因此每个功能只声明 feature，由本模块解析路由并给出「参数降级尝试序列」。
 *
 * 本文件是纯函数，不碰 IO，便于单测。
 */

export const MODEL_FEATURES = [
  'extract',
  'wiki',
  'skill-propose',
  'skill-judge',
  'embed',
  'rerank',
  'image',
] as const

export type ModelFeature = (typeof MODEL_FEATURES)[number]

export interface ModelRoute {
  provider: string
  model: string
}

export type RouteSource = 'feature' | 'mount' | 'session' | 'fallback' | 'default'

export interface RouteResolution {
  route?: ModelRoute
  source: RouteSource
  /** 给模型管理页直接展示的一句话原因（未配置时尤其重要） */
  reason: string
}

export interface RouteInputs {
  feature: ModelFeature
  /** 全局/知识库级显式分配 */
  featureRoutes?: Partial<Record<ModelFeature, ModelRoute | undefined>>
  /** 挂载级覆盖（mount.base.writeback*） */
  mountRoute?: ModelRoute
  /** 会话当前模型 */
  sessionRoute?: ModelRoute
  /** 兼容旧字段 config.extraction* */
  fallbackRoute?: ModelRoute
  /** 宿主默认（resolveModelInfo 探测结果） */
  defaultRoute?: ModelRoute
}

function usable(route: ModelRoute | undefined): ModelRoute | undefined {
  if (!route) return undefined
  const provider = route.provider.trim()
  const model = route.model.trim()
  return provider && model ? { provider, model } : undefined
}

/**
 * 解析某个功能用哪个模型。
 * 优先级：显式分配 → 挂载 → 会话 → 旧字段 → 宿主默认。
 * `skill-judge` 不允许顺手拿 `extract` 的模型（避免自己判自己），所以它没有 fallback 链。
 */
export function resolveFeatureRoute(input: RouteInputs): RouteResolution {
  const explicit = usable(input.featureRoutes?.[input.feature])
  if (explicit) return { route: explicit, source: 'feature', reason: '按「模型管理」显式指定' }

  if (input.feature === 'skill-judge') {
    const judgeOnly = usable(input.sessionRoute)
    if (judgeOnly) return { route: judgeOnly, source: 'session', reason: '未单独指定评判模型，跟随会话（建议单独指定）' }
    return { source: 'default', reason: '未配置评判模型：自动门控关闭，仅人工审核' }
  }

  const mount = usable(input.mountRoute)
  if (mount) return { route: mount, source: 'mount', reason: '知识库挂载级覆盖' }

  const session = usable(input.sessionRoute)
  if (session) return { route: session, source: 'session', reason: '跟随会话当前模型' }

  const fallback = usable(input.fallbackRoute)
  if (fallback) return { route: fallback, source: 'fallback', reason: '沿用旧配置 extraction*' }

  const dflt = usable(input.defaultRoute)
  if (dflt) return { route: dflt, source: 'default', reason: '宿主默认模型' }

  return { source: 'default', reason: '未配置任何可用模型：该功能关闭' }
}

export const CAPABILITY_FIELDS = ['text', 'image', 'tools', 'reasoning', 'temperature', 'stop'] as const
export type CapabilityField = (typeof CAPABILITY_FIELDS)[number]

/** 一次请求的最小草图表（字段都可省略，避免各调用点各写一份） */
export interface GenerateOptionsDraft {
  provider: string
  model: string
  system?: string
  temperature?: number
  maxTokens?: number
  reasoningEffort?: 'low' | 'medium' | 'high'
  tools?: readonly unknown[]
  stop?: readonly string[]
}

/**
 * 参数降级尝试序列：首个成功即停。
 * 顺序按"被广泛支持的程度"排：reasoning 最挑（先去），temperature 次之，
 * tools 再之，maxTokens 几乎所有 provider 都支持（最后才砍）。
 */
export function parameterRetryPlan(base: GenerateOptionsDraft): GenerateOptionsDraft[] {
  const plan: GenerateOptionsDraft[] = [{ ...base }]

  const noReasoning: GenerateOptionsDraft = { ...base }
  delete noReasoning.reasoningEffort
  plan.push(noReasoning)

  const noTemperature: GenerateOptionsDraft = { ...noReasoning }
  delete noTemperature.temperature
  plan.push(noTemperature)

  const noTools: GenerateOptionsDraft = { ...noTemperature }
  delete noTools.tools
  delete noTools.stop
  plan.push(noTools)

  const noMaxTokens: GenerateOptionsDraft = { ...noTools }
  delete noMaxTokens.maxTokens
  plan.push(noMaxTokens)

  // 去重：字段全等时只保留第一份
  const seen = new Set<string>()
  return plan.filter((draft) => {
    const key = JSON.stringify([draft.reasoningEffort ?? null, draft.temperature ?? null, draft.maxTokens ?? null, draft.tools ? draft.tools.length : null])
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export type LlmErrorClass =
  | 'unsupported_param'
  | 'rate_limit'
  | 'account'
  | 'timeout'
  | 'empty_output'
  | 'json_invalid'
  | 'context_overflow'
  | 'unknown'

/** 把 provider 的错误文本归到可执行的一类（面板按类聚合，欠费/限流一眼可见） */
export function classifyLlmError(error: unknown): LlmErrorClass {
  const text = error instanceof Error ? error.message : String(error ?? '')
  const s = text.toLowerCase()
  if (/unsupported|not support|invalid.*(param|argument|field)|unknown (field|parameter)|reasoning/i.test(text)) return 'unsupported_param'
  if (/429|rate.?limit|too many requests|throttl/i.test(s)) return 'rate_limit'
  if (/402|401|403|overdue|insufficient|balance|quota|unauthor|invalid api key|forbidden/i.test(text)) return 'account'
  if (/timeout|timed out|etimedout|aborted|deadline/i.test(s)) return 'timeout'
  if (/context|too long|maximum.*token|exceed.*window/i.test(s)) return 'context_overflow'
  if (/empty|no content|returned nothing/i.test(s)) return 'empty_output'
  if (/json/i.test(s)) return 'json_invalid'
  return 'unknown'
}

/** 该错误类别是否"重试有意义"（账户/参数问题重试也没用） */
export function isRetryable(errorClass: LlmErrorClass): boolean {
  return errorClass === 'rate_limit' || errorClass === 'timeout'
}

/**
 * token 粗估：中文按 0.6/字，其余按 1/4 字符。
 * 只用于预算与截断，字段名必须带 `_est`，不要当精确值用。
 */
export function estimateTokens(text: string): number {
  const s = String(text ?? '')
  if (!s) return 0
  let cjk = 0
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0
    if (code >= 0x3040 && code <= 0x9fff) cjk += 1
  }
  const rest = s.length - cjk
  return Math.max(1, Math.round(cjk * 0.6 + rest / 4))
}

/** 按 token 预算截断文本（保留头部，尾部标注被截断） */
export function truncateByTokens(text: string, maxTokens: number): { text: string; truncated: boolean } {
  const s = String(text ?? '')
  if (estimateTokens(s) <= maxTokens) return { text: s, truncated: false }
  // 二分找最大可容纳前缀
  let lo = 0
  let hi = s.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (estimateTokens(s.slice(0, mid)) <= maxTokens) lo = mid
    else hi = mid - 1
  }
  return { text: s.slice(0, lo) + '\n…（已按 token 预算截断）', truncated: true }
}
