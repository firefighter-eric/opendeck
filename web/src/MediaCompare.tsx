import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ChevronRight, Columns2, GalleryHorizontal, Pause, Play, X } from 'lucide-react'
import { api, message, url } from './api'
import { candidates, compatible, kind, commonDuration } from './mediaPair'
import { timecode } from './reference'
import { FileIcon, Icon, ErrorNote, Loading } from './ui'
import './mediaCompare.css'

type Props = {
  firstSrc: string
  project: string
  path: string
  opened: string[]
  start: number
  close: () => void
}
type Listing = { entries: { name: string; dir: boolean }[]; next: string | null }
type Pair = { a: string; b: string }

function Choose({
  path,
  opened,
  project,
  choose,
}: Pick<Props, 'path' | 'opened' | 'project'> & { choose: (path: string) => void }) {
  const folder = path.slice(0, path.lastIndexOf('/') + 1)
  const [manual, setManual] = useState('')
  const [siblings, append] = useState<string[]>([])
  const [cursor, load] = useState<string | null>(null)
  const [next, more] = useState<string | null>(null)
  const [busy, loading] = useState(true)
  const [error, fail] = useState('')
  useEffect(() => {
    const c = new AbortController()
    loading(true)
    api<Listing>('tree', { project, path: folder.slice(0, -1), cursor }, undefined, c.signal)
      .then((data) => {
        if (c.signal.aborted) return
        const items = data.entries.filter((e) => !e.dir).map((e) => folder + e.name)
        append((prev) => [...prev, ...items])
        more(data.next)
      })
      .catch((e) => {
        if (!c.signal.aborted) fail(message(e))
      })
      .finally(() => {
        if (!c.signal.aborted) loading(false)
      })
    return () => c.abort()
  }, [project, folder, cursor])
  const choices = candidates(path, opened, siblings)
  return (
    <div className="pair-picker">
      <p>Choose a second {kind(path)} from open tabs or the same folder.</p>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (compatible(path, manual)) choose(manual)
        }}
      >
        <input
          aria-label="Project-relative media path"
          value={manual}
          placeholder="Or enter a project-relative path"
          onChange={(e) => setManual(e.target.value)}
        />
        <button className="primary" aria-label="Use this path" disabled={!compatible(path, manual)}>
          Compare
        </button>
      </form>
      <div className="scroll">
        {error && <ErrorNote text={error} />}
        {choices.map((p) => (
          <button className="pair-choice" key={p} aria-label={'Use ' + p} onClick={() => choose(p)}>
            <FileIcon path={p} />
            <span>{p}</span>
            <ChevronRight />
          </button>
        ))}
        {busy ? (
          <Loading />
        ) : next && !error ? (
          <button className="more" onClick={() => load(next)}>
            Load more
          </button>
        ) : !choices.length && !error ? (
          <p>No other compatible files here. Enter a path above.</p>
        ) : null}
      </div>
    </div>
  )
}

function Images({ a, b }: Pair) {
  const [wipe, showWipe] = useState(false)
  const [position, setPosition] = useState(50)
  const [error, fail] = useState('')
  function move(el: HTMLDivElement, x: number) {
    const rect = el.getBoundingClientRect()
    setPosition(Math.round(100 * Math.max(0, Math.min(1, (x - rect.left) / rect.width))))
  }
  return (
    <>
      {error && <ErrorNote text={error} />}
      <div
        className={'pair-canvas' + (wipe ? ' wipe' : '')}
        onPointerDown={(e) => {
          if (!wipe || e.button !== 0) return
          e.currentTarget.setPointerCapture(e.pointerId)
          move(e.currentTarget, e.clientX)
        }}
        onPointerMove={(e) => {
          if (wipe && e.currentTarget.hasPointerCapture(e.pointerId)) move(e.currentTarget, e.clientX)
        }}
      >
        <img
          alt="Version A"
          src={a}
          draggable={false}
          onError={() => fail('Could not load image A. Check its path or reload the file.')}
          style={wipe ? { clipPath: 'inset(0 ' + (100 - position) + '% 0 0)' } : undefined}
        />
        <img
          alt="Version B"
          src={b}
          draggable={false}
          onError={() => fail('Could not load image B. Check its path or format.')}
        />
        {wipe && <i className="wipe-line" style={{ left: position + '%' }} />}
      </div>
      <footer>
        <button aria-label="Side by side" aria-pressed={!wipe} onClick={() => showWipe(false)}>
          <Columns2 /> Side by side
        </button>
        <button aria-label="Wipe" aria-pressed={wipe} onClick={() => showWipe(true)}>
          <GalleryHorizontal /> Wipe
        </button>
        {wipe && (
          <input
            type="range"
            aria-label="Reveal A"
            value={position}
            min={0}
            max={100}
            onChange={(e) => setPosition(Number(e.target.value))}
          />
        )}
      </footer>
    </>
  )
}

