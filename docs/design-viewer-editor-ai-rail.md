# 设计与方案：知识库文件预览 + Markdown 在线编辑 + 右侧 AI 协作栏

> 三个参考仓库的分工很清晰：**dsh-open-file-viewer 给"能看"**，**moraya 给"怎么写 + AI 怎么插话"**，**solomd 给"agent 怎么直接改文档"**。
> 本方案不重写引擎，而是在 dsh-knowledge 已有的四条线上扩展：文档存储、笔记编辑器、编辑计划（diff）、变更审核面板。

---

## 1. 目标与非目标

| 目标 | 说明 |
|---|---|
| 预览各种文件 | 知识库文档与制品（artifact）都能在右侧栏打开：Markdown、PDF、Word/Excel/PPT、图片、音视频、压缩包、3D/CAD/GIS、邮件、脑图… |
| Markdown 在线编辑 | WYSIWYG + 源码 + 分栏三种模式，保存带版本，冲突可检测 |
| 右侧 AI 协作栏 | 选中一段 → 说一句话 → 流式生成 → **行级 diff** → 接受/放弃/插入/替换/复制，全部可撤销 |
| 一切符合 DSH 插件模式 | 走 `ctx.slots` / `dsh.client.inject` / 右侧栏 tab 注册 / `remote.workspaceFiles` 读字节；不私改宿主 |

**非目标（明确不做）**

- 不做 Office **在线编辑**（docx/xlsx/pptx 只读预览；需要编辑请用宿主已有的 Univer 插件）。
- 不在浏览器里跑完整 Typst/LaTeX 编译（moraya 的 10MB 桌面能力不搬）。
- 不接管 DSH 的文件树（那是 better-sidebar 的地盘）；本插件只在**知识库视图内**提供预览与编辑。

---

## 2. 参考仓库拆解：只取这三样

| 参考 | 取什么 | 不取什么 |
|---|---|---|
| **dsh-open-file-viewer** | ① 右侧栏 tab 注册法：`sidebarRightTabs.register` + `slots.register({ name:'sidebar.right.pane.tab', key })`；② 资源寻址 `dsh-resource://file/**` 与"按后缀认领"；③ **`@open-file-viewer/core` 0.1.49** 这个渲染内核（pdfjs 内置、无 CDN）；④ `remote.workspaceFiles.readBytes` 分页读（2 MiB 窗口） | 不依赖 better-sidebar 的扩展点；不重复实现格式解析 |
| **moraya** | ① 三态编辑（可视 / 源码 / 分栏）；② AI 流式侧栏的**动作四件套：插入 / 替换 / 复制 / 追加**；③ 每库一份行为规则文件（它用 `MORAYA.md`） | 不搬 Svelte 单体页（211KB）、不搬 Typst 编译器、不搬多 provider 密钥管理 |
| **solomd** | "agent 直接在编辑器里作业"的协议感：文档是**可被工具改的对象**，AI 改动要留痕、要能回滚 | 不搬 MCP 生态与发布流水线 |

---

## 3. 现状盘点：dsh-knowledge 已经有四块料，不需要新建

| 已有 | 位置 | 本方案怎么用 |
|---|---|---|
| 文档存储（一文档一 `.md` + 原子写 + manifest） | `src/documents/store.ts`（`writeDocument` / `updateDocument` / `atomicWrite`） | 作为编辑保存的**唯一写入口** |
| Markdown / 纯文本编辑器 | `src/web-note-editor.ts`（`createMarkdownEditor` / `createPlainTextEditor`，含 `onSave`/dirty） | 直接复用为文档编辑器，补"三态切换" |
| 编辑计划（锚点校验、全有或全无、变更位置） | `src/note-edit-plan.ts`（`planNoteContentUpdate`、`NoteMutationPreview`、`NoteChangeLocation`） | AI 建议落地的**安全执行器**：先出 preview，再 apply |
| 行级 diff 与审核面板 | `src/web-change-review.ts`（`createReviewChange` / `createLineDiff`）+ `web/change-review.js` | 右侧协作栏的 diff 视图直接用它渲染 |
| 客户端插槽与侧栏能力 | `src/client.tsx`（`ctx.slots.inject('sidebar.footer.action')`、`settings.plugins.tab`、docked panel） | 新增"预览 / 协作"两个 tab 的注册位置 |

结论：**方案 = 新渲染层（复用 open-file-viewer core）+ 编辑态（复用既有编辑器）+ 协作协议（复用 edit-plan + diff + change-review）**。

---

## 4. 架构

