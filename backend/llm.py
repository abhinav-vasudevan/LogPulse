"""
Ollama client. Every call is a real HTTP request to the local Ollama server.
Failures raise (never return a placeholder string), so callers can retry or
degrade visibly. Structured output: the JSON schema goes in `format`, which
makes a small local model return valid JSON reliably.
"""
from __future__ import annotations

import json
import os
import time
from dataclasses import dataclass, field
from typing import Awaitable, Callable

import httpx


def _base() -> str:
    host = os.environ.get("OLLAMA_HOST", "").strip()
    if not host or host.startswith("0.0.0.0"):
        return "http://127.0.0.1:11434"  # 127.0.0.1, not localhost: avoids an IPv6 miss on Windows
    if not host.startswith(("http://", "https://")):
        host = f"http://{host}"
    if host.count(":") < 2:
        host = f"{host}:11434"
    return host.rstrip("/")


BASE = _base()
MODEL = os.environ.get("LOGPULSE_MODEL", "qwen3.5:9b")
TIMEOUT_S = float(os.environ.get("LOGPULSE_LLM_TIMEOUT", "240"))
# qwen3.5 is a thinking model; with thinking on, hidden reasoning eats the
# token budget. Off unless LOGPULSE_THINK=1.
THINK = os.environ.get("LOGPULSE_THINK", "0").lower() in ("1", "true", "yes")


class LLMError(RuntimeError):
    pass


class LLMConnectionError(LLMError):
    pass


class LLMTimeoutError(LLMError):
    pass


@dataclass
class LLMResult:
    data: dict | list
    text: str
    model: str
    latency_ms: int
    tokens_in: int = 0
    tokens_out: int = 0
    raw: dict = field(default_factory=dict, repr=False)


ProgressFn = Callable[[dict], Awaitable[None]]


STREAM_CHARS = 16_000  # how much of the live output the dashboard can scroll back through


def _progress(parts: list[str], chunks: int, started: float, first_token_at: float | None, now: float,
              prompt_est: int = 0) -> dict:
    text = "".join(parts)
    gen_s = now - first_token_at if first_token_at else 0
    return {
        "tokens_out": chunks,
        "tps": round(chunks / gen_s, 1) if gen_s > 0.5 else None,
        "waiting_s": round(now - started, 1) if first_token_at is None else None,
        "text": text[-STREAM_CHARS:],
        "trimmed": len(text) > STREAM_CHARS,
        "elapsed_s": round(now - started, 1),   # model time so far, for the live cost
        "prompt_est": prompt_est,               # prompt tokens, estimated until the call returns
    }


async def chat_json(
    system: str,
    user: str,
    schema: dict,
    max_tokens: int = 900,
    temperature: float = 0.2,
    timeout: float = TIMEOUT_S,
    on_progress: ProgressFn | None = None,
) -> LLMResult:
    """Streamed call: tokens are counted as they arrive and reported through
    on_progress (throttled), so the UI can show the model writing live.
    Cancelling the awaiting task closes the stream, and Ollama stops generating."""
    payload = {
        "model": MODEL,
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
        "format": schema,
        "stream": True,
        "think": THINK,
        "keep_alive": "30m",
        "options": {"temperature": temperature, "num_predict": max_tokens, "num_ctx": 8192},
    }
    prompt_est = (len(system) + len(user)) // 4
    started = time.monotonic()
    first_token_at = None
    parts: list[str] = []
    chunks = 0
    raw: dict = {}
    last_report = 0.0
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(timeout, connect=10.0)) as client:
            async with client.stream("POST", f"{BASE}/api/chat", json=payload) as r:
                if r.status_code == 404:
                    raise LLMError(f"Model '{MODEL}' not found. Run: ollama pull {MODEL}")
                if r.status_code != 200:
                    body = (await r.aread()).decode(errors="replace")
                    raise LLMError(f"Ollama HTTP {r.status_code}: {body[:300]}")
                async for line in r.aiter_lines():
                    if not line.strip():
                        continue
                    msg = json.loads(line)
                    if "error" in msg:
                        raise LLMError(f"Ollama error: {msg['error']}")
                    piece = (msg.get("message") or {}).get("content", "")
                    if piece:
                        if first_token_at is None:
                            first_token_at = time.monotonic()
                        parts.append(piece)
                        chunks += 1
                    if msg.get("done"):
                        raw = msg
                        break
                    now = time.monotonic()
                    if on_progress and now - last_report >= 0.6:
                        last_report = now
                        await on_progress(_progress(parts, chunks, started, first_token_at, now, prompt_est))
                if on_progress:  # the throttle skips the last stretch; send the finished text
                    await on_progress(_progress(parts, chunks, started, first_token_at, time.monotonic(), prompt_est))
    except httpx.ConnectError as e:
        raise LLMConnectionError(f"Ollama not reachable at {BASE}") from e
    except httpx.TimeoutException as e:
        raise LLMTimeoutError(f"Ollama did not answer within {timeout:.0f}s") from e
    latency_ms = round((time.monotonic() - started) * 1000)
    text = "".join(parts)
    try:
        data = json.loads(text)
    except json.JSONDecodeError as e:
        raise LLMError(f"Model returned invalid JSON ({e}); first 200 chars: {text[:200]!r}") from e
    res = LLMResult(
        data=data,
        text=text,
        model=MODEL,
        latency_ms=latency_ms,
        tokens_in=raw.get("prompt_eval_count", 0),
        tokens_out=raw.get("eval_count", chunks),
        raw=raw,
    )
    from . import usage
    usage.record(MODEL, res.tokens_in, res.tokens_out, latency_ms)
    return res


async def health() -> dict:
    try:
        async with httpx.AsyncClient(timeout=4.0) as client:
            r = await client.get(f"{BASE}/api/tags")
            r.raise_for_status()
            models = [m["name"] for m in r.json().get("models", [])]
        return {"reachable": True, "model": MODEL, "model_present": MODEL in models, "models": models}
    except Exception as e:  # noqa: BLE001 - health is a probe, report whatever happened
        return {"reachable": False, "model": MODEL, "model_present": False, "error": str(e)[:200]}
