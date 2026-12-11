import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion, useMotionValueEvent, useScroll, useSpring } from 'framer-motion'
import { ArrowRight, ArrowUpRight, Radio } from 'lucide-react'
import clsx from 'clsx'
import { Button, Card, CardHead, Wordmark } from '../components/ui'
import { TerrainFlat } from '../components/landing/TerrainFlat'
import { CH, CHAPTER_COUNT } from '../components/landing/chapters'
import { AgentGraph, usd } from './LiveRun'
import { fmtInt, fmtPct, useData } from '../lib/hooks'
import { useLenis, useMediaQuery } from '../lib/lenis'
import { useStore } from '../store/useStore'

const TerrainScene = lazy(() => import('../components/landing/TerrainScene'))
const EASE = [0.16, 1, 0.3, 1]
const REPO = 'https://github.com/abhinav-vasudevan/LogPulse'

const CHAPTERS = [
  {
    agent: 'I · Scout',
    title: 'Read every line.',
    body: 'The Scout parses every raw line into one table and folds millions of lines into a few hundred message templates. The Blue Gene/L supercomputer: 4.7 million lines in under a minute.',
    sheet: 'Log volume', note: 'Each bar is one slice of time for one component. Height is log volume, on a log scale.',
  },
  {
    agent: 'II · Cartographer',
    title: 'Learn what normal looks like.',
    body: 'The Cartographer learns a baseline for every component and every message type, and turns numbers hidden in log text, like “Took 31 seconds”, into metrics nobody had to instrument.',
    sheet: 'Baselines', note: 'The teal band on each row is its normal level, the median of the recent past.',
  },
  {
    agent: 'III · Sentinel',
    title: 'Eight detectors, one sweep.',
    body: 'Robust statistics, a Poisson burst test and PCA scan every window in parallel. Anything far from normal becomes an anomaly, ranked by how extreme it is and how many detectors agree.',
    sheet: 'Detections', note: 'Crimson is high severity, amber medium. These are the real anomalies found in this dataset.',
  },
  {
    agent: 'III · Sentinel',
    title: 'Warnings before failures.',
    body: 'When a smaller anomaly ends shortly before a big one, LogPulse marks it as an early signal and measures how much warning an operator would have had. No labels are used to find them.',
    sheet: 'Early signals', note: 'Each arc runs from an early signal to the failure that followed, labelled with the lead time.',
  },
  {
    agent: 'Verifier',
    title: 'No claim without proof.',
    body: 'The local model writes the briefing, but every sentence must cite real evidence. A Verifier made of plain code checks each citation and number, sends failures back once, then drops them.',
    sheet: 'Evidence', note: 'Every pin is an evidence id the briefing can cite, linked to the raw log lines behind it.',
  },
]
const HERO_SHEET = { sheet: 'Unread logs', note: 'A real system, before any agent has looked at it.' }

const consoleHref = (ds, view = 'overview') => `#/${ds}/${view}`

// ---------------------------------------------------------------- nav

function TopNav({ ds }) {
  const connected = useStore((s) => s.connected)
  const [scrolled, setScrolled] = useState(false)
  useEffect(() => {
    const on = () => setScrolled(window.scrollY > 12)
    on()
    window.addEventListener('scroll', on, { passive: true })
    return () => window.removeEventListener('scroll', on)
  }, [])
  return (
    <header className={clsx('fixed top-0 inset-x-0 z-40 border-b transition-[background-color,border-color] duration-300',
      scrolled ? 'bg-paper/85 backdrop-blur-md border-rule' : 'border-transparent')}>
      <div className="mx-auto max-w-[1440px] px-4 sm:px-8 h-16 flex items-center justify-between">
        <a href="#/" className="no-underline" onClick={(e) => { e.preventDefault(); window.scrollTo({ top: 0, behavior: 'smooth' }) }}>
          <Wordmark />
        </a>
        <nav className="flex items-center gap-1.5 sm:gap-3">
          <span className="hidden sm:inline-flex items-center gap-1.5 text-[12px] text-ink-3 mr-2">
            <span className={clsx('w-1.5 h-1.5 rounded-full', connected ? 'bg-signal pulse-dot' : 'bg-fault')} />
            {connected ? 'Agents online' : 'Backend offline'}
          </span>
          <a href="#/new" className="hidden sm:inline-flex no-underline">
            <Button variant="quiet" size="sm">Upload log</Button>
          </a>
          <a href={consoleHref(ds, 'live')} className="hidden sm:inline-flex no-underline">
            <Button variant="quiet" size="sm">Live run</Button>
          </a>
          <a href={consoleHref(ds)} className="no-underline"><Button variant="ink" size="sm">Open the dashboard</Button></a>
        </nav>
      </div>
    </header>
  )
}

