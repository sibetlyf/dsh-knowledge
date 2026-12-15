/**
 * Wiki / 技能 / 模型能力的统一服务门面。
 *
 * 上层（HTTP API、`knowledge` 工具、控制台页面）只需要认这一个入口，
 * 不必各自去 new 三个 store、各自拼 SQL。这样：
 *   · 模型管理页、Wiki 页签、技能页签读的是同一份数据；
 *   · 之后的 provider 接线点只有这里一处。
 */
import type { DatabaseSync } from 'node:sqlite'
import { CapabilityCache } from '../models/capability.js'
import type { CapabilityField, ModelRoute } from '../models/route.js'
import { MODEL_FEATURES, resolveFeatureRoute, type ModelFeature, type RouteInputs } from '../models/route.js'
import { runSkillEvolution, type EvaluationResult, type SkillEvolutionResult } from '../skills/evolve.js'
import type { WikiPageForSkill } from '../skills/propose.js'
import { SkillStore } from '../skills/store.js'
import { runWikiIngest, type WikiDocSection, type WikiIngestDeps, type WikiIngestResult } from './ingest.js'
import { runTwoStepCotWikiIngest, type CotWikiIngestDeps, type CotWikiIngestInput, type CotWikiIngestResult } from './cot-ingest.js'
import { buildWikiKnowledgeGraph, expandWikiGraphFromSeeds, type ExternalRelationInput, type GraphExpansionHit, type WikiGraphSnapshot } from './graph.js'
import { detectDuplicateWikiPages, planCascadeSourceDelete, type CascadeDeletePlan, type DuplicateWikiCandidate } from './maintenance.js'
import type { WikiPageRecord } from './store.js'
import { WikiStore } from './store.js'

export interface WikiSkillServiceOptions {
  now?: () => Date
  pipelineVersion?: number
  promptHash?: string
}

export class WikiSkillService {
  readonly wiki: WikiStore
  readonly skills: SkillStore
  readonly capabilities: CapabilityCache

  constructor(private readonly db: DatabaseSync, private readonly options: WikiSkillServiceOptions = {}) {
    this.wiki = new WikiStore(db, options.now ?? (() => new Date()))
    this.skills = new SkillStore(db, options.now ?? (() => new Date()))
    this.capabilities = new CapabilityCache(db, options.now ? () => options.now!().getTime() : Date.now)
  }

  // ── Wiki ─────────────────────────────────────────────

  listWikiPages(kbId: string): WikiPageRecord[] {
    return this.wiki.listPages(kbId)
  }

  getWikiPage(slug: string): WikiPageRecord | undefined {
    return this.wiki.getPage(slug)
  }

  rollbackWikiPage(slug: string, version: number): boolean {
    return this.wiki.rollback(slug, version)
  }

  /** 自动抽取关系图、Louvain 社区、惊喜连接与知识缺口。 */
  buildKnowledgeGraph(kbId?: string, externalRelations?: readonly ExternalRelationInput[]): WikiGraphSnapshot {
    const pages = kbId ? this.wiki.listPages(kbId, 1000) : this.wiki.listAllPages(2000)
    return buildWikiKnowledgeGraph(pages, {
      ...(externalRelations ? { externalRelations } : {}),
    })
  }

  /** 查询单个 Wiki 页的 1–2 跳关联邻居（按 4-信号权重排序）。 */
  getGraphNeighbors(slug: string, kbId?: string, limit = 8): {
    node?: WikiGraphSnapshot['nodes'][number]
    neighbors: GraphExpansionHit[]
  } {
    const graph = this.buildKnowledgeGraph(kbId)
    const node = graph.nodes.find((item) => item.slug === slug)
    if (!node) return { neighbors: [] }
    const neighbors = expandWikiGraphFromSeeds(graph, [{ slug, score: 1 }], { limit })
    return { node, neighbors }
  }

