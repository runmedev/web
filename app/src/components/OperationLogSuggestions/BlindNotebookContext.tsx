import { useState } from 'react'

import { CELL_PAGE, notebookPages, resolvePage } from '../../lib/notebookPages'
import type { parser_pb } from '../../runme/client'

/** Only authored cell source from the frozen proposal is rendered. Code and embeds stay inert. */
export function BlindNotebookContext({ notebook, reviewed, onOpen }: {
  notebook: parser_pb.Notebook
  onOpen: () => void
  reviewed: Set<string>
}) {
  const [open, setOpen] = useState(false)
  const pages = open ? notebookPages(notebook.metadata) : []
  const groups = new Map<string | undefined, parser_pb.Cell[]>()
  if (open) {
    for (const cell of notebook.cells) {
      const id = resolvePage(cell.metadata?.[CELL_PAGE], pages)
      const group = groups.get(id)
      if (group) group.push(cell)
      else groups.set(id, [cell])
    }
  }
  return <div>
    <button type="button" aria-expanded={open} className="rounded border px-2 py-1 text-sm"
      onClick={() => { if (!open) onOpen(); setOpen(!open) }}>
      {open ? 'Hide notebook context' : 'Show notebook context'}
    </button>
    {open && <section aria-label="Proposed notebook context" className="mt-3 space-y-3">
      {notebook.cells.length === 0 && <p>No cells in the proposed revision.</p>}
      {(pages.length ? pages : [{ id: undefined, name: 'Main' }]).map(page => (
        <section key={page.id ?? ''} aria-label={page.name}>
          <h3 className="font-semibold">{page.name}</h3>
          {(groups.get(page.id) ?? []).map((cell, index) => (
            <div key={cell.refId} className="my-2 rounded border p-2">
              <p className="text-xs font-medium">
                Cell {index + 1} · {reviewed.has(cell.refId) ? 'Under review' : 'Context'}
              </p>
              <pre className="whitespace-pre-wrap break-words text-sm">{cell.value || 'Empty cell'}</pre>
            </div>
          ))}
        </section>
      ))}
    </section>}
  </div>
}
