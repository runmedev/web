let pending: Promise<void> | null = null

/** Drive and the agent feed share the GIS library, but not their token clients. */
export function loadGoogleIdentity(): Promise<void> {
  if (window.google?.accounts?.oauth2?.initTokenClient) return Promise.resolve()
  if (pending) return pending
  pending = new Promise<void>((resolve, reject) => {
    const src = 'https://accounts.google.com/gsi/client'
    const existing = document.querySelector<HTMLScriptElement>(
      `script[src="${src}"]`
    )
    const script = existing ?? document.createElement('script')
    script.addEventListener('load', () => resolve(), { once: true })
    script.addEventListener(
      'error',
      () => {
        script.remove()
        reject(
          new Error(
            'Google sign-in could not load. Check your connection and try again.'
          )
        )
      },
      { once: true }
    )
    if (!existing) {
      script.src = src
      script.async = true
      script.defer = true
      document.head.appendChild(script)
    }
  }).finally(() => {
    pending = null
  })
  return pending
}
