import { fireEvent, render, screen, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { get } from 'svelte/store';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { defaultTileBadges, tileBadges } from '$lib/stores/tile-badges.store';
import en from '../../../../../../i18n/en.json';
import TileBadgesSettings from './TileBadgesSettings.svelte';

describe('Look & playback: Badges on photo tiles (FL-852)', () => {
  beforeAll(() => {
    addMessages('dev', en);
  });
  afterEach(() => tileBadges.set(defaultTileBadges()));

  const preview = () => screen.getByRole('complementary', { name: 'Preview of photo tiles' });
  const sample = (id: string) => preview().querySelector<HTMLElement>(`[data-sample="${CSS.escape(id)}"]`)!;
  const shown = (id: string) =>
    [...sample(id).querySelectorAll<HTMLElement>('[data-badge]')].map((badge) => badge.dataset.badge);

  it('offers one switch per badge, with the usual ones on', () => {
    render(TileBadgesSettings);

    expect(screen.getByRole('heading', { name: 'Badges on photo tiles' })).toBeInTheDocument();
    const switches = screen.getAllByRole('switch');
    expect(
      switches.map((control) => [control.getAttribute('aria-label'), control.getAttribute('aria-checked')]),
    ).toEqual([
      ['Video length', 'true'],
      ['Live Photo', 'true'],
      ['Panorama', 'true'],
      ['Stack count', 'true'],
      ['Favorite', 'true'],
      ['Star rating', 'false'],
      ['RAW', 'false'],
      ['Offline', 'true'],
      ['Why it is in Locked', 'true'],
    ]);
    expect(screen.getByRole('button', { name: 'Use the usual badges' })).toBeDisabled();
    expect(preview()).toHaveTextContent('These are the usual badges. Only for you, on this device.');
  });

  it('shows four sample tiles carrying the usual badges', () => {
    render(TileBadgesSettings);

    expect([...preview().querySelectorAll('figcaption')].map((caption) => caption.textContent)).toEqual([
      'Video',
      'RAW panorama',
      'Live Photo',
      'In Locked',
    ]);
    expect(shown('video')).toEqual(['duration', 'favorite']);
    expect(shown('raw')).toEqual(['panorama', 'stack']);
    expect(shown('live')).toEqual(['live', 'favorite']);
    expect(shown('locked')).toEqual(['locked', 'offline']);
  });

  it('changes the sample tiles and the saved choice as a switch is used', async () => {
    render(TileBadgesSettings);

    await fireEvent.click(screen.getByRole('switch', { name: 'RAW' }));
    await fireEvent.click(screen.getByRole('switch', { name: 'Star rating' }));
    await fireEvent.click(screen.getByRole('switch', { name: 'Offline' }));

    expect(get(tileBadges)).toEqual({ ...defaultTileBadges(), raw: true, rating: true, offline: false });
    expect(shown('raw')).toEqual(['raw', 'panorama', 'stack', 'rating']);
    expect(shown('video')).toEqual(['duration', 'favorite', 'rating']);
    expect(within(sample('video')).getByLabelText('4 stars')).toBeInTheDocument();
    expect(shown('locked')).toEqual(['locked']);
    expect(preview()).toHaveTextContent('Changed from the usual badges. Only for you, on this device.');
  });

  it('puts the usual badges back', async () => {
    tileBadges.set({ ...defaultTileBadges(), favorite: false, raw: true });
    render(TileBadgesSettings);
    expect(shown('live')).toEqual(['live']);

    await fireEvent.click(screen.getByRole('button', { name: 'Use the usual badges' }));

    expect(get(tileBadges)).toEqual(defaultTileBadges());
    expect(shown('live')).toEqual(['live', 'favorite']);
    expect(screen.getByRole('button', { name: 'Use the usual badges' })).toBeDisabled();
  });
});
