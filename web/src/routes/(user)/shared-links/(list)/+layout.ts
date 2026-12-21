import { authenticatedPageLoader } from '$lib/utils/page-load';
import type { LayoutLoad as RouteLoad } from './$types';

export const load: RouteLoad = authenticatedPageLoader('shared_links');
