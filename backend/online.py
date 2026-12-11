"""
Online detection: the Sentinel's window detectors, one window at a time.

The batch Sentinel scores every window against the 48 windows before it, so
each decision only ever uses the past. This module computes exactly the same
rules incrementally, the way a live system would as each window of logs
arrives. It powers the live detection replay and the Oracle's features.

  error_spike / warn_spike / volume_spike   robust z on log(1 + count), trailing median/MAD
  metric_shift                              robust z on the p95 of each mined metric
  template_burst                            a message at >= 5x its trailing rate, Poisson p < 1e-6
  new_template                              a message never seen before, after the warm-up

The session detectors (sequence, session_timing) compare every session with
all the others, so they need the whole log and stay batch-only.
"""
from __future__ import annotations

from collections import deque

import numpy as np
from scipy.stats import poisson

from . import sentinel
from .config import DATASETS

K, MIN_P, Z_FLAG = sentinel.K, sentinel.MIN_P, sentinel.Z_FLAG
LIVE_DETECTORS = ["error_spike", "warn_spike", "volume_spike", "metric_shift", "template_burst", "new_template"]
RATE = {"error_spike": ("err", "Error", 5), "warn_spike": ("warn", "Warning", 5), "volume_spike": ("n", "Volume", 50)}

RULES = {
    "error_spike": "error count vs the median of the last 48 windows: robust z >= 4, at least 5 lines and 2x the usual",
    "warn_spike": "warning count vs the median of the last 48 windows: robust z >= 4, at least 5 lines and 2x the usual",
    "volume_spike": "total lines vs the median of the last 48 windows: robust z >= 4, at least 50 lines and 2x the usual",
    "metric_shift": "p95 of a number mined from the log text vs its last 48 windows: robust z >= 4 and 1.5x the usual",
    "template_burst": "one message type at >= 5x its average over the last 48 windows (Poisson p < 1e-6)",
    "new_template": "a message type never seen in any earlier window",
}


def _robust(hist: np.ndarray, x: float, floor: float) -> tuple[float, float]:
    """z of x against hist (the trailing window), and the baseline median."""
    hist = hist[~np.isnan(hist)]
    if len(hist) < MIN_P:
        return 0.0, float("nan")
    med = float(np.median(hist))
    mad = float(np.median(np.abs(hist - med)))
    return (x - med) / max(1.4826 * mad, floor), med


