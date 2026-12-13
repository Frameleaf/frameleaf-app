/**
 * Small platform gaps the vendored editor assumes are filled (FL-88, `STU-201` "Safari/Firefox/
 * Chromium"). Freecut is developed against Chromium; Frameleaf runs it in every browser without
 * editing the vendor source, so the gaps are closed here, before the editor loads.
 *
 * - `requestIdleCallback` / `cancelIdleCallback`: Safari has neither. Freecut's autosave and several
 *   background caches schedule through them; without the shim they throw on Safari.
 * - `crypto.randomUUID` and `crypto.subtle`: no browser has either on a page opened over plain http,
 *   except on localhost, and many home servers are reached that way (FL-2063). Every id in the
 *   editor comes from the first, so without the shim it cannot even mount.
 */
import { sha256 } from './sha256'

/**
 * Chromium's File System Access pickers are hidden from the editor, so every browser takes the same
 * path: Freecut falls back to its portable flows, and nothing is written to or read from a local
 * folder behind Frameleaf's back (exports and bundles go to the host; media comes from the library).
 */
export function hideFileSystemPickers(target: typeof globalThis = globalThis): void {
  for (const name of ['showOpenFilePicker', 'showSaveFilePicker', 'showDirectoryPicker']) {
    if (name in target) {
      Object.defineProperty(target, name, { value: undefined, configurable: true, writable: true })
    }
  }
}

/** A version 4 UUID from `getRandomValues`, the same generator `randomUUID` uses, available everywhere. */
const randomUuid = (source: Crypto) => () =>
  '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (digit) =>
    (Number(digit) ^ (source.getRandomValues(new Uint8Array(1))[0]! & (15 >> (Number(digit) / 4)))).toString(16),
  ) as ReturnType<Crypto['randomUUID']>

/**
 * Ids and content checksums only. `subtle` gets `digest` with SHA-256 and nothing else, so code that
 * wants encryption, signatures or keys still fails on plain http instead of getting a weaker stand-in.
 */
function installCryptoShims(source: Crypto | undefined): void {
  if (!source) return
  const fill = (name: 'randomUUID' | 'subtle', value: unknown) =>
    Object.defineProperty(source, name, { value, configurable: true, writable: true })
  if (typeof source.randomUUID !== 'function') fill('randomUUID', randomUuid(source))
  if (!source.subtle) {
    fill('subtle', {
      digest: async (algorithm: AlgorithmIdentifier, data: BufferSource) => {
        const name = typeof algorithm === 'string' ? algorithm : algorithm.name
        if (name.toUpperCase() !== 'SHA-256')
          throw new DOMException(`${name} needs a page opened over https`, 'NotSupportedError')
        return sha256(data)
      },
    })
  }
}

export function installBrowserShims(target: typeof globalThis = globalThis): void {
  installCryptoShims(target.crypto)
  const scope = target as typeof globalThis & {
    requestIdleCallback?: (callback: IdleRequestCallback, options?: IdleRequestOptions) => number
    cancelIdleCallback?: (handle: number) => void
  }
  if (typeof scope.requestIdleCallback !== 'function') {
    scope.requestIdleCallback = (callback, options) => {
      const start = Date.now()
      return setTimeout(
        () =>
          callback({
            didTimeout: false,
            timeRemaining: () => Math.max(0, 50 - (Date.now() - start)),
          }),
        Math.min(options?.timeout ?? 1, 1),
      ) as unknown as number
    }
  }
  if (typeof scope.cancelIdleCallback !== 'function') {
    scope.cancelIdleCallback = (handle) => clearTimeout(handle)
  }
}
