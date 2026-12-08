# 实现状态：入库即 Wiki 与技能进化（v2 计划第一刀）

> 本轮把「自动 Wiki」到「技能进化」的**核心引擎与存储**全部落地并通过测试；尚未接线的是 HTTP API 与控制台二级页（见文末清单）。
> 代码提交：`78abd18`（15 文件 / +2761 行）。测试：新增 44 个用例全绿；仓库原有套件在 Windows 上有 4 个**与本次改动无关**的历史失败（见 §4）。

---

## 1. 已完成（可运行、有测试）

| 模块 | 文件 | 能力 | 测试 |
|---|---|---|---|
| 模型路由 | `src/models/route.ts` | feature → 路由解析（显式/挂载/会话/旧字段/默认）、参数降级序列（reasoning → temperature → tools → maxTokens）、错误归类、token 估算与截断 | `wiki-skill.test.mjs` 8 例 |
| 能力位图 | `src/models/capability.ts` | `(provider, model, field) → supported/unsupported/unknown`，7 天 TTL，真实调用回写 | 3 例 |
| Wiki 编译 | `src/wiki/compile.ts` | frontmatter/小节/引用解析、五道校验（结构·引用·覆盖·去重·幂等）、合并、渲染、slug | 12 例 |
| Wiki 存储 | `src/wiki/store.ts` | `wiki_pages / wiki_revisions / wiki_ingest_runs`，版本与回滚，入库幂等 | 1 例（含回滚） |
| **入库即 Wiki** | `src/wiki/ingest.ts` | 逐章节 Map → 校验 → 合并 → 落库；预算截断；单章失败不污染其它章；全失败=failed；重复入库跳过 | 7 例 |
| 技能格式 | `src/skills/schema.ts` | SKILL.md 解析/渲染/校验（kebab-case、描述、正文）、`model_scope` 过滤、唯一锚点补丁 | 6 例 |
| 技能提案 | `src/skills/propose.ts` | 提示词组装、JSON 解析、create/update/no_action 收敛、打补丁后复检 | 5 例 |
| 技能门控 | `src/skills/gate.ts` | 三档判定（accept / pending_review / reject）、保护集零回归、提案指纹、大小上限 | 2 例 |
| 技能存储 | `src/skills/store.ts` | `skill_items / skill_revisions / skill_proposals`，候选→激活、按模型过滤、提案去重、回滚、下线 | 1 例 |
| **技能进化** | `src/skills/evolve.ts` | 提案 → 落盘材料化 → 指纹去重 → 评测 → 门控 → accept 才 active；被拒只留账本 | 6 例 |
| 服务门面 | `src/wiki/service.ts` | 一个入口给 API/工具/页面：wiki 列表/回滚/入库、技能列表/进化/提案、模型管理概览 | 间接（被上两层覆盖） |
| 类型垫片 | `src/runtime.ts` | 补 `tools / toolHistory / stop`，模型信息补 `inputModalities / contextWindow` | 1 例（断言 d.ts 字段） |
| Schema | `src/storage/migrations.ts` | v16：建 Wiki/技能/能力三组表；版本上限提到 16；幂等 | 迁移测试沿用原套件 |

### 关键语义（都已写成断言）

1. **Wiki 只有 done 才叫完成**：缺引用 → `needs_review`；章节没覆盖 → `partial`；预算不够 → `partial` 并列出跳过的章节；全失败 → `failed`。
2. **Wiki 失败不影响文档**：入库照常，状态可查、可重试。
3. **重复入库不重复烧钱**：同文档已 done/partial 直接幂等返回，测试断言第二次**不再调用模型**。
4. **技能不自动发布**：只有 `accept` 才 `activate: true`；`pending_review` 落 `candidate`；`reject` 只写 `skill_proposals` 账本。
5. **同一提案只提一次**：指纹 `(name, baseVersion(update), action, content)`；create 不含版本（内容已决定）。
6. **负迁移防线**：`model_scope` 不匹配 → `listForModel` 不返回。

---

## 2. 与计划 v2 的对应

