import { CloudLinkState } from '@frameleaf/sdk';
import { themeManager } from '@frameleaf/ui';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { look } from '$lib/frameleaf/look.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import AccountMenu from './AccountMenu.svelte';

vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/photos') } }));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { value: { frameleafCloud: false, supporter: false } },
}));

/** S-23 / S-24: the account menu's Locked switch and destructive Sign out (SystemPanels.jsx:77-135). */
describe('AccountMenu', () => {
  beforeEach(() => {
    authManager.setUser(userAdminFactory.build({ isAdmin: true }));
    sdkMock.getCloudStatus.mockResolvedValue({ state: CloudLinkState.Unlinked, account: null } as never);
  });
  afterEach(() => {
    cleanup();
    authManager.reset();
  });

  const open = async (isElevated: boolean) => {
    render(AccountMenu, { isElevated, isSessionLoading: false, onUnlock: vi.fn(), onLock: vi.fn() });
    await fireEvent.click(screen.getAllByRole('button')[0]);
  };

  it('draws the Locked item as a switch that follows the session', async () => {
    await open(true);
    const locked = screen.getByRole('menuitemcheckbox', { name: /frameleaf_locked_content/ });
    expect(locked).toHaveAttribute('aria-checked', 'true');
    expect(locked.querySelector('.fl-switch')).not.toBeNull();
  });

  it('carries the theme switch on a desktop, where the top bar no longer does (approved design, 2026-11-04)', async () => {
    const toggle = vi.spyOn(themeManager, 'toggle').mockImplementation(() => {});
    await open(false);
    const dark = screen.getByRole('menuitemcheckbox', { name: /frameleaf_dark_appearance/ });
    expect(dark.querySelector('.fl-switch')).not.toBeNull();
    await fireEvent.click(dark);
    expect(toggle).toHaveBeenCalledOnce();
    toggle.mockRestore();
  });

  it('asks for the whole screen on a plain click of Start frame mode, not a click that opens a new tab', async () => {
    const requestFullscreen = vi.fn(() => Promise.resolve());
    Object.assign(document.documentElement, { requestFullscreen });
    await open(false);
    const start = screen.getByRole('menuitem', { name: /frameleaf_frame_start/ });
    start.addEventListener('click', (event) => event.preventDefault());
    await fireEvent.click(start, { ctrlKey: true });
    expect(requestFullscreen).not.toHaveBeenCalled();
    await open(false);
    await fireEvent.click(screen.getByRole('menuitem', { name: /frameleaf_frame_start/ }));
    expect(requestFullscreen).toHaveBeenCalledOnce();
  });

  it('switches the 2.0 view and leads back to the classic look', async () => {
    vi.spyOn(look, 'isV2', 'get').mockReturnValue(true);
    const set = vi.spyOn(look, 'set').mockResolvedValue();
    await open(false);
    expect(screen.getByRole('menuitemradio', { name: 'frameleaf_look_everyday' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await fireEvent.click(screen.getByRole('menuitemradio', { name: 'frameleaf_look_advanced' }));
    expect(set).toHaveBeenLastCalledWith({ view: 'advanced' });
    await open(false);
    await fireEvent.click(screen.getByRole('menuitem', { name: 'frameleaf_look_use_classic' }));
    expect(set).toHaveBeenLastCalledWith({ design: 'classic' });
    vi.restoreAllMocks();
  });

  it('leads from the classic look to 2.0', async () => {
    const set = vi.spyOn(look, 'set').mockResolvedValue();
    await open(false);
    await fireEvent.click(screen.getByRole('menuitem', { name: 'frameleaf_look_try_v2' }));
    expect(set).toHaveBeenLastCalledWith({ design: 'v2' });
    vi.restoreAllMocks();
  });

  it('draws Sign out as the danger item', async () => {
    await open(false);
    expect(screen.getByRole('menuitem', { name: 'sign_out' })).toHaveClass('danger');
  });

  it('skips the loading Locked control when wrapping focus and restores the trigger on Escape', async () => {
    render(AccountMenu, { isElevated: false, isSessionLoading: true, onUnlock: vi.fn(), onLock: vi.fn() });
    const trigger = screen.getAllByRole('button')[0];
    trigger.focus();
    await fireEvent.click(trigger);
    expect(screen.getByRole('menuitemcheckbox', { name: /frameleaf_locked_content/ })).toBeDisabled();

    const first = screen.getAllByRole('menuitem')[0];
    const last = screen.getByRole('menuitem', { name: 'sign_out' });
    first.focus();
    await fireEvent.keyDown(first, { key: 'ArrowUp' });
    expect(last).toHaveFocus();
    await fireEvent.keyDown(last, { key: 'ArrowDown' });
    expect(first).toHaveFocus();
    await fireEvent.keyDown(first, { key: 'End' });
    expect(last).toHaveFocus();
    await fireEvent.keyDown(last, { key: 'Home' });
    expect(first).toHaveFocus();
    await fireEvent.keyDown(first, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it('offers "Set up your account" to members only; administrators go through first-run setup (SHELL-P5)', async () => {
    await open(false);
    expect(screen.queryByRole('menuitem', { name: 'frameleaf_setup_tool_title' })).toBeNull();
    cleanup();

    authManager.setUser(userAdminFactory.build({ isAdmin: false }));
    await open(false);
    expect(screen.getByRole('menuitem', { name: 'frameleaf_setup_tool_title' })).toHaveAttribute(
      'href',
      '/auth/onboarding',
    );
  });

  it('marks a supporter on the avatar and thanks them in the support entry', async () => {
    const show = async (purchased: boolean, showSupportBadge: boolean) => {
      cleanup();
      authManager.isPurchased = purchased;
      authManager.setPreferences(preferencesFactory.build({ purchase: { showSupportBadge, hideBuyButtonUntil: '' } }));
      await open(false);
    };

    await show(false, true);
    expect(screen.queryByTestId('supporter-mark')).toBeNull();
    expect(screen.getByRole('menuitem', { name: /^buy frameleaf_account_menu_support_hint$/ })).toBeInTheDocument();

    // The key is there but the person hid the badge: no mark, still thanked.
    await show(true, false);
    expect(screen.queryByTestId('supporter-mark')).toBeNull();
    expect(screen.getByRole('menuitem', { name: /^frameleaf_support_thanks/ })).toHaveAttribute('href', '/buy');

    await show(true, true);
    expect(screen.getByTestId('supporter-mark')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'frameleaf_account_menu_for_supporter' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /frameleaf_account_menu_support_hint_supporter/ })).toBeInTheDocument();
  });

  it('offers Support Frameleaf and, for an administrator, the Frameleaf Cloud link state and AI credit (FL-157)', async () => {
    sdkMock.getCloudStatus.mockResolvedValue({
      state: CloudLinkState.Linked,
      account: { id: 'a', label: 'owner@example.test' },
    } as never);
    sdkMock.getCloudMlStatus.mockResolvedValue({ wallet: { availableUsd: 18.42 } } as never);
    await open(false);

    expect(screen.getByRole('menuitem', { name: /buy/ })).toHaveAttribute('href', '/buy');
    const cloud = screen.getByRole('menuitem', { name: /frameleaf_settings_area_cloud/ });
    expect(cloud.getAttribute('href')).toContain('area=cloud');
    await waitFor(() => expect(cloud).toHaveTextContent('$18.42'));
  });

  it('says the link ended when Frameleaf Cloud ended it, as the Cloud settings do, not "Not linked"', async () => {
    sdkMock.getCloudStatus.mockResolvedValue({ state: CloudLinkState.Revoked, account: null } as never);
    await open(false);
    const cloud = screen.getByRole('menuitem', { name: /frameleaf_settings_area_cloud/ });
    await waitFor(() => expect(cloud).toHaveTextContent('frameleaf_cloud_status_revoked'));
    expect(cloud).not.toHaveTextContent('frameleaf_account_menu_cloud_not_linked');
  });
});
