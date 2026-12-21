import { strToU8, zipSync } from 'fflate'

export type NewFileKind = 'md' | 'html' | 'docx' | 'xlsx' | 'pptx' | 'txt'

export interface NewFileKindOption {
  kind: NewFileKind
  label: string
  ext: string
  mime: string
  icon: string
}

export const NEW_FILE_KINDS: readonly NewFileKindOption[] = [
  { kind: 'md', label: 'Markdown 文档', ext: '.md', mime: 'text/markdown', icon: '📝' },
  { kind: 'html', label: 'HTML 网页', ext: '.html', mime: 'text/html', icon: '🌐' },
  { kind: 'docx', label: 'Word 文档', ext: '.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', icon: '📘' },
  { kind: 'xlsx', label: 'Excel 表格', ext: '.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', icon: '📗' },
  { kind: 'pptx', label: 'PPT 幻灯片', ext: '.pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', icon: '📙' },
  { kind: 'txt', label: '纯文本文档', ext: '.txt', mime: 'text/plain', icon: '📄' },
]

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/** 生成默认文本类模板（MD / HTML / TXT）。 */
export function buildTextTemplate(kind: 'md' | 'html' | 'txt', title: string): { fileTitle: string; body: string } {
  const clean = title.trim() || '未命名文档'
  if (kind === 'html') {
    const fileTitle = clean.toLowerCase().endsWith('.html') ? clean : `${clean}.html`
    const heading = clean.replace(/\.html?$/iu, '')
    return {
      fileTitle,
      body: `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeXml(heading)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 32px; background: #f8fafc; color: #0f172a; }
    main { max-width: 960px; margin: 0 auto; background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; padding: 28px; }
    h1 { margin-top: 0; font-size: 24px; }
  </style>
</head>
<body>
  <main>
    <h1>${escapeXml(heading)}</h1>
    <p>在这里开始编辑你的 HTML 页面内容。</p>
  </main>
</body>
</html>
`,
    }
  }
  if (kind === 'txt') {
    const fileTitle = clean.toLowerCase().endsWith('.txt') ? clean : `${clean}.txt`
    return { fileTitle, body: `${clean.replace(/\.txt$/iu, '')}\n\n` }
  }
  return {
    fileTitle: clean.replace(/\.md$/iu, ''),
    body: `# ${clean.replace(/\.md$/iu, '')}\n\n`,
  }
}

/** 生成标准最小合法 OOXML 二进制文件（.docx / .xlsx / .pptx），可直接被 Word/Excel/PPT 与 Univer 打开。 */
export function buildOfficeTemplateFile(kind: 'docx' | 'xlsx' | 'pptx', title: string): { fileName: string; bytes: Uint8Array; mime: string } {
  const base = (title.trim() || '未命名文档').replace(/\.(docx|xlsx|pptx)$/iu, '')
  const opt = NEW_FILE_KINDS.find(item => item.kind === kind)!
  const fileName = `${base}${opt.ext}`
  const safeTitle = escapeXml(base)

  if (kind === 'docx') {
    const bytes = zipSync({
      '[Content_Types].xml': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`),
      '_rels/.rels': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`),
      'word/document.xml': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>${safeTitle}</w:t></w:r></w:p>
    <w:sectPr/>
  </w:body>
</w:document>`),
    })
    return { fileName, bytes, mime: opt.mime }
  }

  if (kind === 'xlsx') {
    const bytes = zipSync({
      '[Content_Types].xml': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`),
      '_rels/.rels': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`),
      'xl/workbook.xml': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets>
</workbook>`),
      'xl/_rels/workbook.xml.rels': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>`),
      'xl/worksheets/sheet1.xml': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>${safeTitle}</t></is></c></row>
  </sheetData>
</worksheet>`),
    })
    return { fileName, bytes, mime: opt.mime }
  }

  // pptx
  const bytes = zipSync({
    '[Content_Types].xml': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
</Types>`),
    '_rels/.rels': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`),
    'ppt/presentation.xml': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
  <p:sldSz cx="9144000" cy="6858000"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`),
    'ppt/_rels/presentation.xml.rels': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>`),
    'ppt/slides/slide1.xml': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="914400" y="1371600"/><a:ext cx="7315200" cy="1143000"/></a:xfrm></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${safeTitle}</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`),
  })
  return { fileName, bytes, mime: opt.mime }
}
