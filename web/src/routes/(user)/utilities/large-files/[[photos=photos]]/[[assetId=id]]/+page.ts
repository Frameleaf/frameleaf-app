import { redirectUtility } from '$lib/frameleaf/utilities-redirect';
import type { PageLoad as RouteLoad } from './$types';

export const load: RouteLoad = (event) => redirectUtility(event.url, 'large-files', event.params.assetId);
