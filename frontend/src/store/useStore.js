import { create } from 'zustand'
import { api } from '../lib/api'

// The UI is a live projection of the backend event stream. Every event is
// folded through reduce(); nothing on screen is invented client-side.

const KEEP = 400

const ZERO = { calls: 0, tokensIn: 0, tokensOut: 0, ms: 0 }
const END_STATUS = { run_end: 'done', run_fail: 'failed', run_cancelled: 'stopped' }

function reduce(s, ev) {
  if (ev.type === 'heartbeat') return { heartbeat: ev }
  const ds = ev.dataset

  // the model writing, token by token: shown live, never kept in the feed.
  // A finished call stays on screen (done) so it can still be read; the next
  // call replaces it and gets a new seq.
  // live detection replay: its own slice, never in the ledger feed
  if (ev.type.startsWith('live_')) return reduceLive(s, ev)

  if (ev.type === 'llm_stream') {
    const prev = s.stream[ds]
    const seq = !prev ? 1 : prev.done ? prev.seq + 1 : prev.seq
    return { stream: { ...s.stream, [ds]: { ...ev, seq, done: false } } }
  }

  const events = [ev, ...s.events].slice(0, KEEP)
  const next = { events }

  if (ev.type === 'run_start') {
    next.runs = { ...s.runs, [ds]: { status: 'running', run_id: ev.run_id, started: ev.ts } }
    next.agents = { ...s.agents, [ds]: {} }
    next.usage = { ...s.usage, [ds]: ZERO }
    next.work = { ...s.work, [ds]: 0 }
    next.stream = { ...s.stream, [ds]: null }
    next.review = { ...s.review, [ds]: null }
  } else if (END_STATUS[ev.type]) {
    const status = END_STATUS[ev.type]
    next.runs = {
      ...s.runs,
      [ds]: { ...(s.runs[ds] || {}), status, error: ev.error, ms: ev.ms, finished: ev.ts },
    }
    // anything still marked running was interrupted
    const cur = s.agents[ds] || {}
    next.agents = {
      ...s.agents,
      [ds]: Object.fromEntries(Object.entries(cur).map(([k, a]) =>
        [k, a.status === 'running' ? { ...a, status: status === 'done' ? 'done' : status } : a])),
    }
    if (s.stream[ds]) next.stream = { ...s.stream, [ds]: { ...s.stream[ds], done: true } }
    next.dataVersion = s.dataVersion + 1
    next.review = { ...s.review, [ds]: null }
  }

  if (ev.type === 'review_request') {
    next.review = { ...s.review, [ds]: { run_id: ev.run_id, round: ev.round, actions: ev.actions, since: ev.ts } }
    next.dataVersion = s.dataVersion + 1   // advice.json was just written: refetch it
    const cur = (next.agents || s.agents)[ds] || {}
    next.agents = { ...s.agents, ...(next.agents || {}), [ds]: { ...cur, review: { ...(cur.review || {}), status: 'waiting', summary: ev.summary, ts: ev.ts } } }
  }
  // a decision on the saved advice (no run needed), or the Advisor's rethought version
  if (ev.type === 'advice_reviewed' || ev.type === 'advice_updated') next.dataVersion = s.dataVersion + 1
  if (ev.node === 'review' && ev.type === 'agent_end') {
    next.review = { ...s.review, [ds]: null }
  }

  if (ev.node && ds && ['agent_start', 'agent_end', 'agent_fail', 'llm_call', 'progress'].includes(ev.type)) {
    const key = ev.detector ? `${ev.node}:${ev.detector}` : ev.node
    const prev = s.agents[ds]?.[key] || {}
    const status = {
      agent_start: 'running', agent_end: 'done', agent_fail: 'failed',
      llm_call: prev.status || 'running', progress: 'running',
    }[ev.type]
    next.agents = {
      ...s.agents,
      ...(next.agents || {}),
      [ds]: {
        ...((next.agents || s.agents)[ds] || {}),
        [key]: { ...prev, status, summary: ev.summary ?? prev.summary, error: ev.error ?? prev.error,
                 ms: ev.ms ?? prev.ms, ts: ev.ts, done: ev.done, total: ev.total },
      },
    }
  }

  if (ev.node && ds && (ev.type === 'agent_end' || ev.type === 'agent_fail' || ev.type === 'llm_call')) {
    if (s.stream[ds]?.node === ev.node && !s.stream[ds].done) {
      next.stream = { ...s.stream, [ds]: { ...s.stream[ds], done: true } }
    }
  }

  if ((ev.type === 'llm_call' && ev.ok) || END_STATUS[ev.type]) next.usageVersion = s.usageVersion + 1 // refetch saved totals
  if (ev.type === 'llm_call' && ev.ok) {
    const u = s.usage[ds] || ZERO
    next.usage = {
      ...s.usage,
      [ds]: { calls: u.calls + 1, tokensIn: u.tokensIn + (ev.tokens_in || 0),
              tokensOut: u.tokensOut + (ev.tokens_out || 0), ms: u.ms + (ev.ms || 0) },
    }
    next.llm = {
      calls: s.llm.calls + 1,
      tokensIn: s.llm.tokensIn + (ev.tokens_in || 0),
      tokensOut: s.llm.tokensOut + (ev.tokens_out || 0),
      ms: s.llm.ms + (ev.ms || 0),
    }
  }
  return next
}

