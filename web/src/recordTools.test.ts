import { expect, it } from 'vitest'
import { columnNames, fieldAt, validateFilters } from './recordTools'

it('keeps custom column order, literal keys and nested arrays without inherited keys', () => {
  expect(columnNames(' id, meta.label, id, , items.0.name')).toEqual([
    'id',
    'meta.label',
    'items.0.name',
  ])
  const v = { items: [{ name: 'A' }], 'meta.label': false, meta: { label: true } }
  expect(fieldAt(v, 'items.0.name')).toBe('A')
  expect(fieldAt(v, 'meta.label')).toBe(false)
  expect(fieldAt(v, 'items.2.name')).toBeUndefined()
  expect(fieldAt(v, 'constructor')).toBeUndefined()
})
it('rejects invalid numeric or missing fields and accepts exact empty strings', () => {
  expect(validateFilters([{ field: 'score', op: 'gt', value: 'bad' }])).toBeTruthy()
  expect(validateFilters([{ field: '', op: 'eq', value: 'abc' }])).toBeTruthy()
  expect(validateFilters([{ field: 'text', op: 'eq', value: '' }])).toBe('')
})
