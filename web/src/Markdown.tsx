import { memo, useEffect, useState, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import gfm from 'remark-gfm'
import { relative, url, type OpenFile } from './api'
import { ErrorNote } from './ui'
let configured = false
function Diagram({ text }: { text: string }) {
  const [src, set] = useState(''),
    [error, fail] = useState(false)
  useEffect(() => {
    let clean = false,
      result = ''
    async function render() {
      if (text.length > 30000 || /%%\s*\{|^---/.test(text.trim()))
        throw Error('Unsupported diagram directives')
      const [{ default: mermaid }, { default: purify }] = await Promise.all([
        import('mermaid'),
        import('dompurify'),
      ])
      if (!configured) {
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          htmlLabels: false,
          maxEdges: 450,
          maxTextSize: 30000,
          suppressErrorRendering: true,
        })
        configured = true
      }
      const { svg } = await mermaid.render('od' + Math.random().toString(36).slice(2), text)
      if (clean) return
      const safe = purify.sanitize(svg, {
        USE_PROFILES: { svg: true, svgFilters: true },
        FORBID_TAGS: ['foreignObject', 'script', 'image', 'a'],
      })
      result = URL.createObjectURL(new Blob([safe], { type: 'image/svg+xml' }))
      set(result)
    }
    render().catch(() => {
      if (!clean) fail(true)
    })
    return () => {
      clean = true
      if (result) URL.revokeObjectURL(result)
    }
  }, [text])
  return error ? (
    <>
      <ErrorNote text="Unable to render this diagram" />
      <code>{text}</code>
    </>
  ) : src ? (
    <img src={src} alt="Mermaid diagram" />
  ) : (
    <code>Rendering diagram…</code>
  )
}
// Keep the renderer type stable so session refreshes and pane changes don't
// discard an existing diagram. Only new diagram text needs a fresh Blob URL.
function Code({ className, children }: { className?: string; children?: ReactNode }) {
  if (className !== 'language-mermaid') return <code className={className}>{children}</code>
  const text = String(children)
  return <Diagram key={text} text={text} />
}

function Markdown({
  path,
  project,
  root,
  text,
  open,
}: {
  path: string
  root: string
  project: string
  text: string
  open?: OpenFile
}) {
  function resolve(link: string) {
    try {
      return relative(path, decodeURIComponent(link.split(/[?#]/)[0]), root)
    } catch {
      return
    }
  }
  return (
    <article className="markdown">
      <ReactMarkdown
        remarkPlugins={[gfm]}
        skipHtml
        components={{
          a: ({ href = '', children }) => {
            if (/^https?:\/\//i.test(href))
              return (
                <a href={href} rel="noopener noreferrer" target="_blank">
                  {children}
                </a>
              )
            const file = resolve(href)
            return file && open ? (
              <a
                href={url('raw', { project, path: file })}
                onClick={(e) => {
                  e.preventDefault()
                  open(file)
                }}
              >
                {children}
              </a>
            ) : (
              <span>{children}</span>
            )
          },
          img: ({ src, alt }) => {
            const file = typeof src === 'string' && resolve(src)
            return file && open ? (
              <img
                loading="lazy"
                alt={alt ?? file}
                title={file}
                src={url('raw', { project, path: file })}
                onClick={() => open(file)}
              />
            ) : (
              <span>{alt || 'External image blocked'}</span>
            )
          },
          code: Code,
        }}
      >
        {text}
      </ReactMarkdown>
    </article>
  )
}

export default memo(Markdown)
