import { useMemo, useState } from 'react'
import clsx from 'clsx'
import { ArrowRight, Download, ListTree } from 'lucide-react'
import { Card, CardHead, Cite, Empty, Tag, SEVERITY_TONE } from '../components/ui'
import { SEV_COLOR } from '../components/charts'
import { dur, fmtInt, fmtNum, stamp, useData } from '../lib/hooks'

const pretty = (s) => (s || '').replace(/_/g, ' ')
const PAGE = 100
const SEV_ORDER = { high: 0, medium: 1, low: 2 }

const spanS = (a) => (new Date(a.end) - new Date(a.start)) / 1000

// every anomaly as one CSV row, all timestamps included
function toCsv(rows) {
  const cols = ['id', 'severity', 'detector', 'title', 'start', 'peak', 'end', 'duration_s', 'value', 'baseline', 'ratio', 'z',
    'score', 'lead_template', 'corroborated_by', 'skeptic', 'incident', 'history_count', 'overlaps_label']
  const esc = (v) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v))
  const lines = rows.map((a) => [a.id, a.severity, a.detector, a.title, a.start, a.peak, a.end, spanS(a), a.value, a.baseline, a.ratio,
    a.z, a.score, a.templates?.[0]?.id, (a.corroborated_by || []).join(';'), a.skeptic?.verdict, a.incident, a.history?.count,
    a.truth?.overlaps_label].map(esc).join(','))
  return [cols.join(','), ...lines].join('\n')
}

function Timeline({ items, all, from, to }) {
  const W = 1000, H = 64
  const t0 = new Date(from).getTime(), t1 = new Date(to).getTime()
  const x = (iso) => ((new Date(iso).getTime() - t0) / Math.max(1, t1 - t0)) * W
  const row = { high: 14, medium: 32, low: 50 }
  const shown = new Set(items.map((a) => a.id))
  return (
    <svg viewBox={`0 0 ${W} ${H + 16}`} className="w-full h-auto" role="img" aria-label="Every anomaly across the whole log">
      {['high', 'medium', 'low'].map((s) => (
        <g key={s}>
          <line x1={0} x2={W} y1={row[s]} y2={row[s]} stroke="rgb(26 28 30 / 0.08)" />
          <text x={2} y={row[s] - 4} fontSize={9} fill="#8a8d90">{s}</text>
        </g>
      ))}
      {all.map((a) => (
        <rect key={a.id} x={x(a.start)} y={row[a.severity] - 5} width={Math.max(1.5, x(a.end) - x(a.start))} height={10}
          fill={SEV_COLOR[a.severity]} opacity={shown.has(a.id) ? 0.85 : 0.12}>
          <title>{`${a.id} ${a.title} · ${stamp(a.start)}`}</title>
        </rect>
      ))}
      <text x={0} y={H + 12} fontSize={10} fill="#8a8d90">{stamp(from).slice(0, 16)}</text>
      <text x={W} y={H + 12} fontSize={10} textAnchor="end" fill="#8a8d90">{stamp(to).slice(0, 16)}</text>
    </svg>
  )
}

