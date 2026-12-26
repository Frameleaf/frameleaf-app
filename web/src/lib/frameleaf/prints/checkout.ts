import type { PrintAddress } from '$lib/frameleaf/prints/api';
import { userKey } from '$lib/frameleaf/prints/basket.svelte';
import { addressComplete, blankAddress } from '$lib/frameleaf/prints/prints';
import { newRequestId } from '$lib/frameleaf/request-id';

/** The address kept for next time ("Save this address for next time"), in this browser only. */
export const ADDRESS_KEY = 'frameleaf-prints-address';

export function readSavedAddress(storage: Storage | undefined = localStorage): PrintAddress | undefined {
  try {
    const value = JSON.parse(storage?.getItem(userKey(ADDRESS_KEY)) ?? 'null') as Partial<PrintAddress> | null;
    if (!value || typeof value !== 'object') {
      return undefined;
    }
    const address = { ...blankAddress(), ...value };
    return addressComplete(address) ? address : undefined;
  } catch {
    return undefined;
  }
}

export function writeSavedAddress(address: PrintAddress, storage: Storage | undefined = localStorage) {
  try {
    storage?.setItem(userKey(ADDRESS_KEY), JSON.stringify(address));
  } catch {
    // Storage full or blocked: the address is simply not kept.
  }
}

/**
 * What the consent step of a household checkout asks; Frameleaf Cloud keeps it with the order. Change it
 * whenever the wording changes. v1 asked only to share the files; v2 adds the Photo Printing Terms, the
 * right to print the photos and, for pickup, the Walgreens licence and terms.
 */
export const PRINT_CONSENT_VERSION = 'prints-share-v2';
export const PRINT_TERMS_URL = 'https://frameleaf.app/legal/photo-printing-terms';
export const WALGREENS_TERMS_URL = 'https://www.walgreens.com/topic/help/generalhelp/termsofuse.jsp';

/** What a client gallery order may hold (the server refuses more). */
export const GALLERY_MAX_LINES = 50;
export const GALLERY_MAX_COPIES = 20;

/** Where a household checkout keeps its attempt. */
export const ATTEMPT_KEY = 'frameleaf-prints-attempt';

/** Answers that say for certain this attempt charged nothing, or that its key belongs to an order already made. */
const SETTLED = new Set([
  'declined',
  'unreachable',
  'undeliverable',
  'unavailable',
  'unprintable',
  'price_changed',
  'idempotency',
]);

/**
 * One checkout attempt's idempotency key. It stays the same until the attempt's outcome is known, whatever the
 * buyer changes meanwhile: the server first finds out what became of an unanswered charge, and answers with the
 * order it paid for instead of charging a second time. Given a storage, the key outlives a reload.
 */
export class CheckoutAttempt {
  #key: string | undefined;

  constructor(
    private readonly storage?: Storage,
    private readonly storageKey = ATTEMPT_KEY,
  ) {}

  key(): string {
    try {
      // read each time: another tab may have started paying since
      this.#key = this.storage?.getItem(this.storageKey) ?? this.#key;
    } catch {
      // Storage blocked: the attempt is this page's own.
    }
    if (!this.#key) {
      this.#key = newRequestId() ?? '';
      try {
        this.storage?.setItem(this.storageKey, this.#key);
      } catch {
        // Storage full or blocked: the attempt lasts for this visit only.
      }
    }
    return this.#key;
  }

  /** The order was placed: the next one is a new attempt. */
  renew() {
    this.#key = undefined;
    try {
      this.storage?.removeItem(this.storageKey);
    } catch {
      // Storage blocked: nothing was kept.
    }
  }

  /** Paying failed with this code: only a certain answer ends the attempt. */
  failed(code: string) {
    if (SETTLED.has(code)) {
      this.renew();
    }
  }
}
