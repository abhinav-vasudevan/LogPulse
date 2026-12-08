"""
Live detection: replays a dataset's log window by window, as if it were arriving
now, and runs the online detectors on each window the moment it "arrives".

For every alert the dashboard gets the full story:
  when   the log time of the window, and the moment it was detected in the replay
  how    the detector's rule, the value, its baseline and the robust z-score
  where  the component and message behind it, with raw log lines as evidence
  links  earlier live alerts it correlates with (same component, same message,
         within 2 windows) and how often the same signature fired before, plus
         the matching anomaly and incident from the full analysis (A-xxxx, I-xxx)

The detectors only ever see windows up to the current one, exactly as in a live
deployment. The Oracle's risk for each window comes from the same causal features.
Events go out as ephemeral broadcasts: watched live, not written to the ledger.
"""
from __future__ import annotations

import asyncio
import csv
import io
import json
import time

import duckdb
import pandas as pd

from . import events, online
from .config import DATASETS, events_glob, processed_dir

GAP = 2
STREAMS: dict[str, dict] = {}


def _lines(ds: str, t0, t1, wsec: int, per: int = 4) -> dict[int, list[dict]]:
    """A few representative raw lines per window in [t0, t1): errors and warnings first."""
    sql = f"""
        select ts, component, level, content, template_id, line_id,
               cast(floor(epoch(ts) / {wsec}) as bigint) b
        from read_parquet('{events_glob(ds)}')
        where ts >= ?::timestamp and ts < ?::timestamp
        qualify row_number() over (partition by cast(floor(epoch(ts) / {wsec}) as bigint)
                                   order by is_error desc, is_warn desc, line_id) <= {per}
        order by ts"""
    df = duckdb.connect().execute(sql, [str(t0), str(t1)]).fetchdf()
    out: dict[int, list[dict]] = {}
    for r in df.itertuples():
        out.setdefault(int(r.b), []).append({"ts": pd.Timestamp(r.ts).isoformat(), "component": r.component,
                                             "level": r.level, "content": str(r.content)[:220],
                                             "template_id": int(r.template_id) if pd.notna(r.template_id) else None,
                                             "line_id": int(r.line_id)})
    return out


def _evidence(ds: str, t0, t1, tid: int | None, errors: bool, limit: int = 5) -> list[dict]:
    where = ["ts >= ?::timestamp", "ts < ?::timestamp"]
    if tid is not None:
        where.append(f"template_id = {int(tid)}")
    elif errors:
        where.append("(is_error or is_warn)")
    sql = (f"select line_id, ts, component, level, template_id, content from read_parquet('{events_glob(ds)}') "
           f"where {' and '.join(where)} order by is_error desc, ts limit {limit}")
    df = duckdb.connect().execute(sql, [str(t0), str(t1)]).fetchdf()
    return [{"line_id": int(r.line_id), "ts": pd.Timestamp(r.ts).isoformat(), "component": r.component,
             "level": r.level, "template_id": None if pd.isna(r.template_id) else int(r.template_id),
             "content": str(r.content)[:300]} for r in df.itertuples()]


def marks(ds: str) -> list[dict]:
    """Good places to start a replay: just before the top incidents."""
    p = processed_dir(ds)
    out = [{"label": "From the beginning", "start": 0}]
    if (p / "incidents.json").exists():
        win = pd.read_parquet(p / "windows.parquet", columns=["w"])
        idx = {pd.Timestamp(w): i for i, w in enumerate(win["w"])}
        for inc in json.loads((p / "incidents.json").read_text(encoding="utf-8"))[:4]:
            i = idx.get(pd.Timestamp(inc["start"]).floor(f"{DATASETS[ds]['window_s']}s"))
            if i is not None:
                out.append({"label": f"Before {inc['id']}: {inc['title'][:48]}", "start": max(0, i - 12),
                            "incident": inc["id"]})
    return out


