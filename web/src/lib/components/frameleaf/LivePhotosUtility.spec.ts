import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'svelte';
import { addMessages } from 'svelte-i18n';
import { SvelteMap } from 'svelte/reactivity';
import en from '../../../../../i18n/en.json';
import LivePhotosUtility from './LivePhotosUtility.svelte';

const state = vi.hoisted(() => ({
  run: vi.fn(),
  info: vi.fn(),
  update: vi.fn(),
  tiles: new Map<string, { state: 'pending' }>(),
}));
vi.mock('@frameleaf/sdk', async (original) => ({
  ...(await original<typeof import('@frameleaf/sdk')>()),
  getAssetInfo: state.info,
  updateAsset: state.update,
}));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: { user: { id: 'owner', name: 'Alex' }, params: {} },
}));
vi.mock('$lib/frameleaf/bulk-controller.svelte', () => ({
  BulkController: class {
    busy = false;
    run = state.run;
  },
}));
vi.mock('$lib/frameleaf/durable-bulk-tracker.svelte', () => ({
  durableBulkTracker: { stateOf: (id: string) => state.tiles.get(id) },
}));

describe('Live Photo utility filters', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    state.tiles = new SvelteMap();
    state.run.mockReset().mockResolvedValue({ succeeded: ['one'], failed: [] });
    state.info.mockReset();
    state.update.mockReset().mockResolvedValue({});
  });
  const confirmHighConfidence = async () => {
    await userEvent.click(screen.getByRole('button', { name: 'Link high-confidence pairs' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Confirm 1 pair' }));
  };
  it('keeps successful links in All results and prevents linking them again', async () => {
    render(LivePhotosUtility, { data: fixture() });
    await confirmHighConfidence();
    await waitFor(() => expect(screen.queryByRole('img', { name: 'Lake.heic' })).not.toBeInTheDocument());
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Show' }), 'all');
    const photo = await screen.findByRole('img', { name: 'Lake.heic' });
    const linkedRow = within(photo.closest('article')!);
    expect(linkedRow.getByText('Linked')).toBeInTheDocument();
    expect(linkedRow.getByRole('button', { name: 'Review pair' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Link high-confidence pairs' })).toBeDisabled();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Show' }), 'open');
    expect(screen.queryByRole('img', { name: 'Lake.heic' })).not.toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Cabin.heic' })).toBeInTheDocument();
  });
  it.each([true, false])('reads the saved link after a durable marker clears (linked=%s)', async (linked) => {
    state.run.mockImplementation(async () => {
      state.tiles.set('one', { state: 'pending' });
      return null;
    });
    state.info.mockResolvedValue({ id: 'one', livePhotoVideoId: linked ? 'v1' : null });
    render(LivePhotosUtility, { data: fixture() });
    await confirmHighConfidence();
    await waitFor(() => expect(state.run).toHaveBeenCalledOnce());
    state.tiles.delete('one');
    await waitFor(() => expect(state.info).toHaveBeenCalledExactlyOnceWith({ id: 'one' }));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Show' }), 'all');
    const row = within(screen.getByRole('img', { name: 'Lake.heic' }).closest('article')!);
    expect(Boolean(row.queryByText('Linked'))).toBe(linked);
    expect(row.getByRole('button', { name: 'Review pair' }).hasAttribute('disabled')).toBe(linked);
  });
  it('never offers a foreign owner pair for mutation', async () => {
    const data = fixture();
    data.candidates.candidates[0].photo.ownerId = 'other';
    render(LivePhotosUtility, { data });
    expect(screen.getByRole('button', { name: 'Link high-confidence pairs' })).toBeDisabled();
    const row = within(screen.getByRole('img', { name: 'Lake.heic' }).closest('article')!);
    expect(row.getByRole('button', { name: 'Review pair' })).toBeDisabled();
  });
  it('shows the candidate count and prototype confidence badges beside the evidence (UT-4, UT-6)', () => {
    render(LivePhotosUtility, { data: fixture() });
    expect(screen.getByText('2 candidate pairs')).toBeInTheDocument();
    const lake = within(screen.getByRole('img', { name: 'Lake.heic' }).closest('article')!);
    expect(lake.getByText('High confidence')).toBeInTheDocument();
    expect(lake.getByText('Same identifier')).toBeInTheDocument();
    const cabin = within(screen.getByRole('img', { name: 'Cabin.heic' }).closest('article')!);
    expect(cabin.getByText('Low confidence')).toBeInTheDocument();
    expect(cabin.getByText('Similar capture time')).toBeInTheDocument();
  });
  it('says no candidate pairs need review when the list is empty (UT-7)', () => {
    const data = fixture();
    data.candidates.candidates = [];
    data.candidates.suggestionsEnabled = true;
    render(LivePhotosUtility, { data });
    expect(screen.getByText('No candidate pairs need review.')).toBeInTheDocument();
  });
  // FL-1906: pairs a filter hides are not "no pairs"; the row says so and clears the filter.
  it('says nothing matches and clears the filters when a filter hides every pair', async () => {
    const data = fixture();
    data.candidates.suggestionsEnabled = true;
    render(LivePhotosUtility, { data });
    const find = screen.getByRole('searchbox', { name: 'Find items' });
    await userEvent.type(find, 'nothing-like-this');
    expect(screen.getByText('No pairs match these filters.')).toBeInTheDocument();
    expect(screen.queryByText('No candidate pairs need review.')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(find).toHaveValue('');
    expect(screen.getByRole('img', { name: 'Lake.heic' })).toBeInTheDocument();
    expect(screen.queryByText('No pairs match these filters.')).not.toBeInTheDocument();
  });
  it('announces a link with Undo that unlinks the motion video (UT-8)', async () => {
    render(LivePhotosUtility, { data: fixture() });
    await confirmHighConfidence();
    const notice = (await screen.findByText('1 item updated.')).closest<HTMLElement>('[role="status"]')!;
    await userEvent.click(within(notice).getByRole('button', { name: 'Undo' }));
    await waitFor(() =>
      expect(state.update).toHaveBeenCalledExactlyOnceWith({ id: 'one', updateAssetDto: { livePhotoVideoId: null } }),
    );
    expect(await screen.findByText('Last change undone.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Lake.heic' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Link high-confidence pairs' })).toBeEnabled();
  });
  it('dismisses the link notice (UT-8)', async () => {
    render(LivePhotosUtility, { data: fixture() });
    await confirmHighConfidence();
    const notice = (await screen.findByText('1 item updated.')).closest<HTMLElement>('[role="status"]')!;
    await userEvent.click(within(notice).getByRole('button', { name: 'Dismiss utility message' }));
    expect(screen.queryByText('1 item updated.')).not.toBeInTheDocument();
    expect(state.update).not.toHaveBeenCalled();
  });
  it('limits the high-confidence batch to the visible candidate set', async () => {
    const data = fixture();
    render(LivePhotosUtility, { data });
    const link = screen.getByRole('button', { name: 'Link high-confidence pairs' });
    expect(link).toBeEnabled();
    await userEvent.type(screen.getByRole('searchbox', { name: 'Find items' }), 'Cabin');
    await waitFor(() => expect(link).toBeDisabled());
    expect(screen.queryByText('Lake.heic')).not.toBeInTheDocument();
    expect(screen.getByText('Cabin.heic')).toBeInTheDocument();
  });
});

const fixture = () =>
  ({
    tool: 'live-photos',
    candidates: {
      candidates: [
        {
          photo: { id: 'one', ownerId: 'owner', originalFileName: 'Lake.heic' },
          video: { id: 'v1', ownerId: 'owner', originalFileName: 'Lake.mov' },
          confidence: 'high',
          matchReason: 'Same identifier',
        },
        {
          photo: { id: 'two', ownerId: 'owner', originalFileName: 'Cabin.heic' },
          video: { id: 'v2', ownerId: 'owner', originalFileName: 'Cabin.mov' },
          confidence: 'low',
          matchReason: 'Similar capture time',
        },
      ],
    },
  }) as ComponentProps<typeof LivePhotosUtility>['data'];
