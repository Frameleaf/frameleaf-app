import srcset from 'srcset';
import { sanitizeSourceUrl } from './source-url';

export interface CaptureCandidate {
  id: string;
  url: string;
  width?: number;
  height?: number;
  kind: 'image';
  pageUrl: string;
  title: string;
}

export const discoveryLimits = {
  elements: 10_000,
  candidates: 1000,
  urlCharacters: 8 * 1024 * 1024,
  inlineCharacters: 256 * 1024,
};

export function candidateUrl(
  raw: string,
  baseUrl: string,
  pageUrl: string,
): string | null {
  if (!raw.trim() || raw.length > discoveryLimits.inlineCharacters) return null;
  try {
    const url = new URL(raw, baseUrl);
    if (url.username || url.password) return null;
    if (url.protocol === 'data:') {
      if (!/^data:image\/(?:png|jpeg|gif|webp|avif|svg\+xml)[;,]/i.test(raw))
        return null;
    } else if (url.protocol === 'blob:') {
      if (url.origin === 'null' || url.origin !== new URL(pageUrl).origin)
        return null;
    } else if (url.protocol !== 'https:' && url.protocol !== 'http:')
      return null;
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

function dimension(value: number | undefined): number | undefined {
  return value && Number.isFinite(value) && value > 0 ? value : undefined;
}

const FURNITURE_NAME =
  /(?:^|[^a-z])(?:logo|icon|favicon|sprite|avatar|emoji|badge|spinner|loader|placeholder|spacer|pixel|tracking)s?(?:[^a-z]|$)/i;
const FURNITURE_PLACE =
  'nav, header, footer, button, [role="navigation"], [role="banner"], [role="contentinfo"]';
/**
 * What a page is built from rather than what it shows: tracking pixels, spacers, icons, logos and
 * the pictures in its menus, header and footer. `width` and `height` are 0 when the page has not
 * said. A picture known to be 400 px wide or more is always kept, whatever it is called.
 */
export function furniture(
  element: Element,
  width: number,
  height: number,
  url: string,
): boolean {
  if (width > 0 && height > 0) {
    if (width <= 2 || height <= 2 || (width < 120 && height < 120)) return true;
  }
  if (width >= 400) return false;
  const file = /^data:/i.test(url)
    ? ''
    : (url.split(/[?#]/)[0].split('/').at(-1) ?? '');
  return (
    /\.(?:svg|ico)$/i.test(file) ||
    /^data:image\/svg/i.test(url) ||
    FURNITURE_NAME.test(
      `${element.getAttribute('class') ?? ''} ${element.id} ${element.getAttribute('alt') ?? ''} ${file}`,
    ) ||
    !!element.closest(FURNITURE_PLACE)
  );
}

/** Reads only the invoked document's available DOM; never loads images or traverses frames. */
export function collectCandidates(document: Document): CaptureCandidate[] {
  const candidates = new Map<string, CaptureCandidate>();
  const pageUrl = sanitizeSourceUrl(document.URL) ?? '';
  const title = document.title.slice(0, 4096);
  let urlCharacters = 0;
  const add = (raw: string, width?: number, height?: number) => {
    const url = candidateUrl(raw, document.baseURI, document.URL);
    if (!url) return;
    const previous = candidates.get(url);
    if (previous) {
      previous.width =
        Math.max(previous.width ?? 0, dimension(width) ?? 0) || undefined;
      previous.height =
        Math.max(previous.height ?? 0, dimension(height) ?? 0) || undefined;
      return;
    }
    if (
      candidates.size >= discoveryLimits.candidates ||
      urlCharacters + url.length > discoveryLimits.urlCharacters
    )
      return;
    urlCharacters += url.length;
    candidates.set(url, {
      id: `candidate-${candidates.size + 1}`,
      url,
      width: dimension(width),
      height: dimension(height),
      kind: 'image',
      pageUrl,
      title,
    });
  };
  const addSrcset = (raw: string | null) => {
    if (!raw || raw.length > 64 * 1024) return;
    for (const source of srcset.parse(raw)) add(source.url, source.width);
  };
  const walker = document.createTreeWalker(document.documentElement, 1);
  let element = walker.currentNode as Element | null;
  for (
    let count = 0;
    element && count < discoveryLimits.elements;
    count++, element = walker.nextNode() as Element | null
  ) {
    if (element.tagName === 'IMG') {
      const image = element as HTMLImageElement;
      // a lazy image's loaded size is its placeholder's, so the size it is shown at counts too
      // An image that has not loaded (or cannot, here) is laid out as a small broken-image box, so
      // only the size the page wrote down counts for it.
      const shown = (loaded: number, laid: number, name: string) =>
        loaded
          ? Math.max(loaded, laid || 0)
          : (dimension(Number(image.getAttribute(name))) ?? 0);
      const width = shown(image.naturalWidth, image.width, 'width');
      const height = shown(image.naturalHeight, image.height, 'height');
      const raw = image.getAttribute('src');
      const lazy = image.getAttribute('data-src');
      // One image is offered once, at its largest: not once per size the page can serve it at.
      const largest = [
        image.getAttribute('srcset'),
        image.getAttribute('data-srcset'),
        ...(image.parentElement?.tagName === 'PICTURE'
          ? [...image.parentElement.querySelectorAll('source')]
              .filter((source) => {
                const media = source.getAttribute('media');
                return (
                  !media || document.defaultView?.matchMedia(media).matches
                );
              })
              .map((source) => source.getAttribute('srcset'))
          : []),
      ]
        .flatMap((value) =>
          value && value.length <= 64 * 1024 ? srcset.parse(value) : [],
        )
        .reduce<ReturnType<typeof srcset.parse>[number] | undefined>(
          (best, source) =>
            !best ||
            (dimension(source.width) ?? 0) > (dimension(best.width) ?? 0) ||
            ((dimension(source.width) ?? 0) === (dimension(best.width) ?? 0) &&
              (dimension(source.density) ?? 0) > (dimension(best.density) ?? 0))
              ? source
              : best,
          undefined,
        );
      const best = largest?.url ?? lazy ?? (image.currentSrc || raw);
      if (!best || furniture(image, width, height, best)) continue;
      const href = image.closest('a[href]')?.getAttribute('href');
      const linked = href && candidateUrl(href, document.baseURI, document.URL);
      if (
        linked &&
        /^https?:/.test(linked) &&
        /^(?:jpeg|png|webp|avif|gif|svg|bmp|tiff?|hei[cf]|jxl|ico)$/.test(
          candidateFormat({ url: linked }) ?? '',
        )
      ) {
        add(linked);
      }
      add(best, Math.max(width, dimension(largest?.width) ?? 0), height);
      continue;
    }
    const background =
      document.defaultView?.getComputedStyle(element).backgroundImage ?? '';
    if (background === 'none' || !background) continue;
    if (background.length > discoveryLimits.inlineCharacters) continue;
    const box = element.getBoundingClientRect();
    // CSSOM serializes URL tokens; decode CSS escapes before applying the URL policy.
    for (const match of background.matchAll(
      /url\(\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|((?:\\.|[^)\\])*))\s*\)/gi,
    )) {
      const raw = (match[1] ?? match[2] ?? match[3])
        .trim()
        .replace(
          /\\([\da-f]{1,6}\s?|\r\n|[\n\r\f]|.)/gi,
          (_, escape: string) => {
            if (/^[\da-f]/i.test(escape)) {
              const code = Number.parseInt(escape.trim(), 16);
              return code === 0 ||
                code > 0x10ffff ||
                (code >= 0xd800 && code <= 0xdfff)
                ? '\uFFFD'
                : String.fromCodePoint(code);
            }
            return /^[\n\r\f]/.test(escape) ? '' : escape;
          },
        );
      if (!furniture(element, box.width, box.height, raw)) add(raw);
    }
  }
  return [...candidates.values()].sort(
    (a, b) => (b.width ?? 0) - (a.width ?? 0),
  );
}

const normalizeFormat = (value: string) =>
  value
    .toLowerCase()
    .replace(/^jpg$/, 'jpeg')
    .replace(/^svg\+xml$/, 'svg');

/** The format a candidate's address suggests (a page hint), such as "jpeg" or "svg". */
export function candidateFormat(
  candidate: Pick<CaptureCandidate, 'url'>,
): string | undefined {
  try {
    const url = new URL(candidate.url);
    const format =
      url.protocol === 'data:'
        ? /^data:image\/([^;,]+)/i.exec(url.href)?.[1]
        : /\.([a-z0-9]+)$/i.exec(url.pathname)?.[1];
    return format ? normalizeFormat(format) : undefined;
  } catch {
    return undefined;
  }
}

/** Dimensions and formats are page hints, not verified file metadata. */
export function filterCandidates(
  candidates: CaptureCandidate[],
  filters: { minWidth?: number; minHeight?: number; formats?: string[] },
): CaptureCandidate[] {
  return candidates.filter((candidate) => {
    if (filters.minWidth && (candidate.width ?? 0) < filters.minWidth)
      return false;
    if (filters.minHeight && (candidate.height ?? 0) < filters.minHeight)
      return false;
    if (!filters.formats?.length) return true;
    const format = candidateFormat(candidate);
    return Boolean(
      format &&
      filters.formats.some((value) => normalizeFormat(value) === format),
    );
  });
}
