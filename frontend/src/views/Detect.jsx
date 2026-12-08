import { memo, useEffect, useMemo, useState } from 'react'
import clsx from 'clsx'
import { AnimatePresence, motion } from 'framer-motion'
import { Activity, ArrowRight, CircleStop, ClipboardList, Clock, Download, GitBranch, Gauge, MapPin, Play, Radar, Scale, ScrollText, Table2 } from 'lucide-react'
import { Button, Card, CardHead, Cite, Empty, Tag, SEVERITY_TONE } from '../components/ui'
import { INK, SEV_COLOR, compact } from '../components/charts'
import { dur, fmtInt, fmtNum, stamp, useData } from '../lib/hooks'
import { liveSpeed, liveStart, liveStop } from '../lib/api'
import { useStore } from '../store/useStore'
import { LiveAlertBody } from './Evidence'

const pretty = (s) => (s || '').replace(/_/g, ' ')
const SPEEDS = [1, 2, 5, 10, 25, 60] // 60 = as fast as the machine allows
const pct = (x) => (x == null ? '—' : `${(x * 100).toFixed(x < 0.1 ? 2 : 1)}%`)
const windowLabel = (w) => (w || '').replace(/^(\d+) (\w+?)s?$/, '$1-$2')
const DET_COLOR = {
  error_spike: INK.fault, warn_spike: INK.amber, volume_spike: '#3f6fb0', metric_shift: INK.truth,
  template_burst: INK.signal, new_template: '#7a6a2c',
}

// ---------------------------------------------------------------- the stream chart

