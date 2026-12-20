import { redirect } from '@sveltejs/kit';
import { Route } from '$lib/route';
import type { PageLoad as RouteLoad } from './$types';

export const load: RouteLoad = (event) => {
  redirect(307, Route.viewAsset({ id: event.params.photoId }));
};
