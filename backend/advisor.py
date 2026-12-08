"""
VII Advisor: recommends what to do about each top incident.

The local model reads a compact pack: the top upheld incidents (root cause,
chain, components, template meanings), how often each has happened before,
and the Oracle's forecast. It answers with one or two actions per incident.
Every recommendation must cite evidence ids from the pack (I-xxx, A-xxxx,
T<n>) and may only quote numbers that are in the pack; the same deterministic
check as the Verifier runs on it. A recommendation that fails is replaced by
the playbook's rule for that kind of anomaly, so the operator always gets an
action, and the source of each one (model or playbook) is shown.

After a human reviewer rejects the recommendations, the Advisor is called
again with the reviewer's note and must address it.
"""
from __future__ import annotations

import json
import re

from . import brief, llm
from .config import DATASETS, processed_dir

TOP_INCIDENTS = 3
TIMEOUT_S = 600

URGENCY = ["now", "today", "watch"]
SCHEMA = {
    "type": "object",
    "properties": {
        "summary": {"type": "string"},
        "recommendations": {
            "type": "array",
            "items": {"type": "object", "properties": {
                "incident": {"type": "string"},
                "action": {"type": "string"},
                "why": {"type": "string"},
                "urgency": {"type": "string", "enum": URGENCY},
                "cites": {"type": "array", "items": {"type": "string"}}},
                "required": ["incident", "action", "why", "urgency", "cites"]},
        },
    },
    "required": ["summary", "recommendations"],
}

SYSTEM = (
    "You are the Advisor, a site reliability engineer recommending actions to an on-call operator. "
    "You get the top incidents found in a system's logs: the root cause (the first anomaly), the chain "
    "of anomalies that followed, the components and message meanings involved, how often the same "
    "pattern happened before, and a failure forecast. For each incident give one concrete action "
    "(check, restart, drain, scale, replace, roll back, open a ticket...) naming the component, and "
    "why, in plain language. urgency: now (likely to fail soon), today, or watch. Rules: cite the "
    "ids you rely on (I-xxx, A-xxxx, T<n>) in cites, always including the incident id. Only use "
    "numbers that appear in the pack, copied exactly. At most 25 words per field. Then a one-sentence summary."
)

# rule-based fallback: what an SRE runbook would say for each kind of signal
PLAYBOOK = {
    "error_spike": ("Inspect the error log of {comp} around {start} and restart or fail over {comp} if errors continue.", "now"),
    "warn_spike": ("Review the warnings from {comp} around {start}; check the disk, memory and network it reports on.", "today"),
    "volume_spike": ("Find what is flooding the log from {comp} around {start}; throttle the caller or scale {comp}.", "today"),
    "metric_shift": ("Check the load and latency of {comp} around {start}; scale it out if the slowdown persists.", "today"),
    "template_burst": ("Look up message T{tid} from {comp}; it repeated far above normal. Fix its cause or silence it.", "today"),
    "new_template": ("A new message T{tid} appeared in {comp}. Check for a recent deploy or config change.", "watch"),
    "sequence": ("Trace the flagged sessions of {comp}; their steps are out of order. Retry or re-replicate them.", "today"),
    "session_timing": ("Inspect the slow sessions on {comp}'s host; drain the host if it keeps building slowly.", "now"),
}


def _incidents(ds: str) -> list[dict]:
    out = processed_dir(ds)
    inc = json.loads((out / "incidents.json").read_text(encoding="utf-8"))
    return inc[:TOP_INCIDENTS]


