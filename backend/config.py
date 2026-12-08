"""Paths and the dataset registry."""
from __future__ import annotations

from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
RAW = DATA / "raw"
PROCESSED = DATA / "processed"
CACHE = DATA / "cache"

for _p in (PROCESSED, CACHE):
    _p.mkdir(parents=True, exist_ok=True)

# window: the time bucket every per-window metric is computed over. Chosen so
# each dataset yields a few hundred to a few thousand windows.
DATASETS: dict[str, dict] = {
    "openstack": {
        "title": "OpenStack",
        "kind": "Cloud infrastructure (Nova: api, compute, scheduler)",
        "window": "1 minute",
        "window_s": 60,
        "label_kind": "Injected failures on 4 VM instances (session labels)",
        "session_name": "instance",
        # words that mark a message as being *about* the session entity
        "session_markers": ["instance"],
        "description": (
            "OpenStack Nova service logs from a test cloud. Services: nova-api "
            "(REST requests with latency), nova-compute (VM lifecycle on hypervisors) "
            "and nova-scheduler."
        ),
    },
    "bgl": {
        "title": "BGL",
        "kind": "Supercomputer (Blue Gene/L, LLNL)",
        "window": "5 minutes",
        "window_s": 300,
        # spans fixed in time, so a finer window keeps the same meaning
        "baseline_s": 48 * 3600,     # detectors compare with the last 48 hours
        "horizon_s": 12 * 3600,      # an early signal may come up to 12 hours before
        "corr_gap_s": 2 * 3600,      # linked anomalies are at most 2 hours apart
        "corr_span_s": 24 * 3600,    # an incident covers at most 24 hours

        "merge_s": 3600,
        "episode_bridge_s": 2 * 3600,  # labelled alerts less than 2 hours apart form one episode
        "label_kind": "Alert category per line (first column)",
        "session_name": None,
        "description": (
            "RAS logs from the Blue Gene/L supercomputer (131,072 processors) over "
            "215 days. Each line comes from a node location such as R02-M1-N0-C:J12-U11 "
            "(rack-midplane-nodecard-card) and a subsystem such as KERNEL, APP or MMCS."
        ),
    },
    "hdfs": {
        "title": "HDFS",
        "kind": "Distributed file system (Hadoop, 200+ nodes)",
        "window": "5 minutes",
        "window_s": 300,
        "label_kind": "Normal / anomaly per block (session labels)",
        "session_name": "block",
        "session_markers": ["blk_", "block"],
        "description": (
            "Hadoop Distributed File System logs from a 200+ node cluster over 38.7 hours. "
            "Each line concerns a data block (blk_...) moving between NameNode and DataNodes."
        ),
    },
}

# ---------------------------------------------------------------- added datasets
# Datasets added through the upload screen. Their format was learned by
# backend/learn.py and checked on held-out lines; the spec lives here so the
# Scout can parse them without a hand-written adapter. Stored under data/, so
# uploaded logs never enter the repo.
USER_DATASETS = DATA / "user_datasets.json"
USER_RAW = RAW / "user"


def _load_user_datasets() -> None:
    import json
    if not USER_DATASETS.exists():
        return
    for ds, entry in json.loads(USER_DATASETS.read_text(encoding="utf-8")).items():
        DATASETS.setdefault(ds, entry)


def register_dataset(ds: str, entry: dict) -> None:
    import json
    saved = json.loads(USER_DATASETS.read_text(encoding="utf-8")) if USER_DATASETS.exists() else {}
    saved[ds] = entry
    USER_DATASETS.write_text(json.dumps(saved, indent=1), encoding="utf-8")
    DATASETS[ds] = entry


def unregister_dataset(ds: str) -> None:
    import json
    if not USER_DATASETS.exists():
        return
    saved = json.loads(USER_DATASETS.read_text(encoding="utf-8"))
    saved.pop(ds, None)
    USER_DATASETS.write_text(json.dumps(saved, indent=1), encoding="utf-8")
    DATASETS.pop(ds, None)


_load_user_datasets()

ERROR_LEVELS = ("ERROR", "SEVERE", "FATAL", "FAILURE", "CRITICAL")
WARN_LEVELS = ("WARN", "WARNING")


def span_windows(ds: str, key: str, default: int) -> int:
    """A span from the dataset config (in seconds) as a number of windows; `default`
    windows when the dataset does not set it."""
    sec = DATASETS[ds].get(key)
    if not sec:
        return default
    return max(1, round(sec / DATASETS[ds]["window_s"]))


def episode_gap(ds: str) -> int:
    """Gap (in windows) bridged when labelled windows are merged into episodes."""
    return max(1, span_windows(ds, "episode_bridge_s", 2) - 1)


def processed_dir(ds: str) -> Path:
    p = PROCESSED / ds
    p.mkdir(parents=True, exist_ok=True)
    return p


def events_glob(ds: str) -> str:
    return (PROCESSED / ds / "events" / "*.parquet").as_posix()
