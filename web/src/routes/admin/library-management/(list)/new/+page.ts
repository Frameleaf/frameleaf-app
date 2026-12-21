import { redirect } from '@sveltejs/kit';
import { Route } from '$lib/route';
import { authenticate } from '$lib/utils/auth';
import type { PageLoad } from './$types';

const TEMPORARY_REDIRECT = 307;

export const load: PageLoad = async ({ url }) => {
  await authenticate(url, { admin: true });
  redirect(TEMPORARY_REDIRECT, Route.newLibrary());
};
