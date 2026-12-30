import { render, screen } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { SpacePhotoSet } from '$lib/frameleaf/space-photos.svelte';
import { albumFactory } from '@test-data/factories/album-factory';
import SharedSpaceTimeline from './SharedSpaceTimeline.svelte';

describe('SharedSpaceTimeline', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
  });

  it.each([
    { props: { place: 'Banff' }, text: 'No items from Banff are in this shared space any more.' },
    { props: { filter: new Set(['a']) }, text: 'The new items are not in this shared space any more.' },
  ])('says what is missing: $text', async ({ props, text }) => {
    sdkMock.getAllTags.mockResolvedValue([]);
    const photos = new SpacePhotoSet({
      spaceId: 'space-1',
      fetch: () => Promise.resolve({ items: [], nextPage: null }),
    });
    render(SharedSpaceTimeline, {
      props: { space: albumFactory.build({ id: 'space-1' }), photos, onOpen: vi.fn(), ...props },
    });
    expect(await screen.findByText(text)).toBeInTheDocument();
  });
});