const LIVE_WINDOWS = 160
const liveQueue = []
const LIVE_ALERTS = 300

function reduceLive(s, ev) {
  const ds = ev.dataset
  const cur = s.live[ds]
  if (ev.type === 'live_start') {
    return { live: { ...s.live, [ds]: { ...ev, running: true, windows: [], alerts: [], lines: [], counts: {}, last: null, ops: null } } }
  }
  if (!cur || (ev.session && cur.session && ev.session !== cur.session)) return {}
  if (ev.type === 'live_window') {
    const lines = [...(ev.lines || []).map((l) => ({ ...l, w: ev.i })), ...cur.lines].slice(0, 60)
    const { lines: _drop, ops, counts, ...w } = ev
    return { live: { ...s.live, [ds]: { ...cur, windows: [...cur.windows, w].slice(-LIVE_WINDOWS), lines, counts, ops, last: w } } }
  }
  if (ev.type === 'live_alert') {
    const a = ev.alert
    const alerts = ev.new ? [a, ...cur.alerts].slice(0, LIVE_ALERTS) : cur.alerts.map((x) => (x.id === a.id ? a : x))
    return { live: { ...s.live, [ds]: { ...cur, alerts } } }
  }
  if (ev.type === 'live_end') return { live: { ...s.live, [ds]: { ...cur, running: false, reason: ev.reason } } }
  return {}
}

export const useStore = create((set, get) => ({
  connected: false,
  events: [],
  heartbeat: null,
  agents: {},
  runs: {},
  llm: ZERO,
  usage: {}, // per dataset, current run only
  stream: {}, // per dataset, the model's live output
  review: {}, // per dataset, a pending human review
  work: {}, // per dataset, ms the machine has worked on the current run (for the live energy cost)
  usageVersion: 0,
  live: {}, // per dataset, the live detection replay
  dataVersion: 0,
  datasets: [],
  health: null,

  async loadDatasets() {
    try {
      const [datasets, health] = await Promise.all([api('/datasets'), api('/health')])
      const runs = { ...get().runs }
      for (const d of datasets) if (d.run && !runs[d.id]) runs[d.id] = d.run
      set({ datasets, health, runs })
    } catch {
      set({ datasets: [], health: null })
    }
  },

  connect() {
    if (get()._ws) return
    // the machine's working clock: one tick a second for every run that is working (not waiting on a human)
    if (!get()._ticker) {
      set({ _ticker: setInterval(() => {
        const s = get()
        const busy = Object.entries(s.runs).filter(([ds, r]) => r.status === 'running' && !s.review[ds]).map(([ds]) => ds)
        if (!busy.length) return
        const work = { ...s.work }
        for (const ds of busy) work[ds] = (work[ds] || 0) + 1000
        set({ work })
      }, 1000) })
    }
    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws'
    const ws = new WebSocket(`${proto}://${window.location.host}/ws`)
    set({ _ws: ws })
    ws.onopen = () => set({ connected: true })
    ws.onmessage = (m) => {
      const ev = JSON.parse(m.data)
      if (ev.type === '__replay__') {
        let s = { ...get(), events: [] }
        for (const e of ev.events) s = { ...s, ...reduce(s, e) }
        set({ events: s.events, agents: s.agents, runs: s.runs, llm: s.llm, usage: s.usage, heartbeat: s.heartbeat, review: s.review })
        return
      }
      // live detection can send dozens of windows a second: apply them in one update per frame
      if (ev.type.startsWith('live_')) {
        liveQueue.push(ev)
        if (liveQueue.length === 1) {
          requestAnimationFrame(() => {
            const batch = liveQueue.splice(0)
            set((s) => {
              let live = s.live
              for (const e of batch) live = reduceLive({ ...s, live }, e).live || live
              return { live }
            })
          })
        }
        return
      }
      set((s) => reduce(s, ev))
      if (END_STATUS[ev.type] || ev.type === 'upload_complete' || ev.type === 'dataset_deleted') get().loadDatasets()
    }
    ws.onclose = () => {
      set({ connected: false, _ws: null })
      setTimeout(() => get().connect(), 1500)
    }
  },
}))
