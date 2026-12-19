import { useState } from 'react'
import { ChevronDown, ChevronRight, File } from 'lucide-react'
import { relative, isMedia, type OpenFile } from './api'
type Context = { source: string; root: string; open?: OpenFile }
function Field({
  name,
  value,
  depth,
  ctx,
}: {
  name: string
  value: unknown
  depth: number
  ctx: Context
}) {
  const [expanded, set] = useState(depth === 0 && /^(image|audio|video|media)$/i.test(name))
  const obj = value !== null && typeof value === 'object'
  const file =
    typeof value === 'string' && isMedia(value) ? relative(ctx.source, value, ctx.root) : undefined
  const text = obj ? (Array.isArray(value) ? '[' + value.length + ']' : '{…}') : JSON.stringify(value)
  return (
    <div className="field">
      <div className="field-line" style={{ paddingLeft: depth * 21 }}>
        <button
          disabled={!obj}
          onClick={() => set(!expanded)}
          title={name}
          aria-expanded={obj ? expanded : undefined}
        >
          {obj ? expanded ? <ChevronDown /> : <ChevronRight /> : <i />}
          <span>{name}</span>
        </button>
        {file && ctx.open ? (
          <button className="file-link" onClick={() => ctx.open?.(file)}>
            <File />
            {String(value)}
          </button>
        ) : obj && expanded ? null : (
          <code onClick={() => !obj && set(!expanded)}>
            {!expanded && text?.length > 280 ? text.slice(0, 280) + '…' : text}
          </code>
        )}
      </div>
      {expanded && obj && depth < 32 && <Group ctx={ctx} value={value} depth={depth + 1} />}
    </div>
  )
}
function Group({ value, ctx, depth }: { value: unknown; ctx: Context; depth: number }) {
  const [limit, set] = useState(60)
  const entries =
    value !== null && typeof value === 'object'
      ? Object.entries(value)
      : [['value', value] as [string, unknown]]
  return (
    <>
      {entries.slice(0, limit).map(([name, v]) => (
        <Field key={name} name={name} value={v} ctx={ctx} depth={depth} />
      ))}
      {limit < entries.length && (
        <button className="more" onClick={() => set(limit + 100)}>
          Show more · {entries.length - limit} remaining
        </button>
      )}
    </>
  )
}
export function Fields({ value, ...ctx }: Context & { value: unknown }) {
  return (
    <div className="fields">
      <Group value={value} ctx={ctx} depth={0} />
    </div>
  )
}
export function mediaIn(value: unknown, source: string, root: string) {
  const result = new Set<string>()
  let budget = 150
  function visit(v: unknown, depth: number) {
    if (--budget < 0 || depth > 8 || result.size >= 3) return
    if (typeof v === 'string' && isMedia(v)) {
      const path = relative(source, v, root)
      if (path) result.add(path)
    } else if (v && typeof v === 'object') {
      for (const child of Object.values(v)) {
        if (budget <= 0) break
        visit(child, depth + 1)
      }
    }
  }
  visit(value, 0)
  return [...result]
}
