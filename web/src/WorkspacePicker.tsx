import { useEffect, useRef, useState } from 'react'
import {
  ArrowRight,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  Folders,
  HelpCircle,
  House,
  LogOut,
  RefreshCw,
  Search,
  X,
} from 'lucide-react'
import { api, ApiError, message, updateWorkspaces, type Project, type WorkspaceAction } from './api'
import { Brand, ErrorNote, Icon, Loading, Menu } from './ui'
import './workspaces.css'

export type PickerView = 'open' | 'manage' | { folder: string } | null
export type Choose = (projects: Project[], id: string) => void
type Props = {
  projects: Project[]
  choose: Choose
  logout: () => void
}

export function EmptyWorkspace(props: Props) {
  const [view, setView] = useState<PickerView>(null)
  return (
    <div className="workspace">
      <header className="appbar">
        <Brand />
        <i className="divider" />
        <WorkspacePicker {...props} view={view} setView={setView} canLeave={() => true} />
      </header>
      <div className="empty">
        <FolderOpen />
        <h1>Open a workspace</h1>
        <p>Choose a folder on the OpenDeck host.</p>
        <button onClick={() => setView('open')}>
          <FolderOpen />
          Open Folder…
          <ChevronRight />
        </button>
        {props.projects.length > 0 && (
          <button onClick={() => setView('manage')}>
            <Folders />
            Manage Workspaces…
            <ChevronRight />
          </button>
        )}
      </div>
    </div>
  )
}

