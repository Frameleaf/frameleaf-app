import type { DateTimeLike, GithubLinkOptions, IfLike, MenuItemType } from './index.js';

export type QueryStringOptions = {
  skipEmptyStrings?: boolean;
  skipNullValues?: boolean;
};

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

export declare const asQueryString: (
  params?: Record<string, string | number | boolean | null | undefined>,
  options?: QueryStringOptions,
) => string;
export declare const asGithubLink: (options?: number | GithubLinkOptions) => { href: string; text: string };
export declare const resolveUrl: (url: string, currentHostname?: string) => string;
export declare const isExternalLink: (href: string) => boolean;
export declare const navigateTo: (url: string) => Promise<void>;
export declare const isMenuItemType: (item: unknown) => item is MenuItemType;
export declare const resolveMetadata: (
  site: SiteMetadata,
  page?: PageMetadata,
  article?: ArticleMetadata,
) => {
  type: 'article' | 'website';
  siteName: string;
  title: string;
  description: string;
  imageUrl: string | undefined;
  article:
    | {
        publishedTime: string | null;
        modifiedTime: string | null | undefined;
        expirationTime: string | null | undefined;
        authors: string[] | undefined;
        section: string | undefined;
        tags: string[] | undefined;
      }
    | undefined;
};
export declare const asText: (...items: unknown[]) => string;
export declare const isEnabled: (item: IfLike) => boolean;
