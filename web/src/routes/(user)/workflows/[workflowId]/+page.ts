import { redirect } from '@sveltejs/kit';
import { automationParamsFromWorkflows } from '$lib/frameleaf/automation-params';
import { Route } from '$lib/route';
import { authenticate } from '$lib/utils/auth';
import type { PageLoad } from './$types';

/** FL-1969: an old workflow address opens that automation on the Automations page. */
export const load = (async ({ url, params }) => {
  await authenticate(url);
  redirect(307, Route.automations(automationParamsFromWorkflows(url.searchParams, params.workflowId)));
}) satisfies PageLoad;
