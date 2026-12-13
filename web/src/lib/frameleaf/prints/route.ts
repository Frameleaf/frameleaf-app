/**
 * The Prints & books address (`/prints?view=…`), as the approved mock's: one page with four tabs and its
 * flows. Keys left out are dropped, so links stay clean and every state has its own address.
 *
 *   view=home|projects|basket|orders|order|book|calendar|checkout
 *   order:    step=product|crop  photos=<asset ids>
 *   checkout: step=address|shipping|payment|done  order=<placed order id>
 *   orders:   order=<id>  dialog=problem
 *   book:     source=album:<id>|memory:<id> (starts a new book, then becomes project=<id>)
 *             project=<id>  step=preview|edit  spread=cover|<spread id>  dialog=swap|layout|source
 *   calendar: project=<id>  month=1…12  dialog=swap
 */
export const PRINTS_VIEWS = ['home', 'projects', 'basket', 'orders', 'order', 'book', 'calendar', 'checkout'] as const;
export type PrintsView = (typeof PRINTS_VIEWS)[number];
export const PRINTS_ROUTE_KEYS = [
  'view',
  'step',
  'order',
  'project',
  'dialog',
  'photos',
  'spread',
  'month',
  'source',
] as const;
export type PrintsRoute = { view: PrintsView } & Partial<
  Record<Exclude<(typeof PRINTS_ROUTE_KEYS)[number], 'view'>, string>
>;

export function readPrintsRoute(params: Pick<URLSearchParams, 'get'>): PrintsRoute {
  const view = params.get('view') as PrintsView | null;
  const route: PrintsRoute = { view: view && PRINTS_VIEWS.includes(view) ? view : 'home' };
  for (const key of PRINTS_ROUTE_KEYS) {
    const value = params.get(key);
    if (key !== 'view' && value) {
      route[key] = value;
    }
  }
  return route;
}

/** The query string for a route; `home` is the page's own address. */
export function printsSearch(route: PrintsRoute): string {
  const params = new URLSearchParams();
  for (const key of PRINTS_ROUTE_KEYS) {
    const value = route[key];
    if (value && !(key === 'view' && value === 'home')) {
      params.set(key, value);
    }
  }
  const search = params.toString();
  return search ? `?${search}` : '';
}
