import { useEffect, useRef } from 'react'
import { FileText, X } from 'lucide-react'
import { ErrorNote, Icon } from './ui'

export type FilePrompt = { path: string; uncertain?: boolean; error?: string }

export default function TerminalFile({
  value,
  edit,
  submit,
  cancel,
}: {
  value: FilePrompt
  edit: (next: FilePrompt) => void
  submit: () => void
  cancel: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = ref.current!
    el.showModal()
    el.querySelector('input')?.focus()
    window.addEventListener('unpaired', cancel)
    return () => {
      window.removeEventListener('unpaired', cancel)
      el.close()
    }
  }, [cancel])
  return (
    <dialog
      className="workspace-picker"
      ref={ref}
      onCancel={cancel}
      aria-labelledby="terminal-file-title"
    >
      <form
        className="picker-body terminal-file"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <header>
          <FileText />
          <h2 id="terminal-file-title">
            {value.uncertain || value.error ? 'Confirm file path' : 'Preview outside workspace'}
          </h2>
          <Icon label="Close dialog" onClick={cancel}>
            <X />
          </Icon>
        </header>
        {value.error && <ErrorNote text={value.error} />}
        {value.uncertain && <p>Check the suggested path. The original working directory is unknown.</p>}
        <label>
          Host file path
          <input
            aria-label="Host file path"
            value={value.path}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => edit({ path: e.target.value, uncertain: value.uncertain })}
          />
        </label>
        <p>External files open in a temporary read-only tab without adding the folder.</p>
        <footer>
          <button type="button" className="secondary" onClick={cancel}>
            Cancel
          </button>
          <button className="primary" disabled={!value.path}>
            Open file
          </button>
        </footer>
      </form>
    </dialog>
  )
}
