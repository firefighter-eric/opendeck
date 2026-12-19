import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import {
  LogOut,
  PanelLeft,
  PanelBottom,
  PanelRight,
  Plus,
  Terminal,
  SquareTerminal,
  X,
  FileSearch,
  Layers,
  ChevronRight,
  WifiOff,
  FileText,
} from 'lucide-react'
import {
  api,
  ApiError,
  updateWorkspaces,
  basename,
  load,
  persist,
  message,
  type Info,
  type TerminalSession,
  type OpenFile,
  type Place,
  type Project,
  isDataset,
} from './api'
import { Brand, Icon, Menu, Presets, Loading, Resize, ErrorNote } from './ui'
import Explorer from './Explorer'
import { WorkspacePicker, type PickerView, type Choose } from './WorkspacePicker'
import Viewer from './Viewer'
import ReferenceDialog, { type Draft } from './ReferenceDialog'
import { describeReference, type ReferenceAction, type TerminalInput } from './reference'
const TerminalView = lazy(() => import('./TerminalView'))
const Dataset = lazy(() => import('./Dataset'))
type Tab = { path: string; object: boolean; preview?: Project }
const key = (t: Tab) => (t.preview ? '#' + t.preview.id + '/' : t.object ? '@' : '/') + t.path
const dim = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n))
function age(created: number) {
  const s = Math.max(0, Date.now() / 1000 - created)
  return s < 60
    ? 'now'
    : s < 3600
      ? Math.floor(s / 60) + 'm'
      : s < 86400
        ? Math.floor(s / 3600) + 'h'
        : Math.floor(s / 86400) + 'd'
}

