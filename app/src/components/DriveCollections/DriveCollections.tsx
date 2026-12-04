import { useEffect, useState, type FormEvent } from 'react'
import { ArchiveBoxIcon } from '@heroicons/react/24/outline'
import type { useDriveCollection } from '../../lib/useDriveCollection'
import type { DriveNotebookStore } from '../../storage/drive'

type CollectionState = ReturnType<typeof useDriveCollection>

const inputStyle =
  'w-full rounded-nb-sm border border-nb-border bg-white px-2 py-1.5'
const actionStyle =
  'rounded-nb-sm border border-nb-border px-2 py-1 hover:bg-nb-surface-3 focus-visible:ring-2 focus-visible:ring-nb-accent disabled:opacity-50'

/** Open collections from the same toolbar as Explorer and Open Documents. */
export function DriveCollectionsButton({
  collection,
}: {
  collection: CollectionState
}) {
  return (
    <button
      type="button"
      aria-label="Collections"
      aria-expanded={collection.open}
      aria-controls={collection.open ? 'drive-collections' : undefined}
      className={`group side-btn ${collection.open ? 'side-btn-active' : 'side-btn-inactive'} focus-visible:ring-2 focus-visible:ring-nb-accent`}
      onClick={collection.toggle}
    >
      <ArchiveBoxIcon className="h-5 w-5" aria-hidden="true" />
      <span
        aria-hidden="true"
        className="side-tooltip group-focus-visible:opacity-100"
      >
        Browse report collections
      </span>
    </button>
  )
}

/** Label edits are scoped to the file shown when this form mounts. */
function LabelForm({ collection }: { collection: CollectionState }) {
  const [value, setValue] = useState(collection.currentLabel)
  const [message, setMessage] = useState('')
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setMessage('')
    try {
      await collection.saveLabel(value)
      setMessage('Collection label saved.')
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : 'Could not save the collection label.'
      )
    }
  }
  return (
    <form
      onSubmit={submit}
      className="space-y-2 border-t border-nb-border pt-3"
    >
      <label htmlFor="collection-label" className="font-medium">
        Collection label
      </label>
      <input
        id="collection-label"
        className={inputStyle}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        aria-describedby="collection-label-help"
      />
      <p id="collection-label-help" className="text-xs text-nb-text-muted">
        Clear the label to remove this report from its collection.
      </p>
      <button
        className={actionStyle}
        disabled={collection.saving || value.trim() === collection.currentLabel}
      >
        Save label
      </button>
      <p role="status">{message}</p>
    </form>
  )
}

