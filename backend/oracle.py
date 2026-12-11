"""
VI Oracle: predicts failures before they happen.

For every window it answers: "will a failure start within the next H windows?"
Features use only the past (what the online detectors saw up to that window),
so the same model can run live while logs stream in.

Target, chosen honestly per dataset:
  labels   if the dataset has enough labelled failure episodes to train AND test on
           (BGL: hundreds of alert episodes), the target is "a labelled episode starts
           within H windows". Labels of the training period are used for training only.
  proxy    otherwise (OpenStack has 4 broken VMs, HDFS is labelled almost everywhere,
           added logs have no labels), the target is "a high-severity anomaly starts
           within H windows": label-blind, a forecast of the Sentinel's own alarms.

Training is time-ordered, never shuffled: fit on the first 60% of time, pick the
alarm threshold on the next 10%, refit on the first 70%, and report results only
on the last 30%, which the model never saw.
"""
from __future__ import annotations

import json
import pickle

import numpy as np
import pandas as pd
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

from . import online, sentinel
from .config import DATASETS, episode_gap, processed_dir

HORIZON_S = {"bgl": 3 * 3600, "openstack": 10 * 60, "hdfs": 30 * 60}
LOOK_S = {"bgl": 6 * 3600}  # recent history in the features; default 6 windows

FEATURES = (
    ["z_" + d for d in ("error_spike", "warn_spike", "volume_spike")]
    + ["now_" + d for d in online.LIVE_DETECTORS]
    + ["recent_" + d for d in online.LIVE_DETECTORS]
    + ["recent_max_z", "err_share", "log_err", "log_warn", "log_n", "err_trend",
       "err_day", "since_event", "events_day", "events_week"]
)
NICE = {
    "z_error_spike": "how unusual the error count is", "z_warn_spike": "how unusual the warning count is",
    "z_volume_spike": "how unusual the log volume is", "recent_max_z": "strongest recent anomaly",
    "err_share": "share of lines that are errors", "err_day": "errors over the last day",
    "since_event": "time since the last failure", "events_day": "failures in the last day",
    "events_week": "failures in the last week", "log_err": "error count", "log_warn": "warning count",
    "log_n": "log volume", "err_trend": "errors rising over the last windows",
}
for _d in online.LIVE_DETECTORS:
    NICE["now_" + _d] = f"{_d.replace('_', ' ')} firing now"
    NICE["recent_" + _d] = f"{_d.replace('_', ' ')} recently"


def horizon_windows(ds: str) -> int:
    w = DATASETS[ds]["window_s"]
    return max(1, round(HORIZON_S.get(ds, 12 * w) / w))


def _history_feats(active: np.ndarray, wsec: int) -> np.ndarray:
    """Past failures an operator already knows about at t (events up to t-1 only)."""
    n = len(active)
    day, week = max(1, round(86400 / wsec)), max(1, round(7 * 86400 / wsec))
    past = np.concatenate([[False], active[:-1]]).astype(float)
    on = np.concatenate([[False], _onsets(active)[:-1]]).astype(float)
    cs = np.concatenate([[0.0], np.cumsum(on)])
    idx = np.arange(n)
    ev_day = cs[idx + 1] - cs[np.maximum(0, idx + 1 - day)]
    ev_week = cs[idx + 1] - cs[np.maximum(0, idx + 1 - week)]
    since = np.zeros(n)
    last = -10 ** 6
    for t in range(n):
        if past[t]:
            last = t - 1
        since[t] = np.log1p(min(t - last, week))
    return np.column_stack([since, np.log1p(ev_day), np.log1p(ev_week)])


def look_windows(ds: str) -> int:
    w = DATASETS[ds]["window_s"]
    return max(1, round(LOOK_S.get(ds, 6 * w) / w))


