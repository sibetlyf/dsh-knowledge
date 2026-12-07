# 设计 v2：全格式可编辑 + Markdown 成熟内核 + 会话一致的 AI 协作（知识库工具能力）

> 相比 v1 的三处修正，按你的要求：
> ① **所有文档类文件都可编辑**（不只预览）：Markdown/文本走内置编辑器，Office 走宿主 Univer 双向桥；
> ② **Markdown 采用参考项目的成熟内核**：`@moraya/core@0.19.5`（已发布 npm，ProseMirror schema + markdown-it + prosemirror-markdown + plugins）；
> ③ **协作栏模型与 DSH 配置一致**（镜像当前会话，不新增模型开关），并且**"AI 联合知识库改文件"是 `knowledge` 插件的工具能力**，UI 与工具共用同一套执行/审计。

---

## 1. 一张表说清"哪类文件怎么编辑"

| 类别 | 格式 | 编辑通道 | 写回方式 | 保真度 |
|---|---|---|---|---|
| Markdown / 文本 | md · mdx · txt · json · yaml · toml · csv · 代码 | **内置编辑器**（`@moraya/core` 内核）：可视 / 源码 / 分栏 | `PUT /docs/:id/text` + `If-Match` | 高（round-trip 测试保证） |
| 表格数据 | csv · tsv | 内置 Markdown 表格 / 源码双模 | 同上 | 高 |
| Office 文档 | docx · xlsx · pptx（含 odt/ods/odp 若 Univer 支持） | **宿主 Univer 双向桥**：导入 `.univer` → 编辑 → 导出回原格式 | `doc.accept_office_export` 覆盖原文件 + 版本 | 中高（OOXML 往返可能丢少量样式，导出后**自动复检**） |
| PDF | pdf | 只读预览 + **"转可编辑"**（PDF→docx，由 Univer/转换器） | 转换产物另存为新文档，不覆盖原 PDF | 低（注明"转换可能失真"） |
| 图片 | png/jpg/webp/svg… | 只读 + 外链编辑（宿主或系统应用） | 不覆盖原文件 | — |
| 音视频 / 压缩包 / 3D / CAD / GIS | — | 只读（不是文档，编辑无意义） | — | — |

**边界写在产品里**：只有"文档类"承诺可编辑；PDF 与 Office 的编辑路径不同（前者转换，后者往返），UI 必须标注清楚，不假装同一个编辑器。

---

## 2. Markdown：用 moraya 的成熟内核，而不是自己攒

### 2.1 为什么选 `@moraya/core`

```
@moraya/core@0.19.5  npm 公开包
描述：Shared markdown editor core. ProseMirror schema, markdown-it parser,
      prosemirror-markdown serializer, plugins, editor lifecycle factories.
      Pure ESM, host-agnostic, dependency-injected.
```

它正好是 moraya 的三态编辑与 AI 侧栏背后那层，"host-agnostic + DI"意味着可以嵌进 DSH 的 Web 插件，不需要搬它的 Svelte 壳。

### 2.2 分层：内核 / 视图 / 宿主能力

```
┌ 宿主能力（dsh-knowledge 已有）─────────────────────────────┐
│ 保存（If-Match 版本）· 图片资源 · 主题 token · 查找替换 · 大纲  │
└───────────────▲─────────────────────────────────────────┘
                │ EditorAdapter（我们自己的一层薄适配）
┌───────────────┴─────────────────────────────────────────┐
│ @moraya/core：schema · markdown-it 解析 · prosemirror-markdown 序列化 │
│ 扩展：KaTeX 公式 · mermaid 图 · 代码高亮 · 表格 · 任务列表        │
└─────────────────────────────────────────────────────────┘
```

**关键：`EditorAdapter` 抽象**，让"内核可换"：

```ts
interface EditorAdapter {
  mount(root: HTMLElement, opts: { value: string; mode: 'visual'|'source'|'split' }): void
  getMarkdown(): string
  setMarkdown(md: string): void
  getSelection(): { from: number; to: number; text: string }
  replaceSelection(md: string): void
  insertAtCursor(md: string): void
  append(md: string): void
  onChange(cb: () => void): void
  destroy(): void
}
```

