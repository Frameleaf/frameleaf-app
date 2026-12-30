import type { Handle } from '@sveltejs/kit/hooks';
import GoogleSans from '$lib/assets/fonts/GoogleSans/GoogleSans.ttf?url';
import InstrumentSans from '$lib/assets/fonts/InstrumentSans/instrument-sans-latin-400-normal.woff2?url';

/** Injects the resolved URL of each look's bundled font into app.html during prerender/build. */
export const handle = (({ event, resolve }) =>
  resolve(event, {
    transformPageChunk: ({ html }) =>
      html.replace('%app.font%', () => GoogleSans).replace('%app.font2%', () => InstrumentSans),
  })) satisfies Handle;