function StreamChart({ live }) {
  const wins = live.windows
  const [hover, setHover] = useState(null)
  const W = 1000, H = 240, top = 18, bottom = 26, riskH = 44
  const n = 160
  const bw = W / n
  const max = Math.max(1, ...wins.map((w) => w.n))
  const lmax = Math.log1p(max)
  const y = (v) => top + (H - top - bottom - riskH - 8) * (1 - Math.log1p(v) / lmax)
  const base = H - bottom - riskH - 8
  const ry = (r) => H - bottom - r * riskH
  const offset = n - wins.length
  const alertsById = Object.fromEntries(live.alerts.map((a) => [a.id, a]))
  const riskPts = wins.map((w, k) => (w.risk == null ? null : `${(offset + k + 0.5) * bw},${ry(w.risk)}`)).filter(Boolean).join(' ')
  const hw = hover != null ? wins[hover] : null
  return (
    <div className="relative">
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto" role="img" aria-label="Log volume and errors per window as they arrive"
        onMouseLeave={() => setHover(null)}
        onMouseMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect()
          const k = Math.floor(((e.clientX - r.left) / r.width) * n) - offset
          setHover(k >= 0 && k < wins.length ? k : null)
        }}>
        <line x1={0} x2={W} y1={base} y2={base} stroke={INK.rule} />
        {wins.map((w, k) => {
          const x = (offset + k) * bw
          const fired = w.fired || []
          return (
            <g key={w.i}>
              <rect x={x + 0.5} y={y(w.n)} width={bw - 1} height={Math.max(0, base - y(w.n))} fill={fired.length ? 'rgb(176 32 78 / 0.25)' : 'rgb(26 28 30 / 0.16)'} />
              {w.err > 0 && <rect x={x + 0.5} y={y(w.err)} width={bw - 1} height={Math.max(0, base - y(w.err))} fill={INK.fault} opacity={0.75} />}
              {fired.map((id, j) => {
                const a = alertsById[id]
                return <circle key={id} cx={x + bw / 2} cy={top - 6 + j * 0} r={3.2} fill={a ? DET_COLOR[a.detector] : INK.fault} />
              })}
              {fired.length > 0 && <line x1={x + bw / 2} x2={x + bw / 2} y1={top - 2} y2={base} stroke={INK.fault} strokeWidth={0.6} strokeDasharray="2 2" />}
            </g>
          )
        })}
        {live.has_risk && (
          <g>
            <text x={2} y={ry(1) - 3} fontSize={9.5} fill={INK.truth}>Oracle risk</text>
            {live.threshold != null && (
              <>
                <line x1={0} x2={W} y1={ry(live.threshold)} y2={ry(live.threshold)} stroke={INK.truth} strokeDasharray="4 3" strokeWidth={0.8} opacity={0.7} />
                <text x={W - 2} y={ry(live.threshold) - 2} fontSize={9} textAnchor="end" fill={INK.truth}>alarm threshold</text>
              </>
            )}
            <polyline points={riskPts} fill="none" stroke={INK.truth} strokeWidth={1.6} />
          </g>
        )}
        {hover != null && <rect x={(offset + hover) * bw} y={0} width={bw} height={H - bottom} fill="rgb(14 116 105 / 0.12)" />}
        <text x={2} y={H - 8} fontSize={10} fill={INK.ink3}>{wins[0]?.w?.replace('T', ' ').slice(0, 16)}</text>
        <text x={W - 2} y={H - 8} fontSize={10} textAnchor="end" fill={INK.ink}>{wins.at(-1)?.w?.replace('T', ' ').slice(0, 16)} ← now</text>
      </svg>
      {hw && (
        <div className="card absolute top-0 left-2 px-2.5 py-2 text-[11.5px] leading-snug pointer-events-none" style={{ boxShadow: 'var(--shadow-raise)' }}>
          <p className="num font-medium">{stamp(hw.w)} → {stamp(hw.w_end).slice(11)}</p>
          <p>{fmtInt(hw.n)} lines · <span className="text-fault">{fmtInt(hw.err)} errors ({pct(hw.err_rate)})</span> · {fmtInt(hw.warn)} warnings · {hw.ntpl} message types{hw.new_tpl > 0 && <> · {hw.new_tpl} new</>}</p>
          <p className="text-ink-3">z: errors {hw.z.error_spike} · warnings {hw.z.warn_spike} · volume {hw.z.volume_spike}</p>
          {hw.risk != null && <p className="text-truth">Oracle risk {hw.risk.toFixed(2)}</p>}
          <p className="text-ink-3">processed in {hw.proc_ms} ms</p>
          {hw.fired.length > 0 && <p className="text-fault font-medium">Fired: {hw.fired.join(', ')}</p>}
        </div>
      )}
      <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-[11.5px] text-ink-3">
        <span className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 bg-ink/20" />log lines (log scale)</span>
        <span className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5" style={{ background: INK.fault }} />errors</span>
        <span className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full" style={{ background: INK.fault }} />a detector fired (colour = detector)</span>
        {live.has_risk && <span className="inline-flex items-center gap-1.5"><span className="w-4 h-[2px]" style={{ background: INK.truth }} />Oracle failure risk</span>}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- alerts

