import { initialNativeRecipe } from '$lib/frameleaf/native-develop';
import { DevelopPreviewLoader } from '$lib/frameleaf/raw-develop-preview.svelte';

const api = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('$lib/frameleaf/develop-api', () => ({ PREVIEW_DEBOUNCE_MS: 350, requestDevelopPreview: api.request }));

describe('DevelopPreviewLoader', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    api.request.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it('offers a quick preview from the moment a slider moves until the exact one arrives', async () => {
    let finish!: (result: { url: string; revoke: () => void }) => void;
    api.request.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const loader = new DevelopPreviewLoader();
    const recipe = initialNativeRecipe();

    loader.request('a', recipe, 1280);
    // nothing of this photo is on screen yet to adjust
    expect(loader.quick).toBeNull();
    await vi.advanceTimersByTimeAsync(350);
    finish({ url: 'blob:first', revoke: () => {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(loader.url).toBe('blob:first');
    expect(loader.quick).toBeNull();

    loader.request('a', { ...recipe, exposureEV: recipe.exposureEV + 1 }, 1280);
    // before the wait and the request: the first frame after the slider moved
    expect(api.request).toHaveBeenCalledTimes(1);
    expect(loader.quick).toEqual({ gain: 2, saturation: 1 });
    await vi.advanceTimersByTimeAsync(350);
    finish({ url: 'blob:second', revoke: () => {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(loader.url).toBe('blob:second');
    expect(loader.quick).toBeNull();

    // another photo's preview is never adjusted to stand in for this one
    loader.request('b', { ...recipe, exposureEV: recipe.exposureEV + 2 }, 1280);
    expect(loader.quick).toBeNull();
    loader.dispose();
  });

  it('stops standing in when the exact preview fails', async () => {
    const loader = new DevelopPreviewLoader();
    const recipe = initialNativeRecipe();
    api.request.mockResolvedValueOnce({ url: 'blob:first', revoke: () => {} });
    loader.request('a', recipe, 1280);
    await vi.advanceTimersByTimeAsync(350);

    api.request.mockRejectedValueOnce(new Error('render failed'));
    loader.request('a', { ...recipe, exposureEV: recipe.exposureEV + 1 }, 1280);
    expect(loader.quick).not.toBeNull();
    await vi.advanceTimersByTimeAsync(350);
    expect(loader.error).toBeInstanceOf(Error);
    expect(loader.quick).toBeNull();
    loader.dispose();
  });
});
