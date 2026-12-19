import { it, expect } from 'vitest'
import { candidates, compatible, commonDuration } from './mediaPair'

it('offers the same media type across folders with open tabs first and without duplicates', () => {
  expect(
    candidates('a/1.png', ['b/1.png', 'a/1.png', 'a/2.mp4'], ['a/2.JPEG', 'b/1.png', 'a/3.gif']),
  ).toEqual(['b/1.png', 'a/2.JPEG', 'a/3.gif'])
  expect(compatible('a.mov', 'runs/b.webm')).toBe(true)
})
it('rejects the current file, unsupported formats and paths outside the project', () => {
  for (const p of [
    'a.png',
    '/a.png',
    '../b.png',
    'runs/../x.png',
    'https://site/image.png',
    'C:\\x.jpg',
    'a//b.png',
    './a.png',
    'audio.mp3',
    '',
  ])
    expect(compatible('a.png', p)).toBe(false)
  expect(compatible('a.txt', 'b.txt')).toBe(false)
})
it('limits paired playback to the shorter finite clip', () => {
  expect(commonDuration(8, 11)).toBe(8)
  expect(commonDuration(11, 8)).toBe(8)
  for (const other of [0, NaN, Infinity, -1]) expect(commonDuration(8, other)).toBe(0)
})
