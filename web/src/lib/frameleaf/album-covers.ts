import { AssetMediaSize } from '@frameleaf/sdk';
import type { Action } from 'svelte/action';
import { railSession } from '$lib/frameleaf/rail-session.svelte';
import { getAssetMediaUrl } from '$lib/utils';

/** The cover of an album from the slim list, once read (`showsCover`); undefined while it isn't, and for none. */
export const albumCoverUrl = (albumId: string): string | undefined => {
  const id = railSession.covers.get(albumId);
  return id ? getAssetMediaUrl({ id, size: AssetMediaSize.Thumbnail }) : undefined;
};

/** Put on a row that draws an album's cover: asks for it when the row is drawn, together with its neighbours'. */
export const showsCover: Action<HTMLElement, string | undefined> = (_node, albumId) => {
  const want = (id: string | undefined) => {
    if (id) {
      railSession.wantCover(id);
    }
  };
  want(albumId);
  return { update: want };
};
