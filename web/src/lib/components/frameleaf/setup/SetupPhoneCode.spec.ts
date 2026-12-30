import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '$i18n/en.json';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import SetupPhoneCode from '$lib/components/frameleaf/setup/SetupPhoneCode.svelte';
import { copyToClipboard } from '$lib/utils';

vi.mock('$lib/utils', async (importOriginal) => {
  const original = await importOriginal<typeof import('$lib/utils')>();
  return {
    ...original,
    copyToClipboard: vi.fn().mockResolvedValue(true),
  };
});

describe('SetupPhoneCode (FL-2383)', () => {
  beforeAll(() => {
    addMessages('dev', en);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('requests a one-time phone code on mount and renders the QR code and copy action', async () => {
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    sdkMock.createPhoneSignInCode.mockResolvedValue({
      code: 'abc123',
      expiresAt,
      expiresInSeconds: 600,
      serverUrl: 'https://photos.example.com',
      url: 'https://frameleaf.app/get#server=https%3A%2F%2Fphotos.example.com&code=abc123',
    });

    render(SetupPhoneCode);

    expect(await screen.findByRole('img', { name: 'Code for the Frameleaf phone app' })).toBeInTheDocument();
    expect(sdkMock.createPhoneSignInCode).toHaveBeenCalledTimes(1);

    const copyBtn = screen.getByRole('button', { name: 'Copy link' });
    await fireEvent.click(copyBtn);
    expect(copyToClipboard).toHaveBeenCalledWith(
      'https://frameleaf.app/get#server=https%3A%2F%2Fphotos.example.com&code=abc123',
    );
    expect(screen.getByRole('button', { name: 'Link copied' })).toBeInTheDocument();
  });

  it('marks the code expired after 10 minutes and lets the user make a new one', async () => {
    const firstExpiry = new Date(Date.now() + 60_000).toISOString();
    const secondExpiry = new Date(Date.now() + 10 * 60_000).toISOString();

    sdkMock.createPhoneSignInCode
      .mockResolvedValueOnce({
        code: 'first-code',
        expiresAt: firstExpiry,
        expiresInSeconds: 60,
        serverUrl: 'https://photos.example.com',
        url: 'https://frameleaf.app/get#server=https%3A%2F%2Fphotos.example.com&code=first-code',
      })
      .mockResolvedValueOnce({
        code: 'second-code',
        expiresAt: secondExpiry,
        expiresInSeconds: 600,
        serverUrl: 'https://photos.example.com',
        url: 'https://frameleaf.app/get#server=https%3A%2F%2Fphotos.example.com&code=second-code',
      });

    render(SetupPhoneCode);
    expect(await screen.findByRole('img', { name: 'Code for the Frameleaf phone app' })).toBeInTheDocument();

    await vi.advanceTimersByTimeAsync(61_000);

    await waitFor(() => {
      expect(screen.getByText('This code has expired. Make a new one to sign in on your phone.')).toBeInTheDocument();
    });
    expect(screen.queryByRole('img', { name: 'Code for the Frameleaf phone app' })).toBeNull();

    await fireEvent.click(screen.getByRole('button', { name: 'New code' }));

    expect(await screen.findByRole('img', { name: 'Code for the Frameleaf phone app' })).toBeInTheDocument();
    expect(sdkMock.createPhoneSignInCode).toHaveBeenCalledTimes(2);
  });

  it('shows an error message when creating a code fails and retries on New code', async () => {
    sdkMock.createPhoneSignInCode.mockRejectedValueOnce(new Error('Network unavailable')).mockResolvedValueOnce({
      code: 'retry-code',
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      expiresInSeconds: 600,
      serverUrl: 'https://photos.example.com',
      url: 'https://frameleaf.app/get#server=https%3A%2F%2Fphotos.example.com&code=retry-code',
    });

    render(SetupPhoneCode);

    expect(await screen.findByRole('alert')).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: 'New code' }));
    expect(await screen.findByRole('img', { name: 'Code for the Frameleaf phone app' })).toBeInTheDocument();
  });

  it('keeps the Copy link label when copying to the clipboard fails', async () => {
    vi.mocked(copyToClipboard).mockResolvedValueOnce(false);
    sdkMock.createPhoneSignInCode.mockResolvedValue({
      code: 'abc123',
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      expiresInSeconds: 600,
      serverUrl: 'https://photos.example.com',
      url: 'https://frameleaf.app/get#server=https%3A%2F%2Fphotos.example.com&code=abc123',
    });

    render(SetupPhoneCode);
    expect(await screen.findByRole('img', { name: 'Code for the Frameleaf phone app' })).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Link copied' })).toBeNull();
  });
});
