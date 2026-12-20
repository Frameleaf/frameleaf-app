import { takeLinkNotice, takePendingLinkCode } from '$lib/frameleaf/license-relay';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad as SupportRouteLoad } from './$types';

export const load: SupportRouteLoad = async (event) => {
  await authenticate(event.url);
  const translate = await getFormatter();

  return {
    meta: { title: translate('buy') },
    linkCode: takePendingLinkCode(),
    linkNotice: takeLinkNotice(),
  };
};