// memo: an alert re-renders only when it changes, not on every arriving window
const AlertCard = memo(function AlertCard({ a, ds, onOpen, selected }) {
  const lead = a.templates?.[0]
  return (
    <motion.li initial={{ opacity: 0, y: -8, backgroundColor: 'rgba(176,32,78,0.10)' }}
      animate={{ opacity: 1, y: 0, backgroundColor: 'rgba(0,0,0,0)' }} transition={{ duration: 0.6, ease: [0.16, 1, 0.3, 1] }}
      className={clsx('border-b border-rule last:border-0 px-4 py-3 cursor-pointer hover:bg-ink/[0.03]', selected && 'bg-signal-wash')}
      onClick={() => onOpen(a.id)}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="num text-[12px] font-semibold" style={{ color: DET_COLOR[a.detector] }}>{a.id}</span>
        <Tag tone={SEVERITY_TONE[a.severity]} className="h-[19px]">{a.severity}</Tag>
        <span className="text-[13px] font-medium">{a.title}</span>
        <span className="text-[11.5px] text-ink-3">· {pretty(a.detector)}</span>
        {a.status === 'resolved'
          ? <Tag tone="signal" className="h-[19px]">resolved · lasted {dur(a.duration_s)}</Tag>
          : <Tag tone="fault" className="h-[19px]">open{a.windows > 1 ? ` · ${a.windows} windows` : ''}</Tag>}
      </div>
      <div className="mt-1.5 grid gap-x-4 gap-y-1 text-[12px] sm:grid-cols-[auto_1fr]">
        <span className="text-ink-3 inline-flex items-center gap-1"><Clock size={12} />When</span>
        <span className="flex flex-col gap-0.5">
          <span>started <b className="num">{stamp(a.start)}</b> · peak <span className="num">{stamp(a.peak)}</span> · {a.status === 'resolved' ? <>resolved <span className="num">{stamp(a.resolved_at)}</span></> : <>last seen <span className="num">{stamp(a.end)}</span></>}</span>
          <span className="text-ink-2">first evidence line <span className="num">{stamp(a.first_line_ts, true)}</span> · detected at log time <span className="num">{stamp(a.detected_log_ts)}</span>{a.ttd_s != null && <> (<b className="num">{dur(a.ttd_s)}</b> after the first line)</>} · wall clock <span className="num">{new Date(a.detected_at * 1000).toLocaleTimeString('en-GB')}</span></span>
        </span>
        <span className="text-ink-3 inline-flex items-center gap-1"><Scale size={12} />How</span>
        <span><b className="num">{fmtNum(a.value)}</b>{a.baseline != null && <> vs usual <b className="num">{fmtNum(a.baseline)}</b></>}{a.ratio != null && <> ({a.ratio}×)</>} · z <b className="num">{a.z}</b>{a.corroborated_by.length > 0 && <> · also {a.corroborated_by.map(pretty).join(', ')}</>}</span>
        <span className="text-ink-3 inline-flex items-center gap-1"><MapPin size={12} />Where</span>
        <span className="flex flex-wrap items-center gap-1">{a.components.join(', ') || '—'}{lead && <Cite id={`T${lead.id}`} ds={ds} />}<span className="font-mono text-[11px] text-ink-2 truncate max-w-[42ch]">{lead?.template}</span></span>
        <span className="text-ink-3 inline-flex items-center gap-1"><GitBranch size={12} />Linked</span>
        <span className="flex flex-col gap-0.5">
          {a.links.length ? a.links.slice(0, 2).map((l) => (
            <span key={l.id}><b className="num">{l.id}</b> {l.title.toLowerCase()} · <span className="text-ink-2">{l.reason}</span></span>
          )) : <span className="text-ink-3">no earlier alert shares a component or message</span>}
          {a.seen_before?.count > 0 && <span className="text-ink-2">same signature fired {a.seen_before.count}× earlier in this replay (last {a.seen_before.last.id})</span>}
          {a.anomaly && (
            <span className="flex flex-wrap items-center gap-1 text-ink-2" onClick={(e) => e.stopPropagation()}>
              full analysis: <Cite id={a.anomaly} ds={ds} />{a.incident && <>in incident <Cite id={a.incident} ds={ds} /></>}
              {a.skeptic && <span className="text-ink-3">· Skeptic {a.skeptic}</span>}
              {a.history > 0 && <span className="text-ink-3">· seen {a.history}× before in the whole log</span>}
            </span>
          )}
        </span>
      </div>
    </motion.li>
  )
})

// ---------------------------------------------------------------- engine metrics

function Kpi({ label, value, sub, tone }) {
  return (
    <div className="px-4 py-3 border-r border-b border-rule min-w-0">
      <p className="text-[11px] text-ink-3 truncate">{label}</p>
      <p className={clsx('num text-[19px] font-semibold leading-tight mt-0.5 truncate', tone)}>{value}</p>
      {sub && <p className="num text-[11px] text-ink-3 truncate mt-0.5">{sub}</p>}
    </div>
  )
}

