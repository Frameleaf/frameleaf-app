import { look } from '$lib/frameleaf/look.svelte';

/**
 * Frameleaf 2.0 (FL-2497): what sign in, setup and the other pages outside the app shell look like in it.
 * Loaded only when the look is on. Without it (offline, an update replaced the file, a slow line) the page
 * draws its classic layout in the 2.0 colours and does everything it does, so nobody is ever locked out by a style.
 */
type SignIn = typeof import('$lib/frameleaf/look2-signin');
type Setup = typeof import('$lib/frameleaf/look2-setup');

/** A page waits this long at most for its look before it draws. */
const PATIENCE_MS = 1500;

class Look2Pages {
  #signIn = $state.raw<SignIn>();
  #setup = $state.raw<Setup>();

  get signIn() {
    return look.isV2 ? this.#signIn : undefined;
  }

  get setup() {
    return look.isV2 ? this.#setup : undefined;
  }

  async loadSignIn() {
    if (look.isV2 && !this.#signIn) {
      await this.#patiently(import('$lib/frameleaf/look2-signin').then((loaded) => (this.#signIn = loaded)));
    }
  }

  /** Too late is for the next page: setup has other markup in 2.0, and changing it would drop what was typed. */
  async loadSetup() {
    if (look.isV2 && !this.#setup) {
      this.#setup = await this.#patiently(import('$lib/frameleaf/look2-setup'));
    }
  }

  #patiently<T>(work: Promise<T>): Promise<T | undefined> {
    return Promise.race([
      work.catch(() => undefined),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), PATIENCE_MS)),
    ]);
  }
}

export const look2Pages = new Look2Pages();
