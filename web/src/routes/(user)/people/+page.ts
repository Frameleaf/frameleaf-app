import { getAllPeople, PeopleSort } from '@frameleaf/sdk';
import { QueryParameter } from '$lib/constants';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad } from './$types';
import { PEOPLE_PAGE_SIZE } from './people-page';

export const load = (async ({ url }) => {
  await authenticate(url);

  const name = url.searchParams.get(QueryParameter.SEARCHED_PEOPLE)?.trim();
  const people = await getAllPeople({
    withHidden: true,
    size: PEOPLE_PAGE_SIZE,
    sort: PeopleSort.Name,
    ...(name && { name }),
  });
  const $t = await getFormatter();

  return {
    people,
    meta: {
      title: $t('people'),
    },
  };
}) satisfies PageLoad;
