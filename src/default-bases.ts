/**
 * 统一知识库顶层命名与默认文件夹层级定义：
 * 默认仅保留 3+1 个职责清晰的顶层知识库，避免不同模块各自乱建顶层库：
 * 1. 会话文件：DSH 会话中生成/产出的制品（文件夹：会话产出/...）
 * 2. 我的资料：用户上传的文件 + 网页抓取的内容 + 论文归档（文件夹：上传文件、网页抓取、上传文件/论文/...）
 * 3. AI 知识库：给 AI 看的自动抽取与每日整理（仅开启自动入库 autoIngest 时启用；文件夹：每日整理、会话抽取、规则与经验）
 * 4. 我的收藏：用户点击收藏按钮主动收藏的内容（文件夹：对话收藏、文档收藏）
 */

export const BASE_SESSION_FILES = '会话文件'
export const BASE_MY_MATERIALS = '我的上传'
export const BASE_CIRI_KNOWLEDGE = 'Ciri 知识库'
export const BASE_TEAM_MATERIALS = '团队资料'
export const BASE_AI_KNOWLEDGE = 'AI 知识库'
export const BASE_FAVORITES = '我的收藏'

/** 明确的标准文件夹层级路径（使用 `/` 分隔多级目录） */
export const FOLDER_SESSION_OUTPUT = '会话产出'
export const FOLDER_UPLOADS = '上传文件'
export const FOLDER_PAPERS = '上传文件/论文'
export const FOLDER_WEB_CLIP = '网页抓取'
export const FOLDER_AI_DAILY = '每日整理'
export const FOLDER_AI_EXTRACTED = '会话抽取'
export const FOLDER_FAVORITE_CHAT = '对话收藏'
export const FOLDER_FAVORITE_DOCS = '文档收藏'

/** 兼容历史命名的 AI 知识库识别 */
export function isAiKnowledgeBaseName(name: string): boolean {
  const trimmed = name.trim()
  return trimmed === BASE_AI_KNOWLEDGE
    || trimmed === 'AI 知识库（AI 写入）'
    || trimmed === '默认知识库'
}
