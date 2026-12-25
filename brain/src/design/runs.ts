// The cells of a box written as runs: [which kind, how many in a row, which kind, how many, …]. Drafts on disk and the
// areas the body reads out are both kept this way.

export function encodeRuns(cells: Uint16Array): number[] {
  const runs: number[] = []
  for (let i = 0; i < cells.length; ) {
    let j = i + 1
    while (j < cells.length && cells[j] === cells[i]) j++
    runs.push(cells[i]!, j - i)
    i = j
  }
  return runs
}

/** The cells of untrusted runs that have to fill volume cells with kinds from 0 to last; wrong makes the error that is thrown. */
export function decodeRuns(runs: unknown, volume: number, last: number, wrong: (what: 'missing' | 'kind' | 'size') => Error): Uint16Array {
  if (!Array.isArray(runs) || runs.length % 2 !== 0) throw wrong('missing')
  const cells = new Uint16Array(volume)
  let at = 0
  for (let i = 0; i < runs.length; i += 2) {
    const index: unknown = runs[i]
    const count: unknown = runs[i + 1]
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > last) throw wrong('kind')
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || at + count > volume) throw wrong('size')
    if (index !== 0) cells.fill(index, at, at + count)
    at += count
  }
  if (at !== volume) throw wrong('size')
  return cells
}
