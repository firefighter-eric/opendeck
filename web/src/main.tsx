import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Check, Copy, ArrowRight } from 'lucide-react'
import {
  api,
  nonce,
  load,
  persist,
  message,
  ApiError,
  activeProject,
  updateWorkspaces,
  type Project,
  type Info,
} from './api'
import { Brand, Icon, ErrorNote, Loading } from './ui'
import Workspace from './Workspace'
import { EmptyWorkspace } from './WorkspacePicker'
import './styles.css'

function Pair({ ready }: { ready: () => void }) {
  const [code, setCode] = useState(''),
    [copied, setCopied] = useState(false),
    [error, setError] = useState(''),
    [attempt, retry] = useState(0)
  useEffect(() => {
    const abort = new AbortController()
    const key = nonce()
    let timer = 0
    async function request(code?: string) {
      try {
        const result = await api<{ ready?: boolean; code?: string }>(
          'pair',
          {},
          { nonce: key, code },
          abort.signal,
        )
        if (abort.signal.aborted) return
        if (result.ready) {
          ready()
          return
        }
        if (result.code) setCode(result.code)
        timer = window.setTimeout(() => request(result.code ?? code), 1500)
      } catch (e) {
        if (!abort.signal.aborted) setError(message(e))
      }
    }
    void request()
    return () => {
      abort.abort()
      clearTimeout(timer)
    }
  }, [attempt, ready])
  const command = 'opendeck approve ' + code
  return (
    <div className="welcome">
      <section>
        <Brand />
        <h1>Connect this browser</h1>
        <p>Run this command on the OpenDeck host. Approve only a browser you recognize.</p>
        {code && (
          <div className="command">
            <code>{command}</code>
            <Icon
              label="Copy command"
              onClick={() => {
                void navigator.clipboard?.writeText(command).then(() => setCopied(true))
              }}
            >
              {copied ? <Check /> : <Copy />}
            </Icon>
          </div>
        )}
        {error ? (
          <ErrorNote
            text={error}
            retry={() => {
              setError('')
              setCode('')
              setCopied(false)
              retry((v) => v + 1)
            }}
          />
        ) : (
          <p className="row">
            <ArrowRight />
            Waiting for approval · code valid for 3 minutes
          </p>
        )}
      </section>
    </div>
  )
}
function App() {
  const [initial] = useState(() => load('project', ''))
  const [info, setInfo] = useState<Info>()
  const [project, setProject] = useState(initial)
  const [notice, setNotice] = useState('')
  const [pair, setPair] = useState(false),
    [error, setError] = useState('')
  useEffect(() => {
    function login() {
      setPair(true)
    }
    window.addEventListener('unpaired', login)
    const abort = new AbortController()
    api<Info>('info', {}, undefined, abort.signal)
      .then(async (value) => {
        const last = value.projects.find((p) => p.id === initial)
        if (last && !last.opened) {
          try {
            value.projects = await updateWorkspaces({ op: 'select', id: last.id }, abort.signal)
          } catch (e) {
            if (!abort.signal.aborted) setNotice('Could not restore ' + last.name + '. ' + message(e))
          }
        }
        if (!abort.signal.aborted) setInfo(value)
      })
      .catch((e) => {
        if (!abort.signal.aborted && !(e instanceof ApiError && e.status === 401)) setError(message(e))
      })
    return () => {
      abort.abort()
      window.removeEventListener('unpaired', login)
    }
  }, [initial])
  if (error) return <ErrorNote text={error} retry={() => location.reload()} />
  if (!info && !pair) return <Loading />
  const chosen = info && activeProject(info.projects, project)
  const choose = (projects: Project[], id: string) => {
    const next = activeProject(projects, id)?.id ?? ''
    persist('project', next)
    setProject(next)
    setInfo((prev) => prev && { ...prev, projects })
    setNotice('')
  }
  const logout = () => api('logout', {}, {}).finally(() => location.reload())
  return (
    <>
      {notice && (
        <div className="restore-note">
          <ErrorNote text={notice} close={() => setNotice('')} />
        </div>
      )}
      {info &&
        (chosen ? (
          <Workspace key={chosen.id} info={info} project={chosen} choose={choose} logout={logout} />
        ) : (
          <EmptyWorkspace projects={info.projects} choose={choose} logout={logout} />
        ))}
      {pair && <Pair ready={connected} />}
    </>
  )
  function connected() {
    if (info) {
      setPair(false)
      return
    }
    location.reload()
  }
}
createRoot(document.getElementById('root')!).render(<App />)
