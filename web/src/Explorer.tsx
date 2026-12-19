import { useCallback, useEffect, useState, useRef } from 'react'
import {
  ChevronDown,
  ChevronRight,
  Cloud,
  Eye,
  Folder,
  FolderOpen,
  RefreshCw,
  Search,
  X,
} from 'lucide-react'
import { QuickLook, type Preview } from './QuickLook'
import { api, isMedia, load, persist, message, type OpenFile, type Project } from './api'
import { FileIcon, ErrorNote, Icon, Loading } from './ui'
interface Entry {
  name: string
  dir: boolean
}
type Page = { entries: Entry[]; next: string | null }
type Peek = (path: string) => void
function QuickButton({ path, peek }: { path: string; peek: Peek }) {
  return (
    <Icon label={'Quick look ' + path} title="Quick look (Space)" onClick={() => peek(path)}>
      <Eye />
    </Icon>
  )
}
type TreeProps = {
  peek: Peek
  project: Project
  selected: string
  open: OpenFile
  expanded: string[]
  toggle: (p: string) => void
  reveal?: { path: string }
  scrollTo: (el: HTMLButtonElement | null) => void
}
function Branch({ path, depth, ...ctx }: TreeProps & { path: string; depth: number }) {
  const [children, setChildren] = useState<Entry[]>([]),
    [error, setError] = useState(''),
    [next, setNext] = useState<string | null>(null),
    [cursor, jump] = useState<string | null>(null),
    [busy, setBusy] = useState(true),
    [key, retry] = useState(0)
  useEffect(() => {
    const abort = new AbortController()
    setBusy(true)
    setError('')
    api<Page>('tree', { project: ctx.project.id, path, cursor }, undefined, abort.signal)
      .then((p) => {
        if (abort.signal.aborted) return
        setChildren((prev) =>
          (cursor ? [...prev, ...p.entries] : p.entries).sort(
            (a, b) =>
              Number(b.dir) - Number(a.dir) ||
              a.name.localeCompare(b.name, undefined, { numeric: true }),
          ),
        )
        setNext(p.next)
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(message(e))
      })
      .finally(() => {
        if (!abort.signal.aborted) setBusy(false)
      })
    return () => abort.abort()
  }, [ctx.project.id, path, cursor, key])
  // The host already resolved this directory. Show its branch even if the
  // corresponding entry is on a later page, without scanning those pages.
  const prefix = path ? path + '/' : ''
  const nextFolder = ctx.reveal?.path.startsWith(prefix)
    ? ctx.reveal.path.slice(prefix.length).split('/', 1)[0]
    : ''
  const entries =
    nextFolder && !error && (!busy || cursor) && !children.some((e) => e.name === nextFolder)
      ? [{ name: nextFolder, dir: true }, ...children]
      : children
  return (
    <>
      {entries.map((e) => {
        const child = path ? path + '/' + e.name : e.name,
          show = ctx.expanded.includes(child)
        return (
          <div key={child} className={!e.dir && isMedia(child) ? 'peek-row' : undefined}>
            <button
              ref={ctx.reveal?.path === child ? ctx.scrollTo : undefined}
              title={child}
              data-media={!e.dir && isMedia(child) ? child : undefined}
              className={'tree-line ' + (ctx.selected === child ? 'selected' : '')}
              style={{ paddingLeft: 10 + depth * 18 }}
              onClick={() => (e.dir ? ctx.toggle(child) : ctx.open(child))}
              aria-expanded={e.dir ? show : undefined}
            >
              {e.dir ? (
                <>
                  {show ? <ChevronDown /> : <ChevronRight />}
                  {show ? <FolderOpen /> : <Folder />}
                </>
              ) : (
                <>
                  <i />
                  <FileIcon path={child} />
                </>
              )}
              <span>{e.name}</span>
            </button>
            {!e.dir && isMedia(child) && <QuickButton path={child} peek={ctx.peek} />}
            {show && e.dir && depth < 60 && <Branch {...ctx} depth={depth + 1} path={child} />}
          </div>
        )
      })}
      {busy && <Loading />}
      {error ? (
        <ErrorNote
          text={error}
          retry={() => {
            jump(null)
            retry((v) => v + 1)
          }}
        />
      ) : (
        !busy &&
        next !== null && (
          <button className="more" onClick={() => jump(next)}>
            Load more
          </button>
        )
      )}
      {!busy && !error && entries.length === 0 && (
        <p className="subtle" style={{ paddingLeft: 38 + depth * 18 }}>
          Empty folder
        </p>
      )}
    </>
  )
}
function SearchFiles({
  project,
  query,
  open,
  peek,
}: {
  project: Project
  query: string
  open: OpenFile
  peek: Peek
}) {
  const [results, setResults] = useState<string[]>([]),
    [status, setStatus] = useState('')
  const ref = useRef<AbortController | null>(null)
  useEffect(() => {
    const term = query.trim().toLowerCase()
    setResults([])
    if (!term) {
      setStatus('Search file names and paths')
      return
    }
    const c = new AbortController()
    ref.current = c
    setStatus('Searching…')
    async function run() {
      const stack = [''],
        found: string[] = []
      let skipped = 0
      while (stack.length && !c.signal.aborted) {
        const path = stack.pop()!
        let cursor: string | null = null
        do {
          try {
            const page: Page = await api<Page>(
              'tree',
              { project: project.id, path, cursor },
              undefined,
              c.signal,
            )
            cursor = page.next
            for (const e of page.entries) {
              const file = (path ? path + '/' : '') + e.name
              if (e.dir) {
                if (!['.git', 'node_modules', '.venv', 'target', '.cache'].includes(e.name))
                  stack.push(file)
              } else if (file.toLowerCase().includes(term)) found.push(file)
            }
            if (c.signal.aborted) return
            setResults(found.slice(0, 200))
            if (found.length >= 200) {
              setStatus('First 200 matches · refine search')
              return
            }
          } catch {
            skipped++
            break
          }
        } while (cursor != null && !c.signal.aborted)
      }
      if (!c.signal.aborted)
        setStatus(
          found.length +
            (found.length === 1 ? ' match' : ' matches') +
            (skipped ? ' · ' + skipped + ' folders skipped' : ''),
        )
    }
    const timer = setTimeout(run, 280)
    return () => {
      clearTimeout(timer)
      c.abort()
    }
  }, [query, project.id])
  return (
    <>
      <div className="subtle row">
        {status}
        {status === 'Searching…' && (
          <button
            onClick={() => {
              ref.current?.abort()
              setStatus('Stopped')
            }}
          >
            Stop
          </button>
        )}
      </div>
      {results.map((path) => (
        <div key={path} className={isMedia(path) ? 'peek-row' : undefined}>
          <button
            className="tree-line search-hit"
            data-media={isMedia(path) ? path : undefined}
            title={path}
            onClick={() => open(path)}
          >
            <FileIcon path={path} />
            <span>{path}</span>
          </button>
          {isMedia(path) && <QuickButton path={path} peek={peek} />}
        </div>
      ))}
    </>
  )
}
export default function Explorer({
  project,
  objects,
  openFolder,
  open,
  selected,
  reveal,
}: {
  project: Project
  objects: string[]
  openFolder: () => void
  selected: string
  reveal?: { path: string }
  open: OpenFile
}) {
  const [query, setQuery] = useState(''),
    [searching, search] = useState(false),
    [refresh, setRefresh] = useState(0)
  const [preview, setPreview] = useState<Preview>()
  const tree = useRef<HTMLDivElement>(null)
  const mediaRows = () =>
    Array.from(tree.current?.querySelectorAll<HTMLButtonElement>('.tree-line[data-media]') ?? [])
  const peek = (path: string) => {
    const files = mediaRows().map((row) => row.dataset.media!)
    const start = files.indexOf(path)
    if (start >= 0) setPreview({ files, start })
  }
  const id = 'tree.' + project.id
  const [expanded, setExpanded] = useState<string[]>(() => load(id, ['']))
  const toggle = (p: string) =>
    setExpanded((prev) => (prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p]))
  useEffect(() => persist(id, expanded), [expanded, id])
  useEffect(() => {
    if (!reveal) return
    search(false)
    const ancestors = ['']
    for (const part of reveal.path.split('/')) {
      const parent = ancestors.at(-1)
      ancestors.push(parent ? parent + '/' + part : part)
    }
    setExpanded((prev) => [...new Set([...prev, ...ancestors])])
  }, [reveal])
  const scrollTo = useCallback(
    (el: HTMLButtonElement | null) => {
      if (reveal) el?.scrollIntoView({ block: 'nearest' })
    },
    [reveal],
  )
  useEffect(() => {
    function start(e: KeyboardEvent) {
      if ((e.target as Element)?.closest?.('.terminal-view, dialog')) return
      if ((e.metaKey || e.ctrlKey) && e.key === 'p') {
        e.preventDefault()
        search(true)
      }
    }
    window.addEventListener('keydown', start)
    return () => window.removeEventListener('keydown', start)
  }, [])
  return (
    <section className="files">
      <div className="panel-heading">
        <h2>Files</h2>
        <Icon label="Open Folder" onClick={openFolder}>
          <FolderOpen />
        </Icon>
        <Icon label={searching ? 'Close search' : 'Search files'} onClick={() => search(!searching)}>
          {searching ? <X /> : <Search />}
        </Icon>
        <Icon label="Refresh files" onClick={() => setRefresh((i) => i + 1)}>
          <RefreshCw />
        </Icon>
      </div>
      {searching && (
        <input
          className="find-files"
          aria-label="Search files"
          type="search"
          autoFocus
          placeholder="Find a file…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') search(false)
          }}
        />
      )}
      {preview && (
        <QuickLook
          preview={preview}
          project={project.id}
          dismiss={(path) => {
            setPreview(undefined)
            requestAnimationFrame(() =>
              mediaRows()
                .find((row) => row.dataset.media === path)
                ?.focus(),
            )
          }}
          pin={(path) => {
            setPreview(undefined)
            open(path)
          }}
        />
      )}
      <div
        className="tree"
        key={refresh}
        ref={tree}
        onKeyDown={(e) => {
          if (e.altKey || e.metaKey || e.ctrlKey || e.nativeEvent.isComposing) return
          const target = e.target
          if (!(target instanceof HTMLButtonElement) || !target.matches('.tree-line')) return
          if (e.key === ' ' && target.dataset.media) {
            e.preventDefault()
            if (!e.repeat) peek(target.dataset.media)
          } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault()
            const all = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('.tree-line'))
            all[all.indexOf(target) + (e.key === 'ArrowDown' ? 1 : -1)]?.focus()
          }
        }}
      >
        {searching ? (
          <SearchFiles {...{ project, query, open, peek }} />
        ) : (
          <>
            <button
              ref={reveal?.path === '' ? scrollTo : undefined}
              className={'tree-line root' + (reveal?.path === '' ? ' selected' : '')}
              onClick={() => toggle('')}
              aria-expanded={expanded.includes('')}
              title={project.root}
            >
              {expanded.includes('') ? <ChevronDown /> : <ChevronRight />}
              <Folder />
              <span>{project.name}</span>
            </button>
            {expanded.includes('') && (
              <Branch
                {...{ project, open, expanded, toggle, reveal, scrollTo, peek }}
                selected={reveal?.path ?? selected}
                path=""
                depth={1}
              />
            )}
            {objects.length > 0 && (
              <>
                <div className="group-title">
                  <Cloud /> Objects
                </div>
                {objects.map((o) => (
                  <button
                    key={o}
                    className={'tree-line ' + (!reveal && selected === '@' + o ? 'selected' : '')}
                    onClick={() => open(o, true)}
                  >
                    <FileIcon path={o} />
                    <span>{o}</span>
                  </button>
                ))}
              </>
            )}
          </>
        )}
      </div>
    </section>
  )
}
