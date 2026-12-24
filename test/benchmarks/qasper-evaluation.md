# QASPER 无模型检索评测

在 Node.js 24.9+ 环境中安装仓库依赖后运行：

```bash
npm run eval:qasper
```

默认自动下载 AllenAI 发布的 QASPER v0.3 测试集（416 篇论文、1,451 个问题），构建隔离的本地 SQLite 知识库、执行 DSH Markdown 文本提取和章节解析、生成引用可追溯的抽取式 Wiki，然后逐题调用真正的 `kb_search`。不调用 LLM、embedding 或答案生成服务。

QASPER 已经提供论文的全文文本与章节结构，本脚本将它们序列化为 Markdown 交给 DSH 解析，因此本次评测不涵盖 PDF、OCR 或 Office 文档解析。

## 官方 QASPER 协议（推荐用于论文对照）

```bash
npm run eval:qasper:official
# 小规模验证
npm run eval:qasper:official -- --papers 5 --questions 15
```

该模式按原版 baseline 的 `full_text` 章节标题和段落建立语料，每篇论文独立划分知识库，向 kb_search 传入未经关键词改写的原始问题，只开放该题对应的论文。抽取式 Wiki 使用 DSH 的解析及校验接口，并保留源文在 chunk 边界处的原始字符。根据实际返回的证据片段偏移映射到原始标注允许的证据字符串，映射过程不使用答案或证据标签。页面摘要和紧凑引用不自动视作整篇证据。

Python 驱动直接运行官方 v0.3 下载包内未经修改的 `qasper_evaluator.py`，全量 test split 1,451 题逐题输出预测，包括空证据预测和不可回答题。默认模式保留图表证据标注，另用官方 `--text_evidence_only` 开关报告纯文本成绩；DSH 本实验没有图像输入。补充计算与最高 Evidence F1 标注对应的 Precision、Recall、完整命中率，并验证 F1 与官方 evaluator 完全一致。Answer F1 未测（预测答案字段为空）。

输出目录增加 `official-predictions.jsonl`、`official-gold.json`、原始 evaluator 和两个未经改写的评分 JSON。官方模式的 `report.json` 中 `statistics.officialEvaluatorVerified` 必须为 `true` 才表示官方执行完成。`npm run eval:qasper` 仍保留原先的全库诊断模式。

## 使用方法

```bash
# 默认测试集，使用无模型关键词查询与插件默认动态返回策略
npm run eval:qasper

# 先做小规模验证
npm run eval:qasper -- --papers 10 --questions 30

# 直接用自然语言问题作为 query（工具建议使用关键词）
npm run eval:qasper -- --query raw

# 使用问题及其已知论文标题构造关键词
npm run eval:qasper -- --query context

# 按原始章节分别入库，评估更细粒度的证据定位
npm run eval:qasper -- --unit section

# 原始资料对照组与固定返回数量
npm run eval:qasper -- --source-only --limit 5

# 训练集或开发集
npm run eval:qasper -- --split dev
```

Windows PowerShell 中可以用 `npm.cmd run eval:qasper -- --papers 10 --questions 30` 避免 PowerShell 的 npm 包装脚本吞掉参数。TypeScript 已编译为 `lib/` 时也可以直接执行 `python -X utf8 test/benchmarks/evaluate-qasper.py --papers 10 --questions 30`。

默认下载缓存为 `.qasper-cache/`，报告和隔离数据库保存在 `.qasper-results/qasper-<split>-<随机后缀>/`。可用 `--cache`、`--output` 更换目录。每次运行使用独立数据库，避免复用生产数据和历史测评结果。

## 用固定语料进行逐项回归

对比代码改动时可以复制一次完整 QASPER 评测生成的 `knowledge.sqlite`，保留所有文档和 Wiki 的稳定 ID，避免重新入库时随机 ID 改变同分排序。脚本会验证每条原文和 Wiki 均与语料匹配，然后运行指定问题。

```bash
npm run eval:qasper -- --existing-db .qasper-results/qasper-test-BASELINE/knowledge.sqlite --question-ids-file panel.json --label stage-name --output .qasper-results/fix-series
```

`panel.json` 是固定的 QASPER `question_id` 字符串数组。阶段报告记录源代码指纹、问题集合 SHA-256、语料 SHA-256 与完整逐题输出。通过 `--query-overrides queries.json` 可以在完全相同的检索版本和语料上替换查询字符串；该文件为 `{ "questionId": "query" }` 映射，可用于比较关键词构造器与外部 LLM 查询改写效果。评测进程本身始终不调用模型。

固定 200 题迭代、最终全量复测以及 10 题改写对照完成后，可生成统一的 JSON 和中文 Markdown 对照表：

```bash
node test/benchmarks/summarize-qasper-series.mjs --series .qasper-results/fix-series --baseline .qasper-results/qasper-test-BASELINE
```

可选运行 `python test/benchmarks/analyze-qasper-visible.py --series .qasper-results/fix-series --baseline .qasper-results/qasper-test-BASELINE`，基于实际摘要输出和证据片段的文字对齐，补充段落定位查准率、查全率与完整定位率。该指标按同一论文内的连续原文字词匹配定位段落，和完整高亮证据匹配分别报告。

逐项调整时已经反复观察固定面板，最终全量包含该面板；汇总脚本同时列出其余题目的结果，但它们不应被视为从未观察过的独立保留集。模型改写对照只测检索工具耗时，需另外记录模型生成时间才能报告端到端延迟。

## 输出物

- `report.md`：格式化评测报告，包含数据规模、查准率、查全率、完整召回率、延迟、Wiki 命中和评测限制。
- `report.json`：同一组汇总指标、源码提交、语料摘要 SHA-256、运行参数与样本数量。
- `queries.json`：每个问题的原始 query、返回引用、目标论文排名、证据指标与耗时。
- `queries.partial.json`：运行期间每 100 道问题保存一次进度。
- `knowledge.sqlite` 及旁侧文档：本次实验独立的 DSH 数据，可用于复查实际检索引用快照。

## 计分口径

论文级指标使用 QASPER 已知目标论文作为标签。跨论文相关性没有完整人工标注，因此这些分数衡量目标论文定位。

文本证据指标使用 QASPER 标注的完整段落和章节标题。对于返回引用，通过其可读取正文确定可覆盖的证据，包含正文中不相关的段落并纳入 Precision 分母。多份标注取最高 F1 的参考集合，计算其 Precision、Recall、F1 与完整召回。图表标注不用于本文本检索测试。另报告实际工具输出摘要中完整出现的高亮证据比例。

Wiki 使用相同的 DSH 章节解析、草稿校验及 WikiStore 落库接口，通过无模型抽取式生成器保留原文和 chunk 引用。原生 LLM Wiki 编译、实体抽取以及问答生成质量未参与本测试。生成的 Wiki 页按最多 180 页划分知识库，使真实 `kb_search` 能扫描全部页面。

新版 `kb_search` 在详细结果中返回多个带 `readId`、Unicode 码点偏移和章节标题的原文证据片段，`kb_read` 支持传入返回的 `offset` 继续读取对应正文范围。可见标注证据召回率直接从工具输出文本计算，用于衡量这项定位能力。
