#!/usr/bin/env python3
"""Analyze DolphinPI eval results.

For each case: parse the pi session transcript, extract tool usage, DDB
execution errors, and detect whether the final answer contains backtest
metrics. Writes results/analysis.json and prints a table.
"""
import glob
import json
import os
import re

EVAL_DIR = os.path.dirname(os.path.abspath(__file__))
RESULTS_DIR = os.path.join(EVAL_DIR, "results")
SESSION_DIR = os.path.expanduser(
    "~/.pi/agent/sessions/--Users-jzchen-Documents-GitHub-DolphinPI-eval--"
)

METRIC_PATTERNS = {
    "收益": r"(收益|return|年化)",
    "回撤": r"(回撤|drawdown)",
    "胜率": r"(胜率|win\s*rate)",
    "净值": r"(净值|NAV)",
    "交易次数": r"(交易次数|交易数|笔交易)",
    "夏普": r"(夏普|sharpe)",
}


def _extract_floats(text: str) -> list[float]:
    """Extract numeric values from text, normalizing percentages to comparable floats."""
    nums = []
    for m in re.finditer(r"-?\d+(?:\.\d+)?%?", text):
        raw = m.group()
        is_pct = raw.endswith("%")
        try:
            val = float(raw.rstrip("%"))
        except ValueError:
            continue
        if is_pct:
            # Keep percentage as-is (e.g., "1.28%" → 1.28) for comparison;
            # raw query results often show 0.0128 which we also normalize.
            nums.append(val)
            nums.append(val / 100)  # also try the decimal form
        else:
            nums.append(val)
    return nums


def find_session(name_prefix: str) -> str | None:
    matches = []
    for f in sorted(glob.glob(os.path.join(SESSION_DIR, "*.jsonl"))):
        try:
            with open(f) as fh:
                for line in fh:
                    e = json.loads(line)
                    if e.get("type") == "session_info" and str(e.get("name", "")).startswith(name_prefix):
                        matches.append(f)
                        break
                    if e.get("type") not in ("session", "session_info"):
                        break
        except Exception:
            continue
    return matches[-1] if matches else None


def analyze_session(path: str) -> dict:
    calls = {}
    exec_errors = 0
    exec_ok = 0
    search_queries = []
    final_texts = []
    tool_result_text = ""
    state_loss_warnings = 0
    mutation_blocks = 0

    for line in open(path):
        try:
            e = json.loads(line)
        except Exception:
            continue
        if e.get("type") != "message":
            continue
        m = e.get("message", e)
        role = m.get("role")
        content = m.get("content")
        if not isinstance(content, list):
            continue

        if role == "toolResult":
            txt = json.dumps(content, ensure_ascii=False)
            tool_result_text += txt
            if "DolphinDB 执行错误" in txt or "DolphinDB 检查错误" in txt:
                exec_errors += 1
            elif "会话状态已丢失" in txt:
                state_loss_warnings += 1
            elif "已拦截" in txt:
                mutation_blocks += 1
            continue

        for b in content:
            bt = b.get("type")
            if bt == "toolCall":
                name = b.get("name", "?")
                calls[name] = calls.get(name, 0) + 1
                if name == "dolphindb_search":
                    search_queries.append(str(b.get("arguments", {}).get("question", ""))[:80])
                if name == "dolphindb_report":
                    final_texts.append(str(b.get("arguments", {}).get("summary", "")))
            elif bt == "text" and role == "assistant":
                final_texts.append(b.get("text", ""))

    all_text = "\n".join(final_texts)
    metrics = {k: bool(re.search(p, all_text, re.I)) for k, p in METRIC_PATTERNS.items()}

    # Data-grounded verification: numbers in the final report should trace
    # to real execution outputs. Normalize to float values and match with
    # tolerance, because the agent formats numbers differently (0.0128 → "1.28%").
    report = "\n".join(final_texts[-2:])
    report_nums = _extract_floats(report)
    tool_nums = _extract_floats(tool_result_text)
    grounded = None
    if report_nums:
        found = sum(1 for rn in report_nums if any(abs(rn - tn) <= max(0.01, abs(tn) * 0.02) for tn in tool_nums))
        grounded = found / len(report_nums)
    simulated = bool(re.search(r"模拟数据|合成数据|模拟行情|随机生成", all_text))

    return {
        "tool_calls": calls,
        "total_calls": sum(calls.values()),
        "exec_errors": exec_errors,
        "state_loss_warnings": state_loss_warnings,
        "mutation_blocks": mutation_blocks,
        "search_queries": search_queries,
        "metrics_in_final": metrics,
        "final_text_chars": sum(len(t) for t in final_texts),
        "grounded_ratio": grounded,
        "simulated": simulated,
    }


