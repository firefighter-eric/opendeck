export type LocationHint = { line?: number; time?: number }
export type ReferenceAction = (location: LocationHint) => void
export type TerminalInput = { sessionId: string; paste: (text: string) => boolean }

export function timecode(time: number) {
  const millis = Math.max(0, Math.round(time * 1000))
  const part = (n: number) => String(n).padStart(2, '0')
  return (
    [
      part(Math.floor(millis / 3600000)),
      part(Math.floor(millis / 60000) % 60),
      part(Math.floor(millis / 1000) % 60),
    ].join(':') +
    '.' +
    String(millis % 1000).padStart(3, '0')
  )
}

export function describeReference(root: string, path: string, object: boolean, at: LocationHint) {
  const windows = /^(?:[a-z]:[\\/]|\\\\)/i.test(root)
  const separator = windows ? '\\' : '/'
  const hostPath =
    root.replace(windows ? /[\\/]+$/ : /\/+$/, '') + separator + path.split('/').join(separator)
  const alias = object ? 'Object ' + JSON.stringify(path) : JSON.stringify(hostPath)
  const position = at.line
    ? ' · line ' + at.line
    : at.time !== undefined && Number.isFinite(at.time)
      ? ' · ' + timecode(at.time)
      : ''
  return alias + position
}

// Never send a line delimiter, terminal escape, or bracketed-paste terminator
// originating from the file name or an editable draft.
export function terminalLine(text: string) {
  return text.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim()
}