- 默认实现：`MorayaAdapter`（`@moraya/core`）。
- 兜底实现：`TiptapAdapter`（现有 `createMarkdownEditor`，Tiptap 3.32 已在依赖里）。
- 灰度开关 `editorCore: 'moraya' | 'tiptap'`，出问题可一键切回，不用回滚版本。

### 2.3 相比现状要补的（moraya 的能力清单）

| 能力 | 现状 | v2 |
|---|---|---|
| 三态（可视/源码/分栏） | 只有可视 + 搜索 | ✅ 三态切换，滚动同步 |
| 数学公式 | 无 | ✅ KaTeX（行内/块级） |
| 图表 | 无 | ✅ mermaid（9 类） |
| 代码高亮 | 基础 | ✅ shiki 或等价，按语言 |
| 表格编辑 | 有（Tiptap TableKit） | ✅ 增删行列、对齐、表头切换 |
| 任务列表 | 有 | ✅ 保留 |
| 图片粘贴 | 有 | ✅ 粘贴即上传到知识库 assets |
| 大纲 / 查找替换 | 有（`web-note-editor-outline/search`） | ✅ 复用，适配到新视图 |
| 快捷键 | 部分 | ✅ 与 moraya 对齐（⌘B/I/K、⌘S、⌥⌘1..6） |

### 2.4 保真度验收（这是最容易翻车的地方）

- **round-trip 用例集**：frontmatter、GFM 表格、任务列表、代码块（带语言）、行内/块级公式、mermaid、脚注、引用、嵌套列表、中文标点。
- 断言：`md → doc → md` 后**语义等价**（AST 归一化对比），不要求字节相同；frontmatter 必须原样保留。
- 任何一条不通过 → 该文档强制走源码模式（不静默改坏用户文件）。

---

## 3. Office：与宿主 Univer 的双向桥（不自己写 OOXML）

DSH 已装 `dsh-univer-office@0.3.7`（含 client UI 与 univer 工具：`univer_import / univer_edit / univer_export / univer_inspect`）。所以 Office 编辑**委派给宿主**，知识库负责"往返 + 版本 + 审计 + 检索"。

```
知识库文档 xxx.docx
  │ ① doc.open_in_univer
  ▼
工作副本 ~/.dsh/knowledge/office-bridge/<docId>/<version>.univer
  │ ② 用户在宿主 Univer 面板编辑（sheet/doc/slide）并保存
  ▼ ③ univer_export → docx
  │ ④ doc.accept_office_export { docId, exportPath }
  ▼
覆盖原 docx → 版本 +1（change_kind='office'）→ 重新解析建索引 → 审计记录
```

**规则**

| 场景 | 行为 |
|---|---|
| 打开时原文件版本 ≠ 桥接基线 | 拒绝写回，提示"文档已被改过"，要求重新打开 |
| 导出格式与原文不一致 | 允许另存为新文档（不覆盖） |
| 往返后解析失败/结构异常 | 保留原文件，新版本标 `needs_review`，展示差异摘要 |
| 不支持 .odt/.ods/.odp 等 | 提示"另存为 docx/xlsx/pptx 后编辑"（不做静默转换） |
| 用户没有 Univer 插件 | Office 仍可预览；编辑入口隐藏并说明原因（不报错） |

> 这是**第一版**：Office 编辑由"插件 + 宿主 Univer"协作完成。若后续宿主暴露 univer service API，则把 ③④ 换成内嵌，UI 不变。

---

## 4. AI 协作栏：模型与 DSH 一致，且作为 knowledge 插件能力

### 4.1 模型一致性：镜像会话，不新建模型配置

照 `dsh-work-desk` 已验证的做法（`ctx.get('sessions').retain(sessionId)` → 订阅事件 → `session.prompt([...])`）：

