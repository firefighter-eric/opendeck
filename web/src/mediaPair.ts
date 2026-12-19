import { extension, imageExt, videoExt } from './api'

export function kind(path: string) {
  if (!path.split('/').at(-1)?.includes('.')) return
  const ext = extension(path)
  if (imageExt.includes(ext)) return 'image'
  if (videoExt.includes(ext)) return 'video'
}
export function compatible(first: string, next: string) {
  if (!next || first === next || !kind(first) || kind(first) !== kind(next)) return false
  return (
    !/^(?:[a-z]:|\/)/i.test(next) &&
    !next.includes('\\') &&
    next.split('/').every((p) => !!p && p !== '.' && p !== '..')
  )
}
export function candidates(first: string, opened: string[], siblings: string[]) {
  return Array.from(new Set([...opened, ...siblings])).filter((p) => compatible(first, p))
}
export function commonDuration(a: number, b: number) {
  return Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0 ? Math.min(a, b) : 0
}
