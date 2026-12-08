import { useEffect, useMemo, useState } from 'react'
import clsx from 'clsx'
import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, Radar, ScrollText, Search } from 'lucide-react'
import { Button, Card, CardHead, Cite, Empty } from '../components/ui'
import { fmtInt, stamp, useData, useRoute } from '../lib/hooks'
import { useStore } from '../store/useStore'

const LEVELS = [
  { id: '', label: 'All lines' },
  { id: 'problems', label: 'Errors + warnings' },
  { id: 'errors', label: 'Errors only' },
]
const LEVEL_COLOR = (lv) => (/ERR|FATAL|SEVERE|FAIL/i.test(lv || '') ? 'text-fault' : /WARN/i.test(lv || '') ? 'text-amber-ink' : 'text-ink-3')

// the <input type="datetime-local"> wants "YYYY-MM-DDTHH:MM:SS"
const toInput = (iso) => (iso ? iso.replace(' ', 'T').slice(0, 19) : '')

export default function Logs({ ds }) {
  const { query } = useRoute()
  const live = useStore((s) => s.live[ds])
  const [level, setLevel] = useState(query.level || '')
  const [component, setComponent] = useState(query.component || '')
  const [text, setText] = useState(query.q || '')
  const [q, setQ] = useState(query.q || '')
  const [size, setSize] = useState(200)
  // where the page starts: a log time, or just after / before a line number
  const [cursor, setCursor] = useState(query.at ? { at: query.at } : {})
  const [jump, setJump] = useState(toInput(query.at))

  // a new link (e.g. "open in full log" from an anomaly) moves the viewer there
  useEffect(() => {
    if (query.at) { setCursor({ at: query.at }); setJump(toInput(query.at)) }
    if (query.level != null) setLevel(query.level)
  }, [query.at, query.level])

  const path = useMemo(() => {
    const p = new URLSearchParams({ limit: String(size) })
    if (cursor.at) p.set('at', cursor.at)
    if (cursor.after != null) p.set('after', String(cursor.after))
    if (cursor.before != null) p.set('before', String(cursor.before))
    if (level) p.set('level', level)
    if (component) p.set('component', component)
    if (q) p.set('q', q)
    return `/datasets/${ds}/log?${p}`
  }, [ds, cursor, level, component, q, size])
  const { data, loading, error } = useData(path)
  const lines = data?.lines || []
  const tagged = lines.filter((l) => l.anomalies?.length).length

  const filter = (fn) => { fn(); setCursor((c) => (c.at ? c : {})) }

  return (
    <div className="flex flex-col gap-6">
      <div>
        <p className="text-[12px] font-medium text-ink-3">Full log · {ds}</p>
        <h1 className="mt-1 font-display text-[clamp(1.9rem,3vw,2.6rem)] leading-none font-semibold">Every line, with its timestamp</h1>
        <p className="mt-2 text-[13px] text-ink-2 max-w-[86ch]">
          The raw log exactly as it was written, in file order, with the full timestamp of every line to the millisecond.
          Lines that are evidence for an anomaly carry its id: click it to see how it was detected.
          {data && <> The log runs from <b className="num">{stamp(data.first_ts)}</b> to <b className="num">{stamp(data.last_ts)}</b>.</>}
        </p>
      </div>

      <Card>
        <div className="px-5 py-4 flex flex-wrap items-end gap-3">
          <form className="flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); if (jump) setCursor({ at: jump.replace('T', ' ') }) }}>
            <label className="flex flex-col gap-1 text-[11.5px] text-ink-3">Jump to log time
              <input type="datetime-local" step="1" value={jump} onChange={(e) => setJump(e.target.value)}
                min={toInput(data?.first_ts)} max={toInput(data?.last_ts)}
                className="h-10 px-2 rounded-[6px] border border-rule-2 bg-sheet text-ink text-[13px] num" />
            </label>
            <Button type="submit" className="h-10">Go</Button>
          </form>
          {live?.last && (
            <Button className="h-10" onClick={() => { setCursor({ at: live.last.w.replace('T', ' ') }); setJump(toInput(live.last.w)) }}>
              <Radar size={14} /> Live clock {stamp(live.last.w).slice(11, 16)}
            </Button>
          )}
          <label className="flex flex-col gap-1 text-[11.5px] text-ink-3">Level
            <select value={level} onChange={(e) => filter(() => setLevel(e.target.value))}
              className="h-10 px-2 rounded-[6px] border border-rule-2 bg-sheet text-ink text-[13px]">
              {LEVELS.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-[11.5px] text-ink-3">Component
            <select value={component} onChange={(e) => filter(() => setComponent(e.target.value))}
              className="h-10 px-2 rounded-[6px] border border-rule-2 bg-sheet text-ink text-[13px] max-w-[220px]">
              <option value="">All components</option>
              {(data?.components || []).map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
          <form className="flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); filter(() => setQ(text.trim())) }}>
            <label className="flex flex-col gap-1 text-[11.5px] text-ink-3">Search the message text
              <input value={text} onChange={(e) => setText(e.target.value)} placeholder="e.g. failed, timeout, 503"
                className="h-10 w-[240px] px-2 rounded-[6px] border border-rule-2 bg-sheet text-ink text-[13px]" />
            </label>
            <Button type="submit" className="h-10"><Search size={14} /> Search</Button>
          </form>
          <label className="flex flex-col gap-1 text-[11.5px] text-ink-3">Lines per page
            <select value={size} onChange={(e) => setSize(Number(e.target.value))}
              className="h-10 px-2 rounded-[6px] border border-rule-2 bg-sheet text-ink text-[13px] num">
              {[100, 200, 500].map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
        </div>
      </Card>

      <Card className="min-w-0">
        <CardHead fig={<ScrollText size={12} />}
          title={data ? `${fmtInt(data.total)} lines match` : 'Log'}
          note={lines.length ? <>Showing <span className="num">{stamp(lines[0].ts, true)}</span> → <span className="num">{stamp(lines.at(-1).ts, true)}</span> · lines {fmtInt(lines[0].line_id)}–{fmtInt(lines.at(-1).line_id)}{tagged > 0 && <> · <b>{tagged}</b> are anomaly evidence</>}</> : null}
          right={
            <span className="flex gap-1">
              <Button title="Start of the log" onClick={() => setCursor({})} className="h-8 px-2"><ChevronsLeft size={15} /></Button>
              <Button title="Earlier lines" disabled={!data?.prev} onClick={() => setCursor({ before: data.prev })} className="h-8 px-2"><ChevronLeft size={15} /> Earlier</Button>
              <Button title="Later lines" disabled={!data?.next} onClick={() => setCursor({ after: data.next })} className="h-8 px-2">Later <ChevronRight size={15} /></Button>
              <Button title="End of the log" onClick={() => setCursor({ before: 2 ** 53 })} className="h-8 px-2"><ChevronsRight size={15} /></Button>
            </span>
          } />
        {error ? <Empty title="Could not read the log">{error.message}</Empty> : !lines.length ? (
          <Empty title={loading ? 'Reading the log…' : 'No lines here'}>{loading ? 'Scanning the log file.' : 'Nothing matches these filters at this point in the log.'}</Empty>
        ) : (
          <div className={clsx('max-h-[70vh] overflow-auto transition-opacity', loading && 'opacity-50')}>
            <table className="w-full text-[11.5px] border-collapse font-mono">
              <thead className="sticky top-0 bg-sheet z-10 border-b border-rule font-sans">
                <tr className="text-ink-3 text-left">
                  <th className="px-2 py-1.5 font-medium text-right">Line</th>
                  <th className="px-2 py-1.5 font-medium">Timestamp</th>
                  <th className="px-2 py-1.5 font-medium">Level</th>
                  <th className="px-2 py-1.5 font-medium">Component</th>
                  <th className="px-2 py-1.5 font-medium">Message</th>
                  <th className="px-2 py-1.5 font-medium">Evidence for</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((l) => (
                  <tr key={l.line_id} className={clsx('border-b border-rule/50 align-top', l.anomalies?.length ? 'bg-fault-wash/60' : 'hover:bg-ink/[0.03]')}>
                    <td className="px-2 py-0.5 text-right text-ink-3 num">{l.line_id}</td>
                    <td className="px-2 py-0.5 whitespace-nowrap num">{stamp(l.ts, true)}</td>
                    <td className={clsx('px-2 py-0.5 whitespace-nowrap', LEVEL_COLOR(l.level))}>{l.level}</td>
                    <td className="px-2 py-0.5 whitespace-nowrap text-ink-2">{l.component}{l.host ? <span className="text-ink-3"> @{l.host}</span> : null}</td>
                    <td className="px-2 py-0.5 break-all">
                      {l.content}
                      {l.template_id != null && <Cite id={`T${l.template_id}`} ds={ds} className="ml-1.5 font-sans" />}
                    </td>
                    <td className="px-2 py-0.5 whitespace-nowrap font-sans">
                      {(l.anomalies || []).map((a) => <Cite key={a.id} id={a.id} ds={ds} className="mr-1" />)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  )
}