def features(win: pd.DataFrame, F: np.ndarray, zs: list[dict], active: np.ndarray | None = None,
             LOOK: int = 6) -> np.ndarray:
    """One row per window; row t uses windows <= t only."""
    n = len(win)
    Z = np.array([[z.get(d, 0.0) for d in ("error_spike", "warn_spike", "volume_spike")] for z in zs])
    Z = np.clip(Z, -5, 20)
    now = (F > 0).astype(float)
    csum = np.vstack([np.zeros((1, F.shape[1])), np.cumsum(now, axis=0)])
    recent = csum[1:] - csum[np.maximum(0, np.arange(n) + 1 - LOOK)]
    mx = pd.DataFrame(F).max(axis=1).rolling(LOOK, min_periods=1).max().to_numpy()[:, None]
    err = win["err"].to_numpy(dtype=float)
    nn = win["n"].to_numpy(dtype=float)
    warn = win["warn"].to_numpy(dtype=float)
    share = (err / np.maximum(1, nn))[:, None]
    le = np.log1p(err)
    trend = (le - pd.Series(le).shift(1).rolling(LOOK, min_periods=1).mean().fillna(le[0]).to_numpy())[:, None]
    wsec = int((win["w"].iloc[1] - win["w"].iloc[0]).total_seconds()) if n > 1 else 60
    day = max(1, round(86400 / wsec))
    err_day = np.log1p(pd.Series(err).rolling(day, min_periods=1).mean().to_numpy())[:, None]
    hist = _history_feats(active if active is not None else np.zeros(n, dtype=bool), wsec)
    return np.hstack([Z, now, recent, mx, share, le[:, None], np.log1p(warn)[:, None], np.log1p(nn)[:, None], trend,
                      err_day, hist])


def _bridge(flags: np.ndarray, gap: int) -> np.ndarray:
    """Fill short gaps between flagged windows, so one episode has one onset."""
    out = flags.copy()
    for s_, e_ in sentinel.episodes(flags, gap=gap):
        out[s_:e_ + 1] = True
    return out


def _onsets(active: np.ndarray) -> np.ndarray:
    prev = np.concatenate([[False], active[:-1]])
    return active & ~prev


def _target(ds: str, win: pd.DataFrame, H: int) -> tuple[np.ndarray, np.ndarray, str, str]:
    """y[t] = an event starts in (t, t+H]; `active` = an event is going on at t."""
    lab = np.zeros(len(win), dtype=bool)
    for s_, e_ in sentinel.label_episodes(ds, win):
        lab[s_:e_ + 1] = True
    on_lab = _onsets(lab)
    n = len(win)
    split = int(0.7 * n)
    use_labels = (DATASETS[ds].get("labelled", True) and lab.mean() < 0.5
                  and on_lab[:split].sum() >= 20 and on_lab[split:].sum() >= 5)
    if use_labels:
        active, kind = lab, "labels"
        what = "a labelled failure episode start"
    else:
        anomalies = json.loads((processed_dir(ds) / "anomalies.json").read_text(encoding="utf-8"))
        active = np.zeros(n, dtype=bool)
        for a in anomalies:
            if a["severity"] == "high" and a.get("skeptic", {}).get("verdict", "upheld") == "upheld":
                active[a["i_start"]:a["i_end"] + 1] = True
        kind = "proxy"
        what = "a high-severity anomaly start"
    on = _onsets(active)
    y = np.zeros(n, dtype=bool)
    idx = np.flatnonzero(on)
    for t in idx:
        y[max(0, t - H):t] = True
    return y, active, kind, what


def _fit(X, y):
    # logistic regression on standardised features: as accurate as boosted trees on
    # this data in time-ordered tests, and every weight can be read and explained
    m = make_pipeline(StandardScaler(), LogisticRegression(max_iter=3000, class_weight="balanced", C=0.5))
    m.fit(X, y)
    return m


def _human(s: float) -> str:
    return sentinel._human(s)


