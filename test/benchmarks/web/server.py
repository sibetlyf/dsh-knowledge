"""Local workbench for the frozen DSH benchmark corpora."""
import argparse
from contextlib import ExitStack, closing
from functools import lru_cache
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
import hashlib
import re
from pathlib import Path
import sqlite3
import subprocess
import shutil
import threading
import time
from urllib.parse import urlsplit, parse_qs
from uuid import uuid4

import requests
from report import charts, write_charts

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
RESULTS = ROOT / ".benchmark-results"
OFFICE = {"qmsum", "cuad", "finance"}

def latest(folder, pattern, required):
    choices = [path for path in (ROOT / folder).glob(pattern)
               if all((path / name).is_file() for name in required)]
    return max(choices, key=lambda p: (len(read(p / required[0])), p.stat().st_mtime),
               default=ROOT / folder / "missing")


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


DATA = {
    "enterprise": (latest(".enterpriserag-results", "retrieval-*", ["scores.json", "mapping.json", "knowledge.sqlite"]), "scores.json", "Recall@10"),
    "qasper": (latest(".qasper-results", "qasper-test-*", ["queries.json", "official-gold.json", "qasper_evaluator.py", "knowledge.sqlite"]), "queries.json", "Evidence F1"),
    "dolphin": (latest(".dolphinbench-results", "dolphinbench-*", ["queries.json", "report.json"]), "queries.json", "可见消息召回率"),
    **{name: (ROOT / ".office-results" / name / "index", "questions.json", "Recall@10") for name in OFFICE},
}
LITE = ROOT / ".enterpriserag-results/enterprise-rag-lite"
SOURCES = {"enterprise": DATA["enterprise"][0] / "mapping.json",
           "qasper": DATA["qasper"][0] / "official-gold.json",
           "dolphin": ROOT / ".dolphinbench-cache/retrieval-data.json",
           **{name: DATA[name][0] / "mapping.json" for name in OFFICE}}
lock = threading.RLock()
runs = {}
jobs = {}


def readlines(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line]


def database(kind, persona=""):
    return DATA[kind][0] / persona / "knowledge.sqlite"


def connect(path):
    return sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)


def public_refs(refs):
    return [{"title": r["title"], "id": r["readId"], "channels": r["channels"],
             "score": r.get("score"), "confidence": r.get("hybridConfidence"),
             "terms": r.get("matchedTerms", []), "passages": r.get("evidencePassages", []),
             "snippet": r.get("snippet", "")} for r in refs]


@lru_cache(maxsize=6)
def corpus(kind):
    root, name, metric = DATA[kind]
    if not (root / ("mapping.json" if kind in OFFICE else name)).is_file():
        raise ValueError("尚未准备该数据集，请先运行对应的评测或入库命令")
    if kind in OFFICE:
        questions = read(root.parent / name)
        docs = {doc["doc_id"]: doc for doc in read(root.parent / "documents.json")}
        mapping = {row[k]: row["doc_id"] for row in read(SOURCES[kind]) for k in ("source", "wiki")}
        for item in questions:
            item.update(query=item["question"], paper=item["scope"])
        return questions, docs, mapping
    rows = read(root / name)
    records = []
    if kind == "enterprise":
        questions = {r["question_id"]: r for r in readlines(LITE / "questions.jsonl")}
        documents = {d["doc_id"]: d for d in readlines(LITE / "documents.jsonl")}
        mapping = {v[k]: v["doc_id"] for v in read(SOURCES[kind]) for k in ("source", "wiki")}
        for row in rows:
            q = questions[row["question_id"]]
            records.append(dict(id=q["question_id"], question=q["question"], category=q["question_type"],
                                sources=sorted({documents[k]["source_type"] for k in q["expected_doc_ids"]}),
                                gold=list(dict.fromkeys(q["expected_doc_ids"])), answers=[q["gold_answer"]], facts=q["answer_facts"],
                                query=row["question"], predicted=row["document_ids"], ms=row["latencyMs"],
                                session=row["session"]))
        return records, documents, mapping
    if kind == "qasper":
        spec = importlib.util.spec_from_file_location("official_qasper", root / "qasper_evaluator.py")
        evaluator = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(evaluator)
        papers = read(SOURCES[kind])
        labels = evaluator.get_answers_and_evidence(papers, False)
        for i, row in enumerate(rows):
            qid = row["questionId"]
            refs = labels[qid]
            records.append(dict(id=qid, question=row["question"], category=papers[row["paperId"]]["title"],
                                paper=row["paperId"], annotations=refs, answers=[r["answer"] for r in refs],
                                query=row["query"], predicted=row["officialEvidence"], ms=row["latencyMs"],
                                session=f"qasper-{root.name}-{i}"))
        return records, evaluator, {}
    messages = {(m["persona"], m["message_id"]): m for m in read(SOURCES[kind])["messages"]}
    tools = {}
    tool_data = ROOT / ".dolphinbench-cache/tests.parquet"
    if tool_data.exists():
        import pyarrow.parquet as pq
        for task in pq.read_table(tool_data, columns=["persona", "test_id", "expected_tools"]).to_pylist():
            tools[task["persona"], task["test_id"]] = task["expected_tools"]
    for row in rows:
        persona = row["persona"]
        qid = row["testId"]
        records.append(dict(id=f"{persona}/{qid}", question=row["request"], category=persona, persona=persona,
                            sources=tools.get((persona, qid), []),
                            gold=row["goldMessageIds"], answers=[], query=row["query"], predicted=row["visibleMessageIds"],
                            ms=row["latencyMs"], session=f"dolphin-{root.name}-{persona}-{qid}"))
    return records, messages, {}


