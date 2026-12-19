import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { Terminal, type ILink, type IMarker } from '@xterm/xterm'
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
import { fileURI, followsLink, linkModifier, terminalLinks } from './terminalLinks'
import TerminalFile, { type FilePrompt } from './TerminalFile'

import type { TerminalInput } from './reference'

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
  input,
  open,
  openDirectory,
  place,
  move,
  hide,
  end,
}: {
  project: Project
  session: TerminalSession
  input: RefObject<TerminalInput | null>
  open: OpenFile
  openDirectory: (path: string, external: boolean) => void
  place: Place
  move: (p: Place) => void
  hide: () => void
  end: () => void
}) {
  const el = useRef<HTMLDivElement>(null)
  const terminal = useRef<Terminal | null>(null)
  const [status, setStatus] = useState('Connecting…'),
    [canWrite, setWrite] = useState(false),
    [gap, setGap] = useState(false)
  const [prompt, setPrompt] = useState<FilePrompt>()
  const request = useRef<AbortController | undefined>(undefined)
  const cancel = useCallback(() => {
    request.current?.abort()
    setPrompt(undefined)
    terminal.current?.focus()
  }, [])
  const opener = useLatest(open),
    folderOpener = useLatest(openDirectory),
    claim = useRef(() => {})
  const locate = useCallback(
    async (path: string, cwd?: string) => {
      request.current?.abort()
      const controller = new AbortController()
      request.current = controller
      try {
        const result = await api<
          { directory: string; external: boolean } | { path: string; preview?: Project }
        >(
          'locate',
          {},
          { project: project.id, session: session.id, path, cwd },
          AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
        )
        if (controller.signal.aborted) return
        setPrompt(undefined)
        if ('directory' in result) folderOpener.current(result.directory, result.external)
        else opener.current(result.path, false, result.preview)
      } catch (e) {
        if (!controller.signal.aborted && !(e instanceof ApiError && e.status === 401)) {
          setPrompt({ path, cwd, error: message(e) })
        }
      }
    },
    [session.id, project.id, opener, folderOpener],
  )
  const exited = session.exit !== null
  useEffect(() => {
    const host = el.current
    if (!host) return
    const mac = /Mac|iPhone|iPad|iPod/.test(navigator.platform)
    const hint = (mac ? '⌘' : 'Ctrl') + ' + Click to open path'
    const leave = () => {
      hovered = undefined
      host.removeAttribute('title')
    }
    let hovered: ILink | undefined
    const decorate = (event?: MouseEvent | KeyboardEvent) => {
      if (!hovered?.decorations) return
      const active = !!event && linkModifier(event, mac)
      hovered.decorations.underline = active
      hovered.decorations.pointerCursor = active
    }
    const blur = () => decorate()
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
        activate: (event, uri, range) => {
          if (!followsLink(event, mac, term.hasSelection())) return
          const file = fileURI(uri)
          if (!file) return
          const label = term.buffer.active
            .getLine(range.start.y - 1)
            ?.translateToString(false, range.start.x - 1, range.end.x)
          // An OSC 8 label can hide an unrelated destination. Resolve the
          // visible path just like plain output instead of following that URI.
          if (label === file || label === uri) void locate(file)
          else if (label) void locate(label, directoryAt(range.start.y))
        },
        hover: (_, uri) => {
          if (fileURI(uri)) host.title = hint
        },
        leave,
        allowNonHttpProtocols: true,
      },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host)
    terminal.current = term
    window.addEventListener('keydown', decorate, true)
    window.addEventListener('keyup', decorate, true)
    window.addEventListener('blur', blur)
    let socket: WebSocket | undefined,
      stopped = false,
      writable = false,
      retry = 0,
      connecting = false,
      alive = true
    const send = (p: object) => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(p))
    }
    const endpoint: TerminalInput = {
      sessionId: session.id,
      paste(text) {
        if (!writable || connecting || stopped || socket?.readyState !== WebSocket.OPEN) return false
        term.paste(text)
        requestAnimationFrame(() => {
          if (input.current === endpoint) term.focus()
        })
        return true
      },
    }
    input.current = endpoint
    claim.current = () => send({ op: 'claim' })
    const resize = () => {
      if (!writable || !el.current?.clientWidth || !el.current.clientHeight) return
      fit.fit()
      send({ op: 'resize', cols: term.cols, rows: term.rows })
    }
    const obs = new ResizeObserver(() => resize())
    obs.observe(host)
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
    // Mark changes in the xterm write queue so they follow scrollback and reflow.
    const dirs: { marker: IMarker; base?: string }[] = []
    function directoryAt(row: number) {
      if (term.buffer.active.type !== 'normal') return
      return dirs.findLast((d) => d.marker.line >= 0 && d.marker.line < row)?.base
    }
    let cleared = false
    function markDirectory(base?: string, offset = 0) {
      if (term.buffer.active.type !== 'normal') return
      if (dirs.length >= 512) dirs.shift()?.marker.dispose()
      dirs.push({ marker: term.registerMarker(offset), base })
    }
    // A full display erase (clear / Ctrl+L) removes viewport markers but
    // leaves the shell in the same directory. Let xterm perform the erase.
    term.parser.registerCsiHandler({ final: 'J' }, ([mode]) => {
      if (mode === 2 && term.buffer.active.type === 'normal') cleared = true
      return false
    })
    term.parser.registerOscHandler(7, (raw) => {
      if (term.buffer.active.type !== 'normal') return false
      markDirectory(fileURI(raw))
      return true
    })
    term.registerLinkProvider({
      provideLinks(y, callback) {
        const buffer = term.buffer.active
        callback(
          terminalLinks(buffer, y, term.cols).map(({ path, range }) => {
            const cwd = directoryAt(range.start.y)
            const link: ILink = {
              text: path,
              range,
              decorations: { underline: false, pointerCursor: false },
              hover: (event) => {
                hovered = link
                host.title = hint
                // xterm installs its decoration setters after hover returns.
                queueMicrotask(() => {
                  if (hovered === link) decorate(event)
                })
              },
              leave,
              activate: (event) => {
                if (followsLink(event, mac, term.hasSelection())) void locate(path, cwd)
              },
            }
            return link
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
          cleared = false
          term.reset()
          term.resize(m.size[1], m.size[0])
        }
        if (!writable && (term.cols !== m.size[1] || term.rows !== m.size[0]))
          term.resize(m.size[1], m.size[0])
        const data = Uint8Array.from(atob(m.data), (c) => c.charCodeAt(0))
        if ('cwd' in m && !m.reset) {
          term.write('', () => {
            if (!stopped && socket === ws) markDirectory(m.cwd ?? undefined)
          })
        }
        term.write(data, () => {
          if (stopped || socket !== ws) return
          if (cleared) {
            cleared = false
            const last = dirs.at(-1)
            if (last?.marker.isDisposed) markDirectory(last.base, -term.buffer.active.cursorY)
          }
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
      if (input.current === endpoint) input.current = null
      stopped = true
      request.current?.abort()
      window.removeEventListener('keydown', decorate, true)
      window.removeEventListener('keyup', decorate, true)
      window.removeEventListener('blur', blur)
      leave()
      clearTimeout(retry)
      obs.disconnect()
      socket?.close()
      terminal.current = null
      term.dispose()
    }
  }, [session.id, project.id, locate, input])
  return (
    <div className="terminal-view">
      <div className="term-heading">
        {prompt ? (
          <TerminalFile
            value={prompt}
            edit={(next) => {
              request.current?.abort()
              setPrompt(next)
            }}
            submit={() => void locate(prompt.path, prompt.cwd)}
            cancel={cancel}
          />
        ) : (
          <>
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
          </>
        )}
      </div>
      {gap && (
        <button className="note" onClick={() => setGap(false)}>
          <ShieldAlert />
          Output skipped · current screen restored
        </button>
      )}
      <div className="xterm-host" ref={el} />
    </div>
  )
}
