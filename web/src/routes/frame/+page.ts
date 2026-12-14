import { pairedFrame } from '$lib/frameleaf/frame-mode';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad } from './$types';

/**
 * FL-858: a browser paired as a frame reads its own feed, signed in or not. One that is not shows the
 * signed-in person's frame mode, or asks for a code: from the address when a square was scanned.
 */
export const load = (async ({ url }) => {
  const code = url.searchParams.get('code') ?? undefined;
  // a code just scanned pairs this browser anew
  const token = code ? undefined : pairedFrame.read();
  await authManager.load();
  const $t = await getFormatter();
  const meta = { title: $t('frameleaf_frames_title') };
  if (!code && !token && authManager.authenticated) {
    await authenticate(url);
    return { pairs: false, meta };
  }
  return { pairs: true, code, token, meta };
}) satisfies PageLoad;
