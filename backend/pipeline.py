"""
The LogPulse agent graph (LangGraph).

  scout ──> baseline ──┬─> detect (error_spike)   ─┐
                       ├─> detect (metric_shift)  ─┤
                       ├─> ...one per detector...  ─┼─> triage ──> annotate ──> skeptic ──> correlate ──> oracle ──┐
                       └─> detect (sequence)      ─┘                                                              │
                                    END <── review <── advise <── verify <── brief <──────────────────────────────┘
                                   (approve)  │  ^                 │          ^
                                              └──┘ reject + note   └─ retry ──┘

- scout     (I Scout)         raw logs -> canonical Parquet + templates (skipped if cached)
- baseline  (II Cartographer) per-window baselines and mined metrics
- detect    (III Sentinel)    one parallel branch per detector, fanned out with Send
- triage    (III Sentinel)    rank, corroborate, find early signals, score against labels
- annotate  (II Cartographer) LLM gives each important template a meaning (cached)
- skeptic   (IV Skeptic)      argues each anomaly is benign; dismissed ones are demoted, not deleted
- correlate (V Correlator)    groups upheld anomalies into incidents and names the root cause
- oracle    (VI Oracle)       forecasts failure risk per window (trained on early time, tested on later)
- brief     (III Sentinel)    LLM writes a briefing in which every statement cites evidence ids
- verify    (Verifier)        deterministic check of every citation and number; failures go
                              back to brief once with the reasons, then are dropped
- advise    (VII Advisor)     LLM recommends an action per top incident, checked like the briefing;
                              the playbook fills any gap
- review    (Human)           the run pauses (LangGraph interrupt) until a person approves, or
                              rejects with a note, which sends the Advisor back to rethink

Heavy work runs in worker threads so the API stays responsive. Every step
publishes start/end events with real durations to the event bus, plus:
  handoff   what one agent passes to the next (from -> to, with a summary)
  decision  a choice an agent made (ranked, retried, accepted, dropped)
  llm_stream the model writing, token by token (ephemeral, not in the ledger)
A run is an asyncio task; cancelling it stops the graph between steps and
closes any open model stream, so Ollama stops generating. A
checkpointer is attached from the start: each run is a thread whose state can
be inspected, and the human review gate will pause on it.
"""
from __future__ import annotations

import asyncio
import operator
import time
import uuid
from typing import Annotated, TypedDict

from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command, Send, interrupt

from . import advisor, baseline, brief, cartographer, correlator, events, ingest, llm, oracle, sentinel, skeptic, usage
from .config import DATASETS

AGENTS = {
    "scout": ("I", "Scout"),
    "baseline": ("II", "Cartographer"),
    "detect": ("III", "Sentinel"),
    "triage": ("III", "Sentinel"),
    "annotate": ("II", "Cartographer"),
    "skeptic": ("IV", "Skeptic"),
    "correlate": ("V", "Correlator"),
    "oracle": ("VI", "Oracle"),
    "brief": ("III", "Sentinel"),
    "verify": ("—", "Verifier"),
    "advise": ("VII", "Advisor"),
    "review": ("H", "Human reviewer"),
}

MAX_BRIEF_ROUNDS = 2
MAX_REVIEW_ROUNDS = 3
REVIEWS: dict[str, asyncio.Future] = {}   # run_id -> the pending human decision
PENDING: dict[str, dict] = {}             # dataset -> what the reviewer is looking at


class RunState(TypedDict, total=False):
    run_id: str
    dataset: str
    force_ingest: bool
    ingest: dict
    profile: dict
    candidates: Annotated[list, operator.add]  # each detector branch appends
    triage: dict
    annotate: dict
    skeptic: dict
    correlate: dict
    pack: dict
    valid_ids: list
    draft: dict
    draft_meta: dict
    verify_report: dict
    brief_round: int
    brief: dict
    forecast: dict
    advice: dict
    review_round: int
    review: dict


