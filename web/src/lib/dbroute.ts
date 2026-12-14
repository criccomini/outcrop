import { createContext, useContext } from 'react'

// DB paths can contain slashes. Only known pages at the end of the path
// are reserved, so a DB name ending in one of them is ambiguous.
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
  /** DB path within the store ('' on the store-listing page). */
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

export function parseDbRoute(store?: string, splat = '') {
  const route = splitDbSplat(splat)
  return {
    ...route,
    dbId: store && route.path ? `${store}:${route.path}` : null,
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
  const path = id.replace(':', '/').split('/').map(encodeURIComponent).join('/')
  return `/db/${path}${page}`
}

export function useDbPath(): (page: string) => string {
  const db = useDbId()
  return (page) => dbUrl(db, page)
}
