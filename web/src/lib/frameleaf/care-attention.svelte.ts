import { getIntegrityOverview, getSummary } from '@frameleaf/sdk';
import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
import { fileProblemCounts } from '$lib/frameleaf/library-care';
import { authManager } from '$lib/managers/auth-manager.svelte';

/** The rail mounts again on many pages; the checks behind the count run overnight. */
const FRESH_MS = 5 * 60_000;

/**
 * FL-2069: how many files Library care says need a look, for the count on the rail's Settings entry. The same
 * number as Library care's own heading: every account's findings for an administrator, their own for a member.
 */
class CareAttention {
  count = $state(0);
  /** Goes up when what the account may see changed, so the rail reads the count again. */
  resets = $state(0);
  #readAt = 0;
  #request = 0;

  constructor() {
    onLibraryAccessChange(() => {
      this.#request++;
      this.#readAt = 0;
      this.count = 0;
      this.resets++;
    });
  }

  /** Library care has just read the number itself. */
  set(count: number) {
    this.#request++;
    this.#readAt = Date.now();
    this.count = count;
  }

  async refresh() {
    if (Date.now() - this.#readAt < FRESH_MS) {
      return;
    }
    this.#readAt = Date.now();
    const request = ++this.#request;
    try {
      const count = authManager.user.isAdmin ? await this.#serverCount() : await this.#ownCount();
      if (request === this.#request) {
        this.count = count;
      }
    } catch {
      // Only a hint: the last number stays, and Library care itself says what went wrong.
      // Not fresh, so the next page tries again.
      if (request === this.#request) {
        this.#readAt = 0;
      }
    }
  }

  async #serverCount() {
    const overview = await getIntegrityOverview();
    return fileProblemCounts(overview).total + (overview?.stray ?? 0);
  }

  async #ownCount() {
    const summary = await getSummary({});
    const queues = summary?.queues;
    return (queues?.missing ?? 0) + (queues?.damagedConfirmed ?? 0) + (queues?.damagedSuspected ?? 0);
  }
}

export const careAttention = new CareAttention();
