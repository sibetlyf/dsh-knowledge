import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalKnowledgeProvider } from '../lib/local-provider.js'
import {
  ExternalConnectorNotReadyError,
  ExternalDocConnectorManager,
  matchExternalDocUrl,
} from '../lib/connectors.js'

test('matchExternalDocUrl: 准确按域名路由 4 大外部文档平台', () => {
  const qq = matchExternalDocUrl('https://docs.qq.com/doc/DQW1234567890')
  assert.equal(qq?.provider, 'tencent-docs')
  assert.equal(qq?.targetGroup, '外部文档/腾讯文档')
  assert.equal(qq?.remoteId, 'DQW1234567890')

  const feishu = matchExternalDocUrl('https://demo.feishu.cn/docx/doxcnABCDEF1234')
  assert.equal(feishu?.provider, 'feishu')
  assert.equal(feishu?.targetGroup, '外部文档/飞书文档')
  assert.equal(feishu?.remoteId, 'doxcnABCDEF1234')

  const notion = matchExternalDocUrl('https://www.notion.so/team/Roadmap-0123456789abcdef0123456789abcdef')
  assert.equal(notion?.provider, 'notion')
  assert.equal(notion?.targetGroup, '外部文档/Notion')
  assert.equal(notion?.remoteId, '0123456789abcdef0123456789abcdef')

  const wps = matchExternalDocUrl('https://www.kdocs.cn/l/ch123456789')
  assert.equal(wps?.provider, 'wps')
  assert.equal(wps?.targetGroup, '外部文档/金山文档')
  assert.equal(wps?.remoteId, 'ch123456789')

  assert.equal(matchExternalDocUrl('https://example.com/blog/post'), undefined)
})

test('ExternalDocConnectorManager: MCP/CLI 导入、保留远端元数据、去重更新与未就绪引导', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-connectors-test-'))
  const provider = new LocalKnowledgeProvider(join(root, 'knowledge.sqlite'))
  let notionVersion = 1
  try {
    const runtime = {
      get(key) {
        if (key !== 'tools') return undefined
        return {
          schemas() {
            return [
              { name: 'mcp__notion__fetch_page', parameters: { properties: { page_id: { type: 'string' } } } },
            ]
          },
          async execute({ name, arguments: args }) {
            assert.equal(name, 'mcp__notion__fetch_page')
            assert.equal(args.page_id, '0123456789abcdef0123456789abcdef')
            return {
              value: {
                title: '产品路线图',
                markdown: notionVersion === 1 ? '# 产品路线图\n\nV1 需求列表。' : '# 产品路线图\n\nV2 已补充里程碑。',
                last_edited_time: notionVersion === 1 ? '2026-12-18T08:00:00Z' : '2026-12-18T10:30:00Z',
              },
            }
          },
        }
      },
    }

    const manager = new ExternalDocConnectorManager({
      runtime,
      provider,
      profileDir: join(root, 'empty-profile'),
      execCli: async (bin, args) => {
        if (bin === 'lark-cli' && args[0] === '--version') return { stdout: 'lark-cli 1.0.0', stderr: '' }
        if (bin === 'lark-cli' && args[0] === 'docs') {
          return { stdout: '# 飞书架构设计\n\n核心模块说明。', stderr: '' }
        }
        throw new Error('unexpected cli')
      },
    })

    // 1) 状态检测：Notion(MCP) 与飞书(CLI) 就绪，腾讯文档/金山文档未安装
    const statuses = await manager.getStatuses()
    assert.equal(statuses.find(s => s.id === 'notion')?.status, 'ready')
    assert.equal(statuses.find(s => s.id === 'feishu')?.status, 'ready')
    assert.equal(statuses.find(s => s.id === 'tencent-docs')?.status, 'not_installed')
    assert.equal(statuses.find(s => s.id === 'wps')?.status, 'not_installed')

    // 2) 导入 Notion 链接 → 归入「我的上传 / 外部文档 / Notion」，保留远端元数据
    const notionUrl = 'https://www.notion.so/team/Roadmap-0123456789abcdef0123456789abcdef'
    const first = await manager.importFromUrl(notionUrl)
    assert.equal(first.action, 'created')
    assert.equal(first.group, '外部文档/Notion')
    assert.equal(first.remoteSource.remoteUrl, notionUrl)
    assert.equal(first.remoteSource.remoteId, '0123456789abcdef0123456789abcdef')
    assert.equal(first.remoteSource.remoteUpdatedAt, '2026-12-18T08:00:00Z')

    // 3) 立即拉取更新 → 原条目就地更新、不重复建文档
    notionVersion = 2
    const synced = await manager.syncEntry(first.entryId)
    assert.equal(synced.action, 'updated')
    assert.equal(synced.entryId, first.entryId)
    assert.equal(synced.remoteSource.remoteUpdatedAt, '2026-12-18T10:30:00Z')
    const updatedEntry = await provider.get(first.entryId)
    assert.match(updatedEntry?.body ?? '', /V2 已补充里程碑/)

    // 4) 飞书链接走 lark-cli 导入
    const feishuRes = await manager.importFromUrl('https://demo.feishu.cn/docx/doxcnXYZ999')
    assert.equal(feishuRes.action, 'created')
    assert.equal(feishuRes.group, '外部文档/飞书文档')
    assert.equal(feishuRes.title, '飞书架构设计')

    // 5) 未安装的腾讯文档抛出 ExternalConnectorNotReadyError 并带引导信息
    await assert.rejects(
      () => manager.importFromUrl('https://docs.qq.com/doc/DQW999999'),
      (err) => err instanceof ExternalConnectorNotReadyError && err.connector.id === 'tencent-docs',
    )
  } finally {
    await provider.close()
    rmSync(root, { recursive: true, force: true })
  }
})
