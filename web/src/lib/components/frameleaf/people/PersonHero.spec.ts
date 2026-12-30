import { UserAvatarColor } from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type { ComponentProps } from 'svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { look } from '$lib/frameleaf/look.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { personFactory } from '@test-data/factories/person-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import PersonHero from './PersonHero.svelte';

vi.mock('$lib/components/frameleaf/people/FixMatchPanel.svelte', async () => {
  return await import('@test-data/mocks/FixMatchPanel.mock.svelte');
});

describe('PersonHero (PD-1, PD-2, PD-7, PD-8)', () => {
  const props = (overrides: Partial<ComponentProps<typeof PersonHero>> = {}) => ({
    person: personFactory.build({ id: 'ada', name: 'Ada', isHidden: false, isFavorite: false, birthDate: null }),
    statistics: { assets: 3, photos: 2, videos: 1 },
    onBack: vi.fn(),
    onPersonChange: vi.fn(),
    onMergedAway: vi.fn(),
    onFacesChanged: vi.fn(),
    onOpenAsset: vi.fn(),
    onOpenRecognitionGroups: vi.fn(),
    ...overrides,
  });

  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.open = true;
    };
    HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
      this.open = false;
    };
  });

  beforeEach(() => {
    vi.resetAllMocks();
    // `resetAllMocks` clears the shared setup's matchMedia; the toolbar asks it for the phone layout.
    vi.mocked(matchMedia).mockImplementation(((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as never);
  });

  it('shows five buttons and no … menu; photo and dates each have one way in (FL-1813, FL-2385)', () => {
    render(PersonHero, props());

    const toolbar = screen.getByRole('toolbar', { name: /Ada/ });
    expect(
      within(toolbar)
        .getAllByRole('button')
        .map((button) => button.textContent?.trim()),
    ).toEqual(['Merge people', 'Hide', 'Favorite', 'Fix recognition', 'Reset…']);
    expect(screen.queryByRole('button', { name: 'More actions for Ada' })).toBeNull();
    // one way in each: the photo itself, and the line under the name
    expect(screen.getByRole('button', { name: 'Select featured photo for Ada' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add date of birth' })).toBeInTheDocument();
  });

  it('keeps every action in 2.0: a heart and one menu in Everyday, the buttons in Advanced (FL-2486)', async () => {
    vi.spyOn(look, 'isV2', 'get').mockReturnValue(true);
    const advanced = vi.spyOn(look, 'isAdvanced', 'get').mockReturnValue(false);
    const { unmount } = render(PersonHero, props());
    expect(screen.getByRole('button', { name: 'Favorite' })).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'More actions for Ada' }));
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent?.trim())).toEqual([
      'Select Featured Photo for Ada',
      'Add Dates',
      'Merge Into…',
      'Hide',
      'Fix Recognition',
      'Reset…',
    ]);
    unmount();

    advanced.mockReturnValue(true);
    render(PersonHero, props());
    expect(within(screen.getByRole('toolbar', { name: /Ada/ })).getAllByRole('button')).toHaveLength(5);
    vi.restoreAllMocks();
  });

  it('keeps “This is…” in the … menu in both views of 2.0, and off the header (FL-2499)', async () => {
    vi.spyOn(look, 'isV2', 'get').mockReturnValue(true);
    for (const isAdvanced of [false, true]) {
      vi.spyOn(look, 'isAdvanced', 'get').mockReturnValue(isAdvanced);
      const onAskAccount = vi.fn();
      const person = personFactory.build({ id: 'ada', name: 'Ada', linkedUser: null });
      const { unmount } = render(PersonHero, props({ person, onAskAccount }));
      expect(screen.queryByRole('button', { name: /This is…/i })).toBeNull();
      expect(screen.getByRole('button', { name: 'People and Pets' })).toBeInTheDocument();
      await fireEvent.click(screen.getByRole('button', { name: 'More actions for Ada' }));
      await fireEvent.click(screen.getByRole('menuitem', { name: /This is…/i }));
      expect(onAskAccount).toHaveBeenCalledOnce();
      unmount();
    }
    vi.restoreAllMocks();
  });

  it('opens Fix recognition on Wrong faces, switches to Changes made, and links to how faces are grouped (FL-1813)', async () => {
    const view = props();
    render(PersonHero, view);

    await fireEvent.click(screen.getByRole('button', { name: 'Fix recognition' }));
    const tabs = screen.getByRole('tablist', { name: 'Fix recognition' });
    expect(within(tabs).getByRole('tab', { name: 'Wrong faces' })).toHaveAttribute('aria-selected', 'true');
    // the stand-in for the Wrong faces list
    expect(screen.getByRole('button', { name: 'Moved a face' })).toBeInTheDocument();

    await fireEvent.click(within(tabs).getByRole('tab', { name: 'Changes made' }));
    const panel = await screen.findByRole('dialog', { name: 'Fix recognition' });
    expect(within(panel).getByRole('tab', { name: 'Changes made' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('button', { name: 'Moved a face' })).toBeNull();

    await fireEvent.click(within(panel).getByRole('button', { name: 'How faces are grouped' }));
    expect(view.onOpenRecognitionGroups).toHaveBeenCalledOnce();
  });

  it('counts photos and videos as PersonDetail.jsx does', () => {
    render(PersonHero, props());
    expect(screen.getByText('2 photos · 1 video')).toBeTruthy();
  });

  it('leaves out a kind the person has none of', () => {
    render(PersonHero, props({ statistics: { assets: 1, photos: 1, videos: 0 } }));
    expect(screen.getByText('1 photo')).toBeTruthy();
  });

  it('says there are no photos yet, disables the photo, and opens Fix recognition on Changes made', async () => {
    render(PersonHero, props({ statistics: { assets: 0, photos: 0, videos: 0 } }));
    expect(screen.getByText('No photos yet')).toBeTruthy();
    // nothing to look through, but past changes can still be undone
    await fireEvent.click(screen.getByRole('button', { name: 'Fix recognition' }));
    const panel = await screen.findByRole('dialog', { name: 'Fix recognition' });
    expect(within(panel).getByRole('tab', { name: 'Changes made' })).toHaveAttribute('aria-selected', 'true');
    expect((screen.getByRole('button', { name: 'Select featured photo for Ada' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('hides the person, announces the change and says what happened', async () => {
    const view = props();
    const hidden = { ...view.person, isHidden: true };
    sdkMock.updatePerson.mockResolvedValue(hidden);
    const announced = vi.fn();
    const stop = eventManager.on({ PersonUpdate: announced });
    const toast = vi.spyOn(toastManager, 'show');
    render(PersonHero, view);

    await fireEvent.click(screen.getByRole('button', { name: 'Hide' }));

    await waitFor(() => expect(view.onPersonChange).toHaveBeenCalledWith(hidden));
    expect(sdkMock.updatePerson).toHaveBeenCalledWith({ id: 'ada', personUpdateDto: { isHidden: true } });
    expect(announced).toHaveBeenCalledWith(hidden);
    // said in a toast that offers Undo, not in a line at the top of the page
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        description: expect.stringContaining('Ada is hidden from the People page'),
        button: expect.objectContaining({ label: 'Undo' }),
      }),
      expect.anything(),
    );
    expect(screen.queryByRole('status')).toBeNull();

    // Undo puts the person back with one more update
    const { button } = toast.mock.calls[0][0] as { button: { onclick: () => void } };
    sdkMock.updatePerson.mockResolvedValue(view.person);
    button.onclick();
    await waitFor(() =>
      expect(sdkMock.updatePerson).toHaveBeenLastCalledWith({ id: 'ada', personUpdateDto: { isHidden: false } }),
    );
    stop();
  });

  it('favorites the person', async () => {
    const view = props();
    const favorite = { ...view.person, isFavorite: true };
    sdkMock.updatePerson.mockResolvedValue(favorite);
    render(PersonHero, view);

    await fireEvent.click(screen.getByRole('button', { name: 'Favorite' }));

    await waitFor(() => expect(view.onPersonChange).toHaveBeenCalledWith(favorite));
    expect(sdkMock.updatePerson).toHaveBeenCalledWith({ id: 'ada', personUpdateDto: { isFavorite: true } });
  });

  it('shows the age next to a date of birth and marks a hidden person', () => {
    const born = new Date();
    born.setFullYear(born.getFullYear() - 30);
    born.setDate(born.getDate() - 1);
    const birthDate = born.toISOString().slice(0, 10);
    render(PersonHero, props({ person: personFactory.build({ id: 'ada', name: 'Ada', isHidden: true, birthDate }) }));
    expect(screen.getByText(/30 years old/)).toBeTruthy();
    expect(screen.getByText('Hidden from People')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Unhide' })).toBeTruthy();
  });

  it('shows a lifespan instead of an age once someone has passed (FL-864)', () => {
    const person = personFactory.build({ id: 'ada', name: 'Ada', birthDate: '1938-04-02', deathDate: '2021-10-09' });
    render(PersonHero, props({ person }));
    expect(screen.getByRole('button', { name: '1938 – 2021' })).toBeTruthy();
    expect(screen.queryByText(/years old/)).toBeNull();
  });

  it('announces moved faces after Fix incorrect match so chips and search re-read them', async () => {
    const view = props();
    const changes = vi.fn();
    const stop = eventManager.on({ PersonFacesChange: changes });
    render(PersonHero, view);

    await fireEvent.click(screen.getByRole('button', { name: 'Fix recognition' }));
    await fireEvent.click(await screen.findByRole('button', { name: 'Moved a face' }));

    // announced once, by the hero, for this person and the person the face moved to
    expect(changes).toHaveBeenCalledExactlyOnceWith({ personIds: ['ada', 'grace'] });
    expect(view.onFacesChanged).toHaveBeenCalledOnce();
    stop();
  });

  describe('link to an account (FL-856)', () => {
    const me = userAdminFactory.build({ id: 'me', name: 'Mum' });
    const jo = userAdminFactory.build({ id: 'jo', name: 'Jo', email: '' });
    const linkedJo = {
      id: 'jo',
      name: 'Jo',
      profileImagePath: '',
      avatarColor: UserAvatarColor.Blue,
      profileChangedAt: jo.profileChangedAt,
    };
    const person = (linkedUser: typeof linkedJo | null | undefined) =>
      personFactory.build({ id: 'ada', name: 'Ada', isHidden: false, birthDate: null, linkedUser });

    beforeEach(() => {
      authManager.setUser(me);
    });

    it('offers "This is…" outside the toolbar and links the account picked, its search focused on open', async () => {
      const view = props({ person: person(null) });
      const updated = { ...view.person, linkedUser: linkedJo };
      sdkMock.searchUsers.mockResolvedValue([me, jo]);
      sdkMock.updatePerson.mockResolvedValue(updated);
      sdkMock.getPersonShare.mockResolvedValue({ active: false, albumId: null, count: 0 });
      render(PersonHero, view);

      const toolbar = screen.getByRole('toolbar', { name: /Ada/ });
      expect(within(toolbar).queryByRole('button', { name: /This is/ })).toBeNull();
      expect(screen.getByText('Link Ada to someone with an account on this server.')).toBeInTheDocument();

      await fireEvent.click(screen.getByRole('button', { name: /This is/ }));
      const dialog = await screen.findByRole('dialog', { name: 'Who is Ada?' });
      await waitFor(() => expect(within(dialog).getByRole('searchbox')).toHaveFocus());
      // you come first, then everyone else, by name and picture only
      const rows = await within(dialog).findAllByRole('radio');
      expect(rows).toHaveLength(2);
      expect(within(dialog).getByText('Your account')).toBeInTheDocument();
      expect(within(dialog).getByText('Account on this server')).toBeInTheDocument();
      expect(dialog.textContent).not.toContain('@');

      await fireEvent.input(within(dialog).getByRole('searchbox'), { target: { value: 'jo' } });
      expect(within(dialog).getAllByRole('radio')).toHaveLength(1);
      await fireEvent.click(within(dialog).getByRole('radio'));
      await fireEvent.click(within(dialog).getByRole('button', { name: 'Link' }));

      await waitFor(() =>
        expect(sdkMock.updatePerson).toHaveBeenCalledWith({ id: 'ada', personUpdateDto: { linkedUserId: 'jo' } }),
      );
      expect(view.onPersonChange).toHaveBeenCalledWith(updated);
    });

    it('shows the linked account and shares photos of the person after a confirmation', async () => {
      sdkMock.getPersonShare.mockResolvedValue({ active: false, albumId: null, count: 1204 });
      sdkMock.createPersonShare.mockResolvedValue({ active: true, albumId: 'album-1', count: 1204 });
      render(PersonHero, props({ person: person(linkedJo) }));

      expect(screen.getByText('Jo’s account')).toBeInTheDocument();
      await fireEvent.click(await screen.findByRole('button', { name: 'Share with Jo' }));
      const confirm = await screen.findByRole('dialog', { name: 'Share 1,204 photos of Ada with Jo?' });
      expect(
        within(confirm).getByText('Locked and hidden photos are never shared, even if Ada is in them.'),
      ).toBeInTheDocument();
      expect(sdkMock.createPersonShare).not.toHaveBeenCalled();

      await fireEvent.click(within(confirm).getByRole('button', { name: 'Share with Jo' }));
      await waitFor(() => expect(sdkMock.createPersonShare).toHaveBeenCalledWith({ id: 'ada' }));
      expect(await screen.findByRole('heading', { name: 'Sharing with Jo' })).toBeInTheDocument();
      expect(screen.getByText(/1,204 photos and videos, and new ones/)).toBeInTheDocument();
    });

    it('stops sharing from the Sharing card', async () => {
      sdkMock.getPersonShare
        .mockResolvedValueOnce({ active: true, albumId: 'album-1', count: 3 })
        .mockResolvedValue({ active: false, albumId: null, count: 3 });
      sdkMock.deletePersonShare.mockResolvedValue(undefined as never);
      render(PersonHero, props({ person: person(linkedJo) }));

      await fireEvent.click(await screen.findByRole('button', { name: 'Stop sharing' }));
      await waitFor(() => expect(sdkMock.deletePersonShare).toHaveBeenCalledWith({ id: 'ada' }));
      expect(await screen.findByRole('button', { name: 'Share with Jo' })).toBeInTheDocument();
    });

    it('asks what happens to the shared album on Unlink', async () => {
      const view = props({ person: person(linkedJo) });
      sdkMock.getPersonShare.mockResolvedValue({ active: true, albumId: 'album-1', count: 3 });
      sdkMock.updatePerson.mockResolvedValue({ ...view.person, linkedUser: null });
      render(PersonHero, view);
      await screen.findByRole('heading', { name: 'Sharing with Jo' });

      await fireEvent.click(screen.getByRole('button', { name: 'Unlink' }));
      const choice = await screen.findByRole('dialog', { name: 'Unlink Ada?' });
      await fireEvent.click(within(choice).getByRole('button', { name: /Keep the shared album/ }));

      await waitFor(() =>
        expect(sdkMock.updatePerson).toHaveBeenCalledWith({
          id: 'ada',
          personUpdateDto: { linkedUserId: null, keepSharedAlbum: true },
        }),
      );
    });

    it('unlinks at once when nothing is shared, and offers no sharing for your own account', async () => {
      const view = props({ person: person({ ...linkedJo, id: 'me', name: 'Mum' }) });
      sdkMock.updatePerson.mockResolvedValue({ ...view.person, linkedUser: null });
      render(PersonHero, view);

      expect(screen.getByText('Your account')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Share with/ })).toBeNull();
      expect(sdkMock.getPersonShare).not.toHaveBeenCalled();

      await fireEvent.click(screen.getByRole('button', { name: 'Unlink' }));
      await waitFor(() =>
        expect(sdkMock.updatePerson).toHaveBeenCalledWith({
          id: 'ada',
          personUpdateDto: { linkedUserId: null, keepSharedAlbum: undefined },
        }),
      );
    });

    it('shows nothing about accounts on a person that is not yours', () => {
      render(PersonHero, props({ person: person(undefined) }));
      expect(screen.queryByRole('button', { name: /This is/ })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Unlink' })).toBeNull();
    });
  });
});
