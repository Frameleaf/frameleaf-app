import { toastManager } from '@frameleaf/ui';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { deferredPromise } from '@test-data/deferred';
import WorkNote from './WorkNote.svelte';

let assetId: string;
let stored: string;
let count = 0;
const field = () => screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'frameleaf_boards_note' });
const type = async (value: string) => fireEvent.input(await field(), { target: { value } });
const sent = () => sdkMock.updateAssetNote.mock.calls.map(([{ id, assetNoteDto }]) => [id, assetNoteDto.note]);

beforeEach(() => {
  vi.resetAllMocks();
  assetId = `asset-${++count}`;
  stored = 'Stored';
  sdkMock.getAssetNote.mockImplementation(() => Promise.resolve({ note: stored }));
  sdkMock.updateAssetNote.mockImplementation(({ assetNoteDto }) => {
    stored = assetNoteDto.note;
    return Promise.resolve(undefined as never);
  });
});

it('saves as it is typed, and on leaving the field', async () => {
  render(WorkNote, { assetId });
  expect(await field()).toHaveValue('Stored');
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
  first.resolve(undefined as never);
  await waitFor(() => expect(sent().at(-1)).toEqual([assetId, 'Two']));
});

it('keeps text that could not be saved, says so, and tries again', async () => {
  const warned = vi.spyOn(toastManager, 'danger');
  sdkMock.updateAssetNote.mockRejectedValue(new Error('offline'));
  const view = render(WorkNote, { assetId });
  await type('Not lost');
  await fireEvent.blur(await field());
  expect(await screen.findByText('frameleaf_boards_note_failed')).toBeInTheDocument();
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