def grade(kind, item, predicted):
    _, support, _ = corpus(kind)
    if kind == "qasper":
        options = [r["evidence"] for r in item["annotations"]]
        scores = [support.paragraph_f1_score(predicted, g) for g in options]
        score = max(scores)
        gold = options[scores.index(score)]
    else:
        gold = item["gold"]
        score = len(set(gold) & set(predicted)) / len(gold)
        if kind == "enterprise":
            score = round(score * 100, 2) / 100
    matches = set(gold) & set(predicted)
    evidence = []
    for value in gold:
        if kind in OFFICE or kind == "enterprise":
            detail = support[value]["title"]
        elif kind == "dolphin":
            detail = support[item["persona"], value]["content"]
        else:
            detail = value
        evidence.append(dict(id=value, text=detail, hit=value in matches,
                             content=support[value]["content"] if kind in OFFICE or kind == "enterprise" else ""))
    scoring = dict(metric=DATA[kind][2], matched=sorted(matches), missed=sorted(set(gold) - matches),
                   extra=sorted(set(predicted) - matches), predictedCount=len(predicted))
    if kind == "qasper":
        scoring.update(annotation=options.index(gold), annotationScores=scores)
    return dict(score=score, hit=len(matches), total=len(gold), evidence=evidence, scoring=scoring)


def summary(item, grade, ms, empty, status="done"):
    return dict(id=item["id"], question=item["question"], category=item["category"], sources=item.get("sources", []), ms=ms,
                status=status, empty=empty, **{k: grade[k] for k in ("score", "hit", "total")})


def detail(kind, item, result):
    trace = result["trace"]
    snap = trace["snapshot"]
    refs = public_refs(snap.get("references", []))
    _, _, mapping = corpus(kind)
    if kind in OFFICE or kind == "enterprise":
        for ref in refs:
            ref["doc"] = mapping[ref["id"]]
            ref["hit"] = ref["doc"] in item["gold"]
        for channel in ("providerHits", "wiki", "source", "ranked"):
            for candidate in trace.get(channel, []):
                candidate["gold"] = candidate.get("doc") in item["gold"]
    return dict(id=item["id"], question=item["question"], category=item["category"], trace=trace,
                query=result["query"], refs=refs, counts=snap.get("counts"), predicted=result["predicted"],
                answers=item["answers"], facts=item.get("facts", []), **grade(kind, item, result["predicted"]))


def historical(kind, index):
    item = corpus(kind)[0][index]
    with closing(connect(database(kind, item.get("persona", "")))) as db:
        row = db.execute("SELECT meta_json FROM session_knowledge_dag_nodes WHERE session_id=? AND meta_json LIKE '%retrieval%'",
                         (item["session"],)).fetchone()
    snap = json.loads(row[0])["retrieval"] if row else {}
    return detail(kind, item, {**item, "trace": {"snapshot": snap, "historical": True}})


