import { useEffect, useState } from 'react'
import CodeMirror from '@uiw/react-codemirror'
import { languages } from '@codemirror/language-data'
import { EditorView } from '@codemirror/view'
import { extension } from './api'
import type { LanguageSupport } from '@codemirror/language'

export default function Editor({
  path,
  value,
  change,
  readOnly,
}: {
  path: string
  value: string
  change: (s: string) => void
  readOnly: boolean
}) {
  const [language, setLanguage] = useState<LanguageSupport>()
  useEffect(() => {
    let cancelled = false
    languages
      .find((l) => l.extensions.includes(extension(path)))
      ?.load()
      .then((lang) => {
        if (!cancelled) setLanguage(lang)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [path])
  return (
    <CodeMirror
      className="editor"
      value={value}
      readOnly={readOnly}
      height="100%"
      onChange={change}
      extensions={language ? [language, EditorView.lineWrapping] : [EditorView.lineWrapping]}
      basicSetup={{
        lineNumbers: true,
        foldGutter: true,
        highlightActiveLine: !readOnly,
        searchKeymap: true,
      }}
    />
  )
}
