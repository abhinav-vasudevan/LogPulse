import { useEffect } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { Shell } from './components/Shell'
import { Empty } from './components/ui'
import { useRoute } from './lib/hooks'
import { useStore } from './store/useStore'
import Overview from './views/Overview'
import LiveRun from './views/LiveRun'
import Landing from './views/Landing'
import Analysis from './views/Analysis'
import Detect from './views/Detect'
import Evidence from './views/Evidence'
import Logs from './views/Logs'
import Anomalies from './views/Anomalies'
import Upload from './views/Upload'

const VIEWS = { overview: Overview, analysis: Analysis, live: LiveRun, detect: Detect, evidence: Evidence, logs: Logs,
  anomalies: Anomalies, templates: Evidence }

export default function App() {
  const { ds, view } = useRoute()
  const datasets = useStore((s) => s.datasets)
  const loadDatasets = useStore((s) => s.loadDatasets)
  const connect = useStore((s) => s.connect)

  useEffect(() => {
    loadDatasets()
    connect()
  }, [loadDatasets, connect])

  // the console scrolls from the top whenever you enter it
  useEffect(() => { window.scrollTo(0, 0) }, [ds, view])

  // no dataset in the URL: the home page
  if (!ds) return <Landing />
  const isNew = ds === 'new'
  const View = isNew ? Upload : (VIEWS[view] || Overview)
  return (
    <Shell ds={ds} view={isNew ? 'upload' : view}>
      {datasets.length === 0 ? (
        <Empty title="Backend not reachable">Start the API: .venv/Scripts/python -m uvicorn backend.main:app --port 8000</Empty>
      ) : (
        <AnimatePresence mode="wait" initial={false}>
          <motion.div key={`${ds}/${view}`} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}>
            <View ds={ds} />
          </motion.div>
        </AnimatePresence>
      )}
    </Shell>
  )
}
