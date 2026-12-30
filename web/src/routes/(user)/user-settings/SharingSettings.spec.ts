import { PartnerDirection } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { addMessages } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { confirmFrameleaf } from '$lib/frameleaf/confirm';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { handleError } from '$lib/utils/handle-error';
import { deferredPromise } from '@test-data/deferred';
import en from '../../../../../i18n/en.json';
import SharingSettings from './SharingSettings.svelte';

vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf: vi.fn() }));
vi.mock('$lib/utils/handle-error', async (original) => ({ ...(await original<object>()), handleError: vi.fn() }));

const pin = vi.hoisted(() => ({ entered: true }));
vi.mock('$lib/frameleaf/locked-access', async (original) => ({
  ...(await original<object>()),
  withPinIfAsked: async (work: () => Promise<unknown>) => pin.entered && (await work(), true),
}));
const server = vi.hoisted(() => ({
  visibility: 'sharedWith',
  isAdmin: false,
  session: 0,
  userId: 'me',
  guardianIds: undefined as string[] | undefined,
}));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: {
    authenticated: true,
    captureSession: () => {
      const session = server.session;
      return () => session === server.session;
    },
    user: {
      get id() {
        return server.userId;
      },
      get isAdmin() {
        return server.isAdmin;
      },
      get accountKind() {
        return server.guardianIds ? 'child' : 'adult';
      },
      get guardianIds() {
        return server.guardianIds;
      },
    },
  },
}));
vi.mock('$lib/managers/server-config-manager.svelte', () => ({
  serverConfigManager: {
    get value() {
      return { publicUsers: server.visibility === 'everyone', userVisibility: server.visibility };
    },
  },
}));

// ACCOUNT-P2: the page's two account switches go through the account's own preferences draft.
const sharingPrefs = vi.hoisted(() => ({
  draft: { 'people.suggestInSpaces': false, 'albums.showPartnerAlbums': true },
  baseline: { 'people.suggestInSpaces': false, 'albums.showPartnerAlbums': true },
  dirty: false,
  stale: false,
  loading: false,
  saving: false,
  error: null,
  notice: null,
  set: vi.fn(),
  follow: vi.fn(),
  cancel: vi.fn(),
  save: vi.fn(),
  loadLatest: vi.fn(),
}));
vi.mock('$app/navigation', () => ({ invalidateAll: vi.fn(), beforeNavigate: vi.fn(), goto: vi.fn() }));
vi.mock('$lib/frameleaf/own-preferences-draft', () => ({ createOwnPreferencesDraft: () => sharingPrefs }));

const user = (id: string, name: string) =>
  ({
    id,
    name,
    email: `${id}@example.test`,
    avatarColor: 'primary',
    profileImagePath: '',
    profileChangedAt: '',
  }) as never;

/** FL-784: the add dialog's Next, then the scope sheet's main button with Everything left chosen. */
const shareEverything = async (name: string) => {
  // nobody is picked when the chooser opens; someone found by their exact email already is
  const person = screen.getByRole('radio', { name: new RegExp(name) });
  if (!(person as HTMLInputElement).checked) {
    await fireEvent.click(person);
  }
  await fireEvent.click(screen.getByRole('button', { name: en.partner_scope_next }));
  await fireEvent.click(await screen.findByRole('button', { name: `Share with ${name}` }));
};

