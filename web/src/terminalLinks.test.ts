import { expect, it } from 'vitest'
import type { IBufferLine } from '@xterm/xterm'
import { fileURI, findPaths, followsLink, terminalLinks } from './terminalLinks'

it('follows only the browser platform shortcut and never a selection or secondary click', () => {
  const plain = { button: 0, detail: 1, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }
  for (const mac of [true, false]) {
    const shortcut = { ...plain, metaKey: mac, ctrlKey: !mac }
    expect(followsLink(shortcut, mac, false)).toBe(true)
    expect(followsLink(shortcut, !mac, false)).toBe(false)
    expect(followsLink(plain, mac, false)).toBe(false)
    expect(followsLink(shortcut, mac, true)).toBe(false)
    for (const override of [
      { button: 2 },
      { button: 1 },
      { detail: 2 },
      { shiftKey: true },
      { altKey: true },
    ])
      expect(followsLink({ ...shortcut, ...override }, mac, false)).toBe(false)
  }
})

it('keeps shell file references distinct from URLs, line numbers, and punctuation', () => {
  const matches = (line: string) => findPaths(line).map((hit) => hit.path)
  expect(matches('error: src/main.rs:42:10 (../runs/result.jsonl)')).toEqual([
    'src/main.rs',
    '../runs/result.jsonl',
  ])
  expect(matches('saved "~/图像 01.png" and ./build/movie.mp4')).toEqual([
    '~/图像 01.png',
    './build/movie.mp4',
  ])
  expect(matches('/tmp/run one/samples.json')).toEqual(['/tmp/run one/samples.json'])
  expect(matches('cd ./output/ ../artifacts data/runs logs/')).toEqual([
    './output/',
    '../artifacts',
    'data/runs',
    'logs/',
  ])
  expect(matches('~/训练 样本/')).toEqual(['~/训练 样本/'])
  expect(matches('/tmp/run\\ one/records.json')).toEqual(['/tmp/run one/records.json'])
  expect(matches('open "/my working dir/frames"')).toEqual(['/my working dir/frames'])
  expect(matches('https://example.org/test.png')).toEqual([])
  expect(matches('1/2 https://example.org:8443/test.png ./local.png')).toEqual(['./local.png'])
  expect(matches('cat /tmp/train.jsonl.gz')).toEqual(['/tmp/train.jsonl.gz'])
  expect(fileURI('file:///tmp/new%20dir/output.gif')).toBe('/tmp/new dir/output.gif')
  expect(fileURI('https://example.org/file.json')).toBeUndefined()
  expect(fileURI('file://other-host/file.json')).toBeUndefined()
})

it('links both halves of a wrapped path after a wide glyph and stops at a hard newline', () => {
  const lines = [
    ['好', '', ' ', '/', 't', 'm', 'p', '/'],
    ['x', '.', 'j', 's', 'o', 'n', ' ', ' '],
    ['n', 'o', 't', 'e', '.', 'm', 'd', ' '],
  ]
  const buffer = {
    getLine: (i: number) =>
      lines[i]
        ? ({
            length: lines[i].length,
            isWrapped: i === 1,
            getCell: (x: number) => ({
              getChars: () => lines[i][x],
              getWidth: () => (lines[i][x] === '好' ? 2 : lines[i][x] ? 1 : 0),
            }),
          } as IBufferLine)
        : undefined,
  }
  const link = { path: '/tmp/x.json', range: { start: { x: 4, y: 1 }, end: { x: 6, y: 2 } } }
  expect(terminalLinks(buffer, 1, 8)).toEqual([link])
  expect(terminalLinks(buffer, 2, 8)).toEqual([link])
  expect(terminalLinks(buffer, 3, 8)[0].path).toBe('note.md')
})
