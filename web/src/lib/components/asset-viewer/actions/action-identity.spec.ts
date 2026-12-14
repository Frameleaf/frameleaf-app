import { AssetVisibility, updateAsset, lockAssets, unlockAssets, type AssetResponseDto } from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { AssetAction } from '$lib/constants';
import { ensureLockedPin } from '$lib/frameleaf/locked-access';
import { toastUndo } from '$lib/frameleaf/toast';
import { handleError } from '$lib/utils/handle-error';
import { toTimelineAsset } from '$lib/utils/timeline-util';
import { assetFactory } from '@test-data/factories/asset-factory';
import ArchiveAction from './ArchiveAction.svelte';
import SetVisibilityAction from './SetVisibilityAction.svelte';

const lockRequest = vi.hoisted(() => vi.fn());

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
};

vi.mock('@frameleaf/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@frameleaf/sdk')>()),
  updateAsset: vi.fn(),
  lockAssets: lockRequest,
  unlockAssets: vi.fn(),
}));
vi.mock('$lib/frameleaf/locked-access', () => ({ ensureLockedPin: vi.fn(), undoLock: vi.fn() }));
vi.mock('$lib/frameleaf/toast', () => ({ toastUndo: vi.fn() }));
vi.mock('$lib/utils/handle-error', () => ({ handleError: vi.fn() }));

beforeEach(() => {
  vi.restoreAllMocks();
  vi.mocked(updateAsset).mockReset();
  lockRequest.mockReset();
  vi.mocked(unlockAssets).mockReset();
  vi.mocked(handleError).mockClear();
  vi.mocked(ensureLockedPin).mockReset().mockResolvedValue(true);
  vi.mocked(toastUndo).mockReset();
  vi.spyOn(toastManager, 'primary').mockImplementation(() => {});
});

it.each([false, true])('archive completion retains the invoked asset (archived=%s)', async (isArchived) => {
  const first = assetFactory.build({ isArchived });
  const next = assetFactory.build({ isArchived: !isArchived });
  const request = deferred<AssetResponseDto>();
  vi.mocked(updateAsset).mockReturnValueOnce(request.promise);
  const onAction = vi.fn();
  const preAction = vi.fn();
  const { rerender } = render(ArchiveAction, { asset: first, onAction, preAction });
  await fireEvent.click(screen.getByRole('menuitem'));
  await rerender({ asset: next, onAction, preAction });
  request.resolve({
    ...first,
    isArchived: !isArchived,
    visibility: isArchived ? AssetVisibility.Timeline : AssetVisibility.Archive,
  });
  await waitFor(() =>
    expect(onAction).toHaveBeenCalledWith(
      expect.objectContaining({
        type: isArchived ? AssetAction.UNARCHIVE : AssetAction.ARCHIVE,
        asset: expect.objectContaining({ id: first.id }),
      }),
    ),
  );
  expect(updateAsset).toHaveBeenLastCalledWith(expect.objectContaining({ id: first.id }));
  expect(next.isArchived).toBe(!isArchived);
});

it('does not publish an archive completion when the request fails', async () => {
  vi.mocked(updateAsset).mockRejectedValueOnce(new Error('denied'));
  const onAction = vi.fn();
  render(ArchiveAction, { asset: assetFactory.build({ isArchived: false }), onAction, preAction: vi.fn() });
  await fireEvent.click(screen.getByRole('menuitem'));
  await waitFor(() => expect(handleError).toHaveBeenCalled());
  expect(onAction).not.toHaveBeenCalled();
});

it.each([false, true])('lock completion retains its target and direction (locked=%s)', async (locked) => {
  const first = toTimelineAsset(
    assetFactory.build({ visibility: locked ? AssetVisibility.Locked : AssetVisibility.Timeline }),
  );
  const next = toTimelineAsset(
    assetFactory.build({ visibility: locked ? AssetVisibility.Timeline : AssetVisibility.Locked }),
  );
  const request = deferred<void>();
  const mutation = locked ? vi.mocked(unlockAssets) : lockRequest;
  mutation.mockReturnValueOnce(request.promise);
  const onAction = vi.fn();
  const preAction = vi.fn();
  const { rerender } = render(SetVisibilityAction, { asset: first, onAction, preAction });
  await fireEvent.click(screen.getByRole('menuitem'));
  await waitFor(() => expect(mutation).toHaveBeenCalled());
  await rerender({ asset: next, onAction, preAction });
  request.resolve();
  await waitFor(() =>
    expect(onAction).toHaveBeenCalledWith({
      type: locked ? AssetAction.SET_VISIBILITY_TIMELINE : AssetAction.SET_VISIBILITY_LOCKED,
      asset: first,
    }),
  );
  expect(mutation).toHaveBeenCalledWith({ bulkIdsDto: { ids: [first.id] } });
});