export function WorkspacePicker({
  projects,
  project,
  view,
  setView,
  choose,
  logout,
  help,
  canLeave,
}: Props & {
  project?: Project
  view: PickerView
  setView: (view: PickerView) => void
  help?: () => void
  canLeave: () => boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [filter, setFilter] = useState('')
  const [remove, setRemove] = useState<Project>()
  const recent = projects.filter((p) => p.id !== project?.id).slice(0, 5)
  const query = filter.trim().toLowerCase()
  const shown = projects.filter((p) => p.root.toLowerCase().includes(query))
  useEffect(() => {
    if (!view) return
    const el = dialog.current!
    el.showModal()
    const input = el.querySelector('input')
    input?.focus()
    input?.select()
    function unpaired() {
      setView(null)
      setRemove(undefined)
      setError('')
    }
    window.addEventListener('unpaired', unpaired)
    return () => {
      window.removeEventListener('unpaired', unpaired)
      el.close()
    }
  }, [view, setView])
  function show(next: PickerView) {
    setError('')
    setFilter('')
    setRemove(undefined)
    setView(next)
  }
  async function change(action: WorkspaceAction) {
    if (busy) return
    if (action.op === 'select' && action.id === project?.id) return show(null)
    const stays =
      action.op === 'remove'
        ? action.id !== project?.id
        : action.op === 'open' && action.path === project?.root
    if (!stays && !canLeave()) return
    setError('')
    setBusy(true)
    try {
      const updated = await updateWorkspaces(action)
      const removing = action.op === 'remove'
      const selected = removing ? project?.id : updated[0].id
      if (!removing || !updated.length || action.id === project?.id) show(null)
      else setRemove(undefined)
      if (removing && project && action.id !== project.id && !updated.some((p) => p.id === project.id)) {
        // Another window closed this workspace. Keep local drafts mounted.
        choose([...updated, project], project.id)
      } else choose(updated, selected ?? '')
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return
      if (!view) setView('manage')
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  function item(p: Project) {
    const current = project?.id === p.id
    return (
      <button
        className="workspace-entry"
        title={p.root}
        key={p.id}
        disabled={busy}
        aria-current={current || undefined}
        onClick={() => change({ op: 'select', id: p.id })}
      >
        <Folder />
        <span>
          <strong>{p.name}</strong>
          <small dir="auto">{p.root}</small>
        </span>
        {current && <Check />}
      </button>
    )
  }
  return (
    <>
      <Menu
        align="left"
        label="Switch project"
        buttonClass="project-button"
        trigger={
          <>
            <Folder />
            <span>{project?.name ?? 'Workspaces'}</span>
            <ChevronDown />
          </>
        }
      >
        <div className="workspace-list">
          {project && item(project)}
          <button disabled={busy} onClick={() => show('open')}>
            <FolderOpen />
            Open Folder…
          </button>
          {recent.length > 0 && (
            <>
              <hr />
              <div className="recent-label">Recent workspaces</div>
              {recent.map(item)}
            </>
          )}
          <hr />
          <button disabled={busy} onClick={() => show('manage')}>
            <Folders />
            Manage Workspaces…
          </button>
          {help && (
            <button onClick={help}>
              <HelpCircle />
              Workspace details
            </button>
          )}
          <button
            onClick={() => {
              if (canLeave()) logout()
            }}
          >
            <LogOut />
            Sign out
          </button>
        </div>
      </Menu>
      {view && (
        <dialog
          ref={dialog}
          className="workspace-picker"
          aria-labelledby="workspace-dialog-title"
          onCancel={(e) => {
            e.preventDefault()
            if (!busy) show(null)
          }}
          onClick={(e) => {
            if (e.target === dialog.current && !busy) show(null)
          }}
        >
          <div className="picker-body" key={typeof view === 'object' ? view.folder : view}>
            <header>
              {view === 'manage' ? <Folders /> : <FolderOpen />}
              <h2 id="workspace-dialog-title">
                {view === 'manage' ? 'Manage Workspaces' : 'Open Folder'}
              </h2>
              <Icon label="Close dialog" disabled={busy} onClick={() => show(null)}>
                <X />
              </Icon>
            </header>
            {error && <ErrorNote text={error} close={() => setError('')} />}
            {view !== 'manage' ? (
              <FolderBrowser
                initial={typeof view === 'object' ? view.folder : (project?.root ?? '~')}
                busy={busy}
                clearError={() => setError('')}
                open={(path) => change({ op: 'open', path })}
                cancel={() => show(null)}
              />
            ) : (
              <>
                <label className="workspace-filter">
                  <Search />
                  <input
                    type="search"
                    aria-label="Filter workspaces"
                    placeholder="Filter by name or path"
                    value={filter}
                    onChange={(e) => {
                      setFilter(e.target.value)
                      setRemove(undefined)
                    }}
                  />
                </label>
                <div className="picker-rows scroll">
                  {shown.map((p) => (
                    <div className="manage-entry" key={p.id}>
                      {item(p)}
                      <Icon
                        label={'Remove ' + p.name + ' from list'}
                        disabled={busy}
                        onClick={() => setRemove(p)}
                      >
                        <X />
                      </Icon>
                    </div>
                  ))}
                  {!shown.length && (
                    <p>{projects.length ? 'No matching workspaces' : 'No workspaces yet'}</p>
                  )}
                </div>
                {remove ? (
                  <footer className="confirm-removal">
                    <div role="alert">
                      <strong>Remove {remove.name} from the list?</strong>
                      <small>{remove.root}</small>
                      Files and running sessions will stay on the host.
                    </div>
                    <button className="secondary" disabled={busy} onClick={() => setRemove(undefined)}>
                      Cancel
                    </button>
                    <button
                      className="primary"
                      disabled={busy}
                      onClick={() => change({ op: 'remove', id: remove.id })}
                    >
                      Remove
                    </button>
                  </footer>
                ) : (
                  <footer>
                    <small className="flex">
                      {projects.length} {projects.length === 1 ? 'workspace' : 'workspaces'}
                    </small>
                    <button className="primary" disabled={busy} onClick={() => show('open')}>
                      <FolderOpen />
                      Open Folder…
                    </button>
                  </footer>
                )}
              </>
            )}
          </div>
        </dialog>
      )}
    </>
  )
}

type FolderPage = {
  path: string
  parent: string | null
  separator: string
  folders: string[]
  next: string | null
  blocked: string | null
}

function FolderBrowser({
  initial,
  busy,
  clearError,
  open,
  cancel,
}: {
  initial: string
  busy: boolean
  clearError: () => void
  open: (path: string) => void
  cancel: () => void
}) {
  const [request, navigate] = useState<{ path: string; cursor?: string }>({ path: initial })
  const [path, setPath] = useState(initial)
  const [page, setPage] = useState<FolderPage>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [hidden, setHidden] = useState(false)
  const rows = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const abort = new AbortController()
    setLoading(true)
    setError('')
    if (!request.cursor) {
      setPage(undefined)
      rows.current?.scrollTo(0, 0)
    }
    api<FolderPage>('folders', {}, request, AbortSignal.any([abort.signal, AbortSignal.timeout(12000)]))
      .then((next) => {
        if (abort.signal.aborted) return
        setPath((value) => (value === request.path ? next.path : value))
        setPage((current) => ({
          ...next,
          folders: [
            ...new Set([...(request.cursor && current ? current.folders : []), ...next.folders]),
          ],
        }))
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(message(e))
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false)
      })
    return () => abort.abort()
  }, [request])
  function go(target: string) {
    clearError()
    setPath(target)
    navigate({ path: target })
  }
  const edited = path !== page?.path
  const folders =
    page?.folders
      .filter((f) => hidden || !f.startsWith('.'))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true })) ?? []
  return (
    <>
      <form
        className="folder-path"
        onSubmit={(e) => {
          e.preventDefault()
          if (path) go(path)
        }}
      >
        <Icon label="Home folder" onClick={() => go('~')}>
          <House />
        </Icon>
        <Icon
          label="Parent folder"
          disabled={!page?.parent}
          onClick={() => page?.parent && go(page.parent)}
        >
          <ArrowUp />
        </Icon>
        <label>
          <input
            aria-label="Host folder path"
            placeholder="Enter a host path, e.g. ~/projects"
            spellCheck={false}
            autoComplete="off"
            value={path}
            onChange={(e) => {
              setPath(e.target.value)
              clearError()
              setError('')
            }}
          />
          <Icon
            label={edited ? 'Go to folder' : 'Refresh folder'}
            disabled={!path}
            onClick={() => go(path)}
          >
            {edited ? <ArrowRight /> : <RefreshCw />}
          </Icon>
        </label>
      </form>
      {error && <ErrorNote text={error} retry={() => go(path)} />}
      <div className="picker-rows scroll" ref={rows} aria-label="Host folders" aria-busy={loading}>
        {page &&
          folders.map((name) => (
            <button
              className="folder-entry"
              key={name}
              title={name}
              onClick={() =>
                go(page.path + (page.path.endsWith(page.separator) ? '' : page.separator) + name)
              }
            >
              <Folder />
              <span>{name}</span>
              <ChevronRight />
            </button>
          ))}
        {loading ? (
          <Loading />
        ) : (
          page &&
          !error && (
            <>
              {!folders.length && (
                <p>{page.next ? 'No folders on this page' : 'No visible subfolders'}</p>
              )}
              {page.next && (
                <button
                  className="more"
                  onClick={() => navigate({ path: page.path, cursor: page.next! })}
                >
                  Load more
                </button>
              )}
            </>
          )
        )}
      </div>
      <footer>
        {!edited && page?.blocked && (
          <small className="folder-hint">
            Choose a subfolder. This folder contains private OpenDeck data.
          </small>
        )}
        <label className="show-hidden">
          <input type="checkbox" checked={hidden} onChange={(e) => setHidden(e.target.checked)} />
          Show hidden
        </label>
        <div className="flex" />
        <button className="secondary" disabled={busy} onClick={cancel}>
          Cancel
        </button>
        <button
          className="primary"
          disabled={busy || !path || (!edited && !!page?.blocked)}
          onClick={() => open(path)}
        >
          {busy ? 'Opening…' : 'Open'}
        </button>
      </footer>
    </>
  )
}
