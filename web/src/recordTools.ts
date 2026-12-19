export type Condition = { field: string; op: string; value: string }

export function fieldAt(record: Record<string, unknown>, path: string): unknown {
  if (Object.hasOwn(record, path)) return record[path]
  let node: unknown = record
  for (const key of path.split('.')) {
    if (!node || typeof node !== 'object' || !Object.hasOwn(node, key)) return
    node = (node as Record<string, unknown>)[key]
  }
  return node
}

export function columnNames(input: string) {
  return [
    ...new Set(
      input
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ]
}

export function validateFilters(filters: Condition[]) {
  for (const { field, op, value } of filters) {
    if (!field.trim()) return 'Enter a field for each condition.'
    if (['lt', 'gt', 'lte', 'gte'].includes(op) && (!value.trim() || !Number.isFinite(Number(value))))
      return 'Enter a number for ' + field + '.'
  }
  return ''
}
