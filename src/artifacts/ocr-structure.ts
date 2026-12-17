/**
 * OCR 原始文本自动结构化整理引擎（LLM 智能整理 + 确定性规则 100% 兜底）。
 *
 * 目标：将 RapidOCR / VLM 识别出的碎行纯文本，整理为带摘要、关键要点、
 * 清晰 Markdown 层级标题与规范段落的高质量文档，同时忠实保留原始事实与数据。
 */

export interface StructureOcrInput {
  title: string
  sourceFileName: string
  rawText: string
  callModel?: (request: { system: string; user: string; maxTokens: number }) => Promise<string>
}

export interface StructureOcrResult {
  markdown: string
  mode: 'llm' | 'heuristic'
}

const MAX_LLM_INPUT_CHARS = 18_000

/** 确定性清洗 OCR 碎行：合并被硬折断的段落、规整页码分隔与章节标题。 */
export function cleanOcrRawText(raw: string): string {
  const lines = String(raw ?? '').replace(/\r\n/g, '\n').split('\n')
  const out: string[] = []
  let buffer = ''

  const flush = () => {
    if (buffer.trim().length > 0) {
      out.push(buffer.trim())
      buffer = ''
    }
  }

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) {
      flush()
      continue
    }
    // 保留页分隔线
    if (/^---\s*第\s*\d+\s*页\s*---$/u.test(line)) {
      flush()
      out.push('', `### ${line.replace(/^---\s*|\s*---$/gu, '')}`, '')
      continue
    }
    // 识别常见中英文章节标题
    const isHeading = /^(?:第[一二三四五六七八九十百\d]+[章节部分节条]|[一二三四五六七八九十]+、|\d+(?:\.\d+){0,2}\s+\S+|Abstract|Introduction|Method|Methodology|Experiments?|Results?|Conclusion|References?)$/iu.test(line)
      && line.length <= 80
    if (isHeading) {
      flush()
      out.push('', `### ${line.replace(/^#+\s*/u, '')}`, '')
      continue
    }
    // 列表项单独成行
    if (/^(?:[-*•·]|\d+[.)、])\s+/u.test(line)) {
      flush()
      out.push(line.replace(/^[•·]\s*/u, '- '))
      continue
    }
    // 合并被 OCR 折断的连续正文行
    if (buffer.length === 0) {
      buffer = line
    } else if (/[。！？.!?;；:：]$/u.test(buffer)) {
      flush()
      buffer = line
    } else {
      const needSpace = /[A-Za-z0-9]$/u.test(buffer) && /^[A-Za-z0-9]/u.test(line)
      buffer += (needSpace ? ' ' : '') + line
    }
  }
  flush()
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** 确定性兜底结构化渲染（无模型或 LLM 超时时使用）。 */
export function heuristicStructureOcr(title: string, sourceFileName: string, rawText: string): string {
  const cleaned = cleanOcrRawText(rawText)
  const paragraphs = cleaned.split(/\n{2,}/).map(p => p.trim()).filter(p => p.length > 0 && !p.startsWith('#'))
  const summary = (paragraphs[0] ?? cleaned).replace(/\s+/g, ' ').slice(0, 220)
  return [
    '---',
    `title: ${title}（OCR 整理）`,
    `source: ${sourceFileName}`,
    'tags: [ocr, structured]',
    '---',
    '',
    `# ${title}（OCR 整理）`,
    '',
    `> 来源文件：\`${sourceFileName}\` · 整理方式：规则自动排版`,
    '',
    '## 核心摘要',
    '',
    summary || '（无摘要）',
    '',
    '## 整理后正文',
    '',
    cleaned,
    '',
  ].join('\n')
}

/**
 * 将 OCR 原始文本自动结构化整理为高质量 Markdown。
 * 若传入 callModel 则优先用 LLM 提炼摘要、关键要点并规整正文结构；失败自动回落规则整理。
 */
export async function structureOcrMarkdown(input: StructureOcrInput): Promise<StructureOcrResult> {
  const cleaned = cleanOcrRawText(input.rawText)
  if (cleaned.length === 0) {
    return { markdown: heuristicStructureOcr(input.title, input.sourceFileName, input.rawText), mode: 'heuristic' }
  }

  if (input.callModel) {
    try {
      const clipped = cleaned.length > MAX_LLM_INPUT_CHARS
        ? `${cleaned.slice(0, MAX_LLM_INPUT_CHARS)}\n\n（后续原文因长度限制省略整理，将在文末完整保留）`
        : cleaned
      const rest = cleaned.length > MAX_LLM_INPUT_CHARS ? cleaned.slice(MAX_LLM_INPUT_CHARS) : ''
      const system = [
        '你是专业的中文文档结构化整理助手。请将下面 OCR 识别出的原始文本整理为一篇干净、易读的 Markdown 文档。',
        '严格要求：',
        '1. 修正 OCR 导致的错误断行、乱码空格、重复页眉/页脚，还原自然段落、列表与表格；',
        '2. 忠实保留所有原始事实、数据、公式、代码与专有名词，严禁编造或大幅删减正文内容；',
        '3. 输出结构必须包含：`## 核心摘要`（3-5 句）、`## 关键要点`（3-8 条 bullet）、`## 整理后正文`（用 `###` 组织清晰小节）；',
        '4. 只输出整理后的 Markdown 正文（不要用 ```markdown 代码块包裹，不要额外寒暄）。',
      ].join('\n')
      const user = `文档标题：${input.title}\n来源文件：${input.sourceFileName}\n\n以下是 OCR 原始文本：\n\n${clipped}`
      const organized = (await input.callModel({ system, user, maxTokens: 4096 })).trim()
      if (organized.length >= Math.min(80, Math.floor(cleaned.length * 0.25))) {
        const unwrapped = organized.replace(/^```(?:markdown|md)?\s*\n/i, '').replace(/\n```\s*$/, '').trim()
        const body = rest.length > 0
          ? `${unwrapped}\n\n## 其余原始识别文本（续）\n\n${rest}`
          : unwrapped
        const md = [
          '---',
          `title: ${input.title}（OCR 整理）`,
          `source: ${input.sourceFileName}`,
          'tags: [ocr, structured]',
          '---',
          '',
          `# ${input.title}（OCR 整理）`,
          '',
          `> 来源文件：\`${input.sourceFileName}\` · 已通过 AI 自动结构化整理`,
          '',
          body,
          '',
        ].join('\n')
        return { markdown: md, mode: 'llm' }
      }
    } catch {
      // LLM 整理失败时静默降级为确定性规则整理，绝不丢 OCR 内容
    }
  }

  return { markdown: heuristicStructureOcr(input.title, input.sourceFileName, input.rawText), mode: 'heuristic' }
}
