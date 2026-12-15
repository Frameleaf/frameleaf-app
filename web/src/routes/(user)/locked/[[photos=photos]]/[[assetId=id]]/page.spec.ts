import { AssetLockReason } from '@frameleaf/sdk';
import { fireEvent, render, screen } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { goto } from '$app/navigation';
import en from '$i18n/en.json';
import type { PageData } from './$types';
import LockedPage from './+page.svelte';

const app = vi.hoisted(() => ({ page: { url: new URL('http://localhost/locked'), params: {}, data: {}, state: {} } }));
vi.mock('$app/state', () => ({ page: app.page }));
vi.mock('$app/navigation', async (original) => ({
  ...(await original<typeof import('$app/navigation')>()),
  goto: vi.fn(),
}));
vi.mock('$lib/components/layouts/UserPageLayout.svelte', () => import('@test-data/mocks/UserPageLayout.mock.svelte'));
vi.mock('$lib/components/frameleaf/LibraryView.svelte', () => import('@test-data/frameleaf/LibraryViewStub.svelte'));
vi.mock('$lib/components/timeline/TimelineAssetViewer.svelte', () => ({ default: () => {} }));
vi.mock('$lib/components/frameleaf/LibraryLockedGate.svelte', () => ({ default: () => {} }));
vi.mock('$lib/components/frameleaf/settings/security/locked-encryption/LockedKeyCheck.svelte', () => ({
  default: () => {},
}));

beforeAll(() => addMessages('dev', en));

const show = (search = '') => {
  app.page.url = new URL(`http://localhost/locked${search}`);
  render(LockedPage, { data: { unlocked: true, meta: { title: 'Locked' } } as unknown as PageData });
};

// FL-2107: choosing a reason that matches nothing took the reasons away, with no way back
it('names the empty filter, keeps the others in reach and leads back to everything locked', async () => {
  show(`?reason=${AssetLockReason.FrameleafLockedFolder}`);

  expect(screen.getByText(`Nothing under “${en.frameleaf_lock_filter_folder}”`)).toBeInTheDocument();
  expect(screen.queryByText(en.frameleaf_locked_empty_title)).not.toBeInTheDocument();
  // once as a reason to choose, once as the way back
  const back = screen.getAllByRole('button', { name: en.frameleaf_lock_filter_all });
  expect(back).toHaveLength(2);
  await fireEvent.click(back.at(-1)!);
  expect(goto).toHaveBeenCalledWith('/locked', expect.anything());
});

it('offers no reasons when nothing is locked at all', () => {
  show();

  expect(screen.getByText(en.frameleaf_locked_empty_title)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: en.frameleaf_lock_filter_all })).not.toBeInTheDocument();
});
