import { useEffect, useState } from 'react'
import type { useDriveCollection } from '../../lib/useDriveCollection'
import type { DriveNotebookStore } from '../../storage/drive'

type CollectionState = ReturnType<typeof useDriveCollection>

const actionStyle =
  'rounded-nb-sm border border-nb-border px-2 py-1 hover:bg-nb-surface-3 focus-visible:ring-2 focus-visible:ring-nb-accent'

/** Show link resolution, recovery and Drive sign-in in the report workspace. */
export function DriveReportLinkStatus({
  collection,
}: {
  collection: CollectionState
}) {
  let message = 'This report is unavailable.'
  if (collection.invalid) message = 'This report link is invalid.'
  else if (!collection.connected)
    message = 'Connect Google Drive to open this report.'
  else if (collection.loading) message = 'Loading report…'
  else if (collection.failed)
    message =
      'Could not load the report. Check your Google Drive access and try again.'
  else if (collection.empty) message = 'No reports match this collection.'
  else if (collection.missingEdition) message = 'This edition is unavailable.'

  return (
    <div id="drive-report-link-status" className="space-y-3 p-3 text-sm">
      <p role="status">{message}</p>
      <div id="drive-report-link-actions" className="flex flex-wrap gap-2">
        {!collection.invalid && !collection.connected && (
          <button
            className={actionStyle}
            onClick={() => void collection.connect()}
          >
            Connect Google Drive
          </button>
        )}
        {collection.connected && collection.failed && (
          <button className={actionStyle} onClick={collection.refresh}>
            Try again
          </button>
        )}
        {collection.missingEdition && (
          <button className={actionStyle} onClick={collection.openLatest}>
            Open latest
          </button>
        )}
        <button className={actionStyle} onClick={collection.leaveReport}>
          Back to workspace
        </button>
      </div>
    </div>
  )
}

/** Preview the Google-generated PDF while keeping the original available in Docs. */
export function GoogleReportPreview({
  drive,
  report,
  onClose,
}: {
  drive: DriveNotebookStore
  report: { uri: string; name: string }
  onClose: () => void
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
        <div
          id="google-report-actions"
          className="flex flex-wrap items-center gap-3"
        >
          <a className="underline" href={uri} target="_blank" rel="noreferrer">
            Open in Google Docs
          </a>
          <button className={actionStyle} onClick={onClose}>
            Back to workspace
          </button>
        </div>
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