def save(run):
    path = RESULTS / (run["id"] + ".json")
    tmp = path.with_suffix(".tmp")
    metadata = {k: v for k, v in run.items() if k != "results"}
    tmp.write_text(json.dumps(metadata, ensure_ascii=False), encoding="utf-8")
    tmp.replace(path)


def checkpoint(run, index, entry):
    path = RESULTS / (run["id"] + ".jsonl")
    with path.open("a", encoding="utf-8") as stream:
        stream.write(json.dumps({"index": index, "result": entry}, ensure_ascii=False) + "\n")
    run["results"][str(index)] = entry


def restore():
    RESULTS.mkdir(exist_ok=True)
    for path in sorted(RESULTS.glob("*.json"), key=lambda p: p.stat().st_mtime):
        run = read(path)
        if "results" not in run:
            run["results"] = {}
            log = path.with_suffix(".jsonl")
            if log.exists():
                with log.open(encoding="utf-8") as stream:
                    for line in stream:
                        if not line.endswith("\n"):
                            break
                        record = json.loads(line)
                        run["results"][str(record["index"])] = record["result"]
        if run["status"] == "running":
            run["status"] = "stopped"
            run["current"] = None
        if run["results"] and "charts" not in run:
            run["charts"] = charts(list(run["results"].values()))
        if run.get("charts") and not path.with_suffix(".html").exists():
            write_charts(path.with_suffix(".html"), DATA[run["kind"]][2], run["charts"])
        runs[run["id"]] = run


def model_call(config, prompt):
    base = config["url"].rstrip("/")
    endpoint = base if base.endswith("/chat/completions") else base + "/chat/completions"
    headers = {"Content-Type": "application/json"}
    if config.get("key"):
        headers["Authorization"] = "Bearer " + config["key"]
    with requests.Session() as client:
        client.trust_env = False
        response = client.post(endpoint, headers=headers, json={"model": config["model"],
            "messages": [{"role": "user", "content": prompt}], "temperature": 0},
            timeout=(8, 65), allow_redirects=False)
        if response.status_code != 200:
            raise ValueError(f"模型接口返回 HTTP {response.status_code}")
        content = response.json()["choices"][0]["message"]["content"].strip()
        if not content:
            raise ValueError("模型返回空文本")
        return content


def config_for(body):
    mode = body.get("mode", "off")
    if mode not in ("off", "rewrite", "answer", "both"):
        raise ValueError("无效模型模式")
    if mode == "off":
        return {"mode": mode}
    url = body.get("url", "").strip()
    model = body.get("model", "").strip()
    key = body.get("key", "").strip()
    parts = urlsplit(url)
    if not model or not parts.hostname or parts.username or parts.password or parts.query or parts.fragment:
        raise ValueError("请填写模型名称和有效的 API 地址")
    if parts.scheme != "https" and not (parts.scheme == "http" and parts.hostname in ("127.0.0.1", "localhost", "::1")):
        raise ValueError("远程模型地址需使用 HTTPS")
    return dict(mode=mode, url=url, model=model, key=key)


def worker(stack, kind, persona):
    tmp = RESULTS / ("scratch-" + uuid4().hex)
    tmp.mkdir()
    if tmp.resolve().parent != RESULTS.resolve():
        raise RuntimeError("临时目录异常")
    stack.callback(shutil.rmtree, tmp)
    with closing(connect(database(kind, persona))) as src, closing(sqlite3.connect(tmp / "knowledge.sqlite")) as dst:
        src.backup(dst)
    proc = subprocess.Popen(["node", str(HERE / "worker.mjs"), kind, str(tmp), str(SOURCES[kind]), persona],
                            cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, encoding="utf-8")
    def close():
        proc.stdin.close()
        try:
            proc.wait(timeout=8)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        proc.stdout.close()
    stack.callback(close)
    return proc


