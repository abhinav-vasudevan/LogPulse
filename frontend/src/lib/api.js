// Thin fetch wrapper: errors surface as real exceptions with the server's message.
// A structured error (e.g. a failed format check) keeps its details on err.detail.
async function check(res) {
  if (res.ok) return res.json()
  let detail = res.statusText
  try {
    detail = (await res.json()).detail ?? detail
  } catch {
    /* body was not JSON */
  }
  if (detail && typeof detail === 'object') {
    const err = new Error(detail.message || JSON.stringify(detail))
    err.detail = detail
    throw err
  }
  throw new Error(`${res.status}: ${detail}`)
}

export async function api(path, opts = {}) {
  return check(await fetch(`/api${path}`, { headers: { 'Content-Type': 'application/json' }, ...opts }))
}

// multipart: no JSON content type, the browser sets the form boundary
export async function uploadLogs(formData) {
  return check(await fetch('/api/datasets/upload', { method: 'POST', body: formData }))
}

export const deleteDataset = (ds, force = false) =>
  api(`/datasets/${ds}?force=${force ? 'true' : 'false'}`, { method: 'DELETE' })
export const runDataset = (ds) => api(`/datasets/${ds}/run`, { method: 'POST' })
export const stopDataset = (ds) => api(`/datasets/${ds}/stop`, { method: 'POST' })
export const submitReview = (ds, approve, note) =>
  api(`/datasets/${ds}/review`, { method: 'POST', body: JSON.stringify({ approve, note }) })
export const liveStart = (ds, start, speed) => api(`/datasets/${ds}/live/start?start=${start}&speed=${speed}`, { method: 'POST' })
export const liveStop = (ds) => api(`/datasets/${ds}/live/stop`, { method: 'POST' })
export const liveSpeed = (ds, speed) => api(`/datasets/${ds}/live/speed?speed=${speed}`, { method: 'POST' })
