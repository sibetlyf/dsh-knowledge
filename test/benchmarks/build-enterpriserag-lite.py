"""Build the labeled-document subset of the pinned EnterpriseRAG-Bench release."""
import argparse
from collections import Counter
from hashlib import file_digest
import json
from pathlib import Path
from shutil import copyfile
from zipfile import ZIP_DEFLATED, ZipFile

import pyarrow.parquet as pq


REVISION = "69916e31c68aa5963c00248fd7f0bc12d04fd235"
SOURCE = "https://huggingface.co/datasets/onyx-dot-app/EnterpriseRAG-Bench"
HASHES = {
    "questions": "e25066f4eff3843dd0f3df0d1348113471e072e75007ffe390a0aa83f2a80af2",
    "documents": "6b0747bf160af9427b12101537d53056ac592ada9831c1a98ae01fa50a8d2a9f",
}


def digest(path):
    with path.open("rb") as file:
        return file_digest(file, "sha256").hexdigest()


def write_jsonl(path, rows):
    with path.open("w", encoding="utf-8", newline="\n") as file:
        for row in rows:
            file.write(json.dumps(row, ensure_ascii=False) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, default=Path(".enterpriserag-cache"),
                        help="Directory containing questions.parquet, documents.parquet and LICENSE")
    parser.add_argument("--output", type=Path, default=Path(".enterpriserag-results/enterprise-rag-lite"))
    args = parser.parse_args()
    for name, expected in HASHES.items():
        if digest(args.cache / f"{name}.parquet") != expected:
            raise ValueError(f"Unexpected {name} release SHA-256")
    questions = pq.read_table(args.cache / "questions.parquet").to_pylist()
    labeled = [q for q in questions if q["expected_doc_ids"]]
    if len(questions) != 500 or len(labeled) != 470 or len({q["question_id"] for q in labeled}) != 470:
        raise ValueError("Unexpected question count or duplicate IDs")
    if any(not q["gold_answer"] or not q["answer_facts"] for q in labeled):
        raise ValueError("Missing answer or facts")
    ids = {doc_id for q in labeled for doc_id in q["expected_doc_ids"]}
    corpus = pq.ParquetFile(args.cache / "documents.parquet")
    documents = {}
    variants = []
    for batch in corpus.iter_batches(batch_size=1024):
        for index, doc_id in enumerate(batch.column("doc_id").to_pylist()):
            if doc_id in ids:
                row = batch.slice(index, 1).to_pylist()[0]
                if doc_id not in documents:
                    documents[doc_id] = row
                elif doc_id == "dsid_6df52fdb96ae4edcb76464738bca3340" and not variants:
                    # The release assigns a single UUID to both versions of this Jira issue.
                    pair = [documents[doc_id], row]
                    matches = [d for d in pair if "after 72h grace window" in d["content"]
                               and "Priya Desai: FYI cost-ops approves termination" in d["content"]]
                    if len(matches) != 1:
                        raise ValueError("Cannot resolve qst_0413 source version")
                    documents[doc_id] = matches[0]
                    variants.extend(d for d in pair if d != matches[0])
                else:
                    raise ValueError(f"Unexpected duplicate document {doc_id}")
    if set(documents) != ids or any(not d["content"] for d in documents.values()):
        raise ValueError(f"Missing or empty documents, missing IDs: {ids - documents.keys()}")
    root = args.output
    root.mkdir(parents=True, exist_ok=False)
    write_jsonl(root / "documents.jsonl", (documents[key] for key in sorted(ids)))
    write_jsonl(root / "queries.jsonl", ({"question_id": q["question_id"], "question": q["question"]} for q in labeled))
    write_jsonl(root / "questions.jsonl", labeled)
    write_jsonl(root / "alternate_versions.jsonl", variants)
    with (root / "qrels.tsv").open("w", encoding="utf-8", newline="\n") as file:
        file.write("question_id\tdoc_id\trelevance\n")
        for q in labeled:
            for doc_id in q["expected_doc_ids"]:
                file.write(f"{q['question_id']}\t{doc_id}\t1\n")
    copyfile(args.cache / "LICENSE", root / "LICENSE")
    manifest = {
        "source": SOURCE, "revision": REVISION, "input_sha256": HASHES,
        "selection": "questions with nonempty expected_doc_ids and the union of those document IDs",
        "original_questions": len(questions), "original_documents": corpus.metadata.num_rows,
        "questions": len(labeled), "documents": len(documents),
        "links": sum(len(q["expected_doc_ids"]) for q in labeled),
        "answer_facts": sum(len(q["answer_facts"]) for q in labeled),
        "question_types": Counter(q["question_type"] for q in labeled),
        "excluded_question_types": Counter(q["question_type"] for q in questions if not q["expected_doc_ids"]),
        "source_types": Counter(d["source_type"] for d in documents.values()),
        "alternate_versions": len(variants),
        "source_type_mismatches": [q["question_id"] for q in labeled
                                   if set(q["source_types"]) != {documents[k]["source_type"] for k in q["expected_doc_ids"]}],
    }
    (root / "README.md").write_text(f"""# EnterpriseRAG-Bench Lite

来自 [Onyx 官方数据集]({SOURCE}/tree/{REVISION})，保留全部 {len(labeled)} 道有文档标注的问题和 {len(documents)} 份去重原文。原始英文正文、问题、答案和事实标注均按发布值保存。

| 文件 | 用途 |
|---|---|
| documents.jsonl | 仅将此文件入库。字段为 doc_id、source_type、title、content |
| queries.jsonl | 查询输入。每行仅含 question_id 和 question |
| questions.jsonl | 原始完整题目，包含 expected_doc_ids、gold_answer、answer_facts 等评分字段 |
| qrels.tsv | 题目与标准文档的对应关系，制表符分隔，首行为字段名，相关性为 1 |
| alternate_versions.jsonl | 同 ID 的另一版原文，供核查，排除在检索语料之外 |
| manifest.json | 数据源版本、计数、分类与文件 SHA-256 |

检索时按 doc_id 去重，原文和由它生成的 Wiki 使用相同的原始文档 ID。仅用 queries.jsonl 中的 question 发起搜索，评分时再加载标注。

发布版中有两份 Jira 工单共用 dsid_6df52fdb96ae4edcb76464738bca3340。qst_0413 询问 72 小时宽限期，标准答案明确引用 Priya Desai 的 cost-ops 批准记录，因此选择包含该记录的 72 小时版。另一版把期限改成 5 个工作日，并记录了主管批准。两份正文都原样保留。

qst_0364 的 source_types 只列出 Google Drive 和 Jira，但标注 ID 还对应一份 Confluence 文档。按 ID 全部保留，题目元数据维持原样。

该子集仅含至少被一道题标注的文档。适用于检索调试、证据追踪和回归测试。全库 511,962 份文档中的大量干扰项已移除，分数不能直接与原论文全库成绩比较。无标准文档的 high_level 和 info_not_found 题目已排除。
""", encoding="utf-8")
    manifest["files"] = {p.name: digest(p) for p in sorted(root.iterdir())}
    (root / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    with ZipFile(root.with_suffix(".zip"), "x", ZIP_DEFLATED) as archive:
        for path in sorted(root.iterdir()):
            archive.write(path, path.name)
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
