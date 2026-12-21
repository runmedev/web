const storageKey = 'runme/explorer/show-only-runme-files'
const changeEvent = 'runme:explorer-options-changed'

/** Read the persisted Explorer preference. A new profile shows only .runme files. */
export function getShowOnlyRunmeFiles(): boolean {
  try {
    return window.localStorage.getItem(storageKey) !== 'false'
  } catch {
    return true
  }
}

/** Persist the filter for both the Explorer menu and AppKernel callers. */
export function setShowOnlyRunmeFiles(enabled: boolean): boolean {
  if (typeof enabled !== 'boolean') {
    throw new TypeError('explorer.setShowOnlyRunmeFiles expects a boolean.')
  }
  window.localStorage.setItem(storageKey, String(enabled))
  window.dispatchEvent(new Event(changeEvent))
  return enabled
}

/** Notify Explorer of an API or menu change in this tab or another tab. */
export function subscribeToExplorerOptions(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === storageKey || event.key === null) listener()
  }
  window.addEventListener('storage', onStorage)
  window.addEventListener(changeEvent, listener)
  return () => {
    window.removeEventListener('storage', onStorage)
    window.removeEventListener(changeEvent, listener)
  }
}
