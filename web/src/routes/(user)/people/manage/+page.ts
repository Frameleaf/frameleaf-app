import { getAllPeople } from '@frameleaf/sdk';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad } from './$types';

export const load = (async ({ url }) => {
  await authenticate(url);

  const people = await getAllPeople({ withHidden: true });

  const $t = await getFormatter();

  return {
    people,
    meta: {
      title: $t('frameleaf_people_choose_who_appears'),
    },
  };
}) satisfies PageLoad;
