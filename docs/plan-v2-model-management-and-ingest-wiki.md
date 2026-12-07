# dsh-knowledge 计划 v2：DSH 原生模型管理 + 入库即 Wiki

> 本版按你三条要求重写：
> ① **embedding / OCR 等一律"可选配置"**，且**多模态能力完全跟随 DSH 的模型管理方式**（不自己填 baseUrl/key，不自己发明能力清单）；
> ② **每次入库都确保生成正确的 Wiki**（正确性优先于覆盖率，宁可标 `partial` 也不写半成品）；
> ③ **为模型管理单独做一个二级页面**。
>
> 上一版（`optimization-plan-model-aware.md`）里"DSH 没有 tools / 没有 image"的判断**已被源码推翻**，本版更正。

---

## 0. 先纠正三个事实（这决定计划怎么写）

| 上一版说法 | 实际（dsh 包源码） | 影响 |
|---|---|---|
| "`ctx.llm.stream` 没有 tools 参数" | ❌ 错。`GenerateOptions` 有 `tools?: ToolSchema[]`、`toolHistory?`、`stop?` | ReAct/工具调用可以走原生 tools，不必全靠 JSON 协议 |
| "不能喂图，OCR 只能本地做" | ❌ 不准确。`ModelModalityMap` 含 `text \| image`，`inputModalities` 是模型级声明，消息里可带图片附件引用 | 视觉能力可以作为"可选能力"跟随 DSH 模型目录 |
| "插件已经支持" | ⚠️ 部分。`dsh-knowledge/src/runtime.ts:81-91` 的 `GenerateOptionsLike` 是**旧垫片**：缺 `tools`/`stop`/`toolHistory`，`TextBlockLike.attachment` 是 `unknown` | 第一步不是写功能，而是**把垫片对齐 DSH 类型**，否则后面每个能力都要 hack |

因此计划顺序变了：**先对齐类型垫片与能力层 → 再谈 embedding/OCR/Wiki**。

---

## 1. 模型管理：单独的二级页面（新增）

位置：`/knowledge` 控制台 → 设置 → **模型管理**（二级页，路由 `/knowledge/settings/models`）。

### 1.1 页面结构（四块）

```
┌ 模型管理 ────────────────────────────────────────────────┐
│ ① 任务分配（feature → 模型）                              │
│  知识抽取   [跟随会话 ▾]  provider/model  [能力: 文本]     │
│  Wiki 编译  [跟随会话 ▾]                                 │
│  技能提案   [未配置]      → 关闭（不影响检索与入库）        │
│  技能评判   [未配置]      → 自动门控关闭，只做人工审核      │
│  向量化     [未配置]      → 语义检索关闭（只用关键词）       │
│  重排       [未配置]      → 不做 rerank（结果标注未重排）    │
│  图像识别   [未配置]      → 扫描件只存图，标注 OCR 未启用    │
│                                                           │
│ ② 可选能力开关（默认全关，除 Wiki）                        │
│  ☑ 入库生成 Wiki   ☐ 向量检索   ☐ 重排                    │
│  ☐ 图像 OCR        ☐ 自动技能提案   ☐ 自动技能门控          │
│                                                           │
│ ③ 能力矩阵（只读，来自真实探测）                           │
│  provider/model | 模态 | 上下文 | 参数位图 | 最近结果       │
│  deepseek/xxx   | 文本 | 128k  | reasoning✓ temp✓ | ok   │
│  xxx/yyy        | 文本+图像 | 64k | reasoning✗ | 403 欠费  │
│                                                           │
│ ④ 用量与预算                                              │
│  今日：抽取 12 次 / 8.4k tok；Wiki 6 次 / 21k tok          │
│  上限：每 KB 300k tok/日 [可改]   超限策略：仅保留抽取      │
└──────────────────────────────────────────────────────────┘
```

### 1.2 规则（"跟随 DSH"的具体含义）

1. **模型只能从 `ctx.llm.listProviders()` / `listModels(provider)` 里选**，不提供手填 baseUrl / apiKey 的入口；密钥、代理、路由全部沿用 DSH 的「设置 → 模型」。
2. **能力来自模型声明**：`inputModalities` 含 `image` 才允许把该模型选为"图像识别"；`contextWindow`/`maxTokens` 直接展示，用于预算计算；未声明的字段显示"未知"，不猜。
3. **默认值 = 跟随会话**：除 Wiki 外，其余 feature 默认"未配置=关闭"。Wiki 默认"跟随会话模型"，因为它是你要求的核心能力。
4. **未配置即降级且可见**：向量→只用关键词；重排→标注未重排；OCR→图片只存不识别；技能提案/门控→关闭。UI 上必须是**可解释的关闭态**，不是静默失败。
5. **能力位图是探测结果**：`supported / unsupported / unknown` 三态，由真实调用写回（缓存 7 天），页面可"重探一次"。
6. **每个 KB 可覆盖**：挂载级（`mount.base`）优先于全局设置——同一个人的不同项目可以用不同模型。