```
┌───────────────────────── DSH Web（右侧栏） ─────────────────────────┐
│  tab: 预览(只读)        tab: 编辑(Markdown)      tab: 协作(AI)        │
│  ├ @open-file-viewer    ├ WYSIWYG / 源码 / 分栏   ├ 选区上下文        │
│  │  core 渲染           ├ dirty 保护 + 快捷键      ├ 流式输出          │
│  │  pdf/office/图片…    ├ 保存(If-Match 版本)     ├ 行级 diff         │
│  └ 缩放/旋转/搜索/下载   └ 自动保存(可选)          └ 接受/放弃/插入/替换│
└──────────┬──────────────────────┬───────────────────────┬──────────┘
           │ readBytes(分页)       │ GET/PUT text          │ SSE propose/apply
┌──────────▼──────────────────────▼───────────────────────▼──────────┐
│              knowledge-api（插件自己的 HTTP 前缀）                   │
│  /docs/:id (manifest)   /docs/:id/raw (Range)   /docs/:id/text       │
│  PUT /docs/:id/text (If-Match)          POST /ai/edits (SSE)          │
│  POST /ai/edits/:hash/apply             GET  /docs/:id/versions       │
└──────────┬──────────────────────┬───────────────────────┬──────────┘
           │                      │                       │
   KnowledgeDocumentStore   edit-plan(锚点/预览)      DSH 会话流式模型
   + 版本快照 + 审计         + createLineDiff          (ctx.llm 经宿主)
```

**三条硬边界**

1. 字节只经 `remote.workspaceFiles` / 插件 HTTP 读，不让浏览器直连磁盘路径。
2. 写入只有一个入口（`KnowledgeDocumentStore.updateDocument`），AI 也只能走它。
3. 预览是只读的；**只有 `.md` / `.txt` / `.json` / `.yaml` / `.csv` 等文本类型可编辑**，其余一律只读（UI 上明确标注）。

---

## 5. 协议与数据

### 5.1 新增 API（挂在插件前缀 `/knowledge-api/v1`）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/docs/:id` | 文档元数据（标题、类型、版本、大小、可编辑性、mime） |
| GET | `/docs/:id/raw` | 原始字节，支持 `Range`（大文件分页） |
| GET | `/docs/:id/text` | 文本内容 + `version`（ETag） |
| PUT | `/docs/:id/text` | 保存文本；必须带 `If-Match: <version>`，不匹配返回 409 |
| GET | `/docs/:id/versions` | 版本列表（复用 `knowledge_versions`） |
| POST | `/docs/:id/restore` | 回滚到指定版本 |
| POST | `/ai/edits` | 生成建议：`{ docId, baseVersion, instruction, selection?, mode }`，**SSE 流式**返回 `chunk` 与最终 `proposal` |
| POST | `/ai/edits/:hash/apply` | 落地建议：`{ mode: 'replace'|'insert'|'append', selection }` → 返回新 `version` |
| GET | `/ai/edits/:hash` | 取回某次建议（刷新页面后可继续审核） |

`proposal` 结构（与 `note-edit-plan` 对齐）：

```ts
interface EditProposal {
  hash: string              // 去重与审计键
  docId: string
  baseVersion: number       // 生成时基于哪个版本
  provider: string; model: string
  edits: { target: string, content: string }[]   // 锚点替换，唯一且必须命中
  preview: NoteMutationPreview                    // text + changeCount + locations
  diff: LineDiff                                  // 行级 diff（createLineDiff）
  instruction: string
  createdAt: string
}
```

**apply 的安全规则**（复用 `planNoteContentUpdate`）：

- 锚点必须在**同一份快照**上全部命中，否则整体拒绝（不允许"改一半"）。
- 落地前再校验 `baseVersion === 当前版本`；不等则返回 409 + 提示"文档已被修改，请重新生成"。
- 成功落地后：写版本快照（`change_kind='ai'`）、记审计（模型、prompt hash、diff hash、会话 id）。
- 回滚：走 `/docs/:id/restore`，与人工编辑共用同一套版本链。

### 5.2 存储增量（schema v17）

```sql
CREATE TABLE IF NOT EXISTS doc_edit_proposals (
  hash TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL,
  base_version INTEGER NOT NULL,
  provider TEXT NOT NULL, model TEXT NOT NULL,
  instruction TEXT NOT NULL,
  edits_json TEXT NOT NULL,
  diff_hash TEXT NOT NULL,
  status TEXT NOT NULL,          -- 'pending' | 'applied' | 'discarded' | 'stale'
  created_at TEXT NOT NULL, applied_at TEXT
);
CREATE TABLE IF NOT EXISTS doc_edit_audit (
  id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, version INTEGER NOT NULL,
  actor TEXT NOT NULL,           -- 'human' | 'ai'
  provider TEXT, model TEXT, session_id TEXT, prompt_hash TEXT,
  diff_summary TEXT NOT NULL, created_at TEXT NOT NULL
);
```

---

## 6. 右侧栏交互（三态）

