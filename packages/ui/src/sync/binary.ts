// oxlint-disable-next-line typescript/no-namespace
export namespace Binary {
  export interface SearchResult {
    found: boolean
    index: number
  }

  export function search<T>(
    array: readonly T[],
    id: string,
    compare: (item: T) => string,
  ): SearchResult {
    let left = 0
    let right = array.length - 1

    while (left <= right) {
      const mid = Math.floor((left + right) / 2)
      const midId = compare(array[mid])

      if (midId === id) {
        return { found: true, index: mid }
      } else if (midId < id) {
        left = mid + 1
      } else {
        right = mid - 1
      }
    }

    return { found: false, index: left }
  }
}