def execute(run, config, stop):
    kind = run["kind"]
    records = corpus(kind)[0]
    workers = {}
    try:
        with ExitStack() as stack:
            for i in run["indices"]:
                if stop.is_set():
                    break
                item = records[i]
                persona = item.get("persona", "")
                with lock:
                    run["current"] = i
                if persona not in workers:
                    workers[persona] = worker(stack, kind, persona)
                proc = workers[persona]
                query = item["query"] if run["input"] == "original" else item["question"].strip()
                if kind == "cuad" and run["input"] == "clause":
                    match = re.search(r'"([^"]+)"', item["question"])
                    if not match:
                        raise ValueError("合同题缺少条款名称")
                    query = match.group(1)
                started = time.perf_counter()
                if config["mode"] in ("rewrite", "both"):
                    query = model_call(config, "Return only a short search query of up to three keywords, preserving named entities and important phrases. Do not answer. Question: " + item["question"])
                    if len(query) > 300:
                        raise ValueError("模型改写超过 300 字符")
                if stop.is_set():
                    break
                proc.stdin.write(json.dumps({"query": query, "paper": item.get("paper")}) + "\n")
                proc.stdin.flush()
                line = proc.stdout.readline()
                if not line:
                    raise RuntimeError("检索进程中断，请检查终端日志")
                result = json.loads(line)
                result["query"] = query
                entry = detail(kind, item, result)
                entry["ms"] = result["ms"]
                if config["mode"] in ("answer", "both"):
                    limit = 10 if kind in OFFICE or kind == "enterprise" else 6
                    context = "\n\n".join(ref["title"] + "\n" + ("\n".join(p["text"] for p in ref["passages"])
                                           or ref["snippet"][:220]) for ref in entry["refs"][:limit])
                    try:
                        entry["answer"] = model_call(config, "Answer the question in its original language using only these excerpts. If insufficient, say Unanswerable.\nQuestion: " + item["question"] + "\nExcerpts:\n" + context)
                    except Exception:
                        entry["elapsed"] = round((time.perf_counter() - started) * 1000, 1)
                        entry["answerError"] = "答案生成失败"
                        with lock:
                            checkpoint(run, i, entry)
                        raise
                    if kind == "qasper":
                        evaluator = corpus(kind)[1]
                        entry["answerScore"] = max(evaluator.token_f1_score(entry["answer"], a) for a in item["answers"])
                entry["elapsed"] = round((time.perf_counter() - started) * 1000, 1)
                with lock:
                    checkpoint(run, i, entry)
                    run["current"] = None
        with lock:
            run["status"] = "stopped" if stop.is_set() else "done"
    except Exception as exc:
        print(f"Benchmark error: {type(exc).__name__}", flush=True)
        with lock:
            run["status"] = "error"
            run["error"] = str(exc) if isinstance(exc, (ValueError, RuntimeError)) and not isinstance(exc, requests.RequestException) else "模型或检索服务连接失败，请核对配置与终端日志"
    finally:
        with lock:
            run["current"] = None
            if run["results"]:
                run["charts"] = charts(list(run["results"].values()))
                try:
                    write_charts(RESULTS / (run["id"] + ".html"), DATA[kind][2], run["charts"])
                except OSError:
                    run["error"] = "图表文件写入失败，仍可在页面查看图表"
            run["finished"] = time.strftime("%Y-%m-%d %H:%M:%S")
            jobs.pop(run["id"], None)
            save(run)


def start(body):
    kind = body["kind"]
    config = config_for(body)
    records = corpus(kind)[0]
    indices = body["indices"]
    if not isinstance(indices, list) or not indices or any(type(i) != int or i < 0 or i >= len(records) for i in indices) or len(set(indices)) != len(indices):
        raise ValueError("题目范围无效")
    with lock:
        if jobs:
            raise ValueError("已有评测正在运行")
        run = dict(id=uuid4().hex, kind=kind, indices=indices, input=body.get("input", "original"),
                   model=config.get("model", ""), mode=config["mode"], status="running",
                   results={}, current=None, started=time.strftime("%Y-%m-%d %H:%M:%S"))
        run["corpus"] = DATA[kind][0].name
        engine = hashlib.sha256()
        for name in ("kb-search-tools", "knowledge-retrieval", "local-provider", "retrieval/adaptive-search", "retrieval-passages"):
            engine.update((ROOT / "lib" / (name + ".js")).read_bytes())
        run["engineSha256"] = engine.hexdigest()
        run["metric"] = DATA[kind][2]
        save(run)
        stop = threading.Event()
        jobs[run["id"]] = stop
        runs[run["id"]] = run
        threading.Thread(target=execute, args=(run, config, stop), daemon=True).start()
    return {"id": run["id"]}