function OpsStrip({ live, ds }) {
  const o = live.ops, last = live.last
  if (!o || !last) return null
  const sev = o.by_severity || {}
  return (
    <Card>
      <CardHead fig={<Activity size={12} />} title="Detection engine"
        note="Measured on every window: how much was read, how fast, and what is open right now. Times are log time unless marked wall clock."
        right={
          <span className="flex gap-2">
            <a className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[6px] border border-rule-2 text-[12px] hover:bg-ink/[0.04]" href={`/api/datasets/${ds}/live/export?kind=windows`} download><Download size={13} /> Windows CSV</a>
            <a className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[6px] border border-rule-2 text-[12px] hover:bg-ink/[0.04]" href={`/api/datasets/${ds}/live/export?kind=alerts`} download><Download size={13} /> Alerts CSV</a>
          </span>
        } />
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 border-t border-rule [&>*:nth-child(6n)]:border-r-0">
        <Kpi label="Log clock (current window end)" value={stamp(last.w_end).slice(11)} sub={stamp(last.w_end).slice(0, 10)} />
        <Kpi label="Windows processed" value={fmtInt(o.windows)} sub={`of ${fmtInt(last.of - live.start)} · ${dur(o.log_span_s)} of log`} />
        <Kpi label="Lines processed" value={compact(o.lines)} sub={`${fmtInt(last.n)} in this window`} />
        <Kpi label="Engine throughput" value={o.throughput_lps == null ? '—' : `${compact(o.throughput_lps)}/s`} sub="lines per second of processing" />
        <Kpi label="Latency per window" value={o.proc_ms_avg == null ? '—' : `${o.proc_ms_avg} ms`} sub={`p95 ${o.proc_ms_p95} ms · max ${o.proc_ms_max} ms`} />
        <Kpi label="Wall clock running" value={dur(o.wall_s)} sub={`replay at ${live.speed ?? '—'} windows/s`} />
        <Kpi label="Alerts open" value={fmtInt(o.open)} tone={o.open ? 'text-fault' : undefined} sub={`${fmtInt(o.resolved)} resolved · ${fmtInt(o.alerts)} total`} />
        <Kpi label="By severity" value={<><span className="text-fault">{sev.high ?? 0}</span> · <span className="text-amber-ink">{sev.medium ?? 0}</span> · {sev.low ?? 0}</>} sub="high · medium · low" />
        <Kpi label="Alert rate" value={o.alerts_per_day == null ? '—' : `${o.alerts_per_day}/day`} sub="per day of log time" />
        <Kpi label="Mean time to detect" value={dur(o.mttd_s)} sub="first evidence line → alert" />
        <Kpi label="Error rate now" value={pct(last.err_rate)} tone={last.err_rate > 0.05 ? 'text-fault' : undefined} sub={`${fmtInt(last.err)} errors · ${fmtInt(last.warn)} warnings`} />
        <Kpi label="Message types now" value={fmtInt(last.ntpl)} sub={last.new_tpl ? `${last.new_tpl} never seen before` : 'none new'} />
      </div>
    </Card>
  )
}

const td = 'px-2 py-1 num text-right whitespace-nowrap'
const WindowRow = memo(function WindowRow({ w, nmet, hasRisk, threshold }) {
  return (
    <tr className={clsx('border-b border-rule/60', w.fired.length && 'bg-fault-wash')}>
      <td className="px-2 py-1 num whitespace-nowrap">{stamp(w.w)} → {stamp(w.w_end).slice(11)}</td>
      <td className={td}>{fmtInt(w.n)}</td>
      <td className={clsx(td, w.err && 'text-fault')}>{fmtInt(w.err)}</td>
      <td className={td}>{pct(w.err_rate)}</td>
      <td className={td}>{fmtInt(w.warn)}</td>
      <td className={td}>{w.ntpl}</td>
      <td className={clsx(td, w.new_tpl && 'text-fault font-semibold')}>{w.new_tpl}</td>
      {['error_spike', 'warn_spike', 'volume_spike'].map((k) => (
        <td key={k} className={clsx(td, w.z[k] >= 4 && 'text-fault font-semibold')}>{w.z[k]}</td>
      ))}
      {Array.from({ length: nmet }, (_, j) => <td key={j} className={td}>{w.metrics?.[j]?.p95 ?? '—'}</td>)}
      {hasRisk && <td className={clsx(td, threshold != null && w.risk >= threshold && 'text-truth font-semibold')}>{w.risk?.toFixed(2) ?? '—'}</td>}
      <td className={td}>{w.proc_ms}</td>
      <td className="px-2 py-1 num whitespace-nowrap text-fault">{w.fired.join(', ')}</td>
    </tr>
  )
})

