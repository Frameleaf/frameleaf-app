import type { AlbumFoldersResponseDto, AlbumFoldersUndoDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import en from '$i18n/en.json';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { look } from '$lib/frameleaf/look.svelte';
import AlbumFoldersDialog from './AlbumFoldersDialog.svelte';

const toast = vi.hoisted(() => ({ undo: undefined as undefined | (() => Promise<void>) }));
vi.mock('$lib/frameleaf/toast', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/toast')>()),
  toastUndo: (_: string, undo: () => Promise<void>) => (toast.undo = undo),
}));

describe('Undo for Folders in This Album (FL-2485)', () => {
  const folders = { folders: [], prefer: [], versions: 'one', matchedByName: 0, matchedByTime: 0 };
  const before = folders as unknown as AlbumFoldersResponseDto;
  const undo: AlbumFoldersUndoDto = { choices: null };

  const save = async () => {
    vi.spyOn(look, 'isV2', 'get').mockReturnValue(true);
    sdkMock.updateAlbumFolders.mockResolvedValue({ ...before, undo });
    sdkMock.undoAlbumFolders.mockResolvedValue(before);
    const onSaved = vi.fn();
    const view = render(AlbumFoldersDialog, { albumId: 'one', folders: before, open: true, onSaved });
    await fireEvent.click(screen.getByRole('button', { name: en.save }));
    await waitFor(() => expect(toast.undo).toBeDefined());
    return { ...view, onSaved };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    toast.undo = undefined;
    addMessages('dev', en);
  });
  afterEach(() => vi.restoreAllMocks());

  it('puts back what the save replaced', async () => {
    const { onSaved } = await save();
    await toast.undo?.();
    expect(sdkMock.undoAlbumFolders).toHaveBeenCalledWith({ id: 'one', albumFoldersUndoDto: undo });
    expect(onSaved).toHaveBeenCalledTimes(2);
  });

  it('puts back the album it was saved for, also from the page of another one', async () => {
    const { rerender, onSaved } = await save();
    await rerender({ albumId: 'two' });
    await toast.undo?.();
    expect(sdkMock.undoAlbumFolders).toHaveBeenCalledWith({ id: 'one', albumFoldersUndoDto: undo });
    expect(onSaved).toHaveBeenCalledTimes(1);
  });
});