function Videos({ a, b, start }: Pair & { start: number }) {
  const left = useRef<HTMLVideoElement>(null)
  const right = useRef<HTMLVideoElement>(null)
  const [duration, setDuration] = useState(0)
  const [time, setTime] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [error, fail] = useState('')
  const ticket = useRef(0)
  function pause() {
    ticket.current++
    left.current?.pause()
    right.current?.pause()
    setPlaying(false)
  }
  function seek(t: number) {
    if (!left.current || !right.current) return
    if (Math.abs(left.current.currentTime - t) > 0.001) left.current.currentTime = t
    if (Math.abs(right.current.currentTime - t) > 0.001) right.current.currentTime = t
    setTime(t)
  }
  function ready() {
    const x = left.current!,
      y = right.current!
    if (!x.readyState || !y.readyState) return
    const end = commonDuration(x.duration, y.duration)
    if (!end) {
      fail('These videos need finite durations.')
      return
    }
    setDuration(end)
    seek(start < end ? start : 0)
  }
  function stop(reason: string) {
    pause()
    fail(reason)
  }
  async function play() {
    const x = left.current!,
      y = right.current!
    fail('')
    if (time >= duration - 0.01) seek(0)
    else seek(time)
    const turn = ++ticket.current
    setPlaying(true)
    try {
      await Promise.all([x.play(), y.play()])
    } catch {
      if (turn === ticket.current) stop('Playback interrupted. Check the video formats or try again.')
    }
  }
  useEffect(() => {
    const x = left.current!,
      y = right.current!
    return () => {
      ticket.current++
      x.pause()
      y.pause()
    }
  }, [])
  useEffect(() => {
    if (!playing) return
    const x = left.current!,
      y = right.current!
    let frame = 0
    const align = () => {
      if (x.currentTime >= duration || y.ended || x.ended) {
        pause()
        seek(duration)
        return
      }
      // Avoid a loop of seeks while one remote stream is still buffering.
      if (Math.abs(y.currentTime - x.currentTime) > 0.35) {
        pause()
        seek(Math.min(x.currentTime, y.currentTime))
        fail('Playback fell out of sync. Both videos paused at the same point. Press play to resume.')
        return
      }
      if (
        !x.seeking &&
        !y.seeking &&
        x.readyState >= 3 &&
        y.readyState >= 3 &&
        Math.abs(y.currentTime - x.currentTime) > 0.08
      )
        y.currentTime = x.currentTime
      frame = requestAnimationFrame(align)
    }
    frame = requestAnimationFrame(align)
    return () => cancelAnimationFrame(frame)
  }, [playing, duration])
  const end = () => {
    if (!playing) return
    pause()
    seek(duration)
  }
  return (
    <>
      {error && <ErrorNote text={error} />}
      <div className="pair-canvas">
        <video
          ref={left}
          src={a}
          muted
          playsInline
          preload="metadata"
          aria-label="Video A"
          onLoadedMetadata={ready}
          onEnded={end}
          onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
          onError={() => stop('Video A is unavailable or unsupported.')}
        />
        <video
          ref={right}
          src={b}
          muted
          playsInline
          preload="metadata"
          aria-label="Video B"
          onLoadedMetadata={ready}
          onEnded={end}
          onError={() => stop('Video B is unavailable or unsupported.')}
        />
      </div>
      <footer>
        <Icon
          label={playing ? 'Pause both' : 'Play both'}
          disabled={!duration}
          onClick={() => {
            if (playing) {
              pause()
              seek(Math.min(duration, left.current!.currentTime))
            } else void play()
          }}
        >
          {playing ? <Pause /> : <Play />}
        </Icon>
        <input
          aria-label="Playback position"
          type="range"
          min={0}
          max={duration}
          value={Math.min(time, duration)}
          step="0.01"
          disabled={!duration}
          onChange={(e) => {
            pause()
            seek(Number(e.target.value))
          }}
        />
        <small>
          {timecode(time)} / {timecode(duration)}
        </small>
      </footer>
    </>
  )
}

export default function MediaCompare({ firstSrc, project, path, opened, start, close }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [other, choose] = useState('')
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])
  const pair = { a: firstSrc, b: url('raw', { project, path: other }) }
  return (
    <dialog
      className={'media-compare' + (!other ? ' choosing' : '')}
      aria-label="Media comparison"
      ref={dialog}
      onCancel={close}
    >
      <header>
        {other && (
          <Icon label="Choose another file" onClick={() => choose('')}>
            <ArrowLeft />
          </Icon>
        )}
        <h2>Compare {kind(path) === 'image' ? 'images' : 'videos'}</h2>
        <Icon label="Close comparison" onClick={close}>
          <X />
        </Icon>
      </header>
      <div className="pair-labels">
        <span title={path}>
          <b>A</b>
          {path}
        </span>
        {other && (
          <span title={other}>
            <b>B</b>
            {other}
          </span>
        )}
      </div>
      {!other ? (
        <Choose {...{ project, path, opened, choose }} />
      ) : kind(path) === 'image' ? (
        <Images {...pair} />
      ) : (
        <Videos {...pair} start={start} />
      )}
    </dialog>
  )
}
