"""
Sentinel detectors: deterministic and ML anomaly detection over every window.
No LLM runs here; every line of every dataset is covered.

Each detector returns candidate anomalies. Labels are never read by a
detector; they are joined afterwards, only to score the detectors honestly.

  error_spike     robust z (median/MAD, trailing baseline) on log error counts
  warn_spike      same for warnings
  volume_spike    same for total volume
  metric_shift    robust z on the p95 of each mined metric (e.g. API latency)
  template_burst  a known template far above its own trailing rate (Poisson tail)
  new_template    a template never seen before appears after the warm-up period
  sequence        sessions whose template mix is unusual (TF-IDF + truncated SVD
                  residual, the classic PCA log-anomaly method)
"""
from __future__ import annotations

import json
from functools import lru_cache

import duckdb
import numpy as np
import pandas as pd
from scipy import sparse
from scipy.stats import poisson
from sklearn.feature_extraction.text import TfidfTransformer

from .config import DATASETS, events_glob, processed_dir, span_windows

K = 48          # trailing windows in the baseline
MIN_P = 8       # windows needed before a baseline counts
Z_FLAG = 4.0


# ---------------------------------------------------------------- loading

@lru_cache(maxsize=8)
def _load(ds: str, stamp: float) -> dict:
    out = processed_dir(ds)
    win = pd.read_parquet(out / "windows.parquet")
    tw = pd.read_parquet(out / "template_windows.parquet")
    metrics = json.loads((out / "metrics.json").read_text(encoding="utf-8"))
    templates = {t["id"]: t for t in json.loads((out / "templates.json").read_text(encoding="utf-8"))}
    mat = tw.pivot_table(index="w", columns="template_id", values="n", fill_value=0, aggfunc="sum")
    mat = mat.reindex(win["w"], fill_value=0)
    return {"win": win, "mat": mat, "metrics": metrics, "templates": templates,
            "wsec": DATASETS[ds]["window_s"], "K": baseline_windows(ds),
            # flags closer than this are one alarm (default: bridge one quiet window)
            "merge": max(1, span_windows(ds, "merge_s", 2) - 1)}


def baseline_windows(ds: str) -> int:
    return span_windows(ds, "baseline_s", K)


def load(ds: str) -> dict:
    p = processed_dir(ds) / "windows.parquet"
    return _load(ds, p.stat().st_mtime)


# ---------------------------------------------------------------- helpers

def robust_z(x: np.ndarray, floor: float, k: int = K) -> tuple[np.ndarray, np.ndarray]:
    s = pd.Series(x, dtype="float64")
    hist = s.shift(1)
    med = hist.rolling(k, min_periods=MIN_P).median()
    mad = hist.rolling(k, min_periods=MIN_P).apply(lambda a: np.median(np.abs(a - np.median(a))), raw=True)
    scale = np.maximum(1.4826 * mad.to_numpy(), floor)
    z = (s.to_numpy() - med.to_numpy()) / scale
    return np.nan_to_num(z, nan=0.0), med.to_numpy()


def episodes(flags: np.ndarray, gap: int = 1) -> list[tuple[int, int]]:
    """Merge flagged window indices into [start, end] runs, bridging small gaps."""
    idx = np.flatnonzero(flags)
    if not len(idx):
        return []
    runs, s, e = [], idx[0], idx[0]
    for i in idx[1:]:
        if i - e <= gap + 1:
            e = i
        else:
            runs.append((s, e))
            s = e = i
    runs.append((s, e))
    return runs


def _ts(x) -> str:
    return pd.Timestamp(x).isoformat()


def _top_templates(d: dict, s: int, e: int, k: int = 4) -> list[dict]:
    mat = d["mat"]
    ep = mat.iloc[s:e + 1].sum(axis=0)
    lo = max(0, s - d.get("K", K))
    base = mat.iloc[lo:s].mean(axis=0) if s > lo else mat.iloc[: e + 1].mean(axis=0) * 0
    width = e - s + 1
    excess = ep - base * width
    top = excess.sort_values(ascending=False).head(k)
    out = []
    for tid, ex in top.items():
        if ex <= 0:
            continue
        t = d["templates"].get(int(tid), {})
        out.append({"id": int(tid), "n": int(ep[tid]), "baseline_per_window": round(float(base[tid]), 2),
                    "template": t.get("template", "")[:240]})
    return out


