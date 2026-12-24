# DSH Knowledge

面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的知识库、笔记与工作日报插件。支持本地使用和远程中央知识库，不修改 DSH Agent Loop。

[![GitHub](https://img.shields.io/badge/GitHub-sibetlyf%2Fdsh--knowledge-blue)](https://github.com/sibetlyf/dsh-knowledge)
[![Release](https://img.shields.io/github/v/release/sibetlyf/dsh-knowledge?display_name=tag)](https://github.com/sibetlyf/dsh-knowledge/releases)

**[产品手册](docs/product-manual.md)** · [系统架构](docs/architecture.md) · [使用与配置](docs/usage.md) · [团队云端部署](cloud/README.md)


## 自动 Wiki 与文档编辑（会话可调用）

插件把「知识库 + Wiki + 文档编辑」收敛进同一个 `knowledge` 工具（27 个操作），模型在会话里可以直接完成"查 → 读 → 改 → 编译"。

```
wiki_search   { query, limit? }                     # 检索 Wiki 页（自动召回之外的手动深挖）
wiki_read     { slug }                              # 读整页（含 citations 与 status）
doc_read      { id }                                # 读条目正文 + 当前 version
doc_apply_edit{ id, expectedVersion, edits[] }      # 锚点替换，版本不符直接拒绝（不覆盖）
wiki_build    { id } | { knowledgeBaseId, limit }   # 编译 Wiki（单篇/批量，用当前会话模型）
```

- **自动召回**：每轮用户请求前，先召回知识条目，再**并列**召回 Wiki 页；Wiki 查询失败只丢那一段，不影响知识召回。
- **模型一致**：`wiki_build` 用当前会话最近一条 assistant 消息的 provider/model，不另存模型配置。
- **安全写入**：锚点必须唯一命中，缺失/重复整份拒绝；`expectedVersion` 不符返回"文档已被修改"。
- **Wiki 质量门**：结构 / 引用（每段 ≥1 个 chunk 引用）/ 覆盖 / 去重 / 幂等，任一不过标 `partial` 或 `needs_review`，不写半成品。

### 未包含（下一版）

右侧栏的可视化**预览与编辑器 UI**（`@open-file-viewer/core` + `EditorAdapter`/`@moraya/core`）、Office 双向桥（宿主 Univer）、技能进化审核面板。

## 独立团队知识库

`cloud/` 提供一个不需要安装 DSH 的独立团队知识库服务：浏览器登录、成员邀请、角色权限、共同编辑与版本冲突保护，另有任意类型文件库和 `cloud/sync-local.mjs` 本地知识库同步工具。插件设置页还提供「云端同步」卡片，连接后自动建立本地镜像并双向同步。部署方式见 [cloud/README.md](cloud/README.md)。这是独立服务，不会改变 DSH 插件本身的本地/远程模式。

## 功能

- 文件库与知识文档支持 PDF、DOCX、XLSX、PPTX、EPUB、RTF、Markdown 和文本解析；旧版 `.xls` 需要另存为 `.xlsx`，图片与扫描件在未配置 OCR 时明确标记为仅存储，不伪造索引。
- 知识库与文档分组、全文检索、项目和会话挂载，按权限召回与回写。
- 会话只暴露一个 `knowledge` 工具入口，按需发现、查看参数和执行 22 项知识库／笔记／工作记录操作；不改变挂载和确认权限。见[统一工具入口](docs/tool-entry.md)。
- 回答完成后在后台独立提取知识，提供审核、版本历史、冲突保护、任务重试与文档封存。
- 独立笔记文档与目录：编辑、预览、分享、历史恢复；输入框 `@` 可搜索并引用笔记文档及上传的可编辑文本文件（Markdown、纯文本、代码和配置文件）。
- 内置工作日报：按本机工作目录选择采集范围，可显式包含子目录；支持补记、整理与导出，默认开启每天 23:30 的保底整理，可独立关闭，补充当天新增素材（按日报时区）。
- 云端自动 Wiki 草稿和团队日报汇总：本地日报随云端同步进入团队库，后台按日生成成员进展、阻塞和下一步；同一轮大模型调用生成关键词和 Wiki 草稿，支持手动重生成与发布标记。各终端通过云端同步拉取独立的「团队日报」只读镜像，不写入个人日报库。不依赖 OCR 或 embedding 模型。
- 本地 SQLite 或认证的中央知识服务，多个客户端可连接同一服务。

## 2.23.0 新增：网页剪藏、后台任务与审核弹窗

### 网页剪藏（Defuddle 引擎）

资料库中间区域**右键**即可抓取网页并保存为 Markdown：

- **抓取网页并追加到当前文档…** —— 接在当前文档末尾，`---` 分隔并保留来源；
- **抓取网页为新文件…** —— 默认存进「网页抓取」知识库、分组「网页剪藏」；
- 只接受 http/https，禁带账号密码，最多 4 次重定向，5 MB / 25 秒上限；内网与私网地址一律拒绝（SSRF 防护）。

引擎是 `defuddle` + `linkedom`，与 DSH 的 defuddle 插件同源，但作为本插件依赖独立运行。

### 后台任务与进度面板

耗时的抓取、解析不再阻塞界面，统一进左侧「后台任务」面板：

- 每行：文件类型图标、标题、进度条、状态文字；
- 头部徽标显示进行中数量，可折叠；完成后可单独忽略；
- 底部汇总 OCR 队列（进行 N、排队 M）；
- 接口：`GET /knowledge-local/v1/tasks`、`GET /knowledge-local/v1/tasks/:id`。

### 自动整理（每日整理）可在界面上配置

左侧 **⚙ 配置** → 「自动整理」：

| 项 | 说明 |
| --- | --- |
| 启用 | 开关，保存即时生效，无需重启 |
| 时间 / 时区 | 例如 `23:30` + `Asia/Shanghai` |
| 目标知识库 | 默认「每日整理」，不存在时自动创建 |
| 保留天数 | 缓冲区（`dream/entries.jsonl`）保留天数，默认 14 |

另有两个按钮：**保存自动整理**、**立即整理**（手动触发忽略定时与失败冷却）。状态区显示今天已记录条数、上次运行日期与上次错误。

实现细节：设置写入 `dream-settings.json` 覆盖 `cordis.patch.yml` 默认值；定时器每分钟读取当前设置；失败后 10 分钟冷却，不再每分钟刷错误。

### 审核弹窗与一键通过

AI 回写不再需要“先打开目标文档”才能看到：

- 同一文档的多处候选**合并成一张卡**，展示新增/删除行；
- 修改完成自动弹出（每 6 秒检查，仅新文档出现时弹）；关闭后右下角保留悬浮入口；
- 卡片内「全部通过 / 全部驳回」作用于该文档；底部「**一键通过全部**」作用于所有待审；
- 单条失败不中断，结束后汇总 `通过 N/M`。

### 文档区右键菜单

中间区域任意位置右键（选中文字时保留系统菜单）：

- 保存（Ctrl+S）、重命名文档…、在资源管理器中打开、复制标题；
- 抓取网页并追加 / 为新文件。

「在资源管理器中打开」按三级回退：外链原文件 → 归档副本 → 明确提示纯知识文档无本地文件。

### 其他改进

- **PDF 按页索引**：`pdftotext` 取真实页码，正文按 `## 第 N 页` 分节；只有文字层为空的页进入 OCR（混合型 PDF 不再整份重识别）；
- **OCR 任务重启续跑**：待识别清单写入 `ocr-jobs.json`，Host 重启后自动重新排队；
- **整组移动**：`POST /document-groups/move` 一次搬迁整组文档并可改名；
- **UI**：图标换成 lucide 矢量图标，统一圆角、焦点环与悬停层次；修复右侧发送按钮箭头乱码（U+FFFD）。

## 安装

需要 Node.js **>=24.9.0**。不按 DSH 版本号限制安装或加载；兼容性测试作为历史记录保留，见[宿主兼容策略](docs/host-compatibility-policy.md)。

> 包名统一为 **`@cmjt/dsh-knowledge`**（`package.json` 的 `name` 必须与安装命令一致）。当前发布线是 `feat/native-repo`；GitHub 默认分支 `main` 还是 2.22 定制线，别装错。

### 方式一：moma 私有源（推荐）

moma 是团队 npm 镜像：`http://36.138.53.195:4873/`，它上面的包名与源码一致：

```bash
dsh plugin --profile web add @cmjt/dsh-knowledge --registry http://36.138.53.195:4873/
```

需要固定版本时写 `@cmjt/dsh-knowledge@2.62.1`（当前最新 `2.62.1`）。

> 配置说明：仓库根目录的 `.npmrc` 已把 `@cmjt` 作用域指向 moma，`package.json` 的 `publishConfig` 也声明了同一 registry + `access: public`；但 `dsh plugin add` 是在 DSH Profile 目录下执行的，读不到仓库的 `.npmrc`，所以命令里仍要显式带 `--registry`（或在 Profile 的 `.npmrc` 里配置 `@cmjt:registry` 与 `_authToken`）。

安装后确认版本并重启对应 Profile：

```bash
dsh plugin --profile web list
```

输出里必须有 `@cmjt/dsh-knowledge`，版本号为刚安装的版本（例如 `2.62.1`）。重启后打开侧栏「知识库」创建知识库，在「项目与会话挂载」选择使用范围和写入模式。

#### 从旧包名迁移

历史上用过这些包名：`@lemoncat7/dsh-knowledge`、`@lyf/dsh-knowledge`、`@sibetlyf/dsh-knowledge`。先移除旧包，再按上面的 moma 命令安装新包：

```bash
dsh plugin --profile web remove @lemoncat7/dsh-knowledge
dsh plugin --profile web remove @lyf/dsh-knowledge
dsh plugin --profile web remove @sibetlyf/dsh-knowledge
```

> `@lyf/dsh-knowledge` 已从私有源删除；`@sibetlyf/dsh-knowledge` 是旧的 2.22 定制线。新旧包名并存时 DSH 可能加载到旧版，或报 `failed to import`。

### 方式二：本地预构建包（tgz）

网络受限装不了私有源时，可以在本地打包再装。仓库不再提交 tarball，`npm pack` 会先自动跑 `prepare`（`clean` + `tsc` + 客户端打包），所以包里自带 `lib/`：

```bash
git clone https://github.com/sibetlyf/dsh-knowledge.git
cd dsh-knowledge
git checkout feat/native-repo      # 不切则会停在旧的 main（2.22 线）
npm ci
npm pack                           # 生成 cmjt-dsh-knowledge-2.62.1.tgz
dsh plugin --profile web add .\cmjt-dsh-knowledge-2.62.1.tgz
```

注意 tarball 文件名是 **`cmjt-dsh-knowledge-<version>.tgz`**（包名带 `@cmjt/` 作用域），不是旧文档里的 `dsh-knowledge-<version>.tgz`。用通配符安装也可以：

```bash
dsh plugin --profile web add .\cmjt-dsh-knowledge-*.tgz
```

如果 DSH 报 `Cannot find module ...\@cmjt\dsh-knowledge\lib\index.js`（或报在旧的 `@sibetlyf` 路径下），说明装到的是没有 `lib/` 的源码。重新 `npm ci && npm pack` 后先确认 tarball 里有产物：

```powershell
tar -tzf .\cmjt-dsh-knowledge-2.62.1.tgz |
  Select-String 'package/lib/index.js'
```

有输出才安装。

### 方式三：GitHub 源码

```bash
dsh plugin --profile web add github:sibetlyf/dsh-knowledge#feat/native-repo
```

必须带分支：默认分支 `main` 是 2.22 定制线（包名还是 `@sibetlyf/dsh-knowledge`），不是 moma 上发布的 2.62 线。

GitHub 源码安装会执行 `prepare`，pnpm 默认会拦截构建；如果报 `allowBuilds`、`bad indentation of a mapping entry` 或 `@...@2.62.1`，先修 Profile 的 `pnpm-workspace.yaml`，而不是反复重试。

### 修复 pnpm-workspace.yaml（源码安装构建被拦截时）

文件位置：

```text
C:\Users\<用户名>\.dsh\profiles\web\pnpm-workspace.yaml
```

错误格式通常长这样：

```yaml
packages:
  - '.'
  soulmirror: true
  '@deepseek-ai/dsh-subprocess-loc...': true
  '@google/genai': true
```

缺少 `allowBuilds:` 这一级，导致 `bad indentation of a mapping entry`。改成：

```yaml
packages:
  - '.'

allowBuilds:
  soulmirror: true
  '@deepseek-ai/dsh-subprocess-loc...': true
  '@google/genai': true
  # 再把 pnpm 日志给出的本插件精确 key 加在这里
```

如果 pnpm 日志打印了其他精确 key，以日志中的 key 为准。修改后重新运行安装命令。

### 本地开发（link 依赖）

本地开发时，Profile 使用 link 依赖：

```json
"dsh-knowledge": "link:plugins/dsh-knowledge"
```

`plugins/dsh-knowledge` 指向当前仓库。改完 `src/` 需要 `npm run build`，然后重启对应 DSH Profile（`web` 请按实际使用的 Profile 调整）；Client 热重载不等于 Host 已更新。

## 检索评测

[评测工作台](test/benchmarks/README.md) 支持逐题追踪、图表和记录导出。

本地检索评测可运行 `npm run eval:qasper`，自动下载 QASPER、解析并建立隔离知识库，再生成无模型抽取式 Wiki 和 `kb_search` 测评报告。具体参数和计分口径见 [QASPER 评测说明](test/benchmarks/qasper-evaluation.md)。

`npm run eval:qasper:official` 使用原始 QASPER 评分脚本测量论文内 Evidence F1；`npm run eval:dolphinbench` 基于 DolphinBench 人工标注执行无模型历史消息检索诊断，详见 [DolphinBench 评测说明](test/benchmarks/dolphinbench-evaluation.md)。

## 使用边界

未挂载知识库不召回、不回写。笔记默认不参与知识自动回写，引用笔记不授予修改或删除权限；修改按工具确认流程执行。日报采集默认关闭，不补采历史会话。远程模式不做隐式双向同步；公开访问应配置认证，升级前备份数据。

## 文档

- [使用、权限与部署配置](docs/usage.md)
- [文档分组](docs/document-groups.md)
- [笔记 @ 引用](docs/note-mentions.md)
- [空闲读写与后台处理](docs/idle-performance.md)
- [版本与发布说明](https://github.com/sibetlyf/dsh-knowledge/releases)
- [发布维护约定](docs/releases/README.md)

### 2.17.2

新建笔记/目录及批量创建免确认；修改与删除已有内容仍需确认。详见 [版本说明](docs/releases/2.17.2.md)。

## 2.18.0 笔记离线副本与本地文件

笔记工作区增加远程补同步和可供 Obsidian 打开的 Markdown 目录。支持范围、冲突规则和 schema 升级注意事项见 [说明](docs/note-workspace-sync.md)。

本地文件索引仅在持久化状态变化时执行原子写入和落盘同步；空闲扫描保留索引文件的 inode 与修改时间。写入失败仍会在后续扫描中重试，实际笔记变更、冲突和移动检查点继续同步保存。


## 宿主兼容策略

DSH 更新后不再为了补版本声明单独发布插件；按实际接口和功能验证、修复。[策略及历史测试入口](docs/host-compatibility-policy.md)。

### 工作日历

工作记录新增每日目标与时间段日历，支持月/周视图、进度、改期、标签和回收站。AI 通过统一入口的 `knowledge_calendar` 操作管理；可导出 `.ics`，预留外部日历适配器。详见 [工作日历](docs/work-calendar.md)。

## 本分支保留的增强

- **欢迎页早晨卡片**：把工作日报、当天待办、会议助手状态收进一张浮动卡片；支持拖拽与双击复位，卡片上方即 DSH 新建会话的鲸鱼标。
- **每日待办与简报**：工作/生活分类、跨天承接、完成状态；`/worklog-control/v1/todos` 与 `/brief` 由同一份 SQLite 数据生成，日报生成时也会把待办写入素材。
- **周报/月报**：工作记录页可直接生成，按日聚合日报与待办；默认模型缺失时仍返回可读的模板正文，并明确标注未生成。
- **腾讯文档**：设置 → 腾讯文档 可保存 `space_secret`（只写本机 vault）；知识目录的「导入腾讯文档」和文档的「发布到腾讯文档」调用同一桥插件。
- **知识文档只读分享**：知识文档的「更多」菜单生成独立链接；链接本身携带随机访问令牌，缺少或错误令牌一律 404，不能匿名猜测访问；文档更新后内容随之更新，撤销后立即失效。
- **整个知识库分享**：知识库卡片上的「分享知识库」生成一个目录页链接；接收者可浏览该库的全部文档，点开任意一篇阅读，链接同样必须携带令牌，撤销立即失效。
- **工作日报只读分享**：工作日报页的「分享日报」生成同样的令牌链接；接收者看到全部有记录的日期、日报正文和当天待办，看不到采集设置、项目管理、来源会话或写操作。

公开分享页仍由当前 DSH WebServer 提供。接收者不需要 DSH 账号或 Bearer Token，但必须能访问你的 DSH 地址；要发给不在同一台机器上的人，必须让 DSH 的监听地址或反向代理对该用户可访问。反向代理上的登录保护若要保留，需要把 `/knowledge-local/v1/shared-knowledge/`、`/knowledge-local/v1/shared-base/` 和 `/knowledge-local/v1/shared-worklog/` 设为公开路径。分享链接中的令牌只授予对应页面的只读访问，不携带模型或账户凭据。

## 主会话 @ 知识库文件

在 DSH 主会话输入框中键入 `@` 并继续输入文件名的任意片段，菜单的「知识库文件」分组会联想当前资料库中的文档（显示所属知识库与文件夹）。选中后插入文件引用；发送消息时引用会展开为该文件的只读参考内容（带文档 ID 与位置；超过 12,000 字时提示用 `kb_read` 读取完整原文）。提交时会校验知识库连接来源与文档是否仍存在，失效引用会明确报错而不是静默降级。

## dsh-orchestrator 能力模块

本插件随包声明了 [dsh-orchestrator](https://github.com/RayneSun/dsh-orchestrator) 的能力模块（`orchestrator.module.yml`，通过 `package.json` 的 `dsh.orchestrator.module` 引用），安装 orchestrator 后可在「插件 → 内置插件配置 → 主控模式 → 能力模块」中看到 **@cmjt/dsh-knowledge**，为 Lead 与通用 Worker 装配：

- 工具：`kb_search`（唯一检索入口，内部含 Wiki 关键词 + 原始资料关键词 RRF 融合 + 图谱一跳扩展）、`kb_read`（读原文）；成功检索的引用与关系会显示在对话侧边栏；
- 主会话回合末尾：若该回合成功检索到资料，自动显示 **关系结构** 卡片（左→右分层有向图：引用页之间的 Wiki 链接/相关知识、一跳上下文节点）与 **引用（N）** 卡片（可折叠的编号引用列表 + 小型关系图）；只有成功命中的检索快照才会出卡片，失败或未检索的回合不显示。
- 提示词：何时检索、先用 `kb_search` 摘要够用就答、必要时 `kb_read` 读原文、注明来源；轮末只自动归档最终交付的成品（present 交付的文件、网页剪藏），不要直接操作数据库或写导入脚本。

模块默认启用 Lead 与 Worker 配套；工具和 Skill 按目标预设的准入规则装配，配套已启用且列出的工具在本轮可用时才会注入说明。未安装 orchestrator 时该声明无副作用。

## 发布配置（scope）

仓库根目录的 `.npmrc` 已将 `@cmjt` 作用域指向 moma 私有源（`http://36.138.53.195:4873/`），`package.json` 的 `publishConfig` 也声明了同一 registry 与 `access: public`，因此 `@cmjt/dsh-knowledge` 的发布默认走 moma。
