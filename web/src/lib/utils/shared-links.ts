import { getMySharedLink, isHttpError, type SharedLinkResponseDto } from '@frameleaf/sdk';
import { captureSharedLinkRequest, getAssetMediaUrl, getSharedLink as readCachedSharedLink } from '$lib/utils';
import { authenticate } from '$lib/utils/auth';
import { withBase } from '$lib/utils/base-path';
import { getFormatter } from '$lib/utils/i18n';
import { getAssetInfoFromParam } from '$lib/utils/navigation';

export const asQueryString = ({ slug, key }: { slug?: string; key?: string }): string => {
  const search = new URLSearchParams();
  if (slug) {
    search.set('slug', slug);
  }
  if (key) {
    search.set('key', key);
  }
  return search.toString();
};

const matchesCachedLink = (
  cached: SharedLinkResponseDto | undefined,
  key: string | undefined,
  slug: string | undefined,
): cached is SharedLinkResponseDto => {
  if (!cached) {
    return false;
  }
  return (key !== undefined && key === cached.key) || (slug !== undefined && slug === cached.slug);
};

export const loadSharedLink = async ({
  url,
  params,
}: {
  url: URL;
  params: { key?: string; slug?: string; assetId?: string };
}) => {
  const commitSharedLink = captureSharedLinkRequest();
  const { key, slug } = params;
  await authenticate(url, { public: true });

  const routeIdentity = { key, slug };
  const translate = await getFormatter();
  const cached = readCachedSharedLink();
  const linkRequest = matchesCachedLink(cached, key, slug) ? Promise.resolve(cached) : getMySharedLink({ key, slug });

  try {
    // Resolve the share itself before loading any nested asset so password gates or revoked links take precedence.
    const sharedLink = await linkRequest;
    const asset = await getAssetInfoFromParam(params);
    commitSharedLink(sharedLink);

    const previewAssetId = sharedLink.album?.albumThumbnailAssetId || sharedLink.assets[0]?.id;
    const imageUrl = previewAssetId ? getAssetMediaUrl({ id: previewAssetId }) : withBase('/feature-panel.png');
    const description =
      sharedLink.description ||
      (sharedLink.uploadOnly
        ? translate('frameleaf_upload_link.visitor_title', { values: { album: sharedLink.albumName ?? '' } })
        : translate('shared_photos_and_videos_count', { values: { assetCount: sharedLink.assets.length } }));

    return {
      ...routeIdentity,
      sharedLink,
      asset,
      meta: {
        title: sharedLink.album?.albumName ?? sharedLink.albumName ?? translate('public_share'),
        description,
        imageUrl,
      },
    };
  } catch (error) {
    if (isHttpError(error) && error.data?.message === 'Password required') {
      return {
        ...routeIdentity,
        passwordRequired: true,
        meta: {
          title: translate('password_required'),
        },
      };
    }
    throw error;
  }
};
