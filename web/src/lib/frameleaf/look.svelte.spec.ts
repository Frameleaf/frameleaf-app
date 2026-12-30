import {
  LookDesign,
  type LookLayoutsResponse,
  LookView,
  LookWorkspace,
  type UserPreferencesResponseDto,
} from '@frameleaf/sdk';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { USUAL_LOOK_LAYOUTS } from '$lib/frameleaf/look-layout';
import { LOOK_KEY, LookStore } from '$lib/frameleaf/look.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { handleError } from '$lib/utils/handle-error';

vi.mock('$lib/utils/handle-error', () => ({ handleError: vi.fn() }));

const account = (look?: Partial<UserPreferencesResponseDto['look']>) =>
  ({
    look: {
      design: LookDesign.Classic,
      layouts: USUAL_LOOK_LAYOUTS,
      view: LookView.Everyday,
      used: [],
      ...look,
    },
  }) as unknown as UserPreferencesResponseDto;

describe('LookStore (FL-2480)', () => {
  let signedIn: boolean;
  let preferences: UserPreferencesResponseDto;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    signedIn = true;
    preferences = account();
    vi.spyOn(authManager, 'authenticated', 'get').mockImplementation(() => signedIn);
    vi.spyOn(authManager, 'isSharedLink', 'get').mockReturnValue(false);
    vi.spyOn(authManager, 'preferences', 'get').mockImplementation(() => preferences);
    vi.spyOn(authManager, 'setPreferences').mockImplementation((next) => void (preferences = next));
    sdkMock.updateMyPreferences.mockImplementation(({ userPreferencesUpdateDto: { look } }) =>
      Promise.resolve(
        account({
          ...preferences.look,
          ...look,
          layouts: { ...preferences.look!.layouts, ...(look?.layouts as Partial<LookLayoutsResponse>) },
        }),
      ),
    );
  });

  it('starts in Everyday 2.0 where nothing was chosen, also when signed out', () => {
    signedIn = false;
    const page = document.createElement('html');
    const store = new LookStore();
    store.apply(page);
    expect({ ...page.dataset }).toEqual({ look: '2', view: 'everyday' });
    expect(localStorage.getItem(LOOK_KEY)).toBe('v2 everyday');
  });

  it('does not take the copy every browser held before 2.0 for a choice', () => {
    signedIn = false;
    localStorage.setItem(LOOK_KEY, 'classic everyday');
    expect(new LookStore().isV2).toBe(true);
  });

  it('keeps the classic look that was chosen on the signed-out pages of this browser', async () => {
    preferences = account({ design: LookDesign.V2 });
    const store = new LookStore();
    await store.set({ design: LookDesign.Classic });
    store.apply(document.createElement('html'));
    signedIn = false;
    expect(localStorage.getItem(LOOK_KEY)).toBe('original everyday');
    expect(new LookStore().isV2).toBe(false);
  });

  describe('the note about the new look (FL-2499)', () => {
    beforeEach(() => {
      preferences = account({ design: LookDesign.V2, noteSeen: false });
    });

    it('is due once for the account, whichever browser it is answered in', async () => {
      const store = new LookStore();
      expect(store.noteDue).toBe(true);
      sdkMock.updateMyPreferences.mockResolvedValueOnce(account({ design: LookDesign.V2, noteSeen: true }));
      await store.set({ design: LookDesign.V2 });
      expect(store.noteDue).toBe(false);
      expect(new LookStore().noteDue).toBe(false);
    });

    it('stays away after an answer that could not be saved, and comes back on the next visit', async () => {
      sdkMock.updateMyPreferences.mockRejectedValueOnce(new Error('offline'));
      const store = new LookStore();
      await store.set({ design: LookDesign.V2 });
      expect(store.noteDue).toBe(false);
      expect(new LookStore().noteDue).toBe(true);
    });

    it('marks a note that was only closed as seen while it is still due', async () => {
      sdkMock.getMyPreferences.mockResolvedValueOnce(preferences);
      await new LookStore().dismissNote();
      expect(sdkMock.updateMyPreferences).toHaveBeenCalledExactlyOnceWith({
        userPreferencesUpdateDto: { look: { design: LookDesign.V2 }, expectedRevision: preferences.revision },
      });
    });

    it('leaves a choice alone that was made elsewhere just before it was marked', async () => {
      const store = new LookStore();
      sdkMock.getMyPreferences
        .mockResolvedValueOnce(preferences)
        .mockResolvedValueOnce(account({ design: LookDesign.Classic, noteSeen: true }));
      sdkMock.updateMyPreferences.mockRejectedValueOnce(new Error('409'));
      await store.dismissNote();
      expect(sdkMock.updateMyPreferences).toHaveBeenCalledOnce();
      expect(store.isV2).toBe(false);
      expect(store.noteDue).toBe(false);
    });

    it('follows the classic look chosen elsewhere meanwhile, and saves nothing', async () => {
      const store = new LookStore();
      sdkMock.getMyPreferences.mockResolvedValueOnce(account({ design: LookDesign.Classic, noteSeen: true }));
      await store.dismissNote();
      expect(sdkMock.updateMyPreferences).not.toHaveBeenCalled();
      expect(store.isV2).toBe(false);
      expect(store.noteDue).toBe(false);
    });

    it('saves nothing when the account cannot be read again', async () => {
      const store = new LookStore();
      sdkMock.getMyPreferences.mockRejectedValueOnce(new Error('offline'));
      await store.dismissNote();
      expect(sdkMock.updateMyPreferences).not.toHaveBeenCalled();
      expect(store.noteDue).toBe(true);
    });

    it('is never due signed out, on a shared link, in the classic look, or once seen', () => {
      const store = new LookStore();
      signedIn = false;
      expect(store.noteDue).toBe(false);
      signedIn = true;
      vi.spyOn(authManager, 'isSharedLink', 'get').mockReturnValue(true);
      expect(store.noteDue).toBe(false);
      vi.spyOn(authManager, 'isSharedLink', 'get').mockReturnValue(false);
      preferences = account({ noteSeen: false });
      expect(store.noteDue).toBe(false);
      preferences = account({ design: LookDesign.V2, noteSeen: true });
      expect(store.noteDue).toBe(false);
      // a server from before the note
      preferences = account({ design: LookDesign.V2 });
      expect(store.noteDue).toBe(false);
    });
  });

  it('wears the classic look for an account that chose it', () => {
    const store = new LookStore();
    const page = document.createElement('html');
    store.apply(page);
    expect(store.isV2).toBe(false);
    expect(page.dataset).toEqual({});
  });

  it('keeps a layout for each view, and takes the account’s answer once saved', async () => {
    const store = new LookStore();
    const layout = { ...USUAL_LOOK_LAYOUTS[LookView.Everyday], albumsCount: 25 };
    const saving = store.setLayout(layout, LookView.Everyday);
    expect(store.layoutOf(LookView.Everyday)?.albumsCount).toBe(25);
    await saving;
    expect(store.layoutOf(LookView.Advanced)?.albumsCount).toBe(10);
    preferences = account();
    expect(store.layoutOf(LookView.Everyday)?.albumsCount).toBe(5);
  });

  it('saves the choice to the account and puts it on the page', async () => {
    const store = new LookStore();
    const page = document.createElement('html');
    await store.set({ design: LookDesign.V2 });
    await store.set({ view: LookView.Advanced });
    store.apply(page);
    expect(preferences.look).toMatchObject({ design: 'v2', view: 'advanced', used: [] });
    expect(store.isAdvanced).toBe(true);
    expect({ ...page.dataset }).toEqual({ look: '2', view: 'advanced' });
  });

  it('keeps the look on the signed-out pages of this browser', () => {
    preferences = account({ design: LookDesign.V2 });
    new LookStore().apply(document.createElement('html'));
    signedIn = false;
    expect(localStorage.getItem(LOOK_KEY)).toBe('v2 everyday');
    expect(new LookStore().isV2).toBe(true);
  });

  it("takes the account's choice over what this browser remembers", () => {
    localStorage.setItem(LOOK_KEY, 'v2 advanced');
    expect(new LookStore().isV2).toBe(false);
  });

  it('keeps a choice that could not be saved, says so, and drops it at sign-out', async () => {
    sdkMock.updateMyPreferences.mockRejectedValueOnce(new Error('offline'));
    const store = new LookStore();
    await store.set({ design: LookDesign.V2 });
    expect(handleError).toHaveBeenCalledOnce();
    expect(store.isV2).toBe(true);
    eventManager.emit('AuthLogout');
    expect(store.isV2).toBe(false);
  });

  it('keeps the look when the same page signs out', () => {
    const store = new LookStore();
    preferences = account({ design: LookDesign.V2, view: LookView.Advanced });
    store.apply(document.createElement('html'));
    signedIn = false;
    eventManager.emit('AuthLogout');
    store.apply(document.createElement('html'));
    expect(store.isAdvanced).toBe(true);
    expect(localStorage.getItem(LOOK_KEY)).toBe('v2 advanced');
  });

  it('saves one choice at a time, so the latest one stays', async () => {
    const answers: (() => void)[] = [];
    sdkMock.updateMyPreferences.mockImplementation(
      ({ userPreferencesUpdateDto: { look } }) =>
        new Promise((resolve) => {
          answers.push(() => resolve(account({ ...preferences.look, view: look?.view })));
        }),
    );
    const store = new LookStore();
    const first = store.set({ view: LookView.Advanced });
    const second = store.set({ view: LookView.Everyday });
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    answers[0]();
    await first;
    expect(store.view).toBe('everyday');
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]();
    await second;
    expect(preferences.look?.view).toBe('everyday');
  });

  it('notes each opened workspace once', async () => {
    const store = new LookStore();
    store.noteUsed(LookWorkspace.Studio);
    await vi.waitFor(() => expect(preferences.look?.used).toEqual(['studio']));
    store.noteUsed(LookWorkspace.Studio);
    expect(sdkMock.updateMyPreferences).toHaveBeenCalledOnce();
  });

  it('opens from ?look= and ignores anything else', () => {
    const store = new LookStore();
    store.openFrom(new URL('http://localhost/photos?look=v3'));
    expect(store.isV2).toBe(false);
    store.openFrom(new URL('http://localhost/photos?look=v2'));
    expect(store.isV2).toBe(true);
  });

  it('does not repeat ?look= after another choice at the same address', async () => {
    const store = new LookStore();
    const url = new URL('http://localhost/photos?look=v2');
    store.openFrom(url);
    await store.set({ design: LookDesign.Classic });
    store.openFrom(url);
    expect(store.isV2).toBe(false);
  });
});
