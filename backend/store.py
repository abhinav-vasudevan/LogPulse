"""Read-side access to everything a run produced, plus raw-line lookups for evidence."""
from __future__ import annotations

import json
import math
from pathlib import Path

import duckdb
import pandas as pd

from .config import DATASETS, events_glob, processed_dir


def _read(ds: str, name: str):
    p = processed_dir(ds) / name
    if not p.exists():
        return None
    return json.loads(p.read_text(encoding="utf-8"))


def _clean(v):
    if isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
        return None
    if isinstance(v, pd.Timestamp):
        return v.isoformat()
    return v


def records(df: pd.DataFrame) -> list[dict]:
    return [{k: _clean(v) for k, v in row.items()} for row in df.to_dict(orient="records")]


def status(ds: str) -> dict:
    out = processed_dir(ds)
    ev = _read(ds, "evaluation.json")
    brief = _read(ds, "brief.json")
    return {
        "id": ds,
        **{k: DATASETS[ds][k] for k in ("title", "kind", "window", "label_kind")},
        "user": bool(DATASETS[ds].get("user", False)),
        "labelled": bool(DATASETS[ds].get("labelled", True)),
        "ingested": (out / "ingest.json").exists(),
        "analyzed": (out / "anomalies.json").exists(),
        "annotated": (out / "annotations.json").exists(),
        "briefed": bool(brief and brief.get("headline")),
        "profile": _read(ds, "profile.json"),
        "headline": ev.get("headline") if ev else None,
    }


def profile(ds: str):
    return _read(ds, "profile.json")


def evaluation(ds: str):
    return _read(ds, "evaluation.json")


def brief(ds: str):
    return _read(ds, "brief.json")


def metrics(ds: str):
    return _read(ds, "metrics.json") or []


def windows(ds: str) -> list[dict]:
    p = processed_dir(ds) / "windows.parquet"
    if not p.exists():
        return []
    return records(pd.read_parquet(p))


def component_windows(ds: str, top: int = 6) -> dict:
    p = processed_dir(ds) / "component_windows.parquet"
    if not p.exists():
        return {"components": [], "rows": []}
    df = pd.read_parquet(p)
    keep = df.groupby("component")["n"].sum().sort_values(ascending=False).head(top).index.tolist()
    df = df[df["component"].isin(keep)]
    return {"components": keep, "rows": records(df)}


def templates(ds: str) -> list[dict]:
    t = _read(ds, "templates.json") or []
    ann = _read(ds, "annotations.json") or {}
    slots: dict[int, list] = {}
    for m in metrics(ds):
        slots.setdefault(m["template_id"], []).append({k: m[k] for k in ("id", "name", "sample_median",
                                                                         "sample_p95", "position")})
    for x in t:
        x["annotation"] = ann.get(str(x["id"]))
        x["metrics"] = slots.get(x["id"], [])
    return t


def template_series(ds: str, tid: int) -> list[dict]:
    p = processed_dir(ds) / "template_windows.parquet"
    df = pd.read_parquet(p, filters=[("template_id", "==", tid)])
    return records(df[["w", "n"]])


def anomalies(ds: str, detector: str | None = None, severity: str | None = None,
              limit: int = 200) -> dict:
    a = _read(ds, "anomalies.json") or []
    total = len(a)
    if detector:
        a = [x for x in a if x["detector"] == detector]
    if severity:
        a = [x for x in a if x["severity"] == severity]
    return {"total": total, "matched": len(a), "items": a[:limit]}


def incidents(ds: str, limit: int = 200) -> dict:
    inc = _read(ds, "incidents.json") or []
    return {"total": len(inc), "items": inc[:limit]}


def forecast(ds: str):
    return _read(ds, "forecast.json")


