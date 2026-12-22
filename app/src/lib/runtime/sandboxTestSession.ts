import { MessageChannel } from 'node:worker_threads'
import { vi } from 'vitest'

import { SandboxJSKernel, buildSandboxSrcDoc } from './sandboxJsKernel'

/** Run the actual iframe bootstrap and RPC protocol without a browser navigation.
 * Only use with trusted test programs. This is not an isolation boundary. */
export function sandboxTestSession(allowedMethods: string[]) {
  const html = buildSandboxSrcDoc({
    enableNet: true,
    enableOpfs: true,
    allowedMethods: new Set(allowedMethods),
  })
  const script = html.split('<script>')[1].split('</script>')[0]
  const { port1, port2 } = new MessageChannel()
  new Function('window', script)({
    addEventListener(_name: string, listener: (event: unknown) => void) {
      listener({
        data: { type: 'runme-appkernel-sandbox-init' },
        ports: [port2],
      })
    },
  })
  return {
    port: port1 as unknown as MessagePort,
    iframe: {} as HTMLIFrameElement,
    dispose() {
      port1.close()
      port2.close()
    },
  }
}

/** Replace only the iframe transport. Keep the kernel's actual authority. */
export function useInProcessSandbox() {
  type SessionHost = {
    allowedMethods: Set<string>
    createSession(): Promise<ReturnType<typeof sandboxTestSession>>
  }
  vi.spyOn(
    SandboxJSKernel.prototype as unknown as SessionHost,
    'createSession'
  ).mockImplementation(async function (this: SessionHost) {
    return sandboxTestSession([...this.allowedMethods])
  })
}
