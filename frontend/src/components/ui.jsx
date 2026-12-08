import { forwardRef } from 'react'
import clsx from 'clsx'

// The mark: a pen trace inside a dark square, like a recorder's window.
export function Mark({ size = 26 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <rect x="1" y="1" width="30" height="30" rx="7" fill="#1a1c1e" />
      <path d="M5 18h6l2.5-8 4 13 3-9 1.5 4H27" fill="none" stroke="#3fd0bf" strokeWidth="2.4"
        strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function Wordmark() {
  return (
    <span className="inline-flex items-center gap-2.5">
      <Mark />
      <span className="font-display text-[18px] font-semibold leading-none">
        Log<span className="text-signal">Pulse</span>
      </span>
    </span>
  )
}

export function Card({ as: Tag = 'section', className, children, ...rest }) {
  return <Tag className={clsx('card', className)} {...rest}>{children}</Tag>
}

// Card header: an optional figure tag set on the title's baseline.
export function CardHead({ fig, title, note, right, className }) {
  return (
    <header className={clsx('flex items-start justify-between gap-4 px-5 pt-4 pb-3 border-b border-rule', className)}>
      <div className="min-w-0">
        <h2 className="flex items-baseline gap-2.5 text-[15px] font-semibold leading-tight">
          {fig && <span className="num text-[11px] font-medium text-ink-3">{fig}</span>}
          <span>{title}</span>
        </h2>
        {note && <p className="mt-1 text-[12.5px] leading-snug text-ink-3 max-w-[72ch]">{note}</p>}
      </div>
      {right && <div className="flex-none flex items-center gap-2">{right}</div>}
    </header>
  )
}

const BUTTON = {
  ink: 'bg-ink text-paper hover:bg-[#2c2f33] shadow-[0_8px_16px_-10px_rgb(26_28_30/0.7)]',
  signal: 'bg-signal text-white hover:bg-[#0b6158] shadow-[0_8px_16px_-10px_rgb(14_116_105/0.7)]',
  danger: 'bg-fault text-white hover:bg-[#931a41] shadow-[0_8px_16px_-10px_rgb(176_32_78/0.8)]',
  line: 'bg-sheet text-ink border border-rule-2 hover:border-ink/45 hover:bg-white',
  quiet: 'text-ink-2 hover:text-ink hover:bg-ink/[0.05]',
  onInk: 'text-paper border border-paper/35 hover:bg-paper/10 hover:border-paper/60',
}
const SIZE = { sm: 'h-8 px-3 text-[12.5px] gap-1.5', md: 'h-10 px-4 text-[13.5px] gap-2' }

export const Button = forwardRef(function Button(
  { variant = 'line', size = 'md', className, children, type = 'button', ...rest }, ref,
) {
  return (
    <button ref={ref} type={type}
      className={clsx('inline-flex items-center justify-center rounded-[6px] font-medium whitespace-nowrap select-none',
        'transition-[background-color,border-color,color,transform] duration-150 ease-[var(--ease-settle)]',
        'active:translate-y-px disabled:opacity-50 disabled:pointer-events-none', BUTTON[variant], SIZE[size], className)}
      {...rest}>
      {children}
    </button>
  )
})

const TONE = {
  ink: 'text-ink-2 border-rule-2 bg-paper',
  signal: 'text-signal border-signal/30 bg-signal-wash',
  amber: 'text-amber-ink border-amber/40 bg-amber-wash',
  fault: 'text-fault border-fault/30 bg-fault-wash',
  truth: 'text-truth border-truth/30 bg-truth-wash',
}

export function Tag({ tone = 'ink', children, className, ...rest }) {
  return (
    <span className={clsx('inline-flex items-center gap-1 h-[22px] px-2 rounded-[4px] border text-[11px] font-medium whitespace-nowrap', TONE[tone], className)} {...rest}>
      {children}
    </span>
  )
}

// Any text with evidence ids in it: each id becomes a clickable citation.
const ID_RE = /\b(A-\d{4}|I-\d{3}|[TM]\d+)\b/g
export function Linked({ text, ds }) {
  if (!text) return null
  const parts = []
  let last = 0
  for (const m of text.matchAll(ID_RE)) {
    if (m.index > last) parts.push(text.slice(last, m.index))
    parts.push(<Cite key={m.index} id={m[0]} ds={ds} className="mx-0.5 align-baseline" />)
    last = m.index + m[0].length
  }
  parts.push(text.slice(last))
  return <>{parts}</>
}

export const SEVERITY_TONE = { high: 'fault', medium: 'amber', low: 'ink' }

// A citation chip: every evidence id in an AI statement becomes a link to its proof.
export function Cite({ id, ds, className }) {
  return (
    <a href={`#/${ds}/evidence?focus=${encodeURIComponent(id)}`} title={`Open the evidence for ${id}`}
      className={`num inline-flex items-center h-[20px] px-1.5 rounded-[4px] border border-signal/35 bg-signal-wash text-signal text-[10.5px] no-underline hover:border-signal hover:bg-signal/15 transition-colors ${className || ''}`}>
      {id}
    </a>
  )
}

export function Reading({ label, value, unit, tone, className }) {
  return (
    <div className={clsx('flex items-baseline justify-between gap-3', className)}>
      <span className="text-[12px] text-ink-3">{label}</span>
      <span className="num text-[13px] font-medium" style={tone ? { color: tone } : undefined}>
        {value}{unit && <span className="text-ink-3 text-[11px] ml-0.5">{unit}</span>}
      </span>
    </div>
  )
}

export function Empty({ title, children, action }) {
  return (
    <div className="flex flex-col items-center justify-center text-center gap-2 px-6 py-10">
      <svg width="64" height="28" viewBox="0 0 64 28" aria-hidden="true" className="mb-1 opacity-60">
        <path d="M2 14h16l4-9 6 18 5-12 3 3h26" fill="none" stroke="#1a1c1e" strokeWidth="1.5" strokeDasharray="3 3" />
      </svg>
      <p className="text-[13.5px] font-medium">{title}</p>
      {children && <p className="text-[12.5px] text-ink-3 max-w-[48ch] leading-relaxed">{children}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  )
}

export const STATUS_COLOR = {
  running: 'var(--color-signal)', done: 'var(--color-ink)', failed: 'var(--color-fault)',
  stopped: 'var(--color-amber)', idle: 'var(--color-ink-3)', waiting: 'var(--color-amber)',
}

export function Status({ status, label }) {
  const c = STATUS_COLOR[status] || 'var(--color-ink-3)'
  return (
    <span className="inline-flex items-center gap-1.5 text-[11.5px] font-medium" style={{ color: c }}>
      <span className={clsx('w-2 h-2 rounded-full flex-none', (status === 'running' || status === 'waiting') && 'pulse-dot')}
        style={{ background: status === 'idle' ? 'transparent' : c, border: `1.5px solid ${c}` }} />
      {label ?? status}
    </span>
  )
}
