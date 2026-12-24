"""Score the evidence paragraphs actually localized by displayed kb_search excerpts.

No LLM or relevance annotation is used during alignment. A fragment is mapped
within its known source paper by complete normalized text containment or at
least two shared consecutive eight-word shingles. Unmapped displayed fragments
are counted as false-positive predictions. This is a paragraph-localization
diagnostic; exact displayed highlighted-evidence recall remains a separate metric.
"""

import argparse
import hashlib
import json
import re
import sqlite3
import statistics
import tarfile
import unicodedata
from collections import defaultdict, Counter
from functools import lru_cache
from pathlib import Path


def normalize(text):
    return " ".join(unicodedata.normalize("NFC", str(text or "")).lower().split())


def evidence_id(paper_id, text):
    return f"{paper_id}:{hashlib.sha256(normalize(text).encode()).hexdigest()}"


def shingles(text):
    words = re.findall(r"\w+(?:[-_]\w+)*", text, flags=re.UNICODE)
    return set(zip(*(words[i:] for i in range(8)))) if len(words) >= 8 else set()


def scores(prediction, gold):
    common = len(prediction & gold)
    precision = common / len(prediction) if prediction else 0
    recall = common / len(gold) if gold else 0
    f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0
    return {"precision": precision, "recall": recall, "f1": f1, "complete": int(recall == 1)}


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--series", default=".qasper-results/fix-series", type=Path)
    parser.add_argument("--baseline", default=".qasper-results/qasper-test-Zxu627", type=Path)
    parser.add_argument("--archive", default=".qasper-cache/qasper-test-and-evaluator-v0.3.tgz", type=Path)
    options = parser.parse_args()
    panel = set(read_json(options.series / "panel-200.json"))
    with tarfile.open(options.archive) as archive:
        dataset = json.load(archive.extractfile("qasper-test-v0.3.json"))

    # Resolve the original identifiers using actual Wiki slugs and exact source titles.
    connection = sqlite3.connect(f"file:{(options.baseline / 'knowledge.sqlite').resolve().as_posix()}?mode=ro", uri=True)
    wiki_titles = dict(connection.execute("select slug,title from wiki_pages"))
    source_titles = defaultdict(list)
    for source_id, title in connection.execute("select id,title from knowledge_entries"):
        source_titles[title].append(source_id)
    connection.close()
    source_to_paper = {}
    for paper_id in dataset:
        for index in range(len(dataset[paper_id]["full_text"]) + 2):
            slug = "qasper-" + hashlib.sha256(f"{paper_id}:{index}".encode()).hexdigest()[:24]
            if slug not in wiki_titles:
                break
            title = wiki_titles[slug]
            if len(source_titles[title]) != 1:
                raise ValueError(f"Ambiguous corpus source title: {title}")
            source_to_paper[f"wiki:{slug}"] = paper_id
            source_to_paper[source_titles[title][0]] = paper_id

    paragraph_texts = {}
    heading_ids = {}
    questions = {}
    for paper_id, paper in dataset.items():
        paragraphs = [paper["abstract"]]
        headings = ["Abstract"]
        for section in paper["full_text"]:
            paragraphs.extend(section["paragraphs"])
            headings.append(section["section_name"] or "Body")
        paragraph_texts[paper_id] = {evidence_id(paper_id, text): normalize(text) for text in paragraphs if normalize(text)}
        heading_ids[paper_id] = {normalize(text): evidence_id(paper_id, text) for text in headings}
        for question in paper["qas"]:
            annotations = []
            for annotation in question["answers"]:
                answer = annotation["answer"]
                if answer["unanswerable"]:
                    continue
                gold = {evidence_id(paper_id, text) for text in answer["evidence"] if not text.startswith("FLOAT SELECTED")}
                if gold:
                    annotations.append(gold)
            questions[question["question_id"]] = annotations

    @lru_cache(maxsize=96)
    def paper_shingles(paper_id):
        index = defaultdict(set)
        for uid, text in paragraph_texts[paper_id].items():
            for shingle in shingles(text):
                index[shingle].add(uid)
        return index

    def align(read_id, excerpt, heading=""):
        paper_id = source_to_paper.get(read_id)
        text = normalize(excerpt).strip(". ")
        if paper_id is None or not text:
            return set()
        index = paper_shingles(paper_id)
        counts = Counter(uid for shingle in shingles(text) for uid in index.get(shingle, ()))
        result = {uid for uid, count in counts.items() if count >= 2}
        for uid, paragraph in paragraph_texts[paper_id].items():
            if (len(paragraph) >= 25 and paragraph in text) or (len(text) >= 40 and text in paragraph):
                result.add(uid)
        for label in heading.split(" / "):
            if normalize(label) in heading_ids[paper_id]:
                result.add(heading_ids[paper_id][normalize(label)])
        if not result:
            result.add("unmapped:" + read_id + ":" + hashlib.sha256(text.encode()).hexdigest())
        return result

    def run_metrics(root, restrict_to_panel):
        rows = read_json(root / "queries.json")
        database = sqlite3.connect(f"file:{(root / 'knowledge.sqlite').resolve().as_posix()}?mode=ro", uri=True)
        prefix = f"qasper-{root.name}-" if root != options.baseline else "qasper-"
        snapshots = {
            int(session_id.rsplit("-", 1)[-1]): json.loads(meta)["retrieval"]
            for session_id, meta in database.execute("select session_id,meta_json from session_knowledge_dag_nodes where session_id like ?", (prefix + "%",))
        }
        database.close()
        metrics = []
        locator_checks = 0
        for index, row in enumerate(rows):
            if restrict_to_panel and row["questionId"] not in panel:
                continue
            if not row["evidenceScorable"]:
                continue
            prediction = set()
            # All series runs use adaptive full mode: first six refs have excerpts.
            for ref in snapshots.get(index, {}).get("references", [])[:6]:
                if ref.get("evidencePassages"):
                    for passage in ref["evidencePassages"]:
                        prediction |= align(passage["readId"], passage["text"], passage.get("heading", ""))
                        locator_checks += 1
                else:
                    excerpt = " ".join(ref.get("snippet", "").split())[:220]
                    prediction |= align(ref["readId"], excerpt)
            gold = questions[row["questionId"]]
            assert gold, row["questionId"]
            best = max((scores(prediction, item) for item in gold), key=lambda item: (item["f1"], item["recall"]))
            metrics.append(best)
        return {"questions": len(metrics), "passageLocators": locator_checks,
                **{name: statistics.mean(item[name] for item in metrics) if metrics else None for name in ("precision", "recall", "f1", "complete")}}

    output = {}
    for path in sorted(options.series.glob("*/report.json")):
        report = read_json(path)
        label = report["label"]
        if label.startswith("llm-"):
            continue
        output[label] = run_metrics(path.parent, True)
        if report["questions"] == 1451:
            output[label + "-all"] = run_metrics(path.parent, False)
    output["original-all"] = run_metrics(options.baseline, False)
    (options.series / "visible-paragraphs.json").write_text(json.dumps(output, indent=2), encoding="utf-8")
    fmt = lambda x: "N/A" if x is None else f"{x * 100:.2f}%"
    lines = ["# QASPER 可见证据段落定位指标", "", "依据实际输出摘要或带位置的证据片段进行无模型文本对齐。完整段落包含或同论文内至少两个连续八词片段匹配视为已定位该段落，未定位的实际展示片段记为误召回。章节标题仅在证据位置提供原标题时计入。此指标衡量定位到相关段落的能力，完整高亮证据召回需另见阶段报告。", "", "| 阶段 | 证据问题数 | 段落查准率 | 段落查全率 | F1 | 全部标注段落定位率 |", "|---|---:|---:|---:|---:|---:|"]
    for label, result in sorted(output.items()):
        lines.append(f"| {label} | {result['questions']} | {fmt(result['precision'])} | {fmt(result['recall'])} | {fmt(result['f1'])} | {fmt(result['complete'])} |")
    (options.series / "visible-paragraphs.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(options.series / "visible-paragraphs.md")


if __name__ == "__main__":
    main()
