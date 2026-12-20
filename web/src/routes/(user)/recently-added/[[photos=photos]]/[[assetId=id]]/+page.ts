import { authenticatedPageLoader } from '$lib/utils/page-load';
import type { PageLoad as RouteLoad } from './$types';

export const load: RouteLoad = authenticatedPageLoader('recently_added_page_title');