def _candidate(d, det: str, title: str, s: int, e: int, peak: int, value, baseline, z, extra=None) -> dict:
    win = d["win"]
    w = win["w"]
    step = pd.Timedelta(seconds=d["wsec"])
    c = {
        "detector": det,
        "title": title,
        "start": _ts(w.iloc[s]),
        "end": _ts(w.iloc[e] + step),
        "peak": _ts(w.iloc[peak]),
        "i_start": int(s),
        "i_end": int(e),
        "value": None if value is None else round(float(value), 4),
        "baseline": None if baseline is None or not np.isfinite(baseline) else round(float(baseline), 4),
        "z": round(float(min(z, 99.0)), 2),
        "templates": _top_templates(d, s, e),
    }
    if det in ("error_spike", "warn_spike"):
        # lead with the messages that are actually logged as errors (warnings): they are what was counted
        key = "n_error" if det == "error_spike" else "n_warn"
        tops = _top_templates(d, s, e, k=10)
        tops.sort(key=lambda t: d["templates"].get(t["id"], {}).get(key, 0) == 0)
        c["templates"] = tops[:4]
    if extra:
        c.update(extra)
    # a metric anomaly's first piece of evidence is the message the metric comes from
    mid = c.get("metric")
    if isinstance(mid, str) and mid.startswith("M"):
        m = next((x for x in d["metrics"] if x["id"] == mid), None)
        if m:
            others = [t for t in c["templates"] if t["id"] != m["template_id"]][:3]
            c["templates"] = [{"id": int(m["template_id"]), "n": None, "baseline_per_window": None,
                               "template": m["template"][:240], "source_of_metric": True}] + others
    return c


# ---------------------------------------------------------------- detectors

def _rate_detector(d: dict, col: str, det: str, label: str, min_abs: int) -> list[dict]:
    x = d["win"][col].to_numpy(dtype="float64")
    z, med = robust_z(np.log1p(x), floor=0.25, k=d["K"])
    base = np.expm1(med)
    flags = (z >= Z_FLAG) & (x >= min_abs) & (x >= 2 * np.nan_to_num(base, nan=0) + 1)
    out = []
    for s, e in episodes(flags, gap=d.get("merge", 1)):
        seg = z[s:e + 1]
        p = s + int(np.argmax(seg))
        out.append(_candidate(d, det, f"{label} spike", s, e, p, x[p], base[p], z[p],
                              {"metric": col, "ratio": round(float(x[p] / max(1.0, base[p])), 1)}))
    return out


def det_error_spike(ds: str) -> list[dict]:
    return _rate_detector(load(ds), "err", "error_spike", "Error", 5)


def det_warn_spike(ds: str) -> list[dict]:
    return _rate_detector(load(ds), "warn", "warn_spike", "Warning", 5)


def det_volume_spike(ds: str) -> list[dict]:
    return _rate_detector(load(ds), "n", "volume_spike", "Volume", 50)


def det_metric_shift(ds: str) -> list[dict]:
    d = load(ds)
    out = []
    for m in d["metrics"]:
        col = f"{m['id']}_p95"
        if col not in d["win"]:
            continue
        x = d["win"][col].to_numpy(dtype="float64")
        valid = ~np.isnan(x)
        if valid.sum() < MIN_P * 2:
            continue
        xf = pd.Series(x).ffill().bfill().to_numpy()
        floor = max(1e-6, 0.05 * float(np.nanmedian(x)))
        z, med = robust_z(xf, floor=floor, k=d["K"])
        flags = valid & (z >= Z_FLAG) & (xf >= 1.5 * np.nan_to_num(med, nan=np.inf))
        for s, e in episodes(flags):
            p = s + int(np.argmax(z[s:e + 1]))
            out.append(_candidate(d, "metric_shift", f"{m['name']} p95 rise", s, e, p, xf[p], med[p], z[p],
                                  {"metric": m["id"], "metric_name": m["name"],
                                   "ratio": round(float(xf[p] / max(1e-9, med[p])), 1)}))
    return out


