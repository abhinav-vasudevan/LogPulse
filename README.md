# LogPulse

**Early warnings from old logs.** LogPulse is a team of AI agents that reads a system's logs, finds what is abnormal, links related events into incidents and warns you before a failure. Every claim points to the log lines that prove it. It all runs on your own machine with a local model, so no log ever leaves it.

![Home page: a 3D terrain built from real log data](docs/screenshots/home.jpg)

## What it does

1. **Reads** millions of log lines and groups them into a few dozen message types.
2. **Learns** what normal looks like for every part of the system.
3. **Finds** anomalies with 8 detectors running in parallel.
4. **Challenges** each alarm: a Skeptic agent tries to prove it harmless first.
5. **Connects** the survivors into incidents and finds the first domino (root cause).
6. **Explains** it all in plain English, and a checker removes any sentence that doesn't cite real evidence.

![Early warnings: anomalies light up before failures](docs/screenshots/home-early-warnings.jpg)

## Watch the agents work

Press **Run agents** to see which agent is working, what each one hands to the next, and the model writing its answer word by word. **Stop** halts everything in under a second.

![Live run: the agent graph](docs/screenshots/live-run.jpg)

![Live run: the model's output, token count and cost](docs/screenshots/live-model-output.jpg)

## Results

Tested on three real public systems from [Loghub](https://github.com/logpai/loghub). The answer keys are used only for scoring; no detector reads them.

| System | Logs | Result |
|---|---|---|
| OpenStack (cloud) | 207,812 lines | Found all **4 of 4** broken virtual machines |
| BGL (supercomputer, 7 months) | 4.7 M lines | Caught **95%** of alert episodes (330 of 348) |
| HDFS (file system) | 11.2 M lines | **F1 0.80**, with no training on labels |

Warnings come early. On BGL they arrive about 6 hours ahead of the failure (median).

![Analysis: every number, drawn from the saved run](docs/screenshots/analysis.jpg)

## The agents

| Agent | Job |
|---|---|
| Scout | Reads raw logs into one clean table; learns unseen log formats by itself |
| Cartographer | Learns baselines; turns numbers in log text into metrics; explains message types |
| Sentinel | Runs 8 detectors and ranks what they find |
| Skeptic | Argues each anomaly is harmless; only the ones that survive become incidents |
| Correlator | Groups anomalies into incidents and finds the root cause |
| Verifier | Plain code, not AI: rejects any sentence that doesn't cite real evidence |

Coming next: **Oracle** (predicts failures), **Advisor** (recommends fixes) and a human approval step.

## Run it

You need Python 3.11, Node 20.19+ and [Ollama](https://ollama.com).

```bash
python -m venv .venv
.venv/Scripts/python -m pip install -r requirements.txt   # macOS/Linux: .venv/bin/python
ollama pull qwen3.5:9b
cd frontend && npm install && cd ..
```

Put the datasets under `data/raw/` (see [data/README.md](data/README.md)), then:

```bash
start.bat    # Windows: API on :8000, dashboard on http://localhost:5173
```

On other systems, start the two parts by hand:

```bash
.venv/bin/python -m uvicorn backend.main:app --port 8000
cd frontend && npx vite --port 5173
```

**Your own logs:** any other log format works without code. The Scout works out the format itself and checks its guess on lines it hasn't seen before using it.

## Built with

FastAPI · LangGraph · Ollama (Qwen 3.5, 9B) · Drain3 · DuckDB + Parquet · scikit-learn · React + Vite + Tailwind · three.js
