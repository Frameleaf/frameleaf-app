import { getTagStatistics } from '@frameleaf/sdk';
import { error } from '@sveltejs/kit';
import { QueryParameter } from '$lib/constants';
import { loadAllTags } from '$lib/frameleaf/tag-store';
import { tagPathExists } from '$lib/frameleaf/tag-tree';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad as TagsRouteLoad } from './$types';

export const load: TagsRouteLoad = async (event) => {
  await authenticate(event.url);

  const selectedPath = event.url.searchParams.get(QueryParameter.PATH) ?? '';
  const [translate, tagList, tagStatistics, libraryComponent] = await Promise.all([
    getFormatter(),
    loadAllTags(),
    getTagStatistics(),
    selectedPath
      ? import('$lib/components/frameleaf/tags/TagLibrary.svelte').then((loaded) => loaded.default)
      : undefined,
  ]);

  if (!tagPathExists(tagList, selectedPath)) {
    error(404, { message: 'Tag not found' });
  }

  return {
    path: selectedPath,
    tags: tagList,
    statistics: tagStatistics,
    TagLibrary: libraryComponent,
    meta: { title: translate('tags') },
  };
};
