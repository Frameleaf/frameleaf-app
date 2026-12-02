/**
 * Server previews for the RAW develop editor (FL-420). Every slider change asks the server to develop
 * the recipe at preview size (`POST /assets/:id/develop/preview`), debounced and cancellable; the last
 * good preview stays on screen while the next one renders. Recent previews are kept, so holding the
 * original, undoing or going back to a photo shows them again at once. While a render is in flight,
 * `quick` says how the browser can adjust the preview on screen to stand in for it (FL-1890).
 */
import { PREVIEW_DEBOUNCE_MS, requestDevelopPreview } from '$lib/frameleaf/develop-api';
import type { NativeRecipe } from '$lib/frameleaf/native-develop';
import { quickPreview } from '$lib/frameleaf/raw-develop';

const CACHE_SIZE = 16;

export class DevelopPreviewLoader {
  /** The preview on screen, and the request it answers. */
  url = $state<string | null>(null);
  key = $state<string | null>(null);
  busy = $state(false);
  error = $state<unknown>(null);

  /** The recipes of the preview on screen and of the one being rendered, for the same photo. */
  #shown = $state.raw<{ assetId: string; recipe: NativeRecipe } | null>(null);
  #wantedRecipe = $state.raw<{ assetId: string; recipe: NativeRecipe } | null>(null);
  /** How to adjust the preview on screen until the exact one arrives; null when it should just wait. */
  quick = $derived(
    this.busy && this.url && this.#shown && this.#wantedRecipe && this.#shown.assetId === this.#wantedRecipe.assetId
      ? quickPreview(this.#shown.recipe, this.#wantedRecipe.recipe)
      : null,
  );

  #cache = new Map<string, { url: string; revoke: () => void; assetId: string; recipe: NativeRecipe }>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #abort: AbortController | undefined;
  #wanted: string | null = null;

  /** Shows the preview for this request, rendering it first unless it was rendered recently. */
  request(assetId: string, recipe: NativeRecipe, size: number) {
    const key = `${assetId}:${size}:${JSON.stringify(recipe)}`;
    if (key === this.#wanted) {
      return;
    }
    this.#wanted = key;
    this.#wantedRecipe = { assetId, recipe };
    clearTimeout(this.#timer);
    this.#abort?.abort();
    const cached = this.#cache.get(key);
    if (cached) {
      // Most recently used last.
      this.#cache.delete(key);
      this.#cache.set(key, cached);
      this.#show(key, cached);
      this.busy = false;
      return;
    }
    const controller = new AbortController();
    this.#abort = controller;
    this.busy = true;
    this.#timer = setTimeout(() => {
      void (async () => {
        try {
          const result = await requestDevelopPreview(assetId, recipe, size, controller.signal);
          if (!result || controller.signal.aborted) {
            result?.revoke();
            return;
          }
          const entry = { ...result, assetId, recipe };
          this.#remember(key, entry);
          if (this.#wanted === key) {
            this.#show(key, entry);
            this.error = null;
          }
        } catch (error) {
          if (!controller.signal.aborted) {
            this.error = error;
          }
        } finally {
          if (!controller.signal.aborted) {
            this.busy = false;
          }
        }
      })();
    }, PREVIEW_DEBOUNCE_MS);
  }

  /** The preview of another photo must never stand in for this one. */
  forget(assetId: string) {
    if (this.key && !this.key.startsWith(`${assetId}:`)) {
      this.url = null;
      this.key = null;
      this.#shown = null;
    }
  }

  #show(key: string, entry: { url: string; assetId: string; recipe: NativeRecipe }) {
    this.url = entry.url;
    this.key = key;
    this.#shown = { assetId: entry.assetId, recipe: entry.recipe };
  }

  #remember(key: string, result: { url: string; revoke: () => void; assetId: string; recipe: NativeRecipe }) {
    this.#cache.set(key, result);
    while (this.#cache.size > CACHE_SIZE) {
      const [oldest, entry] = this.#cache.entries().next().value!;
      if (oldest === this.key) {
        // Keep what is on screen; drop the next oldest instead.
        this.#cache.delete(oldest);
        this.#cache.set(oldest, entry);
        continue;
      }
      entry.revoke();
      this.#cache.delete(oldest);
    }
  }

  dispose() {
    clearTimeout(this.#timer);
    this.#abort?.abort();
    for (const entry of this.#cache.values()) {
      entry.revoke();
    }
    this.#cache.clear();
  }
}
