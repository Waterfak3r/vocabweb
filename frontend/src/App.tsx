import { Component, type ReactNode } from 'react'
import { Navigate, Route, Routes } from 'react-router'
import { AppShell } from './components/layout/AppShell'
import {
  AccountPage,
  ContributionDetailPage,
  ContributionsInboxPage,
  HomePage,
  MarketplaceDetailPage,
  MarketplacePage,
  MessagesPage,
  NotFoundPage,
  PrivacyPage,
  RevisionDetailPage,
  SourcesPage,
  WordbookPage,
} from './pages/routePages'

type ChunkErrorBoundaryState = { failed: boolean }

/** A failed lazy-chunk load (redeploy, flaky network) must not blank the app. */
class ChunkErrorBoundary extends Component<{ children: ReactNode }, ChunkErrorBoundaryState> {
  state: ChunkErrorBoundaryState = { failed: false }

  static getDerivedStateFromError(): ChunkErrorBoundaryState {
    return { failed: true }
  }

  render() {
    if (this.state.failed) {
      return (
        <div className="page-loading" role="alert">
          <p>页面加载失败，请重试。</p>
          <button type="button" onClick={() => window.location.reload()}>
            重新加载
          </button>
        </div>
      )
    }
    return this.props.children
  }
}

function App() {
  return (
    <ChunkErrorBoundary>
      <Routes>
        <Route element={<AppShell />}>
          <Route index element={<HomePage />} />
          <Route path="marketplace" element={<MarketplacePage />} />
          <Route path="marketplace/contributions" element={<ContributionsInboxPage />} />
          <Route path="marketplace/:id/contributions/:contributionId" element={<ContributionDetailPage />} />
          <Route path="marketplace/:id/revisions/:revisionId" element={<RevisionDetailPage />} />
          <Route path="marketplace/:id" element={<MarketplaceDetailPage />} />
          <Route path="wordbook" element={<WordbookPage />} />
          <Route path="messages" element={<MessagesPage />} />
          <Route path="account" element={<AccountPage />} />
          <Route path="sources" element={<SourcesPage />} />
          <Route path="privacy" element={<PrivacyPage />} />
          <Route path="flashcards" element={<Navigate to="/wordbook?mode=flashcards" replace />} />
          <Route path="dictation" element={<Navigate to="/wordbook?mode=dictation" replace />} />
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Routes>
    </ChunkErrorBoundary>
  )
}

export default App
