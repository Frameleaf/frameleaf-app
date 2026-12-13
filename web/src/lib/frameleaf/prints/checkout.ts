import type { PrintAddress } from '$lib/frameleaf/prints/api';
import { addressComplete, blankAddress } from '$lib/frameleaf/prints/prints';

/** The address kept for next time ("Save this address for next time"), in this browser only. */
export const ADDRESS_KEY = 'frameleaf-prints-address';

export function readSavedAddress(storage: Storage | undefined = localStorage): PrintAddress | undefined {
  try {
    const value = JSON.parse(storage?.getItem(ADDRESS_KEY) ?? 'null') as Partial<PrintAddress> | null;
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
    storage?.setItem(ADDRESS_KEY, JSON.stringify(address));
  } catch {
    // Storage full or blocked: the address is simply not kept.
  }
}

/** What a client gallery order may hold (the server refuses more). */
export const GALLERY_MAX_LINES = 50;
export const GALLERY_MAX_COPIES = 20;

/**
 * One checkout attempt's idempotency key. A retry or a second click with the same basket, address and
 * delivery sends the same key, so the server returns the order it already placed instead of a second
 * one; any change to those makes a new key. The card is not part of it: another card after an unknown
 * outcome must pay for the same order, not a second one. `renew` ends the attempt, once its order is
 * placed or the server refused its key.
 */
export class CheckoutAttempt {
  #key = '';
  #what: string | undefined;

  key(what: unknown): string {
    const next = JSON.stringify(what);
    if (next !== this.#what) {
      this.#what = next;
      this.#key = crypto.randomUUID();
    }
    return this.#key;
  }

  renew() {
    this.#what = undefined;
  }
}
