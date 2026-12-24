"""Score every retrieval, including empty results, using Onyx's original evaluator."""
import argparse
import json
import math
from pathlib import Path
import subprocess
import sys
from web.report import cli_report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run", type=Path)
    parser.add_argument("--upstream", type=Path, default=Path(".enterpriserag-cache/upstream"))
    args = parser.parse_args()
    run = args.run.resolve()
    upstream = args.upstream.resolve()
    sys.path.insert(0, str(upstream))
    from src.scripts.answer_evaluation.metrics_based_eval import score_answer, compute_stats_for_group
    from src.utils.eval_utils import load_questions, load_answers

    config = json.loads((run / "run.json").read_text(encoding="utf-8"))
    dataset = Path(config["dataset"])
    gold = load_questions(str(dataset / "questions.jsonl"))
    predictions = load_answers(str(run / "predictions.jsonl"))
    traces = json.loads((run / "traces.json").read_text(encoding="utf-8"))
    if len(predictions) != len(gold) or len(traces) != len(gold) or {p["question_id"] for p in predictions} != set(gold):
        raise ValueError("Incomplete or duplicate predictions")
    rows = []
    official_rows = {}
    for p, trace in zip(predictions, traces):
        q = gold[p["question_id"]]
        ids = p["document_ids"]
        if trace["question_id"] != q["question_id"] or trace["question"] != q["question"] or trace["document_ids"] != ids:
            raise ValueError("Trace mismatch")
        if len(ids) > 10 or len(set(ids)) != len(ids) or p.get("answer"):
            raise ValueError("Expected up to ten distinct IDs and no generated answer")
        score = score_answer(p, q, q)
        official_rows[q["question_id"]] = score
        expected = set(q["expected_doc_ids"])
        hits = expected.intersection(ids)
        if score["document_recall_pct"] != round(100 * len(hits) / len(expected), 2):
            raise ValueError("Official recall mismatch")
        rows.append({**trace, "question_type": q["question_type"], "expected_doc_ids": q["expected_doc_ids"],
                     "document_recall_pct": score["document_recall_pct"], "missing_ids": sorted(expected - hits),
                     "invalid_extra_docs": score["invalid_extra_docs"]})
    def aggregate(group):
        official = compute_stats_for_group([official_rows[r["question_id"]] for r in group])
        latency = sorted(r["latencyMs"] for r in group)
        return {"tasks": len(group), "recall_pct": official["average_recall_pct"],
                "average_invalid_extra_docs": official["average_invalid_extra_docs"],
                "empty": sum(not r["document_ids"] for r in group),
                "complete": sum(not r["missing_ids"] for r in group),
                "partial": sum(0 < r["document_recall_pct"] < 100 for r in group),
                "hit": sum(r["document_recall_pct"] > 0 for r in group),
                "p50_ms": round(latency[math.ceil(len(group) * .5) - 1], 2),
                "p95_ms": round(latency[math.ceil(len(group) * .95) - 1], 2)}
    groups = {"all": aggregate(rows)}
    for kind in dict.fromkeys(r["question_type"] for r in rows):
        groups[kind] = aggregate([r for r in rows if r["question_type"] == kind])
    revision = subprocess.check_output(["git", "-C", str(upstream), "rev-parse", "HEAD"], text=True).strip()
    report = {"run": config, "official_evaluator_commit": revision, "correction": False, "metrics": groups}
    (run / "scores.json").write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")
    (run / "report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    lines = ["# EnterpriseRAG-Bench Lite · DSH 文档检索", "",
             f"语料版本 `{config['revision']}`，官方评分代码 `{revision}`。共 {config['documents']} 份原文和 {config['wikiPages']} 页抽取式 Wiki。", "",
             "原始问题直接传给 kb_search，full 模式固定 limit=10，按原始文档 ID 去重。逐题调用官方 score_answer，再用 compute_stats_for_group 汇总。空返回按 0 分计入。使用发布版标注，关闭模型修订。", "",
             "| 类型 | 题数 | Recall@10 | 找齐 | 部分命中 | 空返回 | P50 ms | P95 ms |",
             "|---|---:|---:|---:|---:|---:|---:|---:|"]
    for kind, g in groups.items():
        lines.append(f"| {kind} | {g['tasks']} | {g['recall_pct']:.2f}% | {g['complete']} | {g['partial']} | {g['empty']} | {g['p50_ms']:.2f} | {g['p95_ms']:.2f} |")
    lines.extend(["", "本次只测文档检索。未生成答案，未测回答正确性、事实完整性或综合分。官方函数的额外文档计数仅按固定标注计算，未经过模型复核。", "",
                  "轻量语料仅含标注文档，不能和 511,962 份文档的全库成绩直接排名。", "",
                  "[逐题评分](scores.json) · [提交格式预测](predictions.jsonl) · [检索追踪](traces.json) · [ID 映射](mapping.json)", ""])
    (run / "report.md").write_text("\n".join(lines), encoding="utf-8")
    cli_report(run, "enterprise")
    print(json.dumps(groups, indent=2))


if __name__ == "__main__":
    main()