it('locks nothing, and leaves the photo open, when the person will not set a PIN (FL-2107)', async () => {
  vi.mocked(ensureLockedPin).mockResolvedValue(false);
  const props = { onAction: vi.fn(), preAction: vi.fn() };
  render(SetVisibilityAction, {
    ...props,
    asset: toTimelineAsset(assetFactory.build({ visibility: AssetVisibility.Timeline })),
  });
  await fireEvent.click(screen.getByRole('menuitem'));
  await waitFor(() => expect(ensureLockedPin).toHaveBeenCalled());
  expect(props.preAction).not.toHaveBeenCalled();
  expect(lockAssets).not.toHaveBeenCalled();
  expect(props.onAction).not.toHaveBeenCalled();
});

it('says the photo moved to Locked, with Undo (FL-2107)', async () => {
  lockRequest.mockResolvedValueOnce(undefined);
  render(SetVisibilityAction, {
    onAction: vi.fn(),
    preAction: vi.fn(),
    asset: toTimelineAsset(assetFactory.build({ visibility: AssetVisibility.Timeline })),
  });
  await fireEvent.click(screen.getByRole('menuitem'));
  await waitFor(() => expect(toastUndo).toHaveBeenCalledWith('frameleaf_lock_done', expect.any(Function)));
});

it('visibility direction follows a replacement asset before invocation', async () => {
  const props = { onAction: vi.fn(), preAction: vi.fn() };
  const { rerender } = render(SetVisibilityAction, {
    ...props,
    asset: toTimelineAsset(assetFactory.build({ visibility: AssetVisibility.Timeline })),
  });
  await rerender({ ...props, asset: toTimelineAsset(assetFactory.build({ visibility: AssetVisibility.Locked })) });
  expect(screen.getByRole('menuitem').textContent).toContain('frameleaf_bulk_unmark_sensitive');
});

it('awaits archive navigation before starting a mutation that removes the current asset', async () => {
  const first = assetFactory.build({ isArchived: false });
  const navigation = deferred<void>();
  const preAction = vi.fn(() => navigation.promise);
  vi.mocked(updateAsset).mockResolvedValueOnce({ ...first, isArchived: true, visibility: AssetVisibility.Archive });
  const onAction = vi.fn();
  render(ArchiveAction, { asset: first, preAction, onAction });
  await fireEvent.click(screen.getByRole('menuitem'));
  await waitFor(() => expect(preAction).toHaveBeenCalled());
  expect(updateAsset).not.toHaveBeenCalled();
  navigation.resolve();
  await waitFor(() => expect(onAction).toHaveBeenCalled());
  expect(updateAsset).toHaveBeenCalledWith(expect.objectContaining({ id: first.id }));
});

it('awaits visibility navigation before starting its confirmed mutation', async () => {
  const first = toTimelineAsset(assetFactory.build({ visibility: AssetVisibility.Timeline }));
  const navigation = deferred<void>();
  const preAction = vi.fn(() => navigation.promise);
  lockRequest.mockResolvedValueOnce(undefined);
  const onAction = vi.fn();
  render(SetVisibilityAction, { asset: first, preAction, onAction });
  await fireEvent.click(screen.getByRole('menuitem'));
  await waitFor(() => expect(preAction).toHaveBeenCalled());
  expect(lockAssets).not.toHaveBeenCalled();
  navigation.resolve();
  await waitFor(() => expect(onAction).toHaveBeenCalledWith({ type: AssetAction.SET_VISIBILITY_LOCKED, asset: first }));
});

it('reports rejected archive navigation without mutating or publishing completion', async () => {
  const error = new Error('navigation rejected');
  const onAction = vi.fn();
  render(ArchiveAction, {
    asset: assetFactory.build({ isArchived: false }),
    preAction: vi.fn().mockRejectedValueOnce(error),
    onAction,
  });
  await fireEvent.click(screen.getByRole('menuitem'));
  await waitFor(() => expect(handleError).toHaveBeenCalledWith(error, expect.any(String)));
  expect(updateAsset).not.toHaveBeenCalled();
  expect(onAction).not.toHaveBeenCalled();
});
