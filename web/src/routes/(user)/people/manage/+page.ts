import { getAllPeople } from '@frameleaf/sdk';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad } from './$types';

export const load: PageLoad = async ({ url }) => {
  await authenticate(url);

  const [people, translate] = await Promise.all([getAllPeople({ withHidden: true }), getFormatter()]);

  return {
    people,
    meta: {
      title: translate('frameleaf_people_choose_who_appears'),
    },
  };
};
