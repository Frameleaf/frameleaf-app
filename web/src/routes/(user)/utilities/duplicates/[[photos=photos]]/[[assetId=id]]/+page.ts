import { redirectUtility } from '$lib/frameleaf/utilities-redirect';
import type { PageLoad as RouteLoad } from './$types';

export const load: RouteLoad = (event) => redirectUtility(event.url, 'duplicates', event.params.assetId);
