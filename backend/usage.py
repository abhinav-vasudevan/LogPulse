"""
Model usage and cost, kept across restarts.

Every successful model call appends one line to data/usage.jsonl: when, which
dataset and agent, tokens in and out, and how long the model ran. From that the
API reports three costs:

  actual cloud bill   always $0: the model runs locally through Ollama
  energy (local)      model time x machine power x electricity price
  cloud-equivalent    the same tokens at a hosted model's per-token prices

The rates are environment settings, so they can match the real hardware and
contract: LOGPULSE_WATTS, LOGPULSE_KWH_PRICE, LOGPULSE_RATE_IN, LOGPULSE_RATE_OUT
(USD per million tokens).
"""
from __future__ import annotations

import json
import os
import threading
import time
from contextvars import ContextVar
from datetime import datetime

from .config import DATA, PROCESSED

FILE = DATA / "usage.jsonl"
CONTEXT: ContextVar[dict] = ContextVar("usage_context", default={})
_lock = threading.Lock()


def rates() -> dict:
    return {
        "watts": float(os.environ.get("LOGPULSE_WATTS", "65")),          # laptop under model load
        "kwh_price": float(os.environ.get("LOGPULSE_KWH_PRICE", "0.15")),  # USD per kWh
        "rate_in": float(os.environ.get("LOGPULSE_RATE_IN", "0.15")),      # USD per 1M input tokens
        "rate_out": float(os.environ.get("LOGPULSE_RATE_OUT", "0.60")),    # USD per 1M output tokens
    }


def set_context(**kw) -> None:
    """Tag the calls made from here on (in this task) with a dataset and agent."""
    CONTEXT.set({**CONTEXT.get(), **kw})


def _append(row: dict) -> None:
    FILE.parent.mkdir(parents=True, exist_ok=True)
    with _lock, FILE.open("a", encoding="utf-8") as f:
        f.write(json.dumps(row) + "\n")


def _seed() -> None:
    """First start: count the model work already saved in briefings and advice."""
    if FILE.exists():
        return
    rows = []
    for kind in ("brief", "advice"):
        for p in PROCESSED.glob(f"*/{kind}.json"):
            try:
                d = json.loads(p.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if d.get("tokens_in") or d.get("tokens_out"):
                rows.append({"ts": round(p.stat().st_mtime, 3), "ds": p.parent.name, "agent": kind,
                             "model": d.get("model"), "tokens_in": int(d.get("tokens_in") or 0),
                             "tokens_out": int(d.get("tokens_out") or 0), "ms": int(d.get("ms") or 0),
                             "source": "saved output"})
    FILE.parent.mkdir(parents=True, exist_ok=True)
    FILE.write_text("".join(json.dumps(r) + "\n" for r in sorted(rows, key=lambda r: r["ts"])), encoding="utf-8")


def record(model: str, tokens_in: int, tokens_out: int, ms: int) -> None:
    _seed()
    ctx = CONTEXT.get()
    _append({"ts": round(time.time(), 3), "ds": ctx.get("ds"), "agent": ctx.get("agent"), "run_id": ctx.get("run_id"),
             "model": model, "tokens_in": int(tokens_in or 0), "tokens_out": int(tokens_out or 0), "ms": int(ms or 0)})


def record_run(ds: str, run_id: str, work_ms: int, status: str) -> None:
    """A whole agent run: the machine works for all of it (statistics and model alike),
    minus the time spent waiting for a human."""
    _seed()
    _append({"kind": "run", "ts": round(time.time(), 3), "ds": ds, "run_id": run_id, "work_ms": int(work_ms),
             "status": status})


def _cost(t: dict, r: dict) -> dict:
    energy_kwh = t["machine_ms"] / 3.6e6 * r["watts"] / 1000
    return {**t,
            "energy_kwh": round(energy_kwh, 5),
            "energy_usd": round(energy_kwh * r["kwh_price"], 5),
            "cloud_usd": round((t["tokens_in"] * r["rate_in"] + t["tokens_out"] * r["rate_out"]) / 1e6, 5),
            "actual_usd": 0.0}


def summary() -> dict:
    _seed()
    r = rates()
    zero = lambda: {"calls": 0, "tokens_in": 0, "tokens_out": 0, "ms": 0, "runs": 0, "machine_ms": 0}  # noqa: E731
    total, today, by_ds, by_agent = zero(), zero(), {}, {}
    first = last = None
    day = datetime.now().date()
    with _lock:
        lines = FILE.read_text(encoding="utf-8").splitlines() if FILE.exists() else []
    rows = []
    for ln in lines:
        try:
            rows.append(json.loads(ln))
        except ValueError:
            continue
    runs = {r["run_id"] for r in rows if r.get("kind") == "run"}
    for row in rows:
        today_row = datetime.fromtimestamp(row["ts"]).date() == day
        if row.get("kind") == "run":
            for b in [total, by_ds.setdefault(row.get("ds") or "other", zero())] + ([today] if today_row else []):
                b["runs"] += 1
                b["machine_ms"] += row["work_ms"]
            continue
        # a model call inside a recorded run is already in that run's machine time
        own = 0 if row.get("run_id") in runs else row["ms"]
        buckets = [total, by_ds.setdefault(row.get("ds") or "other", zero()),
                   by_agent.setdefault(row.get("agent") or "other", zero())]
        if today_row:
            buckets.append(today)
        for b in buckets:
            b["calls"] += 1
            b["tokens_in"] += row["tokens_in"]
            b["tokens_out"] += row["tokens_out"]
            b["ms"] += row["ms"]
            b["machine_ms"] += own
        first = first or row["ts"]
        last = row["ts"]
    return {"rates": r, "total": _cost(total, r), "today": _cost(today, r),
            "by_dataset": {k: _cost(v, r) for k, v in by_ds.items()},
            "by_agent": {k: _cost(v, r) for k, v in by_agent.items()},
            "since": first, "last_call": last,
            "note": "Actual bill is $0: the model runs locally. Energy = machine working time (runs, minus waits for a human) "
                    "x LOGPULSE_WATTS x LOGPULSE_KWH_PRICE. "
                    "Cloud-equivalent = the same tokens at LOGPULSE_RATE_IN / LOGPULSE_RATE_OUT per million."}
