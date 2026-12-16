// Drive's parents field is authoritative even when a viewer can't list the
// parent. Follow only real folder metadata, not shortcuts or UI paths.
export async function findDriveAncestors(
  parents: string[],
  trusted: readonly string[],
  readParents: (id: string) => Promise<string[]>
): Promise<string[]> {
  const seen = new Set(parents)
  if (trusted.length === 0 || trusted.some((id) => seen.has(id)))
    return [...seen]
  const queue = [...seen]
  // Bound upstream calls and cycles. A missing path never establishes trust.
  for (let i = 0; i < queue.length && i < 64; i++) {
    let next: string[]
    try {
      next = await readParents(queue[i])
    } catch {
      continue
    }
    for (const id of next) {
      if (seen.has(id)) continue
      seen.add(id)
      if (trusted.includes(id)) return [...seen]
      queue.push(id)
    }
  }
  return [...seen]
}
