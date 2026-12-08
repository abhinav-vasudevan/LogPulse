import { useStore } from '../store/useStore'
import { useData } from './hooks'

// Dollars with enough digits to see a local model's cost move second by second.
export const money = (x) => {
  const v = x || 0
  if (v === 0) return '$0.00'
  return v < 0.01 ? `$${v.toFixed(6)}` : v < 1 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`
}

const kwhOf = (ms, watts) => (ms / 3.6e6) * (watts / 1000)

/**
 * The cost of running LogPulse, live:
 *   energy           machine working time x power x electricity price; ticks every second a run works
 *   cloud-equivalent the same tokens on a hosted model; grows with every token the model writes
 *   cloud bill       $0, the model is local
 * "run" is the current (or last) run on this dataset; "all" is every run to date, kept by the API
 * across restarts, plus whatever the current run has done so far.
 */
export function useLiveCost(ds) {
  const version = useStore((s) => s.usageVersion)
  const { data: all } = useData(`/usage?v=${version}`)
  const usage = useStore((s) => s.usage[ds])
  const work = useStore((s) => s.work[ds] || 0)
  const stream = useStore((s) => s.stream[ds])
  const running = useStore((s) => s.runs[ds]?.status === 'running')
  const waiting = useStore((s) => !!s.review[ds])
  const r = all?.rates || { watts: 65, kwh_price: 0.15, rate_in: 0.15, rate_out: 0.6 }

  const live = stream && !stream.done
  const liveIn = live ? stream.prompt_est || 0 : 0
  const liveOut = live ? stream.tokens_out || 0 : 0
  const tin = (usage?.tokensIn || 0) + liveIn
  const tout = (usage?.tokensOut || 0) + liveOut

  const runKwh = kwhOf(work, r.watts)
  const run = {
    work_ms: work,
    kwh: runKwh,
    energy: runKwh * r.kwh_price,
    cloud: (tin * r.rate_in + tout * r.rate_out) / 1e6,
    tokens: tin + tout,
  }
  // the API already counts this run's finished model calls on their own; swap them for the run's machine time
  const doneCallsEnergy = running ? kwhOf(usage?.ms || 0, r.watts) * r.kwh_price : 0
  const total = all?.total
  const allCost = total && {
    energy: total.energy_usd - doneCallsEnergy + (running ? run.energy : 0),
    kwh: total.energy_kwh - (running ? kwhOf(usage?.ms || 0, r.watts) : 0) + (running ? runKwh : 0),
    cloud: total.cloud_usd + (liveIn * r.rate_in + liveOut * r.rate_out) / 1e6,
    calls: total.calls,
    tokens: total.tokens_in + total.tokens_out + liveIn + liveOut,
    runs: total.runs + (running ? 1 : 0),
    since: all.since,
  }
  return { rates: r, run, all: allCost, ticking: running && !waiting, live }
}
