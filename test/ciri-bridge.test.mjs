import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { LocalKnowledgeProvider } from '../lib/local-provider.js'
import { WikiSkillService } from '../lib/wiki/service.js'
import { parseWikiDraft } from '../lib/wiki/compile.js'
import {
  CIRI_DIGEST_REL_PATH,
  CiriBridgeManager,
  scanCiriBrainFiles,
} from '../lib/ciri-bridge.js'

test('CiriBridgeManager: 只读镜像同步、变更追踪、删除归档与安全导出摘要', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-ciri-bridge-test-'))
  const brainDir = join(workDir, 'ciri-brain')
  const dataDir = join(workDir, 'knowledge-data')
  mkdirSync(join(brainDir, 'memory', 'areas', 'work', 'references'), { recursive: true })
  mkdirSync(dataDir, { recursive: true })

  writeFileSync(join(brainDir, 'persona.md'), '# 助理人设\n\n我是 Ciri，简洁直接。', 'utf8')
  writeFileSync(join(brainDir, 'profile.md'), '# 用户画像\n\n<!-- dsh-ciri:startup-context -->\n偏好中文交流。', 'utf8')
  writeFileSync(
    join(brainDir, 'memory', 'contacts.md'),
    '---\nname: 常用联系人\ndescription: 团队与外部联系人清单\n---\n\n- 张三：研发负责人\n',
    'utf8',
  )
  writeFileSync(
    join(brainDir, 'memory', 'areas', 'work', 'project.md'),
    '---\nname: 知识库项目\ndescription: DSH 知识库演进记录\n---\n\n核心目标是打造个人 AI 大脑。',
    'utf8',
  )
  // references/ 和导出的摘要文件必须被跳过
  writeFileSync(join(brainDir, 'memory', 'areas', 'work', 'references', 'ignore.md'), '# 附件忽略', 'utf8')
  writeFileSync(join(brainDir, 'memory', 'areas', 'knowledge-digest.md'), '# 旧摘要应跳过', 'utf8')

  const scanned = scanCiriBrainFiles(brainDir)
  assert.equal(scanned.length, 4)
  assert.deepEqual(
    scanned.map(f => f.relPath).sort(),
    ['memory/areas/work/project.md', 'memory/contacts.md', 'persona.md', 'profile.md'],
  )

  const provider = new LocalKnowledgeProvider(join(dataDir, 'knowledge.sqlite'))
  try {
    // 准备一个普通业务知识库用于测试摘要导出
    const techBase = await provider.createKnowledgeBase({
      name: '技术论文',
      description: 'AI 论文与调研笔记',
      defaultTags: [],
      extractionInstructions: '',
      writebackPolicy: 'conservative',
    })
    const rawDb = new DatabaseSync(join(dataDir, 'knowledge.sqlite'))
    try {
      const wikiSvc = new WikiSkillService(rawDb)
      const draft = parseWikiDraft(`---
title: Classifier-Free Guidance
summary: 扩散模型无分类器条件引导技术
links: []
---
## 原理
无分类器条件引导核心机制。
`).draft
      wikiSvc.wiki.upsertPage({ draft, kbId: techBase.id, status: 'done', issues: [], pipelineVersion: 1, promptHash: 'test' })
    } finally {
      rawDb.close()
    }

    const bridge = new CiriBridgeManager({
      dataDir,
      provider,
      logger: { info() {}, warn() {} },
    })
    bridge.updateSettings({ brainDir, autoSync: false, exportDigestToCiri: true })

    // 1) 首次全量同步 + 导出摘要
    const first = await bridge.syncNow()
    assert.equal(first.ok, true)
    assert.equal(first.created, 4)
    assert.equal(first.updated, 0)
    assert.equal(first.digestExported, true)

    const digestFile = join(brainDir, ...CIRI_DIGEST_REL_PATH.split('/'))
    const digestText = readFileSync(digestFile, 'utf8')
    assert.match(digestText, /^---\nname: 深度知识库与 Wiki 摘要/m)
    assert.match(digestText, /技术论文/)
    assert.match(digestText, /Classifier-Free Guidance/)
    // 确认未改动原 persona.md
    assert.equal(readFileSync(join(brainDir, 'persona.md'), 'utf8'), '# 助理人设\n\n我是 Ciri，简洁直接。')

    // 2) 再次同步：全部未变更
    const second = await bridge.syncNow()
    assert.equal(second.created, 0)
    assert.equal(second.updated, 0)
    assert.equal(second.unchanged, 4)

    // 3) 修改一个文件、删除一个文件
    writeFileSync(join(brainDir, 'memory', 'contacts.md'), '---\nname: 常用联系人\ndescription: 已更新\n---\n\n- 李四：架构师\n', 'utf8')
    unlinkSync(join(brainDir, 'memory', 'areas', 'work', 'project.md'))
    const third = await bridge.syncNow()
    assert.equal(third.updated, 1)
    assert.equal(third.archived, 1)
    assert.equal(third.unchanged, 2)

    // 4) 检查 Capability Skill 生成与配置片段
    const status = bridge.status()
    const skillText = readFileSync(status.skillFilePath, 'utf8')
    assert.match(skillText, /name: knowledge-base/)
    assert.match(status.skillCapabilitiesYaml, /suppressPromptSections: \[dsh-knowledge:mounts\]/)
    bridge.dispose()
  } finally {
    await provider.close()
    rmSync(workDir, { recursive: true, force: true })
  }
})
