import { useState } from 'react'
import clsx from 'clsx'
import { Check, CircleAlert, Gauge, Lightbulb, Play, ShieldCheck, Trash2, TriangleAlert, UserCheck, X as XIcon } from 'lucide-react'
import { Button, Card, CardHead, Cite, Empty, Linked, Reading, Status, Tag } from '../components/ui'
import { Recommendation } from './Evidence'
import { ReviewPanel } from './LiveRun'
import { fmtInt, fmtMs, fmtPct, fmtTime, go, useData } from '../lib/hooks'
import { deleteDataset, runDataset, submitReview } from '../lib/api'
import { useStore } from '../store/useStore'

// ---------------------------------------------------------------- briefing

function Statement({ item, ds, tone }) {
  return (
    <li className="flex gap-3 py-3 border-b border-rule last:border-0">
      <span className={clsx('mt-[7px] w-1.5 h-1.5 rounded-full flex-none', tone === 'amber' ? 'bg-amber' : 'bg-ink')} />
      <div className="min-w-0">
        <p className="text-[13.5px] leading-relaxed text-ink"><Linked text={item.text} ds={ds} /></p>
        <div className="mt-1.5 flex flex-wrap gap-1">
          {item.cites.map((c) => <Cite key={c} id={c} ds={ds} />)}
        </div>
      </div>
    </li>
  )
}

function Briefing({ ds }) {
  const { data: b, loading } = useData(`/datasets/${ds}/brief`)
  if (loading && !b) return <Card className="min-h-[320px]" />
  const v = b?.verification
  return (
    <Card>
      <CardHead fig="III" title="Sentinel briefing"
        note="Written by the local model from the ranked anomalies. Every statement cites its evidence."
        right={v && (
          <Tag tone={v.dropped ? 'amber' : 'signal'} title="Checked by the Verifier: citations exist and every number is in the evidence">
            <ShieldCheck size={12} /> {v.passed}/{v.checked} verified
          </Tag>
        )} />
      {!b?.headline ? (
        <Empty title="No briefing yet">
          Run the agents on this system. The briefing is written once the Sentinel has ranked its anomalies;
          on a laptop CPU the model needs a few minutes.
        </Empty>
      ) : (
        <div className="px-5 pb-4">
          <p className="font-display text-[clamp(1.25rem,1.9vw,1.6rem)] leading-[1.2] font-medium pt-4 pb-2 max-w-[60ch]">
            {b.headline}
          </p>
          <ul>{b.findings.map((f, i) => <Statement key={i} item={f} ds={ds} />)}</ul>
          {b.early_signals.length > 0 && (
            <>
              <h3 className="mt-3 flex items-center gap-1.5 text-[12px] font-semibold text-amber-ink">
                <TriangleAlert size={13} /> Early signals
              </h3>
              <ul>{b.early_signals.map((f, i) => <Statement key={i} item={f} ds={ds} tone="amber" />)}</ul>
            </>
          )}
          {b.watch?.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-1.5">
              <span className="text-[12px] text-ink-3 mr-1">Watch</span>
              {b.watch.map((w) => (/^(A-\d{4}|[TM]\d+)$/.test(w) ? <Cite key={w} id={w} ds={ds} /> : <Tag key={w}>{w}</Tag>))}
            </div>
          )}
          <p className="mt-4 pt-3 border-t border-rule text-[11.5px] text-ink-3">
            {v.rounds} draft{v.rounds > 1 ? 's' : ''} · {v.dropped} statement{v.dropped === 1 ? '' : 's'} dropped by the Verifier
            {b.model && <> · {b.model}</>}{b.ms != null && <> · {fmtMs(b.ms)}</>}
            {b.tokens_out != null && <> · {fmtInt(b.tokens_in)} in / {fmtInt(b.tokens_out)} out tokens</>}
          </p>
        </div>
      )}
    </Card>
  )
}

// ---------------------------------------------------------------- recommendations + forecast