class Replay:
    def __init__(self, ds: str, start: int, speed: float):
        self.ds = ds
        self.start = start
        self.speed = speed
        self.det = online.OnlineDetector(ds)
        self.wsec = DATASETS[ds]["window_s"]
        from .config import span_windows
        self.gap = span_windows(ds, "corr_gap_s", GAP)
        p = processed_dir(ds)
        self.anoms = json.loads((p / "anomalies.json").read_text(encoding="utf-8")) if (p / "anomalies.json").exists() else []
        fc = json.loads((p / "forecast.json").read_text(encoding="utf-8")) if (p / "forecast.json").exists() else {}
        self.risk = fc.get("risk") if fc.get("trained") else None
        self.threshold = fc.get("threshold")
        self.alerts: list[dict] = []
        self.open: dict[tuple, dict] = {}     # signature -> its open alert
        self.seen: dict[tuple, list] = {}     # signature -> earlier alert ids (history)
        self.counts = {d: 0 for d in online.LIVE_DETECTORS}
        self.history: list[dict] = []          # one row of metrics per processed window (for export)
        self.proc: list[float] = []            # processing time per window, ms
        self.lines_done = 0
        self.resolved = 0
        self.started = time.time()

    def resolve(self, i: int) -> list[dict]:
        """Close alerts whose signature has stayed quiet longer than the merge gap."""
        quiet = self.det.d.get("merge", 1) + 1
        out = []
        for sig, a in list(self.open.items()):
            if i - a["i_end"] > quiet:
                a["status"] = "resolved"
                a["resolved_at"] = a["end"]
                a["resolved_wall"] = time.time()
                a["duration_s"] = _span(a)
                del self.open[sig]
                self.resolved += 1
                out.append(a)
        return out

    def ops(self) -> dict:
        """Running health of the detection engine itself."""
        p = sorted(self.proc[-500:])
        tot = sum(self.proc) / 1000
        sev = {"high": 0, "medium": 0, "low": 0}
        for a in self.alerts:
            sev[a["severity"]] += 1
        ttd = [a["ttd_s"] for a in self.alerts if a.get("ttd_s") is not None]
        span = len(self.history) * self.wsec
        return {
            "windows": len(self.history), "lines": self.lines_done,
            "proc_ms_avg": round(sum(p) / len(p), 1) if p else None,
            "proc_ms_p95": round(p[int(0.95 * (len(p) - 1))], 1) if p else None,
            "proc_ms_max": round(max(self.proc), 1) if self.proc else None,
            "throughput_lps": round(self.lines_done / tot) if tot > 0 else None,
            "wall_s": round(time.time() - self.started, 1),
            "log_span_s": span,
            "alerts": len(self.alerts), "open": len(self.open), "resolved": self.resolved, "by_severity": sev,
            "alerts_per_day": round(len(self.alerts) / (span / 86400), 2) if span else None,
            "mttd_s": round(sum(ttd) / len(ttd), 1) if ttd else None,
        }

    def _batch_match(self, det: str, metric, i: int) -> dict | None:
        for a in self.anoms:
            if a["detector"] == det and a["i_start"] <= i <= a["i_end"] and (det != "metric_shift" or a.get("metric") == metric):
                return a
        return None

    def _correlate(self, alert: dict) -> list[dict]:
        """Earlier live alerts (within GAP windows) sharing a component or a message."""
        links = []
        for b in reversed(self.alerts):
            if b is alert:
                continue
            if alert["i_start"] - b["i_end"] > self.gap:
                break
            shared_c = set(alert["components"]) & set(b["components"])
            shared_t = set(alert["template_ids"]) & set(b["template_ids"])
            gap = max(0, alert["i_start"] - b["i_end"]) * self.wsec
            when = "in the same window" if gap == 0 else f"{_human(gap)} earlier"
            if shared_c:
                links.append({"id": b["id"], "title": b["title"], "kind": "component",
                              "reason": f"same component {sorted(shared_c)[0]}, {when}"})
            elif shared_t:
                links.append({"id": b["id"], "title": b["title"], "kind": "template",
                              "reason": f"same message T{sorted(shared_t)[0]}, {when}"})
            elif alert["i_start"] <= b["i_end"] + 1:
                links.append({"id": b["id"], "title": b["title"], "kind": "time",
                              "reason": f"fired {when} (agreement between detectors)"})
            if len(links) >= 5:
                break
        return links

    async def alert_for(self, f: dict, i: int) -> tuple[dict, bool]:
        sig = (f["detector"], f.get("metric"))
        cur = self.open.get(sig)
        if cur and i - cur["i_end"] <= self.det.d.get("merge", 1) + 1:
            cur["i_end"] = i
            cur["end"] = (self.det.win["w"].iloc[i] + pd.Timedelta(seconds=self.wsec)).isoformat()
            cur["windows"] += 1
            cur["duration_s"] = _span(cur)
            if f["z"] > cur["z"]:
                cur.update(z=f["z"], value=f["value"], baseline=f["baseline"], ratio=f.get("ratio"),
                           peak=self.det.win["w"].iloc[i].isoformat())
            return cur, False
        w0 = self.det.win["w"].iloc[i]
        tops = self.det.top_templates(i)
        tid = f.get("template_id")
        if tid is not None and not any(t["id"] == tid for t in tops):
            t = self.det.templates.get(tid, {})
            tops = [{"id": tid, "n": None, "baseline_per_window": None, "template": t.get("template", "")[:200],
                     "components": t.get("components", [])[:2]}] + tops[:2]
        elif tid is not None:
            tops = sorted(tops, key=lambda t: t["id"] != tid)
        comps = []
        for t in tops[:2]:
            for c in t.get("components", []):
                if c not in comps:
                    comps.append(c)
        a = {
            "id": f"L-{len(self.alerts) + 1:03d}", "detector": f["detector"], "title": f["title"],
            "metric": f.get("metric"), "metric_name": f.get("metric_name"),
            "i_start": i, "i_end": i, "windows": 1,
            "start": w0.isoformat(), "end": (w0 + pd.Timedelta(seconds=self.wsec)).isoformat(), "peak": w0.isoformat(),
            "detected_at": time.time(),
            "detected_log_ts": (w0 + pd.Timedelta(seconds=self.wsec)).isoformat(),
            "status": "open", "resolved_at": None, "duration_s": self.wsec,
            "value": f["value"], "baseline": f["baseline"], "z": f["z"], "ratio": f.get("ratio"),
            "rule": online.RULES[f["detector"]],
            "components": comps[:3], "templates": tops[:3], "template_ids": [t["id"] for t in tops[:3]],
        }
        others = [x for x in self.alerts if x["i_end"] >= i - 1 and x["detector"] != a["detector"]]
        a["corroborated_by"] = sorted({x["detector"] for x in others})
        score = 0.7 * min(a["z"], 20) / 20 + 0.3 * min(1.0, len(a["corroborated_by"]) / 2)
        a["score"] = round(score, 3)
        a["severity"] = "high" if score >= 0.6 else "medium" if score >= 0.4 else "low"
        a["links"] = self._correlate(a) if self.alerts else []
        prev = self.seen.get(sig, [])
        a["seen_before"] = {"count": len(prev), "last": prev[-1] if prev else None}
        m = self._batch_match(f["detector"], f.get("metric"), i)
        if m:
            a["anomaly"] = m["id"]
            a["incident"] = m.get("incident")
            a["skeptic"] = (m.get("skeptic") or {}).get("verdict")
            a["history"] = (m.get("history") or {}).get("count", 0)
            a["related"] = (m.get("related") or [])[:4]
        t1 = w0 + pd.Timedelta(seconds=self.wsec)
        a["lines"] = await asyncio.to_thread(
            _evidence, self.ds, w0, t1, tid if f["detector"] in ("template_burst", "new_template", "metric_shift") else
            (tops[0]["id"] if f["detector"] == "volume_spike" and tops else None), f["detector"] in ("error_spike", "warn_spike"))
        if a["lines"]:
            first = min(pd.Timestamp(l["ts"]) for l in a["lines"])
            a["first_line_ts"] = first.isoformat()
            # time to detect, in log time: from the first evidence line to the end of the window that raised it
            a["ttd_s"] = round(max(0.0, (pd.Timestamp(a["detected_log_ts"]) - first).total_seconds()), 1)
        self.alerts.append(a)
        self.open[sig] = a
        self.seen.setdefault(sig, []).append({"id": a["id"], "start": a["start"]})
        self.counts[f["detector"]] += 1
        return a, True


