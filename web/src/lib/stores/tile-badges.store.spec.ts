import { get } from 'svelte/store';
import { afterEach, describe, expect, it } from 'vitest';
import {
  defaultTileBadges,
  isUsualTileBadges,
  readTileBadges,
  TILE_BADGE_IDS,
  tileBadges,
} from '$lib/stores/tile-badges.store';

describe('Badges on photo tiles (FL-852)', () => {
  afterEach(() => tileBadges.set(defaultTileBadges()));

  it('starts on the badges tiles drew before: everything but always-on stars and the RAW label', () => {
    expect(get(tileBadges)).toEqual({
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
    expect(Object.keys(defaultTileBadges())).toEqual([...TILE_BADGE_IDS]);
    expect(isUsualTileBadges(get(tileBadges))).toBe(true);
  });

  it('keeps a choice in this browser under its own key', () => {
    tileBadges.set({ ...defaultTileBadges(), raw: true, offline: false });

    const stored = JSON.parse(localStorage.getItem('frameleaf-tile-badges') ?? '{}');
    expect(stored.raw).toBe(true);
    expect(stored.offline).toBe(false);
    expect(isUsualTileBadges(get(tileBadges))).toBe(false);
  });

  it('makes whole what was stored: a missing or broken entry takes its usual value', () => {
    expect(readTileBadges(null)).toEqual(defaultTileBadges());
    expect(readTileBadges('on')).toEqual(defaultTileBadges());
    expect(readTileBadges({ favorite: false, rating: 'yes', extra: true })).toEqual({
      ...defaultTileBadges(),
      favorite: false,
    });
  });
});
