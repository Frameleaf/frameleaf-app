import { toastManager } from '@frameleaf/ui';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { deferredPromise } from '@test-data/deferred';
import WorkNote from './WorkNote.svelte';

let assetId: string;
let stored: string;
let count = 0;
const field = () => screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'frameleaf_boards_note' });
const type = async (value: string) => fireEvent.input(await field(), { target: { value } });
const sent = () =>
  sdkMock.updateAssetNote.mock.calls.map(([{ id, assetNoteUpdateDto }]) => [id, assetNoteUpdateDto.note]);

beforeEach(() => {
  vi.resetAllMocks();
  assetId = `asset-${++count}`;
  stored = 'Stored';
  sdkMock.getAssetNote.mockImplementation(() => Promise.resolve({ note: stored }));
  sdkMock.isHttpError.mockImplementation((error) => typeof (error as { status?: number }).status === 'number');
  // as the server does it: a note that is another text by now is not overwritten
  sdkMock.updateAssetNote.mockImplementation(({ assetNoteUpdateDto: { note, from } }) => {
    if (from !== undefined && from !== stored) {
      return Promise.reject(Object.assign(new Error('Conflict'), { status: 409 }));
    }
    stored = note;
    return Promise.resolve(undefined as never);
  });
});

it('saves as it is typed, and on leaving the field', async () => {
  render(WorkNote, { assetId });
  expect(await field()).toHaveValue('Stored');
  expect(await field()).toHaveAccessibleDescription('frameleaf_work_note_private');
  await type('Stored, and more');
  expect(sent()).toEqual([]);
  await waitFor(() => expect(sent()).toEqual([[assetId, 'Stored, and more']]), { timeout: 2000 });
  await type('');
  await fireEvent.blur(await field());
  expect(sent().at(-1)).toEqual([assetId, '']);
});

it('puts back the note as it was with Escape', async () => {
  render(WorkNote, { assetId });
  const note = await field();
  note.focus();
  await type('Oops');
  await waitFor(() => expect(stored).toBe('Oops'), { timeout: 2000 });
  await fireEvent.keyDown(note, { key: 'Escape' });
  expect(note).toHaveValue('Stored');
  await waitFor(() => expect(stored).toBe('Stored'));
});

it('saves to the item it was typed on when the panel goes on to another', async () => {
  const view = render(WorkNote, { assetId });
  await type('For the first');
  view.unmount();
  render(WorkNote, { assetId: 'another' });
  await waitFor(() => expect(sent()).toEqual([[assetId, 'For the first']]));
});

it('sends what was typed during a save afterwards, never at the same time', async () => {
  const first = deferredPromise<never>();
  sdkMock.updateAssetNote.mockReturnValueOnce(first.promise);
  render(WorkNote, { assetId });
  const note = await field();
  await type('One');
  await fireEvent.blur(note);
  await type('Two');
  await fireEvent.blur(note);
  expect(sent()).toEqual([[assetId, 'One']]);
  stored = 'One';
  first.resolve(undefined as never);
  await waitFor(() => expect(sent().at(-1)).toEqual([assetId, 'Two']));
});

it('keeps text that could not be saved, says so, and tries again', async () => {
  const warned = vi.spyOn(toastManager, 'danger');
  sdkMock.updateAssetNote.mockRejectedValue(new Error('offline'));
  const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView').mockReturnValue(undefined);
  const view = render(WorkNote, { assetId });
  await type('Not lost');
  await fireEvent.blur(await field());
  expect(await screen.findByText('frameleaf_boards_note_failed')).toBeInTheDocument();
  expect(scrolled.mock.contexts[0]).toHaveTextContent('frameleaf_boards_note_failed');
  view.unmount();
  await waitFor(() => expect(warned).toHaveBeenCalled());

  sdkMock.updateAssetNote.mockResolvedValue(undefined as never);
  render(WorkNote, { assetId });
  expect(await field()).toHaveValue('Not lost');
  await fireEvent.click(await screen.findByRole('button', { name: 'frameleaf_error_retry' }));
  await waitFor(() => expect(screen.queryByTestId('frameleaf-inline-error')).toBeNull());
  expect(sent().at(-1)).toEqual([assetId, 'Not lost']);
});

it('waits for a save that is under way before it reads the note again', async () => {
  const save = deferredPromise<never>();
  sdkMock.updateAssetNote.mockReturnValueOnce(save.promise);
  const view = render(WorkNote, { assetId });
  await type('Newer');
  view.unmount();
  render(WorkNote, { assetId });
  expect(sdkMock.getAssetNote).toHaveBeenCalledTimes(1);
  stored = 'Newer';
  save.resolve(undefined as never);
  expect(await field()).toHaveValue('Newer');
});