// ---------------------------------------------------------------- the story

function DatasetSwitch({ ds, setDs }) {
  const datasets = useStore((s) => s.datasets)
  return (
    <div className="self-start inline-flex items-center gap-1 p-1 rounded-[7px] border border-rule-2 bg-sheet/80 backdrop-blur-sm">
      {datasets.filter((d) => d.analyzed).map((d) => (
        <button key={d.id} type="button" onClick={() => setDs(d.id)}
          className={clsx('h-8 px-3 rounded-[5px] text-[12.5px] font-medium transition-colors duration-150',
            ds === d.id ? 'bg-ink text-paper' : 'text-ink-2 hover:text-ink hover:bg-ink/[0.05]')}>
          {d.title}
        </button>
      ))}
    </div>
  )
}

function HeroCopy({ ds, setDs, terrain }) {
  const d = useStore((s) => s.datasets.find((x) => x.id === ds))
  return (
    <div>
      <p className="mb-5 inline-flex items-center gap-2 text-[12.5px] font-medium text-signal">
        <span className="w-6 h-px bg-signal" /> Predictive incident intelligence
      </p>
      <h1 className="font-display text-[clamp(2.3rem,3.4vw,3.9rem)] leading-[0.98] font-semibold text-ink">
        <span className="block">Millions of log lines.</span>
        <span className="block">One early warning.</span>
      </h1>
      <p className="mt-6 text-[clamp(1rem,1.25vw,1.15rem)] leading-relaxed text-ink-2 max-w-[47ch]">
        LogPulse is a team of AI agents that reads a system’s logs, finds what is abnormal, links related
        events and warns you before a failure. Every claim points to the log lines that prove it, and it all
        runs on a local model: no log leaves the machine.
      </p>
      <div className="mt-8 flex flex-wrap items-center gap-3">
        <a href={consoleHref(ds)} className="no-underline">
          <Button variant="ink" className="h-12 px-5 text-[15px]">Open the dashboard <ArrowRight size={17} /></Button>
        </a>
        <a href={consoleHref(ds, 'live')} className="no-underline">
          <Button variant="line" className="h-12 px-5 text-[15px]"><Radio size={16} className="text-signal" /> Watch the agents live</Button>
        </a>
      </div>
      <div className="mt-9 flex flex-col gap-2.5">
        <span className="text-[12px] text-ink-3">The terrain on the right is real data. Pick a system:</span>
        <DatasetSwitch ds={ds} setDs={setDs} />
        {d?.profile && terrain && (
          <span className="num text-[11.5px] text-ink-3">
            {fmtInt(d.profile.lines)} lines · {terrain.windows.toLocaleString()} windows of {terrain.window} · {fmtInt(terrain.total_anomalies)} anomalies found
          </span>
        )}
      </div>
    </div>
  )
}

function ChapterCopy({ chapter }) {
  return (
    <motion.div initial={{ opacity: 0, y: 18, filter: 'blur(5px)' }} animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
      exit={{ opacity: 0, y: -14, filter: 'blur(5px)' }} transition={{ duration: 0.44, ease: EASE }}>
      <p className="num text-[12px] font-medium text-signal">{chapter.agent}</p>
      <h2 className="mt-3 font-display text-[clamp(2.3rem,4.2vw,4rem)] leading-[0.98] font-semibold text-ink">{chapter.title}</h2>
      <p className="mt-6 text-[clamp(1rem,1.2vw,1.12rem)] leading-relaxed text-ink-2 max-w-[45ch]">{chapter.body}</p>
    </motion.div>
  )
}

