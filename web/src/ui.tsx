import { useEffect, useRef, useState, type ReactNode, type ButtonHTMLAttributes } from 'react'
import {
  Layers,
  X,
  RotateCw,
  CircleAlert,
  Terminal,
  FileText,
  FileCode2,
  FileJson,
  FileImage,
  FileVideo,
  FileMusic,
  FileSpreadsheet,
  File,
  LoaderCircle,
} from 'lucide-react'
import { extension, imageExt, videoExt, audioExt, isDataset } from './api'
export function Brand() {
  return (
    <div className="brand">
      <Layers size={24} strokeWidth={2.35} />
      <b>OpenDeck</b>
    </div>
  )
}
export function Icon({
  label,
  children,
  className = '',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return (
    <button type="button" title={label} aria-label={label} className={'icon ' + className} {...props}>
      {children}
    </button>
  )
}
export function FileIcon({ path }: { path: string }) {
  const ext = extension(path)
  if (isDataset(path) || ext === 'json') return <FileJson className="json" />
  if (['md', 'mdx', 'txt', 'pdf'].includes(ext)) return <FileText />
  if (imageExt.includes(ext)) return <FileImage className="image" />
  if (videoExt.includes(ext)) return <FileVideo className="video" />
  if (audioExt.includes(ext)) return <FileMusic className="video" />
  if (ext === 'csv') return <FileSpreadsheet className="csv" />
  if (
    ['py', 'rs', 'go', 'tsx', 'ts', 'jsx', 'js', 'sh', 'css', 'html', 'toml', 'yaml', 'yml'].includes(
      ext,
    )
  )
    return <FileCode2 className="code" />
  return <File />
}
export function Menu({
  label,
  trigger,
  children,
  align = 'right',
  buttonClass = 'icon',
}: {
  label: string
  trigger: ReactNode
  children: ReactNode
  align?: string
  buttonClass?: string
}) {
  const [show, toggle] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!show) return
    function close(e: Event) {
      if (!ref.current?.contains(e.target as Node)) toggle(false)
    }
    function esc(e: KeyboardEvent) {
      if (e.key === 'Escape') toggle(false)
    }
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', esc)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('keydown', esc)
    }
  }, [show])
  return (
    <div ref={ref} className="menu-host">
      <button
        className={buttonClass}
        title={label}
        aria-label={label}
        aria-expanded={show}
        onClick={() => toggle(!show)}
      >
        {trigger}
      </button>
      {show && (
        <div className={'pop ' + align} onClick={() => toggle(false)}>
          {children}
        </div>
      )}
    </div>
  )
}
export function Presets({ start }: { start: (key: string) => void }) {
  return (
    <>
      {[
        ['shell', 'Shell'],
        ['codex', 'Codex'],
        ['claude', 'Claude Code'],
        ['opencode', 'OpenCode'],
        ['herdr', 'Herdr'],
      ].map(([key, text]) => (
        <button key={key} onClick={() => start(key)}>
          <Terminal />
          {text}
        </button>
      ))}
    </>
  )
}
export function ErrorNote({
  text,
  retry,
  close,
}: {
  text: string
  retry?: () => void
  close?: () => void
}) {
  return (
    <div className="note error" role="alert">
      <CircleAlert />
      <span>{text}</span>
      {retry && (
        <Icon label="Retry" onClick={retry}>
          <RotateCw />
        </Icon>
      )}
      {close && (
        <Icon label="Dismiss" onClick={close}>
          <X />
        </Icon>
      )}
    </div>
  )
}
export function Loading() {
  return (
    <div className="loading" role="status">
      <LoaderCircle />
      Loading…
    </div>
  )
}
export function Resize({
  side,
  value,
  change,
}: {
  side: 'left' | 'right' | 'bottom'
  value: number
  change: (v: number) => void
}) {
  const dir = side === 'left' ? 1 : -1
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label={'Resize ' + side + ' panel'}
      aria-orientation={side === 'bottom' ? 'horizontal' : 'vertical'}
      className={'sizer ' + side}
      onKeyDown={(e) => {
        if (e.key.startsWith('Arrow')) {
          e.preventDefault()
          change(value + dir * (e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 12 : -12))
        }
      }}
      onPointerDown={(e) => {
        const origin = side === 'bottom' ? e.clientY : e.clientX
        const el = e.currentTarget
        el.setPointerCapture(e.pointerId)
        el.onpointermove = (ev) =>
          change(value + dir * ((side === 'bottom' ? ev.clientY : ev.clientX) - origin))
        el.onlostpointercapture = () => {
          el.onpointermove = null
        }
      }}
    />
  )
}
