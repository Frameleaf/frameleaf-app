import type { UserPreferencesResponseDto } from '@frameleaf/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { DEFAULT_LIBRARY_VIEW } from '$lib/frameleaf/library-view';
import { LibraryViewStore } from '$lib/frameleaf/library-view.svelte';
import { look } from '$lib/frameleaf/look.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';

const preferences = (libraryView?: Record<string, unknown>) =>
  ({ libraryView }) as unknown as UserPreferencesResponseDto;

describe('LibraryViewStore (FL-1398)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.spyOn(authManager, 'authenticated', 'get').mockReturnValue(true);
    vi.spyOn(authManager, 'isSharedLink', 'get').mockReturnValue(false);
    vi.spyOn(authManager, 'preferences', 'get').mockReturnValue(preferences({ groupBy: 'month', archived: true }));
    vi.spyOn(authManager, 'setPreferences').mockImplementation(() => {});
    sdkMock.updateMyPreferences.mockResolvedValue(preferences());
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("reads the account's choices over the defaults", () => {
    expect(new LibraryViewStore().value).toEqual({ ...DEFAULT_LIBRARY_VIEW, groupBy: 'month', archived: true });
  });

  it('shows a change at once and saves switches flipped together in one request', async () => {
    const store = new LibraryViewStore();
    store.set({ ratings: false });
    store.set({ browseNames: true });
    expect(store.value).toMatchObject({ ratings: false, browseNames: true, groupBy: 'month' });
    expect(sdkMock.updateMyPreferences).not.toHaveBeenCalled();

    await vi.runAllTimersAsync();
    expect(sdkMock.updateMyPreferences).toHaveBeenCalledExactlyOnceWith({
      userPreferencesUpdateDto: { libraryView: { ratings: false, browseNames: true } },
    });
    expect(authManager.setPreferences).toHaveBeenCalledOnce();
  });

  it("keeps 2.0's own switches on this device and sends only the rest to the account (FL-2482)", async () => {
    vi.spyOn(look, 'isV2', 'get').mockReturnValue(true);
    localStorage.clear();
    const store = new LibraryViewStore();
    // No stars or badges on photos until they are asked for.
    expect(store.value).toMatchObject({ ratings: false, badges: false, starCards: false, archived: true });
    store.set({ ratings: true, starCards: true, browseNames: true });
    expect(new LibraryViewStore().value).toMatchObject({ ratings: true, starCards: true });
    await vi.runAllTimersAsync();
    expect(sdkMock.updateMyPreferences).toHaveBeenCalledExactlyOnceWith({
      userPreferencesUpdateDto: { libraryView: { browseNames: true } },
    });
    // The classic look keeps what the account says.
    vi.spyOn(look, 'isV2', 'get').mockReturnValue(false);
    expect(store.value.ratings).toBe(DEFAULT_LIBRARY_VIEW.ratings);
  });

  it('keeps what this tab chose when the server does not store it', async () => {
    // an older server drops the group and answers without it
    const store = new LibraryViewStore();
    store.set({ stacksTogether: false });
    await vi.runAllTimersAsync();
    expect(store.value.stacksTogether).toBe(false);
  });

  it('resets every option, the stored ones too', async () => {
    const store = new LibraryViewStore();
    store.reset();
    expect(store.value).toEqual(DEFAULT_LIBRARY_VIEW);
    await vi.runAllTimersAsync();
    // 2.0's own switches live on this device; the account has no place for them.
    const account: Record<string, unknown> = { ...DEFAULT_LIBRARY_VIEW };
    delete account.starCards;
    delete account.everydayScrubber;
    expect(sdkMock.updateMyPreferences).toHaveBeenCalledExactlyOnceWith({
      userPreferencesUpdateDto: { libraryView: account },
    });
  });

  it('gives a shared-link visitor the defaults and saves nothing', async () => {
    vi.spyOn(authManager, 'isSharedLink', 'get').mockReturnValue(true);
    const store = new LibraryViewStore();
    expect(store.value).toEqual(DEFAULT_LIBRARY_VIEW);
    store.set({ crop: false });
    await vi.runAllTimersAsync();
    expect(store.value.crop).toBe(false);
    expect(sdkMock.updateMyPreferences).not.toHaveBeenCalled();
  });

  it('serializes an in-flight hide followed by reset so the reset always persists last', async () => {
    const store = new LibraryViewStore();
    let resolveHide!: (value: UserPreferencesResponseDto) => void;
    sdkMock.updateMyPreferences
      .mockImplementationOnce(
        () =>
          new Promise<UserPreferencesResponseDto>((resolve) => {
            resolveHide = resolve;
          }),
      )
      .mockResolvedValueOnce(preferences({ ...DEFAULT_LIBRARY_VIEW, quickFilters: true }));

    store.set({ quickFilters: false });
    const firstSave = store.save();
    expect(sdkMock.updateMyPreferences).toHaveBeenCalledTimes(1);

    // Reset while the hide request is still in flight; must not overlap or overtake.
    store.reset();
    const secondSave = store.save();
    expect(sdkMock.updateMyPreferences).toHaveBeenCalledTimes(1);

    resolveHide(preferences({ quickFilters: false }));
    await Promise.all([firstSave, secondSave]);

    expect(sdkMock.updateMyPreferences).toHaveBeenCalledTimes(2);
    expect(sdkMock.updateMyPreferences).toHaveBeenNthCalledWith(1, {
      userPreferencesUpdateDto: { libraryView: { quickFilters: false } },
    });
    expect(sdkMock.updateMyPreferences).toHaveBeenNthCalledWith(2, {
      userPreferencesUpdateDto: { libraryView: expect.objectContaining({ quickFilters: true }) },
    });
    store.destroy();
  });

  it('clears local overrides and cancels pending saves on AuthLogout', async () => {
    const store = new LibraryViewStore();
    store.set({ archived: false, highlights: false });
    expect(store.value).toMatchObject({ archived: false, highlights: false });

    eventManager.emit('AuthLogout');
    await vi.runAllTimersAsync();

    expect(sdkMock.updateMyPreferences).not.toHaveBeenCalled();
    expect(store.value).toEqual({ ...DEFAULT_LIBRARY_VIEW, groupBy: 'month', archived: true });
    store.destroy();
  });

  it('ignores an in-flight preference save response if the session changed before it resolved', async () => {
    const store = new LibraryViewStore();
    let sessionAlive = true;
    vi.spyOn(authManager, 'captureSession').mockImplementation(() => () => sessionAlive);

    let resolveSave!: (value: UserPreferencesResponseDto) => void;
    sdkMock.updateMyPreferences.mockImplementationOnce(
      () =>
        new Promise<UserPreferencesResponseDto>((resolve) => {
          resolveSave = resolve;
        }),
    );

    store.set({ ratings: false });
    const pending = store.save();

    sessionAlive = false;
    eventManager.emit('AuthLogout');
    resolveSave(preferences({ ratings: false }));
    await pending;

    expect(authManager.setPreferences).not.toHaveBeenCalled();
    store.destroy();
  });
});