def anomaly_detail(ds: str, a: dict) -> dict:
    """Everything needed to answer 'where and how was this detected?'."""
    from .sentinel import DETECTOR_INFO, K
    from .online import RULES
    win = pd.read_parquet(processed_dir(ds) / "windows.parquet")
    s, e = a["i_start"], a["i_end"]
    lo, hi = max(0, s - 24), min(len(win), e + 12)
    cols = [c for c in ("w", "n", "err", "warn") if c in win]
    metric = a.get("metric")
    mcol = f"{metric}_p95" if isinstance(metric, str) and metric.startswith("M") and f"{metric}_p95" in win else None
    if mcol:
        cols.append(mcol)
    sub = win.iloc[lo:hi][cols].rename(columns={mcol: "metric"} if mcol else {})
    if not mcol and isinstance(metric, str) and metric.startswith("T") and metric[1:].isdigit():
        tw = pd.read_parquet(processed_dir(ds) / "template_windows.parquet", filters=[("template_id", "==", int(metric[1:]))])
        sub = sub.merge(tw[["w", "n"]].rename(columns={"n": "metric"}), on="w", how="left").fillna({"metric": 0})
        mcol = metric
    ctx = records(sub)
    ann = _read(ds, "annotations.json") or {}
    temps = []
    tpl = {t["id"]: t for t in (_read(ds, "templates.json") or [])}
    for t in a.get("templates", []):
        x = tpl.get(t["id"], {})
        temps.append({**t, "components": x.get("components", []), "count": x.get("count"),
                      "n_error": x.get("n_error"), "annotation": ann.get(str(t["id"]))})
    by_id = {x["id"]: x for x in _read(ds, "anomalies.json") or []}
    def brief_of(i):  # noqa: E306
        b = by_id.get(i)
        return {"id": i, "title": b["title"], "start": b["start"], "severity": b["severity"],
                "detector": b["detector"]} if b else {"id": i}
    inc = None
    if a.get("incident"):
        inc = next((x for x in _read(ds, "incidents.json") or [] if x["id"] == a["incident"]), None)
    return {
        **a,
        "how": {"detector": a["detector"], "summary": DETECTOR_INFO.get(a["detector"]),
                "rule": RULES.get(a["detector"]) or DETECTOR_INFO.get(a["detector"]),
                "baseline_windows": K, "window": DATASETS[ds]["window"]},
        "templates": temps,
        "context": {"rows": ctx, "from": lo, "i_start": s, "i_end": e, "metric": metric if mcol else None,
                    "series": ("metric" if mcol else {"err": "err", "warn": "warn", "n": "n"}.get(metric, "err"))},
        "corroborated": [brief_of(x["id"]) for x in by_id.values()
                         if x["id"] != a["id"] and x["detector"] in a.get("corroborated_by", [])
                         and x["i_start"] <= e + 1 and x["i_end"] >= s - 1][:6],
        "precedes_detail": [{**p, **brief_of(p["id"])} for p in a.get("precedes", [])],
        "related_detail": [{**r, **brief_of(r["id"])} for r in a.get("related", [])],
        "incident_detail": inc,
        "lines": anomaly_lines(ds, a["id"]),
    }


def incident_detail(ds: str, iid: str):
    inc = next((x for x in _read(ds, "incidents.json") or [] if x["id"] == iid), None)
    if not inc:
        return None
    by_id = {x["id"]: x for x in _read(ds, "anomalies.json") or []}
    members = []
    for aid in inc["anomalies"]:
        a = by_id.get(aid)
        if a:
            members.append({k: a.get(k) for k in ("id", "detector", "title", "start", "end", "severity", "z", "value",
                                                   "baseline", "ratio", "metric", "corroborated_by", "skeptic",
                                                   "history", "session_count")}
                           | {"template": (a.get("templates") or [{}])[0]})
    return {**inc, "members": members, "advice": next(
        (r for r in ((_read(ds, "advice.json") or {}).get("recommendations") or []) if r.get("incident") == iid), None)}


def template_detail(ds: str, tid: int):
    t = next((x for x in templates(ds) if x["id"] == tid), None)
    if not t:
        return None
    anoms = [{"id": a["id"], "title": a["title"], "start": a["start"], "severity": a["severity"]}
             for a in _read(ds, "anomalies.json") or [] if any(x["id"] == tid for x in a.get("templates", [])[:3])]
    return {**t, "anomalies": anoms[:30], "anomaly_count": len(anoms),
            "series": template_series(ds, tid), "lines": lines(ds, template_ids=[tid], limit=8)}


def metric_detail(ds: str, mid: str):
    m = next((x for x in metrics(ds) if x["id"] == mid), None)
    if not m:
        return None
    win = pd.read_parquet(processed_dir(ds) / "windows.parquet")
    col = f"{mid}_p95"
    series = records(win[["w", col]].rename(columns={col: "v"})) if col in win else []
    anoms = [{"id": a["id"], "title": a["title"], "start": a["start"], "severity": a["severity"]}
             for a in _read(ds, "anomalies.json") or [] if a.get("metric") == mid]
    return {**m, "series": series, "anomalies": anoms}


def anomaly(ds: str, aid: str):
    for x in _read(ds, "anomalies.json") or []:
        if x["id"] == aid:
            return x
    return None


LINE_COLS = "line_id, ts, component, module, host, level, session_id, template_id, content"


