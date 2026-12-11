"""
Format learner: lets the Scout read a log format it has never seen.

Given a raw log file, infer how to split each line into the canonical fields
(timestamp, level, component, session id, message). Two stages:

1. Code first. Try known timestamp layouts near the start of each line, then
   classify the header columns that follow (level words, low-cardinality
   component names, numbers) and treat the rest as the message. JSON-lines
   logs are read by key. A recurring identifier (block id, UUID, container id,
   request id ...) becomes the session, so per-session detectors can run.
2. If code cannot explain enough lines, the local model proposes a regular
   expression with named groups and a timestamp format.

Either way the proposal is checked by code on held-out lines taken from the
middle and end of the file, which the proposer never saw. Nothing is accepted
on the model's word.
"""
from __future__ import annotations

import json
import re
from collections import Counter
from datetime import datetime
from pathlib import Path
from typing import Iterator

LEARN_LINES = 400        # lines from the head of the file used to learn
HOLDOUT_PER_CUT = 100    # lines read at each of several offsets to check
ACCEPT = 0.95            # share of held-out lines that must parse
MAX_HEADER = 9           # columns after the timestamp to look at

# (strptime format, number of whitespace tokens it spans). Order matters only
# for ties: the earliest position in the line wins, then the longest span.
TS_FORMATS: list[tuple[str, int]] = [
    ("%Y-%m-%d %H:%M:%S.%f", 2), ("%Y-%m-%d %H:%M:%S,%f", 2), ("%Y-%m-%d %H:%M:%S", 2),
    ("%Y-%m-%dT%H:%M:%S.%f", 1), ("%Y-%m-%dT%H:%M:%S", 1),
    ("%Y/%m/%d %H:%M:%S.%f", 2), ("%Y/%m/%d %H:%M:%S", 2),
    ("%Y-%m-%d-%H.%M.%S.%f", 1), ("%Y.%m.%d %H:%M:%S", 2),
    ("%y%m%d %H%M%S", 2), ("%y/%m/%d %H:%M:%S", 2),
    ("%Y%m%d-%H:%M:%S:%f", 1), ("%Y%m%d %H:%M:%S", 2),
    ("%d/%b/%Y:%H:%M:%S", 1), ("%d.%m.%Y %H:%M:%S", 2), ("%m/%d/%Y %H:%M:%S", 2),
    ("%a %b %d %H:%M:%S %Y", 5), ("%Y %b %d %H:%M:%S", 4), ("%b %d %Y %H:%M:%S", 4),
    ("%b %d %H:%M:%S", 3), ("%m-%d %H:%M:%S.%f", 2), ("%H:%M:%S.%f", 1),
    ("epoch_ms", 1), ("epoch_s", 1),
]

LEVEL_MAP = {
    "TRACE": "TRACE", "DEBUG": "DEBUG", "DBG": "DEBUG", "D": "DEBUG", "V": "DEBUG", "VERBOSE": "DEBUG",
    "INFO": "INFO", "I": "INFO", "NOTICE": "INFO", "INFORMATION": "INFO",
    "WARN": "WARN", "WARNING": "WARN", "W": "WARN",
    "ERROR": "ERROR", "ERR": "ERROR", "E": "ERROR", "SEVERE": "SEVERE", "FAILURE": "FAILURE",
    "FATAL": "FATAL", "F": "FATAL", "EMERG": "FATAL", "PANIC": "FATAL",
    "CRITICAL": "CRITICAL", "CRIT": "CRITICAL", "ALERT": "CRITICAL",
}
_ERR_WORDS = re.compile(r"\b(error|exception|fail(?:ed|ure|s)?|fatal|panic|refused|timed? ?out|denied)\b", re.I)
_WARN_WORDS = re.compile(r"\b(warn(?:ing)?|retry(?:ing)?|deprecated|slow)\b", re.I)

