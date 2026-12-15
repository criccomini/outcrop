import { createContext, useContext } from 'react'

// DB paths can contain slashes. A known suffix normally selects a page.
// ?overview makes the entire path (including an empty one) the DB name.
const DB_PAGES = [
  'alerts',
  'activity',
  'lsm',
  'wal',
  'manifests',
  'compactions',
  'checkpoints',
  'garbage',
] as const

export interface DbRoute {
  /** DB path within the store ('' for both the root DB and store listing). */
  path: string
  /**
   * '' = overview; otherwise a DB_PAGES entry, or '{manifests|compactions}/diff'
   * or '{manifests|compactions}/id' for the two-level pages.
   */
  page: string
  /** A manifest or compactions version, or a compaction job ULID. */
  arg?: string
}

function splitDbSplat(splat: string): DbRoute {
  const segs = splat.split('/').filter(Boolean)
  // compactions/job/<ulid>
  if (
    segs.length >= 3 &&
    segs[segs.length - 3] === 'compactions' &&
    segs[segs.length - 2] === 'job' &&
    /^[0-9A-Z]{26}$/i.test(segs[segs.length - 1])
  ) {
    return {
      path: segs.slice(0, -3).join('/'),
      page: 'compactions/job',
      arg: segs[segs.length - 1],
    }
  }
  const parent = segs[segs.length - 2]
  if (segs.length >= 2 && (parent === 'manifests' || parent === 'compactions')) {
    const last = segs[segs.length - 1]
    if (last === 'diff') {
      return { path: segs.slice(0, -2).join('/'), page: `${parent}/diff` }
    }
    if (/^\d+$/.test(last)) {
      return { path: segs.slice(0, -2).join('/'), page: `${parent}/id`, arg: last }
    }
  }
  const last = segs[segs.length - 1]
  if (last !== undefined && (DB_PAGES as readonly string[]).includes(last)) {
    return { path: segs.slice(0, -1).join('/'), page: last }
  }
  return { path: segs.join('/'), page: '' }
}

// React Router replaces %2F with "/" again after decoding its splat, so
// "a%252Fwal" would select the WAL page for "a". Decode the raw path once.
export function dbSplat(pathname: string): string {
  const raw = pathname.split('/').slice(3).join('/') // skip /db/:store
  try {
    return decodeURIComponent(raw)
  } catch {
    // Leave malformed percent escapes in hand-written URLs as literal text.
    return raw
  }
}

export function parseDbRoute(store?: string, splat = '', params?: URLSearchParams) {
  const overview = params?.has('overview')
  const route: DbRoute = overview
    ? { path: splat.replace(/\/+$/, ''), page: '' }
    : splitDbSplat(splat)
  return {
    ...route,
    dbId: store && (overview || route.path || route.page) ? `${store}:${route.path}` : null,
    // Versions, jobs and diffs are DB-specific. Switch to the corresponding list.
    switchPath: route.page ? `/${route.page.split('/')[0]}` : '',
  }
}

export const DbIdContext = createContext('')

/** Fleet rows supply their own DB. Other queries use the current page's DB. */
export function useDbId(explicit?: string): string {
  const current = useContext(DbIdContext)
  return explicit ?? current
}

export function dbUrl(id: string, page = ''): string {
  const separator = id.indexOf(':')
  const store = id.slice(0, separator)
  const path = id.slice(separator + 1)
  const segments = [store, ...path.split('/')].filter(Boolean).map(encodeURIComponent)
  const base = `/db/${segments.join('/')}`
  if ((!page || page.startsWith('?')) && (!path || splitDbSplat(path).page)) {
    return `${base}?overview${page.replace(/^\?/, '&')}`
  }
  return base + page
}

export function dbLabel(path: string): string {
  return path || '(root)'
}

export function useDbPath(): (page: string) => string {
  const db = useDbId()
  return (page) => dbUrl(db, page)
}