def det_template_burst(ds: str) -> list[dict]:
    d = load(ds)
    mat = d["mat"].to_numpy(dtype="float64")
    lam = pd.DataFrame(mat).shift(1).rolling(d["K"], min_periods=MIN_P).mean().to_numpy()
    lam = np.nan_to_num(lam, nan=np.nan)
    ok = ~np.isnan(lam)
    lam_f = np.where(ok, lam, 0.0)
    cond = ok & (mat >= 10) & (mat >= 5 * (lam_f + 0.5))
    rows, cols = np.nonzero(cond)
    if not len(rows):
        return []
    sf = poisson.sf(mat[rows, cols] - 1, lam_f[rows, cols] + 0.5)
    keep = sf < 1e-6
    rows, cols = rows[keep], cols[keep]
    flags = np.zeros(len(mat), dtype=bool)
    flags[rows] = True
    tids = d["mat"].columns.to_numpy()
    out = []
    for s, e in episodes(flags, gap=max(0, d.get("merge", 1) - 1)):
        sel = (rows >= s) & (rows <= e)
        r, c = rows[sel], cols[sel]
        ratio = mat[r, c] / (lam_f[r, c] + 0.5)
        j = int(np.argmax(ratio))
        p = int(r[j])
        tid = int(tids[c[j]])
        t = d["templates"].get(tid, {})
        z = float(np.log2(ratio[j]) * 2)  # comparable scale to robust z
        out.append(_candidate(d, "template_burst", "Template burst", s, e, p, mat[p, c[j]], lam_f[p, c[j]], z,
                              {"metric": f"T{tid}", "burst_template": tid,
                               "burst_text": t.get("template", "")[:200],
                               "bursting": sorted({int(tids[x]) for x in c})[:10],
                               "ratio": round(float(ratio[j]), 1)}))
    return out


def det_new_template(ds: str) -> list[dict]:
    d = load(ds)
    mat = d["mat"]
    n = len(mat)
    warm = max(MIN_P, int(0.1 * n))
    seen = (mat.to_numpy() > 0)
    first = np.where(seen.any(axis=0), seen.argmax(axis=0), -1)
    tids = mat.columns.to_numpy()
    out = []
    by_w: dict[int, list[int]] = {}
    for tid, f in zip(tids, first):
        if f >= warm:
            by_w.setdefault(int(f), []).append(int(tid))
    for wi, tl in sorted(by_w.items()):
        counts = mat.iloc[wi][tl]
        tot = int(counts.sum())
        if tot < 3:
            continue
        t0 = int(counts.idxmax())
        z = 4.0 + min(6.0, np.log2(1 + tot))
        out.append(_candidate(d, "new_template", "Never-seen message", wi, wi, wi, tot, 0, z,
                              {"metric": f"T{t0}", "new_templates": tl[:10],
                               "burst_text": d["templates"].get(t0, {}).get("template", "")[:200]}))
    return out


