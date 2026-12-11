import { useEffect, useMemo, useState } from 'react'
import clsx from 'clsx'
import { ArrowLeft, ArrowRight, Crosshair, GitBranch, History, Lightbulb, MapPin, Microscope, Scale, Search, TriangleAlert } from 'lucide-react'
import { Card, CardHead, Cite, Empty, Linked, Reading, SEVERITY_TONE, Tag } from '../components/ui'
import { SEV_COLOR, INK, compact } from '../components/charts'
import { fmtInt, fmtNum, go, stamp, useData, useRoute } from '../lib/hooks'

const pretty = (s) => (s || '').replace(/_/g, ' ')
const human = (s) => {
  if (s == null) return '—'
  if (s <= 0) return '0 min'
  if (s < 3600) return `${Math.round(s / 60)} min`
  if (s < 86400) return `${(s / 3600).toFixed(s < 36000 ? 1 : 0).replace(/\.0$/, '')} h`
  return `${(s / 86400).toFixed(1)} days`
}
const KIND = { early_signal: 'early signal', component: 'same component', template: 'same message', time: 'same time' }
const KIND_COLOR = { early_signal: INK.amber, component: INK.signal, template: INK.truth, time: INK.ink3 }

function Loading({ id }) {
  return <div className="h-80 flex items-center justify-center text-[13px] text-ink-3">Loading the evidence for <span className="num ml-1">{id}</span>…</div>
}

function Section({ icon: Icon, title, children, note }) {
  return (
    <div className="py-4 border-b border-rule last:border-0">
      <h3 className="flex items-center gap-2 text-[13px] font-semibold"><Icon size={14} className="text-signal" />{title}</h3>
      {note && <p className="mt-0.5 text-[12px] text-ink-3">{note}</p>}
      <div className="mt-2.5">{children}</div>
    </div>
  )
}

export function LogLines({ lines, highlight }) {
  if (!lines?.length) return <p className="text-[12px] text-ink-3">No lines.</p>
  return (
    <div className="rounded-[6px] bg-ink text-[#d9f2ee] px-3 py-2 overflow-x-auto max-h-[320px] overflow-y-auto">
      {lines.map((l, i) => (
        <div key={`${l.line_id}-${i}`} className="font-mono text-[11px] leading-[1.6] whitespace-pre">
          <span className="text-[#8fb3ad]">#{l.line_id} {l.ts?.replace('T', ' ').slice(0, 19)}</span>{' '}
          <span className={clsx(/ERR|FATAL|SEVERE|FAIL|CRIT/i.test(l.level || '') ? 'text-[#ff8fae]' : /WARN/i.test(l.level || '') ? 'text-[#ffc46b]' : 'text-[#9ad7cf]')}>{l.level || '-'}</span>{' '}
          <span className="text-[#c7c2ff]">{l.component}</span>{' '}
          {l.template_id != null && <span className={clsx(highlight === l.template_id ? 'text-[#3fd0bf]' : 'text-[#8fb3ad]')}>[T{l.template_id}]</span>}{' '}
          {l.content}
        </div>
      ))}
    </div>
  )
}

// ---------------------------------------------------------------- context chart: the value, its baseline, the flagged windows