def evidence_pack(ds: str, note: str | None = None) -> tuple[dict, set[str]]:
    out = processed_dir(ds)
    anomalies = {a["id"]: a for a in json.loads((out / "anomalies.json").read_text(encoding="utf-8"))}
    ann = json.loads((out / "annotations.json").read_text(encoding="utf-8")) if (out / "annotations.json").exists() else {}
    fc = json.loads((out / "forecast.json").read_text(encoding="utf-8")) if (out / "forecast.json").exists() else {}
    valid: set[str] = set()
    items = []
    for inc in _incidents(ds):
        valid.add(inc["id"])
        root = anomalies.get(inc["root"]["anomaly"], {})
        valid.add(root.get("id", ""))
        tid = inc["root"].get("template")
        if tid is not None:
            valid.add(f"T{tid}")
        hist = root.get("history") or {}
        chain = []
        for c in inc["chain"][:5]:
            valid.add(c["id"])
            chain.append(f"{c['id']} {c['title']} (+{brief_offset(c['offset_s'])})")
        items.append({
            "id": inc["id"], "severity": inc["severity"], "title": inc["title"],
            "start": inc["start"][:16], "end": inc["end"][:16],
            "components": inc["components"][:3],
            "root": f"{root.get('id')} {inc['root']['title']} on {inc['root'].get('component') or 'unknown component'}",
            "root_detail": (f"value {brief._fmt(root.get('value'))} vs baseline {brief._fmt(root.get('baseline'))}"
                            if root.get("value") is not None else ""),
            "message": (f"T{tid}: {(ann.get(str(tid)) or {}).get('meaning') or inc['root'].get('template_text', '')}"
                        if tid is not None else ""),
            "chain": chain, "links": inc.get("links", [])[:3],
            "seen_before": hist.get("count", 0), "sessions": inc.get("sessions", 0),
        })
    pack = {"system": DATASETS[ds]["title"] + ": " + DATASETS[ds]["kind"], "incidents": items,
            "forecast": (f"{fc['question']} Risk now {fc['now']['risk']} ({fc['now']['level']})"
                         if fc.get("trained") else "no forecast available"),
            "note": note}
    return pack, {v for v in valid if v}


def brief_offset(s: int) -> str:
    if s <= 0:
        return "0 min"
    return f"{s // 60} min" if s < 3600 else f"{s / 3600:.0f} h" if s < 86400 else f"{s / 86400:.1f} days"


def render(pack: dict) -> str:
    lines = [pack["system"], f"Forecast: {pack['forecast']}", "", "Incidents:"]
    for i in pack["incidents"]:
        lines.append(f"{i['id']} [{i['severity']}] {i['title']}, {i['start']} to {i['end']}, "
                     f"components {', '.join(i['components']) or 'n/a'}")
        lines.append(f"   root cause: {i['root']} {i['root_detail']}".rstrip())
        if i["message"]:
            lines.append(f"   message {i['message']}")
        lines.append(f"   chain: {'; '.join(i['chain'])}")
        if i["links"]:
            lines.append(f"   linked because: {'; '.join(i['links'])}")
        lines.append(f"   same pattern seen {i['seen_before']} times before"
                     + (f"; {i['sessions']} sessions affected" if i["sessions"] else ""))
    return "\n".join(lines)


def check(recs: list[dict], pack: dict, valid: set[str]) -> list[dict]:
    """The Verifier's rules: cites must exist in the pack, numbers must be in the pack."""
    blob = render(pack)
    known = {n.replace(",", "").rstrip(".") for n in brief._NUM.findall(blob)}
    known |= set(re.findall(r"\d+", blob)) | {x.lstrip("0") for x in re.findall(r"\d+", blob)}
    id_digits = {re.sub(r"\D", "", v).lstrip("0") for v in valid} | {re.sub(r"\D", "", v) for v in valid}
    for r in recs:
        cites = [c.strip() for c in r.get("cites", []) if isinstance(c, str)]
        if r.get("incident") and r["incident"] not in cites:
            cites.append(r["incident"])
        bad = [c for c in cites if c not in valid]
        text = f"{r.get('action', '')} {r.get('why', '')}"
        nums = {n for n in brief._numbers_in(re.sub(r"\b(?:A-\d{4}|I-\d{3}|[TM]\d+)\b", "", text)) if n not in id_digits}
        unknown = sorted(n for n in nums if n not in known and n.lstrip("0") not in known)
        problems = []
        if r.get("incident") not in valid:
            problems.append(f"names an incident not in the pack: {r.get('incident')}")
        if bad:
            problems.append(f"cites ids not in the pack: {', '.join(bad)}")
        if unknown:
            problems.append(f"quotes numbers not in the pack: {', '.join(unknown)}")
        r["cites"] = [c for c in cites if c in valid]
        r["verified"] = not problems
        r["problems"] = problems
    return recs