def lines(ds: str, ids: list[int] | None = None, start: str | None = None, end: str | None = None,
          template_ids: list[int] | None = None, session: str | None = None,
          errors_only: bool = False, limit: int = 50) -> list[dict]:
    """Raw log lines: the evidence behind every claim. Labels are not returned."""
    where = []
    params: list = []
    if ids:
        where.append(f"line_id in ({','.join(str(int(i)) for i in ids[:500])})")
    if start:
        where.append("ts >= ?::timestamp")
        params.append(start)
    if end:
        where.append("ts < ?::timestamp")
        params.append(end)
    if template_ids:
        where.append(f"template_id in ({','.join(str(int(t)) for t in template_ids[:50])})")
    if session:
        where.append("session_id = ?")
        params.append(session)
    if errors_only:
        where.append("(is_error or is_warn)")
    sql = f"select {LINE_COLS} from read_parquet('{events_glob(ds)}')"
    if where:
        sql += " where " + " and ".join(where)
    sql += f" order by ts limit {max(1, min(int(limit), 500))}"
    return records(duckdb.connect().execute(sql, params).fetchdf())


def log_page(ds: str, at: str | None = None, after: int | None = None, before: int | None = None,
             level: str | None = None, component: str | None = None, q: str | None = None,
             limit: int = 200) -> dict:
    """The raw log, page by page, in file order, with exact timestamps. Lines that are
    evidence of an anomaly (inside its window and one of its messages, or an error
    line inside an error spike) carry that anomaly's id."""
    ev = f"read_parquet('{events_glob(ds)}')"
    where, params = [], []
    if level == "errors":
        where.append("is_error")
    elif level == "problems":
        where.append("(is_error or is_warn)")
    if component:
        where.append("component = ?")
        params.append(component)
    if q:
        where.append("content ilike ?")
        params.append(f"%{q}%")
    con = duckdb.connect()
    base = list(where)
    bparams = list(params)
    if after is not None:
        where.append(f"line_id > {int(after)}")
    elif before is not None:
        where.append(f"line_id < {int(before)}")
    elif at:
        where.append("ts >= ?::timestamp")
        params.append(at)
    order = "line_id desc" if before is not None and after is None else "line_id"
    limit = max(1, min(int(limit), 500))
    sql = (f"select line_id, ts, component, host, level, session_id, template_id, is_error, is_warn, content "
           f"from {ev}{' where ' + ' and '.join(where) if where else ''} order by {order} limit {limit}")
    df = con.execute(sql, params).fetchdf()
    if order.endswith("desc"):
        df = df.iloc[::-1]
    rows = records(df)
    total = con.execute(f"select count(*) from {ev}{' where ' + ' and '.join(base) if base else ''}", bparams).fetchone()[0]
    # tag evidence
    anoms = []
    for a in _read(ds, "anomalies.json") or []:
        anoms.append((pd.Timestamp(a["start"]), pd.Timestamp(a["end"]), a["id"], a["detector"], a["severity"],
                      {t["id"] for t in a.get("templates", [])[:3]}, set(a.get("sessions") or [])))
    for r in rows:
        ts = pd.Timestamp(r["ts"])
        tags = []
        for st, en, aid, det, sev, tids, sess in anoms:
            if st <= ts < en and (r["template_id"] in tids or (det in ("error_spike", "warn_spike") and (r["is_error"] or r["is_warn"]))
                                  or (r.get("session_id") and r["session_id"] in sess)):
                tags.append({"id": aid, "severity": sev, "detector": det})
        r["anomalies"] = sorted(tags, key=lambda x: {"high": 0, "medium": 1, "low": 2}[x["severity"]])[:3]
        r["ts"] = ts.isoformat(timespec="milliseconds") if ts.microsecond else ts.isoformat()
    first = con.execute(f"select min(ts), max(ts) from {ev}").fetchone()
    return {"lines": rows, "total": int(total), "first_ts": str(first[0]), "last_ts": str(first[1]),
            "next": rows[-1]["line_id"] if rows else None, "prev": rows[0]["line_id"] if rows else None}


def components_list(ds: str) -> list[str]:
    prof = profile(ds) or {}
    return [c["component"] for c in prof.get("components", [])][:40]


