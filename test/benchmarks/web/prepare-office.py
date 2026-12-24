"""Prepare office retrieval tasks from public test splits, with separate gold labels."""
from hashlib import sha256
import json
from pathlib import Path
import zipfile
import requests

ROOT = Path(__file__).resolve().parents[3]
CACHE = ROOT / ".office-cache"
OUTPUT = ROOT / ".office-results"
FILES = {
    "qmsum": ("https://raw.githubusercontent.com/Yale-LILY/QMSum/83d7768c1f2b4dfeb091385d3dc7e239b8e5bb7e/data/ALL/jsonl/test.jsonl",
              "6bcd428211260ad2efae3af76cbaf6a7f5ae4bb5e1e59c45a4b8e89539cb9208"),
    "cuad.zip": ("https://raw.githubusercontent.com/The-Atticus-Project/cuad/main/data.zip",
                 "f8161d18bea4e9c05e78fa6dda61c19c846fb8087ea969c172753bc2f45b999a"),
    "finance": ("https://raw.githubusercontent.com/patronus-ai/financebench/main/data/financebench_open_source.jsonl",
                "a5a2aa673e573e55675fc3c0f9aa38c1cf59d2abc91edb077534f71f10a71877"),
}


def source(name):
    path = CACHE / name
    url, digest = FILES[name]
    if not path.exists():
        response = requests.get(url, timeout=90)
        response.raise_for_status()
        data = response.content
    else:
        data = path.read_bytes()
    if sha256(data).hexdigest() != digest:
        raise ValueError(f"Incorrect dataset version: {name}")
    if not path.exists():
        path.write_bytes(data)
    return data


def write(kind, docs, questions):
    folder = OUTPUT / kind
    folder.mkdir(parents=True, exist_ok=True)
    if len({q["id"] for q in questions}) != len(questions):
        raise ValueError("Duplicate question")
    for q in questions:
        if not q["gold"] or any(d not in docs or docs[d]["scope"] != q["scope"] for d in q["gold"]):
            raise ValueError(q["id"])
    for name, value in (("documents", list(docs.values())), ("questions", questions)):
        (folder / (name + ".json")).write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")
    print(kind, len(docs), len(questions), flush=True)


def meetings():
    docs, questions = {}, []
    for i, line in enumerate(source("qmsum").splitlines(), 1):
        meeting = json.loads(line)
        scope = f"会议 {i:02}"
        turns = meeting["meeting_transcripts"]
        for start in range(0, len(turns), 12):
            end = min(start + 12, len(turns))
            key = f"meeting-{i}-{start // 12}"
            text = "\n\n".join(f"{t['speaker']}: {t['content']}" for t in turns[start:end])
            docs[key] = dict(doc_id=key, scope=scope, title=f"{scope} · 发言 {start + 1}–{end}", content=text)
        for j, q in enumerate(meeting["specific_query_list"], 1):
            spans = [(int(a), int(b)) for a, b in q["relevant_text_span"]]
            gold = list(dict.fromkeys(f"meeting-{i}-{k}" for a, b in spans for k in range(a // 12, b // 12 + 1)))
            questions.append(dict(id=f"QM-{i:02}-{j:02}", category=scope, scope=scope, question=q["query"],
                                  answers=[q["answer"]], gold=gold, facts=[f"标注发言 {a+1}–{b+1}" for a, b in spans]))
    write("qmsum", docs, questions)


def contracts():
    docs, questions = {}, []
    source("cuad.zip")
    with zipfile.ZipFile(CACHE / "cuad.zip") as archive:
        contracts = json.loads(archive.read("test.json"))["data"]
    for i, contract in enumerate(contracts, 1):
        scope = f"合同 {i:03}"
        paragraph, = contract["paragraphs"]
        body = paragraph["context"]
        boundaries = []
        start = 0
        while start < len(body):
            end = min(len(body), start + 1800)
            if end < len(body):
                space = body.rfind(" ", start + 1200, end)
                if space != -1:
                    end = space + 1
            key = f"contract-{i}-{len(boundaries)}"
            if body[start:end].strip():
                docs[key] = dict(doc_id=key, scope=scope, title=f"{scope} · 第 {len(boundaries) + 1} 段",
                                 content=body[start:end])
                boundaries.append((start, end, key))
            start = end
        for j, q in enumerate(paragraph["qas"], 1):
            if not q["answers"]:
                continue
            gold = set()
            for ans in q["answers"]:
                a = ans["answer_start"]
                b = a + len(ans["text"])
                if body[a:b] != ans["text"]:
                    raise ValueError("Answer offset mismatch")
                gold.update(k for start, end, k in boundaries if a < end and b > start)
            questions.append(dict(id=f"CU-{i:03}-{j:02}", category=q["id"].rsplit("__", 1)[-1], scope=scope,
                                  question=q["question"], answers=[a["text"] for a in q["answers"]],
                                  gold=[k for _, _, k in boundaries if k in gold], facts=[contract["title"]]))
    write("cuad", docs, questions)


def finance():
    docs, questions = {}, []
    for line in source("finance").splitlines():
        q = json.loads(line)
        gold = []
        for e in q["evidence"]:
            key = f"{e['doc_name']}:{e['evidence_page_num']}"
            page = dict(doc_id=key, scope="", title=f"{e['doc_name']} · 第 {e['evidence_page_num'] + 1} 页",
                        content=e["evidence_text_full_page"])
            if key in docs and docs[key] != page:
                raise ValueError("Conflicting page")
            docs[key] = page
            gold.append(key)
        questions.append(dict(id=q["financebench_id"], category=q["company"], scope="", question=q["question"],
                              answers=[q["answer"]], facts=[q["justification"]], gold=list(dict.fromkeys(gold))))
    write("finance", docs, questions)


if __name__ == "__main__":
    CACHE.mkdir(exist_ok=True)
    meetings()
    contracts()
    finance()