class OnlineDetector:
    def __init__(self, ds: str):
        d = sentinel.load(ds)
        self.ds = ds
        self.d = d
        self.win = d["win"]
        self.mat = d["mat"].to_numpy(dtype="float64")
        self.tids = d["mat"].columns.to_numpy()
        self.templates = d["templates"]
        self.n = len(self.win)
        self.K = d["K"]
        self.warm = max(MIN_P, int(0.1 * self.n))
        self.metrics = []
        for m in d["metrics"]:
            col = f"{m['id']}_p95"
            if col in self.win:
                x = self.win[col].to_numpy(dtype="float64")
                if (~np.isnan(x)).sum() >= MIN_P * 2:
                    # the scale floor is 5% of the metric's typical value, as in the batch Sentinel
                    self.metrics.append({**m, "col": col, "x": x, "floor": max(1e-6, 0.05 * float(np.nanmedian(x)))})
        self.cols = {c: self.win[c].to_numpy(dtype="float64") for c in ("n", "err", "warn")}
        self.reset(0)

    def reset(self, start: int) -> None:
        """Start the clock at window `start`; earlier windows are history, already seen."""
        self.t = 0
        k = self.K
        self.hist = {c: deque(maxlen=k) for c in self.cols}
        self.mhist = {m["id"]: deque(maxlen=k) for m in self.metrics}
        self.mlast = {m["id"]: np.nan for m in self.metrics}
        self.tlen = 0                                  # template history as a ring of row indices
        self.tsum = np.zeros(self.mat.shape[1])        # running sum over the trailing windows
        self.seen = np.zeros(self.mat.shape[1], dtype=bool)
        for i in range(start):
            self.step(i, silent=True)

    def step(self, i: int, silent: bool = False) -> dict:
        """Score window i given everything before it. Returns the window's readings
        and every detector that fires on it."""
        out = {"i": i, "fired": [], "z": {}}
        for det, (col, label, min_abs) in RATE.items():
            x = self.cols[col][i]
            h = np.log1p(np.array(self.hist[col], dtype="float64"))
            z, med = _robust(h, float(np.log1p(x)), 0.25)
            base = float(np.expm1(med)) if np.isfinite(med) else float("nan")
            out["z"][det] = round(float(z), 2)
            if not silent and z >= Z_FLAG and x >= min_abs and x >= 2 * np.nan_to_num(base, nan=0) + 1:
                out["fired"].append({"detector": det, "title": f"{label} spike", "metric": col, "value": float(x),
                                     "baseline": None if not np.isfinite(base) else round(base, 2), "z": round(float(z), 2),
                                     "ratio": round(float(x / max(1.0, np.nan_to_num(base, nan=0))), 1)})
            self.hist[col].append(x)

        for m in self.metrics:
            raw = m["x"][i]
            x = raw if not np.isnan(raw) else self.mlast[m["id"]]
            h = np.array(self.mhist[m["id"]], dtype="float64")
            if not np.isnan(x):
                z, med = _robust(h, float(x), m["floor"])
                if (not silent and not np.isnan(raw) and z >= Z_FLAG and np.isfinite(med) and x >= 1.5 * med):
                    out["fired"].append({"detector": "metric_shift", "title": f"{m['name']} p95 rise", "metric": m["id"],
                                         "metric_name": m["name"], "value": round(float(x), 4), "baseline": round(med, 4),
                                         "z": round(float(z), 2), "ratio": round(float(x / max(1e-9, med)), 1),
                                         "template_id": int(m["template_id"])})
                self.mhist[m["id"]].append(x)
                self.mlast[m["id"]] = x

        row = self.mat[i]
        if self.tlen >= MIN_P:
            lam = self.tsum / self.tlen + 0.5
            cand = np.flatnonzero((row >= 10) & (row >= 5 * lam))
            if len(cand) and not silent:
                sf = poisson.sf(row[cand] - 1, lam[cand])
                hit = cand[sf < 1e-6]
                if len(hit):
                    ratio = row[hit] / lam[hit]
                    j = int(hit[int(np.argmax(ratio))])
                    tid = int(self.tids[j])
                    r = float(row[j] / lam[j])
                    out["fired"].append({"detector": "template_burst", "title": "Template burst", "metric": f"T{tid}",
                                         "value": float(row[j]), "baseline": round(float(lam[j] - 0.5), 2),
                                         "z": round(float(np.log2(r) * 2), 2), "ratio": round(r, 1), "template_id": tid,
                                         "bursting": sorted(int(self.tids[x]) for x in hit)[:10]})
        self.tsum += row
        if self.tlen < self.K:
            self.tlen += 1
        else:
            self.tsum -= self.mat[i - self.K]

        new = np.flatnonzero((row > 0) & ~self.seen)
        if not silent and i >= self.warm and len(new):
            tot = int(row[new].sum())
            if tot >= 3:
                j = int(new[int(np.argmax(row[new]))])
                tid = int(self.tids[j])
                out["fired"].append({"detector": "new_template", "title": "Never-seen message", "metric": f"T{tid}",
                                     "value": float(tot), "baseline": 0.0, "z": round(4.0 + min(6.0, np.log2(1 + tot)), 2),
                                     "ratio": None, "template_id": tid,
                                     "new_templates": [int(self.tids[x]) for x in new][:10]})
        self.seen |= row > 0
        self.t = i + 1
        return out

    def top_templates(self, i: int, k: int = 3) -> list[dict]:
        """Which messages rose most in window i versus the trailing baseline."""
        lo = max(0, i - self.K)
        base = self.mat[lo:i].mean(axis=0) if i > lo else np.zeros(self.mat.shape[1])
        ex = self.mat[i] - base
        out = []
        for j in np.argsort(-ex)[:k]:
            if ex[j] <= 0:
                continue
            tid = int(self.tids[j])
            out.append({"id": tid, "n": int(self.mat[i, j]), "baseline_per_window": round(float(base[j]), 2),
                        "template": self.templates.get(tid, {}).get("template", "")[:200],
                        "components": self.templates.get(tid, {}).get("components", [])[:2]})
        return out


def replay_flags(ds: str) -> tuple[np.ndarray, list[dict]]:
    """Run the online detector over the whole history. Returns a (windows x detectors)
    matrix of z-like scores where a detector fired (0 elsewhere) and per-window readings."""
    det = OnlineDetector(ds)
    F = np.zeros((det.n, len(LIVE_DETECTORS)))
    zs = []
    col = {k: i for i, k in enumerate(LIVE_DETECTORS)}
    for i in range(det.n):
        r = det.step(i)
        for f in r["fired"]:
            F[i, col[f["detector"]]] = max(F[i, col[f["detector"]]], min(f["z"], 30.0))
        zs.append(r["z"])
    return F, zs


def window_seconds(ds: str) -> int:
    return DATASETS[ds]["window_s"]
