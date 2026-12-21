import { authenticate } from '$lib/utils/auth';
import type { LayoutLoad } from './$types';

const ADMIN_GUARD = { admin: true } as const;

export const load: LayoutLoad = async ({ url }) => {
  await authenticate(url, ADMIN_GUARD);
};