---

## 2. 入库即 Wiki：正确性是一等公民

### 2.1 触发与流水线

```
文档入库（拖拽/监听目录/会话附件/同步连接器）
  → 解析（纯模型无关）
  → 分块 + source_locators（页/段/表格行）
  → 【Wiki 任务入队，同一文档串行】
      Map：按章节生成 wiki 页草稿（每页 ≤30 行，带 citations）
      Reduce：跨页去重 / 合并 / 建立双链
      Gate：五道校验（见 2.2）
      写入：wiki_pages + 反向链接 + 索引 + 版本快照
  → 状态落库：wiki=done | partial | failed(reason) | skipped(未启用)
```

**关键语义**：Wiki 失败**不回滚文档入库**。文档照常可检索，只是页面显示"Wiki 未生成/未完整，可重试"。绝不写半成品页冒充完成。

### 2.2 五道校验门（"确保正确"的实现）

| # | 校验 | 不通过时 |
|---|---|---|
| 1 | **结构**：frontmatter 合法、标题层级连续、slug 唯一、双链语法正确 | 修正或拒绝该页，记 `structure_invalid` |
| 2 | **引用**：每个内容段落至少 1 个 `citation(chunk_id)`，且 chunk_id 存在 | 段落降级为 `needs_review`，不写入正式页 |
| 3 | **覆盖**：本文档每个一级章节至少被一个 wiki 页覆盖；未覆盖的章节生成"待补充"占位 | 整体标 `partial`，列出未覆盖章节 |
| 4 | **去重**：与已有页相似度 >0.9 → 合并（记录合并来源 document_id），不新建 | 合并或标 `duplicate` |
| 5 | **幂等**：`document_hash + pipeline_version + prompt_hash` 相同 → 跳过 | 直接返回上次结果 |

> 只有 1–4 全过才标 `done`。任何一项不过 → `partial` 或 `needs_review`，并在 Wiki 页顶部显示原因。
> 这条比"生成更多页"重要：**错的 Wiki 比没有 Wiki 更糟**（它会污染后续检索与技能）。

### 2.3 成本上限（默认值）

- 单文档：Map ≤2 次调用、Reduce ≤1 次、Gate 用规则（不耗模型）。
- 单次调用 token 上限 2400；单文档总预算 8k token，超限 → 只生成"目录页 + 章节摘要"，标 `partial: budget`。
- 每天每 KB 预算 300k token（模型管理页可改）；超限排队到次日，不静默失败。

### 2.4 数据落库（schema v16）

```sql
-- Wiki 页 + 版本 + 引用
CREATE TABLE IF NOT EXISTS wiki_pages (
  slug TEXT PRIMARY KEY,
  kb_id TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  content_md TEXT NOT NULL,
  citations_json TEXT NOT NULL DEFAULT '[]',   -- [{chunk_id, doc_id, locator}]
  status TEXT NOT NULL,                        -- 'done' | 'partial' | 'needs_review'
  reason TEXT NOT NULL DEFAULT '',
  pipeline_version INTEGER NOT NULL,
  prompt_hash TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS wiki_revisions (
  slug TEXT NOT NULL, version INTEGER NOT NULL,
  content_md TEXT NOT NULL, change_kind TEXT NOT NULL,  -- 'ingest' | 'merge' | 'rollback' | 'manual'
  created_at TEXT NOT NULL, PRIMARY KEY (slug, version)
);
CREATE TABLE IF NOT EXISTS wiki_ingest_runs (
  id TEXT PRIMARY KEY, kb_id TEXT NOT NULL, document_id TEXT NOT NULL,
  status TEXT NOT NULL,                        -- 'queued'|'running'|'done'|'partial'|'failed'|'skipped'
  reason TEXT NOT NULL DEFAULT '', pages INTEGER NOT NULL DEFAULT 0,
  tokens_est INTEGER NOT NULL DEFAULT 0, started_at TEXT NOT NULL, finished_at TEXT
);
-- 模型层（二级页的数据来源）
CREATE TABLE IF NOT EXISTS model_calls (
  id TEXT PRIMARY KEY, kb_id TEXT NOT NULL, feature TEXT NOT NULL,
  provider TEXT NOT NULL, model TEXT NOT NULL, route_source TEXT NOT NULL,
  tokens_in_est INTEGER, tokens_out_est INTEGER, latency_ms INTEGER,
  finish_reason TEXT, error_class TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS model_capabilities (
  provider TEXT NOT NULL, model TEXT NOT NULL, field TEXT NOT NULL,
  state TEXT NOT NULL,                         -- 'supported'|'unsupported'|'unknown'
  evidence TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL,
  PRIMARY KEY (provider, model, field)
);
```

