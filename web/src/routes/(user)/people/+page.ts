import { getAllPeople, type PeopleSort } from '@frameleaf/sdk';
import { get } from 'svelte/store';
import { QueryParameter } from '$lib/constants';
import { asPeopleGridSort } from '$lib/frameleaf/people';
import { peopleGridSort } from '$lib/stores/preferences.store';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad } from './$types';
import { PEOPLE_PAGE_SIZE } from './people-page';

export const load: PageLoad = async ({ url }) => {
  await authenticate(url);

  const searchName = url.searchParams.get(QueryParameter.SEARCHED_PEOPLE)?.trim();
  const preferredSort = asPeopleGridSort(get(peopleGridSort)) as PeopleSort;

  const [people, translate] = await Promise.all([
    getAllPeople({
      withHidden: true,
      size: PEOPLE_PAGE_SIZE,
      sort: preferredSort,
      ...(searchName && { name: searchName }),
    }),
    getFormatter(),
  ]);

  return {
    people,
    meta: {
      title: translate('people'),
    },
  };
};