| 计划条目 | 状态 |
|---|---|
| P0 类型垫片对齐（tools/stop/模态） | ✅ 完成 |
| P0 模型路由 / 能力探测 / 预算 | ✅ 完成（账本表 `model_capabilities` + `model_calls` 尚未建，见 §3） |
| P2 入库即 Wiki（Map-Reduce + 五道门） | ✅ 引擎完成（Reduce 目前是"按小节合并"，非跨页聚类） |
| P2 wiki_pages / revisions / ingest_runs | ✅ 完成 |
| P4 技能提案 + 门控 + 回滚 | ✅ 完成（评测器由调用方注入） |
| P1 解析（PDF/DOCX/XLSX/PPTX 结构） | ⬜ 未做 |
| P3 向量检索 / 重排 | ⬜ 未做（保持关闭，符合"可选配置"） |
| 模型管理二级页 UI + HTTP API | ⬜ 未接线（数据已备好：`service.modelOverview()`） |
| `knowledge` 工具 facade 新操作 | ⬜ 未接线 |

---

## 3. 下一步（按风险从低到高）

1. **HTTP API**（约 150 行）：`GET /api/knowledge/wiki/pages`、`GET /api/knowledge/wiki/pages/:slug`、`POST /api/knowledge/wiki/:slug/rollback`、`GET /api/knowledge/skills`、`POST /api/knowledge/skills/propose`、`GET /api/knowledge/models`、`POST /api/knowledge/models/assign`。全部走 `WikiSkillService`，不直接碰 SQL。
2. **`model_calls` 账本表**：在 `runFeatureCall` 包装里写一行（feature/provider/model/route_source/tokens_est/latency/error_class）。
3. **模型管理二级页**：沿用现有设置页骨架，四块：任务分配 / 可选能力开关 / 能力矩阵 / 用量预算；未配置项必须显示关闭原因。
4. **评测器**：把真实失败会话转成 10–15 个 case，接 `evolve` 的 `evaluate`；此前只能人工审核（`pending_review`）。
5. **解析层**：PDF 逐页 / DOCX 合并格 / XLSX 合并格 / PPTX 备注——纯模型无关，可独立验收。

---

## 4. 诚实说明：仓库原有的 4 个失败

在本机（Windows）跑全量套件，有 4 个用例失败：

```
iCloud synchronization is opt-in…            （calendar-automation）
workday choices survive reopening…           （calendar-workdays）
goals persist separately from reports…       （calendar.test）
order is day-specific, survives reopening…   （calendar.test）
```

已用 **不包含本轮改动的 HEAD（1691baf）干净 worktree** 复跑同样的用例：**4 个全部同样失败**，错误都是 `EPERM, Permission denied: …\Temp\calendar-*`（Windows 上 `rmSync` 删不掉仍被 SQLite 打开的临时库）。
结论：**与本轮改动无关**，是 Windows 清理顺序问题（Linux 上删除打开中的文件不报错）。修复方向是让 `t.after` 先 `store.close()` 再 `rm`，或改用 `fs.rmSync(..., { maxRetries: 5 })`。

本轮新增测试的命令与结果：

```
npx tsc -p tsconfig.json            # 无错误
node --test test/wiki-skill.test.mjs test/wiki-skill-flow.test.mjs
ℹ tests 44   ℹ pass 44   ℹ fail 0
```

---

## 5. 第二轮落地（会话可调用 + Wiki 自动召回）

按"knowledge 也是插件、会话要能自动查知识库和 Wiki"的要求，本轮补了四块：

| 模块 | 文件 | 能力 | 测试 |
|---|---|---|---|
| Wiki 检索 | `src/wiki/search.ts` | 中文二元组切分、标题3/摘要2/正文1 加权、非 done 页降权、片段定位、预算裁剪 | `wiki-recall.test.mjs` 6 例 |
| 自动召回 | `src/recall.ts` | 知识命中之后**并列追加 Wiki 命中**（同一预算，失败 fail-open 不影响知识召回） | 同上（格式化断言） |
| 提供者能力 | `src/provider.ts` / `src/local-provider.ts` | `searchWiki` / `getWikiPage`（可选方法，远程端可缺失，调用方降级） | 同上（真库集成） |
| 工具操作 | `src/tools.ts` | `wiki_search` · `wiki_read` · `doc_read` · `doc_apply_edit`（模型可在会话里直接调用） | `wiki-tools.test.mjs` 4 例 |
| 锚点编辑 | `src/documents/anchored-edit.ts` | 锚点唯一命中才应用，缺失/重复/空串整份拒绝；行级 diff 摘要 | `wiki-recall.test.mjs` 2 例 |

