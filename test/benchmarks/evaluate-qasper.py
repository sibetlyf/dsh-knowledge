"""Run the native retrieval benchmark and draw its offline report."""
import json
from pathlib import Path
import subprocess
import sys

from web.report import cli_report


if __name__ == "__main__":
    script = Path(__file__).with_suffix(".mjs")
    result = subprocess.run(["node", str(script), *sys.argv[1:]], cwd=script.parents[2],
                            check=True, stdout=subprocess.PIPE, encoding="utf-8")
    cli_report(Path(json.loads(result.stdout)["report"]).parent, "qasper")
    print(result.stdout)
