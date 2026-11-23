import {
  useEffect,
  useId,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react'
import {
  getGraderSettings,
  saveGraderSettings,
  readRubric,
  listRubrics,
} from '../../lib/suggestionGrader'

import { keyVault } from '../../lib/keyvault/store'
import {
  matchExplorerNotebooks,
  type ExplorerNotebook,
} from '../../lib/explorerNotebookSearch'

const fieldClass =
  'mt-1 block w-full rounded border border-nb-border bg-nb-surface p-2 text-nb-text'

/** Search text is temporary. A click or Enter selects the mounted file by URI. */
function InstructionsNotebookField({
  files,
  uri,
  onSelect,
  loaded,
}: {
  files: ExplorerNotebook[]
  uri: string
  onSelect: (uri: string) => void
  loaded: boolean
}) {
  const id = useId()
  const listId = id + '-matches'
  const [query, setQuery] = useState<string | null>(null)
  const [activeUri, setActiveUri] = useState('')
  const selected = files.find((file) => file.uri === uri)
  const matches = useMemo(
    () => matchExplorerNotebooks(files, query ?? ''),
    [files, query]
  )
  const index = Math.max(
    0,
    matches.findIndex((file) => file.uri === activeUri)
  )
  const active = matches[index]
  useEffect(() => {
    if (activeUri)
      document
        .getElementById(listId + index)
        ?.scrollIntoView?.({ block: 'nearest' })
  }, [activeUri, index, listId])

  function choose(file: ExplorerNotebook) {
    onSelect(file.uri)
    setQuery(null)
  }

  return (
    <div id="grader-instructions-picker" className="relative text-sm">
      <label htmlFor={id}>Instructions notebook</label>
      <input
        id={id}
        className={fieldClass}
        role="combobox"
        autoComplete="off"
        aria-autocomplete="list"
        aria-expanded={!!active}
        aria-controls={listId}
        aria-activedescendant={active ? listId + index : undefined}
        placeholder="Search mounted notebooks by name"
        title={
          selected
            ? [selected.folder, selected.name].filter(Boolean).join('/')
            : uri
        }
        value={query ?? selected?.name ?? uri}
        onFocus={(event) => event.target.select()}
        onBlur={() => setQuery(null)}
        onChange={(event) => {
          setQuery(event.target.value)
          setActiveUri('')
          if (!event.target.value) onSelect('')
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            setQuery(null)
          } else if (active && event.key === 'Enter') {
            event.preventDefault()
            choose(active)
          } else if (
            active &&
            (event.key === 'ArrowDown' || event.key === 'ArrowUp')
          ) {
            event.preventDefault()
            const step = event.key === 'ArrowDown' ? 1 : -1
            setActiveUri(
              matches[(index + step + matches.length) % matches.length].uri
            )
          }
        }}
      />
      <ul
        id={listId}
        role="listbox"
        aria-label="Matching notebooks"
        hidden={!active}
        className="absolute z-10 mt-1 max-h-64 w-full overflow-auto rounded border border-nb-border bg-nb-surface shadow"
      >
        {matches.map((file, i) => (
          <li
            key={file.uri}
            id={listId + i}
            role="option"
            aria-label={[file.folder, file.name].filter(Boolean).join('/')}
            aria-selected={i === index}
            className={
              'cursor-pointer px-2 py-1 hover:bg-nb-accent-soft ' +
              (i === index ? 'bg-nb-accent-soft' : '')
            }
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => choose(file)}
          >
            <span className="block break-all">{file.name}</span>
            <span className="block break-all text-xs text-nb-text-muted">
              {file.folder}
            </span>
          </li>
        ))}
      </ul>
      {query?.trim() && !active && (
        <p role="status" className="text-xs text-nb-text-muted">
          {loaded ? 'No matching notebooks.' : 'Searching mounted notebooks…'}
        </p>
      )}
    </div>
  )
}

