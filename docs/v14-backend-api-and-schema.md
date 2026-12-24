# DSH 知识库（资料库 v1.4）后端能力、REST API 与数据库表结构手册

> 适用仓库：`@cmjt/dsh-knowledge`（分支 `feat/native-repo`）
> 当前状态：除**语义检索向量通道（Embedding）**外，《资料库需求文档 v1.4》全部后端存储、解析、检索引擎与 REST API 均已实现并通过自动化测试（46/46）；Wiki 相关接口保持向后兼容。

---

## 一、后端架构与存储目录

### 1.1 物理存储路径与全来源统一管理模型
后端启动时按以下顺序定位磁盘目录（[config.ts](../src/config.ts)、[index.ts](../src/index.ts)）：
1. **数据库文件路径**：优先读取配置项 `config.databasePath`（如 `G:\dsh-knowledge\knowledge.sqlite`）；未配置时由 `defaultKnowledgeDirectory()` 回退到 DSH 默认数据目录。
2. **统一文件管理（手动上传 / 对话上传附件 / 对话最终制品 / 外链文件）**：
   - 所有托管文件（前端手动上传、对话中用户上传的附件、对话最终制品 `present`）统一按 SHA-256 归档到 `artifacts/blobs/<sha前2位>/<sha>.<ext>`，并**同步写入 SQLite 三张表**作为单一事实源：
     - `knowledge_entries`：标题、提取后的正文、状态、标签与版本；
     - `knowledge_document_sources`：`storage_mode = 'managed'`（外链文件为 `'linked'`）、真实磁盘绝对路径 `source_path`、字节大小 `source_size`、SHA-256 与扩展名；
     - `knowledge_entry_meta`：文件夹归属 `folder_id`、来源分类 `source_kind`（`upload` / `generated` / `web_clip` / `chat_note`）、解析状态与页数/字数/OCR 指标。
   - 历史已归档文件会在启动时由 `backfillArtifactSources()` 自动回填至上述 SQLite 表；新入库的对话附件与最终制品同样通过 `GET /events`（SSE）实时推送前端刷新。
3. **同级派生目录**（以 `dataDir = dirname(databasePath)` 为根目录）：
   - `artifacts/`：托管原件归档目录（`blobs/` 与兼容索引 `index.json`）。
   - `office-preview/`：Office（Word / Excel / PPT）转 PDF 预览缓存目录。
   - `git-sync/`、`ocr/` 等功能子目录。
4. **数据库引擎**：基于 Node 内置 `node:sqlite`（`DatabaseSync`）管理单库 SQLite（WAL 模式）及 FTS5 全文检索虚拟表。

### 1.2 前端接入与鉴权约定
- **动态基地址（兼容反向代理子路径）**：启动时使用 `withBrowserBasePath()`（[base-path.ts](../src/base-path.ts)）兼容云端反代前缀（如 `/moma-3/`），请求 `GET <basePath>/knowledge-control/v1/connection` 获取实际 `apiBase`。
- **统一请求头与凭证**：所有 JSON / 写操作请求必须携带 `credentials: 'include'` 与防 CSRF 头：
  ```ts
  headers: {
    accept: 'application/json',
    'x-dsh-knowledge-client': 'management-web',
  }
  ```
- **同源只读媒体/下载直链放行**：针对浏览器原生 `<iframe src>`、`<img src>`、`<audio>`、`<video>` 及 `<a href>` 无法附带自定义 Header 的场景，后端仅对只读 `GET` 预览/导出路由（`/docs/:id/file`、`/docs/:id/office-preview`、`/documents/export`、`/artifacts/:id/raw`、`/artifacts/:id/office-preview`）在通过同源校验（`Sec-Fetch-Site: same-origin` 或同源 `Referer`）后免自定义头放行；跨站请求一律返回 `403`。
- **PDF / Office 预览提示**：由于 `/docs/:id/file` 与 `/docs/:id/office-preview` 响应含安全头 `Content-Security-Policy: sandbox`，前端内嵌 PDF 预览建议通过 `fetch(..., { headers })` 拉取二进制后生成 `URL.createObjectURL(blob)` 赋给 `<iframe src={blobUrl}>`。
- **独立前端联调**：本地启动 DSH 后，前端在 `vite.config.ts` 将 `/knowledge-control`、`/knowledge-api`、`/knowledge-local`、`/univer-viewer` 代理到本地 DSH 端口即可直连真实后端。

