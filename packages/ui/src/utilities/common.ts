import { goto } from '$app/navigation';
import {
  MenuItemType,
  type DateTimeLike,
  type GithubLinkOptions,
  type GithubLinkType,
  type IfLike,
} from '../types.js';

export type QueryStringOptions = {
  skipEmptyStrings?: boolean;
  skipNullValues?: boolean;
};

export const asQueryString = (
  params?: Record<string, string | number | boolean | null | undefined>,
  options?: QueryStringOptions,
): string => {
  const { skipEmptyStrings = true, skipNullValues = true } = options ?? {};
  let query = '';
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value === undefined || (skipNullValues && value === null) || (skipEmptyStrings && value === '')) {
      continue;
    }
    query += `${query ? '&' : '?'}${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`;
  }
  return query;
};

const GITHUB_URL_TYPES: Record<GithubLinkType, string> = {
  issue: 'issues',
  pr: 'pull',
  discussion: 'discussions',
};

export const asGithubLink = (options?: number | GithubLinkOptions): { href: string; text: string } => {
  const {
    org = 'Frameleaf',
    repo = 'frameleaf-app',
    number,
    type = 'pr',
  } = typeof options === 'number' ? { number: options } : (options ?? {});
  const text =
    org === 'Frameleaf' && repo === 'frameleaf-app'
      ? `#${number}`
      : org === 'Frameleaf' || org === repo
        ? `${repo}/#${number}`
        : `${org}/${repo}#${number}`;
  return {
    href: `https://github.com/${org}/${repo}/${GITHUB_URL_TYPES[type]}/${number}`,
    text,
  };
};

export const resolveUrl = (url: string, _currentHostname?: string): string => {
  try {
    const current = globalThis.location;
    const target = new URL(url, current.href);
    return target.origin === current.origin ? url : target.href;
  } catch {
    return url;
  }
};

export const isExternalLink = (href: string): boolean => {
  try {
    const current = globalThis.location;
    return new URL(href, current.href).origin !== current.origin;
  } catch {
    return false;
  }
};

export const navigateTo = async (url: string): Promise<void> => {
  const target = resolveUrl(url);
  if (isExternalLink(target)) {
    globalThis.open(target, '_blank', 'noreferrer');
    return;
  }
  await goto(target);
};

export const isMenuItemType = (item: unknown): item is MenuItemType => item === MenuItemType.Divider;

export type SiteMetadata = {
  title: string;
  description: string;
  imageUrl?: string;
};

export type PageMetadata = {
  title: string;
  description?: string;
  imageUrl?: string;
};

export type ArticleMetadata = {
  publishedTime: DateTimeLike;
  modifiedTime?: DateTimeLike;
  expirationTime?: DateTimeLike;
  authors?: string[];
  section?: string;
  tags?: string[];
};

export const resolveMetadata = (site: SiteMetadata, page?: PageMetadata, article?: ArticleMetadata) => {
  const title = page ? `${page.title} | ${site.title}` : site.title;
  const description = page?.description ?? site.description;
  const imageUrl = page?.imageUrl ?? site?.imageUrl;
  const siteName = page ? `${site.title} — ${site.description}` : site.title;
  return {
    type: article ? ('article' as const) : ('website' as const),
    siteName,
    title,
    description,
    imageUrl,
    article: article
      ? {
          publishedTime: article.publishedTime.toISO(),
          modifiedTime: article.modifiedTime?.toISO(),
          expirationTime: article.expirationTime?.toISO(),
          authors: article.authors,
          section: article.section,
          tags: article.tags,
        }
      : undefined,
  };
};

export const asText = (...items: unknown[]): string => {
  let text = '';
  let separator = '';
  for (const item of items) {
    if (item === undefined || item === null) {
      continue;
    }
    text += separator + String(item);
    separator = '|';
  }
  return text.toLowerCase();
};

export const isEnabled = ({ $if }: IfLike): boolean => !$if || !!$if();
