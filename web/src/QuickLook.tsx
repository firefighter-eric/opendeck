import { useEffect, useRef, useState } from 'react'
import { ArrowUpRight, ChevronLeft, ChevronRight, X } from 'lucide-react'
import { basename, url } from './api'
import { Icon } from './ui'
import { Media } from './Viewer'
import './quickLook.css'

export type Preview = { files: string[]; start: number }
export function QuickLook({
  preview,
  project,
  dismiss,
  pin,
}: {
  preview: Preview
  project: string
  dismiss: (path: string) => void
  pin: (path: string) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [at, select] = useState(preview.start)
  const path = preview.files[at]
  const last = preview.files.length - 1
  useEffect(() => {
    const el = dialog.current!
    for (const media of document.querySelectorAll<HTMLMediaElement>('.document video, .document audio'))
      if (!media.paused) media.pause()
    el.showModal()
    el.focus()
    return () => el.close()
  }, [])
  function step(by: number) {
    select((i) => Math.min(last, Math.max(0, i + by)))
    dialog.current?.focus()
  }
  return (
    <dialog
      ref={dialog}
      aria-label="Quick Look"
      className="quick-look"
      onCancel={(e) => {
        e.preventDefault()
        dismiss(path)
      }}
      onKeyDown={(e) => {
        if (e.altKey || e.ctrlKey || e.metaKey || e.nativeEvent.isComposing) return
        if (e.key === 'Escape') {
          e.preventDefault()
          dismiss(path)
          return
        }
        if (
          e.target instanceof HTMLMediaElement ||
          (e.target instanceof HTMLButtonElement && ['Enter', ' '].includes(e.key))
        )
          return
        switch (e.key) {
          case 'ArrowLeft':
          case 'ArrowUp':
            step(-1)
            break
          case 'ArrowRight':
          case 'ArrowDown':
            step(1)
            break
          case 'Enter':
            if (!e.repeat) pin(path)
            break
          case ' ':
            if (!e.repeat) dismiss(path)
            break
          default:
            return
        }
        e.preventDefault()
      }}
    >
      <header>
        <Icon label="Previous media" disabled={at === 0} onClick={() => step(-1)}>
          <ChevronLeft />
        </Icon>
        <span className="subtle">
          {at + 1} / {last + 1}
        </span>
        <Icon label="Next media" disabled={at === last} onClick={() => step(1)}>
          <ChevronRight />
        </Icon>
        <strong title={path}>{basename(path)}</strong>
        <button className="secondary" title="Open in tab (Enter)" onClick={() => pin(path)}>
          <ArrowUpRight /> Open
        </button>
        <Icon label="Close quick look" onClick={() => dismiss(path)}>
          <X />
        </Icon>
      </header>
      <Media key={path} path={path} visible src={url('raw', { project, path })} cache={null} />
    </dialog>
  )
}