describe('SharingSettings: People & sharing in plain words (FL-368)', () => {
  beforeAll(() => {
    addMessages('dev', en);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    server.session++;
    server.userId = 'me';
    server.guardianIds = undefined;
    sdkMock.getSharedLinkPage.mockResolvedValue({ links: [] } as never);
    pin.entered = true;
    vi.mocked(confirmFrameleaf).mockReset().mockResolvedValue(true);
    server.visibility = 'sharedWith';
    server.isAdmin = false;
    HTMLDialogElement.prototype.showModal ??= vi.fn(function (this: HTMLDialogElement) {
      this.open = true;
    });
    HTMLDialogElement.prototype.close ??= vi.fn(function (this: HTMLDialogElement) {
      this.open = false;
    });
    sdkMock.getMyUser.mockResolvedValue({ clusterGroupId: 'group-1' } as never);
    sdkMock.getClusterGroupUsers.mockResolvedValue([user('me', 'Taylor')]);
    sdkMock.getClusterGroupRequestsForGroup.mockResolvedValue([]);
    sdkMock.getClusterGroupRequests.mockResolvedValue([]);
    sdkMock.searchUsers.mockResolvedValue([user('me', 'Taylor'), user('sam', 'Sam')]);
    sdkMock.getPartners.mockResolvedValue([]);
    sdkMock.getFormerPartnersWithCopies.mockResolvedValue([]);
    sdkMock.getRecipientGroups.mockResolvedValue([]);
    sdkMock.getMyUserGroups.mockResolvedValue([]);
    sdkMock.createPartner.mockResolvedValue({} as never);
    sdkMock.clusterGroupRegeneratePeople.mockResolvedValue(undefined as never);
  });

  it('opens on who you share with, and says so when it is nobody', async () => {
    render(SharingSettings);

    const status = await screen.findByRole('region', { name: 'Who you share with' });
    expect(within(status).getByRole('heading')).toHaveTextContent('You are not sharing your library with anyone');
    expect(screen.getByRole('heading', { name: 'Partner libraries' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Share face recognition with family' })).toBeInTheDocument();
    expect(await screen.findByText(/^Nobody yet\./)).toBeInTheDocument();
    expect(await screen.findByText(/^No groups yet\./, { selector: '.hint' })).toBeInTheDocument();
    // Alone in the group there is nothing to leave, and only an administrator sees the server block.
    // The account switches: partner albums in the album list, and the Spaces suggestion.
    expect(screen.queryByRole('button', { name: 'Leave' })).toBeNull();
    expect(screen.getAllByRole('switch').map((item) => item.getAttribute('aria-label'))).toEqual([
      'Show partner albums',
      'Suggest matching people in shared Spaces',
    ]);
    expect(screen.queryByText(/arrives in your library as your own copies/)).toBeNull();
  });

  it('FL-2246: names the All shared page and says only what it lists, not the albums you share', async () => {
    render(SharingSettings);

    const row = (await screen.findByText(en.frameleaf_sharing_also_all_shared_body)).closest('a');
    expect(row).toHaveAttribute('href', '/sharing');
    expect(row).toHaveTextContent(en.frameleaf_rail_all_shared);
    expect(screen.queryByText(/What you share one album at a time/)).toBeNull();
  });

  it('ACCOUNT-P2: says where a partner’s photos go once one shares, and saves the Spaces suggestion', async () => {
    sdkMock.getPartners.mockImplementation(({ direction }) =>
      Promise.resolve(direction === 'shared-with' ? [user('sam', 'Sam')] : []),
    );
    render(SharingSettings);

    expect(await screen.findByText(/arrives in your library as your own copies, places included/)).toBeVisible();
    expect(screen.queryByRole('switch', { name: /timeline/ })).toBeNull();

    const suggest = screen.getByRole('switch', { name: 'Suggest matching people in shared Spaces' });
    expect(suggest).not.toBeChecked();
    await fireEvent.click(suggest);
    expect(sharingPrefs.set).toHaveBeenCalledWith('people.suggestInSpaces', true);
  });

  it('says each way of a partner library in a sentence, with how far the first copy has come (FL-326)', async () => {
    sdkMock.getPartners.mockImplementation(({ direction }) =>
      Promise.resolve(
        direction === 'shared-by'
          ? [{ ...(user('sam', 'Sam') as object), backfill: { state: 'running', total: 3200, done: 1240 } } as never]
          : [],
      ),
    );
    render(SharingSettings);

    expect(await screen.findByText('You share your library with Sam', { selector: 'h2' })).toBeInTheDocument();
    expect(screen.getByText('Sam does not share theirs with you')).toBeInTheDocument();
    const progress = screen.getByRole('progressbar', { name: 'Copying to their library' });
    expect(progress).toHaveAttribute('aria-valuenow', '38');
    expect(screen.getByText('Copying 1,240 of 3,200 items')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stop sharing your library with Sam' })).toBeInTheDocument();
  });

  it('keeps what was chosen, and says nothing was shared, when the PIN it needs is not given (FL-2512)', async () => {
    pin.entered = false;
    render(SharingSettings);
    const add = await screen.findByRole('button', { name: en.frameleaf_sharing_partner_add });
    await waitFor(() => expect(add).toBeEnabled());
    await fireEvent.click(add);
    await shareEverything('Sam');
    await tick();
    expect(sdkMock.createPartner).not.toHaveBeenCalled();
    expect(handleError).not.toHaveBeenCalled();
    const share = screen.getByRole('button', { name: 'Share with Sam' });
    expect(share).toBeInTheDocument();

    pin.entered = true;
    await waitFor(() => expect(share).toBeEnabled());
    await fireEvent.click(share);
    await waitFor(() => expect(sdkMock.createPartner).toHaveBeenCalledOnce());
  });

  it('offers a child nothing the server refuses: no new partner, no stop for a guardian, no links (FL-814)', async () => {
    server.guardianIds = ['sam'];
    sdkMock.getPartners.mockImplementation(({ direction }) =>
      Promise.resolve(direction === 'shared-by' ? [user('sam', 'Sam'), user('kim', 'Kim')] : []),
    );
    render(SharingSettings);
    expect(await screen.findByRole('button', { name: 'Stop sharing your library with Kim' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop sharing your library with Sam' })).toBeNull();
    expect(screen.queryByRole('button', { name: en.frameleaf_sharing_partner_add })).toBeNull();
    expect(screen.queryByText(en.frameleaf_sharing_also_links_body)).toBeNull();
    expect(screen.getByText(en.frameleaf_sharing_also_all_shared_body)).toBeInTheDocument();
  });

  it('still leads a child to the links it made earlier, to find and stop them (FL-2512)', async () => {
    server.guardianIds = ['sam'];
    server.userId = 'child-with-links';
    sdkMock.getSharedLinkPage.mockResolvedValue({ links: [{ id: 'old' }] } as never);
    render(SharingSettings);
    expect(await screen.findByText(en.frameleaf_sharing_also_links_body)).toBeInTheDocument();
  });

  it('adds a partner after saying what they will get', async () => {
    render(SharingSettings);

    const add = await screen.findByRole('button', { name: 'Add a partner' });
    await waitFor(() => expect(add).toBeEnabled());
    await fireEvent.click(add);

    expect(screen.getByRole('heading', { name: 'Share your library with a partner' })).toBeInTheDocument();
    // FL-784: the approved chooser: a search field with the cursor in it, nobody picked, names only
    const dialog = screen.getByRole('dialog');
    const find = within(dialog).getByRole('searchbox', { name: 'Find someone' });
    expect(find).toHaveAttribute('placeholder', 'Name or email');
    expect(find).toHaveFocus();
    expect(within(dialog).getByText(en.partner_scope_pick_hint_shared)).toBeInTheDocument();
    expect(within(dialog).queryByRole('combobox')).toBeNull();
    expect(within(dialog).queryByText(/@example\.test/)).toBeNull();
    expect(screen.getByRole('button', { name: en.partner_scope_next })).toBeDisabled();
    await fireEvent.input(find, { target: { value: 'zz' } });
    expect(within(dialog).queryByRole('radio')).toBeNull();
    expect(within(dialog).getByText(en.frameleaf_sharing_exact_email_none)).toBeInTheDocument();
    await fireEvent.input(find, { target: { value: 'sa' } });
    await fireEvent.click(within(dialog).getByRole('radio', { name: /Sam/ }));
    expect(screen.getByText('Sam gets their own copy')).toBeInTheDocument();
    expect(screen.getByText(en.partner_scope_add_notice_body)).toBeInTheDocument();
    // FL-784: nothing is shared until what they receive is chosen
    await shareEverything('Sam');

    await waitFor(() =>
      expect(sdkMock.createPartner).toHaveBeenCalledWith({
        partnerCreateDto: { sharedWithId: 'sam', scope: { mode: 'everything' } },
      }),
    );
    expect(await screen.findByText('Sam now gets their own copy of your library.')).toBeInTheDocument();
  });

  it('FL-784: says what each partner receives on a chip that opens the scope sheet, and saves a change', async () => {
    const chosen = {
      mode: 'chosen',
      sinceDate: '2020-01-01',
      albums: [
        { id: 'a1', name: 'Family' },
        { id: 'a2', name: 'Winter' },
        { id: 'a3', name: 'Everyday' },
      ],
      people: [
        { id: 'p1', name: 'Emma' },
        { id: 'p2', name: 'Jamie' },
      ],
      folders: [],
    };
    sdkMock.getPartners.mockImplementation(({ direction }) =>
      Promise.resolve(
        direction === 'shared-by'
          ? [{ ...(user('sam', 'Sam') as object), scope: chosen } as never, user('pat', 'Pat')]
          : [],
      ),
    );
    sdkMock.getPartnerScope.mockResolvedValue({ ...chosen, count: 3461 } as never);
    sdkMock.getAlbumRail.mockResolvedValue({ albums: [] });
    sdkMock.getPeoplePicker.mockResolvedValue({ people: [], hasNextPage: false } as never);
    sdkMock.getUniqueOriginalPaths.mockResolvedValue([]);
    sdkMock.updatePartnerScope.mockResolvedValue({} as never);
    render(SharingSettings);

    const chip = await screen.findByRole('button', {
      name: 'Change what Sam receives: 3 albums, 2 people, since 2020',
    });
    expect(chip).toHaveTextContent('3 albums, 2 people, since 2020');
    // a partner with no scope receives everything
    expect(screen.getByRole('button', { name: 'Change what Pat receives: Everything' })).toBeInTheDocument();
    expect(screen.getByText(/You choose everything, or only some folders, albums, people or dates\.$/)).toBeVisible();

    await fireEvent.click(chip);
    expect(screen.getByRole('heading', { name: 'What Sam receives' })).toBeInTheDocument();
    const sheet = screen.getByRole('dialog');
    await waitFor(() => expect(within(sheet).getByRole('status')).toHaveTextContent('3,461 photos and videos'));
    await fireEvent.click(screen.getByRole('radio', { name: 'Everything' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(sdkMock.updatePartnerScope).toHaveBeenCalledWith({
        id: 'sam',
        partnerScopeUpdateDto: { mode: 'everything' },
      }),
    );
    expect(sdkMock.createPartner).not.toHaveBeenCalled();
    expect(
      await screen.findByText('Saved. Sam keeps what they already have; from now on they get everything.'),
    ).toBeInTheDocument();
  });

  it('FL-784: someone who shares with you has a read-only view of what they share, with no chip to change', async () => {
    sdkMock.getPartners.mockImplementation(({ direction }) =>
      Promise.resolve(
        direction === 'shared-with'
          ? [
              {
                ...(user('sam', 'Sam') as object),
                receivedCount: 3461,
                scope: {
                  mode: 'chosen',
                  sinceDate: null,
                  albums: [{ id: 'a1', name: 'Family' }],
                  people: [],
                  folders: [],
                },
              } as never,
            ]
          : [],
      ),
    );
    render(SharingSettings);

    expect(
      await screen.findByText('Sam shares part of their library with you · 3,461 items copied into your library'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Change what Sam receives/ })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'See what Sam shares with you' }));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'What Sam shares with you' })).toBeInTheDocument();
    expect(within(dialog).getByText('1 album')).toBeInTheDocument();
    expect(within(dialog).getByText('Family')).toBeInTheDocument();
    expect(within(dialog).getByText('3,461')).toBeInTheDocument();
    expect(
      within(dialog).getByText('photos and videos are in your library from Sam, places included.'),
    ).toBeInTheDocument();
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
    expect(within(dialog).queryByRole('radio')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Save' })).toBeNull();
    expect(sdkMock.getPartnerScope).not.toHaveBeenCalled();
    expect(sdkMock.updatePartnerScope).not.toHaveBeenCalled();
  });

  it('puts an invitation to share face recognition first, with a way to see who sent it', async () => {
    sdkMock.getClusterGroupRequests.mockResolvedValue([
      { id: 'request-1', clusterGroupId: 'group-2', userId: 'me', createdAt: '' },
    ]);
    render(SharingSettings);

    const status = await screen.findByRole('region', { name: 'Who you share with' });
    await within(status).findByText('You are invited to share face recognition');
    sdkMock.getClusterGroupUsers.mockResolvedValue([user('emma', 'Emma')]);
    await fireEvent.click(within(status).getByRole('button', { name: 'See who invited you' }));

    expect(await screen.findByText(/In this group: Emma\./)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Accept invitation' }));
    await waitFor(() => expect(sdkMock.acceptClusterGroupRequest).toHaveBeenCalledWith({ id: 'request-1' }));
  });

  it('keeps starting face recognition again behind Advanced, says what it erases and needs a tick', async () => {
    sdkMock.getClusterGroupUsers.mockResolvedValue([user('me', 'Taylor'), user('sam', 'Sam')]);
    render(SharingSettings);

    // The consequence is stated where the action sits, with whose names are erased.
    expect(await screen.findByText('Start face recognition again (erases names)')).toBeInTheDocument();
    expect(await screen.findByText(/^Erases every named person for you and Sam\./)).toBeInTheDocument();
    expect(screen.getByText('Advanced').closest('details')).not.toHaveAttribute('open');

    await fireEvent.click(screen.getByRole('button', { name: 'Erase names and start again…' }));
    const confirm = screen.getByRole('button', { name: 'Erase names and start again' });
    expect(confirm).toBeDisabled();
    expect(sdkMock.clusterGroupRegeneratePeople).not.toHaveBeenCalled();

    await fireEvent.click(screen.getByRole('checkbox', { name: /I understand the names cannot be brought back/ }));
    await fireEvent.click(confirm);
    await waitFor(() => expect(sdkMock.clusterGroupRegeneratePeople).toHaveBeenCalledWith({ id: 'group-1' }));
  });

  it('tells a member on a server that lists nobody to type an exact email, and still lets them (FL-865)', async () => {
    server.visibility = 'nobody';
    sdkMock.searchUsers.mockResolvedValue([user('me', 'Taylor')]);
    render(SharingSettings);

    expect(await screen.findByText(en.frameleaf_user_visibility_nobody_notice_title)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add a partner' })).toBeEnabled());
    expect(screen.getByRole('button', { name: 'Invite someone' })).toBeEnabled();
  });

  it('adds someone who is not listed as a partner by their exact email (FL-865)', async () => {
    sdkMock.searchUsers.mockImplementation((options?: { email?: string }) =>
      Promise.resolve(
        options?.email === 'pat@example.test'
          ? [{ ...(user('pat', 'Pat') as object), email: 'pat@example.test' } as never]
          : [user('me', 'Taylor')],
      ),
    );
    render(SharingSettings);

    const add = await screen.findByRole('button', { name: 'Add a partner' });
    await waitFor(() => expect(add).toBeEnabled());
    await fireEvent.click(add);
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    await fireEvent.input(screen.getByRole('searchbox', { name: en.partner_scope_pick_find }), {
      target: { value: 'Pat@example.test' },
    });

    await waitFor(() => expect(screen.getByRole('button', { name: en.partner_scope_next })).toBeEnabled());
    expect(screen.getByText(en.partner_scope_pick_found)).toBeInTheDocument();
    // the address typed is theirs, but a row never shows one
    expect(screen.queryByText('pat@example.test')).toBeNull();
    await shareEverything('Pat');
    await waitFor(() =>
      expect(sdkMock.createPartner).toHaveBeenCalledWith({
        partnerCreateDto: { sharedWithId: 'pat', scope: { mode: 'everything' } },
      }),
    );
  });

  it('says when no account has the email typed in full (FL-865)', async () => {
    sdkMock.searchUsers.mockImplementation((options?: { email?: string }) =>
      Promise.resolve(options?.email ? [] : [user('me', 'Taylor'), user('sam', 'Sam')]),
    );
    render(SharingSettings);

    const add = await screen.findByRole('button', { name: 'Add a partner' });
    await waitFor(() => expect(add).toBeEnabled());
    await fireEvent.click(add);
    await fireEvent.input(screen.getByRole('searchbox', { name: en.partner_scope_pick_find }), {
      target: { value: 'nobody@example.test' },
    });

    expect(await screen.findByText(en.frameleaf_sharing_exact_email_none)).toBeInTheDocument();
    // nobody stays chosen from the list, so the dialog cannot share with the wrong person
    expect(screen.getByRole('button', { name: en.partner_scope_next })).toBeDisabled();
  });

  it('does not offer someone already a partner when their email is typed (FL-865)', async () => {
    sdkMock.searchUsers.mockImplementation((options?: { email?: string }) =>
      Promise.resolve(
        options?.email
          ? [{ ...(user('me', 'Taylor') as object), email: 'me@example.test' } as never]
          : [user('sam', 'Sam')],
      ),
    );
    render(SharingSettings);

    const add = await screen.findByRole('button', { name: 'Add a partner' });
    await waitFor(() => expect(add).toBeEnabled());
    await fireEvent.click(add);
    await fireEvent.input(screen.getByRole('searchbox', { name: en.partner_scope_pick_find }), {
      target: { value: 'me@example.test' },
    });

    expect(await screen.findByText(en.frameleaf_sharing_exact_email_taken)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: en.partner_scope_next })).toBeDisabled();
  });

  it('still offers Add a partner when the recognition group cannot be loaded', async () => {
    sdkMock.getMyUser.mockRejectedValue(new Error('offline'));
    render(SharingSettings);

    const add = await screen.findByRole('button', { name: 'Add a partner' });
    await waitFor(() => expect(add).toBeEnabled());
  });

  it('asks for the sharing groups once more when the server is briefly busy, with no toast', async () => {
    sdkMock.getRecipientGroups.mockRejectedValueOnce(new Error('busy')).mockResolvedValueOnce([]);
    render(SharingSettings);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Manage groups' })).toBeEnabled(), {
      timeout: 3000,
    });
    expect(sdkMock.getRecipientGroups).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(en.frameleaf_sharing_groups_error)).not.toBeInTheDocument();
  });

  it('says in the section when the sharing groups still cannot be loaded, and tries again', async () => {
    sdkMock.getRecipientGroups
      .mockRejectedValueOnce(new Error('busy'))
      .mockRejectedValueOnce(new Error('busy'))
      .mockResolvedValueOnce([]);
    render(SharingSettings);

    expect(await screen.findByText(en.frameleaf_sharing_groups_error, {}, { timeout: 3000 })).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Manage groups' })).toBeEnabled());
  });

  it('says why Add a partner cannot be used when everyone already has your library', async () => {
    server.visibility = 'everyone';
    sdkMock.getPartners.mockImplementation(({ direction }) =>
      Promise.resolve(direction === PartnerDirection.SharedBy ? [user('sam', 'Sam')] : []),
    );
    render(SharingSettings);

    expect(await screen.findByText(en.frameleaf_sharing_partner_add_none)).toBeInTheDocument();
    // The hero says both ways round, so its body is never empty.
    expect(screen.getByText('Sam doesn’t share theirs with you.')).toBeInTheDocument();
    // FL-865: someone else can still be found by their exact email.
    expect(screen.getByRole('button', { name: 'Add a partner' })).toBeEnabled();
  });

  it('says when the accounts cannot be loaded and retries', async () => {
    sdkMock.searchUsers.mockRejectedValueOnce(new Error('offline'));
    render(SharingSettings);

    expect(await screen.findByRole('alert')).toHaveTextContent(en.frameleaf_people_sharing.accounts_error);
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add a partner' })).toBeEnabled());
  });
  it.each(['leave', 'stop'] as const)(
    'does not complete a retired %s confirmation in another session',
    async (kind) => {
      const pending = deferredPromise<boolean>();
      vi.mocked(confirmFrameleaf).mockReturnValue(pending.promise);
      sdkMock.getClusterGroupUsers.mockResolvedValue([user('me', 'Taylor'), user('sam', 'Sam')]);
      sdkMock.getPartners.mockImplementation(({ direction }) =>
        Promise.resolve(direction === 'shared-by' ? [user('sam', 'Sam')] : []),
      );
      render(SharingSettings);
      const button = await screen.findByRole('button', {
        name: kind === 'leave' ? 'Leave' : 'Stop sharing your library with Sam',
      });
      await fireEvent.click(button);
      server.session++;
      server.userId = 'replacement';
      pending.resolve(true);
      await pending.promise;
      await tick();
      expect(sdkMock.leaveClusterGroup).not.toHaveBeenCalled();
      expect(sdkMock.removePartner).not.toHaveBeenCalled();
    },
  );

  it.each(['leave', 'stop'] as const)('does not complete a %s confirmation after the settings close', async (kind) => {
    const pending = deferredPromise<boolean>();
    vi.mocked(confirmFrameleaf).mockReturnValue(pending.promise);
    sdkMock.getClusterGroupUsers.mockResolvedValue([user('me', 'Taylor'), user('sam', 'Sam')]);
    sdkMock.getPartners.mockImplementation(({ direction }) =>
      Promise.resolve(direction === 'shared-by' ? [user('sam', 'Sam')] : []),
    );
    const view = render(SharingSettings);
    await fireEvent.click(
      await screen.findByRole('button', { name: kind === 'leave' ? 'Leave' : 'Stop sharing your library with Sam' }),
    );
    view.unmount();
    pending.resolve(true);
    await pending.promise;
    await tick();
    expect(sdkMock.leaveClusterGroup).not.toHaveBeenCalled();
    expect(sdkMock.removePartner).not.toHaveBeenCalled();
  });

  it('does not read group details after its account read is retired', async () => {
    const pending = deferredPromise<Awaited<ReturnType<typeof sdkMock.getMyUser>>>();
    sdkMock.getMyUser.mockReturnValue(pending.promise);
    render(SharingSettings);
    server.session++;
    pending.resolve({ clusterGroupId: 'obsolete-group' } as Awaited<ReturnType<typeof sdkMock.getMyUser>>);
    await pending.promise;
    await tick();
    expect(sdkMock.getClusterGroupUsers).not.toHaveBeenCalled();
    expect(sdkMock.getClusterGroupRequestsForGroup).not.toHaveBeenCalled();
  });

  it('does not refresh partner data after a save completes in a replacement session', async () => {
    const pending = deferredPromise<Awaited<ReturnType<typeof sdkMock.createPartner>>>();
    sdkMock.createPartner.mockReturnValue(pending.promise);
    render(SharingSettings);
    const add = await screen.findByRole('button', { name: 'Add a partner' });
    await waitFor(() => expect(add).toBeEnabled());
    await fireEvent.click(add);
    sdkMock.getPartners.mockClear();
    await shareEverything('Sam');
    server.session++;
    pending.resolve({} as Awaited<ReturnType<typeof sdkMock.createPartner>>);
    await pending.promise;
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sdkMock.getPartners).not.toHaveBeenCalled();
  });

  it('keeps a replacement dialog open when an earlier save finishes', async () => {
    const pending = deferredPromise<Awaited<ReturnType<typeof sdkMock.createPartner>>>();
    sdkMock.createPartner.mockReturnValue(pending.promise);
    render(SharingSettings);
    const add = await screen.findByRole('button', { name: 'Add a partner' });
    await waitFor(() => expect(add).toBeEnabled());
    await fireEvent.click(add);
    await shareEverything('Sam');
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Invite someone' }));
    const replacement = screen.getByRole('dialog');
    pending.resolve({} as Awaited<ReturnType<typeof sdkMock.createPartner>>);
    await pending.promise;
    await waitFor(() => expect(sdkMock.getPartners).toHaveBeenCalledTimes(4));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(replacement).toBeVisible();
    expect(screen.getByRole('dialog')).toBe(replacement);
  });

  it('announces a committed partner revocation after ordinary navigation using the original account', async () => {
    const pending = deferredPromise<Awaited<ReturnType<typeof sdkMock.removePartner>>>();
    sdkMock.removePartner.mockReturnValue(pending.promise);
    sdkMock.getPartners.mockImplementation(({ direction }) =>
      Promise.resolve(direction === 'shared-by' ? [user('sam', 'Sam')] : []),
    );
    const emit = vi.spyOn(eventManager, 'emit');
    const view = render(SharingSettings);
    await fireEvent.click(await screen.findByRole('button', { name: 'Stop sharing your library with Sam' }));
    await waitFor(() => expect(sdkMock.removePartner).toHaveBeenCalledWith({ id: 'sam' }));
    view.unmount();
    pending.resolve(undefined as Awaited<ReturnType<typeof sdkMock.removePartner>>);
    await pending.promise;
    await tick();
    await waitFor(() => expect(emit).toHaveBeenCalledWith('PartnerRevoke', { sharedById: 'me', sharedWithId: 'sam' }));
    emit.mockRestore();
  });
  it('keeps the newest partner read when an initial read finishes after a save', async () => {
    const old = deferredPromise<Awaited<ReturnType<typeof sdkMock.getPartners>>>();
    sdkMock.getPartners
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(old.promise)
      .mockResolvedValue([user('sam', 'Sam')]);
    render(SharingSettings);
    const add = await screen.findByRole('button', { name: 'Add a partner' });
    await waitFor(() => expect(add).toBeEnabled());
    await fireEvent.click(add);
    await shareEverything('Sam');
    await screen.findByRole('button', { name: 'Stop sharing your library with Sam' });
    old.resolve([]);
    await old.promise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByRole('button', { name: 'Stop sharing your library with Sam' })).toBeVisible();
  });

  it('does not report a save failure in a replacement session', async () => {
    const pending = deferredPromise<Awaited<ReturnType<typeof sdkMock.createPartner>>>();
    sdkMock.createPartner.mockReturnValue(pending.promise);
    render(SharingSettings);
    const add = await screen.findByRole('button', { name: 'Add a partner' });
    await waitFor(() => expect(add).toBeEnabled());
    await fireEvent.click(add);
    await shareEverything('Sam');
    server.session++;
    pending.reject(new Error('Offline'));
    await pending.promise.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(handleError).not.toHaveBeenCalled();
  });

  it('lets a recipient stop receiving from a partner and optionally remove all partner copies', async () => {
    sdkMock.getPartners.mockImplementation(({ direction }) =>
      Promise.resolve(
        direction === 'shared-with' ? [{ ...(user('sam', 'Sam') as object), receivedCount: 14 } as never] : [],
      ),
    );
    sdkMock.getPartnerCopySummary.mockResolvedValue({
      assetCount: 14,
      albumCount: 3,
      lockedCount: 0,
      editedCount: 1,
      cleanup: null,
    });
    sdkMock.removePartnerCopies.mockResolvedValue({
      assetCount: 14,
      albumCount: 3,
      lockedCount: 0,
      editedCount: 1,
      cleanup: { state: 'pending' as never, total: 14, done: 0 },
    });

    render(SharingSettings);

    const stopBtn = await screen.findByRole('button', { name: "Stop receiving Sam's library" });
    await fireEvent.click(stopBtn);

    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(sdkMock.getPartnerCopySummary).toHaveBeenCalledWith({ id: 'sam' }));

    const checkbox = within(dialog).getByRole('checkbox');
    await fireEvent.click(checkbox);
    await fireEvent.click(within(dialog).getByRole('button', { name: en.frameleaf_sharing_remove_copies_action }));

    await waitFor(() => expect(sdkMock.removePartnerCopies).toHaveBeenCalledWith({ id: 'sam' }));
    expect(sdkMock.stopReceivingPartner).not.toHaveBeenCalled();
  });

  it('shows copies from former partners and lets the recipient remove them', async () => {
    sdkMock.getFormerPartnersWithCopies.mockResolvedValue([
      {
        partnerId: 'sam',
        name: 'Sam',
        email: 'sam@example.test',
        assetCount: 8,
        albumCount: 2,
        lockedCount: 0,
        editedCount: 0,
        cleanup: null,
      },
    ]);
    sdkMock.getPartnerCopySummary.mockResolvedValue({
      assetCount: 8,
      albumCount: 2,
      lockedCount: 0,
      editedCount: 0,
      cleanup: null,
    });
    sdkMock.removePartnerCopies.mockResolvedValue({
      assetCount: 8,
      albumCount: 2,
      lockedCount: 0,
      editedCount: 0,
      cleanup: { state: 'done' as never, total: 8, done: 8 },
    });

    render(SharingSettings);

    expect(await screen.findByText(en.frameleaf_sharing_former_partners_title)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_sharing_remove_copies_action }));

    const dialog = await screen.findByRole('dialog');
    await fireEvent.click(within(dialog).getByRole('button', { name: en.frameleaf_sharing_remove_copies_action }));

    await waitFor(() => expect(sdkMock.removePartnerCopies).toHaveBeenCalledWith({ id: 'sam' }));
  });
});