async def _emit(kind: str, node: str, state: dict, **extra) -> None:
    num, name = AGENTS[node]
    if kind == "agent_start":
        usage.set_context(ds=state.get("dataset"), agent=node)  # model calls in this step are billed to it
    await events.publish({
        "type": kind, "agent": name, "numeral": num, "node": node,
        "dataset": state.get("dataset"), "run_id": state.get("run_id"), **extra,
    })


async def _handoff(state: dict, src: str, dst: str, what: str, **extra) -> None:
    await events.publish({
        "type": "handoff", "dataset": state.get("dataset"), "run_id": state.get("run_id"),
        "from": src, "to": dst, "from_agent": AGENTS[src][1],
        "to_agent": AGENTS[dst][1] if dst in AGENTS else dst.capitalize(),
        "what": what, **extra,
    })


async def _decide(node: str, state: dict, decision: str, why: str, **extra) -> None:
    await _emit("decision", node, state, decision=decision, why=why, **extra)


def _streamer(node: str, state: dict, **label):
    """on_progress callback for llm.chat_json: forwards the live stream."""
    num, name = AGENTS[node]

    async def on_progress(p: dict) -> None:
        await events.broadcast({"type": "llm_stream", "agent": name, "numeral": num, "node": node,
                                "dataset": state.get("dataset"), "run_id": state.get("run_id"),
                                "model": llm.MODEL, **label, **p})
    return on_progress


async def _step(node: str, state: dict, fn, summary, **label):
    """Run fn in a thread, wrapped in agent_start / agent_end (or agent_fail) events."""
    await _emit("agent_start", node, state, **label)
    t0 = time.monotonic()
    try:
        result = await asyncio.to_thread(fn)
    except Exception as e:
        await _emit("agent_fail", node, state, error=f"{type(e).__name__}: {e}"[:400],
                    ms=round((time.monotonic() - t0) * 1000), **label)
        raise
    await _emit("agent_end", node, state, ms=round((time.monotonic() - t0) * 1000),
                summary=summary(result), **label)
    return result


# ---------------------------------------------------------------- nodes

async def scout(state: RunState) -> dict:
    ds = state["dataset"]
    if ingest.is_ingested(ds) and not state.get("force_ingest"):
        import json
        from .config import processed_dir
        info = json.loads((processed_dir(ds) / "ingest.json").read_text(encoding="utf-8"))
        await _emit("agent_end", "scout", state, ms=0, cached=True,
                    summary=f"Using parsed data: {info['lines']:,} lines, {info['templates']} templates")
        await _decide("scout", state, "reuse", "Logs were already parsed; skipping re-ingest")
        await _handoff(state, "scout", "baseline",
                       f"Structured table: {info['lines']:,} lines, {info['templates']} templates")
        return {"ingest": info}

    def progress(done: int, total: int) -> None:
        events.publish_threadsafe({"type": "progress", "agent": "Scout", "numeral": "I", "node": "scout",
                                   "dataset": ds, "run_id": state["run_id"], "done": done, "total": total})

    info = await _step("scout", state, lambda: ingest.ingest(ds, progress=progress),
                       lambda r: f"Parsed {r['lines']:,} lines into {r['templates']} templates in {r['seconds']}s")
    await _handoff(state, "scout", "baseline",
                   f"Structured table: {info['lines']:,} lines, {info['templates']} templates")
    return {"ingest": info}


async def build_baseline(state: RunState) -> dict:
    ds = state["dataset"]
    prof = await _step("baseline", state, lambda: baseline.build(ds),
                       lambda p: (f"{p['windows']:,} windows of {p['window']}, "
                                  f"{p['metric_slots']} metrics mined from log parameters"))
    await _handoff(state, "baseline", "detect",
                   f"{prof['windows']:,} windows and {prof['metric_slots']} metrics, "
                   f"fanned out to {len(sentinel.DETECTORS)} detectors in parallel",
                   fan_out=list(sentinel.DETECTORS))
    return {"profile": prof}


def fan_out(state: RunState) -> list[Send]:
    return [Send("detect", {"dataset": state["dataset"], "run_id": state["run_id"], "detector": name})
            for name in sentinel.DETECTORS]