---

## 二、SQLite 数据库表结构（表头清单）

核心代码位置：[v14-store.ts](../src/v14-store.ts)、[local-provider.ts](../src/local-provider.ts)。

### 2.1 `knowledge_folders`（3 级逻辑文件夹树）
| 字段 | 类型 | 约束 | 说明 |
|---|---|---|---|
| `id` | `TEXT` | `PRIMARY KEY` | 文件夹唯一 ID |
| `parent_id` | `TEXT` | `NOT NULL DEFAULT ''` | 父文件夹 ID（空字符串表示一级目录） |
| `name` | `TEXT` | `NOT NULL` | 文件夹名称（≤20 字，同级 `UNIQUE(parent_id, name)`） |
| `depth` | `INTEGER` | `NOT NULL DEFAULT 1` | 层级深度（`1` / `2` / `3`） |
| `sort_order` | `INTEGER` | `NOT NULL DEFAULT 0` | 排序权重 |
| `created_at` | `TEXT` | `NOT NULL` | 创建时间（ISO-8601） |
| `updated_at` | `TEXT` | `NOT NULL` | 更新时间（ISO-8601） |

### 2.2 `knowledge_custom_tags`（自定义标签）
| 字段 | 类型 | 约束 | 说明 |
|---|---|---|---|
| `id` | `TEXT` | `PRIMARY KEY` | 标签唯一 ID |
| `name` | `TEXT` | `NOT NULL UNIQUE` | 标签名称（≤20 字） |
| `created_at` | `TEXT` | `NOT NULL` | 创建时间 |
| `updated_at` | `TEXT` | `NOT NULL` | 更新时间 |

### 2.3 `knowledge_entries`（资料主表）
| 字段 | 类型 | 约束 | 说明 |
|---|---|---|---|
| `id` | `TEXT` | `PRIMARY KEY` | 资料唯一 ID |
| `title` | `TEXT` | `NOT NULL` | 资料名称 |
| `body` | `TEXT` | `NOT NULL` | 正文 / 解析文本 / OCR 文本 |
| `type` | `TEXT` | `NOT NULL` | 条目类型（`document` 等） |
| `tags_json` | `TEXT` | `NOT NULL` | 标签数组 JSON（单资料 ≤10 个） |
| `scope_kind` | `TEXT` | `NOT NULL` | 作用域类型 |
| `scope_id` | `TEXT` | | 作用域 ID |
| `confidence` | `REAL` | `NOT NULL` | 置信度 |
| `status` | `TEXT` | `NOT NULL` | `active`（活跃）/ `archived`（已归档）/ `deleted`（已删除） |
| `version` | `INTEGER` | `NOT NULL` | 乐观锁版本号 |
| `content_hash` | `TEXT` | `NOT NULL` | 正文内容哈希 |
| `source_json` | `TEXT` | | 来源元信息 JSON |
| `knowledge_base_id` | `TEXT` | `NOT NULL DEFAULT 'default'` | 所属资料库 ID |
| `document_group` | `TEXT` | `NOT NULL DEFAULT ''` | 兼容旧版分组路径 |
| `document_state` | `TEXT` | `NOT NULL DEFAULT 'open'` | 文档定稿状态 |
| `finalized_at` | `TEXT` | | 定稿时间 |
| `finalization_note` | `TEXT` | | 定稿说明 |
| `source_session_id` | `TEXT` | | 来源对话会话 ID |
| `source_origin` | `TEXT` | `NOT NULL DEFAULT ''` | 来源渠道标识 |
| `source_turn` | `INTEGER` | | 来源对话轮次 |
| `created_at` | `TEXT` | `NOT NULL` | 创建时间 |
| `updated_at` | `TEXT` | `NOT NULL` | 更新时间 |