向量表**这一版不建**（embedding 可选且默认关），等 P3 再按"世代+维度"建。

---

## 3. 可选项的开关语义（一张表说清）

| 能力 | 默认 | 关掉时用户看到什么 | 打开的前置 |
|---|---|---|---|
| 入库生成 Wiki | **开** | —— | 有可用会话模型（或显式指定） |
| 向量检索 | 关 | 检索结果标"仅关键词" | 选定 embedding 模型且维度已登记 |
| 重排 | 关 | 结果标"未重排" | 选定 rerank 模型 |
| 图像 OCR | 关 | 扫描件入库成功，正文标"未识别（图片）" | 选定 `inputModalities` 含 `image` 的模型 |
| 技能提案 | 关 | 技能页显示"未启用" | Wiki 有 ≥3 条 done 页 |
| 技能自动门控 | 关 | 提案只进人工审核队列 | 配置 judge 模型 + 验证集 ≥10 |

---

## 4. 分阶段计划（重制）

| 阶段 | 交付 | 验收（可测） |
|---|---|---|
| **P0 类型对齐 + 模型管理层** | 扩 `GenerateOptionsLike`（tools/stop/toolHistory/image 附件）；`src/models/{route,capability,ledger}.ts`；`model_calls`/`model_capabilities` 表；**模型管理二级页**（四块 UI） | 页面能列出本机 provider/model 与模态；未配置项显示关闭原因；一次真实调用写回能力位图；extract 在参数不支持时自动降档成功 |
| **P1 解析 + 分块 + 定位** | `src/parsers/`（PDF 逐页、DOCX 合并格、XLSX 合并格/百分比、PPTX 备注与媒体、XMind、HTML）；父子分块 + `source_locators` | 复杂合并格 xlsx、图文 docx、扫描 pdf 解析后结构无损；每块可定位到页/行；无模型也能跑 |
| **P2 入库即 Wiki（正确性）** | Wiki Map-Reduce + 五道校验门 + `wiki_pages/revisions/ingest_runs`；Wiki 页签（目录树 + 正文 + 引用跳原文 + 状态角标） | 10 份真实文档：`done` 页 100% 带 citations；故意喂缺章节文档 → 标 `partial` 且列出缺哪些章；重复入库不产生重复页；失败不影响入库 |
| **P3 可选向量与重排** | embedding 适配（优先走 DSH 已配置 provider 的能力；无则保持关闭）+ 世代化向量表 + 混合检索 + 评测脚本 | 打开后 Recall@5 相对 FTS5 +15pp；关闭后行为与 P2 完全一致；换模型触发新世代而非混用 |
| **P4 技能自进化** | 文档→技能草稿（人审）→ 轨迹捕获 → Proposer → 双轨门控 → 回滚 | 产出 ≥2 个真实技能；被拒提案不重复；回滚后页面状态可解释 |

> 与上一版相比：**把"模型管理页"从 P0 的一部分升级成一等交付**；**把 Wiki 提前到 P2**（因为你要求每次入库就产 Wiki，且它不依赖 embedding）；embedding/rerank 挪到 P3 且默认关闭。

---

## 5. 风险与红线

1. **类型垫片不同步**：`runtime.ts` 的 `GenerateOptionsLike` 若不跟着 DSH 升级，新能力永远透不过去。→ 加一条 CI 检查：`GenerateOptionsLike` 的字段必须覆盖 `@deepseek-ai/dsh-llm` 的 `GenerateOptions` 关键字段。
2. **图片输入未实测**：DSH 类型层有 `image` 模态与附件引用，但 dsh-knowledge 尚未透传。→ P0 用一张真实图片做一次最小验证，成功后才允许"图像 OCR"出现在可选能力里；否则该项保持不可选（显示"待宿主验证"）。
3. **Wiki 质量不可控**：模型会编。→ 五道校验门 + citations 强制 + 覆盖检查；宁可 `partial`。
4. **成本失控**：Wiki 每次入库都跑。→ 单文档预算 + 每日预算 + 幂等跳过；预算超限只降级不失败。
5. **误开关**：向量/OCR 打开但模型不支持。→ 开关置灰并给原因；不允许"打开即报错"。

---

## 6. 与旧方案的关系

- 旧文档 `optimization-plan-model-aware.md` 保留为历史（含被推翻的两条判断），新工作以本文件为准。
- 旧图的"模型层五段"仍然有效（路由/探测/预算/账本/门控），本版把**模型管理页**与**入库即 Wiki**补成了两个可见产品面。
