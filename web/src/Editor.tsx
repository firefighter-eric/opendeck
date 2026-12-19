import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react'
import CodeMirror, { type ReactCodeMirrorRef } from '@uiw/react-codemirror'
import { languages } from '@codemirror/language-data'
import { EditorView } from '@codemirror/view'
import { extension } from './api'
import type { LanguageSupport } from '@codemirror/language'

export default function Editor({
  editorRef,
  path,
  value,
  change,
  readOnly,
}: {
  editorRef: Ref<ReactCodeMirrorRef>
  path: string
  value: string
  change: (s: string) => void
  readOnly: boolean
}) {
  const [language, setLanguage] = useState<LanguageSupport>()
  // CodeMirror reconfigures when option identities change. Preserve its search
  // panel and key bindings across session polling and ordinary document edits.
  const latestChange = useRef(change)
  useLayoutEffect(() => {
    latestChange.current = change
  }, [change])
  const handleChange = useCallback((text: string) => latestChange.current(text), [])
  const extensions = useMemo(
    () => (language ? [language, EditorView.lineWrapping] : [EditorView.lineWrapping]),
    [language],
  )
  const basicSetup = useMemo(
    () => ({
      lineNumbers: true,
      foldGutter: true,
      highlightActiveLine: !readOnly,
      searchKeymap: true,
    }),
    [readOnly],
  )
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
      ref={editorRef}
      className="editor"
      value={value}
      readOnly={readOnly}
      height="100%"
      onChange={handleChange}
      extensions={extensions}
      basicSetup={basicSetup}
    />
  )
}
