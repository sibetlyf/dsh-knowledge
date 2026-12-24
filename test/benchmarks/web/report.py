"""Aggregate retrieval results and render an offline report without external assets."""
import json
import math
from pathlib import Path
import sys


def charts(entries):
    times = sorted(e["ms"] for e in entries)
    scores = [e["score"] for e in entries]
    bins = [0] * 5
    for score in scores:
        bins[min(4, int(score * 5))] += 1
    return dict(size=len(entries), mean=sum(scores) / len(scores), scores=bins,
                hits=[sum(e["hit"] == e["total"] and e["hit"] > 0 and bool(e["refs"]) for e in entries),
                      sum(0 < e["hit"] < e["total"] and bool(e["refs"]) for e in entries),
                      sum(not e["hit"] and bool(e["refs"]) for e in entries),
                      sum(not e["refs"] for e in entries)],
                latency=[times[math.ceil(len(times) * p) - 1] for p in (.5, .9, .95, .99, 1)])


def write_charts(path, metric, report):
    def plot(title, labels, values, unit):
        bars = []
        for label, value in zip(labels, values):
            width = 100 * value / max(1, *values)
            bars.append(f'<div><span>{label}</span><i style="width:{width:.3f}%"></i><b>{value:.0f} {unit}</b></div>')
        return f"<section><h2>{title}</h2>{''.join(bars)}</section>"

    page = f"""<!DOCTYPE html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>DSH 检索评测</title><style>
body{{font:14px system-ui,sans-serif;color:#1d2c3e;background:#f3f6f8;margin:30px auto;max-width:800px;padding:0 16px}}
section{{background:white;border-radius:12px;padding:16px 24px;margin:18px 0}}
h2{{font-size:16px}}div{{display:grid;grid-template-columns:76px 1fr 82px;align-items:center;margin:12px 0}}
i{{height:12px;background:#087767;border-radius:4px}}b{{text-align:right}}
</style><h1>{metric} {report['mean']:.2%}</h1><p>共 {report['size']} 题</p>
{plot('得分分布', ['0–&lt;20%', '20–&lt;40%', '40–&lt;60%', '60–&lt;80%', '80–100%'], report['scores'], '题')}
{plot('证据命中情况', ['完整命中', '部分命中', '未命中', '空返回'], report['hits'], '题')}
{plot('检索延迟', ['P50', 'P90', 'P95', 'P99', '最大值'], report['latency'], 'ms')}
</html>"""
    path.write_text(page, encoding="utf-8")


def cli_report(folder, kind):
    entries = []
    if kind == "enterprise":
        metric = "Recall@10"
        for row in json.loads((folder / "scores.json").read_text(encoding="utf-8")):
            gold = set(row["expected_doc_ids"])
            entries.append(dict(score=row["document_recall_pct"] / 100, ms=row["latencyMs"], refs=row["returned"],
                                hit=len(gold.intersection(row["document_ids"])), total=len(gold)))
    else:
        metric = "Evidence F1" if kind == "qasper" else "可见消息召回率"
        for row in json.loads((folder / "queries.json").read_text(encoding="utf-8")):
            if kind == "qasper" and "officialAll" not in row and not row["evidenceScorable"]:
                continue
            result = row.get("officialAll", row.get("evidence")) if kind == "qasper" else row["visible"]
            entries.append(dict(score=result["f1" if kind == "qasper" else "recall"], ms=row["latencyMs"],
                                refs=row["returned"], hit=result["correct"], total=result["gold"]))
    if entries:
        write_charts(folder / "charts.html", metric, charts(entries))


if __name__ == "__main__":
    cli_report(Path(sys.argv[1]), sys.argv[2])