async def detect(payload: dict) -> dict:
    name = payload["detector"]
    found = await _step("detect", payload, lambda: sentinel.run_detector(payload["dataset"], name),
                        lambda c: f"{name}: {len(c)} candidate{'s' if len(c) != 1 else ''}",
                        detector=name)
    await _handoff(payload, "detect", "triage", f"{name}: {len(found)} candidate(s)", detector=name)
    return {"candidates": found}


async def triage(state: RunState) -> dict:
    ds = state["dataset"]
    res = await _step("triage", state, lambda: sentinel.triage(ds, state.get("candidates", [])),
                      lambda r: (f"{r['anomalies']} anomalies ranked; recall "
                                 f"{r['evaluation']['headline']['recall']}, precision "
                                 f"{r['evaluation']['headline']['precision']}"
                                 if r["evaluation"].get("headline") else
                                 f"{r['anomalies']} anomalies ranked (no labels to score against)"))
    sev = res.get("by_severity", {})
    n_in = len(state.get("candidates", []))
    await _decide("triage", state, "ranked",
                  f"{n_in} candidates merged into {res['anomalies']} anomalies: "
                  f"{sev.get('high', 0)} high, {sev.get('medium', 0)} medium, {sev.get('low', 0)} low "
                  f"(severity = z-score plus agreement between detectors)")
    if res.get("early_signals"):
        await _decide("triage", state, "early signals",
                      f"{res['early_signals']} anomalies precede a high-severity one and are flagged as precursors")
    await _handoff(state, "triage", "annotate",
                   f"{res['anomalies']} ranked anomalies; their templates need meanings")
    return {"triage": res}


async def annotate(state: RunState) -> dict:
    ds = state["dataset"]
    await _emit("agent_start", "annotate", state)
    t0 = time.monotonic()

    async def on_call(info: dict) -> None:
        await _emit("llm_call", "annotate", state, **info)

    try:
        res = await cartographer.annotate(ds, on_call=on_call, on_progress=_streamer("annotate", state))
    except Exception as e:  # the run continues without annotations, visibly
        await _emit("agent_fail", "annotate", state, error=f"{type(e).__name__}: {e}"[:300],
                    ms=round((time.monotonic() - t0) * 1000))
        return {"annotate": {"error": str(e)[:300]}}
    msg = (f"{res['annotated']} templates explained "
           f"({res['from_cache']} from cache, {res['llm_calls']} model calls)")
    if res["failures"]:
        msg += f"; {len(res['failures'])} call(s) failed"
    await _emit("agent_end", "annotate", state, ms=round((time.monotonic() - t0) * 1000), summary=msg)
    await _decide("annotate", state, "cache" if not res["llm_calls"] else "asked model",
                  f"{res['from_cache']} meanings reused from cache, "
                  f"{res['annotated'] - res['from_cache']} written by the model")
    await _handoff(state, "annotate", "skeptic",
                   f"{res['annotated']} template meanings; every anomaly to be challenged")
    return {"annotate": res}


async def challenge(state: RunState) -> dict:
    ds = state["dataset"]
    res = await _step("skeptic", state, lambda: skeptic.review(ds),
                      lambda r: f"{r['upheld']} upheld, {r['dismissed']} dismissed as benign")
    args = {k: v for k, v in res["by_argument"].items() if v}
    why = ", ".join(f"{v} {k.replace('_', ' ')}" for k, v in args.items()) or "no benign explanation held"
    await _decide("skeptic", state, "dismissed" if res["dismissed"] else "upheld all",
                  f"{res['dismissed']} of {res['reviewed']} anomalies argued benign ({why}); "
                  f"they stay visible but do not become incidents")
    ev = res.get("evaluation")
    if ev and ev.get("real_share_dismissed") is not None:
        await _decide("skeptic", state, "checked",
                      f"Scored after the fact: {ev['real_share_dismissed']:.0%} of dismissed vs "
                      f"{ev['real_share_upheld']:.0%} of upheld anomalies touched a labelled problem")
    await _handoff(state, "skeptic", "correlate", f"{res['upheld']} upheld anomalies to group")
    return {"skeptic": {k: v for k, v in res.items() if k != "evaluation"}}


