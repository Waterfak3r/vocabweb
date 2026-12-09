import { matchPath } from 'react-router'
import { lazyPage, type LazyPage } from '../lib/lazyPage'

// Route-level code splitting keeps the entry chunk to the shell + the page actually visited.
export const HomePage = lazyPage(() => import('./HomePage').then((m) => m.HomePage))
export const MarketplacePage = lazyPage(() => import('./MarketplacePage').then((m) => m.MarketplacePage))
export const MarketplaceDetailPage = lazyPage(() => import('./MarketplaceDetailPage').then((m) => m.MarketplaceDetailPage))
export const ContributionsInboxPage = lazyPage(() => import('./ContributionsInboxPage').then((m) => m.ContributionsInboxPage))
export const ContributionDetailPage = lazyPage(() => import('./ContributionDetailPage').then((m) => m.ContributionDetailPage))
export const RevisionDetailPage = lazyPage(() => import('./RevisionDetailPage').then((m) => m.RevisionDetailPage))
export const WordbookPage = lazyPage(() => import('./WordbookPage').then((m) => m.WordbookPage))
export const MessagesPage = lazyPage(() => import('./MessagesPage').then((m) => m.MessagesPage))
export const AccountPage = lazyPage(() => import('./AccountPage').then((m) => m.AccountPage))
export const SourcesPage = lazyPage(() => import('./SourcesPage').then((m) => m.SourcesPage))
export const PrivacyPage = lazyPage(() => import('./PrivacyPage').then((m) => m.PrivacyPage))
export const NotFoundPage = lazyPage(() => import('./NotFoundPage').then((m) => m.NotFoundPage))

/** Mirrors the <Routes> table in App.tsx (most specific first) for preloading by URL. */
const ROUTE_PAGES: Array<[string, LazyPage]> = [
  ['/', HomePage],
  ['/marketplace', MarketplacePage],
  ['/marketplace/contributions', ContributionsInboxPage],
  ['/marketplace/:id/contributions/:contributionId', ContributionDetailPage],
  ['/marketplace/:id/revisions/:revisionId', RevisionDetailPage],
  ['/marketplace/:id', MarketplaceDetailPage],
  ['/wordbook', WordbookPage],
  ['/flashcards', WordbookPage],
  ['/dictation', WordbookPage],
  ['/messages', MessagesPage],
  ['/account', AccountPage],
  ['/sources', SourcesPage],
  ['/privacy', PrivacyPage],
]

export function pageForPath(pathname: string): LazyPage {
  return ROUTE_PAGES.find(([pattern]) => matchPath(pattern, pathname))?.[1] ?? NotFoundPage
}

/** Fetches the page chunk for a URL; failures surface later through the route's own error boundary. */
export function preloadRoute(pathname: string): Promise<void> {
  return pageForPath(pathname).preload()
}

/** The pages most visits move between; small chunks (~50KB gzip together). */
export function prefetchPrimaryPages() {
  for (const page of [WordbookPage, HomePage, MarketplacePage]) void page.preload({ background: true }).catch(() => undefined)
}
