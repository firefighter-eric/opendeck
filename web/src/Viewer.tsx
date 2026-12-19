import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import {
  Download,
  Columns2,
  RefreshCw,
  Save,
  ZoomIn,
  ZoomOut,
  Maximize,
  GitCompare,
  ChevronLeft,
  ChevronRight,
} from 'lucide-react'
import {
  api,
  basename,
  bytes,
  extension,
  isMedia,
  imageExt,
  videoExt,
  load,
  message,
  persist,
  url,
  type Project,
  type OpenFile,
} from './api'
import { ReferenceButton } from './ReferenceDialog'
import type { ReferenceAction } from './reference'
import type { ReactCodeMirrorRef } from '@uiw/react-codemirror'
import { Fields } from './Fields'
import { ErrorNote, Icon, Loading } from './ui'
import { kind } from './mediaPair'
const MediaCompare = lazy(() => import('./MediaCompare'))
const Markdown = lazy(() => import('./Markdown'))
const Editor = lazy(() => import('./Editor'))
const Pdf = lazy(() => import('./Pdf'))
const Spreadsheet = lazy(() => import('./Spreadsheet'))
type Props = {
  path: string
  project: Project
  visible: boolean
  open?: OpenFile
  dirty: (v: boolean) => void
  reference: ReferenceAction
  opened: string[]
}
type Stat = { version: string; size: number }
type Doc = Stat & { text: string; start: number; end: number; complete: boolean; editable: boolean }
type Mode = 'Preview' | 'Source' | 'Diff' | 'Compare'

export function Media({
  src,
  path,
  visible,
  cache,
}: {
  src: string
  path: string
  visible: boolean
  cache: string | null
}) {
  const [zoom, set] = useState(0),
    [error, fail] = useState('')
  const ref = useRef<HTMLMediaElement | null>(null)
  const ext = extension(path)
  useEffect(() => {
    if (!visible) ref.current?.pause()
  }, [visible])
  const media = {
    src,
    controls: true,
    preload: 'metadata',
    onError: () => fail('This browser could not play this file or codec.'),
    onTimeUpdate: () => {
      const el = ref.current
      if (el && el.readyState > 0) persist(cache, el.currentTime)
    },
    onLoadedMetadata: () => {
      const el = ref.current,
        t = load(cache, 0)
      if (el && t > 0) {
        if (el.duration >= t) el.currentTime = t
        else fail('The new file ends before your saved position.')
      }
    },
  }
  return (
    <>
      {error && <ErrorNote text={error} />}
      {imageExt.includes(ext) && (
        <div className="tools centered">
          <Icon label="Zoom out" onClick={() => set(Math.max(0.15, (zoom || 1) - 0.25))}>
            <ZoomOut />
          </Icon>
          <button onClick={() => set(1)}>{zoom ? Math.round(zoom * 100) + '%' : 'Fit'}</button>
          <Icon label="Zoom in" onClick={() => set(Math.min(6, (zoom || 1) + 0.25))}>
            <ZoomIn />
          </Icon>
          <Icon label="Fit image" onClick={() => set(0)}>
            <Maximize />
          </Icon>
        </div>
      )}
      <div className="media scroll">
        {imageExt.includes(ext) ? (
          <img
            alt={path}
            src={src}
            style={zoom ? { maxHeight: 'none', maxWidth: 'none', width: zoom * 100 + '%' } : undefined}
            onError={() => fail('Image unavailable or invalid')}
            onDoubleClick={() => set(zoom ? 0 : 2)}
          />
        ) : videoExt.includes(ext) ? (
          <video
            ref={(el) => {
              ref.current = el
            }}
            {...media}
          />
        ) : (
          <audio
            ref={(el) => {
              ref.current = el
            }}
            {...media}
          />
        )}
      </div>
    </>
  )
}
function JsonDocument({
  text,
  ...ctx
}: {
  text: string
  source: string
  open?: OpenFile
  root: string
}) {
  try {
    return (
      <div className="json-view">
        <Fields {...ctx} value={JSON.parse(text)} />
      </div>
    )
  } catch {
    return <ErrorNote text="Invalid JSON. Switch to Source to inspect the text." />
  }
}

