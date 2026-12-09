import { getMySharedLink, isHttpError } from '@frameleaf/sdk';
import { captureSharedLinkRequest, getAssetMediaUrl, getSharedLink as getCachedSharedLink } from '$lib/utils';
import { authenticate } from '$lib/utils/auth';
import { withBase } from '$lib/utils/base-path';
import { getFormatter } from '$lib/utils/i18n';
import { getAssetInfoFromParam } from '$lib/utils/navigation';

export const asQueryString = ({ slug, key }: { slug?: string; key?: string }) => {
  const params = new URLSearchParams();
  if (slug) {
    params.set('slug', slug);
  }

  if (key) {
    params.set('key', key);
  }

  return params.toString();
};

export const loadSharedLink = async ({
  url,
  params,
}: {
  url: URL;
  params: { key?: string; slug?: string; assetId?: string };
}) => {
  const publish = captureSharedLinkRequest();
  const { key, slug } = params;
  await authenticate(url, { public: true });

  const common = { key, slug };
  const $t = await getFormatter();

  const cachedSharedLink = getCachedSharedLink();
  const sharedLinkPromise =
    cachedSharedLink &&
    ((key !== undefined && key === cachedSharedLink.key) || (slug !== undefined && slug === cachedSharedLink.slug))
      ? Promise.resolve(cachedSharedLink)
      : getMySharedLink({ key, slug });

  try {
    // The link answers first: a password gate or a gone link wins over whatever the item request says.
    const sharedLink = await sharedLinkPromise;
    const asset = await getAssetInfoFromParam(params);
    publish(sharedLink);
    const assetCount = sharedLink.assets.length;
    const assetId = sharedLink.album?.albumThumbnailAssetId || sharedLink.assets[0]?.id;
    const assetPath = assetId ? getAssetMediaUrl({ id: assetId }) : withBase('/feature-panel.png');

    return {
      ...common,
      sharedLink,
      asset,
      meta: {
        title: sharedLink.album?.albumName ?? sharedLink.albumName ?? $t('public_share'),
        description:
          sharedLink.description ||
          (sharedLink.uploadOnly
            ? $t('frameleaf_upload_link.visitor_title', { values: { album: sharedLink.albumName ?? '' } })
            : $t('shared_photos_and_videos_count', { values: { assetCount } })),
        imageUrl: assetPath,
      },
    };
  } catch (error) {
    if (isHttpError(error) && error.data?.message === 'Password required') {
      return {
        ...common,
        passwordRequired: true,
        meta: {
          title: $t('password_required'),
        },
      };
    }

    throw error;
  }
};
