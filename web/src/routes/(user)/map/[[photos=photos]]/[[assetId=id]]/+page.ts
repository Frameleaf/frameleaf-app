import { getAlbumInfo } from '@frameleaf/sdk';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad as MapRouteLoad } from './$types';

export const load: MapRouteLoad = async (event) => {
  await authenticate(event.url);
  const translate = await getFormatter();

  const scopedAlbumId = event.url.searchParams.get('albumId');
  const scopedAlbum = scopedAlbumId ? await getAlbumInfo({ id: scopedAlbumId }) : undefined;
  const baseTitle = translate('map');

  return {
    album: scopedAlbum,
    meta: {
      title: scopedAlbum ? `${scopedAlbum.albumName} · ${baseTitle}` : baseTitle,
    },
  };
};
