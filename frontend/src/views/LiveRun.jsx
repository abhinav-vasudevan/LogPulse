import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import clsx from 'clsx'
import { AnimatePresence, motion } from 'framer-motion'
import { ArrowDown, ArrowRight, Check, CircleStop, Cpu, Gavel, Play, Radio, UserCheck, X as XIcon } from 'lucide-react'
import { Button, Card, CardHead, Empty, Linked, Reading, Status, STATUS_COLOR, Tag } from '../components/ui'
import { fmtInt, fmtMs, useData } from '../lib/hooks'
import { runDataset, stopDataset, submitReview } from '../lib/api'
import { useStore } from '../store/useStore'
import { Recommendation } from './Evidence'

const NONE = {}
const pretty = (s) => s.replace(/_/g, ' ')

// ---------------------------------------------------------------- run clock

function useClock(running) {
  const [now, setNow] = useState(() => Date.now() / 1000)
  useEffect(() => {
    if (!running) return undefined
    setNow(Date.now() / 1000)
    const t = setInterval(() => setNow(Date.now() / 1000), 1000)
    return () => clearInterval(t)
  }, [running])
  return now
}

const fmtClock = (s) => {
  if (s == null || s < 0) return '—'
  const m = Math.floor(s / 60)
  return `${String(m).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`
}

// ---------------------------------------------------------------- agent graph (Fig. 2)

const W = 118, H = 58, CY = 165
const VBW = 1250                       // viewBox width
const VBH = 545
const DX = 300                         // detector column
const X = { scout: 10, baseline: 150, triage: 490, annotate: 630, skeptic: 770, correlate: 910, oracle: 1060, right: 150 }
const RW = 140                         // width of the brief / verify column
const R2 = 402                         // second row: briefing, advice, human review
const BY = 345, VY = 462
const MAIN = {
  scout: { x: X.scout, y: CY - H / 2, num: 'I', agent: 'Scout', job: 'parse logs' },
  baseline: { x: X.baseline, y: CY - H / 2, num: 'II', agent: 'Cartographer', job: 'baselines' },
  triage: { x: X.triage, y: CY - H / 2, num: 'III', agent: 'Sentinel', job: 'rank + early signals' },
  annotate: { x: X.annotate, y: CY - H / 2, num: 'II', agent: 'Cartographer', job: 'explain templates' },
  skeptic: { x: X.skeptic, y: CY - H / 2, num: 'IV', agent: 'Skeptic', job: 'argue it is benign' },
  correlate: { x: X.correlate, y: CY - H / 2, num: 'V', agent: 'Correlator', job: 'group into incidents' },
  oracle: { x: X.oracle, y: CY - H / 2, num: 'VI', agent: 'Oracle', job: 'forecast failures' },
  brief: { x: X.right, y: BY, w: RW, num: 'III', agent: 'Sentinel', job: 'write briefing' },
  verify: { x: X.right, y: VY, w: RW, num: '—', agent: 'Verifier', job: 'check evidence' },
  advise: { x: 440, y: R2, w: 130, num: 'VII', agent: 'Advisor', job: 'recommend actions' },
  review: { x: 660, y: R2, w: 150, num: 'H', agent: 'Human reviewer', job: 'approve or reject' },
}
const DW = 150, DH = 28, DGAP = 36

function GraphNode({ n, status, active }) {
  const w = n.w || W
  const c = STATUS_COLOR[status] || STATUS_COLOR.idle
  return (
    <g>
      {(status === 'running' || status === 'waiting') && (
        <rect x={n.x - 4} y={n.y - 4} width={w + 8} height={H + 8} rx={12} fill="none"
          stroke={status === 'waiting' ? 'var(--color-amber)' : 'var(--color-signal)'} strokeWidth={1.5} className="pulse-dot" />
      )}
      <rect x={n.x} y={n.y} width={w} height={H} rx={8}
        fill={status === 'running' ? 'rgb(14 116 105 / 0.1)' : status === 'waiting' ? 'rgb(192 106 0 / 0.12)' : status === 'idle' || !status ? '#fbfaf4' : 'var(--color-sheet)'}
        stroke={c} strokeWidth={status === 'running' || active ? 2 : 1.2}
        strokeDasharray={!status || status === 'idle' ? '4 3' : undefined} />
      <text x={n.x + 10} y={n.y + 18} className="num" fontSize={10} fill="var(--color-ink-3)">{n.num}</text>
      <text x={n.x + 10} y={n.y + 34} fontSize={13} fontWeight={600} fill="var(--color-ink)">{n.agent}</text>
      <text x={n.x + 10} y={n.y + 49} fontSize={10.5} fill="var(--color-ink-2)">{n.job}</text>
      <circle cx={n.x + w - 12} cy={n.y + 14} r={4} fill={!status || status === 'idle' ? 'transparent' : c} stroke={c} strokeWidth={1.4} />
    </g>
  )
}

