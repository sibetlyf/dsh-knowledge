import test from 'node:test'
import assert from 'node:assert/strict'
import { passesTermCooccurrence, searchWikiPages } from '../lib/wiki/search.js'

test('searchWikiPages: 过滤只撞单个年份/单点无关词的噪音日报，仅召回真正相关文档', () => {
  const pages = [
    {
      slug: '中国移动梧桐鸿鹄实习方案-2024',
      kbId: 'daily',
      title: '中国移动「梧桐·鸿鹄」实习方案（2024）',
      summary: '记录中国移动「梧桐·鸿鹄」项目的 2024 年暑期安排、评分规则和校招权益。',
      contentMd: '中国移动实习生招聘方案，包含暑期实习、转正考核与导师培养。',
      status: 'done',
    },
    {
      slug: '每日整理-2026-12-13',
      kbId: 'daily',
      title: '每日整理 · 2026-12-13',
      summary: '记录知识库文件管理、PDF 与 Office 解析、Defuddle 采集和制品索引迁移的进展。',
      contentMd: '2026-12-13 修复 PDF 预览和 Defuddle 抓取。',
      status: 'done',
    },
    {
      slug: '每日整理-2026-12-16',
      kbId: 'daily',
      title: '每日整理 · 2026-12-16',
      summary: '汇总 DSH 维护与故障修复、推理方法资料、中国移动实习方案及会议录制自检。',
      contentMd: '2026-12-16 DSH 日常开发与测试。',
      status: 'done',
    },
  ]

  const query = '中国移动 股票 2026 本月 财报 股息 估值'
  // 库里没有任何股票/财报/股息/估值资料时，不应把 2026 日报或实习方案拿来凑数
  const hitsWhenAbsent = searchWikiPages(pages, query, 5)
  assert.equal(hitsWhenAbsent.length, 0)

  // 加入一篇真正相关的中国移动财报估值页后，应精准命中该页，仍排除无关日报
  const withRelevant = [
    ...pages,
    {
      slug: '中国移动-2026-财报与股息估值',
      kbId: 'mine',
      title: '中国移动 2026 财报与股息估值分析',
      summary: '分析中国移动股票 2026 年财报净利润、股息率与 PE 估值水平。',
      contentMd: '中国移动股票股息率约 6.5%，2026 财报稳健增长，当前估值处于合理区间。',
      status: 'done',
    },
  ]
  const hitsWhenPresent = searchWikiPages(withRelevant, query, 5)
  assert.equal(hitsWhenPresent.length, 1)
  assert.equal(hitsWhenPresent[0].slug, '中国移动-2026-财报与股息估值')

  // 单实质词查询仍正常放行
  assert.equal(passesTermCooccurrence('中国移动 实习', '中国移动实习生招聘方案'), true)
  assert.equal(passesTermCooccurrence('2026 财报', '2026-12-13 DSH 日报'), false)
})
