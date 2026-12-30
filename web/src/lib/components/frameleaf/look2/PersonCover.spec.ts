import { AssetVisibility } from '@frameleaf/sdk';
import { render, screen, waitFor } from '@testing-library/svelte';
import { createRawSnippet, type ComponentProps } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { sessionAccess } from '$lib/frameleaf/session-access.svelte';
import { timelineAssetFactory } from '@test-data/factories/asset-factory';
import PersonCover from './PersonCover.svelte';

const photo = (id: string, values: object = {}) =>
  timelineAssetFactory.build({
    id,
    visibility: AssetVisibility.Timeline,
    isTrashed: false,
    isVideo: false,
    ratio: 1.5,
    ...values,
  });
const rules = (personIds: string[] = [], petIds: string[] = []) =>
  ({ privacy: { suppression: { tagIds: [], personIds, petIds, scope: 'owned' } } }) as never;
const props = (assets: ReturnType<typeof photo>[], over: object = {}) =>
  ({
    id: 'ada',
    rule: 'personIds',
    name: 'Ada',
    manager: {
      isInitialized: true,
      months: [
        { viewId: 'july', isLoaded: true, timelineDays: [{ viewerAssets: assets.map((asset) => ({ asset })) }] },
      ],
    },
    featuredAssetId: null,
    cover: null,
    children: createRawSnippet(() => ({ render: () => '<h1>Ada</h1>' })),
    ...over,
  }) as unknown as ComponentProps<typeof PersonCover>;
const art = () => [...document.querySelectorAll<HTMLImageElement>('.fl2-cover img')].map(({ src }) => src).join(' ');
/** Every answer is in, and what it draws is drawn. */
const settled = async () => {
  await waitFor(() => expect(sdkMock.getMyPreferences).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 20));
};

vi.mock('$lib/utils', async (original) => ({
  ...(await original<object>()),
  getAssetMediaUrl: ({ id }: { id: string }) => `/asset/${id}/preview`,
}));

describe('PersonCover (FL-2499)', () => {
  beforeEach(() => {
    sdkMock.getMyPreferences.mockReset().mockResolvedValue(rules());
    sessionAccess.isElevated = true;
  });
  afterEach(() => {
    sessionAccess.isElevated = false;
  });

  it('shows a photo of the person, and with the PIN open never one that a Locked rule hides', async () => {
    render(PersonCover, props([photo('ruled', { rating: 5, hiddenByRules: true }), photo('open')]));
    await waitFor(() => expect(art()).toContain('/open/'));
    expect(art()).not.toContain('ruled');
  });

  it('shows no photo at all of a Locked person or pet, only the name', async () => {
    // somebody else's photo of them, which my own rules do not mark
    sdkMock.getMyPreferences.mockResolvedValue(rules(['ada']));
    const person = render(PersonCover, props([photo('theirs')]));
    await settled();
    expect(art()).toBe('');
    expect(screen.getByRole('heading', { name: 'Ada' })).toBeInTheDocument();
    person.unmount();

    sdkMock.getMyPreferences.mockClear().mockResolvedValue(rules([], ['rex']));
    render(PersonCover, props([photo('theirs')], { id: 'rex', rule: 'petIds' }));
    await settled();
    expect(art()).toBe('');
  });

  it('shows none when the rules cannot be read', async () => {
    sdkMock.getMyPreferences.mockRejectedValue(new Error('offline'));
    render(PersonCover, props([photo('open')]));
    await settled();
    expect(art()).toBe('');
  });
});
