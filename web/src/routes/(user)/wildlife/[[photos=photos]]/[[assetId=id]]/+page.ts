import { wildlifeGroupLabel } from '$lib/frameleaf/wildlife';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad } from './$types';

export const load = (async ({ url }) => {
  await authenticate(url);
  const $t = await getFormatter();
  const name = url.searchParams.get('name')?.trim() || undefined;
  const group = name ? undefined : url.searchParams.get('group')?.trim() || undefined;

  return {
    // FL-1002: one name (Elk) or one group (Birds); it stays in the address so a reload keeps it
    name,
    group,
    meta: {
      title: name ?? (group ? wildlifeGroupLabel(group, (key) => $t(key)) : $t('wildlife_chips_title')),
    },
  };
}) satisfies PageLoad;