### 2.4 `knowledge_entry_meta`（资料 v1.4 扩展元数据，1:1 关联 `knowledge_entries.id`）
| 字段 | 类型 | 约束 | 说明 |
|---|---|---|---|
| `entry_id` | `TEXT` | `PRIMARY KEY` | 对应 `knowledge_entries.id` |
| `folder_id` | `TEXT` | `NOT NULL DEFAULT ''` | 当前所属文件夹 ID（空字符串表示「未分类」） |
| `original_folder_id` | `TEXT` | `NOT NULL DEFAULT ''` | 归档前原文件夹 ID（取消归档时恢复用） |
| `parse_status` | `TEXT` | `NOT NULL DEFAULT 'ready'` | `uploading` / `parsing` / `ready` / `failed` |
| `parse_stage` | `TEXT` | `NOT NULL DEFAULT ''` | 解析阶段说明 |
| `parse_progress` | `INTEGER` | `NOT NULL DEFAULT 100` | 解析进度（`0`–`100`） |
| `parse_error` | `TEXT` | `NOT NULL DEFAULT ''` | 解析失败具体原因 |
| `page_count` | `INTEGER` | | 页数 |
| `char_count` | `INTEGER` | | 字数 |
| `ocr_quality` | `TEXT` | `NOT NULL DEFAULT ''` | OCR 识别质量：`high` / `medium` / `low` |
| `is_ocr` | `INTEGER` | `NOT NULL DEFAULT 0` | 是否经 OCR 文字识别（`0` / `1`） |
| `source_kind` | `TEXT` | `NOT NULL DEFAULT 'upload'` | `upload` / `generated` / `web_clip` / `chat_note` |
| `original_filename` | `TEXT` | `NOT NULL DEFAULT ''` | 原始文件名 |
| `content_sha256` | `TEXT` | `NOT NULL DEFAULT ''` | 原件内容 SHA-256（上传去重依据） |
| `chat_message_id` | `TEXT` | `NOT NULL DEFAULT ''` | 对话沉淀幂等去重键 |
| `linked_artifact_ids_json` | `TEXT` | `NOT NULL DEFAULT '[]'` | 关联已入库产物 ID 列表（不重复计容量） |
| `last_accessed_at` | `TEXT` | `NOT NULL DEFAULT ''` | 最近访问时间（超 180 天触发 `suggestArchive`） |
| `updated_by` | `TEXT` | `NOT NULL DEFAULT '当前账号'` | 最近更新人（`当前账号` / `AI 助手` / 团队成员名） |
| `source_url` | `TEXT` | `NOT NULL DEFAULT ''` | 网页剪藏 / 外链文档的原始 URL |
| `updated_at` | `TEXT` | `NOT NULL` | 更新时间 |

### 2.5 `knowledge_document_sources`（外链与原件磁盘映射）
| 字段 | 类型 | 约束 | 说明 |
|---|---|---|---|
| `entry_id` | `TEXT` | `PRIMARY KEY` | 对应 `knowledge_entries.id` |
| `storage_mode` | `TEXT` | `NOT NULL DEFAULT 'managed'` | `managed`（托管）/ `linked`（零拷贝外链） |
| `source_path` | `TEXT` | | 本地原件绝对路径 |
| `source_sha256` | `TEXT` | `NOT NULL DEFAULT ''` | 文件 SHA-256 |
| `source_mtime_ms` | `INTEGER` | `NOT NULL DEFAULT 0` | 文件修改时间戳 |
| `source_size` | `INTEGER` | `NOT NULL DEFAULT 0` | 文件大小（字节） |
| `extension` | `TEXT` | `NOT NULL DEFAULT ''` | 文件扩展名 |
| `fuel_role` | `TEXT` | `NOT NULL DEFAULT 'none'` | Wiki 编译燃料角色 |
| `locator_map_json` | `TEXT` | `NOT NULL DEFAULT '[]'` | 页码/段落定位表 JSON |
| `table_schema_json` | `TEXT` | | 表格结构元信息 JSON |
| `last_parsed_at` | `TEXT` | `NOT NULL` | 最近解析时间 |

