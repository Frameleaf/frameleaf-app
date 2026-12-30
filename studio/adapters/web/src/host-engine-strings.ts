/**
 * Engine messages the host translates (FL-450).
 *
 * The engine's own locale files carry only its English for strings Frameleaf adds by patch, and
 * the engine speaks fewer languages than the host. For the few such messages a person must
 * understand, the host sends its translation in `context.strings`, and this writes it over the
 * engine's key in the engine's current language, after each language change.
 */
import { ADVANCED_STRINGS, type AdvancedString } from '@frameleaf/host/advanced-strings'
import { american } from '@frameleaf/host/american-words'
import type { StudioHostContext } from '@frameleaf/host/host-contract'
import {
  TRANSCRIPT_ENGINE_STRINGS,
  type TranscriptEngineString,
} from '@frameleaf/host/transcript-strings'
import { CUTOUT_ENGINE_STRINGS, type CutoutEngineString } from '@frameleaf/host/cutout-strings'
import {
  VOICE_CLEANUP_ENGINE_STRINGS,
  type VoiceCleanupEngineString,
} from '@frameleaf/host/voice-cleanup-strings'
import {
  STABILISE_ENGINE_STRINGS,
  type StabiliseEngineString,
} from '@frameleaf/host/stabilise-strings'
import {
  CAPTION_STYLE_ENGINE_STRINGS,
  type CaptionStyleEngineString,
} from '@frameleaf/host/caption-style-strings'
import {
  CAPTION_LANGUAGE_ENGINE_STRINGS,
  type CaptionLanguageEngineString,
} from '@frameleaf/host/caption-language-strings'
import {
  ENGINE_CONTROLS_STRINGS,
  type EngineControlsString,
} from '@frameleaf/host/engine-controls-strings'
import { SHELL_STRINGS, type ShellString } from '@frameleaf/host/shell-strings'
import { TIMELINE_STRINGS, type TimelineString } from '@frameleaf/host/timeline-strings'
import { BIN_STRINGS, type BinString } from '@frameleaf/host/bin-strings'
import { DIALOG_STRINGS, type DialogString } from '@frameleaf/host/dialog-strings'
import {
  CLOUD_CAPTION_ENGINE_STRINGS,
  type CloudCaptionEngineString,
} from '@frameleaf/host/cloud-captions'

type EngineI18n = {
  readonly language?: string
  readonly resolvedLanguage?: string
  getResource: (language: string, namespace: string, key: string) => unknown
  addResource: (language: string, namespace: string, key: string, value: string) => unknown
  getResourceBundle: (language: string, namespace: string) => unknown
}

/** Host string → engine translation key. */
export const HOST_ENGINE_STRINGS = {
  lockedTrackRefused: 'timeline.track.lockedTrackRefused',
  // The transcript panel (FL-562).
  ...(Object.fromEntries(
    Object.entries(TRANSCRIPT_ENGINE_STRINGS).map(([name, entry]) => [name, entry.engine]),
  ) as Record<TranscriptEngineString, string>),
  // The cut-out card (FL-639).
  ...(Object.fromEntries(
    Object.entries(CUTOUT_ENGINE_STRINGS).map(([name, entry]) => [name, entry.engine]),
  ) as Record<CutoutEngineString, string>),
  // The Stabilise card (FL-638).
  ...(Object.fromEntries(
    Object.entries(STABILISE_ENGINE_STRINGS).map(([name, entry]) => [name, entry.engine]),
  ) as Record<StabiliseEngineString, string>),
  // The Caption style card (FL-640).
  ...(Object.fromEntries(
    Object.entries(CAPTION_STYLE_ENGINE_STRINGS).map(([name, entry]) => [name, entry.engine]),
  ) as Record<CaptionStyleEngineString, string>),
  // The "Clean up voice" card (FL-637).
  ...(Object.fromEntries(
    Object.entries(VOICE_CLEANUP_ENGINE_STRINGS).map(([name, entry]) => [name, entry.engine]),
  ) as Record<VoiceCleanupEngineString, string>),
  // The captions Languages card (FL-641).
  ...(Object.fromEntries(
    Object.entries(CAPTION_LANGUAGE_ENGINE_STRINGS).map(([name, entry]) => [name, entry.engine]),
  ) as Record<CaptionLanguageEngineString, string>),
  // Captions on Frameleaf Cloud (FL-1304).
  ...(Object.fromEntries(
    Object.entries(CLOUD_CAPTION_ENGINE_STRINGS).map(([name, entry]) => [name, entry.engine]),
  ) as Record<CloudCaptionEngineString, string>),
  // The editor controls of one engine pass (FL-1562, FL-1555, FL-1561, FL-1563, FL-1559).
  ...(Object.fromEntries(
    Object.entries(ENGINE_CONTROLS_STRINGS).map(([name, entry]) => [name, entry.engine]),
  ) as Record<EngineControlsString, string>),
  // The editor's tab bar, More menu and error screen (FL-1822).
  ...(Object.fromEntries(
    Object.entries(SHELL_STRINGS).map(([name, entry]) => [name, entry.engine]),
  ) as Record<ShellString, string>),
  // The editor's timeline toolbar (FL-1822).
  ...(Object.fromEntries(
    Object.entries(TIMELINE_STRINGS).map(([name, entry]) => [name, entry.engine]),
  ) as Record<TimelineString, string>),
  // The editor's media bin (FL-1822).
  ...(Object.fromEntries(
    Object.entries(BIN_STRINGS).map(([name, entry]) => [name, entry.engine]),
  ) as Record<BinString, string>),
  // The editor's Keyboard shortcuts and Editor settings dialogs (FL-1822).
  ...(Object.fromEntries(
    Object.entries(DIALOG_STRINGS).map(([name, entry]) => [name, entry.engine]),
  ) as Record<DialogString, string>),
} as const