def train(ds: str) -> dict:
    d = sentinel.load(ds)
    win = d["win"]
    wsec = DATASETS[ds]["window_s"]
    n = len(win)
    H = horizon_windows(ds)
    F, zs = online.replay_flags(ds)
    y, active, kind, what = _target(ds, win, H)
    X = features(win, F, zs, active, look_windows(ds))
    ok = ~active  # predict onsets: skip windows where the event is already happening
    a, b = int(0.6 * n), int(0.7 * n)
    tr, va, te = np.arange(n) < a, (np.arange(n) >= a) & (np.arange(n) < b), np.arange(n) >= b
    base = {"dataset": ds, "target": kind, "question": f"Will {what} within the next {_human(H * wsec)}?",
            "horizon_windows": H, "horizon": _human(H * wsec), "window": DATASETS[ds]["window"],
            "train_windows": int(b), "test_windows": int(n - b), "test_from": str(win["w"].iloc[b])}
    if y[tr & ok].sum() < 5 or (~y[tr & ok]).sum() < 5 or y[te & ok].sum() < 2:
        out = {**base, "trained": False,
               "reason": "Too few failure onsets in the history to train and test a forecast honestly."}
        _save(ds, out, None)
        return out

    m = _fit(X[tr & ok], y[tr & ok])
    pv = m.predict_proba(X[va & ok])[:, 1]
    yv = y[va & ok]
    best_t, best_f = 0.5, -1.0
    for t in np.linspace(0.05, 0.9, 35):
        p = pv >= t
        tp, fp, fn = (p & yv).sum(), (p & ~yv).sum(), (~p & yv).sum()
        f = 2 * tp / max(1, 2 * tp + fp + fn)
        if tp + fp and tp / (tp + fp) < 1.25 * yv.mean():
            continue  # an alarm that is barely better than always saying yes is not a forecast
        if f > best_f:
            best_t, best_f = float(t), f
    if best_f < 0 or yv.sum() == 0:
        best_t = float(np.quantile(pv, 0.9))  # no useful cut: alarm on the riskiest 10%
    m = _fit(X[(tr | va) & ok], y[(tr | va) & ok])
    risk = m.predict_proba(X)[:, 1]

    yt, pt = y[te & ok], risk[te & ok]
    alarm = pt >= best_t
    tp, fp, fn = int((alarm & yt).sum()), int((alarm & ~yt).sum()), int((~alarm & yt).sum())
    # event level: was each onset in the test period warned of beforehand?
    onsets = [t for t in np.flatnonzero(_onsets(active)) if t >= b + 1]
    warned, leads = 0, []
    for t in onsets:
        pre = [s for s in range(max(b, t - H), t) if not active[s] and risk[s] >= best_t]
        if pre:
            warned += 1
            leads.append((t - pre[0]) * wsec)
    quiet = te & ok & ~y
    days = max(1e-9, quiet.sum() * wsec / 86400)
    false_alarm_windows = int((risk[quiet] >= best_t).sum())
    try:
        auc = round(float(roc_auc_score(yt, pt)), 3)
    except ValueError:
        auc = None
    coef = m[-1].coef_[0]
    imp = sorted(zip(FEATURES, coef), key=lambda x: -abs(x[1]))[:6]
    level = lambda r: "high" if r >= best_t else "medium" if r >= best_t * 0.5 else "low"  # noqa: E731
    out = {
        **base, "trained": True, "model": f"Logistic regression on {len(FEATURES)} causal features", "threshold": round(best_t, 3),
        "test": {"auc": auc, "precision": round(tp / (tp + fp), 3) if tp + fp else None,
                 "recall": round(tp / (tp + fn), 3) if tp + fn else None,
                 "onsets": len(onsets), "warned": warned,
                 "onset_recall": round(warned / len(onsets), 3) if onsets else None,
                 "median_lead": _human(float(np.median(leads))) if leads else None,
                 "median_lead_s": int(np.median(leads)) if leads else None,
                 "false_alarms_per_day": round(float(false_alarm_windows / days), 2)},
        "base_rate": round(float(y[te & ok].mean()), 3),
        "test_note": (None if len(onsets) >= 10 else
                      f"Only {len(onsets)} onset(s) in the test period: these scores are too thin to trust."),
        "drivers": [{"feature": f, "label": NICE.get(f, f), "weight": round(float(w), 3),
                     "direction": "raises risk" if w > 0 else "lowers risk"} for f, w in imp],
        "naive_precision": round(float(yt.mean()), 3),
        "now": {"window": str(win["w"].iloc[-1]), "risk": round(float(risk[-1]), 3), "level": level(risk[-1])},
        "peak_test": {"window": str(win["w"].iloc[b + int(np.argmax(risk[b:]))]), "risk": round(float(risk[b:].max()), 3)},
        "risk": [round(float(r), 3) for r in risk],
        "note": ("Trained on the first 70% of time; every score above is on the last 30%, which the model "
                 "never saw." + (" Labels are used for training only." if kind == "labels" else
                                 " Label-blind: no labels are read.")),
    }
    _save(ds, out, m)
    return out


def _save(ds: str, out: dict, model) -> None:
    p = processed_dir(ds)
    (p / "forecast.json").write_text(json.dumps(out, indent=1), encoding="utf-8")
    if model is not None:
        (p / "oracle.pkl").write_bytes(pickle.dumps({"model": model, "threshold": out["threshold"],
                                                     "features": FEATURES}))
    ev = p / "evaluation.json"
    if ev.exists():
        e = json.loads(ev.read_text(encoding="utf-8"))
        e["oracle"] = {k: v for k, v in out.items() if k not in ("risk",)}
        ev.write_text(json.dumps(e, indent=1), encoding="utf-8")


def load_model(ds: str) -> dict | None:
    p = processed_dir(ds) / "oracle.pkl"
    if not p.exists():
        return None
    return pickle.loads(p.read_bytes())