async def correlate(state: RunState) -> dict:
    ds = state["dataset"]
    res = await _step("correlate", state, lambda: correlator.correlate(ds),
                      lambda r: f"{r['from_anomalies']} anomalies grouped into {r['incidents']} incidents")
    await _decide("correlate", state, "grouped",
                  f"{res['multi']} incidents link several anomalies (largest {res['largest']}); "
                  f"{res['with_lead']} start with an early signal before the main failure")
    await _handoff(state, "correlate", "brief", f"{res['incidents']} incidents with root causes; write the briefing")
    return {"correlate": res}


async def forecast(state: RunState) -> dict:
    ds = state["dataset"]
    res = await _step("oracle", state, lambda: oracle.train(ds),
                      lambda r: (f"Risk now {r['now']['risk']:.2f} ({r['now']['level']}); test AUC "
                                 f"{r['test']['auc']}, {r['test']['warned']}/{r['test']['onsets']} onsets warned"
                                 if r.get("trained") else r.get("reason", "not trained")))
    if res.get("trained"):
        t = res["test"]
        await _decide("oracle", state, "forecast",
                      f"{res['question']} Trained on the first 70% of time, tested on the last 30%: AUC {t['auc']}, "
                      f"{t['warned']} of {t['onsets']} onsets warned"
                      f"{', median ' + t['median_lead'] + ' ahead' if t['median_lead'] else ''}. "
                      f"Target: {'labels' if res['target'] == 'labels' else 'high-severity anomalies (label-blind)'}")
    await _handoff(state, "oracle", "brief",
                   f"Risk {res['now']['risk']:.2f} for the next {res['horizon']}" if res.get("trained")
                   else "No forecast (too little history)")
    slim = {k: v for k, v in res.items() if k != "risk"}
    return {"forecast": slim}


async def write_brief(state: RunState) -> dict:
    ds = state["dataset"]
    rnd = state.get("brief_round", 0) + 1
    await _emit("agent_start", "brief", state, round=rnd)
    t0 = time.monotonic()
    if rnd == 1:
        pack, valid = await asyncio.to_thread(brief.evidence_pack, ds)
    else:
        pack, valid = state["pack"], set(state["valid_ids"])
    feedback = brief.feedback_prompt(state["verify_report"]) if rnd > 1 else None
    try:
        r = await brief.draft_brief(ds, pack, feedback, on_progress=_streamer("brief", state, round=rnd))
    except llm.LLMError as e:
        await _emit("agent_fail", "brief", state, error=str(e)[:300], round=rnd,
                    ms=round((time.monotonic() - t0) * 1000))
        return {"brief_round": rnd, "pack": pack, "valid_ids": sorted(valid),
                "draft": {"headline": "", "findings": [], "early_signals": [], "watch": []},
                "draft_meta": {"error": str(e)[:300]}}
    await _emit("llm_call", "brief", state, ok=True, ms=r.latency_ms, tokens_in=r.tokens_in,
                tokens_out=r.tokens_out, round=rnd)
    await _emit("agent_end", "brief", state, ms=round((time.monotonic() - t0) * 1000), round=rnd,
                summary=f"Draft {rnd}: {len(r.data.get('findings', []))} findings, "
                        f"{len(r.data.get('early_signals', []))} early signals")
    n_st = len(r.data.get("findings", [])) + len(r.data.get("early_signals", [])) + len(r.data.get("watch", []))
    await _handoff(state, "brief", "verify", f"Draft {rnd}: {n_st} statements to check")
    return {"brief_round": rnd, "pack": pack, "valid_ids": sorted(valid), "draft": r.data,
            "draft_meta": {"model": r.model, "ms": r.latency_ms, "tokens_in": r.tokens_in,
                           "tokens_out": r.tokens_out}}


