import { redirect } from '@sveltejs/kit';
import { asMaintenanceSection, Route } from '$lib/route';
import { authenticate } from '$lib/utils/auth';
import type { PageLoad } from './$types';

const TEMPORARY_REDIRECT = 307;

function extractMaintenanceSection(searchParams: URLSearchParams) {
  const rawParam = searchParams.get('isOpen');
  if (!rawParam) {
    return undefined;
  }

  for (const token of rawParam.split(' ')) {
    const matched = asMaintenanceSection(token);
    if (matched !== undefined) {
      return matched;
    }
  }

  return undefined;
}

export const load: PageLoad = async ({ url }) => {
  await authenticate(url, { admin: true });
  const section = extractMaintenanceSection(url.searchParams);
  redirect(TEMPORARY_REDIRECT, Route.systemMaintenance({ section }));
};
