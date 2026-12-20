import { redirect } from '@sveltejs/kit';
import { QueryParameter, UUID_REGEX } from '$lib/constants';
import { memoryManager } from '$lib/managers/memory-manager.svelte';
import { Route } from '$lib/route';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad as MemoryPlayerLoad } from './$types';

function pickInitialAssetId(
  assets: { id: string }[],
  routeAssetId: string | undefined,
  queryAssetId: string | null,
): string | undefined {
  if (routeAssetId && assets.some((entry) => entry.id === routeAssetId)) {
    return routeAssetId;
  }
  if (queryAssetId && assets.some((entry) => entry.id === queryAssetId)) {
    return queryAssetId;
  }
  return assets[0]?.id;
}

export const load: MemoryPlayerLoad = async (event) => {
  await authenticate(event.url);
  const translate = await getFormatter();

  const memoryId = event.params.id;
  if (!UUID_REGEX.test(memoryId)) {
    redirect(307, Route.memories());
  }

  await memoryManager.loading;

  const activeMemory = await memoryManager.loadMemory(memoryId);
  if (!activeMemory) {
    redirect(307, memoryManager.memoriesHref);
  }

  const routeAssetId = event.params.assetId;
  if (routeAssetId) {
    const owningMemory = memoryManager.getMemoryWithAsset(routeAssetId, activeMemory.id);
    if (owningMemory && owningMemory.id !== activeMemory.id) {
      redirect(307, Route.viewMemoryAsset({ id: owningMemory.id, assetId: routeAssetId }));
    }
  }

  const queryAssetId = event.url.searchParams.get(QueryParameter.ASSET_ID);
  const selectedAssetId = pickInitialAssetId(activeMemory.assets, routeAssetId, queryAssetId);

  if (!selectedAssetId) {
    redirect(307, memoryManager.memoriesHref);
  }

  if (queryAssetId !== selectedAssetId) {
    const canonicalUrl = new URL(event.url);
    canonicalUrl.searchParams.set(QueryParameter.ASSET_ID, selectedAssetId);
    redirect(307, `${canonicalUrl.pathname}${canonicalUrl.search}`);
  }

  return {
    meta: { title: translate('memory') },
  };
};