async def verify_brief(state: RunState) -> dict:
    await _emit("agent_start", "verify", state, round=state["brief_round"])
    draft = state["draft"]
    report = brief.verify(draft, state["pack"], set(state["valid_ids"]))
    await _emit("agent_end", "verify", state, ms=0, round=state["brief_round"],
                summary=f"{report['passed']}/{report['checked']} statements verified",
                problems=report["problems"][:6])
    out = {"verify_report": report, "draft": draft}
    failed = bool(state.get("draft_meta", {}).get("error"))
    done = (not report["problems"] and not failed) or state["brief_round"] >= MAX_BRIEF_ROUNDS
    if done:
        out["brief"] = await asyncio.to_thread(
            brief.finalize, state["dataset"], draft, report, state["brief_round"], state.get("draft_meta", {}))
        if report["problems"]:
            await _decide("verify", state, "accept with drops",
                          f"Retry budget used; {len(report['problems'])} unsupported statement(s) dropped")
        else:
            await _decide("verify", state, "accept", f"All {report['checked']} statements cite real evidence")
        await _handoff(state, "verify", "advise", "Verified briefing; recommend actions for the top incidents")
    else:
        await _decide("verify", state, "send back",
                      f"{len(report['problems'])} statement(s) failed; reasons returned to the Sentinel")
        await _handoff(state, "verify", "brief", f"{len(report['problems'])} problem(s) to fix")
    return out


def after_verify(state: RunState) -> str:
    if state.get("brief"):
        return "done"
    return "retry"


async def advise(state: RunState) -> dict:
    ds = state["dataset"]
    rnd = state.get("review_round", 0) + 1
    note = (state.get("review") or {}).get("note") if rnd > 1 else None
    previous = (state.get("advice") or {}).get("recommendations") if rnd > 1 else None
    await _emit("agent_start", "advise", state, round=rnd)
    t0 = time.monotonic()
    res = await advisor.advise(ds, note, previous, on_progress=_streamer("advise", state, round=rnd))
    if res.get("error"):
        await _emit("llm_call", "advise", state, ok=False, error=res["error"], ms=0, round=rnd)
    else:
        await _emit("llm_call", "advise", state, ok=True, ms=res["ms"], tokens_in=res["tokens_in"],
                    tokens_out=res["tokens_out"], round=rnd)
    await _emit("agent_end", "advise", state, ms=round((time.monotonic() - t0) * 1000), round=rnd,
                summary=f"{len(res['recommendations'])} actions: {res['from_model']} from the model, "
                        f"{res['from_playbook']} from the playbook")
    if res["dropped"]:
        await _decide("advise", state, "dropped",
                      f"{len(res['dropped'])} model recommendation(s) failed the evidence check and were replaced "
                      f"by playbook rules")
    if note:
        await _decide("advise", state, "rethought", f"Rewrote the actions to address the reviewer: \"{note[:160]}\"")
    advisor.save(ds, res, {"status": "pending"})
    await _handoff(state, "advise", "review", f"{len(res['recommendations'])} recommended actions for approval")
    return {"advice": res, "review_round": rnd}


async def review(state: RunState) -> dict:
    """Human-in-the-loop gate: the graph pauses here until a person decides."""
    decision = interrupt({"round": state.get("review_round", 1)})
    ds = state["dataset"]
    approved = bool(decision.get("approve"))
    note = (decision.get("note") or "").strip()
    rec = {"status": "approved" if approved else "rejected", "note": note or None,
           "round": state.get("review_round", 1), "ts": time.time()}
    last = not approved and state.get("review_round", 1) >= MAX_REVIEW_ROUNDS
    if last:
        rec["status"] = "rejected (final)"
    advisor.save(ds, state["advice"], rec)
    await _emit("agent_end", "review", state, ms=0, summary=f"Reviewer {rec['status']}" + (f": {note}" if note else ""))
    await _decide("review", state, rec["status"],
                  (f"A person approved {len(state['advice']['recommendations'])} actions" if approved else
                   f"A person rejected the actions{': ' + note if note else ''}"
                   + ("; review budget used, the run ends without approval" if last else "; the Advisor rethinks")))
    if approved or last:
        await _handoff(state, "review", "dashboard", "Briefing, forecast and approved actions published"
                       if approved else "Published as rejected by the reviewer")
    else:
        await _handoff(state, "review", "advise", f"Rejected with a note: {note or '(no note)'}")
    return {"review": rec}


def after_review(state: RunState) -> str:
    r = state.get("review") or {}
    return "rethink" if r.get("status") == "rejected" else "done"


