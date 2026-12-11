import clsx from 'clsx'
import { ChartColumn, FileSearch, LayoutDashboard, ListTree, Plus, Radar, Radio, ScrollText, ShieldCheck } from 'lucide-react'
import { Wordmark } from './ui'
import { useStore } from '../store/useStore'
import { fmtInt } from '../lib/hooks'
import { money, useLiveCost } from '../lib/cost'

export const NAV = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'analysis', label: 'Analysis', icon: ChartColumn },
  { id: 'live', label: 'Live run', icon: Radio },
  { id: 'detect', label: 'Live detection', icon: Radar },
  { id: 'evidence', label: 'Incidents & evidence', icon: FileSearch },
  { id: 'anomalies', label: 'All anomalies', icon: ListTree },
  { id: 'logs', label: 'Full log', icon: ScrollText },
]

function DatasetPicker({ current, view }) {
  const datasets = useStore((s) => s.datasets)
  const runs = useStore((s) => s.runs)
  const targetView = current === 'new' ? 'overview' : view
  return (
    <div className="flex flex-col gap-1">
      <a href="#/new" aria-current={current === 'new' ? 'page' : undefined}
        className={clsx('flex items-center gap-2 rounded-[6px] px-2.5 py-2 mb-1 border text-[13px] font-medium no-underline transition-colors',
          current === 'new' ? 'bg-signal text-white border-signal' : 'border-rule-2 bg-sheet text-ink hover:border-signal/60 hover:text-signal')}>
        <Plus size={14} /> Upload log
      </a>
      {datasets.map((d) => {
        const on = d.id === current
        const running = runs[d.id]?.status === 'running'
        return (
          <a key={d.id} href={`#/${d.id}/${targetView}`} aria-current={on ? 'page' : undefined}
            className={clsx('group flex items-center justify-between gap-2 rounded-[6px] px-2.5 py-2 no-underline transition-colors',
              on ? 'bg-ink text-paper' : 'hover:bg-ink/[0.05]')}>
            <span className="min-w-0">
              <span className="block text-[13.5px] font-medium leading-tight truncate">{d.title}</span>
              <span className={clsx('block text-[11px] truncate', on ? 'text-paper/60' : 'text-ink-3')}>
                {d.profile ? `${fmtInt(d.profile.lines)} lines` : d.ingested ? 'parsed' : 'not parsed yet'}
              </span>
            </span>
            {running && <span className="w-2 h-2 rounded-full bg-signal pulse-dot flex-none" title="Run in progress" />}
          </a>
        )
      })}
    </div>
  )
}

function InstrumentBar({ ds }) {
  const connected = useStore((s) => s.connected)
  const hb = useStore((s) => s.heartbeat)
  const llm = useStore((s) => s.llm)
  const health = useStore((s) => s.health)
  const d = useStore((s) => s.datasets.find((x) => x.id === ds))
  const p = d?.profile
  const cost = useLiveCost(ds)
  const items = [
    ['Lines', p ? fmtInt(p.lines) : '—'],
    ['Templates', p ? fmtInt(p.templates) : '—'],
    ['Window', p?.window ?? '—'],
    ['Model', health?.ollama?.reachable ? health.ollama.model : 'offline'],
    ['Model calls', fmtInt(llm.calls)],
    ['Tokens', fmtInt(llm.tokensIn + llm.tokensOut)],
    ['Energy cost', cost.all ? money(cost.all.energy) : '—', cost.ticking],
    ['Cloud-equivalent', cost.all ? money(cost.all.cloud) : '—', cost.live],
    ['CPU', hb ? `${Math.round(hb.cpu_pct)}%` : '—'],
    ['RAM', hb ? `${Math.round(hb.mem_pct)}%` : '—'],
  ]
  return (
    <div className="bg-ink text-paper">
      <div className="flex items-center gap-x-6 gap-y-1 flex-wrap px-6 lg:px-8 h-11 overflow-x-auto">
        <span className="inline-flex items-center gap-1.5 text-[12px] font-medium"
          style={{ color: connected ? '#3fd0bf' : '#ff7a9c' }}>
          <span className={clsx('w-1.5 h-1.5 rounded-full', connected ? 'bg-[#3fd0bf] pulse-dot' : 'bg-[#ff7a9c]')} />
          {connected ? 'Live' : 'Reconnecting'}
        </span>
        {items.map(([k, v, on]) => (
          <span key={k} className="inline-flex items-baseline gap-2 text-[12px] whitespace-nowrap">
            <span className="text-paper/55">{k}</span>
            <span className={clsx('num font-medium', on && 'text-[#3fd0bf]')}>{v}</span>
          </span>
        ))}
      </div>
    </div>
  )
}

export function Shell({ ds, view, children }) {
  return (
    <div className="min-h-screen lg:grid lg:grid-cols-[236px_1fr]">
      <aside className="hidden lg:flex flex-col sticky top-0 h-screen overflow-y-auto border-r border-rule px-3 py-4 bg-paper">
        <a href="#/" className="px-2 no-underline" title="Home"><Wordmark /></a>
        <p className="px-2 mt-1 text-[11.5px] text-ink-3">Predictive incident intelligence</p>

        <p className="px-2.5 mt-4 mb-1.5 text-[11px] font-medium text-ink-3">Systems</p>
        <DatasetPicker current={ds} view={view} />

        {ds !== 'new' && (
          <>
            <p className="px-2.5 mt-4 mb-1.5 text-[11px] font-medium text-ink-3">Views</p>
            <nav className="flex flex-col gap-0.5" aria-label="Views">
              {NAV.map((n) => {
                const Icon = n.icon
                const on = n.id === view
                return (
                  <a key={n.id} href={n.soon ? undefined : `#/${ds}/${n.id}`} aria-disabled={n.soon || undefined}
                    className={clsx('flex items-center gap-2.5 h-8 px-2.5 rounded-[6px] text-[13.5px] no-underline transition-colors',
                      on ? 'bg-sheet font-medium shadow-[0_0_0_1px_rgb(26_28_30/0.1)]' : n.soon ? 'text-ink-3/70 cursor-default' : 'text-ink-2 hover:bg-ink/[0.05] hover:text-ink')}>
                    <Icon size={16} strokeWidth={1.7} className={on ? 'text-signal' : 'text-ink-3'} />
                    <span className="flex-1">{n.label}</span>
                    {n.soon && <span className="text-[10.5px] text-ink-3/70">soon</span>}
                  </a>
                )
              })}
            </nav>
          </>
        )}


        <div className="mt-auto px-2.5 pt-3 pb-1 border-t border-rule text-[11.5px] text-ink-3 leading-relaxed flex gap-2">
          <ShieldCheck size={15} className="flex-none mt-0.5 text-signal" />
          <span>Every AI statement cites evidence and is checked by code before it is shown.</span>
        </div>
      </aside>

      <div className="min-w-0 flex flex-col">
        <header className="sticky top-0 z-30">
          <div className="lg:hidden flex items-center justify-between px-4 h-14 bg-paper border-b border-rule">
            <a href="#/" className="no-underline"><Wordmark /></a>
            <a href="#/new" className="text-[12.5px] font-medium text-signal no-underline">+ Upload log</a>
          </div>
          <InstrumentBar ds={ds} />
        </header>
        <main className="flex-1 px-4 sm:px-6 lg:px-8 py-6 lg:py-8">{children}</main>
      </div>
    </div>
  )
}
