/**
 * The choices made on Where work runs and not saved yet (FL-1252). The Computers page keeps one for each
 * of its views, so a pick survives switching Everyday and Advanced or opening a computer's details, which
 * draw the table afresh.
 */
import type {
  DesktopAffinityMode as SdkDesktopAffinityMode,
  MlProcessingSource,
  MlUnavailableMode,
  StartWith,
} from '@frameleaf/sdk';
import type { WorkKind } from '$lib/frameleaf/work-places';
import type { Follower, RouteChoice } from '$lib/frameleaf/work-routes';

export type { DesktopAffinityMode } from '@frameleaf/sdk';

export type DesktopAffinityEntry = {
  mode: SdkDesktopAffinityMode;
  desktopAsleepCaptions?: 'wait' | 'upgrade';
};

export class WorkRunsDraft {
  picked = $state<Partial<Record<Exclude<WorkKind, 'render'>, RouteChoice>>>({});
  followers = $state<Partial<Record<Follower, RouteChoice>>>({});
  suggest = $state<StartWith>();
  order = $state<MlProcessingSource[]>();
  when = $state<MlUnavailableMode>();
  lockedAffinity = $state<SdkDesktopAffinityMode>();
  /** Whether a choice here differs from what is saved, as the table last drawn over it found. */
  dirty = $state(false);

  /** Moves another draft's choices into this one, for the look that shows both parts together. */
  take(other: WorkRunsDraft) {
    this.picked = { ...this.picked, ...other.picked };
    this.followers = { ...this.followers, ...other.followers };
    this.order = other.order ?? this.order;
    this.when = other.when ?? this.when;
    this.suggest = other.suggest ?? this.suggest;
    this.lockedAffinity = other.lockedAffinity ?? this.lockedAffinity;
    this.dirty ||= other.dirty;
    other.clear();
  }

  clear() {
    this.picked = {};
    this.followers = {};
    this.order = undefined;
    this.when = undefined;
    this.suggest = undefined;
    this.lockedAffinity = undefined;
    this.dirty = false;
  }
}