# ---------------------------------------------------------------- graph

def build_graph():
    g = StateGraph(RunState)
    g.add_node("scout", scout)
    g.add_node("baseline", build_baseline)
    g.add_node("detect", detect)
    g.add_node("triage", triage)
    g.add_node("annotate", annotate)
    g.add_node("skeptic", challenge)
    g.add_node("correlate", correlate)
    g.add_node("brief", write_brief)
    g.add_node("verify", verify_brief)
    g.add_node("oracle", forecast)
    g.add_node("advise", advise)
    g.add_node("review", review)
    g.add_edge(START, "scout")
    g.add_edge("scout", "baseline")
    g.add_conditional_edges("baseline", fan_out, ["detect"])
    g.add_edge("detect", "triage")
    g.add_edge("triage", "annotate")
    g.add_edge("annotate", "skeptic")
    g.add_edge("skeptic", "correlate")
    g.add_edge("correlate", "oracle")
    g.add_edge("oracle", "brief")
    g.add_edge("brief", "verify")
    g.add_conditional_edges("verify", after_verify, {"retry": "brief", "done": "advise"})
    g.add_edge("advise", "review")
    g.add_conditional_edges("review", after_review, {"rethink": "advise", "done": END})
    return g.compile(checkpointer=InMemorySaver())


GRAPH = build_graph()

TOPOLOGY = {
    "nodes": [{"id": k, "numeral": v[0], "agent": v[1]} for k, v in AGENTS.items()],
    "edges": [["scout", "baseline"], ["baseline", "detect"], ["detect", "triage"], ["triage", "annotate"],
              ["annotate", "skeptic"], ["skeptic", "correlate"], ["correlate", "oracle"], ["oracle", "brief"],
              ["brief", "verify"], ["verify", "brief"], ["verify", "advise"], ["advise", "review"], ["review", "advise"]],
    "fan_out": {"detect": list(sentinel.DETECTORS)},
}


async def run(dataset: str, force_ingest: bool = False) -> dict:
    if dataset not in DATASETS:
        raise ValueError(f"Unknown dataset {dataset!r}")
    run_id = f"RUN-{uuid.uuid4().hex[:8]}"
    await events.publish({"type": "run_start", "dataset": dataset, "run_id": run_id})
    usage.set_context(ds=dataset, run_id=run_id)
    t0 = time.monotonic()
    waited = 0.0   # time parked at the human gate: the machine is idle then

    def work_ms() -> int:
        return round((time.monotonic() - t0 - waited) * 1000)
    config = {"configurable": {"thread_id": run_id}}
    try:
        final = await GRAPH.ainvoke(
            {"run_id": run_id, "dataset": dataset, "force_ingest": force_ingest, "candidates": []}, config=config)
        while final.get("__interrupt__"):
            # paused at the human gate: wait for a person, then resume the graph from its checkpoint
            fut = asyncio.get_running_loop().create_future()
            REVIEWS[run_id] = fut
            PENDING[dataset] = {"run_id": run_id, "round": final.get("review_round", 1), "since": time.time()}
            await events.publish({"type": "review_request", "dataset": dataset, "run_id": run_id,
                                  "agent": "Human reviewer", "numeral": "H", "node": "review",
                                  "round": final.get("review_round", 1),
                                  "actions": len((final.get("advice") or {}).get("recommendations", [])),
                                  "summary": "Waiting for a person to approve or reject the recommended actions"})
            w0 = time.monotonic()
            try:
                decision = await fut
            finally:
                waited += time.monotonic() - w0
                REVIEWS.pop(run_id, None)
                PENDING.pop(dataset, None)
            final = await GRAPH.ainvoke(Command(resume=decision), config=config)
    except asyncio.CancelledError:
        usage.record_run(dataset, run_id, work_ms(), "cancelled")
        await events.publish({"type": "run_cancelled", "dataset": dataset, "run_id": run_id,
                              "ms": round((time.monotonic() - t0) * 1000),
                              "summary": "Stopped by a human operator"})
        raise
    except Exception as e:
        usage.record_run(dataset, run_id, work_ms(), "failed")
        await events.publish({"type": "run_fail", "dataset": dataset, "run_id": run_id,
                              "error": f"{type(e).__name__}: {e}"[:400]})
        raise
    usage.record_run(dataset, run_id, work_ms(), "done")
    await events.publish({"type": "run_end", "dataset": dataset, "run_id": run_id, "work_ms": work_ms(),
                          "ms": round((time.monotonic() - t0) * 1000),
                          "anomalies": final["triage"]["anomalies"]})
    return {"run_id": run_id, "triage": final["triage"], "profile": final["profile"]}


