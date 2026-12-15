import { getAllPeople, type PeopleSort } from '@frameleaf/sdk';
import { get } from 'svelte/store';
import { QueryParameter } from '$lib/constants';
import { asPeopleGridSort } from '$lib/frameleaf/people';
import { peopleGridSort } from '$lib/stores/preferences.store';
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
    // the order last chosen on the page; its values are the server's own
    sort: asPeopleGridSort(get(peopleGridSort)) as PeopleSort,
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
