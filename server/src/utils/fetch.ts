import { serverVersion } from 'src/constants.js';

export function configureUserAgent(): void {
  const baseFetch = fetch;
  const defaultAgent = `frameleaf-server/${serverVersion}`;

  // eslint-disable-next-line unicorn/no-global-object-property-assignment
  globalThis.fetch = (input, init) => {
    const sourceHeaders = init?.headers === undefined && input instanceof Request ? input.headers : init?.headers;
    const headers = new Headers(sourceHeaders);
    if (!headers.has('User-Agent')) {
      headers.set('User-Agent', defaultAgent);
    }
    return baseFetch(input, { ...init, headers });
  };
}
