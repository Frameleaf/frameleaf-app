import { getPerson, getPersonStatistics } from '@frameleaf/sdk';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad } from './$types';

export const load: PageLoad = async ({ params, url }) => {
  await authenticate(url);

  const id = params.personId;
  const [person, statistics, translate] = await Promise.all([
    getPerson({ id }),
    getPersonStatistics({ id }),
    getFormatter(),
  ]);

  return {
    person,
    statistics,
    meta: {
      title: person.name || translate('person'),
    },
  };
};