function WindowTable({ live }) {
  const rows = live.windows.slice(-60).reverse()
  const mets = live.last?.metrics || []
  const th = 'px-2 py-1.5 font-medium text-ink-3 text-right whitespace-nowrap'
  return (
    <Card className="min-w-0">
      <CardHead fig={<Table2 size={12} />} title="Per-window metrics" note="Every window as it was scored, newest first (last 60 here; the CSV has the whole replay). z is the robust z-score against the trailing baseline." />
      <div className="max-h-[420px] overflow-auto">
        <table className="w-full text-[11.5px] border-collapse">
          <thead className="sticky top-0 bg-sheet z-10 border-b border-rule">
            <tr>
              <th className={clsx(th, 'text-left')}>Window (log time)</th>
              <th className={th}>Lines</th><th className={th}>Errors</th><th className={th}>Err %</th><th className={th}>Warn</th>
              <th className={th}>Types</th><th className={th}>New</th>
              <th className={th}>z err</th><th className={th}>z warn</th><th className={th}>z vol</th>
              {mets.map((m) => <th key={m.id} className={th} title={m.name}>{m.id} p95</th>)}
              {live.has_risk && <th className={th}>Risk</th>}
              <th className={th}>Proc ms</th><th className={clsx(th, 'text-left')}>Fired</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((w) => <WindowRow key={w.i} w={w} nmet={mets.length} hasRisk={live.has_risk} threshold={live.threshold} />)}
          </tbody>
        </table>
      </div>
    </Card>
  )
}

// ---------------------------------------------------------------- end-of-replay report

