import { redirect } from '@sveltejs/kit';
import { OpenQueryParam } from '$lib/constants';
import { isLicenseRelay } from '$lib/frameleaf/license-relay';
import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
import { Route } from '$lib/route';
import type { PageLoad } from './$types';

const LINK_TARGETS = {
  HOME: 'home',
  UNSUBSCRIBE: 'unsubscribe',
  VIEW_ASSET: 'view_asset',
  FRAMELEAF_ACCOUNT: 'frameleaf_account',
} as const;

export const load = (({ url }) => {
  if (isLicenseRelay(`${url.pathname}${url.search}`)) {
    return {};
  }

  const searchParams = url.searchParams;
  const target = searchParams.get('target');

  if (target === null) {
    return {};
  }

  switch (target) {
    case LINK_TARGETS.HOME: {
      return redirect(307, Route.photos());
    }
    case LINK_TARGETS.UNSUBSCRIBE: {
      return redirect(307, Route.userSettings({ isOpen: OpenQueryParam.NOTIFICATIONS }));
    }
    case LINK_TARGETS.VIEW_ASSET: {
      const assetId = searchParams.get('id');
      if (assetId) {
        return redirect(307, Route.viewAsset({ id: assetId }));
      }
      return redirect(307, Route.photos());
    }
    case LINK_TARGETS.FRAMELEAF_ACCOUNT: {
      return redirect(307, commandCenterUrl('preferences', 'frameleaf-account'));
    }
    default: {
      return redirect(307, Route.photos());
    }
  }
}) satisfies PageLoad;