def main() -> None:
    rows = []
    for d in sorted(glob.glob(os.path.join(RESULTS_DIR, "[0-9]*"))):
        cid = int(os.path.basename(d).split("-")[0])
        meta_path = os.path.join(d, "meta.json")
        meta = json.load(open(meta_path)) if os.path.exists(meta_path) else {}
        sess = find_session(f"eval-{cid:02d}-")
        info = analyze_session(sess) if sess else None
        out_txt = ""
        op = os.path.join(d, "output.txt")
        if os.path.exists(op):
            out_txt = open(op).read()
        # fallback: if no session found, scan output.txt for metrics
        if info is None:
            info = {
                "tool_calls": {},
                "total_calls": 0,
                "exec_errors": out_txt.count("DolphinDB 执行错误"),
                "state_loss_warnings": out_txt.count("会话状态已丢失"),
                "mutation_blocks": out_txt.count("已拦截"),
                "search_queries": [],
                "metrics_in_final": {k: bool(re.search(p, out_txt[-4000:], re.I)) for k, p in METRIC_PATTERNS.items()},
                "final_text_chars": len(out_txt),
            }
        hit = sum(1 for v in info["metrics_in_final"].values() if v)
        rows.append({
            "case": cid,
            "title": meta.get("title", ""),
            "exit": meta.get("exit"),
            "timed_out": meta.get("timed_out", False),
            "duration_sec": meta.get("duration_sec"),
            "total_tool_calls": info["total_calls"],
            "exec_errors": info["exec_errors"],
            "searches": info["tool_calls"].get("dolphindb_search", 0),
            "executes": info["tool_calls"].get("dolphindb_execute", 0),
            "mutation_blocks": info["mutation_blocks"],
            "metric_hits": hit,
            "metrics": info["metrics_in_final"],
            "grounded": info.get("grounded_ratio"),
            "simulated": info.get("simulated", False),
            "session": sess,
        })

    rows.sort(key=lambda r: r["case"])
    with open(os.path.join(RESULTS_DIR, "analysis.json"), "w") as f:
        json.dump(rows, f, ensure_ascii=False, indent=2)

    print(f"{'#':>3} {'title':16} {'exit':>4} {'time':>5} {'calls':>5} {'exec':>4} {'err':>3} {'rag':>3} {'mtrc':>4} {'grnd':>4} {'sim':>3}")
    for r in rows:
        t = r["title"][:16]
        grnd = f"{r['grounded']:.0%}" if r["grounded"] is not None else "-"
        sim = "YES" if r["simulated"] else ""
        print(f"{r['case']:3d} {t:16} {str(r['exit']):>4} {r['duration_sec'] or 0:>4}s {r['total_tool_calls']:5d} {r['executes']:4d} {r['exec_errors']:3d} {r['searches']:3d} {r['metric_hits']:3d}/6 {grnd:>4} {sim:>3}")

    done = [r for r in rows if r["exit"] is not None]
    ok = [r for r in done if r["exit"] == 0]
    with_metrics = [r for r in done if r["metric_hits"] >= 2]
    grounded_rows = [r for r in done if r["grounded"] is not None and r["grounded"] >= 0.5]
    sim_rows = [r for r in done if r["simulated"]]
    print(f"\ncompleted={len(done)} exit0={len(ok)} with_metrics>=2: {len(with_metrics)} grounded>=50%: {len(grounded_rows)} simulated: {len(sim_rows)}")


if __name__ == "__main__":
    main()
