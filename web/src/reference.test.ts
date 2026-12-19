import { expect, it } from 'vitest'
import { describeReference as format, terminalLine, timecode } from './reference'

it('uses the host path and physical line even with spaces, a root directory or a Windows host', () => {
  expect(format('/', '数据/a 2.jsonl', false, { line: 104 })).toBe('"/数据/a 2.jsonl" · line 104')
  expect(format('C:\\proj', 'sub/app.ts', false, { line: 7 })).toBe(
    '"C:\\\\proj\\\\sub\\\\app.ts" · line 7',
  )
  expect(format('/secret', 'table.jsonl', true, {})).toBe('Object "table.jsonl"')
  expect(format('/foo', 'bar\nlog', false, {})).toBe('"/foo/bar\\nlog"')
})
it('rounds timecodes without wrapping hours or dropping zero', () => {
  expect(timecode(59.9999)).toBe('00:01:00.000')
  expect(timecode(90000.402)).toBe('25:00:00.402')
  expect(format('/a', 'clip.mp4', false, { time: 0 })).toContain('00:00:00.000')
})
it('does not paste control characters or submit lines', () => {
  expect(terminalLine(' hello\r\nworld\x1b[201~\x03\u2028foo\u2029')).toBe('hello world [201~ foo')
  expect(terminalLine('\t\r\n')).toBe('')
})
