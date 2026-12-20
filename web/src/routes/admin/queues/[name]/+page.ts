import { redirect } from '@sveltejs/kit';
import { fromQueueSlug, Route } from '$lib/route';
import { authenticate } from '$lib/utils/auth';
import type { PageLoad } from './$types';

const TEMPORARY_REDIRECT = 307;

export const load: PageLoad = async ({ params, url }) => {
  await authenticate(url, { admin: true });
  const queueName = fromQueueSlug(params.name);
  const destination = queueName ? Route.viewQueue({ name: queueName }) : Route.queues();
  redirect(TEMPORARY_REDIRECT, destination);
};