export default function Anomalies({ ds }) {
  const { data, loading } = useData(`/datasets/${ds}/anomalies?limit=2000`)
  const { data: info } = useData(`/datasets/${ds}`)
  const [det, setDet] = useState('')
  const [sev, setSev] = useState('')
  const [verdict, setVerdict] = useState('')
  const [sort, setSort] = useState('time')
  const [page, setPage] = useState(0)
  const all = useMemo(() => data?.items || [], [data])

  const rows = useMemo(() => {
    let r = all.filter((a) => (!det || a.detector === det) && (!sev || a.severity === sev)
      && (!verdict || (a.skeptic?.verdict || 'not checked') === verdict))
    r = [...r].sort(sort === 'score' ? (a, b) => b.score - a.score || SEV_ORDER[a.severity] - SEV_ORDER[b.severity]
      : (a, b) => new Date(a.start) - new Date(b.start))
    return r
  }, [all, det, sev, verdict, sort])
  const counts = useMemo(() => {
    const c = { det: {}, sev: { high: 0, medium: 0, low: 0 }, verdict: {}, inc: new Set() }
    for (const a of all) {
      c.det[a.detector] = (c.det[a.detector] || 0) + 1
      c.sev[a.severity] += 1
      const v = a.skeptic?.verdict || 'not checked'
      c.verdict[v] = (c.verdict[v] || 0) + 1
      if (a.incident) c.inc.add(a.incident)
    }
    return c
  }, [all])

  const from = info?.profile?.start || all.reduce((m, a) => (!m || a.start < m ? a.start : m), null)
  const to = info?.profile?.end || all.reduce((m, a) => (!m || a.end > m ? a.end : m), null)
  const pageRows = rows.slice(page * PAGE, (page + 1) * PAGE)
  const pages = Math.max(1, Math.ceil(rows.length / PAGE))
  const set = (fn) => (e) => { fn(e.target.value); setPage(0) }

  const download = () => {
    const url = URL.createObjectURL(new Blob([toCsv(rows)], { type: 'text/csv' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `${ds}_anomalies.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  const select = 'h-10 px-2 rounded-[6px] border border-rule-2 bg-sheet text-ink text-[13px]'
  return (
    <div className="flex flex-col gap-6">
      <div>
        <p className="text-[12px] font-medium text-ink-3">All anomalies · {ds}</p>
        <h1 className="mt-1 font-display text-[clamp(1.9rem,3vw,2.6rem)] leading-none font-semibold">
          {data ? `${fmtInt(all.length)} anomalies in the whole log` : 'All anomalies'}
        </h1>
        <p className="mt-2 text-[13px] text-ink-2 max-w-[90ch]">
          Every anomaly the full analysis found, from the first line of the log to the last: every detector's findings, each one
          challenged by the Skeptic and grouped into incidents by the Correlator. Click an id to see where and how it was detected.
        </p>
      </div>

      {!data ? <Card><Empty title={loading ? 'Loading…' : 'No anomalies yet'}>{loading ? 'Reading every anomaly.' : 'Run the agents on this dataset first.'}</Empty></Card> : (
        <>
          <Card>
            <div className="grid grid-cols-2 lg:grid-cols-4 border-b border-rule">
              {[
                ['Anomalies', fmtInt(all.length), `${counts.sev.high} high · ${counts.sev.medium} medium · ${counts.sev.low} low`],
                ['Upheld by the Skeptic', fmtInt(counts.verdict.upheld || 0), `${fmtInt(counts.verdict.dismissed || 0)} dismissed with a reason`],
                ['Grouped into incidents', fmtInt(counts.inc.size), 'by the Correlator, with root causes'],
                ['Detectors that fired', fmtInt(Object.keys(counts.det).length), Object.entries(counts.det).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${pretty(k)} ${v}`).join(' · ')],
              ].map(([k, v, sub]) => (
                <div key={k} className="px-5 py-3 border-r border-rule last:border-r-0">
                  <p className="text-[11.5px] text-ink-3">{k}</p>
                  <p className="num text-[24px] font-semibold leading-tight">{v}</p>
                  <p className="text-[11.5px] text-ink-3 truncate">{sub}</p>
                </div>
              ))}
            </div>
            {from && to && <div className="px-5 py-3"><Timeline items={rows} all={all} from={from} to={to} /></div>}
          </Card>

          <Card className="min-w-0">
            <CardHead fig={<ListTree size={12} />} title={`${fmtInt(rows.length)} shown`}
              note="Filter, sort, export. Times are log time, to the second."
              right={
                <button type="button" onClick={download}
                  className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[6px] border border-rule-2 text-[12px] hover:bg-ink/[0.04]">
                  <Download size={13} /> CSV
                </button>
              } />
            <div className="px-5 py-3 flex flex-wrap items-end gap-3 border-b border-rule">
              <label className="flex flex-col gap-1 text-[11.5px] text-ink-3">Detector
                <select className={select} value={det} onChange={set(setDet)}>
                  <option value="">All detectors</option>
                  {Object.entries(counts.det).map(([k, v]) => <option key={k} value={k}>{pretty(k)} ({v})</option>)}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-[11.5px] text-ink-3">Severity
                <select className={select} value={sev} onChange={set(setSev)}>
                  <option value="">All</option>
                  {['high', 'medium', 'low'].map((s) => <option key={s} value={s}>{s} ({counts.sev[s]})</option>)}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-[11.5px] text-ink-3">Skeptic
                <select className={select} value={verdict} onChange={set(setVerdict)}>
                  <option value="">All</option>
                  {Object.entries(counts.verdict).map(([k, v]) => <option key={k} value={k}>{k} ({v})</option>)}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-[11.5px] text-ink-3">Sort
                <select className={select} value={sort} onChange={set(setSort)}>
                  <option value="time">By time</option>
                  <option value="score">By score</option>
                </select>
              </label>
            </div>
            <div className="max-h-[70vh] overflow-auto">
              <table className="w-full text-[12px] border-collapse">
                <thead className="sticky top-0 bg-sheet z-10 border-b border-rule">
                  <tr className="text-left text-ink-3">
                    {['Id', 'Severity', 'What', 'Started', 'Ended', 'Lasted', 'Measured', 'z', 'Lead message', 'Skeptic', 'Incident', ''].map((h) => (
                      <th key={h} className="px-2 py-1.5 font-medium whitespace-nowrap">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((a) => (
                    <tr key={a.id} className={clsx('border-b border-rule/60 align-top hover:bg-ink/[0.03]', a.skeptic?.verdict === 'dismissed' && 'opacity-60')}>
                      <td className="px-2 py-1"><Cite id={a.id} ds={ds} /></td>
                      <td className="px-2 py-1"><Tag tone={SEVERITY_TONE[a.severity]} className="h-[19px]">{a.severity}</Tag></td>
                      <td className="px-2 py-1 whitespace-nowrap">{a.title} <span className="text-ink-3">· {pretty(a.detector)}</span></td>
                      <td className="px-2 py-1 num whitespace-nowrap">{stamp(a.start)}</td>
                      <td className="px-2 py-1 num whitespace-nowrap">{stamp(a.end)}</td>
                      <td className="px-2 py-1 num whitespace-nowrap">{dur(spanS(a))}</td>
                      <td className="px-2 py-1 num whitespace-nowrap">{fmtNum(a.value)}{a.baseline != null && <span className="text-ink-3"> vs {fmtNum(a.baseline)}</span>}</td>
                      <td className="px-2 py-1 num">{a.z}</td>
                      <td className="px-2 py-1 max-w-[34ch]">
                        {a.templates?.[0] && <span className="flex items-center gap-1"><Cite id={`T${a.templates[0].id}`} ds={ds} /><span className="font-mono text-[11px] text-ink-2 truncate">{a.templates[0].template}</span></span>}
                      </td>
                      <td className="px-2 py-1 whitespace-nowrap text-ink-2">{a.skeptic?.verdict || '—'}</td>
                      <td className="px-2 py-1">{a.incident ? <Cite id={a.incident} ds={ds} /> : <span className="text-ink-3">—</span>}</td>
                      <td className="px-2 py-1 whitespace-nowrap">
                        <a className="text-signal text-[11.5px] inline-flex items-center gap-0.5" href={`#/${ds}/logs?at=${encodeURIComponent(stamp(a.start))}`}>log <ArrowRight size={11} /></a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {pages > 1 && (
              <div className="px-5 py-2 flex items-center justify-between text-[12px] border-t border-rule">
                <span className="text-ink-3 num">{page * PAGE + 1}–{Math.min(rows.length, (page + 1) * PAGE)} of {fmtInt(rows.length)}</span>
                <span className="flex gap-1">
                  <button type="button" disabled={page === 0} onClick={() => setPage(page - 1)} className="h-8 px-3 rounded-[6px] border border-rule-2 disabled:opacity-40">Previous</button>
                  <button type="button" disabled={page >= pages - 1} onClick={() => setPage(page + 1)} className="h-8 px-3 rounded-[6px] border border-rule-2 disabled:opacity-40">Next</button>
                </span>
              </div>
            )}
          </Card>
        </>
      )}
    </div>
  )
}
