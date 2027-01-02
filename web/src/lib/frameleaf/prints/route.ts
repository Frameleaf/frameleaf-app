/**
 * The Prints & books address (`/prints?view=…`), as the approved mock's: one page with four tabs and its
 * flows. Keys left out are dropped, so links stay clean and every state has its own address.
 *
 *   view=home|product|design|projects|basket|orders|order|book|calendar|checkout
 *   home:     category=<store category>
 *   product:  product=<store product>
 *   design:   project=<id>, or a new one: product=<store product>  variant=<id>  photos=<asset ids>  copies=<n>
 *             step=check
 *   order:    step=product|crop  photos=<asset ids>  product=<catalogue product>  variant=<size>,<finish>  copies=<n>
 *   checkout: step=address|shipping|payment|done  order=<placed order id>
 *   orders:   order=<id>  dialog=problem
 *   book:     source=album:<id>|memory:<id> (starts a new book, then becomes project=<id>)
 *             project=<id>  step=preview|edit  spread=cover|<spread id>  dialog=swap|layout|source
 *   calendar: project=<id>  month=1…12  dialog=swap
 */
export const PRINTS_VIEWS = [
  'home',
  'product',
  'design',
  'projects',
  'basket',
  'orders',
  'order',
  'book',
  'calendar',
  'checkout',
] as const;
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
  'category',
  'product',
  'variant',
  'copies',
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

/** Where a saved project opens. With a store, books and calendars made before it open in the designer too. */
export const projectRoute = ({ id, kind }: { id: string; kind?: string }, hasStore: boolean): PrintsRoute =>
  hasStore || kind === 'design'
    ? { view: 'design', project: id }
    : kind === 'calendar'
      ? { view: 'calendar', project: id, month: '1' }
      : { view: 'book', project: id, step: 'edit', spread: 'cover' };
