import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import App from './App'
import { handleChunkLoadError, whenIdle } from './lib/lazyPage'
import { prefetchPrimaryPages, preloadRoute } from './pages/routePages'
// Shared by most pages; reached from the entry so it ships in the entry chunk (~1 KB gzip) instead
// of costing every page an extra request for a tiny chunk of its own.
import './components/word/ZhMeaningText'

import '@fontsource-variable/source-serif-4'
import '@fontsource-variable/source-sans-3'
import '@fontsource/ibm-plex-mono/400.css'
import '@fontsource/ibm-plex-mono/500.css'

import './styles/tokens.css'
import './styles/reset.css'
import './styles/base.css'
import './styles/layout.css'
import './styles/utilities.css'
import './styles/components.css'
import './styles/word.css'
import './styles/auth-shared.css'

// A redeploy invalidates old hashed chunk names a stale tab still references; reloading once
// picks up the new manifest. Background prefetches and offline failures never reload.
window.addEventListener('vite:preloadError', handleChunkLoadError)

const root = createRoot(document.getElementById('root')!)
let rendered = false
function renderApp() {
  if (rendered) return
  rendered = true
  root.render(
    <StrictMode>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </StrictMode>,
  )
}

// React 19 holds a lazily loaded page back for 300ms+ once the 加载中 fallback has shown, so the
// first render waits briefly for the visited page's chunk (fetched in parallel with this one's
// evaluation) instead. A slow or failed chunk falls back to the normal Suspense path.
preloadRoute(window.location.pathname).then(renderApp, renderApp)
window.setTimeout(renderApp, 800)
// Once the visited page and its data have had the network to themselves, warm the pages
// people move between so the first navigation does not wait a round trip.
const prefetchLater = () => window.setTimeout(() => whenIdle(prefetchPrimaryPages), 3000)
if (document.readyState === 'complete') prefetchLater()
else window.addEventListener('load', prefetchLater, { once: true })