def det_sequence(ds: str) -> list[dict]:
    if not DATASETS[ds].get("session_name"):
        return []
    d = load(ds)
    con = duckdb.connect()
    ev = f"read_parquet('{events_glob(ds)}')"
    cnt = con.execute(f"""select session_id, template_id, count(*) c from {ev}
                          where session_id is not null group by 1, 2""").fetchdf()
    meta = con.execute(f"""select session_id, min(ts) t0, max(ts) t1, count(*) n, max(label) label
                           from {ev} where session_id is not null group by 1""").fetchdf()
    if len(meta) < 50:
        return []
    sid_idx = {s: i for i, s in enumerate(meta["session_id"])}
    tid_list = sorted(cnt["template_id"].unique())
    tid_idx = {t: i for i, t in enumerate(tid_list)}
    X = sparse.csr_matrix(
        (cnt["c"].to_numpy(dtype="float64"),
         (cnt["session_id"].map(sid_idx).to_numpy(), cnt["template_id"].map(tid_idx).to_numpy())),
        shape=(len(meta), len(tid_list)),
    )
    # Classic PCA log-anomaly detection (Xu et al., SOSP 2009): TF-IDF weight the
    # session x template counts, centre, keep the components that explain 95% of
    # variance, and flag sessions whose squared residual (SPE) exceeds the
    # Q-statistic threshold at alpha = 0.001.
    Xt = TfidfTransformer().fit_transform(X).toarray().astype("float32")
    Xc = Xt - Xt.mean(axis=0)
    cov = (Xc.T @ Xc) / max(1, len(Xc) - 1)
    eigval, eigvec = np.linalg.eigh(cov.astype("float64"))
    order = np.argsort(eigval)[::-1]
    eigval, eigvec = np.clip(eigval[order], 0, None), eigvec[:, order]
    cum = np.cumsum(eigval) / max(1e-12, eigval.sum())
    r = int(np.searchsorted(cum, 0.95) + 1)
    P = eigvec[:, :r]
    resid = Xc - (Xc @ P) @ P.T
    spe = (resid ** 2).sum(axis=1)
    lam = eigval[r:]
    th1, th2, th3 = lam.sum(), (lam ** 2).sum(), (lam ** 3).sum()
    if th1 <= 0 or th2 <= 0:
        q = float(np.inf)
    else:
        h0 = 1 - 2 * th1 * th3 / (3 * th2 ** 2)
        c_a = 3.0902  # alpha = 0.001
        q = th1 * (c_a * np.sqrt(2 * th2 * h0 ** 2) / th1 + 1 + th2 * h0 * (h0 - 1) / th1 ** 2) ** (1 / h0)
    zz = spe / q if np.isfinite(q) and q > 0 else np.zeros_like(spe)
    flag = zz > 1.0
    meta["z"] = zz
    meta["flag"] = flag
    # persist per-session scores (for scoring and the UI)
    meta[["session_id", "t0", "t1", "n", "label", "z", "flag"]].to_parquet(
        processed_dir(ds) / "sessions.parquet", index=False)

    # roll flagged sessions up into windows so they sit on the same timeline
    win = d["win"]
    wsec = DATASETS[ds]["window_s"]
    fl = meta[meta["flag"]].copy()
    if fl.empty:
        return []
    fl["w"] = fl["t0"].dt.floor(f"{wsec}s")
    per_w = fl.groupby("w").agg(k=("session_id", "count"), zmax=("z", "max"))
    widx = {pd.Timestamp(w): i for i, w in enumerate(win["w"])}
    flags = np.zeros(len(win), dtype=bool)
    kcount = np.zeros(len(win))
    for w, row in per_w.iterrows():
        i = widx.get(pd.Timestamp(w))
        if i is not None:
            flags[i] = True
            kcount[i] = row["k"]
    out = []
    sname = DATASETS[ds]["session_name"]
    for s, e in episodes(flags, gap=0):
        p = s + int(np.argmax(kcount[s:e + 1]))
        t_lo, t_hi = win["w"].iloc[s], win["w"].iloc[e] + pd.Timedelta(seconds=wsec)
        ss = fl[(fl["t0"] >= t_lo) & (fl["t0"] < t_hi)].sort_values("z", ascending=False)
        out.append(_candidate(d, "sequence", f"Unusual {sname} sequences", s, e, p,
                              float(kcount[s:e + 1].sum()), 0, 4.0 + 2 * float(np.log2(max(1.0, ss["z"].max()))),
                              {"metric": "sessions", "sessions": ss["session_id"].head(8).tolist(),
                               "session_count": int(len(ss))}))
    return out


SESSION_Z = 6.0  # strict: every mined metric is tested on every session


def _metric_sql(slot: dict) -> str:
    pos = slot["position"] + 1
    return (f"try_cast(regexp_replace(string_split(regexp_replace(trim(content), '\\s+', ' ', 'g'), ' ')"
            f"[{pos}], '[^0-9.\\-]', '', 'g') as double)")


