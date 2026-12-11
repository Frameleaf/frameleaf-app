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