def submit_review(dataset: str, approve: bool, note: str | None) -> dict:
    pend = PENDING.get(dataset)
    if not pend:
        raise KeyError("No review is waiting on this dataset")
    fut = REVIEWS.get(pend["run_id"])
    if not fut or fut.done():
        raise KeyError("No review is waiting on this dataset")
    fut.set_result({"approve": approve, "note": note})
    return {"run_id": pend["run_id"], "approve": approve, "note": note}


async def review_saved(dataset: str, approve: bool, note: str | None) -> dict:
    """The human gate without a run: approve the saved recommendations, or reject them
    with a note and the Advisor rethinks in the background (a new round to review)."""
    a = advisor.load(dataset)
    if not a or not a.get("recommendations"):
        raise KeyError("No recommendations to review yet: run the agents first")
    rnd = int((a.get("review") or {}).get("round") or 0) + 1
    body = {k: v for k, v in a.items() if k != "review"}
    base = {"type": "advice_reviewed", "dataset": dataset, "agent": "Human reviewer", "numeral": "H", "node": "review",
            "approve": approve, "note": note, "round": rnd}
    if approve:
        advisor.save(dataset, body, {"status": "approved", "note": note, "round": rnd, "ts": time.time()})
        await events.publish({**base, "summary": "Approved the recommended actions"})
        return {"approve": True, "round": rnd}
    advisor.save(dataset, body, {"status": "rethinking", "note": note, "round": rnd, "ts": time.time()})
    await events.publish({**base, "summary": f"Rejected: {note}"})

    async def rethink() -> None:
        usage.set_context(ds=dataset, agent="advise")
        try:
            res = await advisor.advise(dataset, note, a["recommendations"])
            advisor.save(dataset, res, {"status": "not reviewed", "round": rnd, "after_note": note})
            await events.publish({"type": "advice_updated", "dataset": dataset, "agent": "Advisor", "numeral": "VII",
                                  "node": "advise", "round": rnd, "summary": res.get("summary", "")})
        except Exception as e:  # noqa: BLE001 - surface the failure, keep the old advice
            advisor.save(dataset, body, {"status": "rejected", "note": note, "round": rnd, "ts": time.time()})
            await events.publish({"type": "advice_updated", "dataset": dataset, "agent": "Advisor", "numeral": "VII",
                                  "node": "advise", "round": rnd, "error": f"{type(e).__name__}: {e}"[:300]})

    RETHINK[dataset] = asyncio.create_task(rethink())
    return {"approve": False, "round": rnd, "rethinking": True}


RETHINK: dict[str, asyncio.Task] = {}


if __name__ == "__main__":
    import sys

    async def _main(ds: str) -> None:
        q = events.subscribe()
        task = asyncio.create_task(run(ds))
        while not (task.done() and q.empty()):
            try:
                ev = await asyncio.wait_for(q.get(), timeout=0.5)
            except asyncio.TimeoutError:
                continue
            if ev["type"] in ("agent_end", "agent_fail", "run_end", "run_fail", "llm_call"):
                tag = f"{ev.get('numeral', '')} {ev.get('agent', '')}".strip()
                print(f"[{ev['hash']}] {ev['type']:<11} {tag:<16} {ev.get('ms', '')}ms  "
                      f"{ev.get('summary') or ev.get('error') or ''}"
                      f"{' tokens ' + str(ev.get('tokens_out')) if ev['type'] == 'llm_call' else ''}", flush=True)
        task.result()

    asyncio.run(_main(sys.argv[1] if len(sys.argv) > 1 else "openstack"))
