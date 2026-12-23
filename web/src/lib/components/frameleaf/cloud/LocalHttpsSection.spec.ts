import { LocalHttpsState, type LocalHttpsStatusResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { LOCAL_HTTPS_GUIDE } from '$lib/frameleaf/local-https';
import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
import { deferredPromise } from '@test-data/deferred';
import en from '../../../../../../i18n/en.json';
import LocalHttpsSection from './LocalHttpsSection.svelte';

vi.mock('$lib/managers/server-config-manager.svelte', () => ({
  serverConfigManager: { loadServerConfig: vi.fn().mockResolvedValue(undefined) },
}));

const SUFFIX = 'u225vlzhsdlhwh4l.frameleaf.net';
const OFF = { enabled: false, status: LocalHttpsState.Off, suffix: null, addresses: [], certificateExpiresAt: null };

/** `GET admin/cloud/local-https` (FL-2371). */
const local = (overrides: Partial<LocalHttpsStatusResponseDto> = {}): LocalHttpsStatusResponseDto => ({
  available: true,
  enabled: true,
  status: LocalHttpsState.Ready,
  reason: null,
  suffix: SUFFIX,
  port: 2443,
  addresses: ['192.168.1.10'],
  certificateExpiresAt: '2027-02-01T00:00:00.000Z',
  retryAt: null,
  ...overrides,
});

const toggle = () => screen.getByRole('switch', { name: en.frameleaf_local_https_title });

beforeEach(() => {
  vi.clearAllMocks();
  addMessages('dev', en);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('LocalHttpsSection (FL-2371)', () => {
  it('shows the switch on, that it works, the secure address and when the certificate runs out', async () => {
    sdkMock.getLocalHttps.mockResolvedValue(local());
    render(LocalHttpsSection);

    expect(await screen.findByText(en.frameleaf_local_https_status_ready)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: en.frameleaf_local_https_title })).toBeInTheDocument();
    expect(toggle()).toBeChecked();
    // this page is not at a home address, so the address is the server's own
    expect(screen.getByText(`https://192-168-1-10.${SUFFIX}:2443`)).toBeInTheDocument();
    expect(screen.getByText(en.frameleaf_local_https_expires)).toBeInTheDocument();
    expect(screen.getByText(/2027/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: en.frameleaf_local_https_unreachable_link })).toHaveAttribute(
      'href',
      LOCAL_HTTPS_GUIDE,
    );
    expect(screen.queryByText(en.frameleaf_local_https_waiting)).not.toBeInTheDocument();
  });

  it('explains the wait, and when the server asks again, while Frameleaf Cloud has it in line', async () => {
    sdkMock.getLocalHttps.mockResolvedValue(
      local({
        status: LocalHttpsState.Waiting,
        suffix: null,
        addresses: [],
        certificateExpiresAt: null,
        retryAt: '2026-12-24T09:00:00.000Z',
      }),
    );
    render(LocalHttpsSection);

    expect(await screen.findByText(en.frameleaf_local_https_waiting)).toBeInTheDocument();
    expect(en.frameleaf_local_https_waiting).toBe(
      'Frameleaf issues a limited number of new certificates each week. This server is in line and will try again on its own.',
    );
    expect(screen.getByText(en.frameleaf_local_https_status_waiting)).toBeInTheDocument();
    expect(screen.getByText(/^Next try: .*2026/)).toBeInTheDocument();
    expect(screen.queryByText(/^https:/)).not.toBeInTheDocument();
  });

  it('says why in the server’s words when it is not working', async () => {
    sdkMock.getLocalHttps.mockResolvedValue(
      local({ status: LocalHttpsState.Error, reason: 'This server’s home address is not known.' }),
    );
    render(LocalHttpsSection);
    expect(await screen.findByText('This server’s home address is not known.')).toBeInTheDocument();
    expect(screen.getByText(en.frameleaf_local_https_status_error)).toBeInTheDocument();
  });

  it('turns off, then on again, with nothing but the switch', async () => {
    sdkMock.getLocalHttps.mockResolvedValue(local());
    sdkMock.updateLocalHttps.mockResolvedValueOnce(
      local({ enabled: false, status: LocalHttpsState.Off, suffix: null, addresses: [], certificateExpiresAt: null }),
    );
    render(LocalHttpsSection);
    await screen.findByText(en.frameleaf_local_https_status_ready);

    await fireEvent.click(toggle());
    await waitFor(() =>
      expect(sdkMock.updateLocalHttps).toHaveBeenCalledWith({ localHttpsUpdateDto: { enabled: false } }),
    );
    await waitFor(() => expect(toggle()).not.toBeChecked());
    // off: no status strip, only the switch
    expect(screen.queryByText(en.frameleaf_local_https_address)).not.toBeInTheDocument();

    sdkMock.updateLocalHttps.mockResolvedValueOnce(local({ status: LocalHttpsState.Issuing, suffix: SUFFIX }));
    await fireEvent.click(toggle());
    await waitFor(() =>
      expect(sdkMock.updateLocalHttps).toHaveBeenLastCalledWith({ localHttpsUpdateDto: { enabled: true } }),
    );
    expect(await screen.findByText(en.frameleaf_local_https_status_issuing)).toBeInTheDocument();
  });

  it('keeps the switch as it was and says so when the change is refused', async () => {
    sdkMock.getLocalHttps.mockResolvedValue(local());
    sdkMock.updateLocalHttps.mockRejectedValueOnce(new Error('refused'));
    render(LocalHttpsSection);
    await screen.findByText(en.frameleaf_local_https_status_ready);
    await fireEvent.click(toggle());
    expect(await screen.findByRole('status')).toBeInTheDocument();
    expect(toggle()).toBeChecked();
  });

  it('asks again while the certificate is on its way, and stops once it works', async () => {
    vi.useFakeTimers();
    sdkMock.getLocalHttps
      .mockResolvedValueOnce(local({ status: LocalHttpsState.Issuing, certificateExpiresAt: null }))
      .mockResolvedValue(local());
    render(LocalHttpsSection);
    await vi.advanceTimersByTimeAsync(0);
    expect(sdkMock.getLocalHttps).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(sdkMock.getLocalHttps).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sdkMock.getLocalHttps).toHaveBeenCalledTimes(2);
  });

  it('keeps what a save answered when a read asked before it lands afterwards', async () => {
    vi.useFakeTimers();
    const slow = deferredPromise<LocalHttpsStatusResponseDto>();
    sdkMock.getLocalHttps
      .mockResolvedValueOnce(local({ status: LocalHttpsState.Issuing, certificateExpiresAt: null }))
      .mockReturnValueOnce(slow.promise);
    sdkMock.updateLocalHttps.mockResolvedValueOnce(local(OFF));
    render(LocalHttpsSection);
    await vi.advanceTimersByTimeAsync(0);
    // the refresh is on its way when the switch is turned off
    await vi.advanceTimersByTimeAsync(5000);
    expect(sdkMock.getLocalHttps).toHaveBeenCalledTimes(2);
    await fireEvent.click(toggle());
    await vi.advanceTimersByTimeAsync(0);
    expect(toggle()).not.toBeChecked();

    // the older read answers "on": it is not used
    slow.resolve(local());
    await vi.advanceTimersByTimeAsync(0);
    expect(toggle()).not.toBeChecked();
    expect(screen.queryByText(en.frameleaf_local_https_status_ready)).not.toBeInTheDocument();
  });

  it('keeps a refused save on screen when an older read succeeds, and clears a failed read with the next one', async () => {
    vi.useFakeTimers();
    const slow = deferredPromise<LocalHttpsStatusResponseDto>();
    sdkMock.getLocalHttps
      .mockResolvedValueOnce(local({ status: LocalHttpsState.Issuing, certificateExpiresAt: null }))
      .mockReturnValueOnce(slow.promise)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(local({ status: LocalHttpsState.Issuing, certificateExpiresAt: null }));
    sdkMock.updateLocalHttps.mockRejectedValueOnce(new Error('refused'));
    render(LocalHttpsSection);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(5000);
    await fireEvent.click(toggle());
    await vi.advanceTimersByTimeAsync(0);
    expect(screen.getByRole('status')).toBeInTheDocument();
    slow.resolve(local({ status: LocalHttpsState.Issuing, certificateExpiresAt: null }));
    await vi.advanceTimersByTimeAsync(0);
    expect(screen.getByRole('status')).toBeInTheDocument();

    // the next read fails too, and the one after it succeeds: only then is the message gone
    await vi.advanceTimersByTimeAsync(5000);
    expect(screen.getByRole('status')).toBeInTheDocument();
    await vi.advanceTimersByTimeAsync(5000);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it.each([
    ['Off just after it was turned on', { status: LocalHttpsState.Off, suffix: null, certificateExpiresAt: null }],
    ['waiting in line', { status: LocalHttpsState.Waiting, suffix: null, certificateExpiresAt: null }],
    ['an error that may clear', { status: LocalHttpsState.Error, reason: 'Not yet.' }],
  ])('asks again while it is on and not working: %s', async (_case, state) => {
    vi.useFakeTimers();
    sdkMock.getLocalHttps.mockResolvedValueOnce(local(state)).mockResolvedValue(local());
    render(LocalHttpsSection);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(sdkMock.getLocalHttps).toHaveBeenCalledTimes(2);
    expect(screen.getByText(en.frameleaf_local_https_status_ready)).toBeInTheDocument();
  });

  it('tries the first read again when it fails, and leaves a switched-off server alone', async () => {
    vi.useFakeTimers();
    sdkMock.getLocalHttps.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(local(OFF));
    render(LocalHttpsSection);
    await vi.advanceTimersByTimeAsync(0);
    expect(screen.getByRole('status')).toBeInTheDocument();
    await vi.advanceTimersByTimeAsync(5000);
    expect(sdkMock.getLocalHttps).toHaveBeenCalledTimes(2);
    expect(toggle()).not.toBeChecked();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sdkMock.getLocalHttps).toHaveBeenCalledTimes(2);
  });

  it.each([
    // [case, where this page is, what the server answers at, the address shown]
    [
      'the address this page is at, when the server answers there',
      '192.168.1.20',
      ['192.168.1.10', '192.168.1.20'],
      '192-168-1-20',
    ],
    [
      'an address the server answers at, when this page is at another',
      '192.168.50.4',
      ['192.168.1.10'],
      '192-168-1-10',
    ],
    [
      'https and the reported port, from a secure name opened plainly',
      `192-168-1-20.${SUFFIX}`,
      ['192.168.1.10', '192.168.1.20'],
      '192-168-1-20',
    ],
    [
      'an address the server answers at, from a name it no longer answers',
      `10-0-0-9.${SUFFIX}`,
      ['192.168.1.10'],
      '192-168-1-10',
    ],
  ])('shows %s', async (_case, hostname, addresses, name) => {
    vi.stubGlobal('location', { hostname, origin: `http://${hostname}:2283`, protocol: 'http:' });
    sdkMock.getLocalHttps.mockResolvedValue(local({ addresses }));
    render(LocalHttpsSection);
    expect(await screen.findByText(`https://${name}.${SUFFIX}:2443`)).toBeInTheDocument();
    expect(screen.queryByText(/^http:/)).not.toBeInTheDocument();
  });

  it('tells the rest of the app when the address starts or stops working, and not on every read', async () => {
    vi.useFakeTimers();
    sdkMock.getLocalHttps
      .mockResolvedValueOnce(local({ status: LocalHttpsState.Issuing, certificateExpiresAt: null }))
      .mockResolvedValueOnce(local({ status: LocalHttpsState.Issuing, certificateExpiresAt: null }))
      .mockResolvedValue(local());
    sdkMock.updateLocalHttps.mockResolvedValueOnce(local(OFF));
    render(LocalHttpsSection);
    await vi.advanceTimersByTimeAsync(0);
    // the first answer is news; the same answer again is not
    expect(serverConfigManager.loadServerConfig).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(serverConfigManager.loadServerConfig).toHaveBeenCalledTimes(1);
    // it became ready
    await vi.advanceTimersByTimeAsync(5000);
    expect(serverConfigManager.loadServerConfig).toHaveBeenCalledTimes(2);
    // it was turned off
    await fireEvent.click(toggle());
    await vi.advanceTimersByTimeAsync(0);
    expect(serverConfigManager.loadServerConfig).toHaveBeenCalledTimes(3);
  });

  it('says there is no secure address on a server that names no Frameleaf Cloud', async () => {
    sdkMock.getLocalHttps.mockResolvedValue(
      local({ available: false, status: LocalHttpsState.Off, suffix: null, addresses: [], certificateExpiresAt: null }),
    );
    render(LocalHttpsSection);
    expect(await screen.findByText(en.frameleaf_local_https_unavailable)).toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });
});
