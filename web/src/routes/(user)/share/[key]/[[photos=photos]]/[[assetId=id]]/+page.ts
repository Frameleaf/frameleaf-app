import { loadSharedLink } from '$lib/utils/shared-links';
import type { PageLoad as ShareRouteLoad } from './$types';

export const load: ShareRouteLoad = (event) => loadSharedLink({ params: event.params, url: event.url });
