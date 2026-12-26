// getRandomValues remains available on HTTP home-lab origins; randomUUID does not.
export function requestKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * One key per reviewed start (FL-1323): a retry after a lost response reuses it, so Manager answers with the
 * operation it already started instead of refusing a second one. Forget the key once the start succeeds or the
 * review is closed.
 */
export function startKey(keys: Map<string, string>, reviewId: string): string {
  let key = keys.get(reviewId);
  if (!key) {
    key = requestKey();
    keys.set(reviewId, key);
  }
  return key;
}

/** Starts without a review of their own: the same body is a new request once the earlier one is over. */
const repeatable = ['control', 'container-settings', 'photo-app-capture', 'photo-app-folder'];

/**
 * After a lost response the key stays for a retry. Once nothing holds Manager's operation lock, that start has
 * either finished or never arrived, so pressing Stop again must be a new request and not the old one's answer.
 */
export function forgetEnded(keys: Map<string, string>, operations: { state: string; holdsLock?: boolean }[] = []): void {
  if (operations.some((item) => item.state !== 'complete' && item.holdsLock !== false)) return;
  for (const identity of keys.keys()) if (repeatable.includes(JSON.parse(identity)[0])) keys.delete(identity);
}