// A strip-chart label, bottom right of the figure: trace number, title, note.
function TraceLabel({ step, ds }) {
  const s = step < 0 ? HERO_SHEET : CHAPTERS[step]
  return (
    <div className="absolute right-[max(2rem,calc((100vw-1440px)/2+2rem))] bottom-8 w-[350px] card grid grid-cols-[86px_1fr] overflow-hidden">
      <div className="bg-ink text-paper px-3 py-2.5 flex flex-col justify-between">
        <span className="text-[11px] text-paper/60">Trace</span>
        <span className="num text-[22px] leading-none font-medium">{String(step + 1).padStart(2, '0')}<span className="text-paper/45 text-[12px]">/{String(CHAPTER_COUNT).padStart(2, '0')}</span></span>
      </div>
      <AnimatePresence mode="wait" initial={false}>
        <motion.div key={step} className="px-3.5 py-2.5 min-h-[78px]"
          initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -3 }} transition={{ duration: 0.22, ease: EASE }}>
          <p className="text-[13.5px] font-semibold leading-snug">{s.sheet} <span className="num font-normal text-[11px] text-ink-3">· {ds}</span></p>
          <p className="mt-1 text-[12px] leading-snug text-ink-3">{s.note}</p>
        </motion.div>
      </AnimatePresence>
    </div>
  )
}

// Progress as a recorder's tick marks: one per chapter.
function Ticks({ step }) {
  return (
    <ol className="absolute left-[max(2rem,calc((100vw-1440px)/2+2rem))] bottom-10 z-10 flex items-end gap-1.5" aria-label="Chapters">
      {CHAPTERS.map((c, i) => (
        <li key={c.title} className="w-[3px] rounded-full transition-all duration-500 ease-[var(--ease-settle)]"
          style={{ height: i === step ? 22 : 10, background: i <= step ? 'var(--color-signal)' : 'var(--color-rule-2)' }} />
      ))}
    </ol>
  )
}

function PinnedStory({ ds, setDs, terrain }) {
  const track = useRef(null)
  const { scrollYProgress } = useScroll({ target: track, offset: ['start start', 'end end'] })
  const progress = useSpring(scrollYProgress, { stiffness: 110, damping: 28, mass: 0.4 })
  const [step, setStep] = useState(-1)
  useMotionValueEvent(scrollYProgress, 'change', (v) => {
    const next = v < CH(0) ? -1 : Math.min(CHAPTER_COUNT - 1, Math.floor((v - CH(0)) / (CH(1) - CH(0))))
    setStep((s) => (s === next ? s : next))
  })

  return (
    <section ref={track} className="relative" style={{ height: '620vh' }}>
      <div className="sticky top-0 h-screen overflow-hidden">
        <div className="absolute inset-0 landing-grid" aria-hidden="true" />
        <div className="absolute inset-0 grid grid-cols-12">
          <div className="col-span-8 col-start-5 relative">
            <div className="absolute inset-0 [mask-image:linear-gradient(to_right,transparent,black_16%)]">
              <Suspense fallback={<TerrainFlat data={terrain} className="absolute inset-0 m-auto w-[72%] h-[60%]" />}>
                <TerrainScene data={terrain} progress={progress} />
              </Suspense>
            </div>
            <TraceLabel step={step} ds={ds} />
          </div>
        </div>

        <div className="relative z-10 mx-auto max-w-[1440px] h-full px-8 grid grid-cols-12 items-center pointer-events-none">
          <div className="col-span-6 xl:col-span-5 pointer-events-auto">
            <AnimatePresence mode="wait">
              {step < 0 ? (
                <motion.div key="hero" exit={{ opacity: 0, y: -14, filter: 'blur(5px)' }} transition={{ duration: 0.38, ease: EASE }}>
                  <HeroCopy ds={ds} setDs={setDs} terrain={terrain} />
                </motion.div>
              ) : (
                <ChapterCopy key={step} chapter={CHAPTERS[step]} />
              )}
            </AnimatePresence>
          </div>
        </div>

        <Ticks step={step} />
        <AnimatePresence>
          {step < 0 && (
            <motion.p initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.3 }}
              className="absolute left-[max(2rem,calc((100vw-1440px)/2+2rem))] bottom-[70px] z-10 flex items-center gap-3 text-[12.5px] text-ink-3">
              Scroll to watch the agents work <span className="block w-8 h-px bg-ink/45 nudge" />
            </motion.p>
          )}
        </AnimatePresence>
      </div>
    </section>
  )
}

