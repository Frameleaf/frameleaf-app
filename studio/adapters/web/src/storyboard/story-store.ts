/** What the storyboard shows (FL-2495): whether it is on, the open tool, and the host's words. */
import { create } from 'zustand'
import type { StudioHostContext } from '@frameleaf/host/host-contract'
import { fillStoryboardString, type StoryboardString } from '@frameleaf/host/storyboard-strings'

export type StoryTool =
  | 'trim'
  | 'crop'
  | 'look'
  | 'speed'
  | 'sound'
  | 'steady'
  | 'movement'
  | 'title'
  | 'cutout'
  | 'transition'
  | 'item'
  | 'add'
  | 'music'
  | 'mix'
  | 'captions'
  | 'transcript'
  | 'chapters'
  | 'shape'

interface StoryState {
  on: boolean
  /** Advanced Studio in 2.0 (FL-2496). */
  advanced: boolean
  tool: StoryTool | null
  /** The clip the open transition leads into. */
  joinId: string | null
  /** What an edit just did, for a screen reader. */
  said: string
  strings: Partial<Record<StoryboardString, string>>
  locale: string
  dir: 'ltr' | 'rtl'
}

export const useStory = create<StoryState>(() => ({ on: false, advanced: false, tool: null, joinId: null, said: '', strings: {}, locale: 'en', dir: 'ltr' }))

export const openTool = (tool: StoryTool | null, joinId: string | null = null): void =>
  useStory.setState({ tool, joinId })

export const say = (said: string): void => useStory.setState({ said })

/** Everyday in Frameleaf 2.0 is the storyboard, Advanced its own layout; the classic look keeps the editor's. */
export function applyStoryboard(context: Pick<StudioHostContext, 'mode' | 'storyboard' | 'strings' | 'auth'>): void {
  useStory.setState({
    on: context.storyboard === true && context.mode !== 'advanced',
    advanced: context.storyboard === true && context.mode === 'advanced',
    strings: context.strings ?? {},
    locale: context.auth.numberLocale ?? context.auth.locale,
    dir: /^(ar|fa|he|ur)\b/.test(context.auth.locale) ? 'rtl' : 'ltr',
  })
}

export type StoryText = (name: StoryboardString, values?: Record<string, string | number>) => string

export const storyText: StoryText = (name, values) =>
  fillStoryboardString(useStory.getState().strings[name] ?? '', values)

export function useStoryText(): StoryText {
  useStory((state) => state.strings)
  return storyText
}

/** 12.4 s, in the person's own number format. */
export const secondsText = (seconds: number): string => {
  const value = Math.round(seconds * 10) / 10
  try {
    return new Intl.NumberFormat(useStory.getState().locale, {
      style: 'unit',
      unit: 'second',
      unitDisplay: 'short',
      maximumFractionDigits: 1,
    }).format(value)
  } catch {
    return `${value} s`
  }
}

export const clockText = (seconds: number): string => {
  const whole = Math.max(0, Math.floor(seconds + 0.001))
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`
}

/** Scrolling glides, unless the person asked for less motion. */
export const scrolling = (): ScrollBehavior =>
  window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'

/** Tools that change the chosen clip, so they close when nothing is chosen. */
export const CLIP_TOOLS = new Set<StoryTool>(['trim', 'crop', 'look', 'speed', 'sound', 'steady', 'movement', 'title', 'cutout', 'item'])
