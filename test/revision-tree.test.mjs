import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalKnowledgeProvider } from '../lib/local-provider.js'
import { handleDocsHttp } from '../lib/documents/http.js'

test('FileRevisionTree: 仅记录人与 Agent 的修改，支持分支恢复与删除级联清理', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-revision-tree-test-'))
  const provider = new LocalKnowledgeProvider(join(dir, 'knowledge.sqlite'))
  try {
    const base = await provider.createKnowledgeBase({
      name: '会话文件',
      description: '测试',
      defaultTags: [],
      extractionInstructions: '',
      writebackPolicy: 'conservative',
    })
    // 1) 普通后台 create 不自动写修改树
    const doc = await provider.create({
      knowledgeBaseId: base.id,
      title: '架构方案',
      body: '# 方案 v1\n\n初始方案内容。',
      group: '会话产出/文档',
      type: 'fact',
      tags: [],
      scope: { kind: 'global' },
      confidence: 0.9,
    })
    assert.equal(provider.revisionTree.listByEntry(doc.id).length, 0)

    // 2) 人工通过 PUT /docs/:id/text 编辑保存 → 自动补齐基线 v1 + 记录人工 v2
    const putRes = await handleDocsHttp(
      { provider, llm: {} },
      'PUT',
      ['docs', doc.id, 'text'],
      async () => ({ body: '# 方案 v2\n\n人工修订后的方案。', expectedVersion: doc.version, summary: '人工修订结构' }),
    )
    assert.equal(putRes.status, 200)
    const nodesAfterEdit = provider.revisionTree.listByEntry(doc.id)
    assert.equal(nodesAfterEdit.length, 2)
    assert.equal(nodesAfterEdit[0].actor, 'human')
    assert.equal(nodesAfterEdit[1].actor, 'human')
    assert.equal(nodesAfterEdit[1].parentId, nodesAfterEdit[0].id)

    // 3) Agent 修改挂在 v2 下
    const agentNode = provider.revisionTree.record({
      entryId: doc.id,
      version: 3,
      actor: 'agent',
      action: 'edit',
      summary: 'Agent 补充性能数据',
      body: '# 方案 v3\n\nAgent 补充性能数据。',
    })
    assert.equal(agentNode.parentId, nodesAfterEdit[1].id)

    // 4) 从 v1 恢复 → 形成清晰的分叉树枝（parentId === v1.id）
    const restoreRes = await handleDocsHttp(
      { provider, llm: {} },
      'POST',
      ['docs', doc.id, 'revision-tree', 'restore'],
      async () => ({ nodeId: nodesAfterEdit[0].id }),
    )
    assert.equal(restoreRes.status, 200)
    const allNodes = provider.revisionTree.listByEntry(doc.id)
    assert.equal(allNodes.length, 4)
    const restored = allNodes[3]
    assert.equal(restored.action, 'restore')
    assert.equal(restored.parentId, nodesAfterEdit[0].id)

    // 5) 删除文档时自动级联清理修改树
    await provider.delete(doc.id)
    assert.equal(provider.revisionTree.listByEntry(doc.id).length, 0)
  } finally {
    await provider.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
