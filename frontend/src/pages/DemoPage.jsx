import DashboardPage from './DashboardPage'
import { useDemoAnalysis } from '../hooks/useDemoAnalysis'

/** The dashboard UI driven by the static sample profile — no login, no API. */
export default function DemoPage() {
  return (
    <DashboardPage
      useData={useDemoAnalysis}
      loadingTitle="Loading the sample profile…"
      loadingHint=""
    />
  )
}
