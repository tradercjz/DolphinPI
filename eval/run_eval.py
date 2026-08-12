#!/usr/bin/env python3
"""DolphinPI natural-language backtest eval runner.

Runs each prompt from prompts.json headlessly (pi -p) with a concurrency cap,
capturing output, timing, and exit status per case.

Usage:
  PARALLEL=5 TIMEOUT=900 python3 run_eval.py [case_id ...]
"""
import base64
import json
import os
import re
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone

EVAL_DIR = os.path.dirname(os.path.abspath(__file__))
RESULTS_DIR = os.path.join(EVAL_DIR, "results")
PROVIDER = os.environ.get("PROVIDER", "deepseek")
MODEL = os.environ.get("MODEL", "deepseek-v4-pro")
PARALLEL = int(os.environ.get("PARALLEL", "5"))
TIMEOUT = int(os.environ.get("TIMEOUT", "900"))


def slugify(t: str) -> str:
    t = re.sub(r"[^0-9A-Za-z\u4e00-\u9fff]+", "-", t).strip("-")
    return t[:24] or "case"


def run_case(case: dict) -> dict:
    cid = case["id"]
    slug = slugify(case["title"])
    d = os.path.join(RESULTS_DIR, f"{cid:02d}-{slug}")
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, "prompt.txt"), "w") as f:
        f.write(case["prompt"])

    print(f"[start] case {cid} ({slug})", flush=True)
    start = time.time()
    try:
        proc = subprocess.run(
            [
                "pi", "-p",
                "--provider", PROVIDER, "--model", MODEL,
                "--name", f"eval-{cid:02d}-{slug}",
                case["prompt"],
            ],
            cwd=EVAL_DIR,
            capture_output=True,
            text=True,
            timeout=TIMEOUT,
        )
        rc, out, err, timed_out = proc.returncode, proc.stdout, proc.stderr, False
    except subprocess.TimeoutExpired as e:
        rc, out, err, timed_out = 124, e.stdout or "", e.stderr or "", True

    dur = int(time.time() - start)
    with open(os.path.join(d, "output.txt"), "w") as f:
        f.write(out if isinstance(out, str) else out.decode(errors="replace"))
    with open(os.path.join(d, "stderr.txt"), "w") as f:
        f.write(err if isinstance(err, str) else err.decode(errors="replace"))
    meta = {
        "case": cid,
        "slug": slug,
        "title": case["title"],
        "exit": rc,
        "timed_out": timed_out,
        "duration_sec": dur,
        "model": f"{PROVIDER}/{MODEL}",
        "ended_at": datetime.now(timezone.utc).isoformat(),
    }
    with open(os.path.join(d, "meta.json"), "w") as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)
    print(f"[done ] case {cid} ({slug}) exit={rc} {dur}s", flush=True)
    return meta


def main() -> None:
    os.makedirs(RESULTS_DIR, exist_ok=True)
    cases = json.load(open(os.path.join(EVAL_DIR, "prompts.json")))
    if len(sys.argv) > 1:
        wanted = {int(x) for x in sys.argv[1:]}
        cases = [c for c in cases if c["id"] in wanted]
    print(f"running {len(cases)} cases, parallel={PARALLEL}, timeout={TIMEOUT}s", flush=True)
    results = []
    with ThreadPoolExecutor(max_workers=PARALLEL) as pool:
        futs = {pool.submit(run_case, c): c["id"] for c in cases}
        for fut in as_completed(futs):
            results.append(fut.result())
    results.sort(key=lambda r: r["case"])
    with open(os.path.join(RESULTS_DIR, "summary.json"), "w") as f:
        json.dump(results, f, ensure_ascii=False, indent=2)
    print("\n=== summary ===")
    for r in results:
        flag = "TIMEOUT" if r["timed_out"] else ("OK" if r["exit"] == 0 else f"exit={r['exit']}")
        print(f"  {r['case']:2d}. {r['title'][:20]:20s} {flag:10s} {r['duration_sec']}s")


if __name__ == "__main__":
    main()
