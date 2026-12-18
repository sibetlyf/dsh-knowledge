import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalKnowledgeProvider } from '../lib/local-provider.js'
import { TeamSyncManager } from '../lib/team-sync.js'

test('TeamSyncManager: 自动建立团队资料库、按用户名云盘双向同步与日/月/区间团队整理', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-team-sync-test-'))
  const dataDir = join(root, 'data')
  const cloudDir = join(root, 'onedrive')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(join(cloudDir, 'team-docs', 'alice', '项目方案'), { recursive: true })

  // 模拟团队成员 alice 放在云盘里的共享文档
  writeFileSync(
    join(cloudDir, 'team-docs', 'alice', '项目方案', 'Q4上线计划.md'),
    '# Q4 上线计划\n\n核心里程碑：12 月完成灰度发布与压测验收。',
    'utf8',
  )

  const provider = new LocalKnowledgeProvider(join(dataDir, 'knowledge.sqlite'))
  try {
    const myBase = await provider.createKnowledgeBase({
      name: '我的上传',
      description: '个人上传',
      defaultTags: [],
      extractionInstructions: '',
      writebackPolicy: 'conservative',
    })
    await provider.create({
      knowledgeBaseId: myBase.id,
      title: '性能优化笔记',
      body: '通过并发队列与缓存命中优化，延迟降低 60%。',
      group: '上传文件/技术',
      type: 'fact',
      tags: ['性能'],
      scope: { kind: 'global' },
      confidence: 0.9,
    })

    // 外链源文档（原件）：同步时必须直接上传原始源文档，而不是知识库包装文本
    const externalTxt = join(root, '系统架构原件.txt')
    const externalTxtBody = 'RAW-SOURCE-DOC-CONTENT: 架构设计原件，不应被加上知识库 frontmatter。'
    writeFileSync(externalTxt, externalTxtBody, 'utf8')
    await provider.linkSource({
      path: externalTxt,
      knowledgeBaseId: myBase.id,
      group: '上传文件/外链',
      title: '系统架构原件（知识库链接页）',
    })

    // 归档原件（PDF 链接条目）：同步时必须直接上传归档的原始 PDF 二进制，而非知识库里的 Markdown 摘要页
    const artifactsRoot = join(dataDir, 'artifacts')
    mkdirSync(join(artifactsRoot, 'blobs', 'ab'), { recursive: true })
    const pdfBytes = Buffer.from('%PDF-1.7\n%mock-original-pdf-binary-content\n', 'utf8')
    writeFileSync(join(artifactsRoot, 'blobs', 'ab', 'abcdef.pdf'), pdfBytes)
    const pdfEntry = await provider.create({
      knowledgeBaseId: myBase.id,
      title: '论文 · 测试原件',
      body: '> 数据库保存文件链接，完整内容保存在归档目录中。',
      group: '论文/AI',
      type: 'fact',
      tags: ['论文'],
      scope: { kind: 'global' },
      confidence: 0.9,
    })
    writeFileSync(join(artifactsRoot, 'index.json'), JSON.stringify({
      artifacts: {
        a1: {
          entryId: pdfEntry.id,
          blob: 'blobs/ab/abcdef.pdf',
          display: '2e46d547b035d7a5b67f0c2d-测试原件.pdf',
        },
      },
    }), 'utf8')

    const manager = new TeamSyncManager({
      dataDir,
      artifactsRoot,
      provider,
      logger: { info() {}, warn() {} },
    })

    // 1) 配置启用后自动创建「团队资料」知识库
    const status = await manager.updateSettings({
      enabled: true,
      provider: 'cloud-drive',
      userName: 'liyafeng',
      cloudDrivePath: cloudDir,
      targetFolder: 'team-docs',
      syncBaseIds: [myBase.id],
      autoSync: false,
      digestEnabled: false,
      digestBaseIds: [myBase.id],
    })
    assert.ok(status.teamBaseId, '启用配置后应自动创建团队资料库')
    const bases = await provider.listKnowledgeBases()
    assert.ok(bases.some(b => b.name === '团队资料'))

    // 2) 双向同步：推送本人文件到 <targetFolder>/liyafeng/，拉取 alice 的文件到「团队资料」
    const syncRes = await manager.syncNow('both')
    assert.equal(syncRes.ok, true)
    assert.equal(syncRes.pushedFiles, 3)
    assert.equal(syncRes.pulledCreated, 1)
    const exportedFile = join(cloudDir, 'team-docs', 'liyafeng', '我的上传', '上传文件', '技术', '性能优化笔记.md')
    assert.equal(existsSync(exportedFile), true)
    assert.match(readFileSync(exportedFile, 'utf8'), /author: "liyafeng"/)
    // 验证外链源文档上传的是原始源文档，而非知识库链接包装页
    const exportedTxt = join(cloudDir, 'team-docs', 'liyafeng', '我的上传', '上传文件', '外链', '系统架构原件.txt')
    assert.equal(existsSync(exportedTxt), true)
    assert.equal(readFileSync(exportedTxt, 'utf8'), externalTxtBody)
    // 验证归档原件条目上传的是原始 PDF 二进制（且自动剥离哈希前缀），而非知识库 Markdown 摘要页
    const exportedPdf = join(cloudDir, 'team-docs', 'liyafeng', '我的上传', '论文', 'AI', '测试原件.pdf')
    assert.equal(existsSync(exportedPdf), true)
    assert.deepEqual(readFileSync(exportedPdf), pdfBytes)

    // 3) 手动触发日整理与区间整理
    const today = new Date().toISOString().slice(0, 10)
    const dailyRes = await manager.runTeamDigest({
      mode: 'daily',
      date: today,
      baseIds: [status.teamBaseId, myBase.id],
    })
    assert.equal(dailyRes.ok, true)
    assert.ok(dailyRes.sourceDocs >= 2)
    assert.ok(dailyRes.entryId)

    const rangeRes = await manager.runTeamDigest({
      mode: 'range',
      startDate: today,
      endDate: today,
      baseIds: [status.teamBaseId, myBase.id],
    })
    assert.equal(rangeRes.ok, true)
    assert.ok(rangeRes.entryId)

    manager.dispose()
  } finally {
    await provider.close()
    rmSync(root, { recursive: true, force: true })
  }
})
