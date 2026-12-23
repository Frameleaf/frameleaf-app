import { render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_HTTPS_GUIDE, switchToLocalHttps } from '$lib/frameleaf/local-https';
import en from '../../../../../i18n/en.json';
import LocalHttpsSwitch from './LocalHttpsSwitch.svelte';

const LOCAL = { suffix: 'u225vlzhsdlhwh4l.frameleaf.net', port: 2443 };

const config = vi.hoisted(() => ({ value: { frameleaf: { localHttps: null as unknown } } }));
vi.mock('$lib/managers/server-config-manager.svelte', () => ({ serverConfigManager: config }));
vi.mock('$lib/frameleaf/local-https', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/local-https')>()),
  switchToLocalHttps: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  addMessages('dev', en);
  config.value.frameleaf.localHttps = LOCAL;
});

describe('LocalHttpsSwitch (FL-2371)', () => {
  it('tries the secure address the server published, once, as the page opens', async () => {
    vi.mocked(switchToLocalHttps).mockResolvedValue('switched');
    render(LocalHttpsSwitch);
    await waitFor(() => expect(switchToLocalHttps).toHaveBeenCalledTimes(1));
    expect(switchToLocalHttps).toHaveBeenCalledWith(LOCAL);
    expect(screen.queryByTestId('local-https-unreachable')).not.toBeInTheDocument();
  });

  it('says nothing where there is nothing to move to', async () => {
    config.value.frameleaf.localHttps = null;
    vi.mocked(switchToLocalHttps).mockResolvedValue('stay');
    const { container } = render(LocalHttpsSwitch);
    await waitFor(() => expect(switchToLocalHttps).toHaveBeenCalledWith(null));
    expect(container.textContent?.trim()).toBe('');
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
});
