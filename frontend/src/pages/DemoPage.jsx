import { useLocation } from 'react-router-dom'
import DashboardPage from './DashboardPage'
import { useDemoAnalysis } from '../hooks/useDemoAnalysis'
import { useBrowserEngineDemo } from '../hooks/useBrowserEngineDemo'

/**
 * The dashboard UI driven by the static sample profile — no login, no API.
 * `?engine=browser` recomputes the sample in a Web Worker (taste-engine preview).
 */
export default function DemoPage() {
  const inBrowser = new URLSearchParams(useLocation().search).get('engine') === 'browser'

  return (
    <DashboardPage
      // Remount when switching data sources: they are different hooks
      key={inBrowser ? 'browser' : 'static'}
      useData={inBrowser ? useBrowserEngineDemo : useDemoAnalysis}
      loadingTitle={inBrowser ? 'Computing the sample profile in your browser…' : 'Loading the sample profile…'}
      loadingHint=""
    />
  )
}
