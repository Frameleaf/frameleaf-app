import { describe, expect, it } from 'vite-plus/test'
import { changeAppLanguage, i18n } from '@/i18n'
import { TRANSCRIPT_ENGINE_STRINGS, transcriptEngineStrings } from '@frameleaf/host/transcript-strings'
import { CUTOUT_ENGINE_STRINGS } from '@frameleaf/host/cutout-strings'
import { STABILISE_ENGINE_STRINGS } from '@frameleaf/host/stabilise-strings'
import { CAPTION_STYLE_ENGINE_STRINGS } from '@frameleaf/host/caption-style-strings'
import { ENGINE_CONTROLS_STRINGS } from '@frameleaf/host/engine-controls-strings'
import { SHELL_STRINGS } from '@frameleaf/host/shell-strings'
import { TIMELINE_STRINGS } from '@frameleaf/host/timeline-strings'
import { BIN_STRINGS } from '@frameleaf/host/bin-strings'
import { DIALOG_STRINGS } from '@frameleaf/host/dialog-strings'
import { ADVANCED_STRINGS, advancedStrings } from '@frameleaf/host/advanced-strings'
import { applyHostEngineStrings, spellAmerican } from '../src/host-engine-strings'

describe('FL-450 host-translated engine messages', () => {
  it("the engine's locked-track refusal has its own English until the host sends a translation", async () => {
    await changeAppLanguage('en')
    expect(i18n.t('timeline.track.lockedTrackRefused')).toBe(
      'This track is locked. Unlock it to place clips here.',
    )
  })

  it("writes the host's translation over the engine key in the current language only", () => {
    const writes: Array<[string, string, string, string]> = []
    const engine = {
      resolvedLanguage: 'de',
      language: 'de-DE',
      addResource: (...args: [string, string, string, string]) => writes.push(args),
    }
    applyHostEngineStrings(engine, { lockedTrackRefused: 'Diese Spur ist gesperrt.', previewTitle: 'Vorschau' })
    expect(writes).toEqual([['de', 'translation', 'timeline.track.lockedTrackRefused', 'Diese Spur ist gesperrt.']])
  })

  it('FL-2511: fills in the words the editor lacks in a language, and leaves its own', async () => {
    await changeAppLanguage('en')
    const english = Object.values(ADVANCED_STRINGS).flat()
    for (const key of english) expect(typeof i18n.getResource('en', 'translation', key), key).toBe('string')
    expect(advancedStrings((key) => key, 'en')).toEqual({})
    const strings = advancedStrings((key) => `[${key}]`, 'ar')
    const has: Record<string, string> = { 'editor.propertiesSidebar.title': 'Eigenschaften' }
    const written = (language: string) => {
      const writes = new Map<string, string>()
      applyHostEngineStrings(
        {
          resolvedLanguage: language,
          getResource: (_language: string, _namespace: string, key: string) => has[key],
          addResource: (_language: string, _namespace: string, key: string, value: string) => writes.set(key, value),
          getResourceBundle: () => ({}),
        },
        strings,
      )
      return writes
    }
    const properties = '[frameleaf_studio_advanced_properties]'
    expect(written('en').get('editor.propertiesSidebar.title')).toBe(properties)
    expect(written('de').has('editor.propertiesSidebar.title')).toBe(false)
    expect(written('de').get('editor.lottieSection.properties')).toBe(properties)
  })

  it('FL-562: every transcript panel string has engine English with the same run-time values', async () => {
    await changeAppLanguage('en')
    for (const entry of Object.values(TRANSCRIPT_ENGINE_STRINGS)) {
      const english = i18n.t(entry.engine)
      expect(english, entry.engine).not.toBe(entry.engine)
      const markers = [...(i18n.getResource('en', 'translation', entry.engine) as string).matchAll(/\{\{(\w+)\}\}/g)]
        .map((match) => match[1])
        .toSorted()
      expect(markers, entry.engine).toEqual([...('values' in entry ? entry.values : [])].toSorted())
    }
  })

  it('FL-639: every cut-out card string has engine English with the same run-time values', async () => {
    await changeAppLanguage('en')
    for (const entry of Object.values(CUTOUT_ENGINE_STRINGS)) {
      expect(i18n.t(entry.engine), entry.engine).not.toBe(entry.engine)
      const markers = [...(i18n.getResource('en', 'translation', entry.engine) as string).matchAll(/\{\{(\w+)\}\}/g)]
        .map((match) => match[1])
        .toSorted()
      expect(markers, entry.engine).toEqual([...('values' in entry ? entry.values : [])].toSorted())
    }
  })

  it('FL-562: a host translation of a transcript string keeps working with run-time values', async () => {
    await changeAppLanguage('en')
    const strings = transcriptEngineStrings((key, options) =>
      key === 'frameleaf_studio_transcript_selected'
        ? `Gewählt: ${options?.values?.count} · ${options?.values?.seconds} s`
        : key,
    )
    expect(strings.transcriptSelected).toBe('Gewählt: {{count}} · {{seconds}} s')
    applyHostEngineStrings(i18n, { transcriptSelected: strings.transcriptSelected })
    expect(i18n.t('transcript.edit.selected', { count: 3, seconds: '0.8' })).toBe('Gewählt: 3 · 0.8 s')
    i18n.addResource('en', 'translation', 'transcript.edit.selected', 'Selected: {{count}} · {{seconds}} s')
  })

  it('FL-638: every Stabilise card string has engine English with the same run-time values', async () => {
    await changeAppLanguage('en')
    for (const entry of Object.values(STABILISE_ENGINE_STRINGS)) {
      expect(i18n.t(entry.engine), entry.engine).not.toBe(entry.engine)
      const markers = [...(i18n.getResource('en', 'translation', entry.engine) as string).matchAll(/\{\{(\w+)\}\}/g)]
        .map((match) => match[1])
        .toSorted()
      expect(markers, entry.engine).toEqual([...('values' in entry ? entry.values : [])].toSorted())
    }
  })

  it('FL-640: every Caption style card string has engine English, and the host translation wins', async () => {
    await changeAppLanguage('en')
    for (const entry of Object.values(CAPTION_STYLE_ENGINE_STRINGS)) {
      expect(i18n.t(entry.engine), entry.engine).not.toBe(entry.engine)
    }
    const english = i18n.t('wordCaptions.title')
    applyHostEngineStrings(i18n, { captionTitle: 'Untertitelstil' })
    expect(i18n.t('wordCaptions.title')).toBe('Untertitelstil')
    i18n.addResource('en', 'translation', 'wordCaptions.title', english)
  })

  it('leaves the engine English when the host sends nothing', () => {
    const writes: unknown[] = []
    const engine = { language: 'en', addResource: (...args: unknown[]) => writes.push(args) }
    applyHostEngineStrings(engine, undefined)
    applyHostEngineStrings(engine, { lockedTrackRefused: '' })
    expect(writes).toEqual([])
  })

  it('FL-1562 and the controls of the same pass: every string has engine English with the same run-time values', async () => {
    await changeAppLanguage('en')
    for (const entry of Object.values(ENGINE_CONTROLS_STRINGS)) {
      expect(i18n.t(entry.engine), entry.engine).not.toBe(entry.engine)
      // A string may use one value twice ("{{size}}×{{size}}").
      const text = i18n.getResource('en', 'translation', entry.engine) as string
      const markers = [...new Set([...text.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]))].toSorted()
      expect(markers, entry.engine).toEqual([...('values' in entry ? entry.values : [])].toSorted())
    }
  })

  it('FL-1822: every shell string names an engine key that has English', async () => {
    await changeAppLanguage('en')
    for (const entry of Object.values(SHELL_STRINGS)) expect(i18n.t(entry.engine), entry.engine).not.toBe(entry.engine)
  })

  it('FL-1822: every timeline toolbar string names an engine key with English and the same run-time values', async () => {
    await changeAppLanguage('en')
    for (const entry of Object.values(TIMELINE_STRINGS)) {
      expect(i18n.t(entry.engine), entry.engine).not.toBe(entry.engine)
      const markers = [...(i18n.getResource('en', 'translation', entry.engine) as string).matchAll(/\{\{(\w+)\}\}/g)]
        .map((match) => match[1])
        .toSorted()
      expect(markers, entry.engine).toEqual([...('values' in entry ? entry.values : [])].toSorted())
    }
  })

  it('FL-1822: every bin string names an engine key that has English', async () => {
    await changeAppLanguage('en')
    for (const entry of Object.values(BIN_STRINGS)) expect(i18n.t(entry.engine), entry.engine).not.toBe(entry.engine)
  })

  it('FL-1822: every dialog string names an engine key that has English', async () => {
    await changeAppLanguage('en')
    for (const entry of Object.values(DIALOG_STRINGS)) expect(i18n.t(entry.engine), entry.engine).not.toBe(entry.engine)
  })

  it('FL-2496: 2.0 spells the editor the American way, and nothing else changes', async () => {
    await changeAppLanguage('en')
    const read = () => JSON.stringify(i18n.getResourceBundle('en', 'translation'))
    const before = read()
    expect(before).toMatch(/Match colour/)
    spellAmerican(i18n, true)
    expect(read()).not.toMatch(/(?<=": ?"[^"]*)([Cc]olour|tabilis|\b[Cc]entre)/)
    expect(Object.keys(JSON.parse(read()))).toEqual(Object.keys(JSON.parse(before)))
    // Each later message from the page spells again; the classic look has its own words back.
    spellAmerican(i18n, true)
    spellAmerican(i18n, false)
    expect(read()).toBe(before)
  })

  it('FL-2511: English comes back after a language the editor lacks', async () => {
    await changeAppLanguage('en')
    const [name, [key]] = Object.entries(ADVANCED_STRINGS)[0]!
    const was = i18n.getResource('en', 'translation', key!)
    applyHostEngineStrings(i18n, { [name]: 'Dansk' } as never)
    expect(i18n.getResource('en', 'translation', key!)).toBe('Dansk')
    applyHostEngineStrings(i18n, { [name]: 'Svenska' } as never)
    applyHostEngineStrings(i18n, {} as never)
    expect(i18n.getResource('en', 'translation', key!)).toBe(was)
  })

  it('FL-2496: a text the page changed meanwhile stays when the classic look is back', async () => {
    await changeAppLanguage('en')
    const key = 'timeline.track.lockedTrackRefused'
    const was = i18n.getResource('en', 'translation', key) as string
    i18n.addResource('en', 'translation', key, 'Match colour')
    spellAmerican(i18n, true)
    applyHostEngineStrings(i18n, { lockedTrackRefused: 'Another text' } as never)
    spellAmerican(i18n, false)
    expect(i18n.getResource('en', 'translation', key)).toBe('Another text')
    i18n.addResource('en', 'translation', key, was)
  })
})
