import { redirect } from '@sveltejs/kit';
import { Route } from '$lib/route';
import { authenticate } from '$lib/utils/auth';
import type { PageLoad } from './$types';

const TEMPORARY_REDIRECT = 307;

export const load: PageLoad = async ({ params, url }) => {
  await authenticate(url, { admin: true });
  const destination = Route.editLibrary({ id: params.id });
  redirect(TEMPORARY_REDIRECT, destination);
};
