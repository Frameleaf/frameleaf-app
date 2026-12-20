import { redirect } from '@sveltejs/kit';
import { Route } from '$lib/route';
import type { PageLoad } from './$types';

const TEMPORARY_REDIRECT = 307;

function redirectToSystemSettings(): never {
  redirect(TEMPORARY_REDIRECT, Route.systemSettings());
}

export const load = redirectToSystemSettings satisfies PageLoad;