// approve or reject the saved advice right here; a paused run is handled by the ReviewPanel instead
function Decide({ ds, status }) {
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState(null)
  if (status === 'rethinking') {
    return <p className="mt-4 pt-3 border-t border-rule text-[12.5px] text-amber-ink flex items-center gap-2"><span className="w-2 h-2 rounded-full bg-amber pulse-dot" />The Advisor is rethinking with your note. The new actions appear here for you to review.</p>
  }
  const send = (approve) => {
    if (!approve && !note.trim()) { setErr('Write a note so the Advisor knows what to change.'); return }
    setBusy(true); setErr(null)
    submitReview(ds, approve, note.trim() || null).then(() => setNote('')).catch((e) => setErr(e.message)).finally(() => setBusy(false))
  }
  return (
    <div className="mt-4 pt-3 border-t border-rule flex flex-col gap-2">
      <p className="text-[12px] font-medium flex items-center gap-1.5"><UserCheck size={13} className="text-amber" /> Human reviewer: your decision</p>
      <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2}
        placeholder="Note (needed to reject), e.g. 'no restarts during business hours, suggest a diagnostic step first'"
        className="w-full rounded-[6px] border border-rule-2 bg-paper px-2.5 py-2 text-[12.5px] leading-snug" />
      {err && <p className="text-fault text-[12px]">{err}</p>}
      <div className="flex gap-2">
        <Button variant="signal" onClick={() => send(true)} disabled={busy} className="flex-1"><Check size={15} /> Approve</Button>
        <Button variant="danger" onClick={() => send(false)} disabled={busy} className="flex-1"><XIcon size={15} /> Reject + rethink</Button>
      </div>
    </div>
  )
}

function Recommendations({ ds }) {
  const { data: a } = useData(`/datasets/${ds}/advice`)
  const waiting = useStore((s) => !!s.review[ds])
  const r = a?.review && a.review.status === 'pending' && !waiting ? { ...a.review, status: 'not reviewed' } : a?.review
  const tone = r?.status === 'approved' ? 'signal' : r?.status === 'pending' || r?.status === 'rethinking' ? 'amber' : r?.status === 'not reviewed' ? 'ink' : r ? 'fault' : 'ink'
  return (
    <Card>
      <CardHead fig="VII" title="Recommended actions"
        note="Written by the Advisor for the top incidents, checked against the evidence, then approved or rejected by a person."
        right={r && <Tag tone={tone}><UserCheck size={12} /> {r.status === 'pending' ? 'awaiting review' : r.status}</Tag>} />
      {!a?.recommendations ? <Empty title="No recommendations yet">Run the agents: the Advisor writes them after the briefing is verified.</Empty> : (
        <div className="px-5 py-4">
          {a.summary && <p className="font-display text-[1.15rem] leading-snug font-medium mb-3"><Linked text={a.summary} ds={ds} /></p>}
          <ol className="flex flex-col gap-3.5">{a.recommendations.map((x, i) => <li key={i}><Recommendation r={x} ds={ds} /></li>)}</ol>
          <p className="mt-4 pt-3 border-t border-rule text-[11.5px] text-ink-3">
            {a.from_model} from the model · {a.from_playbook} from the playbook{a.dropped?.length ? ` · ${a.dropped.length} failed the evidence check` : ''}
            {r?.note && <> · reviewer note: “{r.note}”</>}
            {r?.after_note && <> · rethought after: “{r.after_note}”</>}
            {r?.status === 'approved' && r.ts && <> · approved {new Date(r.ts * 1000).toLocaleString('en-GB')}</>}
          </p>
          {!waiting && r?.status !== 'approved' && <Decide ds={ds} status={r?.status} />}
        </div>
      )}
    </Card>
  )
}

function Forecast({ ds }) {
  const { data: f } = useData(`/datasets/${ds}/forecast`)
  const t = f?.test
  return (
    <Card>
      <CardHead fig={<Gauge size={12} />} title="Oracle forecast" note={f?.question} />
      {!f?.question ? <Empty title="No forecast yet" /> : !f.trained ? <p className="px-5 py-4 text-[12.5px] text-ink-3">{f.reason}</p> : (
        <div className="px-5 py-4">
          <p className="text-[12px] text-ink-3">Risk at the end of the log</p>
          <p className="mt-0.5 flex items-baseline gap-2">
            <span className="num text-[34px] font-semibold leading-none">{f.now.risk.toFixed(2)}</span>
            <Tag tone={f.now.level === 'high' ? 'fault' : f.now.level === 'medium' ? 'amber' : 'ink'}>{f.now.level}</Tag>
          </p>
          <div className="mt-3 flex flex-col gap-1.5">
            <Reading label="Test AUC (unseen last 30%)" value={t.auc ?? '—'} />
            <Reading label="Onsets warned" value={`${t.warned} / ${t.onsets}`} />
            <Reading label="Median warning time" value={t.median_lead ?? '—'} />
            <Reading label="Alarm precision" value={t.precision == null ? '—' : fmtPct(t.precision)} />
            <Reading label="Always-yes precision" value={fmtPct(f.naive_precision)} />
          </div>
          <p className="mt-3 text-[11.5px] text-ink-3 leading-snug">Strongest signals: {f.drivers.slice(0, 3).map((d) => `${d.label} (${d.direction})`).join('; ')}.</p>
          {f.test_note && <p className="mt-2 text-[11.5px] text-amber-ink leading-snug">{f.test_note}</p>}
          <p className="mt-2 text-[11.5px] text-truth leading-snug">{f.note}</p>
        </div>
      )}
    </Card>
  )
}

