# DSH 检索评测

在仓库根目录运行。需要 Node.js 24.9+、Python 3.11+ 和已安装的项目依赖。默认关闭模型，使用隔离的 SQLite 副本执行真实的 `kb_search`。

```sh
npm ci
python -m pip install requests pyarrow
npm run eval:office:prepare
npm run eval:web
```

打开 [本地工作台](http://127.0.0.1:8765/)，选择已经准备好的数据集。办公数据准备命令会下载、校验并入库 QMSum、CUAD 和 FinanceBench，生成抽取式 Wiki。新增数据集后重启服务。其他数据集的准备命令如下。

- [QASPER](qasper-evaluation.md) 使用 `npm run eval:qasper:official`，按论文内的最佳人工证据标注计算 Evidence F1。普通 `eval:qasper` 是跨论文诊断。
- [DolphinBench](dolphinbench-evaluation.md) 使用 `npm run eval:dolphinbench`，按角色隔离历史消息，计算实际展示片段的消息召回。
- EnterpriseRAG-Bench Lite 需要先将[公开数据](https://huggingface.co/datasets/onyx-dot-app/EnterpriseRAG-Bench/tree/69916e31c68aa5963c00248fd7f0bc12d04fd235)的 `questions.parquet`、`documents.parquet` 和 `LICENSE` 放在 `.enterpriserag-cache/`。构建脚本校验文件哈希，提取 470 道有标注的题目和对应的 722 份文档。官方评分脚本需要 [Onyx 仓库](https://github.com/onyx-dot-app/EnterpriseRAG-Bench)及其 Python 依赖。

```sh
python -X utf8 test/benchmarks/build-enterpriserag-lite.py
npm run eval:enterprise
git clone https://github.com/onyx-dot-app/EnterpriseRAG-Bench.git .enterpriserag-cache/upstream
python -m pip install -r .enterpriserag-cache/upstream/requirements.txt
python -X utf8 test/benchmarks/score-enterpriserag.py .enterpriserag-results/retrieval-XXXXXX
```

把最后一行的目录换成检索命令输出的实际路径。工作台选用题量最大的已准备批次，题量相同时选最新批次。

## 查看结果

每题完成后追加一行到 `.benchmark-results/<运行ID>.jsonl`。同名 JSON 保存配置、检索代码指纹、题目范围和汇总统计。完成或停止后生成独立 HTML 图表。通过「评测记录」回看，使用「导出记录」将单次评测合并成一个 JSON。历史记录只包含当时已保存的字段，重测可补齐候选轨迹。

- `trace.analysis` 保存查询解析和类型过滤。原文初筛、Wiki、原文关键词、融合候选分别在 `providerHits`、`wiki`、`source`、`ranked`。候选分数、直接保留状态和最终排名可用于判断遗漏阶段。
- `trace.cutoff` 保存自适应截断原因和过线数。固定数量检索使用 `trace.limit`。最终引用、图谱关系和原始响应分别在 `trace.snapshot` 和 `trace.output` 中。空返回也记录候选和截断过程。
- `scoring` 包含命中、遗漏、额外结果和指标名称。QASPER 另存每份标注的分数及选中的标注序号，从 0 开始。文档任务先按文档 ID 去重。QMSum 限于对应会议，CUAD 限于对应合同，FinanceBench 仅检索标注页。
- 图表按整次运行统计得分分布、证据命中和检索延迟。空返回单列，QASPER 空预测匹配空标注时仍按官方规则得满分。P50 等分位取排序后向上取整的位置。

命令行评测将候选轨迹逐题写入 `search-traces.jsonl`，评分完成后输出 `charts.html`。EnterpriseRAG 的评分和图表由单独的评分命令生成。

导出的记录含题目、检索内容和标注。模型密钥只在请求中使用。启用模型改写会把题目发送给所配置的服务，生成答案还会发送检索片段。
