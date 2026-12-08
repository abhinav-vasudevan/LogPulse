import { useEffect, useMemo, useState } from 'react'
import clsx from 'clsx'
import { AnimatePresence, motion } from 'framer-motion'
import { CircleStop, Clock, GitBranch, Gauge, MapPin, Play, Radar, Scale, ScrollText } from 'lucide-react'
import { Button, Card, CardHead, Cite, Empty, Tag, SEVERITY_TONE } from '../components/ui'
import { INK, SEV_COLOR, compact } from '../components/charts'
import { fmtInt, fmtNum, fmtTime, useData } from '../lib/hooks'
import { liveSpeed, liveStart, liveStop } from '../lib/api'
import { useStore } from '../store/useStore'
import { LiveAlertBody } from './Evidence'

const pretty = (s) => (s || '').replace(/_/g, ' ')
const SPEEDS = [1, 2, 5, 10, 25]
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
          <p className="num font-medium">{hw.w.replace('T', ' ').slice(0, 16)}</p>
          <p>{fmtInt(hw.n)} lines · <span className="text-fault">{fmtInt(hw.err)} errors</span> · {fmtInt(hw.warn)} warnings</p>
          <p className="text-ink-3">z: errors {hw.z.error_spike} · warnings {hw.z.warn_spike} · volume {hw.z.volume_spike}</p>
          {hw.risk != null && <p className="text-truth">Oracle risk {hw.risk.toFixed(2)}</p>}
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

function AlertCard({ a, ds, onOpen, selected }) {
  const lead = a.templates?.[0]
  return (
    <motion.li layout="position" initial={{ opacity: 0, y: -8, backgroundColor: 'rgba(176,32,78,0.10)' }}
      animate={{ opacity: 1, y: 0, backgroundColor: 'rgba(0,0,0,0)' }} transition={{ duration: 0.6, ease: [0.16, 1, 0.3, 1] }}
      className={clsx('border-b border-rule last:border-0 px-4 py-3 cursor-pointer hover:bg-ink/[0.03]', selected && 'bg-signal-wash')}
      onClick={() => onOpen(a.id)}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="num text-[12px] font-semibold" style={{ color: DET_COLOR[a.detector] }}>{a.id}</span>
        <Tag tone={SEVERITY_TONE[a.severity]} className="h-[19px]">{a.severity}</Tag>
        <span className="text-[13px] font-medium">{a.title}</span>
        <span className="text-[11.5px] text-ink-3">· {pretty(a.detector)}</span>
        {a.windows > 1 && <Tag className="h-[19px]">ongoing · {a.windows} windows</Tag>}
      </div>
      <div className="mt-1.5 grid gap-x-4 gap-y-1 text-[12px] sm:grid-cols-[auto_1fr]">
        <span className="text-ink-3 inline-flex items-center gap-1"><Clock size={12} />When</span>
        <span>log window <b className="num">{fmtTime(a.start)}</b> · caught at <span className="num">{new Date(a.detected_at * 1000).toLocaleTimeString('en-GB')}</span>, the moment that window arrived</span>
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
                  className={clsx('px-2.5 rounded-[4px] text-[12.5px] num', speed === v ? 'bg-ink text-paper' : 'text-ink-2')}>{v}</button>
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
          <Card>
            <CardHead fig={<Radar size={12} className={running ? 'text-fault pulse-dot' : ''} />} title="The log as it arrives"
              note={`Each bar is one ${live.window} window. ${live.batch_only?.length ? `${live.batch_only.map(pretty).join(' and ')} compare whole sessions, so they run in the full analysis only.` : ''}`}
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
                <CardHead fig={<ScrollText size={12} />} title="Log tail" note="Real lines from the windows as they arrive (errors first)." />
                <div className="px-3 py-2 max-h-[300px] overflow-y-auto bg-ink rounded-b-[inherit]">
                  {live.lines.map((l, i) => (
                    <div key={`${l.line_id}-${i}`} className="font-mono text-[10.5px] leading-[1.55] text-[#d9f2ee] whitespace-nowrap overflow-hidden text-ellipsis">
                      <span className="text-[#8fb3ad]">{l.ts.slice(5, 19).replace('T', ' ')}</span>{' '}
                      <span className={/ERR|FATAL|SEVERE|FAIL/i.test(l.level || '') ? 'text-[#ff8fae]' : /WARN/i.test(l.level || '') ? 'text-[#ffc46b]' : 'text-[#9ad7cf]'}>{l.level}</span>{' '}
                      <span className="text-[#c7c2ff]">{l.component}</span> {l.content}
                    </div>
                  ))}
                </div>
              </Card>
            </div>
          </div>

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