### 2.6 `knowledge_citation_records`（对话引用溯源与反查）
| 字段 | 类型 | 约束 | 说明 |
|---|---|---|---|
| `id` | `TEXT` | `PRIMARY KEY` | 引用记录 ID |
| `entry_id` | `TEXT` | `NOT NULL` | 被引用资料 ID |
| `session_id` | `TEXT` | `NOT NULL DEFAULT ''` | 来源会话 ID |
| `message_id` | `TEXT` | `NOT NULL DEFAULT ''` | 来源回答消息 ID |
| `actor` | `TEXT` | `NOT NULL DEFAULT '当前账号'` | 引用人 |
| `page_number` | `INTEGER` | | 命中页码 |
| `paragraph_index` | `INTEGER` | | 命中段落序号 |
| `char_start` | `INTEGER` | | 命中起始字符偏移 |
| `char_end` | `INTEGER` | | 命中结束字符偏移 |
| `quote_snapshot` | `TEXT` | `NOT NULL DEFAULT ''` | 引用时的原文片段快照 |
| `entry_version` | `INTEGER` | `NOT NULL DEFAULT 1` | 引用时的资料版本号（用于对比判定 `valid/updated/deleted`） |
| `created_at` | `TEXT` | `NOT NULL` | 引用时间 |

### 2.7 `knowledge_audit_logs`（180 天操作记录）
| 字段 | 类型 | 约束 | 说明 |
|---|---|---|---|
| `id` | `TEXT` | `PRIMARY KEY` | 日志 ID |
| `entry_id` | `TEXT` | `NOT NULL` | 资料 ID |
| `actor` | `TEXT` | `NOT NULL DEFAULT '当前账号'` | 操作人 |
| `action` | `TEXT` | `NOT NULL` | 动作：`upload` / `rename` / `move` / `archive` / `unarchive` / `ocr_correct` / `delete` 等 |
| `before_json` | `TEXT` | | 变更前快照 JSON |
| `after_json` | `TEXT` | | 变更后快照 JSON |
| `created_at` | `TEXT` | `NOT NULL` | 操作时间（超出 180 天自动清理） |

### 2.8 `file_revision_tree`（人工 / Agent 文件修改树）
| 字段 | 类型 | 约束 | 说明 |
|---|---|---|---|
| `id` | `TEXT` | `PRIMARY KEY` | 修订节点 ID |
| `entry_id` | `TEXT` | `NOT NULL` | 资料 ID |
| `parent_id` | `TEXT` | | 父修订节点 ID |
| `version` | `INTEGER` | `NOT NULL` | 文档版本号 |
| `actor` | `TEXT` | `NOT NULL` | `human` / `agent`（不记录系统后台自动任务） |
| `action` | `TEXT` | `NOT NULL` | `create` / `edit` / `restore` |
| `summary` | `TEXT` | `NOT NULL DEFAULT ''` | 变更摘要 |
| `content_sha` | `TEXT` | `NOT NULL` | 正文哈希 |
| `body_snapshot` | `TEXT` | `NOT NULL` | 当时正文快照 |
| `created_at` | `TEXT` | `NOT NULL` | 创建时间 |

### 2.9 资料库、Wiki 与外部连接器表（保留兼容）
- **`knowledge_bases`**：`id`, `name`, `description`, `default_tags_json`, `extraction_instructions`, `status`, `created_at`, `updated_at`, `writeback_provider`, `writeback_model`, `writeback_policy`, `group_name`
- **`wiki_pages`**：`slug`, `kb_id`, `title`, `summary`, `content_md`, `citations_json`, `status`, `reason`, `pipeline_version`, `prompt_hash`, `updated_at`
- **`knowledge_remote_sources`**：`entry_id`, `provider`, `provider_label`, `remote_url`, `remote_id`, `remote_updated_at`, `last_synced_at`
- **全文检索虚拟表**：`knowledge_entries_fts`（标准 FTS5）、`knowledge_entries_cjk_fts`（中文 bigram + 词预分词 FTS5 + BM25F）

---

## 三、后端已完成能力与 REST API 完整契约