// ---------------------------------------------------------------- scoreboard

function Scoreboard({ ds }) {
  const { data: e } = useData(`/datasets/${ds}/evaluation`)
  const h = e?.headline
  return (
    <Card>
      <CardHead title="Scoreboard" note="Detections scored against the dataset's labels." />
      {!h ? (
        <Empty title={e?.labelled === false ? 'Unlabelled log' : 'Not scored yet'}>
          {e?.labelled === false && 'Uploaded logs have no ground-truth labels, so detections are reported without precision/recall.'}
        </Empty>
      ) : (
        <div className="px-5 py-4">
          <p className="text-[12px] text-ink-3">Caught</p>
          <p className="mt-0.5 flex items-baseline gap-2">
            <span className="num text-[34px] font-semibold leading-none">{fmtInt(h.caught)}</span>
            <span className="text-[14px] text-ink-2">of {fmtInt(h.of)} labelled {h.unit}s</span>
          </p>
          <div className="mt-4 flex flex-col gap-2">
            <Reading label="Recall" value={fmtPct(h.recall)} />
            <Reading label="Precision" value={fmtPct(h.precision)} />
            <Reading label="F1" value={h.f1 == null ? '—' : h.f1.toFixed(2)} />
            <Reading label={`False alarms (${h.unit}s)`} value={fmtInt(h.false_alarms)} />
            {e.incidents && <Reading label="Timeline false alarms / day" value={h.false_alarms_per_day} />}
          </div>
          <p className="mt-4 flex gap-2 text-[11.5px] leading-snug text-truth">
            <CircleAlert size={14} className="flex-none mt-px" />
            Labels are joined only after detection, for scoring. No detector or model sees them.
          </p>
        </div>
      )}
    </Card>
  )
}

// ---------------------------------------------------------------- agents

const NONE = {}

const STAGES = [
  ['I', 'Scout', 'scout', 'Parse logs into a table, mine templates'],
  ['II', 'Cartographer', 'baseline', 'Baselines and metrics from log parameters'],
  ['III', 'Sentinel', 'detect', 'Eight detectors in parallel'],
  ['III', 'Sentinel', 'triage', 'Rank, corroborate, find early signals'],
  ['II', 'Cartographer', 'annotate', 'Explain templates with the model'],
  ['IV', 'Skeptic', 'skeptic', 'Argue each anomaly is benign; demote the weak ones'],
  ['V', 'Correlator', 'correlate', 'Group anomalies into incidents, find the root cause'],
  ['VI', 'Oracle', 'oracle', 'Forecast failure risk (trained on early time, tested on later)'],
  ['III', 'Sentinel', 'brief', 'Write the briefing with citations'],
  ['—', 'Verifier', 'verify', 'Check every citation and number'],
  ['VII', 'Advisor', 'advise', 'Recommend an action per top incident'],
  ['H', 'Human reviewer', 'review', 'Approve, or reject with a note'],
]