/** Show label history and controls in a scrollable sidebar to the left of the report. */
export function DriveCollectionsPanel({
  collection,
}: {
  collection: CollectionState
}) {
  const [input, setInput] = useState('')
  const [invalidInput, setInvalidInput] = useState(false)
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const opened = collection.openTarget(input)
    setInvalidInput(!opened)
    if (opened) setInput('')
  }

  return (
    <aside
      id="drive-collections"
      aria-label="Collections"
      className="h-full w-64 max-w-[40vw] shrink-0 space-y-3 overflow-auto border-r border-nb-border bg-nb-surface p-3 text-sm"
    >
      <h2 className="font-semibold">
        {collection.selector?.label ?? 'Collections'}
      </h2>
      {!collection.connected && (
        <button
          className={actionStyle}
          onClick={() => void collection.connect()}
        >
          Connect Google Drive
        </button>
      )}
      {collection.invalid && (
        <p role="alert">This collection or report link is invalid.</p>
      )}
      {collection.loading && <p role="status">Loading from Google Drive…</p>}
      {collection.failed && (
        <p role="alert">
          Could not load from Google Drive. Check your access and{' '}
          <button className="underline" onClick={collection.refresh}>
            try again
          </button>
          .
        </p>
      )}
      {collection.selector && (
        <>
          <div id="collection-actions" className="flex flex-wrap gap-2">
            <button
              className={actionStyle}
              disabled={!collection.members?.length}
              onClick={() => collection.selectEdition()}
            >
              Open latest
            </button>
            <button
              className={actionStyle}
              onClick={() => void collection.copyLatest()}
            >
              Copy latest link
            </button>
          </div>
          {!collection.failed && collection.members?.length === 0 && (
            <p>No matching reports.</p>
          )}
          {!collection.failed &&
            (collection.members?.length ?? 0) > 0 &&
            collection.pinnedId !== null &&
            !collection.selected && (
              <p role="status">
                This edition is unavailable. Open latest to see the newest
                report.
              </p>
            )}
          <ul id="collection-editions" className="space-y-1">
            {collection.members?.map((edition, index) => (
              <li key={edition.id}>
                <button
                  type="button"
                  aria-current={
                    collection.selected?.id === edition.id ? 'true' : undefined
                  }
                  className="block w-full rounded-nb-sm px-2 py-1.5 text-left hover:bg-nb-surface-3 focus-visible:ring-2 focus-visible:ring-nb-accent aria-[current=true]:bg-nb-accent-soft"
                  onClick={() => collection.selectEdition(edition)}
                >
                  <span className="block break-words font-medium">
                    {edition.name}
                  </span>
                  {edition.createdTime && (
                    <time
                      dateTime={edition.createdTime}
                      className="text-xs text-nb-text-muted"
                    >
                      {edition.createdTime.slice(0, 10)}
                    </time>
                  )}
                  {index === 0 && (
                    <span className="ml-2 text-xs text-nb-text-muted">
                      Latest
                    </span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {collection.editable && (
        <LabelForm
          key={JSON.stringify([
            collection.identity,
            collection.labelUri,
            collection.currentLabel,
          ])}
          collection={collection}
        />
      )}
      <form
        className="space-y-2 border-t border-nb-border pt-3"
        onSubmit={submit}
      >
        <label htmlFor="collection-target" className="font-medium">
          Open a collection or Google Doc
        </label>
        <input
          id="collection-target"
          className={inputStyle}
          aria-describedby="collection-target-help"
          aria-invalid={invalidInput}
          value={input}
          onChange={(event) => {
            setInput(event.target.value)
            setInvalidInput(false)
          }}
        />
        <p id="collection-target-help" className="text-xs text-nb-text-muted">
          Enter <code>folder:&lt;id&gt; collection=&lt;label&gt;</code> or paste
          a Google Docs link.
        </p>
        {invalidInput && (
          <p role="alert">Enter a valid selector or Google Docs link.</p>
        )}
        <button className={actionStyle} disabled={!input.trim()}>
          Open
        </button>
      </form>
    </aside>
  )
}

/** Preview the Google-generated PDF while keeping the original available in Docs. */
export function GoogleReportPreview({
  drive,
  report,
}: {
  drive: DriveNotebookStore
  report: { uri: string; name: string }
}) {
  const [preview, setPreview] = useState<{ uri: string; url: string | null }>()
  const { uri, name } = report

  useEffect(() => {
    const controller = new AbortController()
    let objectUrl: string | undefined
    void drive
      .exportDocumentPdf(uri, controller.signal)
      .then((pdf) => {
        if (controller.signal.aborted) return
        objectUrl = URL.createObjectURL(pdf)
        setPreview({ uri, url: objectUrl })
      })
      .catch(() => {
        if (!controller.signal.aborted) setPreview({ uri, url: null })
      })
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [drive, uri])

  return (
    <section
      id="google-report-preview"
      className="flex h-full min-h-0 flex-col"
      aria-label={name}
    >
      <header className="flex items-center justify-between gap-3 border-b border-nb-border p-3">
        <h1 className="break-words font-semibold">{name}</h1>
        <a
          className="shrink-0 underline"
          href={uri}
          target="_blank"
          rel="noreferrer"
        >
          Open in Google Docs
        </a>
      </header>
      {preview?.uri !== uri ? (
        <p className="p-3" role="status">
          Loading report preview…
        </p>
      ) : preview.url ? (
        <iframe className="min-h-0 flex-1" src={preview.url} title={name} />
      ) : (
        <p className="p-3" role="alert">
          The report preview is unavailable. You can open the original in Google
          Docs.
        </p>
      )}
    </section>
  )
}
