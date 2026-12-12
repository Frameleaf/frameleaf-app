import { redirect } from '@sveltejs/kit';
import { isTidyLane, pileName } from '$lib/frameleaf/tidy';
import { Route } from '$lib/route';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad } from './$types';

export const load = (async ({ url, params }) => {
  await authenticate(url);
  const lane = params.lane;
  if (!isTidyLane(lane)) {
    redirect(307, Route.tidy());
  }
  const $t = await getFormatter();
  return { lane, meta: { title: $t(pileName(lane)) } };
}) satisfies PageLoad;
