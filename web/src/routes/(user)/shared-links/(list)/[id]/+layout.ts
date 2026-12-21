import { getAllSharedLinks } from '@frameleaf/sdk';
import { redirect } from '@sveltejs/kit';
import { UUID_REGEX } from '$lib/constants';
import { Route } from '$lib/route';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { LayoutLoad as SharedLinkDetailLoad } from './$types';

export const load: SharedLinkDetailLoad = async (event) => {
  await authenticate(event.url);

  const linkId = event.params.id;
  if (!UUID_REGEX.test(linkId)) {
    redirect(307, Route.sharedLinks());
  }

  const matchedLinks = await getAllSharedLinks({ id: linkId });
  const targetLink = matchedLinks[0];
  if (!targetLink) {
    redirect(307, Route.sharedLinks());
  }

  const translate = await getFormatter();
  return {
    sharedLink: targetLink,
    meta: { title: translate('shared_links') },
  };
};