def _span(a: dict) -> float:
    """How long an alert lasted in log time, from its first window's start to its last window's end."""
    return (pd.Timestamp(a["end"]) - pd.Timestamp(a["start"])).total_seconds()


def _utc(t: float) -> str:
    from datetime import datetime, timezone
    return datetime.fromtimestamp(t, tz=timezone.utc).isoformat(timespec="milliseconds")


def _human(s: float) -> str:
    from .sentinel import _human as h
    return h(s)


async def run(ds: str, start: int = 0, speed: float = 8.0) -> None:
    st = STREAMS[ds]
    rp = await asyncio.to_thread(Replay, ds, start, speed)
    st["replay"] = rp
    det = rp.det
    n = det.n
    start = max(0, min(start, n - 1))
    await asyncio.to_thread(det.reset, start)
    win = det.win
    await events.broadcast({"type": "live_start", "dataset": ds, "start": start, "windows": n, "speed": st["speed"],
                            "from": win["w"].iloc[start].isoformat(), "to": win["w"].iloc[-1].isoformat(),
                            "window": DATASETS[ds]["window"], "detectors": online.LIVE_DETECTORS,
                            "batch_only": ["sequence", "session_timing"] if DATASETS[ds].get("session_name") else [],
                            "threshold": rp.threshold, "has_risk": rp.risk is not None, "session": st["session"]})
    chunk: dict[int, list] = {}
    chunk_end = start
    t_next = time.monotonic()
    try:
        for i in range(start, n):
            if i >= chunk_end:
                chunk_end = min(n, i + 60)
                t1 = win["w"].iloc[chunk_end - 1] + pd.Timedelta(seconds=rp.wsec)
                chunk = await asyncio.to_thread(_lines, ds, win["w"].iloc[i], t1, rp.wsec)
            t0 = time.perf_counter()
            row = det.mat[i]
            ntpl = int((row > 0).sum())
            new_tpl = int(((row > 0) & ~det.seen).sum())
            r = await asyncio.to_thread(det.step, i)
            fired = []
            for f in r["fired"]:
                a, new = await rp.alert_for(f, i)
                fired.append(a["id"])
                await events.broadcast({"type": "live_alert", "dataset": ds, "new": new, "alert": a,
                                        "session": st["session"]})
            for a in rp.resolve(i):
                await events.broadcast({"type": "live_alert", "dataset": ds, "new": False, "alert": a,
                                        "session": st["session"]})
            proc_ms = (time.perf_counter() - t0) * 1000
            rp.proc.append(proc_ms)
            w = win["w"].iloc[i]
            nl, ne, nw = int(win["n"].iloc[i]), int(win["err"].iloc[i]), int(win["warn"].iloc[i])
            rp.lines_done += nl
            mets = []
            for m in det.metrics[:4]:
                v = m["x"][i]
                mets.append({"id": m["id"], "name": m["name"], "p95": None if v != v else round(float(v), 4)})
            m = {
                "i": i, "w": w.isoformat(), "w_end": (w + pd.Timedelta(seconds=rp.wsec)).isoformat(),
                "n": nl, "err": ne, "warn": nw,
                "err_rate": round(ne / nl, 4) if nl else 0.0, "warn_rate": round(nw / nl, 4) if nl else 0.0,
                "ntpl": ntpl, "new_tpl": new_tpl, "metrics": mets, "z": r["z"], "fired": fired,
                "risk": rp.risk[i] if rp.risk else None, "proc_ms": round(proc_ms, 2),
                "cum_lines": rp.lines_done, "open": len(rp.open), "wall": round(time.time(), 3),
            }
            rp.history.append(m)
            b = int(pd.Timestamp(w).timestamp() // rp.wsec)
            await events.broadcast({
                "type": "live_window", "dataset": ds, "of": n, "ts": m["wall"], **m,
                "lines": chunk.get(b, []), "counts": rp.counts, "alerts": len(rp.alerts),
                "ops": rp.ops(), "session": st["session"],
            })
            t_next += 1.0 / max(0.5, st["speed"])
            delay = t_next - time.monotonic()
            if delay > 0:
                await asyncio.sleep(delay)
            else:
                t_next = time.monotonic()
                await asyncio.sleep(0)
        await events.broadcast({"type": "live_end", "dataset": ds, "reason": "end of log", "alerts": len(rp.alerts),
                                "session": st["session"]})
    except asyncio.CancelledError:
        await events.broadcast({"type": "live_end", "dataset": ds, "reason": "stopped", "alerts": len(rp.alerts),
                                "session": st["session"]})
        raise
    finally:
        st["running"] = False


def start(ds: str, start_at: int, speed: float) -> dict:
    stop(ds)
    session = f"LIVE-{int(time.time() * 1000) % 10 ** 8:08d}"
    st = {"running": True, "speed": float(speed), "start": start_at, "session": session, "started": time.time()}
    STREAMS[ds] = st
    st["task"] = asyncio.create_task(run(ds, start_at, speed))
    return status(ds)


def stop(ds: str) -> dict:
    st = STREAMS.get(ds)
    if st and st.get("task") and not st["task"].done():
        st["task"].cancel()
    return status(ds)


def set_speed(ds: str, speed: float) -> dict:
    st = STREAMS.get(ds)
    if st:
        st["speed"] = max(0.5, min(60.0, float(speed)))
    return status(ds)


def status(ds: str) -> dict:
    st = STREAMS.get(ds) or {}
    rp = st.get("replay")
    return {"running": bool(st.get("running")), "speed": st.get("speed"), "session": st.get("session"),
            "start": st.get("start"), "ops": rp.ops() if rp else None}


WINDOW_COLS = ["i", "w", "w_end", "n", "err", "warn", "err_rate", "warn_rate", "ntpl", "new_tpl",
               "z_error", "z_warn", "z_volume", "risk", "fired", "open", "proc_ms", "cum_lines", "wall"]
ALERT_COLS = ["id", "severity", "status", "detector", "title", "metric", "start", "peak", "end", "detected_log_ts",
              "detected_at", "first_line_ts", "ttd_s", "resolved_at", "duration_s", "windows", "value", "baseline",
              "ratio", "z", "score", "components", "template_ids", "corroborated_by", "links", "anomaly", "incident"]


def export_csv(ds: str, kind: str) -> str | None:
    """The current replay's windows or alerts as CSV, every row with its timestamps."""
    rp = (STREAMS.get(ds) or {}).get("replay")
    if not rp:
        return None
    buf = io.StringIO()
    wr = csv.writer(buf)
    if kind == "alerts":
        wr.writerow(ALERT_COLS)
        for a in rp.alerts:
            row = dict(a)
            row["detected_at"] = _utc(a["detected_at"])
            row["links"] = ";".join(l["id"] for l in a.get("links", []))
            for k in ("components", "template_ids", "corroborated_by"):
                row[k] = ";".join(str(x) for x in a.get(k, []))
            wr.writerow([row.get(c, "") if row.get(c) is not None else "" for c in ALERT_COLS])
    else:
        wr.writerow(WINDOW_COLS + [f"{m['id']}_{m['name']}_p95".replace(" ", "_") for m in rp.det.metrics[:4]])
        for m in rp.history:
            row = {**m, "z_error": m["z"].get("error_spike"), "z_warn": m["z"].get("warn_spike"),
                   "z_volume": m["z"].get("volume_spike"), "fired": ";".join(m["fired"]),
                   "wall": _utc(m["wall"])}
            wr.writerow([row.get(c, "") if row.get(c) is not None else "" for c in WINDOW_COLS]
                        + [x["p95"] if x["p95"] is not None else "" for x in m["metrics"]])
    return buf.getvalue()


SLIM = ("id", "severity", "status", "detector", "title", "metric", "metric_name", "start", "peak", "end",
        "detected_log_ts", "detected_at", "first_line_ts", "ttd_s", "resolved_at", "duration_s", "windows", "value",
        "baseline", "ratio", "z", "score", "components", "template_ids", "anomaly", "incident", "skeptic")


def report(ds: str) -> dict | None:
    """Everything the current (or last) replay found, for the end-of-run report:
    every alert (the dashboard keeps only the newest), engine health, and how the
    live alerts line up with the full analysis over the same stretch of log."""
    st = STREAMS.get(ds) or {}
    rp = st.get("replay")
    if not rp:
        return None
    alerts = [{k: a.get(k) for k in SLIM} for a in rp.alerts]
    out = {"session": st.get("session"), "running": bool(st.get("running")), "ops": rp.ops(),
           "window": DATASETS[ds]["window"], "alerts": alerts, "by_detector": dict(rp.counts)}
    if rp.history:
        i0, i1 = rp.history[0]["i"], rp.history[-1]["i"]
        out["from"], out["to"] = rp.history[0]["w"], rp.history[-1]["w_end"]
        live_dets = set(online.LIVE_DETECTORS)
        batch = [a for a in rp.anoms if a["detector"] in live_dets and a["i_start"] <= i1 and a["i_end"] >= i0]
        matched = {a["anomaly"] for a in rp.alerts if a.get("anomaly")}
        out["full_analysis"] = {
            "anomalies_in_range": len(batch),
            "matched_by_live": len([a for a in batch if a["id"] in matched]),
            "all_in_range": len([a for a in rp.anoms if a["i_start"] <= i1 and a["i_end"] >= i0]),
            "incidents": sorted({a["incident"] for a in rp.alerts if a.get("incident")}),
            "note": "The live replay runs the 6 window detectors; the full analysis adds the session detectors, "
                    "the Skeptic and the Correlator over the whole log.",
        }
    return out


def alert(ds: str, aid: str) -> dict | None:
    rp = (STREAMS.get(ds) or {}).get("replay")
    if not rp:
        return None
    return next((a for a in rp.alerts if a["id"] == aid), None)