it('shows nothing, typed or stored, once the note may not be read, and forgets it on sign-out', async () => {
  sdkMock.updateAssetNote.mockRejectedValue(new Error('Locked is closed'));
  const view = render(WorkNote, { assetId });
  await type('Secret');
  view.unmount();
  sdkMock.getAssetNote.mockRejectedValueOnce(new Error('Locked is closed'));
  const closed = render(WorkNote, { assetId });
  expect(await screen.findByText('frameleaf_item_details_unavailable')).toBeInTheDocument();
  expect(screen.queryByRole('textbox')).toBeNull();
  closed.unmount();

  eventManager.emit('AuthLogout');
  render(WorkNote, { assetId });
  expect(await field()).toHaveValue('Stored');
});

it('reads the note again on coming back to the field or the window, unless something is unsaved', async () => {
  render(WorkNote, { assetId });
  const note = await field();
  stored = 'Stored\n\nFrom a merge';
  note.focus();
  await waitFor(() => expect(note).toHaveValue(stored));
  stored = 'Changed in another window';
  await fireEvent(document, new Event('visibilitychange'));
  await waitFor(() => expect(note).toHaveValue(stored));
  await fireEvent.keyDown(note, { key: 'Escape' });
  expect(note).toHaveValue('Changed in another window');

  await type('Mine');
  await fireEvent(document, new Event('visibilitychange'));
  expect(note).toHaveValue('Mine');
});

it('ignores a read that began before the latest typing or saving', async () => {
  render(WorkNote, { assetId });
  const note = await field();
  const slow = deferredPromise<{ note: string }>();
  sdkMock.getAssetNote.mockReturnValueOnce(slow.promise);
  note.focus();
  await waitFor(() => expect(sdkMock.getAssetNote).toHaveBeenCalledTimes(2));
  await type('Newer');
  await waitFor(() => expect(stored).toBe('Newer'), { timeout: 2000 });
  slow.resolve({ note: 'Stored' });
  await slow.promise;
  await tick();
  expect(note).toHaveValue('Newer');
  await type('Newer still');
  await fireEvent.blur(note);
  await waitFor(() => expect(stored).toBe('Newer still'));
  // Escape still goes back to where the typing began
  await fireEvent.keyDown(note, { key: 'Escape' });
  expect(note).toHaveValue('Stored');
});

it.each([
  { theirs: 'Stored\n\nFrom a merge', kept: 'Stored, and mine\n\nFrom a merge' },
  { theirs: 'All new', kept: 'Stored, and mine\n\nAll new' },
  { theirs: '', kept: 'Stored, and mine' },
])('keeps both texts when another window made it "$theirs"', async ({ theirs, kept }) => {
  render(WorkNote, { assetId });
  const note = await field();
  await type('Stored, and mine');
  stored = theirs;
  await fireEvent.blur(note);
  await waitFor(() => expect(stored).toBe(kept));
  expect(note).toHaveValue(kept);
  expect(screen.queryByTestId('frameleaf-inline-error')).toBeNull();
});

it('warns before the page closes while text is unsaved, and sends it so that it outlives the page', async () => {
  const closing = () => !dispatchEvent(new Event('beforeunload', { cancelable: true }));
  render(WorkNote, { assetId });
  await field();
  expect(closing()).toBe(false);
  await type('Last words');
  expect(closing()).toBe(true);
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  await fireEvent(document, new Event('visibilitychange'));
  hidden.mockRestore();
  expect(sdkMock.updateAssetNote).toHaveBeenLastCalledWith(expect.anything(), { keepalive: true });
  await waitFor(() => expect(closing()).toBe(false));
  // browsers refuse a long one that way
  await type('n'.repeat(70_000));
  await fireEvent.blur(await field());
  expect(sdkMock.updateAssetNote).toHaveBeenLastCalledWith(expect.anything(), { keepalive: false });
});

it('says when the note is full, and saves a longer merged one as it is shortened', async () => {
  stored = 'n'.repeat(25_000);
  render(WorkNote, { assetId });
  const note = await field();
  expect(note).toHaveAttribute('maxlength', '20000');
  expect(await screen.findByText('frameleaf_work_note_full')).toBeInTheDocument();
  await type('n'.repeat(24_000));
  await fireEvent.blur(note);
  await waitFor(() => expect(stored).toHaveLength(24_000));
  await type('Short');
  expect(screen.queryByText('frameleaf_work_note_full')).toBeNull();
});
