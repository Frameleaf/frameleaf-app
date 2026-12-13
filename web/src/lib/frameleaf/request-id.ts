/**
 * A v4 idempotency key. `randomUUID` needs a secure context, which a server reached over plain HTTP on
 * a home network is not; `getRandomValues` works everywhere. Without either the job is sent without a
 * key, as the library's bulk actions do.
 */
export const newRequestId = (): string | undefined => {
  const api = crypto;
  if (typeof api?.randomUUID === 'function') {
    return api.randomUUID();
  }
  if (typeof api?.getRandomValues !== 'function') {
    return undefined;
  }
  const bytes = api.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
