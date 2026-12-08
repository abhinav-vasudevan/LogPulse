"""
IV Skeptic: argues that each anomaly is benign. Only survivors become incidents.

Deterministic: every argument is a rule computed from the data, and the
template meanings the Cartographer already wrote. The Skeptic never deletes;
it demotes. A dismissed anomaly stays visible with its reason, but does not
feed the Correlator, the Oracle or the briefing.

Benign arguments it tries, in order:
  strong_case       (not an argument: high severity and corroborated, always upheld)
  busier_not_sicker a volume spike whose error share did not rise: more traffic, not more failure
  routine_messages  the moving templates are informational, have never been logged as
                    error or warning, and the model says they carry no failure signal
  routine_schedule  the same detector and template fire at the same hour on three or more days
  lone_weak         low severity, seen by one detector only, z below 6

Labels are not read here. They are joined afterwards in the evaluation, only
to report how often dismissed anomalies were real problems.
"""
from __future__ import annotations

import json
from collections import Counter, defaultdict

import numpy as np
import pandas as pd

from .config import DATASETS, processed_dir

ERRORISH = {"error_spike", "warn_spike"}
VOLUMEISH = {"template_burst", "new_template", "volume_spike"}


def _load(ds: str):
    out = processed_dir(ds)
    anomalies = json.loads((out / "anomalies.json").read_text(encoding="utf-8"))
    templates = {t["id"]: t for t in json.loads((out / "templates.json").read_text(encoding="utf-8"))}
    ann = json.loads((out / "annotations.json").read_text(encoding="utf-8")) \
        if (out / "annotations.json").exists() else {}
    win = pd.read_parquet(out / "windows.parquet", columns=["w", "n", "err"])
    return anomalies, templates, ann, win


def _schedule_groups(anomalies: list[dict], wsec: int) -> set[str]:
    """Anomalies that recur at the same hour of day on 3+ distinct days."""
    if wsec >= 86400:
        return set()
    groups: dict[tuple, list[dict]] = defaultdict(list)
    for a in anomalies:
        groups[(a["detector"], a.get("metric"))].append(a)
    routine = set()
    for items in groups.values():
        if len(items) < 4:
            continue
        ts = [pd.Timestamp(a["start"]) for a in items]
        if len({t.date() for t in ts}) < 3:
            continue
        hours = Counter(t.hour for t in ts)
        top, _ = hours.most_common(1)[0]
        near = [a for a, t in zip(items, ts) if min(abs(t.hour - top), 24 - abs(t.hour - top)) <= 1]
        if len(near) >= 0.6 * len(items) and len({pd.Timestamp(a["start"]).date() for a in near}) >= 3:
            routine.update(a["id"] for a in near)
    return routine


def review(ds: str) -> dict:
    anomalies, templates, ann, win = _load(ds)
    wsec = DATASETS[ds]["window_s"]
    err = win["err"].to_numpy(dtype="float64")
    n = win["n"].to_numpy(dtype="float64")
    routine = _schedule_groups(anomalies, wsec)

    def routine_template(tid: int) -> bool:
        t, a = templates.get(tid, {}), ann.get(str(tid), {})
        return (t.get("n_error", 1) == 0 and t.get("n_warn", 1) == 0
                and a.get("failure_signal") in ("none", None) and bool(a)
                and a.get("severity") in ("info", "debug", "notice"))

    counts = Counter()
    for a in anomalies:
        corr = set(a.get("corroborated_by", []))
        args, verdict = [], "upheld"
        if a["severity"] == "high" and corr:
            case = f"Too strong to dismiss: z {a['z']}, also seen by {', '.join(sorted(corr))}"
        else:
            if a["detector"] == "volume_spike":
                s, e = a["i_start"], a["i_end"]
                from .sentinel import baseline_windows
                lo = max(0, s - baseline_windows(ds))
                base = err[lo:s].sum() / max(1.0, n[lo:s].sum())
                now = err[s:e + 1].sum() / max(1.0, n[s:e + 1].sum())
                if now <= 1.5 * base + 1e-3:
                    args.append(("busier_not_sicker",
                                 f"More lines but the error share stayed at {now:.2%} (usual {base:.2%})"))
            if a["detector"] in VOLUMEISH and not corr & ERRORISH:
                tids = [t["id"] for t in a.get("templates", [])[:2]]
                if tids and all(routine_template(t) for t in tids):
                    args.append(("routine_messages",
                                 f"Only routine messages moved ({', '.join(f'T{t}' for t in tids)}): never "
                                 f"logged as error or warning, no failure signal"))
            if a["id"] in routine and not corr & ERRORISH:
                h = pd.Timestamp(a["start"]).hour
                args.append(("routine_schedule", f"Fires around {h:02d}:00 on several days: looks scheduled"))
            if a["severity"] == "low" and not corr and a["z"] < 6:
                args.append(("lone_weak", f"Weak (z {a['z']}) and seen by one detector only"))
            if args:
                verdict = "dismissed"
                case = args[0][1]
            else:
                bits = [f"z {a['z']}"]
                if corr:
                    bits.append(f"also seen by {', '.join(sorted(corr))}")
                if a.get("ratio"):
                    bits.append(f"{a['ratio']}x its baseline")
                case = "No benign explanation holds: " + ", ".join(bits)
        a["skeptic"] = {"verdict": verdict, "case": case, "arguments": [k for k, _ in args]}
        counts[verdict] += 1
        for k, _ in args:
            counts[k] += 1

    _write(ds, anomalies)
    ev = _score(ds, anomalies)
    return {"reviewed": len(anomalies), "upheld": counts["upheld"], "dismissed": counts["dismissed"],
            "by_argument": {k: counts[k] for k in
                            ("busier_not_sicker", "routine_messages", "routine_schedule", "lone_weak")},
            "evaluation": ev}


def _write(ds: str, anomalies: list[dict]) -> None:
    (processed_dir(ds) / "anomalies.json").write_text(json.dumps(anomalies, indent=1, default=str),
                                                    encoding="utf-8")


def _score(ds: str, anomalies: list[dict]) -> dict | None:
    """After detection, join labels: how often were dismissed vs upheld anomalies real?"""
    out = processed_dir(ds)
    evp = out / "evaluation.json"
    ev = json.loads(evp.read_text(encoding="utf-8"))
    if not DATASETS[ds].get("labelled", True):
        ev["skeptic"] = None
        evp.write_text(json.dumps(ev, indent=1), encoding="utf-8")
        return None

    def real(a):
        return bool(a["truth"]["overlaps_label"] or a["truth"]["lead_to_label_s"])

    up = [a for a in anomalies if a["skeptic"]["verdict"] == "upheld"]
    dis = [a for a in anomalies if a["skeptic"]["verdict"] == "dismissed"]
    from .sentinel import _incident_scores, label_episodes
    win = pd.read_parquet(out / "windows.parquet", columns=["w", "lab_lines"])
    lab = win["lab_lines"].to_numpy() > 0
    after = _incident_scores(up, lab, len(win), DATASETS[ds]["window_s"], eps=label_episodes(ds, win))
    sk = {
        "upheld": len(up), "dismissed": len(dis),
        "real_share_upheld": round(sum(map(real, up)) / len(up), 3) if up else None,
        "real_share_dismissed": round(sum(map(real, dis)) / len(dis), 3) if dis else None,
        "incidents_before": ev.get("incidents"),
        "incidents_after": after,
        "note": "A dismissed anomaly is 'real' if it overlapped a labelled window or came just before one.",
    }
    ev["skeptic"] = sk
    evp.write_text(json.dumps(ev, indent=1), encoding="utf-8")
    return sk
