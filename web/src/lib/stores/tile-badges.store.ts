import { persisted } from 'svelte-persisted-store';

/**
 * FL-852 "Badges on photo tiles" (Look & playback): which of the small labels a library tile draws.
 *
 * Kept in this browser only; nothing here reaches the server. A badge that is off is only not drawn:
 * the photo is the same photo, an offline original is still offline and a Locked item still locked.
 *
 * Its own module, as system-font.store is: specs that mock preferences.store need not know about it.
 */
export const TILE_BADGE_IDS = [
  'duration',
  'live',
  'panorama',
  'stack',
  'favorite',
  'rating',
  'raw',
  'offline',
  'locked',
] as const;

export type TileBadgeId = (typeof TILE_BADGE_IDS)[number];
export type TileBadges = Record<TileBadgeId, boolean>;

/**
 * The usual badges are the ones tiles drew before the choice existed, so nothing changes until someone
 * changes it. The heart was already drawn; always-on stars and the RAW label are new, and start off.
 */
export const defaultTileBadges = (): TileBadges => ({
  duration: true,
  live: true,
  panorama: true,
  stack: true,
  favorite: true,
  rating: false,
  raw: false,
  offline: true,
  locked: true,
});

/** What was stored, made whole: a missing or broken entry takes its usual value. Never throws. */
export const readTileBadges = (stored: unknown): TileBadges => {
  const badges = defaultTileBadges();
  if (stored && typeof stored === 'object') {
    for (const id of TILE_BADGE_IDS) {
      const value: unknown = Reflect.get(stored, id);
      if (typeof value === 'boolean') {
        badges[id] = value;
      }
    }
  }
  return badges;
};

export const isUsualTileBadges = (badges: TileBadges) => {
  const usual = defaultTileBadges();
  return TILE_BADGE_IDS.every((id) => badges[id] === usual[id]);
};

export const tileBadges = persisted<TileBadges>('frameleaf-tile-badges', defaultTileBadges(), {});