export default function Workspace({
  info,
  project,
  choose,
  logout,
}: {
  info: Info
  project: Project
  choose: Choose
  logout: () => void
}) {
  const cache = 'workspace.' + project.id
  const [stored] = useState(() =>
    load<{ tabs: Tab[]; active: string; session: string; place?: Place; visible?: boolean }>(cache, {
      tabs: [],
      active: '',
      session: '',
    }),
  )
  const [tabs, setTabs] = useState(stored.tabs),
    [active, select] = useState(stored.active)
  const [dirty, setDirty] = useState<string[]>([])
  const [sessions, setSessions] = useState<TerminalSession[]>([]),
    [selected, pick] = useState(stored.session)
  const session = sessions.find((s) => s.id === selected)
  const alerts = sessions.filter((s) => s.bell && s.exit === null).length
  const terminalInput = useRef<TerminalInput | null>(null)
  const [draft, setDraft] = useState<Draft>()
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [offline, setOffline] = useState(false)
  const [width, setWidth] = useState(window.innerWidth)
  const compact = width < 920
  const [layout, setLayout] = useState(() =>
    load('panels', {
      left: Math.round(window.innerWidth * 0.183),
      right: Math.round(window.innerWidth * 0.274),
      bottom: 270,
    }),
  )
  const [left, showLeft] = useState(!compact),
    [right, showRight] = useState(!compact)
  const desktopPanels = useRef({ left: true, right: true })
  const [place, placeAt] = useState<Place>(stored.place ?? 'right')
  const [visible, show] = useState(stored.visible ?? true)
  const [picker, setPicker] = useState<PickerView>(null)
  const [reveal, setReveal] = useState<{ path: string }>()
  const [help, setHelp] = useState(false)
  const latest = useRef(0)
  const visited = useRef<string[]>([])
  useEffect(() => {
    if (active) visited.current = [active, ...visited.current.filter((t) => t !== active)].slice(0, 8)
  }, [active])
  const main = place === 'main' && visible && !!session
  const bottom = place === 'bottom' && visible && !!session
  const openDirectory = (path: string, external: boolean) => {
    if (external) return setPicker({ folder: path })
    showLeft(true)
    if (compact) showRight(false)
    setReveal({ path })
  }
  const open = useCallback<OpenFile>(
    (path, object = false, preview) => {
      setReveal(undefined)
      const tab = { path, object, preview },
        match = key(tab)
      setTabs((prev) => (prev.some((t) => key(t) === match) ? prev : [...prev, tab]))
      select(match)
      if (visible && place === 'main') {
        placeAt('right')
        showRight(!compact)
      }
      if (compact) {
        showLeft(false)
        showRight(false)
      }
    },
    [visible, place, compact],
  )
  const openRef = useRef(open)
  openRef.current = open
  useEffect(() => {
    if (stored.tabs.length) return
    const c = new AbortController()
    api('stat', { project: project.id, path: 'README.md' }, undefined, c.signal)
      .then(() => {
        if (!c.signal.aborted) openRef.current('README.md')
      })
      .catch(() => {})
    return () => c.abort()
  }, [project.id, stored])
  useEffect(() => {
    const saved = tabs.filter((t) => !t.preview)
    const last = active.startsWith('#')
      ? (visited.current.find((id) => saved.some((t) => key(t) === id)) ??
        (saved.length ? key(saved.at(-1)!) : ''))
      : active
    persist(cache, { tabs: saved, active: last, session: selected, place, visible })
  }, [cache, tabs, active, selected, place, visible])
  useEffect(() => {
    persist('panels', layout)
  }, [layout])
  useEffect(() => {
    document.title =
      (main ? session?.name : active ? basename(active.slice(1)) : project.name) + ' · OpenDeck'
    document.querySelector('.tab.active')?.scrollIntoView({ inline: 'nearest', block: 'nearest' })
  }, [active, project.name, main, session?.name])
  useEffect(() => {
    if (!compact) desktopPanels.current = { left, right }
  }, [compact, left, right])
  useEffect(() => {
    let wasCompact = window.innerWidth < 920
    const listener = () => {
      const nowCompact = window.innerWidth < 920
      setWidth(window.innerWidth)
      if (nowCompact === wasCompact) return
      wasCompact = nowCompact
      showLeft(!nowCompact && desktopPanels.current.left)
      showRight(!nowCompact && desktopPanels.current.right)
    }
    window.addEventListener('resize', listener)
    return () => window.removeEventListener('resize', listener)
  }, [])
  const triedRestore = useRef(false)
  const reload = useCallback(async () => {
    const n = ++latest.current
    try {
      const list = await api<TerminalSession[]>('sessions', { project: project.id })
      if (n === latest.current) {
        setSessions(list)
        setOffline(false)
        triedRestore.current = false
      }
    } catch (e) {
      if (n !== latest.current) return
      setOffline(true)
      // A Web restart leaves agentd running. Revalidate a remembered root
      // once, without reopening paths someone has removed from the list.
      if (e instanceof ApiError && e.status === 403 && !triedRestore.current) {
        triedRestore.current = true
        try {
          await updateWorkspaces({ op: 'select', id: project.id })
        } catch (err) {
          setError(message(err))
        }
      }
    }
  }, [project.id])
  useEffect(() => {
    void reload()
    const id = setInterval(reload, 3200)
    return () => {
      clearInterval(id)
      latest.current++
    }
  }, [reload])
  useEffect(() => {
    function guard(e: BeforeUnloadEvent) {
      if (dirty.length) {
        e.preventDefault()
        e.returnValue = ''
      }
    }
    window.addEventListener('beforeunload', guard)
    return () => window.removeEventListener('beforeunload', guard)
  }, [dirty])
  const clear = () => !dirty.length || confirm('Discard unsaved changes in this workspace?')
  const close = (id: string) => {
    if (dirty.includes(id) && !confirm('Discard unsaved changes to ' + basename(id) + '?')) return
    setDirty((d) => d.filter((x) => x !== id))
    const others = tabs.filter((t) => key(t) !== id)
    visited.current = visited.current.filter((t) => t !== id)
    if (active === id)
      select(
        visited.current.find((t) => others.some((tab) => key(tab) === t)) ??
          (others.length ? key(others.at(-1)!) : ''),
      )
    setTabs(others)
  }
  const move = (p: Place) => {
    show(true)
    placeAt(p)
    if (p === 'right') {
      showRight(true)
      if (compact) showLeft(false)
    }
    if (p === 'main' || (compact && p === 'bottom')) showRight(false)
  }
  const start = async (preset: string, to: Place = preset === 'herdr' ? 'main' : 'right') => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const s = await api<TerminalSession>('sessions', {}, { op: 'create', preset, project: project.id })
      pick(s.id)
      move(to)
      await reload()
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  const end = async () => {
    if (
      !session ||
      (session.exit === null &&
        !confirm('End ' + session.name + ' in ' + project.name + '? The running process will stop.'))
    )
      return
    try {
      await api('sessions', {}, { op: 'end', project: project.id, id: selected })
      await reload()
    } catch (e) {
      setError(message(e))
    }
  }
  const panel = (p: Place) =>
    session &&
    place === p &&
    visible && (
      <Suspense fallback={<Loading />}>
        <TerminalView
          key={session.id}
          session={session}
          input={terminalInput}
          project={project}
          open={open}
          openDirectory={openDirectory}
          place={p}
          move={move}
          hide={() => show(false)}
          end={end}
        />
      </Suspense>
    )
  const toggleSide = (side: 'left' | 'right') => {
    if (side === 'left') {
      showLeft(!left)
      if (compact) showRight(false)
    } else {
      showRight(!right)
      if (compact) showLeft(false)
    }
  }
  const change = (side: keyof typeof layout) => (v: number) => setLayout((p) => ({ ...p, [side]: v }))
  const leftSize = dim(layout.left, 175, Math.min(460, width * 0.32))
  const rightSize = dim(layout.right, 286, Math.min(760, width * 0.47))
  return (
    <div className="workspace">
      {draft && (
        <ReferenceDialog draft={draft} input={terminalInput} close={() => setDraft(undefined)} />
      )}
      <header className="appbar">
        <Brand />
        <i className="divider" />
        <WorkspacePicker
          projects={info.projects}
          project={project}
          view={picker}
          setView={setPicker}
          choose={choose}
          canLeave={clear}
          help={() => setHelp(true)}
          logout={logout}
        />
        <div className="flex" />
        <button className="connection" onClick={() => setHelp(true)}>
          {offline ? <WifiOff /> : <i className="dot live" />}
          <span>{offline ? 'Reconnecting' : 'Connected'}</span>
        </button>
        <i className="divider" />
        <Icon label="Toggle files" aria-pressed={left} onClick={() => toggleSide('left')}>
          <PanelLeft />
        </Icon>
        <Icon
          label="Toggle bottom terminal"
          aria-pressed={bottom}
          onClick={() => {
            if (bottom) show(false)
            else if (session) move('bottom')
            else void start('shell', 'bottom')
          }}
        >
          <PanelBottom />
        </Icon>
        {alerts > 0 && (
          <button
            className="row"
            onClick={() => {
              showRight(true)
              if (compact) showLeft(false)
            }}
          >
            <i className="dot attention" />
            {alerts} {alerts === 1 ? 'alert' : 'alerts'}
          </button>
        )}
        <Icon label="Toggle sessions" aria-pressed={right} onClick={() => toggleSide('right')}>
          <PanelRight />
        </Icon>
      </header>
      {error && <ErrorNote text={error} close={() => setError('')} />}
      <div className="panels">
        {compact && (left || right) && (
          <button
            aria-label="Close panel"
            className="scrim"
            onClick={() => {
              showLeft(false)
              showRight(false)
            }}
          />
        )}
        {left && (
          <aside className="left-panel" style={{ width: compact ? 'min(86vw,315px)' : leftSize }}>
            <Explorer
              openFolder={() => setPicker('open')}
              project={project}
              objects={info.objects}
              reveal={reveal}
              selected={active.startsWith('@') ? active : active.slice(1)}
              open={open}
            />
            {!compact && <Resize side="left" value={leftSize} change={change('left')} />}
          </aside>
        )}
        <main>
          <div className="tabbar">
            {tabs.map((t) => (
              <div key={key(t)} className={'tab ' + (active === key(t) && !main ? 'active' : '')}>
                <button
                  title={t.preview ? t.preview.root + '/' + t.path : t.path}
                  onClick={() => open(t.path, t.object, t.preview)}
                >
                  {dirty.includes(key(t)) ? '• ' : ''}
                  {basename(t.path)}
                </button>
                <Icon label={'Close ' + basename(t.path)} onClick={() => close(key(t))}>
                  <X />
                </Icon>
              </div>
            ))}
            {main && (
              <div className="tab active">
                <Terminal />
                {session?.name}
                <Icon label="Dock terminal" onClick={() => move('right')}>
                  <X />
                </Icon>
              </div>
            )}
          </div>
          <div className="stage">
            {!main && !tabs.length && (
              <div className="empty">
                <Layers />
                <h1>{project.name}</h1>
                <p>Choose a file or start a terminal</p>
                <button
                  onClick={() => {
                    showLeft(true)
                    if (compact) showRight(false)
                  }}
                >
                  <FileSearch />
                  Browse files
                  <ChevronRight />
                </button>
                <button onClick={() => start('shell', 'main')}>
                  <SquareTerminal />
                  New terminal
                  <ChevronRight />
                </button>
                <button onClick={() => setHelp(true)}>
                  <FileText />
                  Workspace details
                  <ChevronRight />
                </button>
              </div>
            )}
            {tabs.map((t) => {
              const fileProject = t.preview ?? project
              const id = key(t),
                here = active === id && !main
              const reference: ReferenceAction = (at) => {
                const target =
                  visible &&
                  (place === 'bottom' || (place === 'right' && right)) &&
                  session?.exit === null
                    ? session
                    : undefined
                setDraft({ text: describeReference(fileProject.root, t.path, t.object, at), target })
              }
              // Open restored files on demand. Retain drafts and the most recent working set.
              if (active !== id && !visited.current.includes(id) && !dirty.includes(id)) return null
              return (
                <section key={id} className="document" hidden={!here}>
                  {t.preview && (
                    <div className="external-file" title={t.preview.root + '/' + t.path}>
                      Read only · {t.preview.root}/{t.path}
                    </div>
                  )}
                  <Suspense fallback={<Loading />}>
                    {isDataset(t.path) || t.object ? (
                      <Dataset
                        reference={reference}
                        source={{ project: fileProject.id, path: t.path, object: t.object }}
                        root={fileProject.root}
                        open={t.preview ? undefined : open}
                        visible={here}
                      />
                    ) : (
                      <Viewer
                        opened={
                          here
                            ? tabs.filter((tab) => !tab.object && !tab.preview).map((tab) => tab.path)
                            : []
                        }
                        reference={reference}
                        project={fileProject}
                        path={t.path}
                        open={t.preview ? undefined : open}
                        visible={here}
                        dirty={(v) =>
                          setDirty((d) =>
                            v ? (d.includes(id) ? d : [...d, id]) : d.filter((x) => x !== id),
                          )
                        }
                      />
                    )}
                  </Suspense>
                </section>
              )
            })}
            {main && panel('main')}
          </div>
          {bottom && (
            <section
              className="bottom-panel"
              style={{ height: dim(layout.bottom, 145, window.innerHeight * 0.68) }}
            >
              {panel('bottom')}
              <Resize side="bottom" value={layout.bottom} change={change('bottom')} />
            </section>
          )}
        </main>
        {right && (
          <aside className="right-panel" style={{ width: compact ? 'min(94vw,460px)' : rightSize }}>
            <div className="panel-heading">
              <h2>Sessions</h2>
              <Menu label="New session" trigger={<Plus />}>
                <Presets start={start} />
              </Menu>
            </div>
            <div className="sessions">
              {sessions.map((s) => (
                <button
                  key={s.id}
                  className={'session ' + (selected === s.id && visible ? 'selected' : '')}
                  title={s.name + ' · PID ' + s.pid}
                  onClick={() => {
                    pick(s.id)
                    move('right')
                  }}
                >
                  <i
                    className={
                      'dot ' +
                      (s.exit !== null
                        ? s.exit === 0
                          ? 'finished'
                          : 'failed'
                        : s.bell
                          ? 'attention'
                          : 'live')
                    }
                  />
                  <Terminal />
                  <span>{s.name}</span>
                  <small>
                    {s.exit !== null
                      ? s.exit === 0
                        ? 'Done'
                        : 'Exit ' + s.exit
                      : s.bell
                        ? 'Alert'
                        : s.shellState === 'prompt'
                          ? 'At prompt'
                          : s.shellState === 'running'
                            ? 'Running'
                            : age(s.created)}
                  </small>
                </button>
              ))}
              {!sessions.length && (
                <button className="start-session" disabled={busy} onClick={() => start('shell')}>
                  <Terminal />
                  {busy ? 'Starting…' : 'New terminal'}
                  <Plus />
                </button>
              )}
            </div>
            {panel('right')}
            {!compact && <Resize side="right" value={rightSize} change={change('right')} />}
          </aside>
        )}
      </div>
      {help && (
        <div className="overlay" onClick={() => setHelp(false)}>
          <div
            className="modal"
            role="dialog"
            aria-label="Workspace details"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="row">
              <Brand />
              <span className="flex" />
              <Icon label="Close details" onClick={() => setHelp(false)}>
                <X />
              </Icon>
            </div>
            <p>
              v{info.version} · {info.platform}
            </p>
            <h2>{project.name}</h2>
            <code>{project.root}</code>
            <p>Use Open Folder to switch to another directory on this host.</p>
            <button
              className="secondary"
              onClick={() => {
                setHelp(false)
                setPicker('manage')
              }}
            >
              Manage Workspaces
            </button>
            <p>Closing a view detaches the terminal. Use the stop button to end a running process.</p>
            <p>Terminals run with your host account’s permissions.</p>
            <button
              className="secondary"
              onClick={() => {
                if (clear()) logout()
              }}
            >
              <LogOut />
              Sign out
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