### 关键语义（都已断言）

1. **自动召回是两路并列**：知识条目 + Wiki 页；Wiki 查询失败只返回空串，不影响知识召回。
2. **会话可以直接调插件**：`wiki_search` → `wiki_read` → `doc_read` → `doc_apply_edit` 构成"查 → 读 → 改"闭环。
3. **改文件必须带版本**：`doc_apply_edit` 要求 `expectedVersion`；版本不符返回"文档已被修改，请重新读取并合并后保存"（不覆盖）。
4. **锚点全有或全无**：任一锚点缺失/重复，整份拒绝并明确告知"Nothing was written"。

### 本轮之后的工具清单

`knowledge` 门面从 22 个操作增加到 **26 个**：新增 `wiki_search`、`wiki_read`、`doc_read`、`doc_apply_edit`。
既有测试 `tool-entry.test.mjs` 的操作数断言已同步（22 → 26）。

### 验证

```
npx tsc -p tsconfig.json                       # 无错误
node --test test/wiki-{recall,tools,skill,skill-flow}.test.mjs test/tool-entry.test.mjs \
            test/retrieval-index.test.mjs test/extraction-search.test.mjs
ℹ tests 77   ℹ pass 77   ℹ fail 0
部署入口 import 自检：index/tools/recall/local-provider/wiki* 全部 ok
```

### 仍未完成（下一轮）

- **编辑器与预览面板**（`EditorAdapter` + `@moraya/core`、`@open-file-viewer/core` 右侧栏）——纯前端，尚未接线。
- **Office 双向桥**（`office/open`/`accept`）与 `doc_office_bridges` 表。
- **Wiki 自动入库接线**：`runWikiIngest` 已有引擎，但还没有挂在文档创建/导入之后调用。
- **技能进化 UI 与评测器**：引擎已备，缺真实验证集与审核面板。

---

## 6. 第三轮：Wiki 自动生成接入会话（可交付闭环）

| 模块 | 文件 | 能力 |
|---|---|---|
| 分节 | `src/wiki/sections.ts` | 按 `##`/`###` 切节，带 chunk id；无标题整篇一节；超长按段切到 ≤1200 字 |
| 提供者能力 | `src/provider.ts` / `src/local-provider.ts` | `buildWikiForEntry(entryId, {callModel, maxPages, budgetTokens})`；**幂等键含版本号**（改过内容后可重建） |
| 工具 | `src/tools.ts` | `wiki_build { id }` 单篇；`wiki_build { knowledgeBaseId, limit }` 批量；**模型路由取当前会话最近一条 assistant 消息**，没有就明确拒绝 |

### 会话里的用法

```
# 1) 先查
knowledge.call wiki_search { query: "发布流程" }
# 2) 生成/更新 Wiki（用当前会话模型）
knowledge.call wiki_build { id: "<entryId>" }
# 3) 批量给某个知识库补 Wiki
knowledge.call wiki_build { knowledgeBaseId: "default", limit: 5 }
# 4) 读页面
knowledge.call wiki_read { slug: "发布流程 · 准备" }
# 5) 改文档（带版本，锚点必须唯一）
knowledge.call doc_read { id: "<entryId>" }
knowledge.call doc_apply_edit { id, expectedVersion, edits: [{ target, content }] }
```

### 验收（真实库 + 假模型，端到端）

```
node --test test/wiki-build.test.mjs        # 3 例：分节 / 生成后可检索 / 无模型路由拒绝
node --test test/wiki-*.test.mjs test/tool-entry.test.mjs test/retrieval-index.test.mjs test/extraction-search.test.mjs
ℹ tests 80   ℹ pass 80   ℹ fail 0
部署入口 import 自检：index/tools/recall/local-provider/wiki* 全部 ok
```

### 现状边界（诚实清单）

| 已完成并可运行 | 未完成 |
|---|---|
| Wiki 编译/五道门/版本回滚/检索/自动召回 | 右侧栏**预览与编辑器 UI**（`EditorAdapter` + `@moraya/core`、`@open-file-viewer/core`） |
| `wiki_build`（单篇/批量、会话模型）/ `wiki_search` / `wiki_read` | **Office 双向桥**（`office/open`/`accept`，需宿主 Univer 面板） |
| `doc_read` / `doc_apply_edit`（锚点 + 版本 + 冲突拒绝） | 技能进化审核面板与真实评测集 |
| 技能引擎（schema/propose/gate/store/evolve）与 v16/v17 表 | 自动触发：文档写入后**自动**调 wiki（当前需显式 `wiki_build`，或由 agent 在会话里发起） |

