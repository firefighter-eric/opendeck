import type { IBuffer } from '@xterm/xterm'

export function fileURI(raw: string) {
  try {
    const uri = new URL(raw)
    if (uri.protocol === 'file:' && (!uri.hostname || uri.hostname === 'localhost')) {
      return decodeURIComponent(uri.pathname)
    }
  } catch {
    // Malformed escape sequences cannot describe a host path.
  }
}

export function findPaths(line: string) {
  const trimmed = line.trim()
  // A path printed on a line by itself may contain unquoted spaces.
  if (
    /^(?:~?\/|\.\.?\/)[^"'\x60\n]*\.[\w-]{1,16}$/u.test(trimmed) &&
    !/\s(?:~?\/|\.\.?\/)/u.test(trimmed) &&
    !trimmed.startsWith('//')
  ) {
    return [{ path: trimmed, index: line.indexOf(trimmed), length: trimmed.length }]
  }
  const results = []
  const pattern =
    /(?:^|[\s=([{<:,])(?:(["'\x60])([^"'\x60\n]+)\1|((?:[^\s:'"\x60<>()[\]{}|,;=]|\\ )+))(?=[:\s,;)}\]'"\x60>]|$)/gu
  for (const hit of line.matchAll(pattern)) {
    const raw = hit[2] ?? hit[3]
    if (!raw || raw.startsWith('//') || raw.includes('://')) continue
    if (!/\.[\w-]{1,16}$/u.test(raw) && !/^(?:~?\/|\.\.?\/).+[^/]$/u.test(raw)) continue
    const index = hit.index! + hit[0].indexOf(raw)
    results.push({ path: hit[2] ? raw : raw.replaceAll('\\ ', ' '), index, length: raw.length })
  }
  return results
}

// xterm supplies a physical row. Recover the bounded logical line and map
// UTF-16 match offsets back to one-based cells (including double-width text).
export function terminalLinks(buffer: Pick<IBuffer, 'getLine'>, y: number, cols: number) {
  let start = y - 1
  while (start > 0 && buffer.getLine(start)?.isWrapped) {
    if (y - start > 64) return []
    start--
  }
  let text = ''
  const cells: { x: number; y: number; width: number }[] = []
  for (let row = start; row < start + 64; row++) {
    const line = buffer.getLine(row)
    if (!line) return []
    const wrapped = buffer.getLine(row + 1)?.isWrapped
    for (let x = 0; x < Math.min(line.length, cols); x++) {
      const cell = line.getCell(x)
      if (!cell || !cell.getWidth()) continue
      if (wrapped && x === cols - 1 && !cell.getChars()) continue
      const chars = cell.getChars() || ' '
      for (let j = 0; j < chars.length; j++) cells.push({ x: x + 1, y: row + 1, width: cell.getWidth() })
      text += chars
    }
    if (!wrapped) break
    if (row === start + 63) return []
  }
  return findPaths(text).flatMap(({ path, index, length }) => {
    const first = cells[index],
      last = cells[index + length - 1]
    if (y < first.y || y > last.y) return []
    return [
      {
        path,
        range: { start: { x: first.x, y: first.y }, end: { x: last.x + last.width - 1, y: last.y } },
      },
    ]
  })
}
