import { getServerFeatures, type ServerFeaturesDto } from '@frameleaf/sdk';
import { eventManager } from '$lib/managers/event-manager.svelte';

class FeatureFlagsManager {
  #features = $state<ServerFeaturesDto>();
  #requestSeq = 0;
  /** Sequence number of the latest response written to `#features`. */
  #appliedSeq = 0;
  /** True when sign-in already populated flags before the first `init()` call. */
  #seededBySignIn = false;

  constructor() {
    eventManager.on({
      SystemConfigUpdate: () => void this.#fetchFlags(),
      // FL-156: Frameleaf Cloud link and licence status affect cloud feature flags.
      FrameleafCloudUpdate: () => void this.#fetchFlags(),
      // Reuse the feature snapshot fetched during sign-in if no newer load has started yet.
      ServerFeaturesLoaded: (features) => {
        if (!this.#features && this.#requestSeq === 0) {
          this.#features = features;
          this.#seededBySignIn = true;
        }
      },
    });
  }

  async init(): Promise<void> {
    if (this.#seededBySignIn) {
      this.#seededBySignIn = false;
      return;
    }

    await this.#fetchFlags();
  }

  get value(): ServerFeaturesDto {
    if (!this.#features) {
      throw new Error('Feature flags manager must be initialized first');
    }

    return this.#features;
  }

  async #fetchFlags(): Promise<void> {
    const seq = ++this.#requestSeq;
    const features = await getServerFeatures();

    // Ignore stale out-of-order responses while still accepting an earlier response if a newer one failed.
    if (seq > this.#appliedSeq) {
      this.#appliedSeq = seq;
      this.#features = features;
    }
  }
}

export const featureFlagsManager = new FeatureFlagsManager();