def det_session_timing(ds: str) -> list[dict]:
    """Score each session on every mined metric (e.g. 'Took <*> seconds to spawn').
    A session whose value sits far above the population (robust z >= 6) is flagged.
    Upper tail only: slower, larger, longer."""
    if not DATASETS[ds].get("session_name"):
        return []
    d = load(ds)
    # Entity metrics only: a message must be about the session itself ("[instance: X]
    # Took 31 s to spawn"), not a system-level reading that merely mentions it (API
    # latency on "GET /servers/X" reflects API load). System metrics stay with
    # metric_shift on the timeline.
    con = duckdb.connect()
    ev = f"read_parquet('{events_glob(ds)}')"
    if DATASETS[ds].get("user"):
        # Added log: no hand-picked marker words. A message is about the session if
        # nearly all of its lines carry a session id (masking hides id prefixes).
        tids = ",".join(str(int(s["template_id"])) for s in d["metrics"]) or "-1"
        share = dict(con.execute(f"""select template_id, avg((session_id is not null)::int) from {ev}
                                     where template_id in ({tids}) group by 1""").fetchall())
        slots = [s for s in d["metrics"] if share.get(int(s["template_id"]), 0) >= 0.9]
    else:
        markers = [m.lower() for m in DATASETS[ds].get("session_markers", [])]
        slots = [s for s in d["metrics"] if any(m in s["template"].lower() for m in markers)]
    if not slots:
        return []
    meta = con.execute(f"""select session_id, min(ts) t0, max(label) label from {ev}
                           where session_id is not null group by 1""").fetchdf().set_index("session_id")
    zs, vals = {}, {}
    for s in slots:
        # a session's typical value (median), not its single worst request
        per = con.execute(f"""select session_id, median(v) v from (
                                select session_id, {_metric_sql(s)} v from {ev}
                                where template_id = {int(s['template_id'])} and session_id is not null)
                              where v is not null and v > 0 group by 1""").fetchdf().set_index("session_id")["v"]
        if len(per) < 50:
            continue
        # timings and sizes vary multiplicatively, so measure deviation in log space;
        # the floor means a session must be at least ~5% x z slower to count
        lv = np.log(per)
        med = float(lv.median())
        mad = float((lv - med).abs().median())
        scale = max(1.4826 * mad, 0.05)
        zs[s["id"]] = (lv - med) / scale
        vals[s["id"]] = per
    if not zs:
        return []
    Z = pd.DataFrame(zs).reindex(meta.index)
    V = pd.DataFrame(vals).reindex(meta.index)
    has = Z.notna().any(axis=1)
    meta["z"] = Z.max(axis=1).fillna(0.0)
    meta["feature"] = Z.fillna(-np.inf).idxmax(axis=1).where(has, None)
    meta["value"] = [V.at[i, f] if isinstance(f, str) else np.nan for i, f in zip(meta.index, meta["feature"])]
    meta["flag"] = meta["z"] >= SESSION_Z
    meta = meta.reset_index()
    meta[["session_id", "t0", "label", "z", "feature", "value", "flag"]].to_parquet(
        processed_dir(ds) / "session_timing.parquet", index=False)
    names = {s["id"]: s["name"] for s in slots}
    fl = meta[meta["flag"]].copy()
    return _sessions_to_candidates(
        d, ds, fl, "session_timing",
        lambda ss: f"Slow {DATASETS[ds]['session_name']}: {names.get(ss['feature'].iloc[0], 'metric')}",
        lambda ss: 4.0 + 2 * float(np.log2(max(1.0, ss["z"].max() / SESSION_Z))) + 2,
        extra=lambda ss: {"metric": ss["feature"].iloc[0], "metric_name": names.get(ss["feature"].iloc[0]),
                          "value": float(ss["value"].iloc[0])})


