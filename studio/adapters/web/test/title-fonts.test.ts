import { readFileSync } from 'node:fs'
import path from 'node:path'
import { expect, it, vi } from 'vite-plus/test'
import { addTitleFonts, titleFaces } from '../src/title-fonts'

it('FL-2511: the editor has every face a render gets, and fetches none before a title uses it', () => {
  const catalogue = readFileSync(path.join(__dirname, '../../../../server/src/utils/studio-fonts.generated.ts'), 'utf8')
  const render = [...catalogue.matchAll(/file: '([^']+)\.ttf'/g)].map(([, file]) => file)
  const slug = (family: string) => family.toLowerCase().replaceAll(' ', '-')
  expect(titleFaces.map((face) => `${slug(face.family)}-${face.subset}-${face.weight}-${face.style}`).toSorted()).toEqual(
    render.toSorted(),
  )

  const load = vi.fn()
  const added: Array<{ family: string; range?: string }> = []
  vi.stubGlobal(
    'FontFace',
    class {
      load = load
      constructor(public family: string, public source: string, public descriptors: { unicodeRange?: string }) {}
    },
  )
  Object.defineProperty(document, 'fonts', { configurable: true, value: { add: (face: never) => added.push(face) } })
  addTitleFonts()
  expect(added).toHaveLength(render.length)
  expect(load).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
})
