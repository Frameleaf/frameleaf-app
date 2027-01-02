import { AssetVisibility, LibraryCover as CoverSize } from '@frameleaf/sdk';
import { render } from '@testing-library/svelte';
import LibraryCover from '$lib/components/frameleaf/look2/LibraryCover.svelte';
import type { TimelineManager } from '$lib/managers/timeline-manager/timeline-manager.svelte';
import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
import { timelineAssetFactory } from '@test-data/factories/asset-factory';

type Month = { viewId: string; isLoaded: boolean; photos: TimelineAsset[] };

const managerWith = (...months: Month[]) =>
  ({
    scrollTop: 0,
    months: months.map(({ photos, ...month }) => ({
      ...month,
      timelineDays: photos.length > 0 ? [{ viewerAssets: photos.map((asset) => ({ asset })) }] : [],
    })),
  }) as unknown as TimelineManager;

const picture = () => document.querySelector('.fl2-cover img');

describe('LibraryCover', () => {
  const photo = timelineAssetFactory.build({ city: 'Bowness', people: ['Maya'] });
  const older: Month = { viewId: '2024-2', isLoaded: false, photos: [] };
  const show = async (...after: Month[]) => {
    const props = { title: 'Library', count: 9, named: true, picture: true };
    const { rerender, container } = render(LibraryCover, {
      ...props,
      manager: managerWith({ viewId: '2024-3', isLoaded: true, photos: [photo] }, older),
    });
    expect(picture()).toHaveAttribute('src', expect.stringContaining(photo.id));
    await rerender({ ...props, manager: managerWith(...after) });
    return container;
  };

  const loaded = () => managerWith({ viewId: '2024-3', isLoaded: true, photos: [photo] });

  it('says that the day is the latest one, only when the newest photos come first', async () => {
    const props = { title: 'Library', count: 9, named: true, picture: true, manager: loaded() };
    const { rerender, container } = render(LibraryCover, props);
    expect(container).toHaveTextContent('frameleaf_library_cover_latest');
    await rerender({ ...props, newestFirst: false });
    expect(container).not.toHaveTextContent('frameleaf_library_cover_latest');
  });

  it('is shorter in Compact, and only the name of the page when it is off (FL-2558)', async () => {
    const props = { title: 'Library', count: 9, named: true, picture: true, manager: loaded() };
    const { rerender, container } = render(LibraryCover, { ...props, size: CoverSize.Compact });
    expect(document.querySelector('.fl2-cover')).toHaveAttribute('data-size', 'compact');
    await rerender({ ...props, size: CoverSize.Off });
    expect(picture()).toBeNull();
    expect(container.querySelector('h1')).toHaveTextContent('Library');
    expect(container).not.toHaveTextContent('frameleaf_library_cover_latest');
  });

  it('ends where the photos begin', () => {
    const manager = { ...managerWith({ viewId: '2024-3', isLoaded: true, photos: [photo] }), topSectionHeight: 376 };
    render(LibraryCover, {
      title: 'Favorites',
      count: 9,
      named: false,
      picture: true,
      manager: manager as TimelineManager,
    });
    expect(document.querySelector<HTMLElement>('.fl2-cover')?.style.maxHeight).toContain('376px');
  });

  it('stays while its month is scrolled away and let go of', async () => {
    await show({ viewId: '2024-3', isLoaded: false, photos: [] }, older);
    expect(picture()).not.toBeNull();
  });

  it.each<[string, Month[]]>([
    ['its month has no photo left', [{ viewId: '2024-3', isLoaded: true, photos: [] }, older]],
    ['its month is gone and the next is not there yet', [older]],
    [
      'the day has only Locked photos left',
      [{ viewId: '2024-3', isLoaded: true, photos: [{ ...photo, visibility: AssetVisibility.Locked }] }, older],
    ],
  ])('goes, with its words, when %s', async (_, after) => {
    const container = await show(...after);
    expect(picture()).toBeNull();
    expect(container.querySelector('.fl2-cover-title')).not.toHaveClass('has-picture');
    expect(container.querySelector('h1')).toHaveTextContent('Library');
  });
});