def _sessions_to_candidates(d, ds, fl, det, title_fn, z_fn, extra=None) -> list[dict]:
    """Roll flagged sessions up onto the window timeline (by session start)."""
    if fl.empty:
        return []
    win = d["win"]
    wsec = DATASETS[ds]["window_s"]
    fl = fl.copy()
    fl["w"] = pd.to_datetime(fl["t0"]).dt.floor(f"{wsec}s")
    widx = {pd.Timestamp(w): i for i, w in enumerate(win["w"])}
    flags = np.zeros(len(win), dtype=bool)
    kcount = np.zeros(len(win))
    for w, k in fl.groupby("w").size().items():
        i = widx.get(pd.Timestamp(w))
        if i is not None:
            flags[i] = True
            kcount[i] = k
    out = []
    for s, e in episodes(flags, gap=0):
        p = s + int(np.argmax(kcount[s:e + 1]))
        t_lo, t_hi = win["w"].iloc[s], win["w"].iloc[e] + pd.Timedelta(seconds=wsec)
        ss = fl[(fl["w"] >= t_lo) & (fl["w"] < t_hi)].sort_values("z", ascending=False)
        if ss.empty:
            continue
        ex = {"sessions": ss["session_id"].head(8).tolist(), "session_count": int(len(ss))}
        if extra:
            ex.update(extra(ss))
        val = ex.pop("value", float(len(ss)))
        out.append(_candidate(d, det, title_fn(ss), s, e, p, val, None, z_fn(ss), ex))
    return out


DETECTORS = {
    "error_spike": det_error_spike,
    "warn_spike": det_warn_spike,
    "volume_spike": det_volume_spike,
    "metric_shift": det_metric_shift,
    "template_burst": det_template_burst,
    "new_template": det_new_template,
    "sequence": det_sequence,
    "session_timing": det_session_timing,
}

DETECTOR_INFO = {
    "error_spike": "Error count far above its trailing median (robust z ≥ 4)",
    "warn_spike": "Warning count far above its trailing median (robust z ≥ 4)",
    "volume_spike": "Total log volume far above its trailing median",
    "metric_shift": "p95 of a metric mined from log parameters rises ≥ 1.5× its baseline",
    "template_burst": "One message type at ≥ 5× its own trailing rate (Poisson p < 1e-6)",
    "new_template": "A message type never seen before appears after the warm-up period",
    "sequence": "Sessions whose message mix is unlike the rest (TF-IDF + PCA residual, Q-statistic)",
    "session_timing": "Sessions whose typical value of a mined metric is far above the rest (log-scale robust z ≥ 6)",
}


def run_detector(ds: str, name: str) -> list[dict]:
    return DETECTORS[name](ds)


# ---------------------------------------------------------------- triage + scoring

def _human(seconds: float) -> str:
    s = int(seconds)
    if s < 3600:
        return f"{s // 60} min"
    if s < 86400:
        h = s / 3600
        return f"{h:.0f} h" if h >= 10 or h == int(h) else f"{h:.1f} h"
    return f"{s / 86400:.1f} days"


def _prf(tp: int, fp: int, fn: int) -> dict:
    p = tp / (tp + fp) if tp + fp else None
    r = tp / (tp + fn) if tp + fn else None
    return {"tp": tp, "fp": fp, "fn": fn,
            "precision": None if p is None else round(p, 3),
            "recall": None if r is None else round(r, 3),
            "f1": round(2 * p * r / (p + r), 3) if p and r else None}


def _session_scores(ds: str) -> dict | None:
    """Score at the label's own unit (instance / block): per detector and combined."""
    if not DATASETS[ds].get("session_name"):
        return None
    out = processed_dir(ds)
    parts = {}
    for det, fname in (("sequence", "sessions.parquet"), ("session_timing", "session_timing.parquet")):
        p = out / fname
        if p.exists():
            parts[det] = pd.read_parquet(p, columns=["session_id", "label", "flag"]).set_index("session_id")
    if not parts:
        return None
    labels = pd.concat([v["label"] for v in parts.values()], axis=1).max(axis=1)
    combined = pd.Series(False, index=labels.index)
    res = {"unit": DATASETS[ds]["session_name"], "sessions": int(len(labels)),
           "labelled": int((labels == 1).sum()), "detectors": {}}
    for det, v in parts.items():
        f = v["flag"].reindex(labels.index, fill_value=False)
        combined |= f
        res["detectors"][det] = {"flagged": int(f.sum()), **_prf(
            int((f & (labels == 1)).sum()), int((f & (labels == 0)).sum()), int((~f & (labels == 1)).sum()))}
    res["combined"] = {"flagged": int(combined.sum()), **_prf(
        int((combined & (labels == 1)).sum()), int((combined & (labels == 0)).sum()),
        int((~combined & (labels == 1)).sum()))}
    return res


