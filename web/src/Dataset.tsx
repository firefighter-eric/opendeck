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
  Columns3,
  Plus,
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
import { ReferenceButton } from './ReferenceDialog'
import type { ReferenceAction } from './reference'
import { Fields, mediaIn } from './Fields'
import { fieldAt, columnNames, validateFilters, type Condition } from './recordTools'

const emptyCondition: Condition = { field: '', op: 'eq', value: '' }
type MatchPage = { page: number; first: number; rows: Row[] }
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
  pages: number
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
  reference,
  source,
  root,
  open,
  visible,
}: {
  source: Source
  root: string
  reference: ReferenceAction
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
    [conditions, setConditions] = useState<Condition[]>([emptyCondition])
  const columnKey = cache && 'columns.' + cache
  const [custom, setCustom] = useState<string[]>(() => load(columnKey, []))
  const [columnInput, setColumnInput] = useState(custom.join(', '))
  const [panel, showPanel] = useState<'columns' | 'filter' | 'sample'>()
  const [sampleCount, setSampleCount] = useState('10')
  const [applied, setApplied] = useState('')
  const [resultId, setResultId] = useState('')
  const [slice, setSlice] = useState<MatchPage>()
  const [paging, setPaging] = useState(false)
  const pageRequest = useRef<AbortController | null>(null)
  const [launching, setLaunching] = useState(false),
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
      pageRequest.current?.abort()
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
  const rows = results ? (slice?.rows ?? progress.rows) : (page?.rows ?? [])
  const filtered = results && mode === 'filter'
  const pageNumber = slice?.page ?? 1
  const locked = !!job || launching || paging || busy
  const constraints = conditions
    .filter((c) => c.field.trim() || c.value || c.op !== 'eq')
    .map((c) => ({ ...c, field: c.field.trim() }))
  const signature = JSON.stringify([search, constraints])
  async function turn(n: number) {
    if (!filtered || locked || n < 1 || n > progress.pages) return
    pageRequest.current?.abort()
    const c = new AbortController()
    pageRequest.current = c
    setPaging(true)
    setError('')
    try {
      const data = await api<MatchPage>('matches', { id: resultId, page: n }, undefined, c.signal)
      if (c.signal.aborted) return
      setSlice(data)
      setMatchLine(data.rows[0]?.line ?? 0)
      setRaw(false)
      viewport.current?.scrollTo(0, 0)
    } catch (e) {
      if (!c.signal.aborted) setError(message(e))
    } finally {
      if (pageRequest.current === c) setPaging(false)
    }
  }
  function exitResults() {
    pageRequest.current?.abort()
    setPaging(false)
    setSlice(undefined)
    setMode(undefined)
  }
  const items = useMemo(() => rows.map(asFields), [rows])
  const columns = useMemo(() => {
    if (custom.length) return custom
    const keys = Array.from(new Set(items.slice(0, 20).flatMap((o) => Object.keys(o))))
    const small = keys.filter((k) => items.some((o) => typeof o[k] !== 'object' && o[k] != null))
    const common = small.filter(
      (k) => items.filter((o) => o[k] !== undefined).length >= Math.min(2, items.length),
    )
    return (common.length >= 2 ? common : small.length ? small : keys).slice(0, 4)
  }, [items, custom])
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
          setResultId(job)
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
    if (!page || locked) return
    if (kind === 'filter' && !search && !constraints.length) {
      exitResults()
      return
    }
    const issue = kind === 'index' ? '' : validateFilters(constraints)
    if (issue) return setError(issue)
    setApplied(signature)
    setLaunching(true)
    setSlice(undefined)
    showPanel(undefined)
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
          filters: kind === 'index' ? [] : constraints,
          count: kind === 'sample' ? Number(sampleCount) : undefined,
          sample: kind === 'sample',
        },
      )
      if (ticket === launchId.current) setJob(id)
      else void api('scan', { id }, undefined, undefined, 'DELETE').catch(() => {})
    } catch (e) {
      if (ticket === launchId.current) {
        setMode(undefined)
        setError(message(e))
      }
    } finally {
      if (ticket === launchId.current) setLaunching(false)
    }
  }
  function reset() {
    launchId.current++
    version.current = undefined
    setPage(undefined)
    setProgress(undefined)
    setLaunching(false)
    exitResults()
    setPos(first)
    setJob('')
    setNotice('')
    bump((v) => v + 1)
  }
  function change(pages: Cursor[]) {
    exitResults()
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
    if (locked) return
    if (page?.rows.some((r) => r.line === n)) {
      exitResults()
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
            placeholder="Search"
            value={search}
            onChange={(e) => find(e.target.value)}
          />
          {search && (
            <Icon label="Search full dataset" type="submit">
              <CornerDownLeft />
            </Icon>
          )}
        </form>
        <Icon
          label="Choose columns"
          aria-pressed={panel === 'columns' || !!custom.length}
          onClick={() => showPanel(panel === 'columns' ? undefined : 'columns')}
        >
          <Columns3 />
        </Icon>
        <Icon
          label="Filter by field"
          aria-pressed={panel === 'filter' || !!constraints.length}
          onClick={() => showPanel(panel === 'filter' ? undefined : 'filter')}
        >
          <Filter />
        </Icon>
        <Icon
          label="Random sample"
          aria-pressed={panel === 'sample'}
          disabled={locked || !page}
          onClick={() => showPanel(panel === 'sample' ? undefined : 'sample')}
        >
          <Dices />
        </Icon>
        <Icon label="Index & statistics" disabled={locked || !page} onClick={() => scan('index')}>
          <ChartColumn />
        </Icon>
        <div className="flex" />
        <Icon label="Refresh dataset" onClick={reset}>
          <RefreshCw />
        </Icon>
      </div>
      {panel === 'columns' && (
        <form
          className="tools record-options"
          onSubmit={(e) => {
            e.preventDefault()
            const names = columnNames(columnInput)
            if (names.length > 12) return setError('Choose up to 12 columns.')
            setCustom(names)
            persist(columnKey, names)
            setColumnInput(names.join(', '))
            setError('')
            showPanel(undefined)
          }}
        >
          <input
            aria-label="Column paths"
            placeholder="id, meta.label, messages.0.content"
            value={columnInput}
            maxLength={1024}
            onChange={(e) => setColumnInput(e.target.value)}
          />
          <button
            type="button"
            onClick={() => {
              setColumnInput('')
              setCustom([])
              persist(columnKey, [])
              showPanel(undefined)
              setError('')
            }}
          >
            Auto
          </button>
          <button className="primary">Apply</button>
        </form>
      )}
      {panel === 'sample' && (
        <form
          className="tools record-options"
          onSubmit={(e) => {
            e.preventDefault()
            void scan('sample')
          }}
        >
          <input
            type="number"
            aria-label="Sample size"
            min="1"
            max="32"
            required
            value={sampleCount}
            onChange={(e) => setSampleCount(e.target.value)}
          />
          <span>{search || constraints.length ? 'from matching rows' : 'from all rows'}</span>
          <button disabled={locked} className="primary">
            Sample
          </button>
        </form>
      )}
      {panel === 'filter' && (
        <form
          className="filter-builder"
          onSubmit={(e) => {
            e.preventDefault()
            void scan('filter')
          }}
        >
          {conditions.map((c, i) => {
            const update = (patch: Partial<Condition>) =>
              setConditions(conditions.map((v, j) => (i === j ? { ...v, ...patch } : v)))
            return (
              <div className="condition" key={i}>
                <input
                  placeholder="Field · meta.label"
                  aria-label={'Field ' + (i + 1)}
                  value={c.field}
                  onChange={(e) => update({ field: e.target.value })}
                />
                <select
                  aria-label={'Operator ' + (i + 1)}
                  value={c.op}
                  onChange={(e) => update({ op: e.target.value })}
                >
                  <option value="eq">=</option>
                  <option value="ne">≠</option>
                  <option value="contains">contains</option>
                  <option value="gt">&gt;</option>
                  <option value="gte">≥</option>
                  <option value="lt">&lt;</option>
                  <option value="lte">≤</option>
                </select>
                <input
                  placeholder="Value"
                  aria-label={'Value ' + (i + 1)}
                  value={c.value}
                  onChange={(e) => update({ value: e.target.value })}
                />
                <Icon
                  label={'Remove condition ' + (i + 1)}
                  onClick={() =>
                    setConditions(
                      conditions.length === 1 ? [emptyCondition] : conditions.filter((_, j) => j !== i),
                    )
                  }
                >
                  <X />
                </Icon>
              </div>
            )
          })}
          <div className="condition">
            <button
              type="button"
              disabled={conditions.length >= 8}
              onClick={() => setConditions([...conditions, emptyCondition])}
            >
              <Plus /> And
            </button>
            <div className="flex" />
            <button
              type="button"
              onClick={() => {
                setConditions([emptyCondition])
                find('')
                exitResults()
                setError('')
                showPanel(undefined)
              }}
              disabled={locked}
            >
              Clear
            </button>
            <button className="primary" disabled={locked}>
              Apply
            </button>
          </div>
        </form>
      )}
      {error && <ErrorNote text={error} close={() => setError('')} retry={reset} />}
      {notice && <div className="note">{notice}</div>}
      {page?.sequential && (
        <div className="note">Sequential stream · jumping or paging may reread earlier bytes.</div>
      )}
      {(launching || job || (progress && mode)) && (
        <div className="note">
          <span>
            {mode === 'sample' ? 'Random sample' : mode === 'filter' ? 'Search' : 'Index'} ·{' '}
            {job || launching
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
                results && mode === 'sample' ? rows.length + ' sampled' : '',
                results && applied !== signature ? 'Filters edited · showing previous results' : '',
              ]
                .filter(Boolean)
                .join(' · ')}
          </span>
          {job ? (
            <button onClick={() => api('scan', { id: job }, undefined, undefined, 'DELETE')}>
              Cancel
            </button>
          ) : (
            <Icon label="Back to page" disabled={launching} onClick={exitResults}>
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
                            : compact(fieldAt(items[i], k))}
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
            {filtered ? (
              <span>
                Page {pageNumber} / {progress.pages || 1}
              </span>
            ) : (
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
            )}
            <span className="flex" />
            {paging && <button onClick={() => pageRequest.current?.abort()}>Cancel</button>}
            <span>
              {busy || paging
                ? 'Loading…'
                : filtered && rows.length
                  ? (slice?.first ?? 1) +
                    '–' +
                    ((slice?.first ?? 1) + rows.length - 1) +
                    ' of ' +
                    progress.matches
                  : results
                    ? rows.length + ' records'
                    : rows.length
                      ? rows[0].line +
                        '–' +
                        rows.at(-1)?.line +
                        (total != null ? ' of ' + total : ' · ' + bytes(page.read) + ' read')
                      : ''}
            </span>
            <Icon
              label="Previous page"
              disabled={locked || (filtered ? pageNumber <= 1 : pos.pages.length < 2 || !!results)}
              onClick={() => (filtered ? turn(pageNumber - 1) : change(pos.pages.slice(0, -1)))}
            >
              <ChevronLeft />
            </Icon>
            <Icon
              label="Next page"
              disabled={locked || (filtered ? pageNumber >= progress.pages : !page.next || !!results)}
              onClick={() =>
                filtered ? turn(pageNumber + 1) : page.next && change([...pos.pages, page.next])
              }
            >
              <ChevronRight />
            </Icon>
          </div>
          {row && (
            <div className="record-detail" key={row.line}>
              <h2 className="row">
                Record {row.line} <ReferenceButton onClick={() => reference({ line: row.line })} />
              </h2>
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
