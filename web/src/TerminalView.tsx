import { useEffect, useRef, useState } from 'react'
import { Terminal, type IMarker } from '@xterm/xterm'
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
      allowProposedApi: true,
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
      for (let i = 0; i < data.length;) {
        let end = Math.min(data.length, i + 8192)
        // Preserve surrogate pairs when chunking pasted text.
        if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1])) end--
        send({ op: 'input', data: data.slice(i, end) })
        i = end
      }
    })
    // Link relative paths only when we have the shell's directory for that specific line.
    // A marker follows scrollback and is discarded on terminal reset or history eviction.
    const dirs: { marker: IMarker; base?: string }[] = []
    term.parser.registerOscHandler(7, (raw) => {
      if (term.buffer.active.type !== 'normal') return false
      let base: string | undefined
      try {
        const u = new URL(raw)
        if (u.protocol === 'file:') {
          const path = decodeURIComponent(u.pathname).replace(/\/$/, '')
          base = relative('', path + '/__cwd__', project.root)
        }
      } catch {
        /* Unknown path: ask rather than reusing an older working directory. */
      }
      if (dirs.length >= 512) dirs.shift()?.marker.dispose()
      dirs.push({ marker: term.registerMarker(), base })
      return true
    })
    term.registerLinkProvider({
      provideLinks(y, callback) {
        const line = term.buffer.active.getLine(y - 1)
        if (!line) {
          callback(undefined)
          return
        }
        const source =
          term.buffer.active.type === 'normal'
            ? dirs.findLast((d) => d.marker.line >= 0 && d.marker.line < y)?.base
            : undefined
        let text = ''
        const cells: number[] = []
        for (let x = 0; x < line.length; x++) {
          const cell = line.getCell(x)
          if (!cell || cell.getWidth() === 0) continue
          const chars = cell.getChars() || ' '
          for (let j = 0; j < chars.length; j++) cells.push(x + 1)
          text += chars
        }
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
              range: {
                start: { x: cells[hit.index!], y },
                end: { x: cells[hit.index! + hit[0].length - 1], y },
              },
              activate: () => {
                const file = relative(source ?? '', path, project.root)
                if (!file) {
                  setLocate(path)
                  return
                }
                if (!source && !path.startsWith('/') && !/^[a-z]:/i.test(path)) {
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
          dirs.length = 0
          term.reset()
          term.resize(m.size[1], m.size[0])
        }
        if (!writable && (term.cols !== m.size[1] || term.rows !== m.size[0]))
          term.resize(m.size[1], m.size[0])
        const data = Uint8Array.from(atob(m.data), (c) => c.charCodeAt(0))
        term.write(data, () => {
          if (stopped || socket !== ws) return
          connecting = false
          if (gained && writable) {
            resize()
            if (!document.activeElement?.matches('input,textarea,[contenteditable="true"]')) term.focus()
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