function ReplayReport({ ds, live }) {
  // fetched when the replay ends (or is stopped): every alert, not just the newest the dashboard keeps
  const { data: r } = useData(live.running ? null : `/datasets/${ds}/live/report?s=${live.session}`)
  if (live.running || !r) return null
  const o = r.ops, fa = r.full_analysis, sev = o.by_severity
  return (
    <Card>
      <CardHead fig={<ClipboardList size={12} />} title={`Replay report · ${live.reason === 'stopped' ? 'stopped by you' : 'reached the end of the log'}`}
        note={<>Log time <span className="num">{stamp(r.from)}</span> → <span className="num">{stamp(r.to)}</span> ({dur(o.log_span_s)} of log) replayed in {dur(o.wall_s)} of wall clock.</>}
        right={<a className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[6px] border border-rule-2 text-[12px] hover:bg-ink/[0.04]" href={`/api/datasets/${ds}/live/export?kind=alerts`} download><Download size={13} /> All alerts CSV</a>} />
      <div className="grid grid-cols-2 lg:grid-cols-5 border-t border-b border-rule">
        <Kpi label="Windows · lines" value={fmtInt(o.windows)} sub={`${compact(o.lines)} lines`} />
        <Kpi label="Alerts raised" value={fmtInt(o.alerts)} sub={<><span className="text-fault">{sev.high} high</span> · {sev.medium} medium · {sev.low} low</>} />
        <Kpi label="Resolved · still open" value={`${fmtInt(o.resolved)} · ${fmtInt(o.open)}`} sub={`${o.alerts_per_day ?? '—'} alerts per day of log`} />
        <Kpi label="Mean time to detect" value={dur(o.mttd_s)} sub="first evidence line → alert" />
        <Kpi label="Latency per window" value={`${o.proc_ms_avg ?? '—'} ms`} sub={`p95 ${o.proc_ms_p95} ms · ${compact(o.throughput_lps || 0)} lines/s`} />
      </div>
      {fa && (
        <div className="px-5 py-3 text-[12.5px] leading-relaxed border-b border-rule">
          Over this stretch of log the full analysis holds <b className="num">{fmtInt(fa.all_in_range)}</b> anomalies; <b className="num">{fmtInt(fa.anomalies_in_range)}</b> come
          from the 6 window detectors that run live, and the replay raised an alert on <b className="num">{fmtInt(fa.matched_by_live)}</b> of them.
          {fa.incidents.length > 0 && <> Its alerts belong to {fa.incidents.length} incident{fa.incidents.length > 1 ? 's' : ''}: {fa.incidents.slice(0, 8).map((id) => <Cite key={id} id={id} ds={ds} className="mr-1" />)}{fa.incidents.length > 8 ? '…' : ''}</>}
          <a className="ml-1 inline-flex items-center gap-1 text-signal" href={`#/${ds}/anomalies`}>See every anomaly in the whole log <ArrowRight size={13} /></a>
        </div>
      )}
      <div className="max-h-[420px] overflow-auto">
        <table className="w-full text-[12px] border-collapse">
          <thead className="sticky top-0 bg-sheet z-10 border-b border-rule">
            <tr className="text-left text-ink-3">
              {['Alert', 'Severity', 'What', 'Started', 'Detected (log time)', 'Resolved', 'Lasted', 'Measured', 'Full analysis'].map((h) => <th key={h} className="px-2 py-1.5 font-medium whitespace-nowrap">{h}</th>)}
            </tr>
          </thead>
          <tbody>
            {r.alerts.map((a) => (
              <tr key={a.id} className="border-b border-rule/60">
                <td className="px-2 py-1 num font-semibold" style={{ color: DET_COLOR[a.detector] }}>{a.id}</td>
                <td className="px-2 py-1"><Tag tone={SEVERITY_TONE[a.severity]} className="h-[19px]">{a.severity}</Tag></td>
                <td className="px-2 py-1 whitespace-nowrap">{a.title} <span className="text-ink-3">· {pretty(a.detector)}</span></td>
                <td className="px-2 py-1 num whitespace-nowrap">{stamp(a.start)}</td>
                <td className="px-2 py-1 num whitespace-nowrap">{stamp(a.detected_log_ts)}</td>
                <td className="px-2 py-1 num whitespace-nowrap">{a.status === 'resolved' ? stamp(a.resolved_at) : <span className="text-fault">open</span>}</td>
                <td className="px-2 py-1 num whitespace-nowrap">{dur(a.duration_s)}</td>
                <td className="px-2 py-1 num whitespace-nowrap">{fmtNum(a.value)}{a.baseline != null && <span className="text-ink-3"> vs {fmtNum(a.baseline)}</span>} · z {a.z}</td>
                <td className="px-2 py-1 whitespace-nowrap">{a.anomaly ? <><Cite id={a.anomaly} ds={ds} />{a.incident && <Cite id={a.incident} ds={ds} className="ml-1" />}</> : <span className="text-ink-3">—</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  )
}

// ---------------------------------------------------------------- page

export default function Detect({ ds }) {
  const live = useStore((s) => s.live[ds])
  const d = useStore((s) => s.datasets.find((x) => x.id === ds))
  const { data: info } = useData(`/datasets/${ds}/live`)
  const [start, setStart] = useState(0)
  const [speed, setSpeed] = useState(5)
  const [error, setError] = useState(null)
  const [open, setOpen] = useState(null)
  const running = live?.running
  useEffect(() => { if (info?.marks?.length > 1) setStart(info.marks[1].start) }, [info])
  const selected = useMemo(() => live?.alerts.find((a) => a.id === open) || live?.alerts[0], [live, open])

  const go = () => { setError(null); setOpen(null); liveStart(ds, start, speed).catch((e) => setError(e.message)) }
  const stop = () => liveStop(ds).catch((e) => setError(e.message))
  const changeSpeed = (v) => { setSpeed(v); if (running) liveSpeed(ds, v).catch(() => {}) }

  const last = live?.last
  const pct = last ? ((last.i + 1) / last.of) * 100 : 0
  const risk = last?.risk
  const riskLevel = risk == null ? null : live.threshold != null && risk >= live.threshold ? 'high' : live.threshold != null && risk >= live.threshold / 2 ? 'medium' : 'low'

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-[12px] font-medium text-ink-3">Live detection · {d?.title ?? ds}</p>
          <h1 className="mt-1 font-display text-[clamp(1.9rem,3vw,2.6rem)] leading-none font-semibold flex items-center gap-3">
            {running ? 'Watching the logs' : live ? (live.reason === 'stopped' ? 'Replay stopped' : 'Replay finished') : 'Anomaly detection, live'}
            {running && <span className="w-3 h-3 rounded-full bg-fault pulse-dot" />}
          </h1>
          <p className="mt-2 text-[13px] text-ink-2 max-w-[86ch]">
            The log is replayed window by window as if it were arriving now. Each detector judges a window the moment it arrives,
            using only the windows before it, exactly as it would in production. Click any alert to see how, where and why.
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1 text-[11.5px] text-ink-3">Start
            <select value={start} onChange={(e) => setStart(Number(e.target.value))} disabled={running}
              className="h-10 px-2 rounded-[6px] border border-rule-2 bg-sheet text-ink text-[13px] max-w-[300px]">
              {(info?.marks || [{ label: 'From the beginning', start: 0 }]).map((m) => <option key={m.label} value={m.start}>{m.label}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-[11.5px] text-ink-3">Speed (windows / s)
            <div className="flex h-10 rounded-[6px] border border-rule-2 p-0.5 bg-sheet">
              {SPEEDS.map((v) => (
                <button key={v} type="button" onClick={() => changeSpeed(v)}
                  className={clsx('px-2.5 rounded-[4px] text-[12.5px] num', speed === v ? 'bg-ink text-paper' : 'text-ink-2')}>{v === 60 ? 'Max' : v}</button>
              ))}
            </div>
          </label>
          {running ? (
            <Button variant="danger" onClick={stop} className="h-10"><CircleStop size={16} /> Stop</Button>
          ) : (
            <Button variant="ink" onClick={go} className="h-10" disabled={!d?.analyzed}><Play size={15} /> Start live detection</Button>
          )}
        </div>
      </div>
      {error && <Card className="px-5 py-3 border-fault/40 bg-fault-wash text-[13px] text-fault">{error}</Card>}

      {!live ? (
        <Card><Empty title="Press Start live detection">
          Pick where to start (just before a known incident is a good demo) and a speed. Alerts appear the moment a detector fires.
        </Empty></Card>
      ) : (
        <>
          <ReplayReport ds={ds} live={live} />
          <OpsStrip live={live} ds={ds} />
          <Card>
            <CardHead fig={<Radar size={12} className={running ? 'text-fault pulse-dot' : ''} />} title="The log as it arrives"
              note={`Each bar is one ${windowLabel(live.window)} window. ${live.batch_only?.length ? `${live.batch_only.map(pretty).join(' and ')} compare whole sessions, so they run in the full analysis only.` : ''}`}
              right={<span className="num text-[12px] text-ink-2">{last ? `${fmtInt(last.i + 1)} / ${fmtInt(last.of)} windows` : 'warming up…'}</span>} />
            <div className="px-5 pt-3 pb-4">
              <div className="h-1.5 rounded-full bg-ink/10 overflow-hidden mb-3"><div className="h-full bg-signal transition-[width] duration-300" style={{ width: `${pct}%` }} /></div>
              <StreamChart live={live} />
              <div className="mt-3 flex flex-wrap gap-2">
                {live.detectors.map((k) => {
                  const fired = last?.fired?.some((id) => live.alerts.find((a) => a.id === id)?.detector === k)
                  return (
                    <span key={k} className={clsx('inline-flex items-center gap-2 h-8 px-3 rounded-[6px] border text-[12px] transition-colors',
                      fired ? 'border-fault bg-fault-wash' : 'border-rule-2 bg-paper')}>
                      <span className={clsx('w-2 h-2 rounded-full', fired && 'pulse-dot')} style={{ background: DET_COLOR[k] }} />
                      {pretty(k)} <span className="num font-semibold">{live.counts?.[k] ?? 0}</span>
                    </span>
                  )
                })}
                {live.batch_only?.map((k) => (
                  <span key={k} className="inline-flex items-center gap-2 h-8 px-3 rounded-[6px] border border-dashed border-rule-2 text-[12px] text-ink-3">{pretty(k)} · full analysis only</span>
                ))}
              </div>
            </div>
          </Card>

          <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_400px]">
            <Card className="min-w-0">
              <CardHead title={`Alerts (${fmtInt(live.alerts.length)})`} note="Newest first. When, how, where, and what it correlates with. Click one for the full evidence." />
              {!live.alerts.length ? <Empty title="No alerts yet">Nothing unusual so far. Detectors are judging every window.</Empty> : (
                <ol className="max-h-[640px] overflow-y-auto">
                  <AnimatePresence initial={false}>
                    {live.alerts.slice(0, 80).map((a) => <AlertCard key={a.id} a={a} ds={ds} onOpen={setOpen} selected={selected?.id === a.id} />)}
                  </AnimatePresence>
                </ol>
              )}
            </Card>
            <div className="flex flex-col gap-6 min-w-0">
              {live.has_risk && (
                <Card>
                  <CardHead fig={<Gauge size={12} />} title="Oracle: failure risk now" note="From the same past-only signals, for the next few windows." />
                  <div className="px-5 py-4 flex items-baseline gap-3">
                    <span className="num text-[38px] font-semibold leading-none" style={{ color: riskLevel ? SEV_COLOR[riskLevel] : undefined }}>{risk == null ? '—' : risk.toFixed(2)}</span>
                    {riskLevel && <Tag tone={SEVERITY_TONE[riskLevel]}>{riskLevel}</Tag>}
                    <span className="text-[12px] text-ink-3">alarm at {live.threshold?.toFixed(2)}</span>
                  </div>
                </Card>
              )}
              <Card>
                <CardHead fig={<ScrollText size={12} />} title="Log tail" note="Real lines from the windows as they arrive (errors first)."
                  right={last && <a className="text-[12px] text-signal" href={`#/${ds}/logs?at=${encodeURIComponent(stamp(last.w))}`}>Full log →</a>} />
                <div className="px-3 py-2 max-h-[300px] overflow-y-auto bg-ink rounded-b-[inherit]">
                  {live.lines.map((l, i) => (
                    <div key={`${l.line_id}-${i}`} className="font-mono text-[10.5px] leading-[1.55] text-[#d9f2ee] whitespace-nowrap overflow-hidden text-ellipsis">
                      <span className="text-[#8fb3ad]">{stamp(l.ts, true)}</span>{' '}
                      <span className={/ERR|FATAL|SEVERE|FAIL/i.test(l.level || '') ? 'text-[#ff8fae]' : /WARN/i.test(l.level || '') ? 'text-[#ffc46b]' : 'text-[#9ad7cf]'}>{l.level}</span>{' '}
                      <span className="text-[#c7c2ff]">{l.component}</span> {l.content}
                    </div>
                  ))}
                </div>
              </Card>
            </div>
          </div>

          <WindowTable live={live} />

          {selected && (
            <Card className="px-5 py-4">
              <p className="text-[11.5px] text-ink-3 mb-2">Selected alert: the full evidence</p>
              <LiveAlertBody a={selected} ds={ds} />
            </Card>
          )}
        </>
      )}
    </div>
  )
}