function StackedStory({ ds, setDs, terrain }) {
  return (
    <section className="mx-auto max-w-[1440px] px-4 sm:px-8 pt-28 pb-16">
      <HeroCopy ds={ds} setDs={setDs} terrain={terrain} />
      <TerrainFlat data={terrain} className="mt-12 w-full h-auto" />
      <div className="mt-16 flex flex-col gap-14">
        {CHAPTERS.map((c) => (
          <div key={c.title}>
            <p className="num text-[12px] font-medium text-signal">{c.agent}</p>
            <h2 className="mt-2 font-display text-[2.1rem] leading-[1] font-semibold">{c.title}</h2>
            <p className="mt-4 text-[1rem] leading-relaxed text-ink-2 max-w-[62ch]">{c.body}</p>
          </div>
        ))}
      </div>
    </section>
  )
}

// ---------------------------------------------------------------- sections

function Reveal({ children, className, delay = 0 }) {
  return (
    <motion.div className={className}
      initial={{ opacity: 0, y: 28, clipPath: 'inset(0 0 18% 0)' }}
      whileInView={{ opacity: 1, y: 0, clipPath: 'inset(0 0 0% 0)' }}
      viewport={{ once: true, margin: '-12% 0px' }}
      transition={{ duration: 0.8, ease: EASE, delay }}>
      {children}
    </motion.div>
  )
}

function SectionTitle({ kicker, title, children }) {
  return (
    <>
      {kicker && <p className="num text-[12px] font-medium text-signal mb-4">{kicker}</p>}
      <h2 className="font-display text-[clamp(2rem,3.6vw,3.4rem)] leading-[1] font-semibold">{title}</h2>
      {children && <p className="mt-5 text-[1.05rem] leading-relaxed text-ink-2 max-w-[60ch]">{children}</p>}
    </>
  )
}

function LiveGraph({ ds }) {
  const { data: topo } = useData('/topology')
  const run = useStore((s) => s.runs[ds])
  const allEvents = useStore((s) => s.events)
  const runEvents = useMemo(() => allEvents.filter((e) => e.dataset === ds && (!run?.run_id || e.run_id === run.run_id)),
    [allEvents, ds, run?.run_id])
  return <AgentGraph ds={ds} detectors={topo?.fan_out?.detect || []} runEvents={runEvents} runStatus={run?.status} />
}

function Systems() {
  const datasets = useStore((s) => s.datasets)
  return (
    <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
      {datasets.map((d, i) => {
        const h = d.headline || d.evaluation?.headline
        return (
          <Reveal key={d.id} delay={i * 0.08}>
            <a href={consoleHref(d.id)} className="group card block no-underline p-5 h-full hover:shadow-[var(--shadow-raise)] transition-shadow duration-300">
              <div className="flex items-baseline justify-between gap-3">
                <h3 className="font-display text-[1.5rem] font-semibold leading-none">{d.title}</h3>
                <ArrowRight size={17} className="text-ink-3 group-hover:text-ink group-hover:translate-x-0.5 transition-transform" />
              </div>
              <p className="mt-2 text-[13px] text-ink-2 leading-snug">{d.kind}</p>
              <dl className="mt-5 grid grid-cols-2 gap-y-3 gap-x-4 border-t border-rule pt-4">
                <div><dt className="text-[11.5px] text-ink-3">Lines</dt><dd className="num text-[17px] font-medium">{fmtInt(d.profile?.lines)}</dd></div>
                <div><dt className="text-[11.5px] text-ink-3">Templates</dt><dd className="num text-[17px] font-medium">{fmtInt(d.profile?.templates)}</dd></div>
                <div><dt className="text-[11.5px] text-ink-3">Recall</dt><dd className="num text-[17px] font-medium text-signal">{fmtPct(h?.recall)}</dd></div>
                <div><dt className="text-[11.5px] text-ink-3">Precision</dt><dd className="num text-[17px] font-medium">{fmtPct(h?.precision)}</dd></div>
              </dl>
              {h && <p className="mt-4 text-[12px] text-ink-3">Caught {fmtInt(h.caught)} of {fmtInt(h.of)} labelled {h.unit}s</p>}
            </a>
          </Reveal>
        )
      })}
    </div>
  )
}

