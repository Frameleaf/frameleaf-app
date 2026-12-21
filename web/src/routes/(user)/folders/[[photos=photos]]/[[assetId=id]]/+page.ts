import { getPartners, PartnerDirection } from '@frameleaf/sdk';
import { QueryParameter } from '$lib/constants';
import { resolveFolder } from '$lib/frameleaf/folder-tree';
import { foldersShowColumns, foldersStore } from '$lib/stores/folders.svelte';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad as FoldersRouteLoad } from './$types';

export const load = (async (event) => {
  await authenticate(event.url);

  const requestedPath = event.url.searchParams.get(QueryParameter.PATH);
  const isFreshArrival = requestedPath === null;
  if (isFreshArrival) {
    foldersStore.bustAssetCache();
  }

  const [folderTree, translate, partnerList] = await Promise.all([
    foldersStore.fetchTree({ refresh: isFreshArrival }),
    getFormatter(),
    getPartners({ direction: PartnerDirection.SharedWith }).catch(() => []),
  ]);

  const resolvedNode = resolveFolder(folderTree, requestedPath);
  const shouldDeferAssets = resolvedNode.directCount > 0 && !event.params.assetId && foldersShowColumns();
  const shouldFetchAssets = resolvedNode.directCount > 0 && !shouldDeferAssets;
  const loadedAssets = shouldFetchAssets
    ? await foldersStore.fetchAssetsByPath(resolvedNode.path).catch(() => null)
    : [];

  return {
    tree: folderTree,
    path: resolvedNode.path,
    assets: loadedAssets ?? [],
    assetsFailed: loadedAssets === null,
    assetsDeferred: shouldDeferAssets,
    partners: partnerList.map((partner) => ({ id: partner.id, name: partner.name })),
    meta: { title: translate('folders') },
  };
}) satisfies FoldersRouteLoad;
