import { redirect } from '@sveltejs/kit';
import { Route } from '$lib/route';
import type { PageLoad as RouteLoad } from './$types';

export const load: RouteLoad = () => {
  redirect(307, Route.sharedLinks());
};