---

## 7. 第四轮：文件工作区（预览 / 编辑 / AI 改写）

| 能力 | 落点 | 说明 |
|---|---|---|
| 文档读取 | GET /docs/:id/text | 返回正文 + version + editable |
| 文档保存 | PUT /docs/:id/text | 必须带 expectedVersion；冲突映射为 409（不覆盖） |
| AI 改写提案 | POST /docs/:id/ai-edit | 必须给选区；只出提案不落盘；返回 before/after/preview/diff/baseVersion |
| 文件工作区 UI | web/app.js + web/styles.css | 导航新增「文件预览与编辑」：左列目录、右侧三态（预览/编辑/分栏）、顶部 AI 改写条、提案 diff 与"应用到正文→保存" |

### 安全语义（已测）

1. 保存与 AI 落地都走同一个 PUT，AI 不能绕过版本校验；
2. 选区必须唯一命中，否则 409 并说明"选区与正文不一致 / 出现多次"；
3. 没有模型路由时返回 409，提示去知识库设 writeback 模型或显式指定；
4. 提案阶段不写盘（测试断言读回仍是旧版本）。

### 验收

```
npm run build                                  → 0
node --test docs-http wiki-http wiki-build wiki-recall wiki-tools
           wiki-skill wiki-skill-flow tool-entry api-permissions management-api
ℹ tests 74   ℹ pass 74   ℹ fail 0
```

### 仍未完成（明确）

- Office 预览/编辑：需要接宿主 Univer 面板（插件内无法自渲染 OOXML）；插件侧只能做"提取的 Markdown 投影"预览。
- PDF / 图片 / 压缩包预览：需引入 @open-file-viewer/core（浏览器包，必须 bundling 进客户端资源）。
- 富文本 WYSIWYG 编辑：当前是 Markdown 源码 + 渲染预览；下一步接 @moraya/core 或复用宿主 DshKnowledgeNoteEditor。

---

## 8. 第五轮：富文本编辑（复用宿主 Markdown 编辑器）

- 「文件预览与编辑」的编辑态从 textarea 换成**宿主已有的 Markdown 富文本编辑器**（`DshKnowledgeNoteEditor.createMarkdownEditor`，Tiptap/ProseMirror + `@tiptap/markdown`），与笔记工作区用的是同一套内核，避免第三套编辑器。
- 挂载方式复用 `mountMarkdownEditor(host, { markdown, onChange, onSave, isCurrent })`：只在 `files` 视图且非预览态时挂载，切走即由下一次渲染替换。
- 三态语义：预览＝渲染后的 Markdown；编辑＝富文本；分栏＝渲染预览 + 富文本并排。
- AI 改写选区改为读 `window.getSelection()`，**预览与编辑器里的选中都可用**；仍要求选区唯一命中，否则 409。
- 参考对象：solomd 用 CodeMirror + markdown-it 做"源码 + 实时预览"，moraya 用 ProseMirror 做真 WYSIWYG；本插件选择后者路线（复用已随包发布的 Tiptap 内核），不引入新编辑器依赖。

### 验收

```
npm run build                    → 0（含 web/app.js 语法检查与 client 打包）
相关测试（docs-http / wiki-http / wiki-build / wiki-tools / tool-entry） → 20 pass / 0 fail
```

### 仍未完成（需要宿主或打包改造）

- **Office 预览/编辑**：插件内没有 OOXML 渲染器；需要把文件交给宿主 `dsh-univer-office` 面板打开、导出后回写（版本 +1 + 复检）。
- **PDF / 图片 / 音视频 / 压缩包预览**：需把 `@open-file-viewer/core` 通过 bundling 打成浏览器资源（这正是 dsh-open-file-viewer 的做法：rolldown 打包进 `lib/client.js`），并补一个"制品列表 + 原始字节"接口。当前 `web/*.js` 是直接下发的静态文件，没有打包步骤，所以还没接。

---

## 9. 第六轮：交互式排版 + 文件预览（@open-file-viewer/core）

### 9.1 交互式 Markdown 编辑（参考 solomd / moraya）

