import type { Handle } from '@sveltejs/kit/hooks';
import GoogleSans from '$lib/assets/fonts/GoogleSans/GoogleSans.ttf?url';

/** Injects the resolved bundled font asset URL into app.html during prerender/build. */
export const handle = (({ event, resolve }) =>
  resolve(event, {
    transformPageChunk: ({ html }) => html.replace('%app.font%', () => GoogleSans),
  })) satisfies Handle;
