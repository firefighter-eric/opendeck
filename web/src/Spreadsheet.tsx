import { useState, useMemo } from 'react'
import Papa from 'papaparse'
import { ErrorNote } from './ui'
export default function Spreadsheet({ text, tsv }: { text: string; tsv: boolean }) {
  const [n, set] = useState(0)
  const result = useMemo(
    () => Papa.parse<string[]>(text, { skipEmptyLines: true, delimiter: tsv ? '\t' : ',' }),
    [text, tsv],
  )
  const [header, ...rows] = result.data
  return (
    <>
      {result.errors.length > 0 && <ErrorNote text={result.errors[0].message} />}
      <div className="tools">
        <button disabled={n === 0} onClick={() => set(n - 1)}>
          Previous
        </button>
        <span>
          Page {n + 1} · {rows.length} rows
        </span>
        <button onClick={() => set(n + 1)} disabled={(n + 1) * 100 >= rows.length}>
          Next
        </button>
      </div>
      <table>
        <thead>
          <tr>
            {header?.slice(0, 150).map((v, i) => (
              <th key={i}>{v}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.slice(n * 100, n * 100 + 100).map((row, i) => (
            <tr key={i}>
              {row.slice(0, 150).map((v, j) => (
                <td key={j}>{v}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {header?.length > 150 && <p>Preview limited to the first 150 columns</p>}
    </>
  )
}