export default function Viewer({ path, project, visible, open, dirty, reference, opened }: Props) {
  const [compareAt, setCompareAt] = useState<number>()
  const viewer = useRef<HTMLDivElement>(null)
  const editor = useRef<ReactCodeMirrorRef>(null)
  const ext = extension(path),
    media = isMedia(path),
    pdf = ext === 'pdf',
    markdown = ['md', 'markdown', 'mdx'].includes(ext)
  const binary = media || pdf
  const render = markdown || ['json', 'html', 'htm', 'csv', 'tsv'].includes(ext)
  const [mode, setMode] = useState<Mode>(render ? 'Preview' : 'Source'),
    [stat, setStat] = useState<Stat>()
  const [doc, setDoc] = useState<Doc>(),
    [draft, edit] = useState(''),
    [compare, setCompare] = useState('')
  const [loading, setLoading] = useState(true),
    [error, setError] = useState(''),
    [changed, conflict] = useState(false)
  const [offsets, page] = useState([0]),
    [tick, refresh] = useState(0),
    [saving, setSaving] = useState(false)
  const cache = open ? 'position.' + project.id + '/' + path : null
  const scroll = useRef<HTMLDivElement>(null)
  const original = useRef<Doc | undefined>(undefined)
  const offset = offsets.at(-1)!
  const modified = !!doc && draft !== doc.text
  const projectId = project.id
  const src = url('raw', { project: projectId, path, version: stat?.version })
  useEffect(() => {
    const c = new AbortController()
    setLoading(true)
    setError('')
    const query = {
      project: projectId,
      path,
      offset,
      version: offset ? original.current?.version : undefined,
    }
    const request = binary
      ? api<Stat>('stat', query, undefined, c.signal)
      : api<Doc>('text', query, undefined, c.signal)
    request
      .then((result) => {
        if (c.signal.aborted) return
        setStat(result)
        conflict(false)
        if (!binary) {
          const r = result as Doc
          setDoc(r)
          original.current = r
          edit(r.text)
          if (!r.complete) setMode('Source')
        }
      })
      .catch((e) => {
        if (!c.signal.aborted) setError(message(e))
      })
      .finally(() => {
        if (!c.signal.aborted) setLoading(false)
      })
    return () => c.abort()
  }, [projectId, path, binary, offset, tick])
  useEffect(() => {
    if (!visible || !stat) return
    const timer = setInterval(() => {
      api<Stat>('stat', { project: projectId, path })
        .then((m) => {
          if (m.version !== stat.version) conflict(true)
        })
        .catch(() => conflict(true))
    }, 5500)
    return () => clearInterval(timer)
  }, [visible, stat, projectId, path])
  useEffect(() => {
    if (!visible || loading || !scroll.current) return
    const el = scroll.current
    const pos = load(cache, 0)
    const timer = setTimeout(() => {
      el.scrollTop = pos
    }, 90)
    return () => clearTimeout(timer)
  }, [cache, visible, loading, mode])
  const save = useCallback(async () => {
    if (!doc?.editable || !modified || saving) return
    setSaving(true)
    setError('')
    try {
      const response = await api<{ version: string }>(
        'text',
        {},
        { path, project: projectId, text: draft, version: doc.version },
      )
      const updated = {
        ...doc,
        version: response.version,
        text: draft,
        size: new TextEncoder().encode(draft).length,
      }
      setDoc(updated)
      original.current = updated
      setStat(updated)
      conflict(false)
      dirty(false)
    } catch (e) {
      setError(message(e))
      conflict(true)
    } finally {
      setSaving(false)
    }
  }, [doc, modified, saving, path, projectId, draft, dirty])
  useEffect(() => {
    if (!visible) return
    function key(e: KeyboardEvent) {
      if ((e.target as Element)?.closest?.('.terminal-view')) return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        void save()
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [save, visible])
  function reload() {
    if (modified && !confirm('Discard this draft and reload the disk version?')) return
    dirty(false)
    page([0])
    refresh((n) => n + 1)
    if (mode === 'Compare' || mode === 'Diff') setMode(render ? 'Preview' : 'Source')
  }
  async function diff(which: 'Diff' | 'Compare') {
    setError('')
    try {
      if (which === 'Diff') {
        const r = await api<{ diff: string }>('diff', { project: projectId, path })
        setCompare(r.diff || 'No changes against HEAD.')
      } else {
        const [r, lib] = await Promise.all([
          api<Doc>('text', { project: projectId, path }),
          import('diff'),
        ])
        if (!r.editable) throw Error('Comparison unavailable for a partial document')
        const patch = lib.createTwoFilesPatch(
          'Disk',
          'Open buffer',
          r.text,
          draft,
          undefined,
          undefined,
          { timeout: 700 },
        )
        setCompare(patch || 'Comparison exceeded the time limit.')
      }
      setMode(which)
    } catch (e) {
      setError(message(e))
    }
  }
  return (
    <div className="viewer" ref={viewer}>
      <div className="tools">
        {!binary && (
          <div className="switch">
            {render && doc?.complete && (
              <button aria-pressed={mode === 'Preview'} onClick={() => setMode('Preview')}>
                Preview
              </button>
            )}
            <button aria-pressed={mode === 'Source'} onClick={() => setMode('Source')}>
              Source
            </button>
            {doc?.editable && (
              <button
                title="Compare disk with Git HEAD"
                aria-pressed={mode === 'Diff'}
                onClick={() => diff('Diff')}
              >
                <GitCompare />
                Diff
              </button>
            )}
          </div>
        )}
        <span className="flex" />
        <small>{stat && bytes(stat.size)}</small>
        {doc?.editable && (
          <button className="primary" disabled={!modified || saving} onClick={save}>
            <Save />
            {saving ? 'Saving…' : 'Save'}
          </button>
        )}
        {open && kind(path) && (
          <Icon
            label="Compare media"
            disabled={!stat}
            onClick={() => {
              const video = viewer.current?.querySelector('video')
              video?.pause()
              setCompareAt(video?.currentTime ?? 0)
            }}
          >
            <Columns2 />
          </Icon>
        )}
        <ReferenceButton
          onClick={() => {
            const state = editor.current?.view?.state
            const line =
              mode === 'Source' && state && !offset
                ? state.doc.lineAt(state.selection.main.head).number
                : undefined
            const time = media
              ? viewer.current?.querySelector<HTMLMediaElement>('video,audio')?.currentTime
              : undefined
            reference({ line, time })
          }}
        />
        <Icon label="Reload file" disabled={saving} onClick={reload}>
          <RefreshCw />
        </Icon>
        <a href={src} title="Download" aria-label="Download" className="icon" download={basename(path)}>
          <Download />
        </a>
      </div>
      {visible && compareAt !== undefined && (
        <Suspense fallback={<Loading />}>
          <MediaCompare
            firstSrc={src}
            project={project.id}
            path={path}
            opened={opened}
            start={compareAt}
            close={() => setCompareAt(undefined)}
          />
        </Suspense>
      )}
      {changed && (
        <div className="note">
          <span>File changed on disk</span>
          {doc?.editable && <button onClick={() => diff('Compare')}>Compare</button>}
          <button onClick={reload}>Reload</button>
        </div>
      )}
      {error && <ErrorNote text={error} retry={reload} close={() => setError('')} />}
      {doc && !doc.complete && (
        <div className="note">
          <span>
            Read only · {bytes(doc.start)} – {bytes(doc.end)}
          </span>
          <Icon
            label="Previous text section"
            disabled={offsets.length === 1}
            onClick={() => page(offsets.slice(0, -1))}
          >
            <ChevronLeft />
          </Icon>
          <Icon
            label="Next text section"
            disabled={doc.end >= doc.size}
            onClick={() => page([...offsets, doc.end])}
          >
            <ChevronRight />
          </Icon>
        </div>
      )}
      <Suspense fallback={<Loading />}>
        {loading ? (
          <Loading />
        ) : media && stat ? (
          <Media key={src + tick} {...{ path, visible, src, cache }} />
        ) : pdf && stat ? (
          <Pdf key={src + tick} src={src} />
        ) : (
          doc &&
          (mode === 'Source' ? (
            <Editor
              editorRef={editor}
              path={path}
              value={draft}
              readOnly={!doc.editable || saving}
              change={(s) => {
                edit(s)
                dirty(s !== doc.text)
              }}
            />
          ) : mode === 'Diff' || mode === 'Compare' ? (
            <pre className="diff scroll">
              {compare.split('\n').map((line, i) => (
                <span
                  key={i}
                  className={line.startsWith('-') ? 'minus' : line.startsWith('+') ? 'plus' : ''}
                >
                  {line + '\n'}
                </span>
              ))}
            </pre>
          ) : (
            <div
              className="scroll content"
              ref={scroll}
              onScroll={(e) => {
                if (visible) persist(cache, e.currentTarget.scrollTop)
              }}
            >
              {markdown ? (
                <Markdown
                  text={draft}
                  project={project.id}
                  path={path}
                  root={project.root}
                  open={open}
                />
              ) : ext === 'json' ? (
                <JsonDocument text={draft} source={path} root={project.root} open={open} />
              ) : ext === 'csv' || ext === 'tsv' ? (
                <Spreadsheet text={draft} tsv={ext === 'tsv'} />
              ) : (
                <iframe
                  className="html-frame"
                  title={path}
                  sandbox=""
                  referrerPolicy="no-referrer"
                  srcDoc={
                    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'\">" +
                    draft
                  }
                />
              )}
            </div>
          ))
        )}
      </Suspense>
    </div>
  )
}
