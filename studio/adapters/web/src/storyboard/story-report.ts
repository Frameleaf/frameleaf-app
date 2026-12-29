import { toast } from 'sonner'
import type { StoryResult } from './story-edit'
import { storyText } from './story-store'

/** Say why an edit was refused. True when the film changed. */
export function reportStory(result: StoryResult): boolean {
  if (result.status === 'refused' && result.reason !== 'missing') {
    toast.warning(storyText(result.reason === 'locked' ? 'storyLocked' : 'storyBeforeStart'))
  }
  return result.status === 'done'
}
