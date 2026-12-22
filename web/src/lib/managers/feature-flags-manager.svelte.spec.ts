import { sdkMock } from '$lib/__mocks__/sdk.mock';

const flags = (supporter: boolean) => ({ supporter, map: true }) as never;

describe('feature flags manager', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it('reads the flags at start when nothing read them yet', async () => {
    sdkMock.getServerFeatures.mockResolvedValue(flags(false));
    const { featureFlagsManager } = await import('$lib/managers/feature-flags-manager.svelte');
    await featureFlagsManager.init();
    expect(sdkMock.getServerFeatures).toHaveBeenCalledTimes(1);
    expect(featureFlagsManager.value).toEqual(flags(false));
  });

  it('starts from the flags sign-in already read instead of asking again', async () => {
    const { featureFlagsManager } = await import('$lib/managers/feature-flags-manager.svelte');
    const { eventManager: events } = await import('$lib/managers/event-manager.svelte');
    events.emit('ServerFeaturesLoaded', flags(true));
    await featureFlagsManager.init();
    expect(sdkMock.getServerFeatures).not.toHaveBeenCalled();
    expect(featureFlagsManager.value).toEqual(flags(true));
  });

  it('keeps a refresh newer than the sign-in answer that arrives after it', async () => {
    sdkMock.getServerFeatures.mockResolvedValue(flags(false));
    const { featureFlagsManager } = await import('$lib/managers/feature-flags-manager.svelte');
    const { eventManager: events } = await import('$lib/managers/event-manager.svelte');
    events.emit('FrameleafCloudUpdate', { topic: 'link' });
    await vi.waitFor(() => expect(featureFlagsManager.value).toEqual(flags(false)));
    events.emit('ServerFeaturesLoaded', flags(true));
    expect(featureFlagsManager.value).toEqual(flags(false));
  });

  it('keeps an older answer when the newer refresh fails', async () => {
    let answer!: (value: never) => void;
    sdkMock.getServerFeatures
      .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)) as never)
      .mockRejectedValueOnce(new Error('offline'));
    const { featureFlagsManager } = await import('$lib/managers/feature-flags-manager.svelte');
    const older = featureFlagsManager.init();
    await expect(featureFlagsManager.init()).rejects.toThrow('offline');
    answer(flags(true));
    await older;
    expect(featureFlagsManager.value).toEqual(flags(true));
  });

  // FL-2341: a page load (Prints) runs alongside the root layout's, so it can ask before the flags are in.
  it('waits for the flags when a page asks before the layout has read them', async () => {
    let answer!: (value: never) => void;
    sdkMock.getServerFeatures.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)) as never);
    const { featureFlagsManager } = await import('$lib/managers/feature-flags-manager.svelte');
    const layout = featureFlagsManager.init();
    expect(() => featureFlagsManager.value).toThrow('Feature flags manager must be initialized first');
    const page = featureFlagsManager.ready();
    answer(flags(true));
    await expect(page).resolves.toEqual(flags(true));
    await layout;
    // the page waited for the layout's request rather than asking again
    expect(sdkMock.getServerFeatures).toHaveBeenCalledTimes(1);
  });

  it('reads the flags itself when a page asks before anything started reading them', async () => {
    sdkMock.getServerFeatures.mockResolvedValue(flags(false));
    const { featureFlagsManager } = await import('$lib/managers/feature-flags-manager.svelte');
    await expect(featureFlagsManager.ready()).resolves.toEqual(flags(false));
    await expect(featureFlagsManager.ready()).resolves.toEqual(flags(false));
    expect(sdkMock.getServerFeatures).toHaveBeenCalledTimes(1);
  });
});
