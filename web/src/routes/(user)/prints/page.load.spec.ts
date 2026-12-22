import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
import { load } from './+page';

vi.mock('$lib/utils/auth', () => ({ authenticate: vi.fn() }));
vi.mock('$lib/utils/i18n', () => ({ getFormatter: vi.fn().mockResolvedValue((key: string) => key) }));

const open = () => load({ url: new URL('https://example.test/prints') } as never);

// FL-2341: opening /prints by address ran this load before the root layout had read the feature flags.
describe('the Prints & books page load', () => {
  beforeEach(() => vi.clearAllMocks());

  it('waits for the feature flags the root layout is still reading, then opens', async () => {
    let answer!: (value: never) => void;
    sdkMock.getServerFeatures.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)) as never);
    const layout = featureFlagsManager.init();

    const page = open();
    answer({ prints: true } as never);

    await expect(page).resolves.toEqual({ meta: { title: 'frameleaf_prints_title' } });
    await layout;
    expect(sdkMock.getServerFeatures).toHaveBeenCalledTimes(1);
  });
});
