/**
 * 本地轻量级 OCR 模型管理器：支持在配置页一键选择、自动下载并配置好本地 OCR。
 *
 * 支持两种引擎：
 *  1. `rapidocr`：纯 CPU 极速 ONNX（~20MB，零显存），通过 `uv run` 自动安装依赖并拉起本地 OpenAI 兼容服务；
 *  2. `ollama`：本地轻量视觉模型（Qwen2.5-VL-3B / DeepSeek-OCR / Granite3.2-Vision-2B / MiniCPM-V），
 *     通过 Ollama `/api/pull` 流式下载并实时汇报进度，完成后自动回填 OCR 配置。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TaskStore } from './tasks.js'

export interface LocalOcrPreset {
  id: string
  name: string
  engine: 'rapidocr' | 'ollama'
  model: string
  sizeLabel: string
  hardwareLabel: string
  description: string
  baseUrl: string
  apiKey: string
  timeoutMs: number
}

export const RAPID_OCR_PORT = 18432
export const OLLAMA_BASE_URL = 'http://127.0.0.1:11434'

export const LOCAL_OCR_PRESETS: readonly LocalOcrPreset[] = [
  {
    id: 'rapidocr-cpu',
    name: 'RapidOCR (PP-OCR ONNX · 纯 CPU)',
    engine: 'rapidocr',
    model: 'rapidocr-cpu',
    sizeLabel: '~20 MB',
    hardwareLabel: '纯 CPU · 零显存',
    description: '超轻量极速中英文识别，无需显卡与 Ollama，通过 uv 一键自动拉起本地服务。',
    baseUrl: `http://127.0.0.1:${RAPID_OCR_PORT}/v1`,
    apiKey: 'local-rapidocr',
    timeoutMs: 60_000,
  },
  {
    id: 'qwen2.5vl:3b',
    name: 'Qwen2.5-VL 3B (Ollama)',
    engine: 'ollama',
    model: 'qwen2.5vl:3b',
    sizeLabel: '~3.2 GB',
    hardwareLabel: '4–6 GB 显存 / Apple Silicon',
    description: '中文理解、表格、公式与手写体综合表现最稳，直出结构化 Markdown。',
    baseUrl: `${OLLAMA_BASE_URL}/v1`,
    apiKey: 'ollama',
    timeoutMs: 120_000,
  },
  {
    id: 'deepseek-ocr',
    name: 'DeepSeek-OCR 3B (Ollama)',
    engine: 'ollama',
    model: 'deepseek-ocr',
    sizeLabel: '~3.4 GB',
    hardwareLabel: '4–6 GB 显存',
    description: '专攻高密度文档与自然阅读顺序，复杂多栏版面还原度高。',
    baseUrl: `${OLLAMA_BASE_URL}/v1`,
    apiKey: 'ollama',
    timeoutMs: 120_000,
  },
  {
    id: 'granite3.2-vision:2b',
    name: 'Granite 3.2 Vision 2B (Ollama)',
    engine: 'ollama',
    model: 'granite3.2-vision:2b',
    sizeLabel: '~2.4 GB',
    hardwareLabel: '3–4 GB 显存',
    description: 'IBM 超轻量文档与图表解析视觉模型，速度极快。',
    baseUrl: `${OLLAMA_BASE_URL}/v1`,
    apiKey: 'ollama',
    timeoutMs: 120_000,
  },
  {
    id: 'minicpm-v:8b',
    name: 'MiniCPM-V 8B (Ollama)',
    engine: 'ollama',
    model: 'minicpm-v:8b',
    sizeLabel: '~5.5 GB',
    hardwareLabel: '8 GB+ 显存',
    description: '高精度端侧多模态模型，适合高清长图与复杂扫描件。',
    baseUrl: `${OLLAMA_BASE_URL}/v1`,
    apiKey: 'ollama',
    timeoutMs: 120_000,
  },
]

export interface LocalOcrInstallJob {
  state: 'idle' | 'running' | 'done' | 'error'
  presetId?: string
  progress: number
  detail: string
  error?: string
  updatedAt: number
}

export interface LocalOcrStatus {
  presets: Array<LocalOcrPreset & { installed: boolean }>
  ollamaOnline: boolean
  ollamaModels: string[]
  uvAvailable: boolean
  rapidOcrRunning: boolean
  job: LocalOcrInstallJob
}

const RAPID_OCR_SERVER_PY = `# -*- coding: utf-8 -*-
"""DSH Knowledge 本地极速 RapidOCR 服务（兼容 OpenAI Vision /v1/chat/completions）。"""
import argparse
import base64
import io
import re
from fastapi import FastAPI, Request
from PIL import Image
from rapidocr_onnxruntime import RapidOCR
import uvicorn

app = FastAPI()
ocr_engine = RapidOCR()

@app.get("/health")
def health():
    return {"ok": True, "engine": "rapidocr-onnxruntime"}

def _extract_image_bytes(messages):
    for msg in reversed(messages or []):
        content = msg.get("content")
        if isinstance(content, list):
            for part in content:
                if isinstance(part, dict) and part.get("type") == "image_url":
                    url = (part.get("image_url") or {}).get("url", "")
                    m = re.match(r"^data:[^;]+;base64,(.+)$", url, flags=re.S)
                    if m:
                        return base64.b64decode(m.group(1))
    return None

@app.post("/v1/chat/completions")
async def chat_completions(request: Request):
    body = await request.json()
    img_bytes = _extract_image_bytes(body.get("messages"))
    if not img_bytes:
        return {"choices": [{"message": {"role": "assistant", "content": ""}}]}
    img = Image.open(io.BytesIO(img_bytes)).convert("RGB")
    result, _ = ocr_engine(img)
    lines = [str(item[1]).strip() for item in (result or []) if len(item) >= 2 and str(item[1]).strip()]
    text = "\\n".join(lines)
    return {
        "id": "rapidocr-local",
        "object": "chat.completion",
        "model": body.get("model", "rapidocr-cpu"),
        "choices": [{"index": 0, "message": {"role": "assistant", "content": text}, "finish_reason": "stop"}],
    }

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=18432)
    args = parser.parse_args()
    uvicorn.run(app, host="127.0.0.1", port=args.port, log_level="warning")
`

async function checkCommand(cmd: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, args, { stdio: 'ignore', windowsHide: true })
      child.on('error', () => resolve(false))
      child.on('exit', (code) => resolve(code === 0))
    } catch {
      resolve(false)
    }
  })
}

async function fetchJsonWithTimeout<T>(url: string, timeoutMs = 1500): Promise<T | undefined> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: controller.signal })
    if (!res.ok) return undefined
    return await res.json() as T
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

export interface LocalOcrManagerOptions {
  dataDir: string
  taskStore?: TaskStore
  onConfigured: (patch: { enabled: boolean; baseUrl: string; model: string; apiKey: string; timeoutMs: number }) => Promise<void>
  log?: (message: string) => void
}

export class LocalOcrManager {
  private rapidProc: ChildProcess | undefined
  private job: LocalOcrInstallJob = { state: 'idle', progress: 0, detail: '', updatedAt: Date.now() }

  constructor(private readonly options: LocalOcrManagerOptions) {}

  async status(): Promise<LocalOcrStatus> {
    const [tagsResp, rapidHealth, uvAvailable] = await Promise.all([
      fetchJsonWithTimeout<{ models?: Array<{ name?: string }> }>(`${OLLAMA_BASE_URL}/api/tags`, 1500),
      fetchJsonWithTimeout<{ ok?: boolean }>(`http://127.0.0.1:${RAPID_OCR_PORT}/health`, 1000),
      checkCommand('uv', ['--version']),
    ])
    const ollamaOnline = tagsResp !== undefined
    const ollamaModels = Array.isArray(tagsResp?.models)
      ? tagsResp.models.map((m) => String(m?.name ?? '')).filter(Boolean)
      : []
    const rapidOcrRunning = Boolean(rapidHealth?.ok)

    const presets = LOCAL_OCR_PRESETS.map((p) => {
      const installed = p.engine === 'rapidocr'
        ? rapidOcrRunning
        : ollamaModels.some((m) => m === p.model || m === `${p.model}:latest` || m.startsWith(`${p.model}:`))
      return { ...p, installed }
    })

    return {
      presets,
      ollamaOnline,
      ollamaModels,
      uvAvailable,
      rapidOcrRunning,
      job: { ...this.job },
    }
  }

  /** 启动后台下载与自动配置任务（立即返回当前任务状态，前端轮询 /ocr-local/status 展示进度条）。 */
  startInstall(presetId: string): LocalOcrInstallJob {
    const preset = LOCAL_OCR_PRESETS.find((p) => p.id === presetId)
    if (!preset) {
      throw Object.assign(new Error(`未知的本地 OCR 模型预设：${presetId}`), { status: 400 })
    }
    if (this.job.state === 'running') {
      return { ...this.job }
    }
    this.job = {
      state: 'running',
      presetId: preset.id,
      progress: 0.05,
      detail: `准备安装并配置 ${preset.name}…`,
      updatedAt: Date.now(),
    }
    const task = this.options.taskStore?.create({ kind: 'ocr', title: `安装本地 OCR：${preset.name}` })
    void this.runInstall(preset, task?.id)
    return { ...this.job }
  }

  /** 若用户已配置 rapidocr-cpu 且服务未运行，插件启动时自动静默拉起。 */
  async ensureRapidOcrIfConfigured(currentModel: string, enabled: boolean): Promise<void> {
    if (!enabled || currentModel !== 'rapidocr-cpu') return
    const health = await fetchJsonWithTimeout<{ ok?: boolean }>(`http://127.0.0.1:${RAPID_OCR_PORT}/health`, 1000)
    if (health?.ok) return
    const uvOk = await checkCommand('uv', ['--version'])
    if (!uvOk) return
    try {
      await this.startRapidOcrServer(() => {})
      this.options.log?.('dsh-knowledge: 已自动恢复本地 RapidOCR 服务')
    } catch {
      /* fail-open */
    }
  }

  dispose(): void {
    if (this.rapidProc) {
      try { this.rapidProc.kill() } catch { /* ignore */ }
      this.rapidProc = undefined
    }
  }

  private updateJob(patch: Partial<LocalOcrInstallJob>, taskId?: string): void {
    this.job = { ...this.job, ...patch, updatedAt: Date.now() }
    if (taskId && this.options.taskStore) {
      const status = this.job.state === 'done' ? 'done' : this.job.state === 'error' ? 'failed' : 'running'
      this.options.taskStore.update(taskId, {
        status,
        progress: this.job.progress,
        detail: this.job.error ?? this.job.detail,
      })
    }
  }

  private async runInstall(preset: LocalOcrPreset, taskId?: string): Promise<void> {
    try {
      if (preset.engine === 'rapidocr') {
        await this.installRapidOcr(preset, taskId)
      } else {
        await this.installOllamaModel(preset, taskId)
      }
      this.updateJob({ progress: 0.96, detail: `正在自动写入 OCR 配置（${preset.model}）…` }, taskId)
      await this.options.onConfigured({
        enabled: true,
        baseUrl: preset.baseUrl,
        model: preset.model,
        apiKey: preset.apiKey,
        timeoutMs: preset.timeoutMs,
      })
      this.updateJob({
        state: 'done',
        progress: 1,
        detail: `已完成：${preset.name} 已就绪并自动启用！`,
      }, taskId)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.updateJob({
        state: 'error',
        detail: `安装失败：${message}`,
        error: message,
      }, taskId)
    }
  }

  private async installRapidOcr(preset: LocalOcrPreset, taskId?: string): Promise<void> {
    this.updateJob({ progress: 0.1, detail: '正在检测本机 uv 运行环境…' }, taskId)
    const uvOk = await checkCommand('uv', ['--version'])
    if (!uvOk) {
      throw new Error('未检测到 uv，请先安装 uv（https://docs.astral.sh/uv/）后重试')
    }
    await this.startRapidOcrServer((progress, detail) => {
      this.updateJob({ progress, detail }, taskId)
    })
    void preset
  }

  private async startRapidOcrServer(onProgress: (progress: number, detail: string) => void): Promise<void> {
    const existing = await fetchJsonWithTimeout<{ ok?: boolean }>(`http://127.0.0.1:${RAPID_OCR_PORT}/health`, 1000)
    if (existing?.ok) {
      onProgress(0.9, '本地 RapidOCR 服务已在运行')
      return
    }
    mkdirSync(this.options.dataDir, { recursive: true })
    const scriptPath = join(this.options.dataDir, 'local-rapidocr-server.py')
    writeFileSync(scriptPath, RAPID_OCR_SERVER_PY, 'utf8')
    onProgress(0.25, '正在通过 uv 下载 RapidOCR (ONNX) 轻量依赖并启动本地服务…')

    if (this.rapidProc) {
      try { this.rapidProc.kill() } catch { /* ignore */ }
      this.rapidProc = undefined
    }

    const child = spawn(
      'uv',
      [
        'run',
        '--with', 'rapidocr-onnxruntime',
        '--with', 'fastapi',
        '--with', 'uvicorn',
        '--with', 'pillow',
        scriptPath,
        '--port', String(RAPID_OCR_PORT),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    )
    this.rapidProc = child
    let stderrTail = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim()
      if (text) stderrTail = text.slice(-240)
    })
    child.on('exit', () => {
      if (this.rapidProc === child) this.rapidProc = undefined
    })

    const deadline = Date.now() + 180_000
    let step = 0.3
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`RapidOCR 服务启动失败（退出码 ${child.exitCode}）：${stderrTail || '请检查网络与 uv 环境'}`)
      }
      const health = await fetchJsonWithTimeout<{ ok?: boolean }>(`http://127.0.0.1:${RAPID_OCR_PORT}/health`, 1200)
      if (health?.ok) {
        onProgress(0.92, 'RapidOCR 本地服务已启动就绪')
        return
      }
      step = Math.min(0.88, step + 0.04)
      onProgress(step, '正在准备 RapidOCR ONNX 权重与启动服务（首次约 15–40 秒）…')
      await new Promise((r) => setTimeout(r, 1500))
    }
    throw new Error('等待 RapidOCR 本地服务启动超时，请检查网络连接后重试')
  }

  private async installOllamaModel(preset: LocalOcrPreset, taskId?: string): Promise<void> {
    this.updateJob({ progress: 0.08, detail: '正在检测本机 Ollama 服务…' }, taskId)
    let tags = await fetchJsonWithTimeout<{ models?: Array<{ name?: string }> }>(`${OLLAMA_BASE_URL}/api/tags`, 1500)
    if (!tags) {
      const hasOllama = await checkCommand('ollama', ['--version'])
      if (!hasOllama) {
        throw new Error('未检测到 Ollama。请先安装 Ollama（https://ollama.com/download），或改选「RapidOCR (纯 CPU)」免 Ollama 方案。')
      }
      this.updateJob({ progress: 0.12, detail: '检测到已安装 Ollama，正在尝试启动服务…' }, taskId)
      try {
        const proc = spawn('ollama', ['serve'], { detached: true, stdio: 'ignore', windowsHide: true })
        proc.unref()
      } catch { /* ignore */ }
      for (let i = 0; i < 6; i += 1) {
        await new Promise((r) => setTimeout(r, 1000))
        tags = await fetchJsonWithTimeout<{ models?: Array<{ name?: string }> }>(`${OLLAMA_BASE_URL}/api/tags`, 1200)
        if (tags) break
      }
      if (!tags) {
        throw new Error('Ollama 服务未响应（http://127.0.0.1:11434），请手动启动 Ollama 后重试')
      }
    }

    const installed = (tags.models ?? []).some((m) => {
      const name = String(m?.name ?? '')
      return name === preset.model || name === `${preset.model}:latest` || name.startsWith(`${preset.model}:`)
    })
    if (installed) {
      this.updateJob({ progress: 0.9, detail: `本机已存在 ${preset.model}，直接应用配置…` }, taskId)
      return
    }

    this.updateJob({ progress: 0.15, detail: `正在拉取 ${preset.model}（${preset.sizeLabel}）…` }, taskId)
    const response = await fetch(`${OLLAMA_BASE_URL}/api/pull`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: preset.model, stream: true }),
    })
    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => '')
      throw new Error(`Ollama 拉取失败（HTTP ${response.status}）：${text.slice(0, 200)}`)
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const evt = JSON.parse(trimmed) as { status?: string; total?: number; completed?: number; error?: string }
          if (evt.error) throw new Error(evt.error)
          const ratio = typeof evt.total === 'number' && evt.total > 0 && typeof evt.completed === 'number'
            ? Math.min(0.94, 0.15 + (evt.completed / evt.total) * 0.78)
            : this.job.progress
          const pct = typeof evt.total === 'number' && evt.total > 0 && typeof evt.completed === 'number'
            ? ` (${Math.round((evt.completed / evt.total) * 100)}%)`
            : ''
          this.updateJob({
            progress: ratio,
            detail: `${evt.status ?? '正在下载'}${pct}`,
          }, taskId)
        } catch (err) {
          if (err instanceof Error && !/JSON/.test(err.message)) throw err
        }
      }
    }
  }
}

