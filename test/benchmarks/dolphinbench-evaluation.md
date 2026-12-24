# DolphinBench 无 LLM 历史消息检索评测

DolphinBench 官方任务需要 Agent 根据历史记忆操作模拟应用，并以执行结果、成本和延迟计分。本脚本使用发布数据的人工标注测量 DSH `kb_search` 历史消息检索效果，属于检索诊断。

```bash
python -m pip install pyarrow requests
npm run eval:dolphinbench
# 小规模验证
npm run eval:dolphinbench -- --persona morgan --questions 10
# 原文检索对照
npm run eval:dolphinbench -- --source-only
# 在相同的原文和 Wiki ID 上重放无模型关键词查询
npm run eval:dolphinbench -- --query keywords --existing-run .dolphinbench-results/dolphinbench-RAW
```

自动下载 [DolphinBench](https://huggingface.co/datasets/mem0ai/dolphinbench) 的固定修订版 `bd8e5981a7c7f69da4736eac9a6c8ffe00ad24f1`，总计 13,539 条历史消息、1,058 条事实标注和 600 项任务。Parquet 和转换后的检索数据缓存到 `.dolphinbench-cache/`，各次隔离运行输出 `.dolphinbench-results/`。支持 `--cache`、`--output`、`--persona`、`--questions`（每角色任务数）和 `--limit`（固定全文返回数量，最大 10）。

三个角色分别建立隔离数据库，每周的历史消息按时间顺序组成文档，超过 45,000 字符时拆分，随后使用 DSH Markdown 解析、原文入库、章节切分与引用可追溯的抽取式 Wiki。每项任务仅将原始请求交给真实 `kb_search`。事实描述、标注答案、任务 grading、模拟应用状态均不参与构建索引和查询。

关键词对照模式从任务原文中提取最多三个在该角色历史语料出现的低文档频率词，排除常见停用词，不调用模型，也不查看标注事实或证据。`--existing-run` 复制并验证上一轮冻结数据库，保留所有原文和 Wiki ID，使同分排名更适合对比。

标注过程以任务 `required_fact_ids` 关联事实的 `source_message_ids`，形成该任务的金标准消息集合。完整引用中可读取的原始消息组成 reachable 集合；实际展示的证据片段通过源文偏移定位消息 ID，组成 visible 集合。两个集合分别计算宏平均查准率、查全率、F1 和全部标注证据命中率；事实召回率要求某事实的所有标注源消息都被找到。另记录前 10 个引用的可读证据表现、查询延迟 P50/P95、入库耗时和逐题快照。

不执行模拟应用，不调用 LLM，不能据此计算官方 DolphinBench 的任务完成率或 Agent 成本。详见 [官方 benchmark](https://github.com/mem0ai/dolphinbench)。