- 右侧栏协作面板**不是独立聊天**，而是**当前 DSH 会话的镜像**；
- 发出去的"选区 + 指令"就是一条普通会话消息，模型/密钥/路由全部跟随 DSH「设置 → 模型」；
- 流式返回走会话事件，不经插件自建 HTTP；
- 好处：模型切换、额度、超费提示、上下文缓存全部与用户平时使用**完全一致**，没有第二套配置。

### 4.2 作为 `knowledge` 工具能力（与 UI 共用同一实现）

`knowledge` 工具新增四个操作，模型可直接调用（这就是"AI 联合知识库修改文件"）：

| 操作 | 入参 | 产物 |
|---|---|---|
| `doc_read` | `docId`, 可选 `selector{startLine,endLine}` | 文本 + 版本 + 结构摘要（标题/表格/公式计数） |
| `doc_propose_edit` | `docId`, `instruction`, `baseVersion`, 可选 `selector` | `proposal{hash, edits[], preview, diff, locations}`（**不落盘**） |
| `doc_apply_edit` | `docId`, `hash`, `mode: replace\|insert\|append`, `expectedVersion` | 新版本号 + 审计 id（版本不符 → 409） |
| `doc_versions` | `docId` | 版本列表 / 指定版本内容 / 回滚 |

**落地安全**（与 UI 完全同一条路径）：

1. `planNoteContentUpdate`：锚点在同一快照全部命中才应用（全有或全无）；
2. `expectedVersion === 当前版本` 才写；
3. 写版本快照 + 审计（`actor='ai'`、sessionId、provider/model、promptHash、diffHash）；
4. 回滚与人工编辑共用版本链。

### 4.3 右侧栏交互（三态 + 建议卡片）

```
[预览] [编辑] [协作]
协作：
  ┌ 选区「3. 灰度 5%」12 字  [清除]
  ├ 指令（⌘↩ 发送） 快捷：改写更简洁 / 补边界 / 缩到 200 字 / 改成表格
  ├ 流式输出（可中断；失败显示"模型/额度"具体原因）
  └ 建议卡片：行级 diff（+绿 −红）· [替换选区][插入光标][追加文末][复制][放弃]
     版本：base v7 → 应用后 v8 · 可回滚 · 可"再生一版"
```

**冲突/失败语义**

| 情况 | 行为 |
|---|---|
| 生成期间用户继续编辑 | apply 时 409 → 提示"文档已变，重新生成"，不覆盖 |
| 锚点未命中/不唯一 | 提案标 `stale`，禁止应用，展示 `locations` 帮定位 |
| 选区过大 | 只发送前 8k token，并明示"已截断" |
| 模型不可用/欠费 | 显示具体分类（沿用模型层错误分类），不静默失败 |
| 用户点"放弃" | 提案归档到 `doc_edit_proposals(status='discarded')`，不删（可追溯） |

---

## 5. 协议与存储

### 5.1 API（`/knowledge-api/v1`）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/docs/:id` | 元数据：类型、mime、大小、版本、可编辑性、编辑通道（`builtin`/`office-bridge`/`readonly`） |
| GET | `/docs/:id/raw` | 原始字节（Range） |
| GET | `/docs/:id/text` | 文本 + `version`（仅内置可编辑类型） |
| PUT | `/docs/:id/text` | 保存文本（`If-Match`） |
| GET | `/docs/:id/versions` · POST `/docs/:id/restore` | 版本与回滚 |
| POST | `/docs/:id/office/open` | 生成 Univer 工作副本，返回 `bridgeId` + `.univer` 路径 |
| POST | `/docs/:id/office/accept` | 接收导出文件，覆盖原文档（版本 +1，含复检） |
| POST | `/ai/edits` | 生成建议（SSE），也可由 `knowledge` 工具直接调用同一 service |
| POST | `/ai/edits/:hash/apply` | 落地（`If-Match`） |
| GET | `/ai/edits/:hash` | 续审（刷新后不丢） |

### 5.2 Schema v17

