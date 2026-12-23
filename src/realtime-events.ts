/**
 * 资料库全局 SSE 实时事件推送总线（GET /events）：
 * - 覆盖上传/解析进度（doc.created / doc.progress）、编辑/归档/移动/删除（doc.updated）、
 *   引用/访问更新（doc.cited）、目录与标签变更（folder.updated / tag.updated）及 Wiki 编译状态（wiki.updated）。
 * - 零外部依赖，自带 25 秒心跳保活与断连自动清理。
 */
import type { ServerResponse } from 'node:http'

export type KnowledgeEventType =
  | 'connected'
  | 'doc.created'
  | 'doc.progress'
  | 'doc.updated'
  | 'doc.deleted'
  | 'doc.cited'
  | 'folder.updated'
  | 'tag.updated'
  | 'wiki.updated'

export interface KnowledgeEvent {
  id: number
  type: KnowledgeEventType
  timestamp: string
  payload: Record<string, unknown>
}

export class KnowledgeEventBus {
  private readonly clients = new Set<ServerResponse>()
  private nextId = 1
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined

  /** 订阅 SSE 实时事件流，返回取消订阅清理函数。 */
  subscribe(res: ServerResponse): () => void {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write(`: ok\n\n`)
    this.clients.add(res)
    this.ensureHeartbeat()
    this.writeEvent(res, {
      id: this.nextId++,
      type: 'connected',
      timestamp: new Date().toISOString(),
      payload: { clients: this.clients.size },
    })

    const cleanup = () => {
      this.clients.delete(res)
      if (this.clients.size === 0 && this.heartbeatTimer !== undefined) {
        clearInterval(this.heartbeatTimer)
        this.heartbeatTimer = undefined
      }
    }
    res.on('close', cleanup)
    res.on('error', cleanup)
    return cleanup
  }

  /** 向所有已连接客户端广播实时事件。 */
  publish(type: KnowledgeEventType, payload: Record<string, unknown> = {}): KnowledgeEvent {
    const event: KnowledgeEvent = {
      id: this.nextId++,
      type,
      timestamp: new Date().toISOString(),
      payload,
    }
    for (const res of [...this.clients]) {
      this.writeEvent(res, event)
    }
    return event
  }

  /** 当前在线订阅数。 */
  clientCount(): number {
    return this.clients.size
  }

  /** 插件停机时关闭所有 SSE 连接。 */
  closeAll(): void {
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }
    for (const res of [...this.clients]) {
      try { res.end() } catch {}
    }
    this.clients.clear()
  }

  private writeEvent(res: ServerResponse, event: KnowledgeEvent): void {
    try {
      res.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    } catch {
      this.clients.delete(res)
    }
  }

  private ensureHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) return
    this.heartbeatTimer = setInterval(() => {
      for (const res of [...this.clients]) {
        try {
          res.write(`: ping ${Date.now()}\n\n`)
        } catch {
          this.clients.delete(res)
        }
      }
    }, 25_000)
    this.heartbeatTimer.unref?.()
  }
}
