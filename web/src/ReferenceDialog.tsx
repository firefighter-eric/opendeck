import { useEffect, useRef, useState, type RefObject } from 'react'
import { Clipboard, Quote, X } from 'lucide-react'
import { Icon } from './ui'
import { terminalLine, type TerminalInput } from './reference'
import './reference.css'

export type Draft = { text: string; target?: { id: string; name: string; pid: number } }
export function ReferenceButton({ onClick }: { onClick: () => void }) {
  return (
    <Icon label="Reference for agent" onClick={onClick}>
      <Quote />
    </Icon>
  )
}

export default function ReferenceDialog({
  draft,
  input,
  close,
}: {
  draft: Draft
  input: RefObject<TerminalInput | null>
  close: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const editor = useRef<HTMLTextAreaElement>(null)
  const [text, setText] = useState(draft.text)
  const [notice, note] = useState('')
  const line = terminalLine(text)
  const target = draft.target
  useEffect(() => {
    const node = dialog.current!
    node.showModal()
    editor.current?.focus()
    editor.current?.setSelectionRange(draft.text.length, draft.text.length)
    return () => node.close()
  }, [draft])
  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      note('Copied')
    } catch {
      editor.current?.select()
      note('Press ⌘C or Ctrl+C to copy the selected text.')
    }
  }
  function insert() {
    const live = input.current
    if (!line || !live || live.sessionId !== target?.id || !live.paste(line)) {
      note('This terminal is unavailable or read only. Copy the draft or reconnect.')
      return
    }
    close()
  }
  return (
    <dialog ref={dialog} className="reference-dialog" aria-label="Reference for agent" onCancel={close}>
      <header>
        <Quote />
        <h2>Reference for agent</h2>
        <Icon label="Close reference" onClick={close}>
          <X />
        </Icon>
      </header>
      <textarea
        ref={editor}
        aria-label="Reference text"
        value={text}
        maxLength={8192}
        onChange={(e) => {
          setText(e.target.value)
          note('')
        }}
        rows={4}
      />
      <p>
        {target ? (
          <>
            <b>
              {target.name} · PID {target.pid}
            </b>{' '}
            · Current input, including the focused Herdr pane. Inserts one line without pressing Enter.
          </>
        ) : (
          'No active terminal. Copy the reference to use it in a session.'
        )}
      </p>
      {notice && <p role="status">{notice}</p>}
      <footer>
        <button className="secondary" disabled={!text} onClick={copy}>
          <Clipboard /> Copy
        </button>
        {target && (
          <button
            className="primary"
            aria-label="Insert into terminal"
            disabled={!line}
            onClick={insert}
          >
            Insert into terminal
          </button>
        )}
      </footer>
    </dialog>
  )
}
