import { useTimelineCommandStore } from '@/features/timeline/stores/timeline-command-store'
import { useTimelineSettingsStore } from '@/features/timeline/stores/timeline-settings-store'

/**
 * Undo and Redo change the timeline without marking it unsaved, so a step taken back after the last
 * save was never sent, and closing Studio brought it back (FL-2495). A step moves between the stacks.
 */
export const saveHistorySteps = (): (() => void) =>
  useTimelineCommandStore.subscribe((now, was) => {
    const undone = now.redoStack.length > was.redoStack.length
    const redone = now.undoStack.length > was.undoStack.length && now.redoStack.length === was.redoStack.length - 1
    if (undone || redone) {
      useTimelineSettingsStore.getState().markDirty()
    }
  })
