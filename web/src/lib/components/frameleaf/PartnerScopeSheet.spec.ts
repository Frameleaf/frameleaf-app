import { PartnerScopeMode } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import PartnerScopeReadOnly from '$lib/components/frameleaf/PartnerScopeReadOnly.svelte';
import PartnerScopeSheet from '$lib/components/frameleaf/PartnerScopeSheet.svelte';
import { partnerScopeSummary } from '$lib/frameleaf/partner-scope';
import { railSession } from '$lib/frameleaf/rail-session.svelte';
import en from '../../../../../i18n/en.json';

const morgan = { id: 'morgan', name: 'Morgan' };

const CHOSEN = {
  mode: 'chosen',
  sinceDate: '2020-01-01',
  albums: [
    { id: 'album-rockies', name: 'Summer in the Rockies' },
    { id: 'album-family', name: 'Family' },
  ],
  people: [{ id: 'person-emma', name: 'Emma' }],
  folders: [],
  count: 3461,
  lockedCount: 9,
};

const open = (props: Partial<{ adding: boolean; onSave: (scope: unknown) => Promise<boolean> }> = {}) => {
  const onSave = props.onSave ?? vi.fn().mockResolvedValue(true);
  render(PartnerScopeSheet, { open: true, partner: morgan, adding: props.adding ?? false, onSave });
  return onSave;
};

