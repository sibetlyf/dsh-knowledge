"""Download the pinned DolphinBench release and run retrieval-only evaluation."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys
import time

import pyarrow.parquet as pq
import requests
from web.report import cli_report


REVISION = "bd8e5981a7c7f69da4736eac9a6c8ffe00ad24f1"
SOURCE = "https://huggingface.co/datasets/mem0ai/dolphinbench"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--cache", type=Path, default=Path(".dolphinbench-cache"))
    args, node_args = parser.parse_known_args()
    cache = args.cache.resolve()
    cache.mkdir(parents=True, exist_ok=True)
    dataset = {"source": SOURCE, "revision": REVISION, "files": {}}
    configurations = {
        "messages": ("messages/train.parquet", ["persona", "message_id", "date", "content"]),
        "facts": ("facts/train.parquet", ["persona", "fact_id", "source_message_ids"]),
        "tests": ("tests/test.parquet", ["persona", "test_id", "date", "request", "required_fact_ids"]),
    }
    def load_configuration(item):
        name, (remote, columns) = item
        path = cache / f"{name}.parquet"
        if not path.exists():
            url = f"{SOURCE}/resolve/{REVISION}/{remote}"
            print(f"Downloading {url}", file=sys.stderr, flush=True)
            for attempt in range(3):
                try:
                    response = requests.get(url, timeout=(20, 90))
                    response.raise_for_status()
                    break
                except requests.RequestException:
                    if attempt == 2:
                        raise
                    time.sleep(attempt + 1)
            partial = path.with_suffix(".partial")
            partial.write_bytes(response.content)
            partial.replace(path)
        return name, {"sha256": sha256(path.read_bytes()).hexdigest(), "path": remote}, pq.read_table(path, columns=columns).to_pylist()

    with ThreadPoolExecutor(max_workers=3) as executor:
        for name, metadata, rows in executor.map(load_configuration, configurations.items()):
            dataset["files"][name] = metadata
            dataset[name] = rows
    expected = {"messages": 13539, "facts": 1058, "tests": 600}
    for name, count in expected.items():
        if len(dataset[name]) != count:
            raise RuntimeError(f"Unexpected {name} count: {len(dataset[name])} != {count}")
    path = cache / "retrieval-data.json"
    path.write_text(json.dumps(dataset, ensure_ascii=False), encoding="utf-8")
    root = Path(__file__).resolve().parents[2]
    result = subprocess.run(["node", str(root / "test/benchmarks/evaluate-dolphinbench.mjs"), "--dataset", str(path), *node_args],
                            cwd=root, check=True, stdout=subprocess.PIPE, encoding="utf-8")
    cli_report(Path(json.loads(result.stdout)["report"]).parent, "dolphinbench")
    print(result.stdout)


if __name__ == "__main__":
    main()