/** What the editor said before the page's words took its place, to say it again in the next language. */
const before = new Map<string, unknown>()

export function applyHostEngineStrings(i18n: EngineI18n, strings: StudioHostContext['strings']): void {
  const language = i18n.resolvedLanguage ?? i18n.language
  if (!language || !strings) return
  for (const [name, key] of Object.entries(HOST_ENGINE_STRINGS) as Array<
    [keyof typeof HOST_ENGINE_STRINGS, string]
  >) {
    const value = strings[name]
    if (value) i18n.addResource(language, 'translation', key, value)
  }
  for (const [name, keys] of Object.entries(ADVANCED_STRINGS) as Array<[AdvancedString, readonly string[]]>) {
    const value = strings[name]
    for (const key of keys) {
      const place = `${language}:${key}`
      if (!value) {
        // A language the editor lacks is written over its English, which must come back (FL-2511).
        const text = before.get(place)
        if (typeof text === 'string') i18n.addResource(language, 'translation', key, text)
        before.delete(place)
        continue
      }
      // The editor's own word in the person's language stays (FL-2511).
      if (language !== 'en' && i18n.getResource(language, 'translation', key) !== undefined) continue
      if (!before.has(place)) before.set(place, i18n.getResource(language, 'translation', key))
      i18n.addResource(language, 'translation', key, value)
    }
  }
}

/** Everyday has no timeline, so 2.0 says these without one (FL-2511). */
const PLAIN: Record<string, string> = {
  'Stop and add the take to the timeline': 'Stop and keep the recording',
  'Mute timeline while recording': 'Mute the film while recording',
  'Use headphones so timeline audio is not captured by the mic.':
    'Use headphones so the microphone does not pick up the film.',
  'Click to apply to the selected cut, or drag a transition onto any valid cut in the timeline.':
    'Click a transition to use it on the chosen cut. In Advanced you can also drag it onto any cut.',
  'Drag a transition onto a valid cut. Click-to-apply is unavailable here: {{reason}}.':
    'This cut has no room for a transition. Trim the clips on both sides a little, then try again.',
}
const inTwo = (text: string) => PLAIN[text] ?? american(text)

const british = new Map<string, string>()

/** 2.0 spells the editor's own English the American way (FL-2496); the classic look has it as it was. */
export function spellAmerican(i18n: EngineI18n, on: boolean): void {
  const put = (path: string, text: string) => i18n.addResource('en', 'translation', path, text)
  const walk = (texts: object, path: string) => {
    for (const [key, text] of Object.entries(texts)) {
      if (text && typeof text === 'object') walk(text, `${path}${key}.`)
      else if (typeof text === 'string' && inTwo(text) !== text) {
        british.set(path + key, text)
        put(path + key, inTwo(text))
      }
    }
  }
  if (on) return walk((i18n.getResourceBundle('en', 'translation') as object | undefined) ?? {}, '')
  for (const [path, text] of british) {
    // The page may have sent another text since.
    if (i18n.getResource('en', 'translation', path) === inTwo(text)) put(path, text)
  }
  british.clear()
}