def playbook(ds: str, inc: dict) -> dict:
    det = inc["root"]["detector"]
    text, urg = PLAYBOOK.get(det, ("Investigate {comp} around {start}.", "today"))
    comp = inc["root"].get("component") or (inc["components"][0] if inc["components"] else "the component")
    tid = inc["root"].get("template")
    action = text.format(comp=comp, start=inc["start"][:16].replace("T", " "), tid=tid if tid is not None else "?")
    cites = [inc["id"], inc["root"]["anomaly"]] + ([f"T{tid}"] if tid is not None else [])
    return {"incident": inc["id"], "action": action,
            "why": f"Root cause: {det.replace('_', ' ')} ({inc['root']['anomaly']}). Playbook rule for this signal.",
            "urgency": "now" if inc["severity"] == "high" and urg != "watch" else urg,
            "cites": cites, "verified": True, "problems": [], "source": "playbook"}


async def advise(ds: str, note: str | None = None, previous: list | None = None,
                 on_progress: llm.ProgressFn | None = None) -> dict:
    pack, valid = evidence_pack(ds, note)
    user = "Evidence pack:\n" + render(pack)
    if note:
        prev = "; ".join(f"{r['incident']}: {r['action']}" for r in (previous or []))
        user += (f"\n\nA human reviewer REJECTED your previous recommendations ({prev}). Reviewer's note: "
                 f"\"{note}\". Rewrite them so they address the note.")
    meta: dict = {}
    recs: list[dict] = []
    summary = ""
    try:
        r = await llm.chat_json(SYSTEM, user, SCHEMA, max_tokens=650, timeout=TIMEOUT_S, on_progress=on_progress)
        recs = check([dict(x, source="model") for x in r.data.get("recommendations", [])], pack, valid)
        summary = r.data.get("summary", "").strip()
        meta = {"model": r.model, "ms": r.latency_ms, "tokens_in": r.tokens_in, "tokens_out": r.tokens_out}
    except llm.LLMError as e:
        meta = {"error": str(e)[:300]}
    incs = _incidents(ds)
    kept = [x for x in recs if x["verified"]]
    dropped = [x for x in recs if not x["verified"]]
    covered = {x["incident"] for x in kept}
    for inc in incs:  # every top incident gets an action: the playbook fills the gaps
        if inc["id"] not in covered:
            kept.append(playbook(ds, inc))
    order = {i["id"]: k for k, i in enumerate(incs)}
    kept.sort(key=lambda x: (order.get(x["incident"], 99), URGENCY.index(x.get("urgency", "watch"))
                             if x.get("urgency") in URGENCY else 3))
    return {"summary": summary or f"{len(incs)} incidents need attention; actions below are ordered by incident rank.",
            "recommendations": kept, "dropped": dropped, "note": note,
            "from_model": sum(1 for x in kept if x["source"] == "model"),
            "from_playbook": sum(1 for x in kept if x["source"] == "playbook"),
            **meta}


def save(ds: str, advice: dict, review: dict | None = None) -> dict:
    out = {**advice, "review": review}
    (processed_dir(ds) / "advice.json").write_text(json.dumps(out, indent=1), encoding="utf-8")
    return out


def load(ds: str) -> dict | None:
    p = processed_dir(ds) / "advice.json"
    return json.loads(p.read_text(encoding="utf-8")) if p.exists() else None
