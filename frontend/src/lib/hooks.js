import { useEffect, useState, useSyncExternalStore } from 'react'
import { api } from './api'
import { useStore } from '../store/useStore'

// ---- hash router: #/<dataset>/<view>?<query>
function readHash() {
  const raw = window.location.hash.replace(/^#\/?/, '')
  const [path, query = ''] = raw.split('?')
  const [ds, view] = path.split('/')
  return { ds: ds || null, view: view || 'overview', query: Object.fromEntries(new URLSearchParams(query)) }
}

const subscribe = (cb) => {
  window.addEventListener('hashchange', cb)
  return () => window.removeEventListener('hashchange', cb)
}

let last = null
let lastRaw = null
function snapshot() {
  if (window.location.hash !== lastRaw) {
    lastRaw = window.location.hash
    last = readHash()
  }
  return last
}

export const useRoute = () => useSyncExternalStore(subscribe, snapshot)

export function go(ds, view = 'overview', query) {
  const q = query ? `?${new URLSearchParams(query)}` : ''
  window.location.hash = `#/${ds}/${view}${q}`
}

// ---- data: fetch once per dataset, refetch when a run on that dataset finishes
export function useData(path, deps = []) {
  const [state, setState] = useState({ data: null, error: null, loading: true })
  const version = useStore((s) => s.dataVersion)
  useEffect(() => {
    if (!path) return undefined
    let alive = true
    setState((s) => ({ ...s, loading: true }))
    api(path)
      .then((data) => alive && setState({ data, error: null, loading: false }))
      .catch((error) => alive && setState({ data: null, error, loading: false }))
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, version, ...deps])
  return state
}

// ---- formatting (real values only; missing reads as an em dash)
export const fmtInt = (n) => (n == null ? '—' : Number(n).toLocaleString('en-US'))
export const fmtPct = (x, d = 0) => (x == null ? '—' : `${(x * 100).toFixed(d)}%`)
export const fmtNum = (x, d = 2) => {
  if (x == null) return '—'
  const a = Math.abs(x)
  if (a >= 1000) return Math.round(x).toLocaleString('en-US')
  if (a >= 10) return x.toFixed(1).replace(/\.0$/, '')
  return x.toFixed(d).replace(/\.?0+$/, '')
}
export const fmtMs = (ms) => (ms == null ? '—' : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} s`)
// full timestamps everywhere: log time as written in the log, to the second (or millisecond)
export const stamp = (iso, ms = false) => (iso ? iso.replace('T', ' ').slice(0, ms ? 23 : 19) : '—')
export const dur = (s) => {
  if (s == null) return '—'
  if (s < 60) return `${Math.round(s)} s`
  if (s < 3600) return `${Math.round(s / 60)} min`
  const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60)
  return s < 86400 ? `${h} h${m ? ` ${m} min` : ''}` : `${(s / 86400).toFixed(1)} days`
}
export function fmtTime(iso, withDate = true) {
  if (!iso) return '—'
  const d = new Date(iso)
  const t = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  if (!withDate) return t
  return `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })} ${t}`
}
