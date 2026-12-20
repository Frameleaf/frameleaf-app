import { IntegrityReport } from '@frameleaf/sdk';
import { redirect } from '@sveltejs/kit';
import { Route } from '$lib/route';
import { authenticate } from '$lib/utils/auth';
import type { PageLoad } from './$types';

const TEMPORARY_REDIRECT = 307;
const VALID_REPORTS = new Set<string>(Object.values(IntegrityReport));

function resolveReportKind(rawType: string): IntegrityReport | undefined {
  return VALID_REPORTS.has(rawType) ? (rawType as IntegrityReport) : undefined;
}

export const load: PageLoad = async ({ params, url }) => {
  await authenticate(url, { admin: true });
  const reportType = resolveReportKind(params.type);
  const destination = reportType ? Route.systemMaintenanceIntegrityReport({ reportType }) : Route.systemMaintenance();
  redirect(TEMPORARY_REDIRECT, destination);
};
