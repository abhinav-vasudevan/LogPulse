import { useRef, useState } from 'react'
import clsx from 'clsx'
import { AlertCircle, FileText, Play, Trash2, Upload as UploadIcon } from 'lucide-react'
import { Button, Card, CardHead, Tag } from '../components/ui'
import { runDataset, uploadLogs } from '../lib/api'
import { fmtPct, go } from '../lib/hooks'
import { useStore } from '../store/useStore'

const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / (1024 * 1024)).toFixed(2)} MB`)
const isLogFile = (name) => /\.(log|txt)$/i.test(name)

export default function Upload() {
  const inputRef = useRef(null)
  const loadDatasets = useStore((s) => s.loadDatasets)
  const [files, setFiles] = useState([])
  const [dragOver, setDragOver] = useState(false)
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [error, setError] = useState(null)

  const addFiles = (incoming) => {
    setError(null)
    const list = Array.from(incoming || [])
    if (!list.length) return
    setFiles((prev) => [
      ...prev,
      ...list.map((f) => ({
        id: `${f.name}-${f.size}-${Math.random().toString(36).slice(2, 7)}`,
        file: f,
        valid: isLogFile(f.name) && f.size > 0,
        reason: !isLogFile(f.name) ? 'Only .log and .txt files are supported' : f.size === 0 ? 'File is empty' : null,
      })),
    ])
    if (!title && list[0]) setTitle(list[0].name.replace(/\.(log|txt)$/i, ''))
  }

  const removeFile = (id) => {
    setFiles((prev) => prev.filter((x) => x.id !== id))
    setError(null)
  }

  const hasInvalid = files.some((f) => !f.valid)
  const canSubmit = files.length > 0 && !hasInvalid && !busy

  const onSubmit = async (e) => {
    e.preventDefault()
    if (!canSubmit) return
    setError(null)
    setBusy(true)
    setStatus('Uploading and learning log format…')
    const fd = new FormData()
    for (const item of files) fd.append('files', item.file)
    fd.append('title', title.trim())
    fd.append('description', description.trim())

    try {
      const res = await uploadLogs(fd)
      setStatus('Starting agents…')
      await loadDatasets()
      await runDataset(res.dataset_id)
      go(res.dataset_id, 'live')
    } catch (err) {
      setError({ message: err.message, detail: err.detail || null })
      setBusy(false)
      setStatus('')
    }
  }

  return (
    <div className="flex flex-col gap-6 max-w-[960px]">
      <div>
        <p className="text-[12px] font-medium text-ink-3">New system</p>
        <h1 className="mt-1 font-display text-[clamp(1.9rem,3vw,2.6rem)] leading-none font-semibold">Upload a log</h1>
        <p className="mt-2 text-[13.5px] text-ink-2 max-w-[70ch]">
          Upload one or more <span className="num">.log</span> or <span className="num">.txt</span> files.
          The Scout learns the timestamp and message layout (checked on held-out lines), then runs the full agent pipeline.
        </p>
      </div>

      <form onSubmit={onSubmit} className="flex flex-col gap-6">
        <Card>
          <CardHead fig="Fig. 1" title="Log files"
            note="Plain-text .log or .txt files. Multiple files in one upload are analysed together." />
          <div className="p-5 flex flex-col gap-4">
            <div
              onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => { e.preventDefault(); setDragOver(false); addFiles(e.dataTransfer.files) }}
              onClick={() => inputRef.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') inputRef.current?.click() }}
              className={clsx(
                'graph-paper rounded-[8px] border-2 border-dashed px-6 py-10 text-center cursor-pointer transition-colors',
                dragOver ? 'border-signal bg-signal-wash' : 'border-rule-2 hover:border-ink/45',
              )}>
              <input ref={inputRef} type="file" multiple accept=".log,.txt" className="hidden"
                onChange={(e) => { addFiles(e.target.files); e.target.value = '' }} />
              <UploadIcon size={24} className="mx-auto text-signal mb-2" />
              <p className="text-[14px] font-medium text-ink">
                Drop <span className="num">.log</span> or <span className="num">.txt</span> files here, or{' '}
                <span className="text-signal underline">choose files</span>
              </p>
              <p className="mt-1 text-[12px] text-ink-3">Formats checked automatically: ISO/syslog/Apache timestamps, JSON-lines, or learned by the local model.</p>
            </div>

            {files.length > 0 && (
              <ul className="border border-rule rounded-[6px] divide-y divide-rule bg-sheet">
                {files.map((item) => (
                  <li key={item.id} className="px-4 py-2.5 flex items-center justify-between gap-3 text-[13px]">
                    <div className="min-w-0 flex items-center gap-2.5">
                      <FileText size={15} className="text-ink-3 flex-none" />
                      <div className="min-w-0">
                        <p className="font-medium truncate">{item.file.name}</p>
                        {item.reason && <p className="text-[11.5px] text-fault">{item.reason}</p>}
                      </div>
                    </div>
                    <div className="flex items-center gap-3 flex-none">
                      <span className="num text-[12px] text-ink-3">{fmtBytes(item.file.size)}</span>
                      <Tag tone={item.valid ? 'signal' : 'fault'}>{item.valid ? 'ready' : 'invalid'}</Tag>
                      <button type="button" onClick={() => removeFile(item.id)} disabled={busy}
                        className="p-1 text-ink-3 hover:text-fault disabled:opacity-40" title="Remove">
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}

            <div className="grid gap-4 sm:grid-cols-2 pt-1">
              <label className="flex flex-col gap-1 text-[12.5px]">
                <span className="font-medium text-ink">System name</span>
                <input type="text" value={title} onChange={(e) => setTitle(e.target.value)}
                  placeholder="e.g. Payments API"
                  className="h-9 px-3 rounded-[6px] border border-rule-2 bg-paper text-[13px] text-ink" />
              </label>
              <label className="flex flex-col gap-1 text-[12.5px]">
                <span className="font-medium text-ink">Note <span className="text-ink-3 font-normal">(optional)</span></span>
                <input type="text" value={description} onChange={(e) => setDescription(e.target.value)}
                  placeholder="Service or incident context"
                  className="h-9 px-3 rounded-[6px] border border-rule-2 bg-paper text-[13px] text-ink" />
              </label>
            </div>
          </div>
        </Card>

        {error && (
          <Card className="px-5 py-3.5 border-fault/40 bg-fault-wash text-[13px] text-fault flex flex-col gap-2">
            <p className="font-medium flex items-center gap-2"><AlertCircle size={15} /> {error.message}</p>
            {error.detail?.rate != null && (
              <p className="text-[12px] text-ink-2">
                Held-out parse rate: <span className="num font-semibold">{fmtPct(error.detail.rate)}</span>
                {error.detail.error && <> · {error.detail.error}</>}
              </p>
            )}
            {error.detail?.failures?.length > 0 && (
              <pre className="p-2.5 rounded-[6px] bg-ink text-[#d9f2ee] text-[11px] font-mono overflow-x-auto">
                {error.detail.failures.join('\n')}
              </pre>
            )}
          </Card>
        )}

        <div className="flex items-center justify-between gap-4">
          <span className="text-[12.5px] text-ink-3">{status}</span>
          <Button type="submit" variant="ink" disabled={!canSubmit} className="h-10 px-5">
            <Play size={15} /> {busy ? 'Preparing…' : 'Upload & run agents'}
          </Button>
        </div>
      </form>
    </div>
  )
}