def label_episodes(ds: str, win: pd.DataFrame) -> list[tuple[int, int]]:
    """Labelled windows merged into alert episodes. With `episode_bridge_s` set, two
    labelled windows less than that many seconds apart (by clock time, not by window
    count, since silent periods have no windows) are one episode; otherwise one
    unlabelled window is bridged."""
    lab = win["lab_lines"].to_numpy() > 0
    bridge = DATASETS[ds].get("episode_bridge_s")
    if not bridge:
        return episodes(lab, gap=1)
    idx = np.flatnonzero(lab)
    if not len(idx):
        return []
    t = win["w"].to_numpy().astype("datetime64[s]").astype(np.int64)
    runs, s0, e0 = [], idx[0], idx[0]
    for i in idx[1:]:
        if t[i] - t[e0] <= bridge:
            e0 = i
        else:
            runs.append((s0, e0))
            s0 = e0 = i
    runs.append((s0, e0))
    return runs


def _incident_scores(ranked: list[dict], lab: np.ndarray, n: int, wsec: int, gap: int = 1,
                     eps: list | None = None) -> dict:
    """Incident level: a labelled episode is a run of labelled windows. It is caught
    if any anomaly overlaps it (or starts one window before). An anomaly that touches
    no episode is a false alarm."""
    eps = eps if eps is not None else episodes(lab, gap=gap)
    hit = np.zeros(len(eps), dtype=bool)
    false_alarms = 0
    for c in ranked:
        s, e = c["i_start"], c["i_end"]
        touched = False
        for k, (a, b) in enumerate(eps):
            if s <= b and e >= a - 1:
                hit[k] = True
                touched = True
        if not touched:
            false_alarms += 1
    days = max(1e-9, n * wsec / 86400)
    caught = int(hit.sum())
    tp_alarms = len(ranked) - false_alarms
    p = tp_alarms / len(ranked) if ranked else None
    r = caught / len(eps) if eps else None
    return {"episodes": len(eps), "caught": caught, "alarms": len(ranked), "false_alarms": false_alarms,
            "false_alarms_per_day": round(false_alarms / days, 2),
            "precision": None if p is None else round(p, 3), "recall": None if r is None else round(r, 3),
            "f1": round(2 * p * r / (p + r), 3) if p and r else None}


