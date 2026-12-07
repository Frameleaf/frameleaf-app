import { redirect } from '@sveltejs/kit';
import { automationParamsFromWorkflows } from '$lib/frameleaf/automation-params';
import { Route } from '$lib/route';
import { authenticate } from '$lib/utils/auth';
import type { PageLoad } from './$types';

/** FL-1969: Workflows became Automations; the old address opens the new page with what it carried. */
export const load = (async ({ url }) => {
  await authenticate(url);
  redirect(307, Route.automations(automationParamsFromWorkflows(url.searchParams)));
}) satisfies PageLoad;
