import { describe, it, expect } from 'vitest'
import { relative, isDataset, isMedia, url } from './api'
import { mediaIn } from './Fields'
describe('project links', () => {
  it('resolves a relative path from the source document', () => {
    expect(relative('src/notes/report.md', '../../输出/one 1.mp4')).toBe('输出/one 1.mp4')
    expect(relative('a.md', '../x')).toBeUndefined()
    expect(relative('a.md', 'https://example.org/test.jpg')).toBeUndefined()
    expect(relative('a.md', '/work/project-two/x', '/work/project')).toBeUndefined()
    expect(relative('a.md', '/work/project/clip.mp4', '/work/project')).toBe('clip.mp4')
  })
  it('distinguishes files from labels and blocked paths', () => {
    expect(isMedia('png')).toBe(false)
    expect(isMedia('file.PNG')).toBe(true)
    expect(
      mediaIn(
        {
          format: 'png',
          image: { path: 'pic.png' },
          image2: 'pic.png',
          link: 'https://test/pic.jpg',
          bad: '../../bad.png',
        },
        'data/train.jsonl',
        '/project',
      ),
    ).toEqual(['data/pic.png'])
  })
  it('recognizes compressed datasets and safely encodes URLs', () => {
    expect(isDataset('a.jsonl.zst')).toBe(true)
    expect(isDataset('dataset.json')).toBe(false)
    expect(url('raw', { path: 'a & b.jpg', offset: undefined })).toBe('/api/raw?path=a+%26+b.jpg')
  })
})
