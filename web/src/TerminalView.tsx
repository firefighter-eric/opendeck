import { useCallback, useEffect, useRef, useState } from 'react'
import { Terminal, type IMarker } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { Expand, PanelBottom, PanelRight, Square, X, ShieldAlert } from 'lucide-react'
import {
  api,
  ApiError,
  message,
  url,
  type Project,
  type TerminalSession,
  type OpenFile,
  type Place,
} from './api'
import { Icon } from './ui'
import { fileURI, terminalLinks } from './terminalLinks'
import TerminalFile, { type FilePrompt } from './TerminalFile'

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
  const [prompt, setPrompt] = useState<FilePrompt>()
  const request = useRef<AbortController | undefined>(undefined)
  const cancel = useCallback(() => {
    request.current?.abort()
    setPrompt(undefined)
  }, [])
  const opener = useLatest(open),
    claim = useRef(() => {})
  const locate = useCallback(
    async (path: string, cwd?: string, confirm = false) => {
      request.current?.abort()
      const controller = new AbortController()
      request.current = controller
      try {
        const result = await api<
          { confirm: string; uncertain: boolean } | { path: string; preview?: Project }
        >(
          'locate',
          {},
          { project: project.id, session: session.id, path, cwd, confirm },
          AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
        )
        if (controller.signal.aborted) return
        if ('confirm' in result) {
          setPrompt({ path: result.confirm, uncertain: result.uncertain })
        } else {
          setPrompt(undefined)
          opener.current(result.path, false, result.preview)
        }
      } catch (e) {
        if (!controller.signal.aborted && !(e instanceof ApiError && e.status === 401)) {
          setPrompt({ path, error: message(e) })
        }
      }
    },
    [session.id, project.id, opener],
  )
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
      linkHandler: {
        activate: (_, uri) => {
          const file = fileURI(uri)
          if (file) void locate(file)
        },
        allowNonHttpProtocols: true,
      },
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
      const base = fileURI(raw)
      if (dirs.length >= 512) dirs.shift()?.marker.dispose()
      dirs.push({ marker: term.registerMarker(), base })
      return true
    })
    term.registerLinkProvider({
      provideLinks(y, callback) {
        const buffer = term.buffer.active
        callback(
          terminalLinks(buffer, y, term.cols).map(({ path, range }) => {
            const cwd =
              buffer.type === 'normal'
                ? dirs.findLast((d) => d.marker.line >= 0 && d.marker.line < range.start.y)?.base
                : undefined
            return { text: path, range, activate: () => void locate(path, cwd) }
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
      request.current?.abort()
      clearTimeout(retry)
      obs.disconnect()
      socket?.close()
      term.dispose()
    }
  }, [session.id, project.id, locate])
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
      {prompt && (
        <TerminalFile
          value={prompt}
          edit={setPrompt}
          submit={() => void locate(prompt.path, undefined, true)}
          cancel={cancel}
        />
      )}
      <div className="xterm-host" ref={el} />
    </div>
  )
}