function Agents({ ds }) {
  const agents = useStore((s) => s.agents[ds] ?? NONE)
  const run = useStore((s) => s.runs[ds])
  const detectors = Object.entries(agents).filter(([k]) => k.startsWith('detect:'))
  const stageStatus = (key) => {
    if (key === 'detect') {
      if (!detectors.length) return null
      if (detectors.some(([, a]) => a.status === 'failed')) return { status: 'failed' }
      if (detectors.some(([, a]) => a.status === 'running')) return { status: 'running', summary: `${detectors.filter(([, a]) => a.status === 'done').length}/${detectors.length} done` }
      return { status: 'done', summary: detectors.map(([k, a]) => a.summary?.replace(`${k.split(':')[1]}: `, '')).join(' · ') }
    }
    return agents[key]
  }
  return (
    <Card>
      <CardHead fig="Fig. 1" title="Agent graph"
        note={run?.status === 'running' ? 'Live: this run is in progress.' : run ? `Last run this session: ${run.status}${run.ms ? `, ${fmtMs(run.ms)}` : ''}.` : 'No run this session. Results below are from the last saved run.'} />
      <ol className="px-5 py-3">
        {STAGES.map(([num, name, key, job]) => {
          const a = stageStatus(key)
          return (
            <li key={key} className="grid grid-cols-[36px_1fr_auto] items-baseline gap-3 py-2 border-b border-rule last:border-0">
              <span className="num text-[11px] text-ink-3">{num}</span>
              <div className="min-w-0">
                <p className="text-[13px] font-medium">{name} <span className="font-normal text-ink-3">· {job}</span></p>
                {(a?.summary || a?.error) && (
                  <p className={clsx('mt-0.5 text-[12px] leading-snug', a.error ? 'text-fault' : 'text-ink-2')}>{a.error || a.summary}</p>
                )}
              </div>
              <span className="flex items-center gap-2">
                {a?.ms != null && <span className="num text-[11px] text-ink-3">{fmtMs(a.ms)}</span>}
                <Status status={a?.status || 'idle'} label={a?.status || 'idle'} />
              </span>
            </li>
          )
        })}
      </ol>
    </Card>
  )
}

// ---------------------------------------------------------------- page

export default function Overview({ ds }) {
  const d = useStore((s) => s.datasets.find((x) => x.id === ds))
  const loadDatasets = useStore((s) => s.loadDatasets)
  const run = useStore((s) => s.runs[ds])
  const running = run?.status === 'running'
  const p = d?.profile
  const [runError, setRunError] = useState(null)
  const [deleting, setDeleting] = useState(false)
  const remove = async () => {
    if (!window.confirm(`Delete "${d?.title ?? ds}" and its uploaded files?`)) return
    setDeleting(true)
    try {
      await deleteDataset(ds, true)
      await loadDatasets()
      go('new')
    } catch (e) {
      setRunError(e.message)
      setDeleting(false)
    }
  }
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-[clamp(1.9rem,3vw,2.6rem)] leading-none font-semibold">{d?.title ?? ds}</h1>
          <p className="mt-2 text-[13.5px] text-ink-2">
            {d?.kind}
            {p && <>{' · '}<span className="num">{fmtTime(p.start)}</span> to <span className="num">{fmtTime(p.end)}</span> ({p.hours} h)</>}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {d?.user && (
            <Button variant="line" disabled={deleting} onClick={remove} className="text-fault border-fault/35 hover:bg-fault-wash">
              <Trash2 size={15} /> {deleting ? 'Deleting…' : 'Delete'}
            </Button>
          )}
          {running ? (
            <Button variant="line" onClick={() => go(ds, 'live')}>
              <span className="w-2 h-2 rounded-full bg-signal pulse-dot" /> Watch the live run
            </Button>
          ) : (
            <Button variant="ink"
              onClick={() => { setRunError(null); runDataset(ds).then(() => go(ds, 'live')).catch((e) => setRunError(e.message)) }}>
              <Play size={15} /> Run agents
            </Button>
          )}
        </div>
      </div>

      {runError && (
        <Card className="px-5 py-3 border-fault/40 bg-fault-wash text-[13px] text-fault">Could not start a run: {runError}</Card>
      )}
      {run?.status === 'failed' && (
        <Card className="px-5 py-3 border-fault/40 bg-fault-wash text-[13px] text-fault">Run failed: {run.error}</Card>
      )}

      <ReviewPanel ds={ds} />

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="flex flex-col gap-6 min-w-0">
          <Briefing ds={ds} />
          <Recommendations ds={ds} />
        </div>
        <div className="flex flex-col gap-6">
          <Scoreboard ds={ds} />
          <Forecast ds={ds} />
        </div>
      </div>
      <Agents ds={ds} />
    </div>
  )
}

