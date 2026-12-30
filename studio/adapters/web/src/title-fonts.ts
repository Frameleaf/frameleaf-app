/**
 * The seven title families, from the editor itself (FL-2511): the same files the server gives a render,
 * so a title looks in the editor as it does in the film. The browser fetches a file when a title uses it.
 */
const FAMILIES: Record<string, string> = {
  anton: 'Anton',
  'bebas-neue': 'Bebas Neue',
  inter: 'Inter',
  'inter-tight': 'Inter Tight',
  orbitron: 'Orbitron',
  'playfair-display': 'Playfair Display',
  'space-grotesk': 'Space Grotesk',
}

const files = import.meta.glob<string>('../../../../server/resources/studio-fonts/*.ttf', {
  query: '?url',
  import: 'default',
  eager: true,
})

export const titleFaces = Object.entries(files).map(([path, url]) => {
  const [, slug, subset, weight, style] =
    /([a-z-]+?)-(latin-ext|latin)-(\d+)-(normal|italic)\.ttf$/.exec(path) ?? []
  const family = FAMILIES[slug ?? '']
  if (!family) throw new Error(`Not a title font: ${path}`)
  return { family, subset, weight: weight!, style: style!, url }
})

/** What `latin-ext` holds besides `latin`; without it a plain title would fetch both files. */
const EXTENDED =
  'U+0100-0130, U+0132-0151, U+0154-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+1D00-1DBF, ' +
  'U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C0, U+2113, U+2C60-2C7F, U+A720-A7FF'

export function addTitleFonts(): void {
  if (!document.fonts) return // jsdom
  for (const { family, subset, weight, style, url } of titleFaces) {
    document.fonts.add(
      new FontFace(family, `url("${new URL(url, document.baseURI).href}")`, {
        weight,
        style,
        ...(subset === 'latin-ext' && { unicodeRange: EXTENDED }),
      }),
    )
  }
}
