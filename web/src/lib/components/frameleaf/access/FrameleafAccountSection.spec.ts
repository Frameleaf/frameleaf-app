import { AccountKind } from '@frameleaf/sdk';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import FrameleafAccountSection from './FrameleafAccountSection.svelte';

const confirm = vi.hoisted(() => ({ answer: true }));
vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf: vi.fn(() => Promise.resolve(confirm.answer)) }));

describe('FrameleafAccountSection (FL-158)', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
  });

  beforeEach(() => {
    vi.clearAllMocks();
    confirm.answer = true;
    localStorage.clear();
  });

  it('says the server is not linked yet and offers nothing to link', async () => {
    sdkMock.getFrameleafAccountLink.mockResolvedValue({
      available: false,
      linked: false,
      email: null,
      linkedAt: null,
      lastSignInAt: null,
    });
    render(FrameleafAccountSection);
    expect(await screen.findByText(/has not linked this server to Frameleaf yet/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in with Frameleaf' })).toBeDisabled();
  });

  it('leaves for Frameleaf to link, returning to /link', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...location, assign, origin: 'https://photos.example.test' });
    sdkMock.getFrameleafAccountLink.mockResolvedValue({
      available: true,
      linked: false,
      email: null,
      linkedAt: null,
      lastSignInAt: null,
    });
    sdkMock.startFrameleafSignIn.mockResolvedValue({ url: 'https://id.frameleaf.cloud.test/auth?state=s1' });
    render(FrameleafAccountSection);

    await fireEvent.click(await screen.findByRole('button', { name: 'Sign in with Frameleaf' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://id.frameleaf.cloud.test/auth?state=s1'));
    expect(sdkMock.startFrameleafSignIn).toHaveBeenCalledWith({
      oAuthConfigDto: { redirectUri: 'https://photos.example.test/link' },
    });
    vi.unstubAllGlobals();
  });

  it('shows the linked account and unlinks after confirmation', async () => {
    sdkMock.getFrameleafAccountLink.mockResolvedValueOnce({
      available: true,
      linked: true,
      email: 'me@example.test',
      linkedAt: '2026-09-20T10:00:00.000Z',
      lastSignInAt: null,
    });
    sdkMock.getFrameleafAccountLink.mockResolvedValue({
      available: true,
      linked: false,
      email: null,
      linkedAt: null,
      lastSignInAt: null,
    });
    sdkMock.unlinkFrameleafAccount.mockResolvedValue(undefined as never);
    render(FrameleafAccountSection);

    expect(await screen.findByText(/Linked to me@example.test since/)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Unlink' }));
    await waitFor(() => expect(sdkMock.unlinkFrameleafAccount).toHaveBeenCalled());
    expect(await screen.findByRole('button', { name: 'Sign in with Frameleaf' })).toBeEnabled();
  });

  it('keeps the link when the confirmation is cancelled', async () => {
    confirm.answer = false;
    sdkMock.getFrameleafAccountLink.mockResolvedValue({
      available: true,
      linked: true,
      email: 'me@example.test',
      linkedAt: '2026-09-20T10:00:00.000Z',
      lastSignInAt: null,
    });
    render(FrameleafAccountSection);
    await fireEvent.click(await screen.findByRole('button', { name: 'Unlink' }));
    expect(sdkMock.unlinkFrameleafAccount).not.toHaveBeenCalled();
  });

  it('leaves loading when the check fails and offers to try again', async () => {
    sdkMock.getFrameleafAccountLink.mockRejectedValueOnce(new Error('down'));
    sdkMock.getFrameleafAccountLink.mockResolvedValue({
      available: false,
      linked: false,
      email: null,
      linkedAt: null,
      lastSignInAt: null,
    });
    render(FrameleafAccountSection);
    expect(await screen.findByText('Your Frameleaf account could not be checked right now.')).toBeInTheDocument();
    expect(screen.queryByText(/Checking your Frameleaf account/)).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/has not linked this server to Frameleaf yet/)).toBeInTheDocument();
  });
  it('tells an administrator Frameleaf Cloud ended the server link, not that it is not linked yet (FL-2230)', async () => {
    authManager.setUser(userAdminFactory.build({ isAdmin: true }));
    sdkMock.getCloudStatus.mockResolvedValue({
      state: 'revoked',
      configured: true,
      revoked: { at: '2026-12-01T09:12:00.000Z', reason: '' },
    } as never);
    sdkMock.getFrameleafAccountLink.mockResolvedValue({
      available: false,
      linked: false,
      email: null,
      linkedAt: null,
      lastSignInAt: null,
    });
    render(FrameleafAccountSection, { view: 'page' });
    expect(await screen.findByRole('heading', { name: 'Frameleaf Cloud ended this link' })).toBeInTheDocument();
    expect(screen.queryByText('This server is not linked to Frameleaf yet')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Link again/ })).toBeInTheDocument();
    cleanup();
    authManager.reset();
  });

  it('shows a child account only a link made before, and only to unlink it (FL-2513)', async () => {
    authManager.setUser(userAdminFactory.build({ accountKind: AccountKind.Child }));
    authManager.setPreferences(preferencesFactory.build());
    const none = { available: true, linked: false, email: null, linkedAt: null, lastSignInAt: null };
    try {
      sdkMock.getFrameleafAccountLink.mockResolvedValue(none);
      const view = render(FrameleafAccountSection, { view: 'row' });
      await waitFor(() => expect(sdkMock.getFrameleafAccountLink).toHaveBeenCalled());
      await tick();
      expect(view.container.querySelector('button')).toBeNull();
      expect(view.container).toHaveTextContent('');
      view.unmount();

      sdkMock.getFrameleafAccountLink.mockResolvedValueOnce({
        ...none,
        linked: true,
        email: 'kid@example.test',
        linkedAt: '2026-09-20T10:00:00.000Z',
      });
      sdkMock.unlinkFrameleafAccount.mockResolvedValue(undefined as never);
      const { container } = render(FrameleafAccountSection, { view: 'row' });
      await waitFor(() => expect(container.querySelector('button')).not.toBeNull());
      const buttons = container.querySelectorAll('button');
      expect(buttons).toHaveLength(1);
      await fireEvent.click(buttons[0]);
      await waitFor(() => expect(sdkMock.unlinkFrameleafAccount).toHaveBeenCalled());
      await waitFor(() => expect(container.querySelector('button')).toBeNull());
    } finally {
      authManager.reset();
    }
  });
});
