import { useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  Search,
  ChartColumn,
  Dices,
  Filter,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  X,
  CornerDownLeft,
  ArrowDownToLine,
} from 'lucide-react'
import {
  api,
  bytes,
  extension,
  imageExt,
  load,
  persist,
  message,
  url,
  videoExt,
  type OpenFile,
  type Source,
} from './api'
import { Icon, ErrorNote, Loading } from './ui'
import { Fields, mediaIn } from './Fields'
type Row = { line: number; offset: number; raw: string; truncated: boolean; invalid: boolean }
type Cursor = { line: number; offset?: number; skip?: boolean }
type Page = {
  rows: Row[]
  size: number | null
  next: Cursor | null
  sequential: boolean
  total: number | null
  read: number
  version: string
}
type Progress = {
  lines: number
  bytes: number
  matches: number
  bad: number
  truncated: number
  done: boolean
  indexed: boolean
  cancelled: boolean
  error?: string
  rows: Row[]
}
type Location = { pages: Cursor[]; selected: number; version?: string }
const first: Location = { pages: [{ line: 1 }], selected: 0 }
function parsed(row: Row) {
  if (row.truncated || row.invalid) return null
  try {
    return JSON.parse(row.raw) as unknown
  } catch {
    return null
  }
}
function compact(v: unknown) {
  if (v === undefined) return '—'
  if (typeof v === 'object' && v) return Array.isArray(v) ? '[' + v.length + ']' : '{…}'
  return String(v).slice(0, 210)
}
function asFields(row: Row) {
  const v = parsed(row)
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : { value: row.raw }
}
function RowMedia({
  source,
  paths,
  open,
  visible,
}: {
  source: Source
  paths: string[]
  open: OpenFile
  visible: boolean
}) {
  const section = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!visible)
      section.current?.querySelectorAll('video,audio').forEach((el) => (el as HTMLMediaElement).pause())
  }, [visible])
  return (
    <div ref={section} className="record-media">
      {paths.map((path) => {
        const src = url('raw', { project: source.project, path })
        return imageExt.includes(extension(path)) ? (
          <button key={path} onClick={() => open(path)} title={path}>
            <img src={src} alt={path} loading="lazy" />
          </button>
        ) : videoExt.includes(extension(path)) ? (
          <video key={path} src={src} controls preload="metadata" />
        ) : (
          <audio key={path} src={src} controls preload="metadata" />
        )
      })}
    </div>
  )
}
export default function Dataset({
  source,
  root,
  open,
  visible,
}: {
  source: Source
  root: string
  open?: OpenFile
  visible: boolean
}) {
  const cache = open ? 'cursor.' + JSON.stringify(source) : null
  const [pos, setPos] = useState<Location>(() => load(cache, first))
  const [page, setPage] = useState<Page>()
  const [raw, setRaw] = useState(false),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false)
  const [refresh, bump] = useState(0),
    [search, find] = useState(''),
    [field, setField] = useState(''),
    [equals, setEquals] = useState('')
  const [filter, toggle] = useState(false),
    [go, setGo] = useState('')
  const [job, setJob] = useState(''),
    [progress, setProgress] = useState<Progress>(),
    [mode, setMode] = useState<'sample' | 'filter' | 'index'>()
  const [matchLine, setMatchLine] = useState(0)
  const viewport = useRef<HTMLDivElement>(null)
  const { project, path, object } = source
  const current = pos.pages.at(-1)!
  const version = useRef(pos.version)
  const launchId = useRef(0)
  useEffect(
    () => () => {
      launchId.current++
    },
    [],
  )
  const [notice, setNotice] = useState('')
  useEffect(() => {
    const c = new AbortController()
    setBusy(true)
    setError('')
    api<Page>(
      'records',
      { project, path, object, ...current, version: version.current },
      undefined,
      c.signal,
    )
      .then((r) => {
        if (c.signal.aborted) return
        version.current = r.version
        setPage(r)
        setPos((p) => ({
          ...p,
          version: r.version,
          selected: r.rows.some((x) => x.line === p.selected) ? p.selected : (r.rows[0]?.line ?? 0),
        }))
      })
      .catch((e) => {
        if (!c.signal.aborted) setError(message(e))
      })
      .finally(() => {
        if (!c.signal.aborted) setBusy(false)
      })
    return () => c.abort()
  }, [current, project, path, object, refresh])
  useEffect(() => {
    if (pos.version && !busy && page && page.version === pos.version) {
      const pages = pos.pages.slice(-128)
      const last = pages.at(-1)
      // Keep a byte cursor for deep jumps when an in-memory index is lost on Web restart.
      if (last && last.line === page.rows[0]?.line && last.offset == null)
        pages[pages.length - 1] = { ...last, offset: page.rows[0].offset }
      persist(cache, { ...pos, pages })
    }
  }, [cache, pos, busy, page])
  useEffect(() => {
    if (!visible || object || !page?.version) return
    const id = setInterval(() => {
      api('stat', { project, path, version: page.version }).catch(() =>
        setNotice('Source changed or is unavailable. Refresh to load the new version.'),
      )
    }, 6500)
    return () => clearInterval(id)
  }, [page?.version, project, path, object, visible])
  const results = mode && mode !== 'index' && progress?.done && !progress.cancelled && !progress.error
  const selected = results ? matchLine : pos.selected
  function selectRow(line: number) {
    if (results) setMatchLine(line)
    else setPos((p) => ({ ...p, selected: line }))
  }
  const rows = results ? progress.rows : (page?.rows ?? [])
  const items = useMemo(() => rows.map(asFields), [rows])
  const columns = useMemo(() => {
    const keys = Array.from(new Set(items.slice(0, 20).flatMap((o) => Object.keys(o))))
    const small = keys.filter((k) => items.some((o) => typeof o[k] !== 'object' && o[k] != null))
    const common = small.filter(
      (k) => items.filter((o) => o[k] !== undefined).length >= Math.min(2, items.length),
    )
    return (common.length >= 2 ? common : small.length ? small : keys).slice(0, 4)
  }, [items])
  const widths = columns
    .map((k) =>
      /^(id|index|split|type|label|score|status)$/i.test(k) && columns.length > 1
        ? 'minmax(65px,.36fr)'
        : 'minmax(115px,1fr)',
    )
    .join(' ')
  const grid = { gridTemplateColumns: '64px ' + widths, minWidth: 64 + columns.length * 95 }
  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => viewport.current,
    estimateSize: () => 29,
    overscan: 7,
  })
  const row = rows.find((r) => r.line === selected) ?? rows[0]
  const value = useMemo(() => (row ? parsed(row) : null), [row])
  const previews = useMemo(
    () => (object || !open ? [] : mediaIn(value, path, root)),
    [value, path, root, object, open],
  )
  useEffect(() => {
    if (!visible) return
    const i = rows.findIndex((r) => r.line === selected)
    if (i !== -1) virtual.scrollToIndex(i, { align: 'auto' })
  }, [visible, selected, rows, virtual])
  useEffect(() => {
    if (!job) return
    const controller = new AbortController()
    let timer = 0
    async function poll() {
      try {
        const r = await api<Progress>('scan', { id: job }, undefined, controller.signal)
        if (controller.signal.aborted) return
        setProgress(r)
        if (r.done) {
          setJob('')
          if (r.error) setError(r.error)
          setMatchLine(r.rows[0]?.line ?? 0)
        } else timer = window.setTimeout(poll, 420)
      } catch (e) {
        if (!controller.signal.aborted) {
          setError(message(e))
          setJob('')
        }
      }
    }
    void poll()
    return () => {
      clearTimeout(timer)
      controller.abort()
      void api('scan', { id: job }, undefined, undefined, 'DELETE').catch(() => {})
    }
  }, [job])
  async function scan(kind: 'sample' | 'filter' | 'index') {
    if (!page || job || busy) return
    if (kind === 'filter' && !search && !(filter && field)) {
      setMode(undefined)
      return
    }
    const ticket = ++launchId.current
    setError('')
    setMode(kind)
    setProgress(undefined)
    try {
      const { id } = await api<{ id: string }>(
        'scan',
        {},
        {
          ...source,
          version: page.version,
          search: kind === 'index' ? '' : search,
          field: kind === 'index' || !filter ? '' : field,
          equals,
          sample: kind === 'sample',
        },
      )
      if (ticket === launchId.current) setJob(id)
      else void api('scan', { id }, undefined, undefined, 'DELETE').catch(() => {})
    } catch (e) {
      if (ticket === launchId.current) setError(message(e))
    }
  }
  function reset() {
    launchId.current++
    version.current = undefined
    setPage(undefined)
    setProgress(undefined)
    setMode(undefined)
    setPos(first)
    setJob('')
    setNotice('')
    bump((v) => v + 1)
  }
  function change(pages: Cursor[]) {
    setMode(undefined)
    setPos({ pages: pages.slice(-128), version: page?.version, selected: 0 })
    viewport.current?.scrollTo(0, 0)
    setRaw(false)
  }
  const total =
    page?.total ?? (progress?.done && !progress.cancelled && !progress.error ? progress.lines : null)
  const run = (input: string) => {
    const n = Number(input)
    if (!Number.isSafeInteger(n) || n < 1 || (total != null && n > total)) {
      setError('Enter a valid physical line number.')
      return
    }
    if (page?.rows.some((r) => r.line === n)) {
      setMode(undefined)
      setPos((p) => ({ ...p, selected: n }))
      return
    }
    if (!progress?.indexed) {
      setError('Run Index & statistics before jumping outside this page.')
      return
    }
    change([...pos.pages, { line: n }])
  }
  if (!page && busy) return <Loading />
  return (
    <div className="dataset">
      <div className="tools">
        <form
          className="record-search"
          onSubmit={(e) => {
            e.preventDefault()
            void scan('filter')
          }}
        >
          <Search />
          <input
            aria-label="Search records"
            type="search"
            placeholder="Search records"
            value={search}
            onChange={(e) => find(e.target.value)}
          />
          {search && (
            <Icon label="Search full dataset" type="submit">
              <CornerDownLeft />
            </Icon>
          )}
        </form>
        <Icon label="Filter by field" aria-pressed={filter} onClick={() => toggle(!filter)}>
          <Filter />
        </Icon>
        <Icon
          label="Sample one matching record"
          disabled={!!job || !page}
          onClick={() => scan('sample')}
        >
          <Dices />
        </Icon>
        <Icon label="Index & statistics" disabled={!!job || !page} onClick={() => scan('index')}>
          <ChartColumn />
        </Icon>
        <div className="flex" />
        <Icon label="Refresh dataset" onClick={reset}>
          <RefreshCw />
        </Icon>
      </div>
      {filter && (
        <form
          className="tools filters"
          onSubmit={(e) => {
            e.preventDefault()
            void scan('filter')
          }}
        >
          <input
            placeholder="Field · e.g. meta.label"
            aria-label="Field"
            value={field}
            onChange={(e) => setField(e.target.value)}
          />
          =
          <input
            placeholder="Value"
            aria-label="Value"
            value={equals}
            onChange={(e) => setEquals(e.target.value)}
          />
          <button className="primary" disabled={!!job}>
            Apply
          </button>
        </form>
      )}
      {error && <ErrorNote text={error} close={() => setError('')} retry={reset} />}
      {notice && <div className="note">{notice}</div>}
      {page?.sequential && (
        <div className="note">Sequential stream · jumping or paging may reread earlier bytes.</div>
      )}
      {(job || (progress && mode)) && (
        <div className="note">
          <span>
            {mode === 'sample' ? 'Random sample' : mode === 'filter' ? 'Search' : 'Index'} ·{' '}
            {job
              ? 'Scanning… '
              : progress?.cancelled
                ? 'Cancelled · '
                : progress?.error
                  ? 'Incomplete · '
                  : ''}
            {progress &&
              [
                progress.lines.toLocaleString() + (progress.lines === 1 ? ' line' : ' lines'),
                bytes(progress.bytes),
                progress.matches.toLocaleString() + (progress.matches === 1 ? ' match' : ' matches'),
                progress.bad + ' invalid',
                progress.truncated ? progress.truncated + ' oversized · excluded from filters' : '',
                results && mode === 'filter' ? 'showing first ' + rows.length : '',
              ]
                .filter(Boolean)
                .join(' · ')}
          </span>
          {job ? (
            <button onClick={() => api('scan', { id: job }, undefined, undefined, 'DELETE')}>
              Cancel
            </button>
          ) : (
            <Icon label="Back to page" onClick={() => setMode(undefined)}>
              <X />
            </Icon>
          )}
        </div>
      )}
      {page && (
        <>
          <div
            className="record-table"
            ref={viewport}
            tabIndex={0}
            aria-label="Records"
            onKeyDown={(e) => {
              if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
              e.preventDefault()
              const entry = rows[rows.indexOf(row) + (e.key === 'ArrowDown' ? 1 : -1)]
              if (entry) selectRow(entry.line)
            }}
          >
            <div className="record-head" style={grid}>
              <span>#</span>
              {columns.map((k) => (
                <span key={k}>{k}</span>
              ))}
            </div>
            <div
              style={{ height: virtual.getTotalSize(), minWidth: grid.minWidth, position: 'relative' }}
            >
              {virtual.getVirtualItems().map(({ index: i, start }) => {
                const r = rows[i]
                return (
                  <button
                    key={r.line}
                    className={'record-line ' + (r === row ? 'selected' : '')}
                    style={{ ...grid, transform: 'translateY(' + start + 'px)' }}
                    onClick={() => {
                      selectRow(r.line)
                      setRaw(false)
                    }}
                  >
                    <span>{r.line}</span>
                    {columns.map((k, j) => (
                      <span key={k}>
                        {!j && r.invalid
                          ? 'Invalid JSON'
                          : !j && r.truncated
                            ? 'Large record'
                            : compact(items[i][k])}
                      </span>
                    ))}
                  </button>
                )
              })}
            </div>
            {!rows.length && (
              <p className="subtle">
                {page.next?.skip
                  ? 'Continuing a large record'
                  : results
                    ? 'No matching records'
                    : 'No records on this page'}
              </p>
            )}
          </div>
          <div className="pager">
            <form
              onSubmit={(e) => {
                e.preventDefault()
                run(go)
              }}
            >
              <ArrowDownToLine />
              <input
                type="number"
                min={1}
                aria-label="Jump to line"
                value={go}
                placeholder="Go to line"
                onChange={(e) => setGo(e.target.value)}
              />
            </form>
            <span className="flex" />
            <span title={bytes(page.read) + ' read'}>
              {busy
                ? 'Loading…'
                : rows.length
                  ? rows[0].line +
                    '–' +
                    rows.at(-1)?.line +
                    (total != null ? ' of ' + total : ' · ' + bytes(page.read) + ' read')
                  : ''}
            </span>
            <Icon
              label="Previous page"
              disabled={busy || pos.pages.length < 2 || !!job || !!results}
              onClick={() => change(pos.pages.slice(0, -1))}
            >
              <ChevronLeft />
            </Icon>
            <Icon
              label="Next page"
              disabled={busy || !page.next || !!job || !!results}
              onClick={() => page.next && change([...pos.pages, page.next])}
            >
              <ChevronRight />
            </Icon>
          </div>
          {row && (
            <div className="record-detail" key={row.line}>
              <h2>Record {row.line}</h2>
              <div className="modes">
                <button aria-pressed={!raw} onClick={() => setRaw(false)}>
                  Fields
                </button>
                <button aria-pressed={raw} onClick={() => setRaw(true)}>
                  Raw
                </button>
              </div>
              {(row.invalid || row.truncated) && (
                <div className="note">
                  {row.truncated
                    ? 'Large record · preview of the first 128 KiB only'
                    : 'Invalid JSON · original text shown'}
                </div>
              )}
              {raw || row.invalid || row.truncated ? (
                <pre>{row.raw}</pre>
              ) : (
                <>
                  <Fields value={value} source={path} root={root} open={object ? undefined : open} />
                  {open && <RowMedia source={source} paths={previews} open={open} visible={visible} />}
                </>
              )}
            </div>
          )}
        </>
      )}
    </div>
  )
}
