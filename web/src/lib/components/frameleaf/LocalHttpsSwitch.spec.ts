import { render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_HTTPS_GUIDE, localHttpsTarget, switchToLocalHttps } from '$lib/frameleaf/local-https';
import { deferredPromise } from '@test-data/deferred';
import en from '../../../../../i18n/en.json';
import LocalHttpsSwitch from './LocalHttpsSwitch.svelte';

const LOCAL = { suffix: 'u225vlzhsdlhwh4l.frameleaf.net', port: 2443 };
const SECURE = 'https://192-168-1-10.u225vlzhsdlhwh4l.frameleaf.net:2443';

const config = vi.hoisted(() => ({ value: { frameleaf: { localHttps: null as unknown } } }));
vi.mock('$lib/managers/server-config-manager.svelte', () => ({ serverConfigManager: config }));
vi.mock('$lib/frameleaf/local-https', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/local-https')>()),
  // where this page would move to: the spec's page is not at a home address, so it is told
  localHttpsTarget: vi.fn(),
  switchToLocalHttps: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  addMessages('dev', en);
  config.value.frameleaf.localHttps = LOCAL;
  vi.mocked(localHttpsTarget).mockReturnValue(SECURE);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('LocalHttpsSwitch (FL-2371)', () => {
  it('tries the secure address the server published, once, as the page opens', async () => {
    vi.mocked(switchToLocalHttps).mockResolvedValue('switched');
    render(LocalHttpsSwitch);
    await waitFor(() => expect(switchToLocalHttps).toHaveBeenCalledTimes(1));
    expect(switchToLocalHttps).toHaveBeenCalledWith(LOCAL, { signal: expect.any(AbortSignal) });
    expect(screen.queryByTestId('local-https-unreachable')).not.toBeInTheDocument();
  });

  it('asks nothing, holds nothing and says nothing where there is nowhere to move to', async () => {
    vi.mocked(localHttpsTarget).mockReturnValue(null);
    const onPending = vi.fn();
    const { container } = render(LocalHttpsSwitch, { onPending });
    await waitFor(() => expect(localHttpsTarget).toHaveBeenCalledWith(LOCAL));
    expect(switchToLocalHttps).not.toHaveBeenCalled();
    expect(onPending).not.toHaveBeenCalled();
    expect(container.textContent?.trim()).toBe('');
  });

  it('stays where it is when the page keeps something for this address alone', async () => {
    const onPending = vi.fn();
    render(LocalHttpsSwitch, { skip: true, onPending });
    await Promise.resolve();
    expect(localHttpsTarget).not.toHaveBeenCalled();
    expect(switchToLocalHttps).not.toHaveBeenCalled();
    expect(onPending).not.toHaveBeenCalled();
  });

  it('stays and says so in one line, with the guide, when the secure address cannot be reached', async () => {
    vi.mocked(switchToLocalHttps).mockResolvedValue('unreachable');
    render(LocalHttpsSwitch);
    const note = await screen.findByTestId('local-https-unreachable');
    expect(note).toHaveTextContent(en.frameleaf_local_https_unreachable);
    const guide = screen.getByRole('link', { name: en.frameleaf_local_https_unreachable_link });
    expect(guide).toHaveAttribute('href', LOCAL_HTTPS_GUIDE);
    expect(guide).toHaveAttribute('rel', 'noreferrer');
  });

  it('holds the page while it checks, says so to a screen reader, and lets go when the address does not answer', async () => {
    const answer = deferredPromise<'unreachable'>();
    vi.mocked(switchToLocalHttps).mockReturnValue(answer.promise);
    const onPending = vi.fn();
    render(LocalHttpsSwitch, { onPending });
    await waitFor(() => expect(onPending).toHaveBeenLastCalledWith(true));
    expect(screen.getByRole('status')).toHaveTextContent(en.frameleaf_local_https_checking);

    answer.resolve('unreachable');
    await waitFor(() => expect(onPending).toHaveBeenLastCalledWith(false));
    expect(onPending).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('never leaves the page held when the check itself fails', async () => {
    vi.mocked(switchToLocalHttps).mockRejectedValue(new Error('broken'));
    const onPending = vi.fn();
    render(LocalHttpsSwitch, { onPending });
    await waitFor(() => expect(onPending).toHaveBeenLastCalledWith(false));
    expect(onPending.mock.calls).toEqual([[true], [false]]);
    expect(screen.queryByTestId('local-https-unreachable')).not.toBeInTheDocument();

    // nor when the server's settings cannot be read at all
    onPending.mockClear();
    vi.mocked(localHttpsTarget).mockImplementation(() => {
      throw new Error('not loaded');
    });
    render(LocalHttpsSwitch, { onPending });
    await Promise.resolve();
    expect(onPending.mock.calls.filter(([pending]) => pending)).toEqual([]);
  });

  it('keeps the page held while it leaves, and lets go by itself should it never leave', async () => {
    vi.useFakeTimers();
    vi.mocked(switchToLocalHttps).mockResolvedValue('switched');
    const onPending = vi.fn();
    render(LocalHttpsSwitch, { onPending });
    await vi.advanceTimersByTimeAsync(0);
    expect(onPending.mock.calls).toEqual([[true]]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(onPending.mock.calls).toEqual([[true], [false]]);
  });

  it('stops the check and lets go when the page is left before the answer', async () => {
    const answer = deferredPromise<'switched'>();
    vi.mocked(switchToLocalHttps).mockReturnValue(answer.promise);
    const onPending = vi.fn();
    const { unmount } = render(LocalHttpsSwitch, { onPending });
    await waitFor(() => expect(switchToLocalHttps).toHaveBeenCalledTimes(1));
    const { signal } = vi.mocked(switchToLocalHttps).mock.calls[0][1]!;
    expect(signal!.aborted).toBe(false);
    unmount();
    expect(signal!.aborted).toBe(true);
    expect(onPending).toHaveBeenLastCalledWith(false);
  });
});
