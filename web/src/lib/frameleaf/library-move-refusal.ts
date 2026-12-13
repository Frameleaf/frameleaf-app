/**
 * FL-2031: which change the server refused because the library is being moved, or null for any other
 * failure. Kept apart from the session (`library-move.svelte.ts`) so every error message can ask.
 */
export const refusedByLibraryMove = (error: unknown): 'upload' | 'change' | null => {
  // `uploadRequest` rejects with its own `ApiError`, whose `details` is the answer's body
  const { name, data, details } = (error ?? {}) as { name?: string; data?: unknown; details?: unknown };
  const upload = name === 'ApiError';
  let body = upload ? details : data;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return null;
    }
  }
  return (body as { error?: unknown } | null | undefined)?.error === 'library_move_in_progress'
    ? upload
      ? 'upload'
      : 'change'
    : null;
};
