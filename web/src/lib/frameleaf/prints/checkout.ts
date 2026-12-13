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

/** What a client gallery order may hold (the server refuses more). */
export const GALLERY_MAX_LINES = 50;
export const GALLERY_MAX_COPIES = 20;

/**
 * A short fingerprint (FNV-1a, twice): only says whether an order is the same, and keeps the address out of storage.
 */
function fingerprint(text: string): string {
  let [a, b] = [0x81_1c_9d_c5, 0x01_00_01_93];
  for (let at = 0; at < text.length; at++) {
    a = Math.imul(a ^ text.codePointAt(at)!, 0x01_00_01_93);
    b = Math.imul(b ^ text.codePointAt(text.length - 1 - at)!, 0x01_00_01_93);
  }
  return `${a >>> 0}-${b >>> 0}-${text.length}`;
}

/** Where a household checkout keeps its attempt. */
export const ATTEMPT_KEY = 'frameleaf-prints-attempt';

/**
 * One checkout attempt's idempotency key. A retry or a second click with the same basket, address and
 * delivery sends the same key, so the server returns the order it already placed instead of a second
 * one; any change to those makes a new key. The card is not part of it: another card after an unknown
 * outcome must pay for the same order, not a second one. Given a storage, the attempt outlives a reload,
 * so trying again after a lost answer still can't pay twice. `renew` ends the attempt, once its order is
 * placed or the server refused its key.
 */
export class CheckoutAttempt {
  #key = '';
  #what: string | undefined;

  constructor(
    private readonly storage?: Storage,
    private readonly storageKey = ATTEMPT_KEY,
  ) {
    try {
      const kept = JSON.parse(storage?.getItem(storageKey) ?? 'null') as { key?: unknown; what?: unknown } | null;
      if (typeof kept?.key === 'string' && typeof kept.what === 'string') {
        this.#key = kept.key;
        this.#what = kept.what;
      }
    } catch {
      // Nothing readable was kept: this is a new attempt.
    }
  }

  key(what: unknown): string {
    const next = fingerprint(JSON.stringify(what));
    if (next !== this.#what) {
      this.#what = next;
      this.#key = newRequestId() ?? '';
      this.#keep({ key: this.#key, what: next });
    }
    return this.#key;
  }

  renew() {
    this.#what = undefined;
    this.#keep(undefined);
  }

  #keep(attempt: { key: string; what: string } | undefined) {
    try {
      if (attempt) {
        this.storage?.setItem(this.storageKey, JSON.stringify(attempt));
      } else {
        this.storage?.removeItem(this.storageKey);
      }
    } catch {
      // Storage full or blocked: the attempt lasts for this visit only.
    }
  }
}
