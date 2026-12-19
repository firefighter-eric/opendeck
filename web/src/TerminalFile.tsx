import { ArrowRight, X } from 'lucide-react'
import { Icon } from './ui'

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
  return (
    <form
      className="terminal-file"
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') cancel()
      }}
    >
      <label htmlFor="terminal-path">
        {value.error ??
          (value.uncertain ? 'Working directory unknown. Check the path.' : 'Check link destination')}
      </label>
      <div className="row">
        <input
          id="terminal-path"
          aria-label="Host path"
          value={value.path}
          autoComplete="off"
          spellCheck={false}
          autoFocus
          onChange={(e) => edit({ path: e.target.value, uncertain: value.uncertain })}
        />
        <Icon type="submit" label="Open path" disabled={!value.path}>
          <ArrowRight />
        </Icon>
        <Icon type="button" label="Dismiss path" onClick={cancel}>
          <X />
        </Icon>
      </div>
    </form>
  )
}
