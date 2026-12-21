import { redirect } from '@sveltejs/kit';
import { areaForSection, commandCenterUrl, isSettingsAreaId } from '$lib/frameleaf/settings-areas';
import { utilityTool } from '$lib/frameleaf/utilities';
import { redirectUtility } from '$lib/frameleaf/utilities-redirect';
import { authenticate } from '$lib/utils/auth';
import type { PageLoad } from './$types';

const TEMPORARY_REDIRECT = 307;

function normalizeLegacySectionKey(token: string): string {
  return token === 'oauth' ? 'authentication' : token;
}

function resolveAreaAndSection(requestedArea: string | null, openParam: string) {
  const normalizedTokens = openParam
    .split(' ')
    .filter((token) => token.length > 0)
    .map((token) => normalizeLegacySectionKey(token));

  const resolvedArea = isSettingsAreaId(requestedArea)
    ? requestedArea
    : normalizedTokens.map((token) => areaForSection(token)).find((candidate) => candidate !== undefined);

  const resolvedSection = resolvedArea
    ? normalizedTokens.find((token) => areaForSection(token) === resolvedArea)
    : undefined;

  return { resolvedArea, resolvedSection };
}

export const load: PageLoad = async ({ url }) => {
  await authenticate(url, { admin: true });

  if (url.searchParams.get('area') === 'utilities') {
    const matchedTool = utilityTool(url.searchParams.get('section'));
    await redirectUtility(url, matchedTool?.id);
  }

  const forwardedParams = new URLSearchParams(url.search);
  const requestedArea = forwardedParams.get('area');
  forwardedParams.delete('area');

  const { resolvedArea, resolvedSection } = resolveAreaAndSection(requestedArea, forwardedParams.get('isOpen') ?? '');

  const baseDestination = commandCenterUrl(resolvedArea, forwardedParams.has('section') ? undefined : resolvedSection);
  const resolvedUrl = new URL(baseDestination, url);

  for (const [paramKey, paramValue] of forwardedParams) {
    resolvedUrl.searchParams.append(paramKey, paramValue);
  }

  redirect(TEMPORARY_REDIRECT, `${resolvedUrl.pathname}${resolvedUrl.search}`);
};