def view(kind, rid):
    records = corpus(kind)[0]
    with lock:
        history = [dict(id=r["id"], started=r["started"], size=len(r["indices"]), status=r["status"], input=r["input"],
                        mode=r["mode"], model=r["model"]) for r in reversed(list(runs.values())) if r["kind"] == kind and r.get("corpus") in (None, DATA[kind][0].name)]
        run = runs[rid] if rid else None
        if run and run["kind"] != kind:
            raise ValueError("运行记录与数据集不符")
        rows = []
        if run and run.get("corpus") not in (None, DATA[kind][0].name):
            raise ValueError("评测记录对应其他语料版本，请导出原始记录分析")
        for i in run["indices"] if run else range(len(records)):
            item = records[i]
            if run:
                result = run["results"].get(str(i))
                row = summary(item, result, result["ms"], not result["refs"]) if result else dict(id=item["id"], question=item["question"],
                    sources=item.get("sources", []),
                    category=item["category"], status="running" if run["current"] == i else "pending")
            elif kind in OFFICE:
                row = dict(id=item["id"], question=item["question"], category=item["category"], status="pending")
            else:
                row = summary(item, grade(kind, item, item["predicted"]), item["ms"], not item["predicted"])
            rows.append(dict(index=i, **row))
        return dict(rows=rows, history=history, charts=run.get("charts") if run else None, metric=DATA[kind][2], status=run["status"] if run else "ready" if kind in OFFICE else "archive",
                    error=run.get("error") if run else None, active=next(iter(jobs), None), size=len(records),
                    mode=run["mode"] if run else "off", model=run["model"] if run else "",
                    input=run["input"] if run else "original")


class Handler(BaseHTTPRequestHandler):
    def reply(self, data, status=200, content="application/json"):
        payload = data if isinstance(data, bytes) else json.dumps(data, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", content + "; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'")
        self.end_headers()
        self.wfile.write(payload)

    def dispatch(self):
        host = f"127.0.0.1:{self.server.server_port}"
        if self.headers.get("Host") != host or self.headers.get("Origin", "http://" + host) != "http://" + host:
            return self.reply({"error": "仅支持本机访问"}, 403)
        url = urlsplit(self.path)
        path = url.path
        if self.command == "GET":
            static = {"/": ("index.html", "text/html"), "/app.js": ("app.js", "text/javascript"),
                      "/style.css": ("style.css", "text/css")}
            if path in static:
                file, mime = static[path]
                return self.reply((HERE / file).read_bytes(), content=mime)
            if self.headers.get("X-DSH") != "bench":
                return self.reply({"error": "缺少工作台请求头"}, 403)
            params = parse_qs(url.query)
            kind = params["kind"][0]
            rid = params.get("run", [""])[0]
            if path == "/api/view":
                return self.reply(view(kind, rid))
            if path == "/api/export":
                with lock:
                    run = runs[rid]
                    if run["kind"] != kind or run["status"] == "running":
                        raise ValueError("请先结束评测")
                    return self.reply(run)
            if path == "/api/detail":
                index = int(params["index"][0])
                if rid:
                    run = runs[rid]
                    if run["kind"] != kind:
                        raise ValueError("数据集不匹配")
                    return self.reply(run["results"].get(str(index)))
                return self.reply(None if kind in OFFICE else historical(kind, index))
        elif self.headers.get("X-DSH") == "bench" and self.headers.get("Content-Type") == "application/json":
            length = int(self.headers["Content-Length"])
            if not 0 < length < 128000:
                raise ValueError("请求长度无效")
            body = json.loads(self.rfile.read(length))
            if path == "/api/run":
                return self.reply(start(body))
            if path == "/api/stop":
                with lock:
                    jobs[body["id"]].set()
                return self.reply({"ok": True})
            if path == "/api/test":
                config = config_for({**body, "mode": "rewrite"})
                model_call(config, "Reply only with OK.")
                return self.reply({"ok": True})
        self.reply({"error": "页面不存在"}, 404)

    def do_GET(self):
        try:
            self.dispatch()
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as exc:
            message = str(exc) if isinstance(exc, ValueError) and not isinstance(exc, requests.RequestException) else "请求失败，请核对数据集或模型配置"
            self.reply({"error": message}, 400)

    do_POST = do_GET

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    restore()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"http://127.0.0.1:{server.server_port}/", flush=True)
    server.serve_forever()