# Recurring identifiers that make good sessions. (regex, session name, marker
# that survives template masking so per-session metrics can be matched)
SESSION_PATTERNS: list[tuple[str, str, str | None]] = [
    (r"blk_-?\d+", "block", "blk_"),
    (r"container_\d+_\d+_\d+_\d+", "container", "container_"),
    (r"application_\d+_\d+", "application", "application_"),
    (r"attempt_\d+_\d+_[mr]_\d+_\d+", "task attempt", "attempt_"),
    (r"job_\d+_\d+", "job", "job_"),
    (r"(?<![\w-])(?<!req-)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", "entity", None),
    (r"(?:session|sess|sid|txn|trace|request|req)[_-]?id[=: ]+([\w-]{6,})", "session", None),
    (r"\bsession[=: ]+([\w-]{6,})", "session", "session"),
]
_EPOCH = re.compile(r"^\d{10}(?:\.\d+)?$|^\d{13}$")
_TZ_TAIL = re.compile(r"(?:Z|[+-]\d{2}:?\d{2})$")
_TZ_TOKEN = re.compile(r"^[+-]\d{4}\]?$")
_NUM = re.compile(r"^\d+$")
_JSON_KEYS = {
    "ts": ("@timestamp", "timestamp", "time", "ts", "datetime", "date", "asctime", "t"),
    "level": ("level", "severity", "lvl", "loglevel", "log_level", "levelname", "priority"),
    "component": ("logger", "logger_name", "component", "service", "module", "source", "name", "app"),
    "content": ("message", "msg", "log", "text", "event", "body"),
}


# ---------------------------------------------------------------- sampling

def _decode(raw: bytes) -> str:
    return raw.decode("utf-8", errors="replace").rstrip("\r\n")