function Edge({ d, state, retry }) {
  const color = state === 'flow' ? 'var(--color-signal)' : state === 'done' ? (retry ? 'var(--color-amber)' : 'var(--color-ink)') : 'rgb(26 28 30 / 0.22)'
  return (
    <path d={d} fill="none" stroke={color} strokeWidth={state === 'flow' ? 2 : 1.3}
      strokeDasharray={state === 'flow' ? '6 5' : retry ? '4 3' : undefined}
      className={state === 'flow' ? 'edge-flow' : undefined}
      markerEnd={`url(#arrow-${state === 'flow' ? 'flow' : state === 'done' ? (retry ? 'retry' : 'done') : 'idle'})`} />
  )
}

export function AgentGraph({ ds, detectors, runEvents, runStatus }) {
  const agents = useStore((s) => s.agents[ds] ?? NONE)
  const st = (k) => agents[k]?.status || 'idle'
  const dets = detectors.map((name, i) => ({ name, x: DX, y: CY - ((detectors.length * DGAP - 8) / 2) + i * DGAP }))
  const detStatus = (name) => st(`detect:${name}`)
  const edge = (a, b) => (a === 'done' && (b === 'running' || b === 'waiting') ? 'flow' : a === 'done' && b !== 'idle' ? 'done' : 'idle')
  const retried = runEvents.some((e) => e.type === 'handoff' && e.from === 'verify' && e.to === 'brief')
  const rethought = runEvents.some((e) => e.type === 'handoff' && e.from === 'review' && e.to === 'advise')
  const published = runEvents.some((e) => e.type === 'handoff' && e.to === 'dashboard')
  const last = runEvents.find((e) => e.type === 'handoff')
  const allDet = detectors.length && detectors.every((n) => detStatus(n) === 'done') ? 'done'
    : detectors.some((n) => detStatus(n) === 'running') ? 'running' : 'idle'

  return (
    <Card>
      <CardHead fig="Fig. 2" title="Agent graph, live"
        note="The LangGraph topology. A pulsing node is working now; a moving dashed edge is a handoff in flight."
        right={<span className="flex gap-3 text-[11px] text-ink-3">
          {['running', 'done', 'stopped', 'failed'].map((k) => <Status key={k} status={k} />)}
        </span>} />
      <div className="px-3 pt-2 pb-3 overflow-x-auto">
        <svg viewBox={`0 0 ${VBW} ${VBH}`} className="w-full min-w-[900px] h-auto" role="img"
          aria-label="Agent graph: Scout, Cartographer, eight parallel detectors, Sentinel triage, Cartographer annotation, Skeptic, Correlator, Oracle, Sentinel briefing, Verifier, Advisor and the human reviewer">
          <defs>
            {[['idle', 'rgb(26 28 30 / 0.3)'], ['done', '#1a1c1e'], ['flow', '#0e7469'], ['retry', '#c06a00']].map(([k, c]) => (
              <marker key={k} id={`arrow-${k}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0 0L10 5L0 10z" fill={c} />
              </marker>
            ))}
          </defs>

          <Edge d={`M${X.scout + W} ${CY}H${X.baseline - 2}`} state={edge(st('scout'), st('baseline'))} />
          {dets.map((d) => (
            <g key={d.name}>
              <Edge d={`M${X.baseline + W} ${CY}C${DX - 24} ${CY} ${DX - 26} ${d.y + DH / 2} ${DX - 2} ${d.y + DH / 2}`} state={edge(st('baseline'), detStatus(d.name))} />
              <Edge d={`M${DX + DW} ${d.y + DH / 2}C${X.triage - 24} ${d.y + DH / 2} ${X.triage - 26} ${CY} ${X.triage - 2} ${CY}`} state={edge(detStatus(d.name), st('triage'))} />
            </g>
          ))}
          {[['triage', 'annotate'], ['annotate', 'skeptic'], ['skeptic', 'correlate']].map(([a, b]) => (
            <Edge key={a} d={`M${X[a] + W} ${CY}H${X[b] - 2}`} state={edge(st(a), st(b))} />
          ))}
          <Edge d={`M${X.correlate + W} ${CY}H${X.oracle - 2}`} state={edge(st('correlate'), st('oracle'))} />
          <Edge d={`M${X.oracle + W / 2} ${CY + H / 2}V${324}H${X.right + RW / 2}V${BY - 2}`} state={edge(st('oracle'), st('brief'))} />
          <text x={X.right + RW / 2 + 8} y={318} fontSize={9.5} fill="var(--color-ink-3)">then the briefing, the advice and a human decision</text>
          <Edge d={`M${X.right + 45} ${BY + H}V${VY - 2}`} state={edge(st('brief'), st('verify'))} />
          <Edge d={`M${X.right + 100} ${VY}V${BY + H + 2}`} state={retried ? (st('brief') === 'running' ? 'flow' : 'done') : 'idle'} retry />
          <text x={X.right + 106} y={(BY + H + VY) / 2 + 3} fontSize={9.5} fill={retried ? 'var(--color-amber-ink)' : 'var(--color-ink-3)'}>retry</text>
          <Edge d={`M${X.right + RW} ${VY + H / 2}C${380} ${VY + H / 2} ${390} ${R2 + H / 2} ${MAIN.advise.x - 2} ${R2 + H / 2}`} state={edge(st('verify'), st('advise'))} />
          <Edge d={`M${MAIN.advise.x + MAIN.advise.w} ${R2 + H / 2}H${MAIN.review.x - 2}`} state={edge(st('advise'), st('review'))} />
          <Edge d={`M${MAIN.review.x + 40} ${R2}C${MAIN.review.x + 40} ${R2 - 44} ${MAIN.advise.x + 70} ${R2 - 44} ${MAIN.advise.x + 70} ${R2 - 2}`}
            state={rethought ? (st('advise') === 'running' ? 'flow' : 'done') : 'idle'} retry />
          <text x={MAIN.review.x - 50} y={R2 - 40} fontSize={9.5} textAnchor="middle" fill={rethought ? 'var(--color-amber-ink)' : 'var(--color-ink-3)'}>reject + note: rethink</text>
          <Edge d={`M${MAIN.review.x + MAIN.review.w} ${R2 + H / 2}H${878}`} state={published ? 'done' : st('review') === 'waiting' ? 'flow' : 'idle'} />

          {Object.entries(MAIN).map(([k, n]) => <GraphNode key={k} n={n} status={st(k)} active={last?.to === k} />)}

          {dets.map((d) => {
            const s = detStatus(d.name)
            const c = STATUS_COLOR[s] || STATUS_COLOR.idle
            const summary = agents[`detect:${d.name}`]?.summary?.split(': ')[1]
            return (
              <g key={d.name}>
                <rect x={d.x} y={d.y} width={DW} height={DH} rx={6}
                  fill={s === 'running' ? 'rgb(14 116 105 / 0.1)' : s === 'idle' ? '#fbfaf4' : 'var(--color-sheet)'}
                  stroke={c} strokeWidth={s === 'running' ? 1.8 : 1.1} strokeDasharray={s === 'idle' ? '4 3' : undefined}
                  className={s === 'running' ? 'pulse-dot' : undefined} />
                <text x={d.x + 9} y={d.y + 18} fontSize={11} fill="var(--color-ink)">{pretty(d.name)}</text>
                {summary && <text x={d.x + DW - 8} y={d.y + 18} fontSize={10} textAnchor="end" className="num"
                  fill={summary.startsWith('0 ') ? 'var(--color-ink-3)' : 'var(--color-signal)'}>{summary.split(' ')[0]}</text>}
              </g>
            )
          })}
          <text x={DX} y={dets.length ? dets[0].y - 8 : 20} fontSize={10} fill="var(--color-ink-3)">
            III Sentinel · {detectors.length} detectors in parallel{allDet === 'running' ? ' (running)' : ''}
          </text>

          <g>
            <rect x={880} y={R2 + H / 2 - 15} width={190} height={30} rx={15}
              fill={published ? 'var(--color-ink)' : '#fbfaf4'} stroke={published ? 'var(--color-ink)' : 'rgb(26 28 30 / 0.3)'}
              strokeDasharray={published ? undefined : '4 3'} />
            <text x={975} y={R2 + H / 2 + 4} fontSize={11} textAnchor="middle" fill={published ? 'var(--color-paper)' : 'var(--color-ink-3)'}>
              approved, published
            </text>
          </g>
        </svg>
        {last && (
          <p className="px-2 mt-1 flex items-center gap-2 text-[12px] text-ink-2">
            <span className="text-ink-3">Last handoff</span>
            <span className="font-medium">{last.from_agent}</span><ArrowRight size={12} className="text-signal" />
            <span className="font-medium">{last.to_agent}</span>
            <span className="text-ink-3 truncate">· {last.what}</span>
          </p>
        )}
      </div>
    </Card>
  )
}

// ---------------------------------------------------------------- now working

// The model's output so far. Follows new text while you are at the bottom;
// scroll up to read and it stays put until you jump back to the latest.
function StreamBox({ text, done }) {
  const ref = useRef(null)
  const stick = useRef(true)   // follow new text; only a scroll by the reader turns it off
  const ours = useRef(-1)      // scrollTop we set ourselves, so our own scroll events are ignored
  const [away, setAway] = useState(false)
  const toBottom = () => {
    const el = ref.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    ours.current = el.scrollTop
  }
  useLayoutEffect(() => { if (stick.current) toBottom() }, [text])
  const onScroll = () => {
    const el = ref.current
    if (Math.abs(el.scrollTop - ours.current) < 2) return
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24
    stick.current = atBottom
    setAway(!atBottom)
  }
  const jump = () => { stick.current = true; setAway(false); toBottom() }
  return (
    <div className="relative mt-2">
      <pre ref={ref} onScroll={onScroll} tabIndex={0} aria-label="Model output"
        className="h-[220px] resize-y min-h-[120px] overflow-y-auto overscroll-contain rounded-[6px] bg-ink text-[#d9f2ee] px-3 py-2.5 text-[11.5px] leading-[1.55] whitespace-pre-wrap break-words font-mono focus:outline-none focus-visible:ring-2 focus-visible:ring-signal">
        {text || ' '}{!done && <span className="caret">▍</span>}
      </pre>
      {away && (
        <button type="button" onClick={jump}
          className="absolute bottom-2.5 right-4 h-7 px-2.5 rounded-full bg-paper/95 text-ink text-[11.5px] font-medium flex items-center gap-1 shadow">
          <ArrowDown size={12} /> {done ? 'Jump to end' : 'Jump to latest'}
        </button>
      )}
    </div>
  )
}

function NowWorking({ ds, running }) {
  const agents = useStore((s) => s.agents[ds] ?? NONE)
  const stream = useStore((s) => s.stream[ds])
  const active = Object.entries(agents).filter(([, a]) => a.status === 'running' || a.status === 'waiting')
  const label = (k) => {
    const [node, det] = k.split(':')
    const n = MAIN[node]
    return det ? `Sentinel · ${pretty(det)}` : n ? `${n.agent} · ${n.job}` : node
  }
  return (
    <Card className="flex flex-col">
      <CardHead fig={<Radio size={12} className={running ? 'text-signal pulse-dot' : ''} />} title="Now working"
        note="Which agent holds the baton, and what the model is writing right now." />
      <div className="px-5 py-4 flex-1 flex flex-col gap-3">
        {!active.length ? (
          <p className="text-[13px] text-ink-3">{running ? 'Between steps…' : 'No agent is working. Start a run to watch it live.'}</p>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {active.map(([k]) => (
              <Tag key={k} tone="signal" className="h-[26px] text-[12px]">
                <span className="w-1.5 h-1.5 rounded-full bg-signal pulse-dot" /> {label(k)}
              </Tag>
            ))}
          </div>
        )}
        {stream && (
          <div>
            <div className="flex items-baseline justify-between gap-3 text-[12px]">
              <span className="font-medium text-ink">
                {stream.done ? `Last output: ${stream.agent}, ` : `${stream.agent} is `}
                {stream.node === 'brief'
                  ? `${stream.done ? 'briefing' : 'writing the briefing'}${stream.round > 1 ? ` (draft ${stream.round})` : ''}`
                  : stream.node === 'advise'
                    ? `${stream.done ? 'recommendations' : 'recommending actions'}${stream.round > 1 ? ` (rethink ${stream.round - 1})` : ''}`
                    : stream.done ? 'template meanings' : 'explaining templates'}
              </span>
              <span className="num text-ink-3">
                {!stream.done && stream.waiting_s != null
                  ? `reading the prompt · ${stream.waiting_s.toFixed(0)} s`
                  : `${fmtInt(stream.tokens_out)} tokens${!stream.done && stream.tps ? ` · ${stream.tps} tok/s` : ''}`}
              </span>
            </div>
            <StreamBox key={`${stream.run_id}-${stream.seq}`} text={stream.text} done={stream.done} />
            <p className="mt-1.5 text-[11px] text-ink-3">
              {stream.trimmed && 'Earlier output trimmed. '}{stream.model} on this machine, streamed token by token. Not stored in the ledger.
            </p>
          </div>
        )}
      </div>
    </Card>
  )
}

// ---------------------------------------------------------------- human review gate

export function ReviewPanel({ ds }) {
  const pending = useStore((s) => s.review[ds])
  const { data: advice } = useData(pending ? `/datasets/${ds}/advice` : null, [pending?.round])
  const { data: brief } = useData(pending ? `/datasets/${ds}/brief` : null)
  const { data: fc } = useData(pending ? `/datasets/${ds}/forecast` : null)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState(null)
  if (!pending) return null
  const send = (approve) => {
    if (!approve && !note.trim()) { setErr('Write a note so the Advisor knows what to change.'); return }
    setBusy(true); setErr(null)
    submitReview(ds, approve, note.trim() || null).then(() => setNote('')).catch((e) => setErr(e.message)).finally(() => setBusy(false))
  }
  return (
    <Card className="border-amber/60 shadow-[0_0_0_3px_rgb(192_106_0/0.15)]">
      <CardHead fig={<UserCheck size={13} className="text-amber pulse-dot" />} title="Your decision: approve the recommended actions?"
        note={`The agents have paused (LangGraph interrupt) and wait for you. Round ${pending.round}. Approve to publish, or reject with a note and the Advisor rethinks.`} />
      <div className="px-5 py-4 grid gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0">
          {advice?.summary && <p className="font-display text-[1.15rem] leading-snug font-medium mb-3"><Linked text={advice.summary} ds={ds} /></p>}
          <ol className="flex flex-col gap-3">
            {(advice?.recommendations || []).map((r, i) => <li key={i}><Recommendation r={r} ds={ds} /></li>)}
          </ol>
          {advice?.dropped?.length > 0 && <p className="mt-3 text-[11.5px] text-ink-3">{advice.dropped.length} model suggestion(s) failed the evidence check and were replaced by playbook rules.</p>}
        </div>
        <div className="flex flex-col gap-3 text-[12.5px]">
          {brief?.headline && <div><p className="text-ink-3 text-[11.5px]">Briefing</p><p className="leading-snug">{brief.headline}</p></div>}
          {fc?.trained && <div><p className="text-ink-3 text-[11.5px]">Forecast</p><p className="leading-snug">{fc.question} Risk now <b className="num">{fc.now.risk.toFixed(2)}</b> ({fc.now.level}).</p></div>}
          <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} placeholder="Note for the Advisor (needed to reject), e.g. 'restarting KERNEL is not allowed, suggest a diagnostic step first'"
            className="w-full rounded-[6px] border border-rule-2 bg-paper px-2.5 py-2 text-[12.5px] leading-snug" />
          {err && <p className="text-fault text-[12px]">{err}</p>}
          <div className="flex gap-2">
            <Button variant="signal" onClick={() => send(true)} disabled={busy} className="flex-1"><Check size={15} /> Approve</Button>
            <Button variant="danger" onClick={() => send(false)} disabled={busy} className="flex-1"><XIcon size={15} /> Reject + rethink</Button>
          </div>
        </div>
      </div>
    </Card>
  )
}

// ---------------------------------------------------------------- tokens and cost

const RATES_KEY = 'logpulse.rates'
const DEFAULT_RATES = { in: 0.15, out: 0.6 } // USD per million tokens, a small hosted model

function useRates() {
  const [rates, setRates] = useState(() => {
    try { return { ...DEFAULT_RATES, ...JSON.parse(localStorage.getItem(RATES_KEY) || '{}') } } catch { return DEFAULT_RATES }
  })
  const update = (k, v) => {
    const next = { ...rates, [k]: Math.max(0, Number(v) || 0) }
    setRates(next)
    localStorage.setItem(RATES_KEY, JSON.stringify(next))
  }
  return [rates, update]
}

export const usd = (x) => (x < 0.01 && x > 0 ? `$${x.toFixed(4)}` : `$${(x || 0).toFixed(2)}`)

function Usage({ ds }) {
  const usage = useStore((s) => s.usage[ds])
  const session = useStore((s) => s.llm)
  const stream = useStore((s) => s.stream[ds])
  const [rates, setRate] = useRates()
  const { data: all } = useData('/usage')
  const hw = all?.rates
  const live = stream && !stream.done ? stream.tokens_out || 0 : 0
  const tin = usage?.tokensIn || 0
  const tout = (usage?.tokensOut || 0) + live
  const cloud = (tin * rates.in + tout * rates.out) / 1e6
  const sessionCloud = (session.tokensIn * rates.in + (session.tokensOut + live) * rates.out) / 1e6
  // energy: model time x machine power x electricity price (rates from the API settings)
  const energy = hw ? ((usage?.ms || 0) / 3.6e6) * (hw.watts / 1000) * hw.kwh_price : 0
  const allCloud = all ? (all.total.tokens_in * rates.in + all.total.tokens_out * rates.out) / 1e6 : 0
  return (
    <Card>
      <CardHead fig={<Cpu size={12} />} title="Tokens and cost" note="This run, counted live as the model writes." />
      <div className="px-5 py-4">
        <div className="grid grid-cols-2 gap-3">
          <div>
            <p className="text-[11.5px] text-ink-3">Tokens in</p>
            <p className="num text-[24px] font-semibold leading-tight">{fmtInt(tin)}</p>
            {live > 0 && <p className="text-[10.5px] text-ink-3 leading-tight">prompt counted when the call returns</p>}
          </div>
          <div>
            <p className="text-[11.5px] text-ink-3">Tokens out</p>
            <p className="num text-[24px] font-semibold leading-tight">
              {fmtInt(tout)}{live > 0 && <span className="ml-1 text-[11px] text-signal align-middle">+{live} live</span>}
            </p>
          </div>
        </div>
        <div className="mt-3 flex flex-col gap-1.5">
          <Reading label="Model calls" value={fmtInt(usage?.calls || 0)} />
          <Reading label="Speed" value={live && stream.tps ? `${stream.tps} tok/s` : '—'} />
          <Reading label="Model time" value={usage?.ms ? fmtMs(usage.ms) : '—'} />
        </div>
        <div className="mt-4 pt-3 border-t border-rule flex flex-col gap-1.5">
          <Reading label="Cloud bill (model runs locally)" value="$0.00" tone="var(--color-signal)" />
          <Reading label="Energy, this run" value={hw ? usd(energy) : '—'} />
          <Reading label="Cloud-equivalent, this run" value={usd(cloud)} />
          <Reading label="Cloud-equivalent, since API start" value={usd(sessionCloud)} />
        </div>
        <div className="mt-3 pt-3 border-t border-rule flex flex-col gap-1.5">
          <p className="text-[11.5px] text-ink-3">All runs to date{all?.since ? ` (since ${new Date(all.since * 1000).toLocaleDateString('en-GB')})` : ''}, kept across restarts</p>
          <Reading label="Model calls · tokens" value={all ? `${fmtInt(all.total.calls)} · ${fmtInt(all.total.tokens_in + all.total.tokens_out)}` : '—'} />
          <Reading label="Model time" value={all ? fmtMs(all.total.ms) : '—'} />
          <Reading label="Energy" value={all ? `${usd(all.total.energy_usd)} (${all.total.energy_kwh.toFixed(3)} kWh)` : '—'} />
          <Reading label="Cloud-equivalent" value={all ? usd(allCloud) : '—'} />
        </div>
        <details className="mt-3 text-[11.5px] text-ink-3">
          <summary className="cursor-pointer select-none">Estimate rates (USD per million tokens)</summary>
          <div className="mt-2 grid grid-cols-2 gap-2">
            {[['in', 'Input'], ['out', 'Output']].map(([k, l]) => (
              <label key={k} className="flex flex-col gap-1">
                <span>{l}</span>
                <input type="number" min="0" step="0.05" value={rates[k]} onChange={(e) => setRate(k, e.target.value)}
                  className="num h-8 px-2 rounded-[5px] border border-rule-2 bg-paper text-ink text-[12px]" />
              </label>
            ))}
          </div>
          <p className="mt-2 leading-snug">Cloud-equivalent: what the same tokens would cost on a hosted model at these rates. Energy uses {hw ? `${hw.watts} W at $${hw.kwh_price}/kWh` : 'the API settings'} (LOGPULSE_WATTS, LOGPULSE_KWH_PRICE).</p>
        </details>
      </div>
    </Card>
  )
}

// ---------------------------------------------------------------- conversation feed

function FeedItem({ ev }) {
  const time = new Date(ev.ts * 1000).toLocaleTimeString('en-GB')
  let body
  if (ev.type === 'handoff') {
    body = (
      <>
        <p className="flex flex-wrap items-center gap-1.5 text-[13px]">
          <span className="font-medium">{ev.from_agent}</span>
          <ArrowRight size={13} className="text-signal" />
          <span className="font-medium">{ev.to_agent}{ev.detector ? '' : ''}</span>
          {ev.detector && <Tag className="h-[19px]">{pretty(ev.detector)}</Tag>}
        </p>
        <p className="text-[12.5px] text-ink-2 leading-snug"><Linked text={ev.what} ds={ev.dataset} /></p>
      </>
    )
  } else if (ev.type === 'decision') {
    body = (
      <>
        <p className="flex flex-wrap items-center gap-1.5 text-[13px]">
          <Gavel size={13} className="text-amber" />
          <span className="font-medium">{ev.agent}</span> decided
          <Tag tone={ev.decision.startsWith('rejected') ? 'fault' : ev.decision === 'send back' || ev.decision.includes('drop') || ev.decision === 'rethought' ? 'amber' : 'signal'} className="h-[19px]">{ev.decision}</Tag>
        </p>
        <p className="text-[12.5px] text-ink-2 leading-snug"><Linked text={ev.why} ds={ev.dataset} /></p>
      </>
    )
  } else if (ev.type === 'llm_call') {
    body = (
      <p className="text-[12.5px] text-ink-2">
        <span className="font-medium text-ink">{ev.agent}</span> model call {ev.ok ? 'returned' : 'failed'} ·{' '}
        <span className="num">{fmtInt(ev.tokens_in)} in / {fmtInt(ev.tokens_out)} out · {fmtMs(ev.ms)}</span>
        {ev.error && <span className="text-fault"> · {ev.error}</span>}
      </p>
    )
  } else if (ev.type === 'review_request') {
    body = (
      <p className="flex flex-wrap items-center gap-1.5 text-[13px] font-semibold text-amber-ink">
        <UserCheck size={14} /> Paused for a human decision on {ev.actions} recommended actions (round {ev.round})
      </p>
    )
  } else if (ev.type.startsWith('run_')) {
    const tone = { run_start: 'text-signal', run_end: 'text-ink', run_fail: 'text-fault', run_cancelled: 'text-amber-ink' }[ev.type]
    const text = { run_start: 'Run started', run_end: `Run finished in ${fmtMs(ev.ms)}`, run_fail: `Run failed: ${ev.error}`,
      run_cancelled: `${ev.summary} after ${fmtMs(ev.ms)}` }[ev.type]
    body = <p className={clsx('text-[13px] font-semibold', tone)}>{text}</p>
  } else {
    const verb = { agent_start: 'started', agent_end: 'finished', agent_fail: 'failed' }[ev.type]
    body = (
      <p className="text-[12.5px] text-ink-2">
        <span className="font-medium text-ink">{ev.agent}</span> {verb}
        {ev.detector && <> · {pretty(ev.detector)}</>}
        {ev.summary && <> · <Linked text={ev.summary} ds={ev.dataset} /></>}
        {ev.error && <span className="text-fault"> · {ev.error}</span>}
        {ev.ms > 0 && <span className="num text-ink-3"> · {fmtMs(ev.ms)}</span>}
      </p>
    )
  }
  const dot = { handoff: 'bg-signal', decision: 'bg-amber', review_request: 'bg-amber', agent_fail: 'bg-fault', run_fail: 'bg-fault', run_cancelled: 'bg-amber' }[ev.type] || 'bg-ink/40'
  return (
    <motion.li layout="position" initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
      className="grid grid-cols-[64px_10px_1fr] gap-3 py-2.5 border-b border-rule last:border-0">
      <span className="num text-[11px] text-ink-3 pt-0.5">{time}</span>
      <span className={clsx('mt-[6px] w-2 h-2 rounded-full', dot)} />
      <div className="min-w-0 flex flex-col gap-0.5">{body}</div>
    </motion.li>
  )
}

const FILTERS = {
  all: () => true,
  talk: (e) => e.type === 'handoff' || e.type === 'decision' || e.type === 'review_request' || e.type.startsWith('run_'),
  model: (e) => e.type === 'llm_call',
}

function Feed({ runEvents }) {
  const [filter, setFilter] = useState('talk')
  const shown = runEvents.filter(FILTERS[filter]).slice(0, 120)
  return (
    <Card>
      <CardHead fig="Fig. 3" title="Agent conversation"
        note="Who handed what to whom, and every decision, newest first. Each line is a hash-chained event in the ledger."
        right={
          <div className="flex rounded-[6px] border border-rule-2 p-0.5 bg-paper text-[12px]">
            {[['talk', 'Handoffs + decisions'], ['all', 'Everything'], ['model', 'Model calls']].map(([k, l]) => (
              <button key={k} type="button" onClick={() => setFilter(k)}
                className={clsx('h-7 px-2.5 rounded-[4px] transition-colors', filter === k ? 'bg-ink text-paper' : 'text-ink-2 hover:text-ink')}>
                {l}
              </button>
            ))}
          </div>
        } />
      {!shown.length ? <Empty title="Nothing yet">Events appear here as the agents work.</Empty> : (
        <ol className="px-5 py-1 max-h-[560px] overflow-y-auto">
          <AnimatePresence initial={false}>
            {shown.map((ev) => <FeedItem key={ev.id} ev={ev} />)}
          </AnimatePresence>
        </ol>
      )}
    </Card>
  )
}

// ---------------------------------------------------------------- page

export default function LiveRun({ ds }) {
  const d = useStore((s) => s.datasets.find((x) => x.id === ds))
  const run = useStore((s) => s.runs[ds])
  const allEvents = useStore((s) => s.events)
  const { data: topo } = useData('/topology')
  const running = run?.status === 'running'
  const reviewing = useStore((s) => !!s.review[ds])
  const now = useClock(running)
  const [error, setError] = useState(null)
  const [stopping, setStopping] = useState(false)

  const runId = run?.run_id
  const runEvents = useMemo(
    () => allEvents.filter((e) => e.dataset === ds && (!runId || e.run_id === runId)),
    [allEvents, ds, runId],
  )
  const detectors = topo?.fan_out?.detect || []
  const elapsed = run?.started ? (running ? now : run.finished || now) - run.started : null

  const start = () => { setError(null); runDataset(ds).catch((e) => setError(e.message)) }
  const stop = () => {
    setStopping(true)
    stopDataset(ds).catch((e) => setError(e.message)).finally(() => setStopping(false))
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-[12px] font-medium text-ink-3">Live run · {d?.title ?? ds}</p>
          <h1 className="mt-1 font-display text-[clamp(1.9rem,3vw,2.6rem)] leading-none font-semibold flex items-center gap-3">
            {running && reviewing ? 'Waiting for your decision' : running ? 'Agents at work' : run?.status === 'stopped' ? 'Stopped by you' : run?.status === 'failed' ? 'Run failed' : run?.status === 'done' ? 'Run complete' : 'Ready to run'}
            {running && <span className="w-3 h-3 rounded-full bg-signal pulse-dot" />}
          </h1>
          <p className="mt-2 text-[13px] text-ink-2 flex flex-wrap gap-x-3">
            <span>Elapsed <span className="num font-medium text-ink">{fmtClock(elapsed)}</span></span>
            {runId && <span className="num text-ink-3">{runId}</span>}
            <span className="text-ink-3">You can stop the agents at any moment.</span>
          </p>
        </div>
        <div className="flex items-center gap-2">
          {running ? (
            <Button variant="danger" onClick={stop} disabled={stopping} className="h-11 px-5 text-[14px]">
              <CircleStop size={17} /> {stopping ? 'Stopping…' : 'Stop the agents'}
            </Button>
          ) : (
            <Button variant="ink" onClick={start} className="h-11 px-5 text-[14px]">
              <Play size={16} /> {run ? 'Run again' : 'Run agents'}
            </Button>
          )}
        </div>
      </div>

      {error && <Card className="px-5 py-3 border-fault/40 bg-fault-wash text-[13px] text-fault">{error}</Card>}
      {run?.status === 'stopped' && (
        <Card className="px-5 py-3 border-amber/40 bg-amber-wash text-[13px] text-amber-ink">
          You stopped this run, and the model stopped writing. The briefing on the Overview is still the one from the last completed run.
        </Card>
      )}

      <ReviewPanel ds={ds} />

      <AgentGraph ds={ds} detectors={detectors} runEvents={runEvents} runStatus={run?.status} />

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_340px]">
        <NowWorking ds={ds} running={running} />
        <Usage ds={ds} />
      </div>

      <Feed runEvents={runEvents} />
    </div>
  )
}
