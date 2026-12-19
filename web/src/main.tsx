import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Check, Copy, ArrowRight } from 'lucide-react'
import { api, nonce, load, persist, message, ApiError, type Info } from './api'
import { Brand, Icon, ErrorNote, Loading } from './ui'
import Workspace from './Workspace'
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
  const [info, setInfo] = useState<Info>(),
    [project, setProject] = useState(() => load('project', ''))
  const [pair, setPair] = useState(false),
    [error, setError] = useState('')
  useEffect(() => {
    function login() {
      setPair(true)
    }
    window.addEventListener('unpaired', login)
    api<Info>('info')
      .then(setInfo)
      .catch((e) => {
        if (!(e instanceof ApiError && e.status === 401)) setError(message(e))
      })
    return () => window.removeEventListener('unpaired', login)
  }, [])
  if (error) return <ErrorNote text={error} retry={() => location.reload()} />
  if (!info && !pair) return <Loading />
  const chosen = info?.projects.find((p) => p.id === project) ?? info?.projects[0]
  return (
    <>
      {info && chosen && (
        <Workspace
          key={chosen.id}
          info={info}
          project={chosen}
          choose={(id) => {
            persist('project', id)
            setProject(id)
          }}
          logout={() => api('logout', {}, {}).finally(() => location.reload())}
        />
      )}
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