/** Local drafts are only persisted by Save. Secrets never populate a saved-key input. */
export function SuggestionGraderSettings() {
  const [settings, setSettings] = useState(getGraderSettings)
  const vault = useSyncExternalStore(keyVault.subscribe, keyVault.getSnapshot)
  const [sessionName, setSessionName] = useState(settings.keyName)
  const [importing, setImporting] = useState(false)
  const keyNames = [
    ...new Set([...vault.names, ...(vault.sessionNames ?? [])]),
  ].sort()
  const [files, setFiles] = useState<ExplorerNotebook[]>([])
  const [loaded, setLoaded] = useState(false)
  const [message, setMessage] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    async function list() {
      for await (const batch of listRubrics(controller.signal)) {
        if (!controller.signal.aborted) setFiles((old) => [...old, ...batch])
      }
    }
    void list()
      .catch(() => {
        if (!controller.signal.aborted)
          setMessage('Unable to list mounted notebooks.')
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoaded(true)
      })
    return () => controller.abort()
  }, [])
  const save = async () => {
    try {
      if (settings.enabled) {
        if (!keyNames.includes(settings.keyName))
          throw new Error('Unlock Key Vault and select an API key.')
        if (!settings.instructionsUri)
          throw new Error('Select a mounted instructions notebook.')
        await readRubric(settings.instructionsUri)
      }
      setSettings(saveGraderSettings(settings))
      setMessage('AI grader settings saved.')
    } catch (e) {
      setMessage(e instanceof Error ? e.message : 'Could not save settings')
    }
  }
  return (
    <section
      id="suggestion-grader-settings"
      className="h-full w-full space-y-4 overflow-y-auto p-4"
    >
      <h2 className="text-lg font-semibold">AI grader</h2>
      <p className="text-sm text-nb-text-muted">
        Predict whether to accept or reject a cell change. Predictions are
        advisory; only you can accept or undo edits.
      </p>
      <label className="block text-sm">
        OpenAI key in Key Vault
        <select
          className={fieldClass}
          value={settings.keyName}
          onChange={(e) =>
            setSettings({ ...settings, keyName: e.target.value })
          }
        >
          <option value="">Select a key</option>
          {settings.keyName && !keyNames.includes(settings.keyName) && (
            <option value={settings.keyName}>
              {settings.keyName} (unavailable)
            </option>
          )}
          {keyNames.map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
      </label>
      <p className="text-xs text-nb-text-muted">
        Add your OpenAI API key in Key Vault and unlock it to grade.
      </p>
      <details className="text-sm">
        <summary>Tab-only API key</summary>
        <p className="my-2 text-xs">
          Import a single-key text file for this tab. Import again to replace
          it. Refresh clears imported keys.
        </p>
        <label className="block">
          Session key name
          <input
            className={fieldClass}
            value={sessionName}
            onChange={(event) => setSessionName(event.target.value)}
          />
        </label>
        <label className="my-2 block">
          Import session key file
          <input
            className={fieldClass}
            type="file"
            disabled={!sessionName.trim() || importing}
            onChange={async (event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (!file) return
              const name = sessionName.trim()
              setImporting(true)
              try {
                await keyVault.importSessionKey(name, file)
                setSettings((old) => ({ ...old, keyName: name }))
                setMessage('Session key loaded.')
              } catch {
                setMessage(
                  'Import failed. Choose a single-key text file (up to 4 KiB) and a valid key name.'
                )
              } finally {
                setImporting(false)
              }
            }}
          />
        </label>
        {(vault.sessionNames ?? []).map((name) => (
          <button
            key={name}
            type="button"
            className="block text-nb-accent"
            onClick={() => {
              keyVault.clearSessionKey(name)
              setMessage('Session key cleared.')
            }}
          >
            Clear session key {name}
          </button>
        ))}
      </details>
      <InstructionsNotebookField
        files={files}
        loaded={loaded}
        uri={settings.instructionsUri}
        onSelect={(instructionsUri) =>
          setSettings({ ...settings, instructionsUri })
        }
      />
      {(['organization', 'project'] as const).map((field) => (
        <label key={field} className="block text-sm">
          {field === 'organization'
            ? 'Organization (optional)'
            : 'Project (optional)'}
          <input
            className={fieldClass}
            value={settings[field]}
            onChange={(e) =>
              setSettings({ ...settings, [field]: e.target.value })
            }
          />
        </label>
      ))}
      <label className="block text-sm">
        <input
          type="checkbox"
          checked={settings.enabled}
          onChange={(e) =>
            setSettings({ ...settings, enabled: e.target.checked })
          }
        />{' '}
        Enable automatic predictions when reviewing
      </label>
      <p className="text-xs text-nb-text-muted">
        Grading sends the selected Markdown instructions, baseline text and
        proposed change to OpenAI when you open Compare changes. Comments,
        outputs, authors and labels are excluded. Requests use your API key and
        may incur charges. Two requests run at a time; predictions are cached
        for this view only.
      </p>
      <button
        type="button"
        className="rounded bg-nb-accent px-3 py-2 text-white"
        onClick={save}
      >
        Save grader settings
      </button>
      <p role="status" className="text-sm">
        {message}
      </p>
    </section>
  )
}
