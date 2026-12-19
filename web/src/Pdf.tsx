import { useEffect, useRef, useState } from 'react'
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist'
import worker from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { ChevronLeft, ChevronRight, ZoomIn, ZoomOut } from 'lucide-react'
import { ErrorNote, Icon, Loading } from './ui'
import { message } from './api'
GlobalWorkerOptions.workerSrc = worker
export default function Pdf({ src }: { src: string }) {
  const [doc, set] = useState<PDFDocumentProxy>(),
    [n, jump] = useState(1),
    [zoom, scale] = useState(1.15),
    [error, fail] = useState('')
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    let active = true
    const task = getDocument({
      url: src,
      disableAutoFetch: true,
      disableStream: true,
      useSystemFonts: true,
    })
    task.promise
      .then((pdf) => {
        if (active) set(pdf)
      })
      .catch((e) => {
        if (active) fail(message(e))
      })
    return () => {
      active = false
      void task.destroy()
    }
  }, [src])
  useEffect(() => {
    let active = true,
      task: RenderTask | undefined
    if (doc)
      doc
        .getPage(n)
        .then((page) => {
          if (!active || !ref.current) return
          const canvas = ref.current
          const base = page.getViewport({ scale: 1 })
          const dpi = Math.min(
            devicePixelRatio,
            2,
            Math.sqrt(16000000 / (base.width * base.height)) / zoom,
          )
          const viewport = page.getViewport({ scale: zoom * dpi })
          canvas.width = viewport.width
          canvas.height = viewport.height
          canvas.style.width = viewport.width / dpi + 'px'
          task = page.render({ canvas, viewport })
          return task.promise
        })
        .catch((e) => {
          if (active) fail(message(e))
        })
    return () => {
      active = false
      task?.cancel()
    }
  }, [doc, n, zoom])
  if (error) return <ErrorNote text={error} />
  if (!doc) return <Loading />
  return (
    <>
      <div className="tools">
        <Icon label="Previous PDF page" onClick={() => jump(n - 1)} disabled={n <= 1}>
          <ChevronLeft />
        </Icon>
        <span>
          {n} / {doc.numPages}
        </span>
        <Icon label="Next PDF page" onClick={() => jump(n + 1)} disabled={n >= doc.numPages}>
          <ChevronRight />
        </Icon>
        <Icon label="Zoom out" onClick={() => scale(Math.max(0.4, zoom - 0.2))}>
          <ZoomOut />
        </Icon>
        <Icon label="Zoom in" onClick={() => scale(Math.min(4, zoom + 0.2))}>
          <ZoomIn />
        </Icon>
      </div>
      <div className="pdf scroll">
        <canvas ref={ref} />
      </div>
    </>
  )
}