```sql
CREATE TABLE doc_edit_proposals (
  hash TEXT PRIMARY KEY, doc_id TEXT NOT NULL, base_version INTEGER NOT NULL,
  actor TEXT NOT NULL,                      -- 'human' | 'ai'
  provider TEXT, model TEXT, session_id TEXT,
  instruction TEXT NOT NULL, edits_json TEXT NOT NULL,
  diff_hash TEXT NOT NULL, status TEXT NOT NULL,   -- pending/applied/discarded/stale
  created_at TEXT NOT NULL, applied_at TEXT
);
CREATE TABLE doc_edit_audit (
  id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, version INTEGER NOT NULL,
  actor TEXT NOT NULL, provider TEXT, model TEXT, session_id TEXT,
  prompt_hash TEXT, diff_summary TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE doc_office_bridges (
  id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, base_version INTEGER NOT NULL,
  univer_path TEXT NOT NULL, format TEXT NOT NULL,
  status TEXT NOT NULL,                     -- open/accepted/abandoned
  created_at TEXT NOT NULL, accepted_at TEXT
);
```

---

## 6. 分期与验收

| 阶段 | 交付 | 可测验收 |
|---|---|---|
| **P0 可编辑底座** | `EditorAdapter` + `MorayaAdapter`（三态/公式/图/高亮）+ 保存（If-Match）+ 版本/回滚 | 10 个 round-trip 用例全过；并发保存 409；回滚逐字节一致 |
| **P1 预览全集** | `@open-file-viewer/core` 预览 cap：PDF/图片/音视频/压缩包/3D/CAD | 20 种格式不白屏；200MB PDF 不整包进内存 |
| **P2 Office 桥** | `office/open` + `office/accept` + Univer 往返 + 复检 | docx/xlsx/pptx 各 3 份往返后结构无丢失（按 AST 对比）；版本冲突拒绝写回 |
| **P3 AI 协作（会话镜像）** | 协作 tab + SSE + 建议卡片 + diff + apply/undo | 模型与 DSH 设置一致（切模型后立即生效）；apply 后版本+1；刷新可续审 |
| **P4 变成工具能力** | `knowledge` 工具四操作（`doc_read/propose/apply/versions`）+ 审计面板 | 在对话里一句"把第 3 节改成给领导看的版本"能完成：提案→预览→落地→可回滚 |
| **P5 打磨** | 自动保存、大纲、查找替换、暗色主题、快捷键对齐 | 无鼠标完成一次完整编辑；与宿主主题 token 一致 |

---

## 7. 风险与取舍

| 风险 | 应对 |
|---|---|
| `@moraya/core` 0.19.x 接口变动 | 锁版本；只通过 `EditorAdapter` 使用；Tiptap 兜底可切 |
| OOXML 往返失真 | 导出后自动复检（AST/结构计数）；失真标 `needs_review` 并保留原件 |
| Office 编辑依赖宿主 Univer | 未安装时隐藏编辑入口并说明；预览不受影响 |
| 会话镜像与独立面板混淆 | UI 明确显示"跟随当前会话模型"；不做第二套配置 |
| AI 改坏文档 | 锚点全有或全无 + 版本校验 + 审计 + 一键回滚（工具与 UI 同一条路径） |
| 大文件 | 分页读；编辑 >2 MiB 只读并提示；Office 走文件副本而非内存 |

---

## 8. 与 v1 的差异（改了什么）

| 项 | v1 | v2 |
|---|---|---|
| 编辑范围 | 只有文本可编辑 | **文档类全部可编辑**：文本内置、Office 走 Univer 往返 |
| Markdown 内核 | 复用现有 Tiptap 编辑器 | 采用 `@moraya/core` 成熟内核 + `EditorAdapter` 抽象（Tiptap 兜底） |
| 协作栏模型 | 建议新增 `doc-edit` feature 路由 | **镜像当前会话**，与 DSH 模型配置完全一致，不再有第二套 |
| AI 改文件 | 只是 UI 功能 | **`knowledge` 工具操作**（`doc_read/propose_edit/apply_edit/versions`），UI 与工具同实现 |
| PDF | 只读 | 只读 + "转可编辑"（转换产物另存，不覆盖） |
