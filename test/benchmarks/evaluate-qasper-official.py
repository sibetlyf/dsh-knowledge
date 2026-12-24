"""Run DSH evidence extraction, then the unmodified QASPER Python evaluator."""
import json
import os
from pathlib import Path
import subprocess
import sys
from web.report import cli_report


def main():
    root = Path(__file__).resolve().parents[2]
    command = ["node", str(root / "test/benchmarks/evaluate-qasper.mjs"),
               "--protocol", "official", "--prepare-official", *sys.argv[1:]]
    output = subprocess.run(command, cwd=root, check=True, stdout=subprocess.PIPE,
                            encoding="utf-8").stdout
    report_path = Path(json.loads(output)["report"])
    run = report_path.parent
    report_json = run / "report.json"
    report = json.loads(report_json.read_text(encoding="utf-8"))
    for label, flag in (("allEvidence", []), ("textOnly", ["--text_evidence_only"])):
        scored = json.loads(subprocess.check_output([
            sys.executable, str(run / "qasper_evaluator.py"), "--gold", str(run / "official-gold.json"),
            "--predictions", str(run / "official-predictions.jsonl"), *flag], encoding="utf-8",
            env={**os.environ, "PYTHONUTF8": "1"}))
        metric = report["metrics"]["official"][label]
        if scored["Missing predictions"] or abs(metric["f1"] - scored["Evidence F1"]) > 1e-10:
            raise RuntimeError(f"Official evaluator mismatch: {label}")
        metric["f1"] = scored["Evidence F1"]
        metric["missingPredictions"] = scored["Missing predictions"]
        (run / f"official-{label}.json").write_text(json.dumps(scored, indent=2), encoding="utf-8")
    report["statistics"]["officialEvaluatorVerified"] = True
    report_json.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    markdown = report_path.read_text(encoding="utf-8").replace(
        "Official evaluator pending.", f"The archived, unmodified QASPER evaluator scored all {report['questions']} questions.")
    report_path.write_text(markdown, encoding="utf-8")
    cli_report(run, "qasper")
    print(json.dumps({"report": str(report_path), **report}, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