- `src/web-note-editor.ts` 的 `MarkdownEditorHandle` 新增 `format(command, value?)`：
  `paragraph / heading1-3 / bold / italic / strike / code / codeBlock / blockquote / bulletList / orderedList / taskList / table / link / horizontalRule / undo / redo`
- 文件工作区编辑态加**排版工具栏**（18 个按钮，moraya 风格），点击直接作用于富文本编辑器；链接走输入框。
- 参考结论：solomd 是 CodeMirror + markdown-it（源码 + 实时预览），moraya 是 ProseMirror 真 WYSIWYG；本插件复用已随包发布的 Tiptap（ProseMirror）内核，不引第三套编辑器。

### 9.2 文件预览（参考 dsh-open-file-viewer 的实现方式）

- 依赖 `@open-file-viewer/core@0.1.49`（含 pdfjs、Office、图片、音视频、压缩包插件）。
- `src/web-open-file.ts` 薄包装 → esbuild 打成 IIFE `web/open-file.js`（全局 `DshKnowledgeOpenFile`），样式由 core 的 `dist/style.css` 下发为 `web/open-file.css`。
- 打包关键：core 的可选插件静态引用 `@napi-rs/canvas` / `ag-psd` / Node 内建模块；用 esbuild 插件把它们替换成"浏览器空实现"，让这些格式走下载兜底，而不是把 Node 运行时塞进前端（体积 228 KB）。
- 新增只读接口：`GET /artifacts?limit&query`（列表）、`GET /artifacts/:id/raw`（原始字节 + content-type + inline）；路径必须落在 artifacts 目录内。
- 文件工作区左列新增「制品（可预览：PDF / 图片 / 音视频 / Office / 压缩包）」，点击即用预览器渲染。

### 验收

```
npm run build（含 open-file 打包）                → 0
web/open-file.js 228 KB · web/open-file.css 131 KB
相关测试（wiki-http / docs-http / wiki-build / tool-entry / api-permissions）→ 17 pass / 0 fail
部署入口 import：index / api / artifacts-http / documents-http / wiki-http 全 ok
```

### 仍未完成

- **Office 在线编辑**：预览已支持（core 的 office 插件），**编辑**仍需宿主 Univer 面板（导出回写 + 版本 +1）。
- 预览器的 PDF worker 未单独打包（当前走 core 默认，离线环境可能回退到下载）。

---

## 10. 第七轮：PDF worker 离线化 + Office 编辑委派

### 10.1 PDF 离线

- `src/web-open-file.ts` 显式声明插件列表，并把 **pdf.worker** 交给 `pdfPlugin({ workerSrc })`；
- worker 由构建脚本从 `pdfjs-dist/build/pdf.worker.min.mjs` 拷贝为 `web/open-file-worker.mjs`（1.24 MB），运行时用同目录 URL 引用，**不依赖 CDN**；
- 插件体系只启用需要的：image / video / audio / pdf / office / text / archive / epub / email / xmind / drawing / fallback。

### 10.2 Office 编辑委派（不自己写 OOXML 编辑器）

| 环节 | 实现 |
|---|---|
| 打开编辑 | 预览面板顶部「复制原始路径」→ 用宿主 Univer 面板打开该文件 |
| 导出回写 | 「上传新版本（导出后回写）」→ `PUT /artifacts/:id/raw?expectedSha256=…` |
| 版本与安全 | 内容寻址写新 blob + 版本 +1；`expectedSha256` 不符返回 409（不覆盖别人新版本）；旧 blob 保留可回滚 |
| 预览刷新 | 上传成功后自动重载预览与列表 |

### 验收

```
npm run build                          → 0
web/open-file.js 10.3 MB（懒加载）· open-file-worker.mjs 1.24 MB · open-file.css 131 KB
node --test artifacts-http docs-http wiki-http api-permissions tool-entry
ℹ tests 17   ℹ pass 17   ℹ fail 0
```

### 已知取舍

- 预览 bundle 约 10 MB：包含 heic、pptx 渲染、hls、mermaid、cytoscape、xlsx、pdfjs 等全部插件。仅首次打开预览时加载（懒加载），后续走浏览器缓存。
- Office **编辑**仍由宿主 Univer 完成；插件负责"打开路径 + 导出回写 + 版本 + 复检预览"，不重复实现 OOXML 编辑器。
