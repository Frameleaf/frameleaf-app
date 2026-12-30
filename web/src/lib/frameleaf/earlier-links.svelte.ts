import { getSharedLinkPage } from '@frameleaf/sdk';
import { isChildAccount } from '$lib/frameleaf/child-account';
import { authManager } from '$lib/managers/auth-manager.svelte';

/**
 * FL-2513: whether a child account still has public links, made before it became one. It can't make new ones, so
 * the Shared Links page is offered only while there are some to find and stop. The sidebar asks once per account.
 */
class EarlierLinks {
  #owner = $state<string>();
  #any = $state(false);

  get any(): boolean {
    return this.#any && authManager.authenticated && this.#owner === authManager.user.id;
  }

  async load(): Promise<void> {
    if (!isChildAccount() || this.#owner === authManager.user.id) {
      return;
    }
    const owner = authManager.user.id;
    this.#owner = owner;
    this.#any = false;
    const any = await getSharedLinkPage({ take: 1 })
      .then(({ links }) => links.length > 0)
      // Asked again with the next page load; meanwhile the page still opens from its address.
      .catch(() => undefined);
    if (this.#owner === owner) {
      this.#owner = any === undefined ? undefined : owner;
      this.#any = !!any;
    }
  }
}

export const earlierLinks = new EarlierLinks();
