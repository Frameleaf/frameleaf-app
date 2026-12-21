import { redirect } from '@sveltejs/kit';
import { Route } from '$lib/route';
import { authenticate } from '$lib/utils/auth';
import type { PageLoad as RouteLoad } from './$types';

export const load: RouteLoad = async (event) => {
  await authenticate(event.url);
  const destination = event.params.assetId ? Route.viewTrashedAsset({ id: event.params.assetId }) : Route.trash();
  redirect(307, destination);
};