const CHECKS = [
  ['The model drafts', 'The Sentinel writes a short briefing from the ranked evidence: a headline, findings, early signals.'],
  ['Every citation is checked', 'Plain code confirms each cited id exists and every number appears in the evidence.'],
  ['One retry, with reasons', 'Failed statements go back to the model with the exact problems listed.'],
  ['Still wrong? Dropped', 'Nothing unproven reaches the screen, and the drop is counted openly.'],
]
const HUMAN = [
  ['Watch every step', 'Which agent works, what it hands to the next, what it decides, token by token.'],
  ['Stop at any moment', 'One button halts the graph and the model mid-sentence.'],
  ['Follow any claim to its lines', 'Each citation chip opens the raw log lines behind it.'],
  ['Approve or reject the briefing', 'A human review gate at the end of the run. Coming next.'],
]

function StepList({ steps, accent }) {
  return (
    <ol className="relative mt-6 flex flex-col">
      {steps.map(([t, d], i) => (
        <motion.li key={t} initial={{ opacity: 0, x: -10 }} whileInView={{ opacity: 1, x: 0 }}
          viewport={{ once: true, margin: '-10% 0px' }} transition={{ duration: 0.5, ease: EASE, delay: i * 0.08 }}
          className="grid grid-cols-[36px_1fr] gap-3 pb-6 last:pb-0 relative">
          {i < steps.length - 1 && <span className="absolute left-[11px] top-7 bottom-1 w-px bg-rule-2" />}
          <span className="num w-[23px] h-[23px] rounded-[4px] border flex items-center justify-center text-[11px] bg-sheet"
            style={{ borderColor: accent, color: accent }}>{i + 1}</span>
          <div>
            <p className="text-[15px] font-semibold">{t}</p>
            <p className="mt-1 text-[14px] leading-relaxed text-ink-2 max-w-[46ch]">{d}</p>
          </div>
        </motion.li>
      ))}
    </ol>
  )
}

