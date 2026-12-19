export type Project = { id: string; root: string; name: string; opened: boolean }
export type Info = { projects: Project[]; platform: string; version: string; objects: string[] }
export type TerminalSession = {
  id: string
  project: string
  pid: number
  name: string
  created: number
  attached: boolean
  shellState?: 'prompt' | 'running' | null
  bell: boolean
  exit: number | null
}
export type Place = 'right' | 'bottom' | 'main'
export type OpenFile = (path: string, object?: boolean, preview?: Project) => void
export type Source = { project: string; path: string; object?: boolean }
type Query = Record<string, string | boolean | number | null | undefined>
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}
export function url(path: string, q: Query = {}) {
  const params = new URLSearchParams()
  Object.entries(q).forEach(([k, v]) => {
    if (v != null) params.set(k, String(v))
  })
  return '/api/' + path + '?' + params.toString()
}
export async function api<T>(
  path: string,
  q: Query = {},
  body?: unknown,
  signal?: AbortSignal,
  method?: string,
): Promise<T> {
  const res = await fetch(url(path, q), {
    method: method ?? (body ? 'POST' : 'GET'),
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    signal,
  })
  if (!res.ok) {
    if (res.status === 401) window.dispatchEvent(new Event('unpaired'))
    const error = await res.json().catch(() => null)
    throw new ApiError(
      error?.error ||
        (
          {
            401: 'Sign in again',
            403: 'Access denied',
            409: 'File changed. Refresh to continue.',
          } as Record<number, string>
        )[res.status] ||
        'Unable to load this resource (' + res.status + ')',
      res.status,
    )
  }
  return res.status === 204 ? (undefined as T) : res.json()
}
export const basename = (path: string) => path.split('/').at(-1) || path
export const extension = (path: string) => basename(path).split('.').at(-1)!.toLowerCase()
export const imageExt = ['jpeg', 'jpg', 'gif', 'webp', 'avif', 'png']
export const videoExt = ['mp4', 'webm', 'mov', 'm4v', 'ogv']
export const audioExt = ['aac', 'mp3', 'ogg', 'wav', 'flac', 'm4a', 'opus']
export const isDataset = (name: string) => /\.(jsonl|ndjson)(\.(gz|zst|zstd))?$/i.test(name)
export const isMedia = (name: string) =>
  basename(name).includes('.') && [...imageExt, ...videoExt, ...audioExt].includes(extension(name))
export function relative(source: string, ref: string, root?: string) {
  if (
    !ref ||
    ref.includes('\0') ||
    ref.startsWith('//') ||
    (/^[a-z][a-z+.-]*:/i.test(ref) && !/^[a-z]:[\\/]/i.test(ref))
  )
    return
  const win = !!root && /^(?:\\\\|[a-z]:)/i.test(root)
  if (win) {
    ref = ref.replaceAll('\\', '/')
    root = root!.replace(/^\\\\\?\\/, '').replaceAll('\\', '/')
  }
  let parts = source.split('/').slice(0, -1)
  if (ref.startsWith('/') || /^[a-z]:\//i.test(ref)) {
    if (!root || !ref.startsWith(root + '/')) return
    parts = []
    ref = ref.slice(root.length + 1)
  }
  for (const p of ref.split('/')) {
    if (!p || p === '.') continue
    if (p === '..') {
      if (!parts.length) return
      parts.pop()
    } else parts.push(p)
  }
  return parts.join('/') || undefined
}
export function load<T>(k: string | null, def: T): T {
  if (k === null) return def
  try {
    const value = localStorage.getItem('od.1.' + k)
    return value === null ? def : JSON.parse(value)
  } catch {
    return def
  }
}
export function persist(k: string | null, v: unknown) {
  if (k === null) return
  try {
    localStorage.setItem('od.1.' + k, JSON.stringify(v))
  } catch {
    /* Private browsing may disable persistence. */
  }
}
export function bytes(n: number) {
  if (n < 1024) return n + ' B'
  const i = Math.min(4, Math.floor(Math.log2(n) / 10))
  return (n / 1024 ** i).toFixed(1) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][i]
}
export function message(e: unknown) {
  return e instanceof Error ? e.message : String(e)
}
export function nonce() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (v) =>
    v.toString(16).padStart(2, '0'),
  ).join('')
}

export type WorkspaceAction = { op: 'open'; path: string } | { op: 'select' | 'remove'; id: string }

export function updateWorkspaces(action: WorkspaceAction, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(12000)
  return api<Project[]>('workspaces', {}, action, signal ? AbortSignal.any([signal, timeout]) : timeout)
}

export function activeProject(projects: Project[], id: string) {
  return projects.find((p) => p.id === id && p.opened) ?? projects.find((p) => p.opened)
}
