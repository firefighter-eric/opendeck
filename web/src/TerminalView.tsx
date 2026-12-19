import { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { Expand, PanelBottom, PanelRight, Square, X, ShieldAlert } from 'lucide-react'
import { api, relative, url, type Project, type TerminalSession, type OpenFile, type Place } from './api'
import { Icon } from './ui'

function useLatest<T>(value: T) {
  const ref = useRef(value)
  useEffect(() => {
    ref.current = value
  }, [value])
  return ref
}
export default function TerminalView({
  project,
  session,
  open,
  place,
  move,
  hide,
  end,
}: {
  project: Project
  session: TerminalSession
  open: OpenFile
  place: Place
  move: (p: Place) => void
  hide: () => void
  end: () => void
}) {
  const el = useRef<HTMLDivElement>(null)
  const [status, setStatus] = useState('Connecting…'),
    [canWrite, setWrite] = useState(false),
    [gap, setGap] = useState(false)
  const [locate, setLocate] = useState('')
  const opener = useLatest(open),
    claim = useRef(() => {})
  const exited = session.exit !== null
  useEffect(() => {
    if (!el.current) return
    const term = new Terminal({
      fontFamily: '"SFMono-Regular", Menlo, Consolas, monospace',
      fontSize: 13,
      lineHeight: 1.24,
      scrollback: 4000,
      cursorBlink: true,
      cursorStyle: 'block',
      theme: {
        background: '#ffffff',
        foreground: '#191d28',
        cursor: '#2c2e38',
        selectionBackground: '#dedaff',
        black: '#171b24',
        brightBlack: '#697180',
        blue: '#4341bf',
        green: '#167948',
        red: '#bc353e',
        yellow: '#8d6108',
        magenta: '#923c91',
        cyan: '#097780',
      },
      allowProposedApi: false,
      allowTransparency: false,
      linkHandler: { activate: () => {}, allowNonHttpProtocols: false },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(el.current)
    let socket: WebSocket | undefined,
      stopped = false,
      writable = false,
      retry = 0,
      connecting = false,
      alive = true
    const send = (p: object) => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(p))
    }
    claim.current = () => send({ op: 'claim' })
    const resize = () => {
      if (!writable || !el.current?.clientWidth || !el.current.clientHeight) return
      fit.fit()
      send({ op: 'resize', cols: term.cols, rows: term.rows })
    }
    const obs = new ResizeObserver(() => resize())
    obs.observe(el.current)
    term.onData((data) => {
      if (!writable || connecting) return
      for (let i = 0; i < data.length; i += 8192) send({ op: 'input', data: data.slice(i, i + 8192) })
    })
    term.registerLinkProvider({
      provideLinks(y, callback) {
        const text = term.buffer.active.getLine(y - 1)?.translateToString(true) ?? ''
        const hits = Array.from(
          text.matchAll(
            /(["'])([^"'\n]+\.[A-Za-z0-9]{1,10})\1|(?:[^\s:'"<>(){}|]+\.[A-Za-z0-9]{1,10})(?=[:\s,;)}'"]|$)/gu,
          ),
        )
        callback(
          hits.map((hit) => {
            const path = hit[2] ?? hit[0]
            return {
              text: path,
              range: { start: { x: hit.index! + 1, y }, end: { x: hit.index! + hit[0].length, y } },
              activate: () => {
                const file = relative('', path, project.root)
                if (!file) {
                  setLocate(path)
                  return
                }
                if (!path.startsWith('/') && !/^[a-z]:/i.test(path)) {
                  setLocate(file)
                  return
                }
                api('stat', { project: project.id, path: file })
                  .then(() => opener.current(file))
                  .catch(() => setLocate(path))
              },
            }
          }),
        )
      },
    })
    function connect() {
      connecting = true
      const address = new URL(url('attach', { project: project.id, id: session.id }), location.href)
      address.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
      const ws = new WebSocket(address)
      socket = ws
      ws.onmessage = (event) => {
        if (stopped || socket !== ws) return
        const m = JSON.parse(event.data)
        const gained = !writable && m.owner
        writable = m.owner && m.exit === null
        setWrite(writable)
        setStatus(m.exit !== null ? 'Exited ' + m.exit : writable ? '' : 'Read only')
        if (m.gap) setGap(true)
        if (m.reset) {
          term.reset()
          term.resize(m.size[1], m.size[0])
        }
        if (!writable && term.cols !== m.size[1]) term.resize(m.size[1], m.size[0])
        const data = Uint8Array.from(atob(m.data), (c) => c.charCodeAt(0))
        term.write(data, () => {
          if (stopped || socket !== ws) return
          connecting = false
          if (gained && writable) {
            resize()
            term.focus()
          }
        })
        if (m.exit !== null) alive = false
      }
      ws.onclose = () => {
        if (stopped || !alive) return
        writable = false
        setWrite(false)
        setStatus('Reconnecting…')
        retry = window.setTimeout(connect, 1600)
      }
      ws.onerror = () => ws.close()
    }
    connect()
    return () => {
      stopped = true
      clearTimeout(retry)
      obs.disconnect()
      socket?.close()
      term.dispose()
    }
  }, [session.id, project.id, project.root, opener])
  return (
    <div className="terminal-view">
      <div className="term-heading">
        <strong>{session.name}</strong>
        {status && <span className="subtle">{status}</span>}
        {!canWrite && !exited && status === 'Read only' && (
          <button className="small" onClick={() => claim.current()}>
            Take control
          </button>
        )}
        <span className="flex" />
        {place !== 'bottom' && (
          <Icon label="Move to bottom" onClick={() => move('bottom')}>
            <PanelBottom />
          </Icon>
        )}
        {place !== 'right' && (
          <Icon label="Move to side" onClick={() => move('right')}>
            <PanelRight />
          </Icon>
        )}
        {place !== 'main' && (
          <Icon label="Expand terminal" onClick={() => move('main')}>
            <Expand />
          </Icon>
        )}
        <Icon label={exited ? 'Remove session' : 'End session'} onClick={end}>
          <Square size={13} />
        </Icon>
        <Icon label="Detach terminal" onClick={hide}>
          <X />
        </Icon>
      </div>
      {gap && (
        <button className="note" onClick={() => setGap(false)}>
          <ShieldAlert />
          Output skipped · current screen restored
        </button>
      )}
      {locate && (
        <form
          className="locate"
          onSubmit={(e) => {
            e.preventDefault()
            const p = relative('', locate, project.root)
            if (p) {
              opener.current(p)
              setLocate('')
            }
          }}
        >
          <label>
            Confirm project path
            <input autoFocus value={locate} onChange={(e) => setLocate(e.target.value)} />
          </label>
          <button>Open</button>
          <button type="button" onClick={() => setLocate('')}>
            Cancel
          </button>
        </form>
      )}
      <div className="xterm-host" ref={el} />
    </div>
  )
}
