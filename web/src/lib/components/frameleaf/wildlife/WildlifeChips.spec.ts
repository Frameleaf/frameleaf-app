import { render, screen, waitFor } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import WildlifeChips from './WildlifeChips.svelte';

/** FL-1002 (prototype `TidySpecies.jsx` `WildlifeChips`): wildlife as chips in Explore and at the top of Pets. */
describe('WildlifeChips', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
  });

  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('is hidden while naming is off or nothing is named (an empty summary)', async () => {
    sdkMock.getWildlifeSummary.mockResolvedValue({ groups: [], species: [] });
    render(WildlifeChips, {});

    await waitFor(() => expect(sdkMock.getWildlifeSummary).toHaveBeenCalled());
    expect(screen.queryByTestId('wildlife-chips')).not.toBeInTheDocument();
  });

  it('lists the groups first with their counts, then each kind, each opening its photos', async () => {
    sdkMock.getWildlifeSummary.mockResolvedValue({
      groups: [
        { group: 'Mammals', count: 54 },
        { group: 'Birds', count: 29 },
      ],
      species: [
        { name: 'Elk', group: 'Mammals', count: 23 },
        { name: 'Great blue heron', group: 'Birds', count: 14 },
      ],
    });
    render(WildlifeChips, {});

    expect(await screen.findByRole('heading', { name: /Wildlife/ })).toBeInTheDocument();
    const links = screen.getAllByRole('link');
    expect(links.map((link) => link.textContent?.replaceAll(/\s+/g, ' ').trim())).toEqual([
      'Mammals 54',
      'Birds 29',
      'Elk 23',
      'Great blue heron 14',
    ]);
    expect(links[0]).toHaveAttribute('href', '/wildlife?group=Mammals');
    expect(links[2]).toHaveAttribute('href', '/wildlife?name=Elk');
  });

  it('is titled "Birds and wildlife" on Pets', async () => {
    sdkMock.getWildlifeSummary.mockResolvedValue({
      groups: [{ group: 'Birds', count: 2 }],
      species: [{ name: 'Canada jay', group: 'Birds', count: 2 }],
    });
    render(WildlifeChips, { placement: 'pets' });

    expect(await screen.findByRole('heading', { name: /Birds and wildlife/ })).toBeInTheDocument();
  });
});
