import { createHash } from 'node:crypto'
import { mkdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

export interface OfficeRenderOptions {
  cacheDir: string
  timeoutMs?: number
}

/** Render one Office document to a cached PDF using the installed local Office suite. */
export async function renderOfficePdf(sourcePath: string, options: OfficeRenderOptions): Promise<string> {
  const info = await stat(sourcePath)
  const key = createHash('sha256').update(`${sourcePath}\u0000${info.size}\u0000${Math.trunc(info.mtimeMs)}`).digest('hex')
  const target = join(options.cacheDir, `${key}.pdf`)
  try {
    const cached = await stat(target)
    if (cached.isFile() && cached.size > 0) return target
  } catch {}
  await mkdir(options.cacheDir, { recursive: true, mode: 0o700 })
  const extension = sourcePath.split('.').pop()?.toLowerCase() ?? ''
  const script = extension === 'doc' || extension === 'docx'
    ? wordScript()
    : extension === 'xls' || extension === 'xlsx'
      ? excelScript()
      : powerpointScript()
  await runPowerShell(script, sourcePath, target, options.timeoutMs ?? 120_000)
  const rendered = await stat(target)
  if (!rendered.isFile() || rendered.size === 0) throw new Error('Office 预览没有生成 PDF')
  return target
}

function powerpointScript(): string {
  return `
$ErrorActionPreference='Stop'
$ppt = New-Object -ComObject PowerPoint.Application
$ppt.Visible = 1
$pres = $ppt.Presentations.Open($env:DSH_OFFICE_SOURCE, $true, $false, $false)
try { $pres.SaveAs($env:DSH_OFFICE_TARGET, 32) } finally { $pres.Close() }
$ppt.Quit()
`
}

function wordScript(): string {
  return `
$ErrorActionPreference='Stop'
$word = New-Object -ComObject Word.Application
$word.Visible = 0
$doc = $word.Documents.Open($env:DSH_OFFICE_SOURCE, $false, $true)
try { $doc.SaveAs2($env:DSH_OFFICE_TARGET, 17) } finally { $doc.Close($false) }
$word.Quit()
`
}

function excelScript(): string {
  return `
$ErrorActionPreference='Stop'
$excel = New-Object -ComObject Excel.Application
$excel.Visible = 0
$wb = $excel.Workbooks.Open($env:DSH_OFFICE_SOURCE, $false, $true)
try { $wb.ExportAsFixedFormat(0, $env:DSH_OFFICE_TARGET) } finally { $wb.Close($false) }
$excel.Quit()
`
}

function runPowerShell(script: string, source: string, target: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      env: { ...process.env, DSH_OFFICE_SOURCE: source, DSH_OFFICE_TARGET: target },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr?.on('data', chunk => { stderr += String(chunk) })
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('Office 预览生成超时'))
    }, timeoutMs)
    child.on('error', error => { clearTimeout(timer); reject(error) })
    child.on('close', code => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(`Office 预览生成失败（退出码 ${String(code)}）${stderr.slice(0, 300)}`))
    })
  })
}