  async ingestDocument(input: {
    kbId: string
    documentId: string
    documentHash: string
    documentTitle: string
    sections: WikiDocSection[]
    enabled?: boolean
    budgetTokens?: number
    maxPages?: number
    /** 由 provider 注入：走 models/route 的降级序列调用真实模型 */
    callModel: WikiIngestDeps['callModel']
    signal?: AbortSignal
    runId?: () => string
  }): Promise<WikiIngestResult> {
    const deps: WikiIngestDeps = {
      store: this.wiki,
      callModel: input.callModel,
      ...(this.options.now ? { now: this.options.now } : {}),
      ...(this.options.pipelineVersion === undefined ? {} : { pipelineVersion: this.options.pipelineVersion }),
      ...(this.options.promptHash === undefined ? {} : { promptHash: this.options.promptHash }),
      ...(input.budgetTokens === undefined ? {} : { budgetTokens: input.budgetTokens }),
      ...(input.maxPages === undefined ? {} : { maxPages: input.maxPages }),
      ...(input.runId === undefined ? {} : { runId: input.runId }),
    }
    return runWikiIngest(deps, {
      kbId: input.kbId,
      documentId: input.documentId,
      documentHash: input.documentHash,
      documentTitle: input.documentTitle,
      sections: input.sections,
      ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
    })
  }

  /** 两阶段 CoT 跨页 Wiki 抽取与生成（长文档断点续传 + 三层防线合并 + 无损双链 + 五道质量门）。 */
  async ingestDocumentCot(
    input: CotWikiIngestInput,
    deps: Omit<CotWikiIngestDeps, 'store'>,
  ): Promise<CotWikiIngestResult> {
    return runTwoStepCotWikiIngest({ ...deps, store: this.wiki }, input)
  }

  /** 3 重匹配级联删除规划（保护多源共享实体页）。 */
  planCascadeDelete(
    target: { kbId?: string; sourceFileName?: string; documentId?: string; sourceSummarySlug?: string },
  ): CascadeDeletePlan {
    const pages = target.kbId ? this.wiki.listPages(target.kbId, 1000) : this.wiki.listAllPages(2000)
    return planCascadeSourceDelete(pages, target)
  }

  /** 检测跨页重复实体/概念。 */
  detectDuplicates(kbId?: string, threshold = 0.65): DuplicateWikiCandidate[] {
    const pages = kbId ? this.wiki.listPages(kbId, 1000) : this.wiki.listAllPages(2000)
    return detectDuplicateWikiPages(pages, threshold)
  }

  // ── 技能 ─────────────────────────────────────────────

  listSkills(status?: 'candidate' | 'active' | 'rejected' | 'deprecated') {
    return status ? this.skills.list(status) : this.skills.list()
  }

  listSkillsForModel(route: ModelRoute) {
    return this.skills.listForModel(route)
  }

  rollbackSkill(name: string, version: number): boolean {
    return this.skills.rollback(name, version)
  }

  async evolveSkill(input: {
    wikiPages: readonly WikiPageForSkill[]
    targetSkill?: { name: string; contentMd: string }
    callModel: Parameters<typeof runSkillEvolution>[0]['callModel']
    evaluate: (input: { skillName: string; contentMd: string }) => Promise<EvaluationResult>
    rejectedSummary?: readonly string[]
    signal?: AbortSignal
  }): Promise<SkillEvolutionResult> {
    return runSkillEvolution(
      {
        skills: this.skills,
        callModel: input.callModel,
        evaluate: input.evaluate,
        ...(input.rejectedSummary ? { rejectedSummary: input.rejectedSummary } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      },
      {
        wikiPages: input.wikiPages,
        ...(input.targetSkill ? { targetSkill: input.targetSkill } : {}),
      },
    )
  }

  skillProposals(name?: string, limit?: number) {
    return this.skills.proposals(name, limit)
  }

  // ── 模型管理（二级页的数据来源）─────────────────────────

  /**
   * 模型管理页需要的所有数据，一次返回：
   *   · assignments：每个功能当前解析到哪个路由、来源与原因（未配置时给出"为什么关闭"）
   *   · capabilities：已知的能力位图
   */
  modelOverview(input: Omit<RouteInputs, 'feature'>): {
    features: { feature: ModelFeature; provider?: string; model?: string; source: string; reason: string }[]
    capabilities: ReturnType<CapabilityCache['list']>
  } {
    const features = MODEL_FEATURES.map((feature) => {
      const resolved = resolveFeatureRoute({ ...input, feature })
      return {
        feature,
        ...(resolved.route ? { provider: resolved.route.provider, model: resolved.route.model } : {}),
        source: resolved.source,
        reason: resolved.reason,
      }
    })
    return { features, capabilities: this.capabilities.list() }
  }

  recordCapability(route: ModelRoute, field: CapabilityField, state: 'supported' | 'unsupported' | 'unknown', evidence?: string): void {
    this.capabilities.set(route, field, state, evidence ?? '')
  }
}