```
[预览] 文件名 · 只读徽标 · 缩放/旋转/搜索/下载
[编辑] 模式: 可视 | 源码 | 分栏   · 脏标记 · Cmd/Ctrl+S · 自动保存(默认关)
[协作] ┌ 选区："3. 灰度 5%"（12 字）[清除]
        ├ 指令输入框（⌘↩ 发送） 建议：改写成给领导看的版本 / 补边界 / 缩到 200 字
        ├ 流式输出（可中断）
        └ 建议卡片：
             行级 diff（+ 绿 / − 红 / 上下文折叠）
             [替换选区] [插入到光标] [追加到文末] [复制] [放弃]
             版本：base v7 → 应用后 v8 · 可回滚
```

**冲突与失败语义**

| 情况 | 行为 |
|---|---|
| 生成期间用户继续编辑 | 应用时校验 `baseVersion` → 409，提示"文档已变，重新生成"，不覆盖 |
| 锚点未命中/不唯一 | 该建议标 `stale`，禁止应用，展示 `preview.locations` 帮用户定位 |
| 模型不可用/欠费 | 协作栏显示具体原因（沿用模型层错误分类），不静默失败 |
| 选区过大（>8k token） | 先提示"只发送选区前 8k 字"，或自动改用全文摘要模式 |

---

## 7. 预览范围与"可编辑"清单

| 类别 | 格式 | 能力 |
|---|---|---|
| 文本/代码 | md · txt · json · yaml · toml · csv · 代码 | **可编辑** + 预览 |
| PDF | pdf | 只读：缩放、搜索、打印、跳页（pdfjs 内置） |
| Office | doc/docx · xls/xlsx · ppt/pptx | 只读：结构化渲染；"导出为 Markdown 表格/大纲"按钮（复制到剪贴板或新文档） |
| 图片/音视频 | png/jpg/webp/heic · mp4/mp3… | 只读：播放/缩放 |
| 压缩包/邮件/脑图/3D/CAD/GIS | zip · eml · xmind · gltf · dxf… | 只读（交给 `@open-file-viewer/core`） |
| 未知/超大 | — | 明确"无法预览"，给下载 + 原文路径 |

---

## 8. 安全

1. **路径白名单**：只能访问该知识库目录与制品 blobs 目录内的文件（`resolve` 后前缀校验，防 `../`）。
2. **可编辑白名单**：仅文本类；二进制 PUT 直接 403。
3. **大小上限**：预览单次读 2 MiB 分页；编辑文件 >2 MiB 只读并提示。
4. **敏感级**：条目标 `secret` 时预览需二次确认，AI 协作栏禁止把该内容出网。
5. **AI 出网**：沿用模型层的"可选能力/预算"，协作栏调用同样记 token 账本。
6. **不留后门**：协作栏不提供任意路径读写；一切经 `docId`。

---

## 9. 分期与验收

| 阶段 | 交付 | 验收（可测） |
|---|---|---|
| **P0 预览** | 右侧栏"预览"tab；接入 `@open-file-viewer/core`；`/docs/:id/raw`（Range）；文本/PDF/Office/图片/压缩包 | 20 种格式打开不白屏；PDF 搜索可用；200MB 文件不整包进内存 |
| **P1 编辑** | "编辑"tab + 三态；`GET/PUT text` + `If-Match`；版本列表与回滚 | 保存后磁盘 `.md` 变更；并发保存 409；回滚后内容与旧版本逐字节一致 |
| **P2 AI 协作栏** | `/ai/edits`（SSE）+ 建议卡片 + diff + apply/undo；审计表 | 生成→diff→应用→版本 +1；冲突 409；锚点不唯一时禁止应用；刷新后仍能续审 |
| **P3 Office 深度** | 表格→Markdown 表格、Excel 多 sheet 切换、PPT 备注 | docx/xlsx/pptx 各 3 份真实文件结构无损；导出 Markdown 可被编辑态打开 |
| **P4 打磨** | 自动保存、目录大纲、全文查找替换、快捷键、暗色主题对齐 | 与 DSH 主题 token 一致；键盘可达（无鼠标可完成一次完整编辑） |

---

## 10. 风险

| 风险 | 应对 |
|---|---|
| `@open-file-viewer/core` 版本/宿主 API 变动 | 锁版本 0.1.49；隔离在一个适配文件，升级只改那一处 |
| 大文件/扫描 PDF 内存 | 分页 readBytes + pdfjs 逐页渲染；超限转"下载" |
| 编辑器与宿主样式冲突 | 编辑器挂在自己的 root 内，CSS 变量走 `design-tokens` |
| AI 改坏文档 | 锚点全有或全无 + `baseVersion` 校验 + 版本快照 + 一键回滚 |
| 权限放大 | 预览/编辑/协作都只按 `docId` 访问，不暴露任意路径 |

---

## 11. 一句话总结

**复用 `@open-file-viewer/core` 解决"看"，复用插件已有的 `createMarkdownEditor` 解决"写"，复用 `planNoteContentUpdate` + `createLineDiff` + change-review 解决"AI 怎么改才安全"**；右侧栏三态（预览/编辑/协作）只是把这三块挂到 DSH 的侧栏 tab 上。