function SessionLedger() {
  const llm = useStore((s) => s.llm)
  const events = useStore((s) => s.events)
  const runs = useStore((s) => s.runs)
  const { data: audit } = useData('/audit?limit=5000')
  const { data: use } = useData('/usage')
  const done = Object.values(runs).filter((r) => r.status === 'done').length
  const rows = [
    ['Runs completed', done],
    ['Model calls', fmtInt(llm.calls)],
    ['Tokens processed', fmtInt(llm.tokensIn + llm.tokensOut)],
    ['Events on the ledger', fmtInt(audit?.events?.length ?? events.length)],
    ['Chain check', audit?.chain ? (audit.chain.ok ? 'intact' : 'broken') : '—'],
    ['Model calls to date', use ? fmtInt(use.total.calls) : '—'],
    ['Energy cost to date', use ? usd(use.total.energy_usd) : '—'],
    ['Cloud-equivalent to date', use ? usd(use.total.cloud_usd) : '—'],
    ['Cloud bill', '$0.00'],
  ]
  return (
    <div>
      <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 border-t border-rule">
        {rows.map(([k, v]) => (
          <div key={k} className="flex items-baseline justify-between gap-4 py-4 border-b border-rule sm:pr-8">
            <dt className="text-[14px] text-ink-2">{k}</dt>
            <dd className={clsx('num text-[22px] font-medium', v === 'intact' && 'text-signal', v === 'broken' && 'text-fault')}>{v}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-4 text-[13px] text-ink-3">
        Read from the live event stream and the API’s hash-chained ledger: no seeded numbers. The model is local, so there is no cloud bill; energy is model time × machine power × electricity price, and cloud-equivalent prices the same tokens on a hosted model.
      </p>
    </div>
  )
}

// ---------------------------------------------------------------- page

export default function Landing() {
  const datasets = useStore((s) => s.datasets)
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)')
  const wide = useMediaQuery('(min-width: 1024px)')
  useLenis(!reduced)
  const [picked, setPicked] = useState(null)
  const fallback = datasets.find((d) => d.id === 'bgl' && d.analyzed) || datasets.find((d) => d.analyzed) || datasets[0]
  const ds = picked || fallback?.id || 'bgl'
  const { data: terrain } = useData(datasets.length ? `/datasets/${ds}/terrain` : null)
  const t = terrain?.rows ? terrain : null

  return (
    <div className="grain relative">
      <TopNav ds={ds} />
      <main className="relative z-[1]">
        {wide ? <PinnedStory ds={ds} setDs={setPicked} terrain={t} /> : <StackedStory ds={ds} setDs={setPicked} terrain={t} />}

        <section className="mx-auto max-w-[1440px] px-4 sm:px-8 py-24 sm:py-32">
          <Reveal className="max-w-[780px]">
            <SectionTitle kicker="LangGraph" title="The real graph, running live.">
              Agents never call each other directly. Each handoff passes through shared graph state and the event bus.
              The figure below is the live topology: it lights up as a real run moves through it.
            </SectionTitle>
          </Reveal>
          <Reveal delay={0.1} className="mt-10"><LiveGraph ds={ds} /></Reveal>
        </section>

        <section className="border-y border-rule bg-paper-2/60">
          <div className="mx-auto max-w-[1440px] px-4 sm:px-8 py-24 sm:py-32">
            <Reveal className="max-w-[780px]">
              <SectionTitle kicker="Datasets" title="Three real systems, one pipeline.">
                A cloud platform, a supercomputer and a distributed file system, from the public Loghub collection.
                Labels are joined only after detection, to score the agents. No detector or model ever sees them.
              </SectionTitle>
            </Reveal>
            <div className="mt-12"><Systems /></div>
          </div>
        </section>

        <section className="mx-auto max-w-[1440px] px-4 sm:px-8 py-24 sm:py-32 grid grid-cols-1 lg:grid-cols-12 gap-16">
          <div className="lg:col-span-4">
            <Reveal>
              <SectionTitle title="Trust is checked, not assumed.">
                A small local model can be wrong. So the system checks it with code, and keeps a human in control the whole way.
              </SectionTitle>
            </Reveal>
          </div>
          <div className="lg:col-span-4">
            <h3 className="text-[13px] font-semibold text-amber-ink">When the model is wrong</h3>
            <StepList steps={CHECKS} accent="var(--color-amber-ink)" />
          </div>
          <div className="lg:col-span-4">
            <h3 className="text-[13px] font-semibold text-signal">When a human steps in</h3>
            <StepList steps={HUMAN} accent="var(--color-signal)" />
          </div>
        </section>

        <section className="border-t border-rule">
          <div className="mx-auto max-w-[1440px] px-4 sm:px-8 py-24 sm:py-32 grid grid-cols-1 lg:grid-cols-12 gap-12">
            <Reveal className="lg:col-span-4">
              <SectionTitle title="This session, measured.">Straight from the event stream, updated live.</SectionTitle>
            </Reveal>
            <Reveal delay={0.1} className="lg:col-span-8"><SessionLedger /></Reveal>
          </div>
        </section>

        <section className="bg-ink text-paper">
          <div className="mx-auto max-w-[1440px] px-4 sm:px-8 py-24 sm:py-32">
            <Reveal>
              <h2 className="font-display text-[clamp(2.6rem,6vw,6rem)] leading-[0.95] font-semibold max-w-[15ch]">
                Find the failure before it finds you.
              </h2>
            </Reveal>
            <div className="mt-10 flex flex-wrap items-center gap-3">
              <a href={consoleHref(ds)} className="no-underline">
                <Button variant="signal" className="h-12 px-5 text-[15px]">Open the dashboard <ArrowRight size={17} /></Button>
              </a>
              <a href={consoleHref(ds, 'live')} className="no-underline">
                <Button variant="onInk" className="h-12 px-5 text-[15px]">
                  Run the agents live
                </Button>
              </a>
            </div>
          </div>
          <footer className="border-t border-paper/15">
            <div className="mx-auto max-w-[1440px] px-4 sm:px-8 py-8 flex flex-col md:flex-row md:items-center justify-between gap-4 text-[12.5px] text-paper/60">
              <span>LogPulse · predictive incident intelligence. LangGraph agents on a local Ollama model. Datasets from Loghub.</span>
              <a href={REPO} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-paper hover:underline">
                Source <ArrowUpRight size={13} />
              </a>
            </div>
          </footer>
        </section>
      </main>
    </div>
  )
}
