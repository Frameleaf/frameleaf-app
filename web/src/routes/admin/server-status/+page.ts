import { redirect } from '@sveltejs/kit';
import { analyticsAreaUrl } from '$lib/frameleaf/settings-areas';
import type { PageLoad } from './$types';

const TEMPORARY_REDIRECT = 307;

export const load: PageLoad = ({ url }) => {
  const scope = url.searchParams.get('scope') ?? undefined;
  const range = url.searchParams.get('range') ?? undefined;
  redirect(TEMPORARY_REDIRECT, analyticsAreaUrl({ scope, range }));
};