function ContextChart({ ctx, baseline, label }) {
  const rows = ctx.rows
  const key = ctx.series
  const vals = rows.map((r) => r[key] ?? 0)
  const max = Math.max(1, ...vals, baseline || 0) * 1.08
  const W = 640, H = 150, P = 26
  const bw = (W - P) / Math.max(1, rows.length)
  const y = (v) => H - 18 - (Math.log1p(Math.max(0, v)) / Math.log1p(max)) * (H - 30)  // log scale: spikes and quiet windows both visible
  const s0 = ctx.i_start - ctx.from, s1 = ctx.i_end - ctx.from
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto" role="img" aria-label={`${label} per window around the anomaly`}>
        <rect x={P + s0 * bw} y={4} width={(s1 - s0 + 1) * bw} height={H - 22} fill="rgb(176 32 78 / 0.08)" stroke="rgb(176 32 78 / 0.4)" strokeDasharray="3 3" />
        <text x={P + s0 * bw + 3} y={14} fontSize={9.5} fill={INK.fault}>flagged</text>
        {vals.map((v, i) => (
          <rect key={i} x={P + i * bw + 1} y={y(v)} width={Math.max(1, bw - 2)} height={Math.max(0, H - 18 - y(v))} rx={1}
            fill={i >= s0 && i <= s1 ? INK.fault : 'rgb(26 28 30 / 0.28)'}>
            <title>{`${rows[i].w?.replace('T', ' ').slice(0, 16)}: ${fmtNum(v)}`}</title>
          </rect>
        ))}
        {baseline != null && (
          <g>
            <line x1={P} x2={W} y1={y(baseline)} y2={y(baseline)} stroke={INK.signal} strokeWidth={1.4} strokeDasharray="5 4" />
            <text x={W - 4} y={y(baseline) - 4} fontSize={9.5} textAnchor="end" fill={INK.signal}>baseline {fmtNum(baseline)}</text>
          </g>
        )}
        <text x={2} y={12} fontSize={9.5} fill={INK.ink3}>{compact(max / 1.08)}</text>
        <text x={P} y={H - 4} fontSize={9.5} fill={INK.ink3}>{rows[0]?.w?.replace('T', ' ').slice(0, 16)}</text>
        <text x={W} y={H - 4} fontSize={9.5} textAnchor="end" fill={INK.ink3}>{rows.at(-1)?.w?.replace('T', ' ').slice(0, 16)}</text>
      </svg>
      <p className="text-[11.5px] text-ink-3">{label} per window (log scale). Red = the windows the detector flagged; dashed = what was normal before them.</p>
    </div>
  )
}

// ---------------------------------------------------------------- correlation path (incident chain)