describe('PartnerScopeSheet: what a partner receives (FL-784)', () => {
  beforeAll(() => addMessages('dev', en));

  beforeEach(() => {
    vi.clearAllMocks();
    HTMLDialogElement.prototype.showModal ??= vi.fn(function (this: HTMLDialogElement) {
      this.open = true;
    });
    HTMLDialogElement.prototype.close ??= vi.fn(function (this: HTMLDialogElement) {
      this.open = false;
    });
    sdkMock.getPartnerScope.mockResolvedValue(CHOSEN as never);
    sdkMock.estimatePartnerScope.mockResolvedValue({ count: 14_830, lockedCount: 37 });
    railSession.reset();
    sdkMock.getAlbumRail.mockResolvedValue({
      albums: [
        { id: 'album-rockies', albumName: 'Summer in the Rockies', role: 'owner', kind: 'album', assetCount: 214 },
        { id: 'album-family', albumName: 'Family', role: 'owner', kind: 'album', assetCount: 1230 },
        { id: 'album-everyday', albumName: 'Everyday', role: 'owner', kind: 'album', assetCount: 820 },
        { id: 'collection-1', albumName: 'A collection', role: 'owner', kind: 'collection', assetCount: 3 },
        { id: 'album-theirs', albumName: 'Shared with me', role: 'editor', kind: 'album', assetCount: 5 },
      ],
    } as never);
    sdkMock.getAlbumStats.mockResolvedValue({
      albums: [
        {
          id: 'album-rockies',
          assetCount: 214,
          startDate: '2026-07-02T00:00:00.000Z',
          endDate: '2026-08-20T00:00:00.000Z',
          albumThumbnailAssetId: 'cover-rockies',
        },
      ],
    });
    sdkMock.getPeoplePicker.mockResolvedValue({
      people: [
        { id: 'person-emma', name: 'Emma', assetCount: 2140, updatedAt: '' },
        { id: 'person-unnamed', name: '', assetCount: 12, updatedAt: '' },
      ],
      hasNextPage: false,
    } as never);
    sdkMock.getUniqueOriginalPaths.mockResolvedValue(['/library/me/2026/Trips', 'outside/the/library'] as never);
  });

  it('adding a partner starts on Everything, counts it and shares with that scope', async () => {
    const onSave = open({ adding: true });

    expect(screen.getByRole('heading', { name: 'What Morgan receives' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Everything' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Only what I choose' })).not.toBeChecked();
    expect(screen.getByText(/^Morgan gets your library \(except external libraries\)/)).toBeInTheDocument();
    // nothing is saved for them yet, and Everything needs none of the lists
    expect(sdkMock.getPartnerScope).not.toHaveBeenCalled();
    expect(sdkMock.getAlbumRail).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /^Albums/ })).toBeNull();

    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Counting…');
    await waitFor(() => expect(status).toHaveTextContent('14,830 photos and videos'));
    expect(sdkMock.estimatePartnerScope).toHaveBeenCalledWith({ partnerScopeUpdateDto: { mode: 'everything' } });

    // past copies are never taken back, and Locked items go only as locked copies
    expect(screen.getByText('What Morgan already has stays with Morgan.')).toBeInTheDocument();
    expect(screen.getByText(en.partner_scope_keeps_body)).toBeInTheDocument();
    expect(screen.getByText('Locked items (37) go to Morgan as locked copies.')).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: 'Share with Morgan' }));
    expect(onSave).toHaveBeenCalledWith({ mode: 'everything' });
  });

  it('keeps Save off while nothing is chosen, then counts a moment after a tick', async () => {
    const onSave = open({ adding: true });
    await fireEvent.click(screen.getByRole('radio', { name: 'Only what I choose' }));

    expect(screen.getByText(/^Morgan gets only what you choose below/)).toBeInTheDocument();
    // albums open first; only the owner's own albums and named people are offered
    const albums = await screen.findByRole('list', { name: 'Albums' });
    expect(within(albums).getAllByRole('checkbox')).toHaveLength(3);
    // dates and covers come behind the names
    expect(await within(albums).findByText('Jul – Aug 2026')).toBeInTheDocument();
    expect(albums.querySelectorAll('img')).toHaveLength(1);
    expect(screen.getByRole('status')).toHaveTextContent(en.partner_scope_nothing_chosen);
    expect(screen.getByText(en.partner_scope_need)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Share with Morgan' })).toBeDisabled();

    sdkMock.estimatePartnerScope.mockClear();
    sdkMock.estimatePartnerScope.mockResolvedValue({ count: 214 });
    await fireEvent.click(within(albums).getByRole('checkbox', { name: /Summer in the Rockies/ }));
    expect(screen.getByRole('button', { name: /^Albums/ })).toHaveTextContent('1 chosen');
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('214 photos and videos'), {
      timeout: 1000,
    });
    expect(sdkMock.estimatePartnerScope).toHaveBeenCalledTimes(1);
    expect(sdkMock.estimatePartnerScope).toHaveBeenCalledWith({
      partnerScopeUpdateDto: {
        mode: 'chosen',
        sinceDate: null,
        albumIds: ['album-rockies'],
        personIds: [],
        folders: [],
      },
    });

    const save = screen.getByRole('button', { name: 'Share with Morgan' });
    expect(save).toBeEnabled();
    await fireEvent.click(save);
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ mode: 'chosen', albumIds: ['album-rockies'] }));
  });

  it('opens a saved choice with its count, and saves a change to it', async () => {
    const onSave = open();

    await waitFor(() => expect(screen.getByRole('radio', { name: 'Only what I choose' })).toBeChecked());
    expect(sdkMock.getPartnerScope).toHaveBeenCalledWith({ id: 'morgan' });
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('3,461 photos and videos'));
    // the saved count is shown as it came; nothing is counted again until something changes
    expect(sdkMock.estimatePartnerScope).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /^Albums/ })).toHaveTextContent('2 chosen');
    expect(screen.getByRole('button', { name: /^People/ })).toHaveTextContent('1 chosen');
    expect(screen.getByRole('button', { name: /^Folders/ })).toHaveTextContent('None');
    expect(screen.getByRole('combobox', { name: 'From a date' })).toHaveValue('2020-01-01');
    expect(screen.getByText('9 Locked items go to Morgan as locked copies.')).toBeInTheDocument();

    // people: only named people, with how many photos each is in
    await fireEvent.click(screen.getByRole('button', { name: /^People/ }));
    const people = screen.getByRole('list', { name: 'People' });
    expect(within(people).getAllByRole('checkbox')).toHaveLength(1);
    expect(within(people).getByText('In 2,140 photos')).toBeInTheDocument();
    // folders: only folders of the library
    await fireEvent.click(screen.getByRole('button', { name: /^Folders/ }));
    const folders = screen.getByRole('list', { name: 'Folders' });
    expect(within(folders).getAllByRole('checkbox')).toHaveLength(1);
    await fireEvent.click(within(folders).getByRole('checkbox', { name: /Trips/ }));

    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith({
      mode: 'chosen',
      sinceDate: '2020-01-01',
      albumIds: ['album-rockies', 'album-family'],
      personIds: ['person-emma'],
      folders: ['/library/me/2026/Trips'],
    });
  });

  it('says so when the lists do not load, changes nothing, and loads them on Try again', async () => {
    sdkMock.getAlbumRail.mockRejectedValueOnce(new Error('offline'));
    open({ adding: true });
    await fireEvent.click(screen.getByRole('radio', { name: 'Only what I choose' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(en.partner_scope_load_failed_title);
    expect(alert).toHaveTextContent('Nothing has changed for Morgan. Try again in a moment.');
    expect(screen.getByRole('status')).toHaveTextContent(en.partner_scope_count_failed);
    expect(screen.getByRole('button', { name: 'Share with Morgan' })).toBeDisabled();

    await fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('list', { name: 'Albums' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says what to do when there are no albums, people or folders yet', async () => {
    sdkMock.getAlbumRail.mockResolvedValue({ albums: [] });
    sdkMock.getPeoplePicker.mockResolvedValue({ people: [], hasNextPage: false } as never);
    sdkMock.getUniqueOriginalPaths.mockResolvedValue([]);
    open({ adding: true });
    await fireEvent.click(screen.getByRole('radio', { name: 'Only what I choose' }));

    expect(await screen.findByText(en.partner_scope_albums_empty)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: /^People/ }));
    expect(screen.getByText(en.partner_scope_people_empty)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: /^Folders/ }));
    expect(screen.getByText(en.partner_scope_folders_empty)).toBeInTheDocument();

    // a date on its own is a choice: everything since that year
    const since = screen.getByRole('combobox', { name: 'From a date' });
    const year = new Date().getFullYear();
    await fireEvent.change(since, { target: { value: `${year}-01-01` } });
    expect(screen.getByRole('button', { name: 'Share with Morgan' })).toBeEnabled();
  });

  it('moves between Everything and Only what I choose with the arrow keys', async () => {
    open({ adding: true });
    const everything = screen.getByRole('radio', { name: 'Everything' });
    expect(everything).toHaveAttribute('tabindex', '0');
    await fireEvent.keyDown(everything, { key: 'ArrowRight' });

    const chosen = screen.getByRole('radio', { name: 'Only what I choose' });
    expect(chosen).toBeChecked();
    expect(chosen).toHaveAttribute('tabindex', '0');
    expect(everything).toHaveAttribute('tabindex', '-1');
    await waitFor(() => expect(chosen).toHaveFocus());
  });

  it('keeps a saved folder that is no longer listed as a ticked row, so it can be unticked', async () => {
    sdkMock.getPartnerScope.mockResolvedValue({ ...CHOSEN, folders: ['/library/me/2019/Gone'] } as never);
    open();

    await fireEvent.click(await screen.findByRole('button', { name: /^Folders/ }));
    expect(await screen.findByRole('checkbox', { name: /Trips/ })).not.toBeChecked();
    const gone = screen.getByRole('checkbox', { name: /Gone/ });
    expect(gone).toBeChecked();
    await fireEvent.click(gone);
    expect(gone).not.toBeChecked();
    // still a row after unticking: it can be put back before saving
    expect(screen.getByRole('checkbox', { name: /Gone/ })).toBeInTheDocument();
  });

  it('stays open when the save does not go through', async () => {
    const onSave = open({ adding: true, onSave: vi.fn().mockResolvedValue(false) });
    await fireEvent.click(screen.getByRole('button', { name: 'Share with Morgan' }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(screen.getByRole('heading', { name: 'What Morgan receives' })).toBeVisible();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Share with Morgan' })).toBeEnabled());
  });
});

describe('PartnerScopeReadOnly: what a partner shares with you (FL-784)', () => {
  beforeAll(() => addMessages('dev', en));

  it('says what was chosen, with nothing to change', () => {
    render(PartnerScopeReadOnly, {
      open: true,
      owner: 'Taylor',
      scope: { ...CHOSEN, folders: ['/library/taylor/2026/Trips'] } as never,
    });

    expect(screen.getByRole('heading', { name: 'What Taylor shares with you' })).toBeInTheDocument();
    expect(screen.getByText('1 folder, 2 albums, 1 person, since 2020')).toBeInTheDocument();
    expect(screen.getByText('Summer in the Rockies, Family')).toBeInTheDocument();
    expect(screen.getByText('Emma')).toBeInTheDocument();
    expect(screen.getByText('Taken since 2020')).toBeInTheDocument();
    // a folder by its name only, never where it sits on the owner's server
    expect(screen.getByText('Trips')).toBeInTheDocument();
    expect(screen.queryByText(/\/library\/taylor/)).toBeNull();
    expect(screen.getByText('Taylor chooses what you receive.')).toBeInTheDocument();
    expect(screen.getByText('Locked items from Taylor stay locked.')).toBeInTheDocument();

    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(
      screen.getAllByRole('button').map((button) => button.textContent?.trim() || button.getAttribute('aria-label')),
    ).toEqual(['Close', 'Done']);
  });

  it('says a whole library in a sentence', () => {
    render(PartnerScopeReadOnly, { open: true, owner: 'Taylor' });
    expect(screen.getByText('Everything')).toBeInTheDocument();
    expect(screen.getByText(/^Taylor shares their library with you \(except external libraries\)/)).toBeInTheDocument();
    expect(screen.queryByText('Folders')).toBeNull();
  });
});

describe('partnerScopeSummary', () => {
  const say = (key: string, options?: { values: Record<string, string | number> }) =>
    `${key}${options ? `(${Object.values(options.values).join(',')})` : ''}`;
  const scope = { mode: PartnerScopeMode.Chosen, folders: 0, albums: 0, people: 0, sinceDate: null };

  it('names each kind chosen, and a date on its own as everything since then', () => {
    expect(partnerScopeSummary({ ...scope, mode: PartnerScopeMode.Everything }, say, 'en')).toBe(
      'partner_scope_everything',
    );
    expect(partnerScopeSummary({ ...scope, albums: 3, people: 2, sinceDate: '2020-01-01' }, say, 'en')).toBe(
      'partner_scope_summary_albums(3), partner_scope_summary_people(2), partner_scope_summary_since(2020)',
    );
    expect(partnerScopeSummary({ ...scope, sinceDate: '2021-01-01' }, say, 'en')).toBe(
      'partner_scope_summary_everything_since(2021)',
    );
    expect(partnerScopeSummary(scope, say, 'en')).toBe('partner_scope_summary_nothing');
  });
});
