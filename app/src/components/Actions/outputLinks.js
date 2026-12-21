// Installed before the output markup in an opaque-origin srcdoc iframe.
;(() => {
  'use strict'
  const script = document.currentScript
  const token = script.dataset.linkToken
  script.remove()

  // Keep the credential and the browser operations that use it private to
  // this closure. Output scripts run later in this same JavaScript realm.
  const post = parent.postMessage.bind(parent)
  const later = window.setTimeout.bind(window)
  const native = (fn) => Function.prototype.call.bind(fn)
  const pathOf = native(Event.prototype.composedPath)
  const matches = native(Element.prototype.matches)
  const setAttribute = native(Element.prototype.setAttribute)
  const canceled = native(
    Object.getOwnPropertyDescriptor(Event.prototype, 'defaultPrevented').get
  )
  const attribute = native(Element.prototype.getAttribute)
  const baseURI = native(
    Object.getOwnPropertyDescriptor(Node.prototype, 'baseURI').get
  )
  const parse = URL.parse
  const hrefOf = native(
    Object.getOwnPropertyDescriptor(URL.prototype, 'href').get
  )

  function activate(event) {
    if (event.type === 'auxclick' && event.button !== 1) return
    const path = pathOf(event)
    for (let i = 0; i < path.length; i++) {
      const link = path[i]
      if (!(link instanceof Element)) continue
      if (!matches(link, 'a[href],area[href]')) continue
      // The sandbox denies native popups. Redirect the default action there
      // so even a widget that stops propagation can't replace the output.
      setAttribute(link, 'target', '_blank')
      if (!event.isTrusted) return
      const url = parse(attribute(link, 'href'), baseURI(link))
      if (!url) return
      const href = hrefOf(url)
      // Let all widget listeners finish, including those on window. Use the
      // destination from the original link gesture, even if the DOM changes.
      later(() => {
        if (!canceled(event))
          post({ type: 'runme-output-link', token, href }, '*')
      }, 0)
      return
    }
  }
  addEventListener('click', activate, true)
  addEventListener('auxclick', activate, true)
})()
