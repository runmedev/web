import {
  defaultGeneration,
  generateStyleSuggestions,
  validateGeneration,
} from '../../lib/generateStyleSuggestions'
import { getNotebookDataController } from '../../lib/notebookDataController'
import { createNotebooksApi } from '../../lib/runtime/runmeConsole'
import { parseNotebookPageUri } from '../../lib/workspaceDocuments/workspaceDocumentTypes'
import {
  useEffect,
  useId,
  useRef,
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
      <label htmlFor={id}>Style guide notebook</label>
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
const generationKey = 'runme.style-suggestions.v1'

export function SuggestionGraderSettings({
  currentUri,
}: { currentUri?: string | null } = {}) {
  const uri = parseNotebookPageUri(currentUri ?? '')?.notebookUri ?? currentUri
  const [generation, setGeneration] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(generationKey) ?? 'null')
      validateGeneration(saved)
      return {
        model: String(saved.model),
        candidates: Number(saved.candidates),
        keep: Number(saved.keep),
      }
    } catch {
      return defaultGeneration
    }
  })
  const job = useRef<AbortController | null>(null)
  const [generating, setGenerating] = useState(false)
  useEffect(() => () => job.current?.abort(), [uri])
  const generate = async () => {
    if (!uri || job.current) return
    const controller = new AbortController()
    job.current = controller
    setGenerating(true)
    setMessage('Generating and scoring suggestions…')
    try {
      validateGeneration(generation)
      const notebook = getNotebookDataController().getNotebookData(uri)
      if (!notebook?.supportsProposalRequest())
        throw new Error(
          'Open a writable .runme notebook to generate suggestions.'
        )
      const api = createNotebooksApi({
        resolveNotebook: () =>
          getNotebookDataController().getNotebookData(uri) ?? null,
      })
      const count = await generateStyleSuggestions(
        api,
        uri,
        settings,
        generation,
        controller.signal
      )
      setMessage(
        'Added ' + count + ' suggestions. Open Compare changes to review them.'
      )
    } catch (error) {
      setMessage(
        controller.signal.aborted
          ? 'Generation cancelled.'
          : error instanceof Error
            ? error.message
            : 'Could not generate suggestions.'
      )
    } finally {
      job.current = null
      setGenerating(false)
    }
  }

  const [settings, setSettings] = useState(getGraderSettings)
  const vault = useSyncExternalStore(keyVault.subscribe, keyVault.getSnapshot)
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
          throw new Error('Select an available OpenAI key.')
        if (!settings.instructionsUri)
          throw new Error('Select a mounted instructions notebook.')
        await readRubric(settings.instructionsUri)
      }
      validateGeneration(generation)
      setSettings(saveGraderSettings(settings))
      localStorage.setItem(generationKey, JSON.stringify(generation))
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
        OpenAI key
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
        Choose a key from your unlocked Key Vault or one supplied by Codex for
        this tab.
      </p>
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
      <label className="block text-sm">
        <input
          type="checkbox"
          checked={settings.includePageContext === true}
          onChange={(e) =>
            setSettings({ ...settings, includePageContext: e.target.checked })
          }
        />{' '}
        Include proposal-time page names and cell order in live grading
      </label>
      <label className="block text-sm">
        <input
          type="checkbox"
          checked={settings.captureForecasts === true}
          onChange={(e) =>
            setSettings({ ...settings, captureForecasts: e.target.checked })
          }
        />{' '}
        Save predictions and display history in the reviewed notebook
      </label>
      <p className="text-xs text-nb-text-muted">
        Grading sends the selected Markdown instructions, baseline text and
        proposed change to OpenAI when you open Compare changes. Comments,
        outputs, authors and labels are excluded. Requests use your API key and
        may incur charges. Saved predictions sync with the notebook.
      </p>
      <button
        type="button"
        className="rounded bg-nb-accent px-3 py-2 text-white"
        onClick={save}
      >
        Save grader settings
      </button>
      <fieldset disabled={generating} className="space-y-2">
        <legend>Generate suggestions for the current notebook</legend>
        <label className="block text-sm">
          Codex model
          <input
            className={fieldClass}
            value={generation.model}
            onChange={(e) =>
              setGeneration({ ...generation, model: e.target.value })
            }
          />
        </label>
        {(
          [
            ['candidates', 'Candidates to generate'],
            ['keep', 'Suggestions to add'],
          ] as const
        ).map(([key, label]) => (
          <label key={key} className="block text-sm">
            {label}
            <input
              type="number"
              min={1}
              max={key === 'keep' ? generation.candidates : 400}
              className={fieldClass}
              value={Number.isNaN(generation[key]) ? '' : generation[key]}
              onChange={(e) =>
                setGeneration({ ...generation, [key]: e.target.valueAsNumber })
              }
            />
          </label>
        ))}
        <button
          type="button"
          className="rounded bg-nb-accent px-3 py-2 text-white disabled:opacity-40"
          disabled={!uri || !settings.keyName || !settings.instructionsUri}
          onClick={() => void generate()}
        >
          Generate suggestions
        </button>
      </fieldset>
      <p role="status" className="text-sm">
        {message}
      </p>
    </section>
  )
}
