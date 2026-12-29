/** The looks of the storyboard's Look tool (FL-2495): the editor's own effect presets, one at a time. */
import { setItemEffects } from '@/features/timeline/stores/actions/effect-actions'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { EFFECT_PRESETS, type ItemEffect } from '@/types/effects'
import type { TimelineItem } from '@/types/timeline'
import { isLocked, refused, type StoryResult } from './story-edit'
import type { StoryboardString } from '@frameleaf/host/storyboard-strings'

// Without Cold, which shifts every hue and turns a blue sky orange.
const WORDS: Record<string, StoryboardString> = {
  warm: 'storyLookWarm',
  dramatic: 'storyLookVivid',
  faded: 'storyLookFade',
  vintage: 'storyLookVintage',
  noir: 'storyLookNoir',
}
export const LOOKS = Object.entries(WORDS).flatMap(([id, label]) => {
  const preset = EFFECT_PRESETS.find((entry) => entry.id === id)
  return preset ? [{ id, label, effects: preset.effects }] : []
})

/** The server may have put the settings in another order. */
const same = (one: ItemEffect['effect'], two: ItemEffect['effect']) =>
  one.type === two.type &&
  one.gpuEffectType === two.gpuEffectType &&
  Object.keys(one.params).length === Object.keys(two.params).length &&
  Object.entries(two.params).every(([key, value]) => one.params[key] === value)

/** The look a clip has, as long as nobody changed its effects, and the effects that make it. */
export const lookOf = (item: TimelineItem | undefined): { id: string; effects: ItemEffect[] } | null => {
  for (const { id, effects } of LOOKS) {
    const found = effects.map((effect) => item?.effects?.find((entry) => entry.enabled && same(entry.effect, effect)))
    if (found.every((entry) => entry !== undefined)) return { id, effects: found }
  }
  return null
}

/** Give a clip a look instead of the one it has, or none. Every other effect stays. One undo step. */
export const setLook = (itemId: string, lookId: string | null): StoryResult => {
  const item = useItemsStore.getState().itemById[itemId]
  const now = lookOf(item)
  if (!item) return refused('missing')
  // Chosen again after its effects were put in another order, it gets its own order back.
  const places = (now?.effects ?? []).map((entry) => item.effects!.indexOf(entry))
  const inOrder = places.every((place, index) => index === 0 || place > places[index - 1]!)
  if ((now?.id ?? null) === lookId && inOrder) return { status: 'unchanged' }
  if (isLocked([item])) return refused('locked')
  const added = LOOKS.find((look) => look.id === lookId)?.effects ?? []
  setItemEffects([
    {
      itemId,
      effects: [
        ...(item.effects ?? []).filter((entry) => !now?.effects.includes(entry)),
        ...added.map((effect) => ({ id: crypto.randomUUID(), effect, enabled: true })),
      ],
    },
  ])
  return { status: 'done' }
}