def anomaly_lines(ds: str, aid: str, limit: int = 12) -> list[dict]:
    """Representative raw lines for an anomaly: its evidence templates inside its window,
    errors first; for session anomalies, the flagged sessions' own lines."""
    a = anomaly(ds, aid)
    if not a:
        return []
    if a.get("sessions"):
        out: list[dict] = []
        for s in a["sessions"][:2]:
            out += lines(ds, session=s, limit=limit)
        return out[:limit * 2]
    # evidence templates are ordered by relevance (a metric's own message first), so
    # each gets a share of the lines, most relevant first, errors before the rest
    tids = [t["id"] for t in a.get("templates", [])[:3]]
    got: list[dict] = []
    seen: set[int] = set()
    if a["detector"] in ("error_spike", "warn_spike"):
        # the counted lines themselves: errors (or warnings) inside the flagged windows
        for x in lines(ds, start=a["start"], end=a["end"], errors_only=True, limit=limit // 2 + 1):
            got.append(x)
            seen.add(x["line_id"])
        limit_left = limit - len(got)
        tids = tids[:2]
    else:
        limit_left = limit
    share = max(2, -(-limit_left // max(1, len(tids))))
    for tid in tids:
        for errors in (True, False):
            if sum(1 for g in got if g["template_id"] == tid) >= share:
                break
            for x in lines(ds, start=a["start"], end=a["end"], template_ids=[tid], errors_only=errors,
                           limit=share):
                if x["line_id"] not in seen and sum(1 for g in got if g["template_id"] == tid) < share:
                    got.append(x)
                    seen.add(x["line_id"])
    return got[:limit]


def exists(ds: str) -> bool:
    return ds in DATASETS


def path_of(ds: str) -> Path:
    return processed_dir(ds)


def terrain(ds: str, cols: int = 72, rows: int = 8, max_anoms: int = 36, max_links: int = 14) -> dict:
    """A compact time x component grid for the home page's 3D log terrain:
    log volume per cell (log scale, 0..1), error share, and where the top
    anomalies and early-signal links fall. Real data, downsampled."""
    import numpy as np

    p = processed_dir(ds) / "component_windows.parquet"
    if not p.exists():
        return {}
    df = pd.read_parquet(p)
    wins = sorted(df["w"].unique())
    if not wins:
        return {}
    keep = df.groupby("component")["n"].sum().sort_values(ascending=False).head(rows).index.tolist()
    widx = {w: i for i, w in enumerate(wins)}
    col_of = lambda i: min(cols - 1, int(i * cols / len(wins)))  # noqa: E731
    n = np.zeros((len(keep), cols))
    err = np.zeros((len(keep), cols))
    rix = {c: i for i, c in enumerate(keep)}
    sub = df[df["component"].isin(keep)]
    for c, w, cnt, e in zip(sub["component"], sub["w"], sub["n"], sub["err"].fillna(0)):
        j = col_of(widx[w])
        n[rix[c], j] += cnt
        err[rix[c], j] += e
    vol = np.log1p(n)
    vol = vol / vol.max() if vol.max() > 0 else vol
    share = np.divide(err, n, out=np.zeros_like(err), where=n > 0)

    items = anomalies(ds, None, None, 5000)["items"]
    by_id = {}
    for a in items:
        lo, hi = col_of(a["i_start"]), col_of(a["i_end"])
        r = int(np.argmax(err[:, lo:hi + 1].sum(axis=1) + 1e-6 * n[:, lo:hi + 1].sum(axis=1)))
        by_id[a["id"]] = {"id": a["id"], "col": lo, "row": r, "severity": a["severity"],
                          "title": a["title"], "score": a["score"]}
    seen, marks = set(), []
    quota = {"high": round(max_anoms * 0.7), "medium": max_anoms - round(max_anoms * 0.7)}
    for sev, n_max in quota.items():  # mostly high, some medium; one mark per cell keeps it readable
        got = 0
        for a in sorted((x for x in by_id.values() if x["severity"] == sev), key=lambda x: -x["score"]):
            if (a["col"], a["row"]) in seen:
                continue
            seen.add((a["col"], a["row"]))
            marks.append(a)
            got += 1
            if got >= n_max:
                break
    links = []
    for a in items:
        for later in a.get("precedes") or []:  # a is the precursor; `later` is the anomaly it came before
            s, t = by_id.get(a["id"]), by_id.get(later["id"])
            if s and t and s["col"] < t["col"]:
                links.append({"from": [s["col"], s["row"]], "to": [t["col"], t["row"]], "lead": later["lead"],
                              "from_id": a["id"], "to_id": later["id"]})
    by_target = {}
    for l in links:  # noqa: E741 - one arc per failure, the longest lead
        k = tuple(l["to"])
        if k not in by_target or (l["to"][0] - l["from"][0]) > (by_target[k]["to"][0] - by_target[k]["from"][0]):
            by_target[k] = l
    links = sorted(by_target.values(), key=lambda l: l["to"][0])  # noqa: E741
    if len(links) > max_links:  # spread along time
        step = len(links) / max_links
        links = [links[int(i * step)] for i in range(max_links)]
    prof = profile(ds) or {}
    return {
        "dataset": ds, "rows": keep, "cols": cols,
        "volume": np.round(vol, 3).tolist(), "errors": np.round(share, 3).tolist(),
        "anomalies": marks, "links": links,
        "start": str(wins[0]), "end": str(wins[-1]), "windows": len(wins),
        "window": prof.get("window"), "lines": prof.get("lines"), "total_anomalies": len(items),
    }