def triage(ds: str, candidates: list[dict], horizon_windows: int | None = None) -> dict:
    """Rank candidates, mark corroboration, join labels for scoring, persist."""
    d = load(ds)
    horizon_windows = horizon_windows or span_windows(ds, "horizon_s", 12)
    win = d["win"]
    lab = win["lab_lines"].to_numpy() > 0
    wsec = DATASETS[ds]["window_s"]
    n = len(win)

    cands = sorted(candidates, key=lambda c: (c["i_start"], -c["z"]))
    for c in cands:
        others = {o["detector"] for o in cands
                  if o is not c and o["i_start"] <= c["i_end"] + 1 and o["i_end"] >= c["i_start"] - 1
                  and o["detector"] != c["detector"]}
        c["corroborated_by"] = sorted(others)
        zc = min(c["z"], 20.0) / 20.0
        c["score"] = round(0.7 * zc + 0.3 * min(1.0, len(others) / 2), 3)
        c["severity"] = "high" if c["score"] >= 0.6 else "medium" if c["score"] >= 0.4 else "low"
        s, e = c["i_start"], c["i_end"]
        lab_lines = int(win["lab_lines"].iloc[s:e + 1].sum())
        nxt = np.flatnonzero(lab[e + 1: min(n, e + 1 + horizon_windows)])
        c["truth"] = {
            "labelled_lines": lab_lines,
            "overlaps_label": lab_lines > 0,
            # an early signal: no labels inside, but labels start soon after
            "lead_to_label_s": int((nxt[0] + 1) * wsec) if lab_lines == 0 and len(nxt) else None,
        }

    ranked = sorted(cands, key=lambda c: -c["score"])
    for i, c in enumerate(ranked):
        c["id"] = f"A-{i + 1:04d}"

    # Early signals, label-blind: an anomaly that ends shortly BEFORE a high-severity
    # anomaly starts. The lead time is what an operator would have had.
    highs = [c for c in ranked if c["severity"] == "high"]
    for c in ranked:
        pre = []
        for o in highs:
            gap = o["i_start"] - c["i_end"]
            if o is c or not (1 <= gap <= horizon_windows):
                continue
            if c["detector"] == o["detector"] and c["severity"] == "high":
                continue  # same signal continuing, not a precursor
            pre.append({"id": o["id"], "lead_s": int(gap * wsec), "lead": _human(gap * wsec),
                        "what": o["title"]})
        c["precedes"] = sorted(pre, key=lambda p: p["lead_s"])[:3]

    # window-level scoring per detector and overall
    def score(flags: np.ndarray) -> dict:
        tp = int((flags & lab).sum())
        fp = int((flags & ~lab).sum())
        fn = int((~flags & lab).sum())
        p = tp / (tp + fp) if tp + fp else None
        r = tp / (tp + fn) if tp + fn else None
        f1 = 2 * p * r / (p + r) if p and r else None
        return {"flagged": int(flags.sum()), "tp": tp, "fp": fp, "fn": fn,
                "precision": None if p is None else round(p, 3),
                "recall": None if r is None else round(r, 3),
                "f1": None if f1 is None else round(f1, 3)}

    per_det = {}
    union = np.zeros(n, dtype=bool)
    for name in DETECTORS:
        f = np.zeros(n, dtype=bool)
        for c in ranked:
            if c["detector"] == name:
                f[c["i_start"]:c["i_end"] + 1] = True
        union |= f
        per_det[name] = score(f)
    evaluation = {
        "unit": f"window ({DATASETS[ds]['window']})",
        "labelled_windows": int(lab.sum()),
        "windows": n,
        "overall": score(union),
        "detectors": per_det,
        "early_signals": int(sum(1 for c in ranked if c["precedes"])),
        "early_signals_before_labels": int(sum(1 for c in ranked if c["truth"]["lead_to_label_s"])),
        "note": "Labels are joined after detection for scoring only; no detector reads them.",
    }
    evaluation["window_level"] = {"overall": evaluation.pop("overall"), "detectors": evaluation.pop("detectors")}
    evaluation["incidents"] = _incident_scores(ranked, lab, n, wsec, eps=label_episodes(ds, win))
    sess = _session_scores(ds)
    if sess:
        evaluation["sessions"] = sess
        h = sess["combined"]
        evaluation["headline"] = {
            "unit": DATASETS[ds]["session_name"], "precision": h["precision"], "recall": h["recall"],
            "f1": h["f1"], "caught": h["tp"], "of": h["tp"] + h["fn"], "false_alarms": h["fp"],
            "false_alarms_per_day": evaluation["incidents"]["false_alarms_per_day"],
        }
    else:
        inc = evaluation["incidents"]
        evaluation["headline"] = {
            "unit": "alert episode", "precision": inc["precision"], "recall": inc["recall"], "f1": inc["f1"],
            "caught": inc["caught"], "of": inc["episodes"], "false_alarms": inc["false_alarms"],
            "false_alarms_per_day": inc["false_alarms_per_day"],
        }

    if not DATASETS[ds].get("labelled", True):
        # an added log has no answer key: report what was found, never a made-up score
        evaluation["headline"] = None
        evaluation["labelled"] = False
        evaluation["note"] = "This log has no labels, so detections are not scored."

    out = processed_dir(ds)
    (out / "anomalies.json").write_text(json.dumps(ranked, indent=1, default=str), encoding="utf-8")
    (out / "evaluation.json").write_text(json.dumps(evaluation, indent=1), encoding="utf-8")
    return {"anomalies": len(ranked), "evaluation": evaluation,
            "by_detector": {k: sum(1 for c in ranked if c["detector"] == k) for k in DETECTORS},
            "by_severity": {k: sum(1 for c in ranked if c["severity"] == k) for k in ("high", "medium", "low")},
            "early_signals": sum(1 for c in ranked if c["precedes"])}
