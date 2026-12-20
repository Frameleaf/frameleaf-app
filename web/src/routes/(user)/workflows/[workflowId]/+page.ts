import { redirect } from '@sveltejs/kit';
import { automationParamsFromWorkflows } from '$lib/frameleaf/automation-params';
import { Route } from '$lib/route';
import { authenticate } from '$lib/utils/auth';
import type { PageLoad as RouteLoad } from './$types';

export const load: RouteLoad = async (event) => {
  await authenticate(event.url);
  const query = automationParamsFromWorkflows(event.url.searchParams, event.params.workflowId);
  redirect(307, Route.automations(query));
};