export function CorrelationPath({ inc, ds, focus }) {
  const members = inc.chain
  const span = Math.max(1, ...members.map((m) => m.offset_s))
  const W = 760, top = 46, rowH = 0
  const x = (s) => 50 + (s / span) * (W - 100)
  // lane per member so overlapping offsets do not collide
  const lanes = {}
  const used = []
  members.forEach((m) => {
    let lane = 0
    while (used.some((u) => u.lane === lane && Math.abs(u.x - x(m.offset_s)) < 92)) lane++
    used.push({ lane, x: x(m.offset_s) })
    lanes[m.id] = lane
  })
  const nLanes = Math.max(1, ...Object.values(lanes).map((l) => l + 1))
  const H = top + nLanes * 54 + 30 + rowH
  const pos = Object.fromEntries(members.map((m) => [m.id, { x: x(m.offset_s), y: top + lanes[m.id] * 54 }]))
  const edges = (inc.edges || []).filter((e) => pos[e.from] && pos[e.to])
  return (
    <div>
      <div className="overflow-x-auto">
        <svg viewBox={`0 0 ${W} ${H}`} className="w-full min-w-[620px] h-auto" role="img" aria-label="Correlation path of the incident">
          <defs>
            {Object.entries(KIND_COLOR).map(([k, c]) => (
              <marker key={k} id={`ce-${k}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M0 0L10 5L0 10z" fill={c} />
              </marker>
            ))}
          </defs>
          <line x1={30} x2={W - 30} y1={22} y2={22} stroke={INK.rule} />
          {[0, 0.25, 0.5, 0.75, 1].map((f) => (
            <g key={f}>
              <line x1={x(f * span)} x2={x(f * span)} y1={18} y2={26} stroke={INK.ink3} />
              <text x={x(f * span)} y={13} fontSize={9.5} textAnchor="middle" fill={INK.ink3}>{f === 0 ? 'root' : `+${human(f * span)}`}</text>
            </g>
          ))}
          {edges.map((e, k) => {
            const a = pos[e.from], b = pos[e.to]
            const x1 = a.x + 42, y1 = a.y + 18, x2 = b.x - 42, y2 = b.y + 18
            const mid = (x1 + x2) / 2
            const d = x2 > x1 + 10
              ? `M${x1} ${y1}C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}`
              : `M${a.x} ${a.y + 36}C${a.x} ${a.y + 60} ${b.x} ${b.y + 60} ${b.x} ${b.y + 38}`
            return (
              <path key={k} d={d} fill="none" stroke={KIND_COLOR[e.kind]} strokeWidth={e.used ? 1.8 : 1}
                strokeDasharray={e.kind === 'early_signal' ? '5 4' : undefined} markerEnd={`url(#ce-${e.kind})`} opacity={0.9}>
                <title>{`${e.from} → ${e.to}: ${e.reason}`}</title>
              </path>
            )
          })}
          {members.map((m, i) => {
            const p = pos[m.id]
            const on = m.id === focus
            return (
              <a key={m.id} href={`#/${ds}/evidence?focus=${m.id}`}>
                <rect x={p.x - 42} y={p.y} width={84} height={36} rx={7} fill={on ? 'rgb(14 116 105 / 0.12)' : '#fcfaf5'}
                  stroke={i === 0 ? INK.fault : SEV_COLOR[m.severity]} strokeWidth={i === 0 || on ? 2.2 : 1.2} />
                <text x={p.x} y={p.y + 15} fontSize={10.5} fontWeight={600} textAnchor="middle" fill={INK.ink} className="num">{m.id}</text>
                <text x={p.x} y={p.y + 28} fontSize={9} textAnchor="middle" fill={INK.ink2}>{m.title.length > 17 ? m.title.slice(0, 16) + '…' : m.title}</text>
                {i === 0 && <text x={p.x} y={p.y - 5} fontSize={9.5} fontWeight={600} textAnchor="middle" fill={INK.fault}>first domino</text>}
              </a>
            )
          })}
        </svg>
      </div>
      <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-[11.5px] text-ink-3">
        {Object.entries(KIND).map(([k, l]) => (
          <span key={k} className="inline-flex items-center gap-1.5">
            <span className="w-4 h-[2px]" style={{ background: KIND_COLOR[k] }} />{l}
          </span>
        ))}
        <span>· click any box to see how it was detected</span>
      </div>
      {edges.length > 0 && (
        <ol className="mt-3 flex flex-col gap-1.5">
          {edges.map((e, k) => (
            <li key={k} className="flex flex-wrap items-center gap-1.5 text-[12.5px]">
              <Cite id={e.from} ds={ds} /><ArrowRight size={12} style={{ color: KIND_COLOR[e.kind] }} /><Cite id={e.to} ds={ds} />
              <Tag className="h-[19px]" style={{ color: KIND_COLOR[e.kind] }}>{KIND[e.kind]}</Tag>
              <span className="text-ink-2">{e.reason}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

// ---------------------------------------------------------------- incident

function Incident({ ds, id }) {
  const { data: inc, error } = useData(`/datasets/${ds}/incidents/${id}`)
  if (error) return <Empty title={`No incident ${id}`}>{error.message}</Empty>
  if (!inc) return <Loading id={id} />
  return (
    <div>
      <Head id={inc.id} title={inc.title} severity={inc.severity}
        sub={<>{stamp(inc.start)} to {stamp(inc.end)} · {inc.anomalies.length} anomal{inc.anomalies.length === 1 ? 'y' : 'ies'} · {inc.components.join(', ') || 'no component'}</>} />
      <Section icon={Crosshair} title="Root cause: the first domino"
        note="The earliest anomaly in the incident; everything after it is linked to it in time and by something concrete.">
        <div className="flex flex-wrap items-center gap-2 text-[13px]">
          <Cite id={inc.root.anomaly} ds={ds} />
          <span className="font-medium">{inc.root.title}</span>
          <span className="text-ink-3">· {pretty(inc.root.detector)}{inc.root.component && <> on <b className="text-ink">{inc.root.component}</b></>}</span>
          {inc.root.template != null && <Cite id={`T${inc.root.template}`} ds={ds} />}
        </div>
        {inc.root.template_text && <p className="mt-1.5 font-mono text-[11.5px] text-ink-2 break-words">{inc.root.template_text}</p>}
        {inc.lead_s != null && (
          <p className="mt-2 flex items-center gap-1.5 text-[12.5px] text-amber-ink"><TriangleAlert size={13} />
            The root came {human(inc.lead_s)} before the first high-severity anomaly: that is the warning time.</p>
        )}
      </Section>
      <Section icon={GitBranch} title="Correlation path" note="Why each anomaly belongs to this incident. Arrows point from the earlier anomaly to the later one.">
        <CorrelationPath inc={inc} ds={ds} />
      </Section>
      {inc.advice && (
        <Section icon={Lightbulb} title="Recommended action (Advisor)">
          <Recommendation r={inc.advice} ds={ds} />
        </Section>
      )}
      <Section icon={Microscope} title="Members" note="Each anomaly, how it was detected, and whether the Skeptic upheld it.">
        <div className="overflow-x-auto">
          <table className="w-full text-[12.5px]">
            <thead><tr className="text-left text-ink-3 text-[11.5px]">
              <th className="py-1.5 pr-3 font-medium">Id</th><th className="pr-3 font-medium">What</th><th className="pr-3 font-medium">When</th>
              <th className="pr-3 font-medium">Value vs baseline</th><th className="pr-3 font-medium">z</th><th className="font-medium">Seen before</th></tr></thead>
            <tbody>
              {inc.members.map((m) => (
                <tr key={m.id} className="border-t border-rule cursor-pointer hover:bg-ink/[0.03]" onClick={() => go(ds, 'evidence', { focus: m.id })}>
                  <td className="py-2 pr-3"><Cite id={m.id} ds={ds} /></td>
                  <td className="pr-3"><Tag tone={SEVERITY_TONE[m.severity]} className="h-[19px] mr-1.5">{m.severity}</Tag>{m.title}</td>
                  <td className="pr-3 num text-ink-2">{stamp(m.start)}</td>
                  <td className="pr-3 num">{fmtNum(m.value)} <span className="text-ink-3">vs {fmtNum(m.baseline)}</span></td>
                  <td className="pr-3 num">{m.z}</td>
                  <td className="num text-ink-2">{m.history?.count ?? 0}×</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>
    </div>
  )
}

export function Recommendation({ r, ds }) {
  const tone = { now: 'fault', today: 'amber', watch: 'ink' }[r.urgency] || 'ink'
  return (
    <div className="flex gap-3">
      <Tag tone={tone} className="h-[20px] flex-none mt-0.5">{r.urgency}</Tag>
      <div className="min-w-0">
        <p className="text-[13.5px] font-medium leading-snug"><Linked text={r.action} ds={ds} /></p>
        <p className="mt-0.5 text-[12.5px] text-ink-2 leading-snug"><Linked text={r.why} ds={ds} /></p>
        <div className="mt-1.5 flex flex-wrap items-center gap-1">
          {r.cites.map((c) => <Cite key={c} id={c} ds={ds} />)}
          <span className="ml-1 text-[11px] text-ink-3">{r.source === 'model' ? 'written by the local model, evidence checked' : 'playbook rule'}</span>
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- anomaly: where and how it was detected

function Head({ id, title, severity, sub, extra }) {
  return (
    <div className="pb-4 border-b border-rule">
      <div className="flex flex-wrap items-center gap-2">
        <span className="num text-[13px] font-semibold text-signal">{id}</span>
        {severity && <Tag tone={SEVERITY_TONE[severity]}>{severity}</Tag>}
        {extra}
      </div>
      <h2 className="mt-1.5 font-display text-[clamp(1.35rem,2vw,1.75rem)] font-semibold leading-tight">{title}</h2>
      {sub && <p className="mt-1 text-[12.5px] text-ink-2">{sub}</p>}
    </div>
  )
}

function Anomaly({ ds, id }) {
  const { data: a, error } = useData(`/datasets/${ds}/anomalies/${id}`)
  if (error) return <Empty title={`No anomaly ${id}`}>{error.message}</Empty>
  if (!a) return <Loading id={id} />
  const sk = a.skeptic
  const lead = a.templates?.[0]
  const comps = [...new Set((a.templates || []).flatMap((t) => t.components || []))].slice(0, 4)
  const metricLabel = a.context.metric ? (a.metric_name || a.context.metric) : { err: 'Errors', warn: 'Warnings', n: 'Log lines' }[a.context.series] || a.context.series
  return (
    <div>
      <Head id={a.id} title={a.title} severity={a.severity}
        extra={<>{a.incident && <span className="text-[12px] text-ink-3">part of <Cite id={a.incident} ds={ds} /></span>}
          {sk && <Tag tone={sk.verdict === 'upheld' ? 'signal' : 'ink'}>Skeptic: {sk.verdict}</Tag>}</>}
        sub={<>Detected by <b>{pretty(a.detector)}</b> · score {a.score} (70% strength + 30% agreement)</>} />

      <Section icon={MapPin} title="Where and when">
        <div className="grid sm:grid-cols-2 gap-x-8 gap-y-1.5">
          <Reading label="Log time (window start)" value={stamp(a.start)} />
          <Reading label="Window end" value={stamp(a.end)} />
          <Reading label="Peak window" value={stamp(a.peak)} />
          <Reading label="Window size" value={a.how.window} />
          <Reading label="Windows flagged" value={a.i_end - a.i_start + 1} />
          <Reading label="Component" value={comps.join(', ') || '—'} />
          {a.session_count > 0 && <Reading label="Sessions flagged" value={fmtInt(a.session_count)} />}
        </div>
        <a className="mt-2 inline-flex items-center gap-1 text-[12.5px] text-signal" href={`#/${ds}/logs?at=${encodeURIComponent(stamp(a.start))}${['error_spike', 'warn_spike'].includes(a.detector) ? '&level=problems' : ''}`}>
          Open the full log at {stamp(a.start)} <ArrowRight size={13} />
        </a>
        {a.sessions?.length > 0 && (
          <p className="mt-2 text-[12px] text-ink-2">Flagged sessions: <span className="num">{a.sessions.slice(0, 5).join(', ')}</span>{a.sessions.length > 5 ? ' …' : ''}</p>
        )}
      </Section>

      <Section icon={Scale} title="How it was detected" note={a.how.summary}>
        <div className="rounded-[6px] border border-rule bg-paper px-3 py-2.5 text-[12.5px] leading-relaxed">
          <p><span className="text-ink-3">Rule:</span> {a.how.rule}.</p>
          <p className="mt-1">
            <span className="text-ink-3">Measured:</span> <b className="num">{fmtNum(a.value)}</b>
            {a.baseline != null && <> vs a baseline of <b className="num">{fmtNum(a.baseline)}</b></>}
            {a.ratio != null && <> (<b className="num">{a.ratio}×</b>)</>}
            {' '}· robust z = <b className="num">{a.z}</b>
            {a.detector.endsWith('spike') || a.detector === 'metric_shift' ? <> (threshold 4)</> : null}
          </p>
          <p className="mt-1 text-ink-3">The baseline is computed only from the {a.how.baseline_windows} windows before; no labels and no future data are used.</p>
        </div>
        {a.context?.rows?.length > 0 && <div className="mt-3"><ContextChart ctx={a.context} baseline={a.baseline} label={metricLabel} /></div>}
      </Section>

      <Section icon={Search} title="What the logs said" note="The messages that rose most in the flagged windows, and real lines from them.">
        <ul className="flex flex-col gap-2 mb-3">
          {(a.templates || []).map((t) => (
            <li key={t.id} className="text-[12.5px]">
              <div className="flex flex-wrap items-center gap-1.5">
                <Cite id={`T${t.id}`} ds={ds} />
                {t.n != null && <span className="num text-ink-2">{fmtInt(t.n)} lines (usually {fmtNum(t.baseline_per_window)} per window)</span>}
                {t.source_of_metric && <Tag className="h-[19px]">source of the metric</Tag>}
              </div>
              <p className="font-mono text-[11.5px] text-ink-2 break-words mt-0.5">{t.template}</p>
              {t.annotation?.meaning && <p className="text-[12px] text-ink-3">Meaning: {t.annotation.meaning}{t.annotation.failure_signal && t.annotation.failure_signal !== 'none' ? ` (failure signal: ${t.annotation.failure_signal})` : ''}</p>}
            </li>
          ))}
        </ul>
        <LogLines lines={a.lines} highlight={lead?.id} />
      </Section>

      {sk && (
        <Section icon={Scale} title="The Skeptic's argument">
          <p className="text-[12.5px]"><Tag tone={sk.verdict === 'upheld' ? 'signal' : 'ink'} className="h-[19px] mr-1.5">{sk.verdict}</Tag>{sk.case}</p>
        </Section>
      )}

      <Section icon={GitBranch} title="Correlated with"
        note={a.incident ? 'How this anomaly links to others in its incident, with the reason for each link.' : 'Not part of a multi-anomaly incident.'}>
        {a.corroborated?.length > 0 && (
          <div className="mb-2 flex flex-wrap items-center gap-1.5 text-[12.5px]">
            <span className="text-ink-3">Other detectors fired at the same time:</span>
            {a.corroborated.map((c) => <span key={c.id} className="inline-flex items-center gap-1"><Cite id={c.id} ds={ds} /><span className="text-ink-2">{pretty(c.detector)}</span></span>)}
          </div>
        )}
        {a.related_detail?.length ? (
          <ul className="flex flex-col gap-1.5">
            {a.related_detail.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-1.5 text-[12.5px]">
                {r.later ? <><span className="text-ink-3 w-12">led to</span><Cite id={r.id} ds={ds} /></> : <><span className="text-ink-3 w-12">after</span><Cite id={r.id} ds={ds} /></>}
                <span className="font-medium">{r.title}</span>
                <span className="num text-ink-3">{stamp(r.start)}</span>
                <Tag className="h-[19px]" style={{ color: KIND_COLOR[r.kind] }}>{KIND[r.kind]}</Tag>
                <span className="text-ink-2">{r.reason}</span>
              </li>
            ))}
          </ul>
        ) : <p className="text-[12.5px] text-ink-3">No direct links found.</p>}
        {a.incident_detail && a.incident_detail.chain.length > 1 && (
          <div className="mt-4"><CorrelationPath inc={a.incident_detail} ds={ds} focus={a.id} /></div>
        )}
      </Section>

      <Section icon={History} title="Has this happened before?" note="Earlier anomalies with the same signature: same detector on the same metric, or the same lead message.">
        {a.history?.count ? (
          <>
            <p className="text-[12.5px] mb-2">Seen <b className="num">{a.history.count}</b> time{a.history.count === 1 ? '' : 's'} before.</p>
            <ul className="flex flex-col gap-1.5">
              {a.history.recent.map((h) => (
                <li key={h.id} className="flex flex-wrap items-center gap-1.5 text-[12.5px]">
                  <Cite id={h.id} ds={ds} /><span className="font-medium">{h.title}</span>
                  <span className="num text-ink-3">{stamp(h.start)} · {h.ago} earlier</span>
                  <span className="text-ink-2">· {h.reason}</span>
                  {h.incident && <>in <Cite id={h.incident} ds={ds} /></>}
                </li>
              ))}
            </ul>
          </>
        ) : <p className="text-[12.5px] text-ink-3">First time this signature appears in the log.</p>}
      </Section>

      {a.precedes_detail?.length > 0 && (
        <Section icon={TriangleAlert} title="Early signal for" note="High-severity anomalies that started soon after this one ended.">
          <ul className="flex flex-col gap-1.5">
            {a.precedes_detail.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center gap-1.5 text-[12.5px]">
                <Cite id={p.id} ds={ds} /><span className="font-medium">{p.title}</span><span className="text-amber-ink">{p.lead} later</span>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </div>
  )
}

// ---------------------------------------------------------------- template / metric

function Spark({ values, marks = [] }) {
  const W = 640, H = 90
  const max = Math.max(1, ...values)
  const pts = values.map((v, i) => `${(i / Math.max(1, values.length - 1)) * W},${H - 6 - (v / max) * (H - 14)}`).join(' ')
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto">
      {marks.map((m, k) => <line key={k} x1={(m / Math.max(1, values.length - 1)) * W} x2={(m / Math.max(1, values.length - 1)) * W} y1={0} y2={H} stroke="rgb(176 32 78 / 0.35)" />)}
      <polyline points={pts} fill="none" stroke={INK.signal} strokeWidth={1.4} />
    </svg>
  )
}

function Template({ ds, id }) {
  const tid = id.slice(1)
  const { data: t, error } = useData(`/datasets/${ds}/templates/${tid}`)
  if (error) return <Empty title={`No template ${id}`}>{error.message}</Empty>
  if (!t) return <Loading id={id} />
  return (
    <div>
      <Head id={id} title="Message template" sub={<>{fmtInt(t.count)} lines · {fmtInt(t.n_error)} logged as errors · {t.components?.join(', ')}</>} />
      <Section icon={Search} title="The message" note="A template is one message type: <*> marks the parts that vary.">
        <p className="font-mono text-[12.5px] break-words">{t.template}</p>
        {t.annotation && <p className="mt-2 text-[12.5px] text-ink-2">Meaning (written by the local model): {t.annotation.meaning} · severity {t.annotation.severity} · failure signal {t.annotation.failure_signal}</p>}
      </Section>
      <Section icon={History} title="Over time"><Spark values={t.series.map((r) => r.n)} /></Section>
      <Section icon={Microscope} title={`Anomalies citing it (${t.anomaly_count})`}>
        <div className="flex flex-wrap gap-1">{t.anomalies.map((a) => <Cite key={a.id} id={a.id} ds={ds} />)}</div>
      </Section>
      <Section icon={Search} title="Example lines"><LogLines lines={t.lines} highlight={t.id} /></Section>
    </div>
  )
}

function Metric({ ds, id }) {
  const { data: m, error } = useData(`/datasets/${ds}/metrics/${id}`)
  if (error) return <Empty title={`No metric ${id}`}>{error.message}</Empty>
  if (!m) return <Loading id={id} />
  return (
    <div>
      <Head id={id} title={m.name} sub={<>Mined from the text of <Cite id={`T${m.template_id}`} ds={ds} />, number #{m.position + 1} in the message</>} />
      <Section icon={Search} title="Source message"><p className="font-mono text-[12.5px] break-words">{m.template}</p></Section>
      <Section icon={History} title="p95 per window"><Spark values={m.series.map((r) => r.v ?? 0)} /></Section>
      <Section icon={Microscope} title={`Anomalies on this metric (${m.anomalies.length})`}>
        <div className="flex flex-wrap gap-1">{m.anomalies.map((a) => <Cite key={a.id} id={a.id} ds={ds} />)}</div>
      </Section>
    </div>
  )
}

function LiveAlert({ ds, id }) {
  const { data: a, error } = useData(`/datasets/${ds}/live/alerts/${id}`)
  if (error) return <Empty title={`${id} is not in the current replay`}>Live alerts exist while their replay is loaded. Start a replay on Live detection.</Empty>
  if (!a) return <Loading id={id} />
  return <LiveAlertBody a={a} ds={ds} />
}

export function LiveAlertBody({ a, ds }) {
  return (
    <div>
      <Head id={a.id} title={a.title} severity={a.severity}
        extra={a.anomaly && <span className="text-[12px] text-ink-3">full analysis: <Cite id={a.anomaly} ds={ds} />{a.incident && <> in <Cite id={a.incident} ds={ds} /></>}</span>}
        sub={<>Detected live by <b>{pretty(a.detector)}</b> at log time <span className="num">{stamp(a.detected_log_ts || a.end)}</span> (wall clock {new Date(a.detected_at * 1000).toLocaleTimeString('en-GB')}) for the window starting <span className="num">{stamp(a.start)}</span>{a.status === 'resolved' && <> · resolved <span className="num">{stamp(a.resolved_at)}</span></>}</>} />
      <Section icon={Scale} title="How">
        <p className="text-[12.5px]"><span className="text-ink-3">Rule:</span> {a.rule}.</p>
        <p className="text-[12.5px] mt-1">Measured <b className="num">{fmtNum(a.value)}</b>{a.baseline != null && <> vs baseline <b className="num">{fmtNum(a.baseline)}</b></>}{a.ratio != null && <> ({a.ratio}×)</>} · z <b className="num">{a.z}</b></p>
      </Section>
      <Section icon={MapPin} title="Where">
        <p className="text-[12.5px]">{a.components.join(', ') || '—'} · {a.templates.map((t) => <Cite key={t.id} id={`T${t.id}`} ds={ds} className="mr-1" />)}</p>
        <div className="mt-2"><LogLines lines={a.lines} highlight={a.template_ids[0]} /></div>
        <a className="mt-2 inline-flex items-center gap-1 text-[12.5px] text-signal" href={`#/${ds}/logs?at=${encodeURIComponent(stamp(a.start))}`}>
          Open the full log at {stamp(a.start)} <ArrowRight size={13} />
        </a>
      </Section>
      <Section icon={GitBranch} title="Correlated with earlier alerts">
        {a.links?.length ? a.links.map((l) => (
          <p key={l.id} className="text-[12.5px]"><span className="num font-medium">{l.id}</span> {l.title} · <span className="text-ink-2">{l.reason}</span></p>
        )) : <p className="text-[12.5px] text-ink-3">No earlier alert within 2 windows shares a component or message.</p>}
      </Section>
    </div>
  )
}

// ---------------------------------------------------------------- page

function IncidentList({ ds, focus }) {
  const { data } = useData(`/datasets/${ds}/incidents?limit=300`)
  const [sev, setSev] = useState('all')
  const [q, setQ] = useState('')
  const items = useMemo(() => (data?.items || []).filter((i) => (sev === 'all' || i.severity === sev)
    && (!q || `${i.id} ${i.title} ${i.components.join(' ')} ${i.anomalies.join(' ')}`.toLowerCase().includes(q.toLowerCase()))), [data, sev, q])
  return (
    <Card className="lg:sticky lg:top-16 self-start">
      <CardHead title={`Incidents (${fmtInt(data?.total)})`} note="Ranked by score. Each is a chain of anomalies with a root cause." />
      <div className="px-4 pt-3 flex flex-col gap-2">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find an id, component or anomaly…"
          className="h-8 px-2.5 rounded-[5px] border border-rule-2 bg-paper text-[12.5px]" />
        <div className="flex gap-1 text-[11.5px]">
          {['all', 'high', 'medium', 'low'].map((k) => (
            <button key={k} type="button" onClick={() => setSev(k)}
              className={clsx('h-6 px-2 rounded-[4px] border', sev === k ? 'bg-ink text-paper border-ink' : 'border-rule-2 text-ink-2')}>{k}</button>
          ))}
        </div>
      </div>
      <ol className="px-2 py-2 max-h-[70vh] overflow-y-auto">
        {items.map((i) => (
          <li key={i.id}>
            <a href={`#/${ds}/evidence?focus=${i.id}`}
              className={clsx('block rounded-[6px] px-2.5 py-2 no-underline', focus === i.id ? 'bg-ink text-paper' : 'hover:bg-ink/[0.05]')}>
              <span className="flex items-center gap-2">
                <span className="w-2 h-2 rounded-full flex-none" style={{ background: SEV_COLOR[i.severity] }} />
                <span className="num text-[12px] font-semibold">{i.id}</span>
                <span className={clsx('text-[11px] num', focus === i.id ? 'text-paper/60' : 'text-ink-3')}>{stamp(i.start)}</span>
              </span>
              <span className="block text-[12.5px] leading-snug mt-0.5">{i.title}</span>
              <span className={clsx('block text-[11px]', focus === i.id ? 'text-paper/60' : 'text-ink-3')}>
                root: {i.root.component || pretty(i.root.detector)}{i.lead_s ? ` · warned ${human(i.lead_s)} ahead` : ''}
              </span>
            </a>
          </li>
        ))}
      </ol>
    </Card>
  )
}

export default function Evidence({ ds }) {
  const { query } = useRoute()
  const { data: list } = useData(`/datasets/${ds}/incidents?limit=1`)
  const focus = query.focus || list?.items?.[0]?.id
  useEffect(() => { window.scrollTo({ top: 0 }) }, [query.focus])
  let body = null
  if (!focus) body = <Empty title="No incidents yet">Run the agents on this dataset.</Empty>
  else if (focus.startsWith('I-')) body = <Incident ds={ds} id={focus} />
  else if (focus.startsWith('A-')) body = <Anomaly ds={ds} id={focus} />
  else if (focus.startsWith('L-')) body = <LiveAlert ds={ds} id={focus} />
  else if (focus.startsWith('T')) body = <Template ds={ds} id={focus} />
  else if (focus.startsWith('M')) body = <Metric ds={ds} id={focus} />
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-[12px] font-medium text-ink-3">Incidents & evidence</p>
          <h1 className="mt-1 font-display text-[clamp(1.9rem,3vw,2.6rem)] leading-none font-semibold">Where, how and why</h1>
          <p className="mt-2 text-[13px] text-ink-2 max-w-[80ch]">Every id in the app opens here: where the anomaly was detected, the exact rule and numbers that flagged it, the raw log lines, and how it correlates with what came before.</p>
        </div>
        <button type="button" onClick={() => window.history.back()} className="h-8 px-3 rounded-[6px] text-[12.5px] text-ink-2 hover:bg-ink/[0.05] inline-flex items-center gap-1.5">
          <ArrowLeft size={14} /> Back
        </button>
      </div>
      <div className="grid gap-6 lg:grid-cols-[300px_minmax(0,1fr)]">
        <IncidentList ds={ds} focus={focus} />
        <Card className="px-5 py-4 min-w-0">{body}</Card>
      </div>
    </div>
  )
}