def sample(path: Path) -> tuple[list[str], list[str]]:
    """Learning lines from the head; held-out lines from 25/50/75/~100% of the file."""
    path = Path(path)
    size = path.stat().st_size
    learn: list[str] = []
    with open(path, "rb") as f:
        for raw in f:
            line = _decode(raw)
            if line.strip():
                learn.append(line)
            if len(learn) >= LEARN_LINES:
                break
        held: list[str] = []
        for frac in (0.25, 0.5, 0.75, 0.97):
            off = int(size * frac)
            if off <= f.tell() and frac < 0.97:
                continue
            f.seek(off)
            f.readline()  # skip the partial line
            got = 0
            for raw in f:
                line = _decode(raw)
                if line.strip():
                    held.append(line)
                    got += 1
                if got >= HOLDOUT_PER_CUT:
                    break
    if not held:  # small file: hold out its second half instead
        held = learn[len(learn) // 2:]
        learn = learn[: len(learn) // 2] or held
    return learn, held


def tail_lines(path: Path, n: int = 50) -> list[str]:
    path = Path(path)
    with open(path, "rb") as f:
        f.seek(max(0, path.stat().st_size - 64 * 1024))
        lines = [_decode(r) for r in f.readlines()]
    return [x for x in lines[1:] if x.strip()][-n:]


# ---------------------------------------------------------------- timestamps

def clean_ts(s: str, fmt: str) -> str:
    s = s.strip().strip("[]").rstrip(",")
    if ("T" in fmt or fmt.startswith("%Y-%m-%d %H")) and not fmt.endswith("Z") and "%z" not in fmt:
        s = _TZ_TAIL.sub("", s)
    return s


def parse_ts(s: str, fmt: str) -> datetime | None:
    s = clean_ts(s, fmt)
    try:
        if fmt == "epoch_s":
            if not _EPOCH.match(s) or len(s.split(".")[0]) != 10:
                return None
            v = float(s)
        elif fmt == "epoch_ms":
            if not re.fullmatch(r"\d{13}", s):
                return None
            v = int(s) / 1000
        else:
            return datetime.strptime(s, fmt)
        if not (946684800 <= v <= 2208988800):  # 2000 .. 2040
            return None
        return datetime.fromtimestamp(v)
    except (ValueError, OverflowError, OSError):
        return None


def _find_ts(token_rows: list[list[str]]) -> tuple[int, int, str, float] | None:
    best = None
    n = len(token_rows)
    for start in range(0, 5):
        for fmt, k in TS_FORMATS:
            ok = sum(1 for t in token_rows if len(t) >= start + k
                     and parse_ts(" ".join(t[start:start + k]), fmt) is not None)
            rate = ok / max(1, n)
            if rate < 0.8:
                continue
            key = (round(rate, 2), -start, k)
            if best is None or key > best[0]:
                best = (key, (start, k, fmt, rate))
        if best and best[1][3] >= 0.95:
            break  # an excellent match this early: do not look further right
    return best[1] if best else None


# ---------------------------------------------------------------- sessions

def _find_session(contents: list[str]) -> dict | None:
    n = len(contents)
    for rx, name, marker in SESSION_PATTERNS:
        r = re.compile(rx, re.I)
        ids = []
        for c in contents:
            m = r.search(c)
            if m:
                ids.append(m.group(1) if m.groups() else m.group(0))
        if len(ids) < 0.15 * n:
            continue
        distinct = len(set(ids))
        if distinct < 5 or len(ids) / distinct < 1.5:
            continue  # an id must recur, or there is no session to follow
        return {"regex": rx, "name": name, "markers": [marker] if marker else [],
                "coverage": round(len(ids) / n, 3), "distinct_in_sample": distinct}
    return None


# ---------------------------------------------------------------- line formats

_PID = re.compile(r"\[\d+\]")


def _clean_tok(t: str) -> str:
    return _PID.sub("", t).strip("[]():,")


def _learn_split(lines: list[str]) -> dict | None:
    rows = [ln.split() for ln in lines]
    ts = _find_ts(rows)
    if not ts:
        return None
    start, k, fmt, _ = ts
    after = start + k
    rows = [r for r in rows if len(r) > after and parse_ts(" ".join(r[start:after]), fmt)]
    n = len(rows)
    if n < 10:
        return None
    cols = []
    for pos in range(after, after + MAX_HEADER):
        vals = [_clean_tok(r[pos]) if len(r) > pos else "" for r in rows]
        present = sum(1 for v in vals if v)
        distinct = len(set(vals))
        raw_vals = [r[pos] if len(r) > pos else "" for r in rows]
        cols.append({
            "pos": pos,
            "level": present >= 0.9 * n and sum(v.upper() in LEVEL_MAP for v in vals) >= 0.9 * n,
            "number": sum(bool(_NUM.match(v)) for v in vals) >= 0.9 * n,
            "tz": sum(bool(_TZ_TOKEN.match(v)) for v in raw_vals) >= 0.9 * n,
            "low_card": present >= 0.9 * n and distinct <= max(40, 0.08 * n) and distinct >= 1,
            "colon": sum(v.endswith(":") or v.endswith("]") for v in raw_vals) >= 0.8 * n,
            "distinct": distinct,
        })
    level_col = next((c for c in cols if c["level"]), None)
    component = host = None
    if level_col:
        L = level_col["pos"]
        nxt = next((c for c in cols if c["pos"] == L + 1), None)
        before = [c for c in cols if c["pos"] < L and c["low_card"] and not c["number"] and not c["tz"]]
        # prefer a column that varies; a constant one (all KERNEL in the sample) still names the source
        before = [c for c in before if c["distinct"] >= 2] or before
        if nxt and nxt["low_card"] and not nxt["number"] and (nxt["colon"] or nxt["distinct"] >= 2):
            component, content_pos = nxt["pos"], L + 2
        else:
            component = before[-1]["pos"] if before else None
            content_pos = L + 1
    else:
        content_pos = after
        for c in cols:  # skip leading numbers / tz, take one low-card column
            if c["number"] or c["tz"]:
                content_pos = c["pos"] + 1
                continue
            if c["low_card"] and c["distinct"] >= 2 and (component is None or c["colon"]):
                if component is not None:  # syslog: "host program[pid]:" -> host, then program
                    host = component
                component = c["pos"]
                content_pos = c["pos"] + 1
                if c["colon"]:
                    break
                continue
            break
    return {
        "kind": "split", "ts_pos": start, "ts_len": k, "ts_format": fmt,
        "level_pos": level_col["pos"] if level_col else None,
        "component_pos": component, "host_pos": host, "content_pos": content_pos,
        "level_source": "column" if level_col else "keywords",
    }


def _json_key(obj: dict, names: tuple[str, ...]) -> str | None:
    low = {k.lower(): k for k in obj}
    return next((low[n] for n in names if n in low), None)


def _learn_json(lines: list[str]) -> dict | None:
    objs = []
    for ln in lines:
        try:
            o = json.loads(ln)
            if isinstance(o, dict):
                objs.append(o)
        except json.JSONDecodeError:
            pass
    if len(objs) < 0.9 * len(lines):
        return None
    keys = {f: _json_key(objs[0], names) for f, names in _JSON_KEYS.items()}
    if not keys["ts"] or not keys["content"]:
        return None
    vals = [str(o.get(keys["ts"], "")) for o in objs]
    fmt = None
    for f, k in TS_FORMATS:
        if sum(1 for v in vals if len(v.split()) == k and parse_ts(v, f)) >= 0.9 * len(vals):
            fmt = f
            break
    if not fmt:
        return None
    return {"kind": "json", "ts_key": keys["ts"], "ts_format": fmt, "level_key": keys["level"],
            "component_key": keys["component"], "content_key": keys["content"],
            "level_source": "column" if keys["level"] else "keywords"}


# ---------------------------------------------------------------- parsing with a spec

def _level(raw: str | None, content: str, source: str) -> str:
    if source == "column" and raw:
        v = _clean_tok(str(raw)).upper()
        return LEVEL_MAP.get(v, v[:12] or "INFO")
    if _ERR_WORDS.search(content):
        return "ERROR"
    if _WARN_WORDS.search(content):
        return "WARN"
    return "INFO"


def compile_parser(spec: dict):
    """Return parse(line) -> (ts_str, component, host, level, session_id, content) or None."""
    sess = re.compile(spec["session"]["regex"], re.I) if spec.get("session") else None

    def sid_of(content: str) -> str | None:
        if not sess:
            return None
        m = sess.search(content)
        return (m.group(1) if m.groups() else m.group(0)) if m else None

    fmt = spec["ts_format"]
    src = spec.get("level_source", "keywords")

    if spec["kind"] == "split":
        a, k, P = spec["ts_pos"], spec["ts_len"], spec["content_pos"]
        lp, cp, hp = spec.get("level_pos"), spec.get("component_pos"), spec.get("host_pos")

        def parse(line: str):
            t = line.split(None, P)
            if len(t) < P:
                return None
            content = t[P] if len(t) > P else ""
            ts = clean_ts(" ".join(t[a:a + k]), fmt)
            comp = _clean_tok(t[cp]).split("$")[0] if cp is not None and cp < len(t) else "-"
            host = t[hp] if hp is not None and hp < len(t) else None
            return ts, comp, host, _level(t[lp] if lp is not None else None, content, src), sid_of(content), content
        return parse

    if spec["kind"] == "json":
        def parse(line: str):
            try:
                o = json.loads(line)
            except json.JSONDecodeError:
                return None
            if not isinstance(o, dict) or spec["ts_key"] not in o:
                return None
            content = str(o.get(spec["content_key"], ""))
            comp = str(o.get(spec["component_key"], "-")) if spec.get("component_key") else "-"
            lv = o.get(spec["level_key"]) if spec.get("level_key") else None
            return (clean_ts(str(o[spec["ts_key"]]), fmt), comp, None, _level(lv, content, src),
                    sid_of(content), content)
        return parse

    rx = re.compile(spec["regex"])

    def parse(line: str):
        m = rx.match(line)
        if not m:
            return None
        g = m.groupdict()
        content = g.get("content") or ""
        sid = g.get("session") or sid_of(content)
        return (clean_ts(g["ts"], fmt), _clean_tok(g.get("component") or "-") or "-", g.get("host"),
                _level(g.get("level"), content, src if g.get("level") is not None else "keywords"),
                sid, content)
    return parse


def check(spec: dict, lines: list[str]) -> dict:
    """Code check of a proposed format on lines it was not learned from."""
    parse = compile_parser(spec)
    ok, bad, levels, comps, sids = 0, [], Counter(), Counter(), 0
    for ln in lines:
        try:
            r = parse(ln)
        except Exception:  # noqa: BLE001 - a bad spec is a failed check, not a crash
            r = None
        if r and r[5] is not None and parse_ts(r[0], spec["ts_format"]) is not None:
            ok += 1
            levels[r[3]] += 1
            comps[r[1]] += 1
            sids += r[4] is not None
        elif len(bad) < 5:
            bad.append(ln[:300])
    n = max(1, len(lines))
    return {"lines": len(lines), "parsed": ok, "rate": round(ok / n, 4), "failures": bad,
            "levels": dict(levels.most_common(8)), "components": len(comps),
            "top_components": [c for c, _ in comps.most_common(6)],
            "session_coverage": round(sids / max(1, ok), 3)}


# ---------------------------------------------------------------- windows

WINDOWS = [(60, "1 minute"), (300, "5 minutes"), (900, "15 minutes"), (3600, "1 hour"),
           (21600, "6 hours"), (86400, "1 day")]


def pick_window(span_s: float) -> tuple[int, str]:
    for s, name in WINDOWS:
        if span_s / s <= 6000:
            return s, name
    return WINDOWS[-1]


def _span(spec: dict, head: list[str], tail: list[str]) -> tuple[str | None, str | None, float]:
    parse = compile_parser(spec)

    def first_ts(lines):
        for ln in lines:
            r = parse(ln)
            if r:
                t = parse_ts(r[0], spec["ts_format"])
                if t:
                    return t
        return None
    t0, t1 = first_ts(head), first_ts(list(reversed(tail)))
    if not t0 or not t1:
        return None, None, 0.0
    return t0.isoformat(), t1.isoformat(), max(0.0, (t1 - t0).total_seconds())


# ---------------------------------------------------------------- entry points

def _finish(spec: dict, learn_lines: list[str], held: list[str], path: Path, method: str) -> dict:
    parse = compile_parser({**spec, "session": None})
    contents = [r[5] for r in (parse(ln) for ln in learn_lines + held) if r]
    spec["session"] = _find_session(contents)
    spec["method"] = method
    spec["check"] = check(spec, held)
    start, end, span = _span(spec, learn_lines, tail_lines(path))
    ws, wname = pick_window(span)
    spec.update(start=start, end=end, span_s=span, window_s=ws, window=wname)
    spec["accepted"] = spec["check"]["rate"] >= ACCEPT
    parse = compile_parser(spec)
    spec["preview"] = [
        {"line": ln[:400], "parsed": dict(zip(("ts", "component", "host", "level", "session", "content"), r)) if r else None}
        for ln, r in ((ln, parse(ln)) for ln in learn_lines[:8])
    ]
    return spec


def learn_by_code(path: Path) -> dict | None:
    """Stage 1: no model. Returns a checked spec, or None if no layout fits."""
    path = Path(path)
    learn_lines, held = sample(path)
    for learner in (_learn_json, _learn_split):
        spec = learner(learn_lines)
        if spec:
            spec = _finish(spec, learn_lines, held, path, "code")
            if spec["check"]["rate"] >= 0.5:
                return spec
    return None


PROPOSE_SCHEMA = {
    "type": "object",
    "properties": {
        "regex": {"type": "string"},
        "ts_format": {"type": "string"},
        "explanation": {"type": "string"},
    },
    "required": ["regex", "ts_format", "explanation"],
}

PROPOSE_SYSTEM = """You write parsers for log files. Given sample lines, return:
- regex: ONE Python regular expression that matches a whole line, with named groups.
  Required groups: ts (the timestamp text) and content (the free-text message, to end of line).
  Optional groups: level, component, host, session (a recurring id such as a request or job id).
- ts_format: a Python strptime format that parses the text captured by ts, or "epoch_s" / "epoch_ms".
- explanation: one sentence.
Return JSON only. Do not invent fields that are not in the lines."""


async def learn_with_model(
    path: Path, on_progress=None, feedback: dict | None = None,
    extra_held: list[str] | None = None, all_paths: list[Path] | None = None,
) -> dict:
    """Stage 2: the local model proposes a regex; code checks it on held-out lines."""
    from . import llm
    path = Path(path)
    learn_lines, held = sample(path)
    if extra_held:
        held = held + extra_held
    shown = "\n".join(ln[:300] for ln in learn_lines[:25])
    user = f"Sample lines:\n{shown}"
    if feedback:
        err_line = f"Error: {feedback['error']}\n" if feedback.get("error") else ""
        user += (f"\n\nYour previous regex was:\n{feedback['regex']}\nIt parsed only "
                 f"{feedback['rate']:.0%} of held-out lines.\n{err_line}"
                 f"Lines it failed on:\n" + "\n".join(feedback["failures"]))
    res = await llm.chat_json(PROPOSE_SYSTEM, user, PROPOSE_SCHEMA, max_tokens=500, on_progress=on_progress)
    d = res.data
    raw_rx = re.sub(r"\(\?<([A-Za-z_]\w*)>", r"(?P<\1>", d.get("regex", ""))
    spec = {"kind": "regex", "regex": raw_rx, "ts_format": d.get("ts_format", ""),
            "explanation": d.get("explanation", ""), "level_source": "column",
            "model": res.model, "tokens_in": res.tokens_in, "tokens_out": res.tokens_out}
    try:
        rx = re.compile(spec["regex"])
        if not {"ts", "content"} <= set(rx.groupindex):
            raise ValueError("missing ts or content group")
    except (re.error, ValueError) as e:
        spec.update(accepted=False, check={"rate": 0.0, "failures": [], "error": f"Bad regex: {e}"})
        return spec
    if "level" not in rx.groupindex:
        spec["level_source"] = "keywords"
    spec = _finish(spec, learn_lines, held, path, "model")
    if all_paths and len(all_paths) > 1:
        tails = []
        for p in all_paths:
            tails.extend(tail_lines(p))
        start, end, span = _span(spec, learn_lines, tails)
        ws, wname = pick_window(span)
        spec.update(start=start, end=end, span_s=span, window_s=ws, window=wname)
    return spec


async def learn_multi(paths: list[Path], use_model: bool = True, on_progress=None) -> dict:
    """Learn format across one or more .log/.txt files. Code first; model only if needed."""
    paths = [Path(p) for p in paths]
    extra_held: list[str] = []
    for p in paths[1:]:
        _, h = sample(p)
        extra_held.extend(h[:HOLDOUT_PER_CUT * 2])

    spec = learn_by_code(paths[0])
    if spec and extra_held:
        spec["check"] = check(spec, sample(paths[0])[1] + extra_held)
        spec["accepted"] = spec["check"]["rate"] >= ACCEPT
    if spec and len(paths) > 1:
        tails = []
        for p in paths:
            tails.extend(tail_lines(p))
        start, end, span = _span(spec, sample(paths[0])[0], tails)
        ws, wname = pick_window(span)
        spec.update(start=start, end=end, span_s=span, window_s=ws, window=wname)
    if spec and spec["accepted"]:
        return spec
    if not use_model:
        return spec or {"accepted": False, "method": "code", "check": {"rate": 0.0, "failures": []}}

    from . import llm
    try:
        proposal = await learn_with_model(paths[0], on_progress=on_progress, extra_held=extra_held, all_paths=paths)
        if not proposal.get("accepted") and proposal.get("check", {}).get("failures") is not None \
                and proposal.get("regex"):
            proposal = await learn_with_model(
                paths[0], on_progress=on_progress, extra_held=extra_held, all_paths=paths,
                feedback={
                    "regex": proposal["regex"], "rate": proposal["check"].get("rate", 0.0),
                    "error": proposal["check"].get("error"),
                    "failures": proposal["check"].get("failures", [])[:5],
                },
            )
    except llm.LLMError as e:
        out = spec or {"accepted": False, "method": "code", "check": {"rate": 0.0, "failures": []}}
        out.setdefault("check", {})["llm_error"] = str(e)[:200]
        return out
    best = max([s for s in (spec, proposal) if s], key=lambda s: s.get("check", {}).get("rate", 0.0))
    return best


async def learn(path: Path, use_model: bool = True, on_progress=None) -> dict:
    """Code first; the model only if code cannot explain the lines. Always checked."""
    return await learn_multi([Path(path)], use_model=use_model, on_progress=on_progress)


def iter_rows(spec: dict, files: list[Path]) -> Iterator[tuple]:
    """Canonical rows for ingest.py: (ts, component, module, host, level, session, content, label, detail)."""
    parse = compile_parser(spec)
    for p in files:
        with open(p, "rb") as f:
            for raw in f:
                r = parse(_decode(raw))
                if r:
                    ts, comp, host, level, sid, content = r
                    yield ts, comp, None, host, level, sid, content, 0, None


def make_entry(title: str, files: list[Path], spec: dict, description: str = "") -> dict:
    """Registry entry (config.DATASETS shape) for a dataset with a learned format."""
    sess = spec.get("session") or {}
    how = {"code": "learned by code", "model": "proposed by the local model and checked by code"}
    return {
        "title": title,
        "kind": f"Added log ({spec.get('kind', 'text')} format, {how.get(spec.get('method'), 'learned')})",
        "window": spec["window"],
        "window_s": spec["window_s"],
        "label_kind": "No labels (an added log is not scored)",
        "session_name": sess.get("name"),
        "session_markers": sess.get("markers", []),
        "description": description or f"Log file added through the upload screen: {', '.join(Path(f).name for f in files)}.",
        "files": [Path(f).as_posix() for f in files],
        "spec": {k: v for k, v in spec.items() if k != "preview"},
        "user": True,
        "labelled": False,
    }
