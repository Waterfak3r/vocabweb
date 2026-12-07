import { useEffect } from 'react'
import seoContent from '../data/seoContent.json'

const BASE_TITLE = seoContent.site.name
const SITE_URL = seoContent.site.url.replace(/\/+$/, '')

type RouteSeo = {
  title: string
  description: string
  robots: string
  canonicalPath: string | null
}

const ROUTES: Record<string, RouteSeo> = seoContent.routes

function normalizeRoute(pathname: string): string {
  const clean = pathname.replace(/\/+$/, '') || '/'
  return clean.toLowerCase()
}

const DYNAMIC_MARKETPLACE_BOOK = /^\/marketplace\/[A-Za-z0-9_-]+$/i
const DYNAMIC_COLLAB_DETAIL = /^\/marketplace\/[A-Za-z0-9_-]+\/(?:contributions|revisions)\/[A-Za-z0-9_-]+$/i

function upsertMeta(attr: 'name' | 'property', key: string, content: string): void {
  let element = document.head.querySelector<HTMLMetaElement>(`meta[${attr}="${key}"]`)
  if (!element) {
    element = document.createElement('meta')
    element.setAttribute(attr, key)
    document.head.appendChild(element)
  }
  element.content = content
}

function syncCanonical(href: string | null): void {
  const existing = document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]')
  if (!href) {
    existing?.remove()
    return
  }
  if (existing) {
    existing.href = href
    return
  }
  const link = document.createElement('link')
  link.rel = 'canonical'
  link.href = href
  document.head.appendChild(link)
}

export function useDocumentTitle(pageTitle?: string): void {
  useEffect(() => {
    const rawCleanPath = window.location.pathname.replace(/\/+$/, '') || '/'
    const routePath = normalizeRoute(rawCleanPath)
    const routeSeo = ROUTES[routePath]
    const title = routePath === '/'
      ? ROUTES['/'].title
      : pageTitle
        ? `${pageTitle} · ${BASE_TITLE}`
        : BASE_TITLE

    document.title = title

    if (routeSeo) {
      upsertMeta('name', 'description', routeSeo.description)
      upsertMeta('name', 'robots', routeSeo.robots)
      const canonical = routeSeo.canonicalPath
        ? routeSeo.canonicalPath === '/' ? `${SITE_URL}/` : `${SITE_URL}${routeSeo.canonicalPath}`
        : null
      syncCanonical(canonical)
    } else if (pageTitle === '页面未找到') {
      upsertMeta('name', 'description', ROUTES['/404'].description)
      upsertMeta('name', 'robots', 'noindex, follow')
      syncCanonical(null)
    } else if (DYNAMIC_COLLAB_DETAIL.test(rawCleanPath)) {
      upsertMeta('name', 'description', ROUTES['/marketplace/contributions'].description)
      upsertMeta('name', 'robots', 'noindex, follow')
      syncCanonical(null)
    } else if (DYNAMIC_MARKETPLACE_BOOK.test(rawCleanPath)) {
      upsertMeta(
        'name',
        'description',
        pageTitle ? `${pageTitle} — WeVocab 共享单词本广场词书详情与词条预览。` : ROUTES['/marketplace'].description,
      )
      upsertMeta('name', 'robots', 'index, follow')
      syncCanonical(`${SITE_URL}${rawCleanPath}`)
    } else {
      upsertMeta('name', 'description', ROUTES['/'].description)
      upsertMeta('name', 'robots', 'index, follow')
      syncCanonical(null)
    }
  }, [pageTitle])
}
