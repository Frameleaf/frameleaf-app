import { redirect } from '@sveltejs/kit';
import { Route } from '$lib/route';
import type { PageLoad as EditRedirectLoad } from './$types';

export const load: EditRedirectLoad = (event) => {
  redirect(307, Route.editSharedLink({ id: event.params.id }));
};