### 3.1 连接、资料库与 20GB 容量配额
| 方法与路径 | 功能说明 | 关键参数 / 返回 |
|---|---|---|
| `GET /knowledge-control/v1/connection` | 探测连接与 API 基地址 | 返回 `{ apiBase, managementPath, ... }` |
| `GET /knowledge-bases` | 获取活跃资料库列表 | 返回 `Array<{ id, name, count, description }>` |
| `GET /storage-stats` | 账号存储统计与 20GB 配额状态 | 返回 `{ totalBytes, quotaBytes: 21474836480, remainingBytes, usageRatio, level: 'normal'\|'warn80'\|'warn95'\|'full', activeDocs, archivedDocs }` |

### 3.2 独立 3 级文件夹树与资料移动
| 方法与路径 | 功能说明 | 关键参数 / 返回 |
|---|---|---|
| `GET /folders` | 获取全部文件夹树及左侧计数 | 返回 `{ folders: Array<{ id, parentId, name, depth, path, docCount }>, summary: { allCount, uncategorizedCount, archivedCount } }` |
| `POST /folders` | 新建文件夹 / 子文件夹 | Body `{ name, parentId? }`；校验 ≤3 级、≤20 字、不含 `/\`、同级不重名（重名返 `409`） |
| `PATCH /folders/:id` | 重命名或移动文件夹 | Body `{ name?, parentId? }`；禁止移入自身或子目录，移动后最深层级 ≤3 |
| `DELETE /folders/:id` | 删除文件夹（**不删资料**） | 子目录一并删除，旗下资料自动移至「未分类」，返回 `{ deletedFolderIds, movedDocsToUncategorized }` |
| `POST /folders/move-docs` | 批量移动资料到指定目录 | Body `{ ids: string[], folderId: string }`（`""` 表示未分类） |

### 3.3 自定义标签管理
| 方法与路径 | 功能说明 | 关键参数 / 返回 |
|---|---|---|
| `GET /tags` | 获取全部自定义标签及资料数 | 返回 `{ tags: Array<{ id, name, docCount, createdAt, updatedAt }> }` |
| `POST /tags` | 新建标签 | Body `{ name }`（≤20 字，重名返 `409`） |
| `PATCH /tags/:id` | 重命名标签 | Body `{ name }`；同步刷新关联资料的标签 |
| `DELETE /tags/:id` | 删除标签（**不删资料**） | 仅解除资料关联，返回 `{ deleted: true, detachedDocs }` |
| `POST /documents/batch-tags` | 批量增 / 删 / 覆盖资料标签 | Body `{ ids: string[], mode: 'add'\|'remove'\|'set', tags: string[] }`（单资料超 10 个返 `400`） |

### 3.4 资料列表、筛选、排序与归档闭环
| 方法与路径 | 功能说明 | 关键参数 / 返回 |
|---|---|---|
| `GET /documents/v14` | v1.4 主列表（组合筛选 + 排序 + 分页） | Query：`archived=0\|1`、`folderId`（`uncategorized` 查未分类）、`query`、`source`（`upload\|generated\|web_clip\|chat_note`）、`format`、`tag`、`parseStatus`（`uploading\|parsing\|ready\|failed`）、`updatedAfter`、`updatedBefore`、`sortBy`（`updatedAt\|title\|sizeBytes\|createdAt`）、`sortOrder`（`asc\|desc`）、`page`、`pageSize`<br>返回 `{ items: V14Doc[], total, page, pageSize }`（含 `filePath` 本地物理路径、`folderPath` 目录路径、`citationCount`、`suggestArchive`、`parseStatus/Progress/Error`、`isOcr/ocrQuality`、`updatedBy`） |
| `POST /documents/:id/reveal` | 在本机资源管理器定位文件 | 自动打开原件或归档副本所在目录并选中文件 |
| `GET /documents/:id` | 获取单条资料元数据 | 返回文档详情（含归档原件大小与真实格式补全） |
| `POST /documents/:id/rename` | 重命名资料 | Body `{ title }` |
| `POST /documents/:id/archive` | 归档单条资料 | 移出默认列表与默认搜索索引，仍计容量 |
| `POST /documents/:id/unarchive` | 取消归档单条资料 | 恢复回原文件夹（原目录已删则回未分类）并重建 FTS5 索引 |
| `POST /documents/batch-archive` | 批量归档 | Body `{ ids: string[] }` |
| `POST /documents/batch-unarchive` | 批量取消归档 | Body `{ ids: string[] }` |
| `POST /documents/batch-delete` | 批量永久删除（不可恢复） | Body `{ ids: string[], cascadeWiki?: boolean }`；释放容量并清理索引 |

### 3.5 上传前置校验、同名冲突、网页剪藏与对话沉淀
| 方法与路径 | 功能说明 | 关键参数 / 返回 |
|---|---|---|
| `POST /documents/upload/preflight` | 上传前预检 | Body `{ fileName, sizeBytes, folderId?, sha256?, encrypted?, pageCount? }`<br>校验格式白名单（含音视频 `mp3/wav/m4a/aac/mp4/mov`）、拒收压缩包/加密/超限（文档 200MB / 图片 50MB / 音视频 500MB / ≤300 页 / 20GB 总配额）、SHA-256 去重与同目录同名冲突<br>返回 `{ allowed, code?, message?, duplicateEntryId?, conflictEntry?, suggestedName?, quota }` |
| `POST /documents/upload` | 上传文件入库（二进制流 Body，两阶段落库 + PDF/Office 自动解析） | Query：`name`、`folderId?`、`baseName?`、`group?`、`conflictPolicy=replace\|keep_both\|cancel`；立即写入占位条目（`parsing`）并通过 SSE 实时推送进度，完成后自动回填 `pageCount / charCount / isOcr / ocrQuality`，失败保留条目支持重试 |
| `GET /events` | **全局 SSE 实时事件流**（`text/event-stream`，同源免自定义头） | 实时推送 `doc.created`、`doc.progress`（解析进度/成功/失败）、`doc.updated`（编辑/移动/标签/归档/OCR 更正）、`doc.deleted`、`doc.cited`（引用更新）、`folder.updated`、`tag.updated`、`wiki.updated`；每 25s 发送 `: ping` 心跳保活 |
| `GET /documents/upload/:jobId` | 查询上传与解析任务进度 | 返回 `{ status, progress, result, error }` |
| `DELETE /documents/upload/:jobId` | 取消上传任务 | 返回 `{ cancelled, jobId }` |
| `POST /docs/:id/reparse` | 解析失败手动重试 | 返回 `{ ok, status }` |
| `POST /web-clip` | 内置 Defuddle 网页剪藏（无需外部插件） | Body `{ url, knowledgeBaseId?, group?, folderId? }`；清洗为 Markdown 并写 `source_kind = 'web_clip'`、`source_url`，同 URL 原地更新；失败保留链接条目（`parseStatus = 'failed'`）支持 `POST /docs/:id/reparse` 重试；同时注册内置 Agent 工具 `kb_clip_url` |
| `POST /documents/from-chat` | 对话沉淀（整条回答 / 圈选文字，AI 自动命名 + 多图/附件去重落盘） | Body `{ mode: 'full_reply'\|'selection', content, title?, sessionId?, chatMessageId?, folderId?, linkedArtifactIds?: string[], attachments?: Array<{ name, dataUrl?\|base64?\|localPath?, mediaType? }> }`；自动提取正文 `data:image/...` 与 `attachments` 按 SHA-256 落盘去重并改写为永久同源地址 `chat-assets/<sha>.<ext>` |
| `GET /chat-assets/:file` | 对话沉淀内嵌图片与附件永久访问（同源免自定义头） | Query `?download=1` 触发单独下载，按 SHA-256 读取 `artifacts/blobs/`，原对话删除后仍可永久预览与下载 |

### 3.6 预览、在线编辑、OCR 更正、引用反查、审计与导出
| 方法与路径 | 功能说明 | 关键参数 / 返回 |
|---|---|---|
| `GET /docs/:id/text` | 读取文本 / OCR 正文与版本号 | 返回 `{ id, title, version, body, editable, sourceSessionId, remoteSource }` |
| `PUT /docs/:id/text` | 在线保存文本修改（乐观锁 + 修改树） | Body `{ body, expectedVersion, title?, summary? }`；返回 `{ id, version, body }` |
| `GET /docs/:id/file` | 预览/下载原件（**支持 `HTTP Range 206` 音视频拖动播放**） | Query `?download=1` 触发下载；自动刷新 `last_accessed_at` |
| `GET /docs/:id/office-preview` | Office（Word / Excel / PPT）转 PDF 在线版式预览 | 返回 `application/pdf` 流 |
| `POST /docs/:id/univer` | 启动 Office Univer 在线编辑副本 | 返回 Univer 编辑会话地址与句柄 |
| `PUT /docs/:id/ocr-text` | 提交图片/扫描件 OCR 更正 | Body `{ text }`；更新正文、重建索引并写审计日志，原图不变 |
| `GET /docs/:id/citations` | 引用反查（被引用 N 次与失效判定） | 返回 `{ count, items: Array<{ id, sessionId, messageId, pageNumber, paragraphIndex, charStart, charEnd, quoteSnapshot, status: 'valid'\|'updated'\|'deleted', createdAt }> }` |
| `POST /docs/:id/citations` | 写入回答引用锚点与原文快照 | Body `{ sessionId, messageId, pageNumber?, paragraphIndex?, charStart?, charEnd?, quoteSnapshot }` |
| `GET /docs/:id/audit-logs` | 查询资料操作记录（保留 180 天） | Query `?limit=100`；返回 `{ items: Array<{ id, actor, action, before, after, createdAt }> }` |
| `GET /docs/:id/revision-tree` | 获取人工 / Agent 文件修改树 | 返回 `{ entryId, title, currentVersion, nodes }` |
| `POST /docs/:id/revision-tree/restore` | 从修改树指定节点恢复版本 | Body `{ nodeId }` |
| `POST /documents/batch-download` | 批量打包下载 ZIP（不写回资料库） | Body `{ ids: string[] }`；返回 `application/zip` 流 |
| `GET /documents/export` | 导出当前筛选或全部资料清单 | Query `?format=csv\|xlsx` + 同 `/documents/v14` 筛选参数 |

### 3.7 检索引擎与 Wiki（保留兼容）
- **自适应混合检索引擎**（[adaptive-search.ts](../src/retrieval/adaptive-search.ts)、[local-provider.ts](../src/local-provider.ts)、[knowledge-retrieval.ts](../src/knowledge-retrieval.ts)）：
  - 中文 bigram + 词预分词 FTS5 索引 + 两级 `AND` → `OR` 查询 + BM25F 相关性打分；
  - DBSF 多路分数融合 + Adaptive-k 断崖动态截断（破除硬性 `limit=5` 上限，列举型问题自动扩召回）；
  - 轻量 Personalized PageRank（PPR）1–2 跳图谱扩展；
  - 默认排除已归档资料；支持 `@` 指定范围锁定（`pinnedDocIds`）与排除重生成（`excludeDocIds`）。
- **相关接口**：
  - `POST /search`：Body `{ text, knowledgeBaseIds?, includeTags?, excludeTags?, pinnedDocIds?, excludeDocIds?, limit?, offset? }`
  - `GET /trinity/obsidian-wiki`：Wiki 图谱与目录树（保持接口兼容）
  - `GET /trinity/activity?sessionId=...`：会话检索快照与引用依据
  - `GET / PUT /rules-settings`：资料库规则与开关读写

---

## 四、后续迭代待补项

1. **语义检索向量通道（算法侧）**：接入 Embedding 向量存储，与现有中文预分词 FTS5 + BM25F + PPR 做 DBSF 融合，并返回 `matchType: 'semantic'` 与命中片段。
2. **大文件分片断点续传（后端侧）**：当前 `POST /documents/upload` 支持单次流式上传（最大 500MB）及取消/重试；后续可按需补充 `init / chunk / complete` 三段式断点续传接口。
