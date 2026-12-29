/** Stand-in for `$app/state` whose address changes with `turnTo`, as `goto` does. */
export const page = $state({ url: new URL('http://localhost/people'), params: {}, route: { id: null } });
export const turnTo = (url: string | URL) => {
  page.url = new URL(url, page.url);
};
