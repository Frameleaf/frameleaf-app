import { createHash, webcrypto } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { installBrowserShims } from '../src/browser-shims'
import { createClosedVectorSources } from '../src/closed-vector-sources'
import { graphDigest } from '../src/canonical-commands'

/** What a browser leaves of `crypto` on a page opened over plain http (FL-2063). */
const insecureCrypto = () => ({
  getRandomValues: <T extends ArrayBufferView>(bytes: T): T => webcrypto.getRandomValues(bytes as never) as T,
})

afterEach(() => vi.unstubAllGlobals())

describe('a page that is not a secure context', () => {
  it('mounts and digests the graph without the browser crypto it withholds', async () => {
    vi.stubGlobal('crypto', insecureCrypto())
    // The call that used to end every mount with "Studio stopped working".
    expect(() => createClosedVectorSources()).toThrow('crypto.randomUUID is not a function')

    installBrowserShims()

    expect(() => createClosedVectorSources()).not.toThrow()
    expect(await graphDigest({ b: 1, a: 'é' })).toBe(createHash('sha256').update('{"a":"é","b":1}').digest('hex'))
  })

  it('makes distinct version 4 ids', () => {
    vi.stubGlobal('crypto', insecureCrypto())
    installBrowserShims()
    const ids = Array.from({ length: 500 }, () => crypto.randomUUID())
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of ids) expect(id).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/)
  })

  it('gives the real SHA-256 at every padding length, for views and past one turn', async () => {
    vi.stubGlobal('crypto', insecureCrypto())
    installBrowserShims()
    const large = Buffer.alloc(8 * 1024 * 1024 + 77, 0xa5)
    for (const bytes of [...Array.from({ length: 130 }, (_, size) => Buffer.alloc(size, size)), large]) {
      const digest = await crypto.subtle.digest('SHA-256', bytes)
      expect(Buffer.from(digest).toString('hex')).toBe(createHash('sha256').update(bytes).digest('hex'))
    }
  })

  it('stands in for nothing but the checksum', async () => {
    vi.stubGlobal('crypto', insecureCrypto())
    installBrowserShims()
    await expect(crypto.subtle.digest('SHA-1', new Uint8Array(1))).rejects.toThrow('https')
    expect(crypto.subtle.encrypt).toBeUndefined()
    expect(crypto.subtle.importKey).toBeUndefined()
  })

  it('leaves a secure page its own crypto', () => {
    const own = { ...insecureCrypto(), randomUUID: () => 'own', subtle: webcrypto.subtle }
    vi.stubGlobal('crypto', own)
    installBrowserShims()
    expect(crypto.randomUUID()).toBe('own')
    expect(crypto.subtle).toBe(webcrypto.subtle)
  })
})
