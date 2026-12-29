import { fireEvent, render, screen } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import type { WorkFeatureRow } from '$lib/frameleaf/background-work';
import { workFeature, type WorkFeatureId } from '$lib/frameleaf/work-features';
import ActivityWorkFeatures from './ActivityWorkFeatures.svelte';

// Set before each render, so the flags need not be reactive here.
const flags = vi.hoisted(() => ({ smartSearch: false, facialRecognition: false, duplicateDetection: false }));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: {
    get value() {
      return flags;
    },
  },
}));

/**
 * FL-1870 (EXP-11, EXP-12): Activity's "By feature" rows never call a feature that is turned off
 * "Up to date" or "Tonight", and never show the "Where it runs" column heading as if it were a place.
 */
describe('ActivityWorkFeatures', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
  });

  beforeEach(() => {
    flags.smartSearch = false;
    flags.facialRecognition = false;
    flags.duplicateDetection = false;
  });

  const row = (id: WorkFeatureId, overrides: Partial<WorkFeatureRow> = {}): WorkFeatureRow => ({
    feature: workFeature(id)!,
    state: 'idle',
    statusKey: null,
    done: null,
    total: null,
    left: 0,
    pausedLeft: 0,
    ...overrides,
  });
  const tagOf = (name: string) => screen.getByText(name).closest('li')!.querySelector('.fw3-tag')!;

  it('says Turned off for a feature the server has off, and keeps what still waits', () => {
    render(ActivityWorkFeatures, {
      rows: [row('search'), row('faces', { state: 'tonight', left: 1, tonight: { startsAt: null } })],
    });

    expect(tagOf('Visual search')).toHaveTextContent('Turned off');
    expect(tagOf('Faces & identity')).toHaveTextContent('Turned off · 1 left');
    expect(screen.getByText('Faces & identity').closest('li')).not.toHaveClass('is-tonight');
  });

  it('says what a pause holds beside what still moves (FL-2108)', () => {
    render(ActivityWorkFeatures, { rows: [row('upkeep', { state: 'waiting', left: 4, pausedLeft: 126 })] });

    expect(tagOf('Upkeep')).toHaveTextContent('Up next · 4 left · Paused · 126 left');
  });

  it('offers Resume for a feature that is partly paused (FL-2108)', async () => {
    const onPause = vi.fn();
    render(ActivityWorkFeatures, {
      rows: [row('upkeep', { state: 'waiting', left: 4, pausedLeft: 126 })],
      canPause: true,
      onPause,
    });

    await fireEvent.click(screen.getByRole('button', { name: /Resume/ }));
    expect(onPause).toHaveBeenCalledWith(expect.objectContaining({ id: 'upkeep' }), false);
  });

  it('says why work that cannot be paused has no pause', async () => {
    const rows = (cannotPause?: true) => [row('upkeep', { state: 'waiting', left: 1, cannotPause })];
    const { rerender } = render(ActivityWorkFeatures, { rows: rows(), canPause: true, onPause: vi.fn() });
    expect(screen.getByRole('button', { name: /Pause/ })).toBeEnabled();
    await rerender({ rows: rows(true) });
    expect(screen.getByRole('button', { name: /Pause/ })).toBeDisabled();
    expect(screen.getByTitle('Essential background work must stay available')).toBeInTheDocument();
  });

  it('says Up to date for a feature that is on', () => {
    flags.smartSearch = true;
    render(ActivityWorkFeatures, { rows: [row('search')] });

    expect(tagOf('Visual search')).toHaveTextContent('Up to date');
  });

  it('never calls Upkeep off because one of its many tasks is', () => {
    render(ActivityWorkFeatures, { rows: [row('upkeep')] });

    expect(tagOf('Upkeep')).toHaveTextContent('Up to date');
  });

  it('links to where a feature runs when the place is not known, instead of a column heading', () => {
    render(ActivityWorkFeatures, { rows: [row('transcripts')] });

    expect(screen.getByRole('link', { name: 'See where it runs' })).toBeInTheDocument();
    expect(screen.queryByText('Where it runs')).toBeNull();
  });
});
