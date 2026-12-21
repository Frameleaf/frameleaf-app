import { twMerge } from 'tailwind-merge';
import type { Color, IconLike } from '../types.js';

export const cleanClass = (...classNames: unknown[]): string => {
  let classes = '';
  for (const name of classNames) {
    if (typeof name !== 'string' || name === '') {
      continue;
    }
    classes += `${classes ? ' ' : ''}${name}`;
  }
  return twMerge(classes);
};

export const withPrefix = (key: string): string => `frameleaf-ui-${key}`;

let nextId = 0;
export const generateId = (): string => `ui-id-${nextId++}`;

export const isIconLike = (icon: unknown): icon is IconLike =>
  typeof icon === 'string' || (icon !== null && typeof icon === 'object' && 'path' in icon);

export const resolveIcon = ({
  icons,
  color,
  override,
  fallback,
}: {
  icons: Partial<Record<Color, IconLike>>;
  color: Color;
  override?: IconLike | false;
  fallback?: IconLike;
}): IconLike | undefined => (override === false ? undefined : override || (icons[color] ?? fallback));

export const asArray = <T>(items?: T | T[] | false | null): T[] =>
  Array.isArray(items) ? items : items ? [items] : [];

const HTML_CHARACTERS = /[&<>"']/g;
const HTML_ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export const escapeHtml = (text: string): string =>
  text.replace(HTML_CHARACTERS, (character) => HTML_ENTITIES[character] ?? character);

const REGEXP_CHARACTERS = /[.*+?^${}()|[\]\\]/g;
const escapeRegExp = (value: string): string => value.replace(REGEXP_CHARACTERS, '\\$&');

export const highlightHtml = (text: string, highlights: string[]): string => {
  const terms = highlights
    .filter(Boolean)
    .toSorted((left, right) => right.length - left.length)
    .map(escapeRegExp);

  if (terms.length === 0) {
    return escapeHtml(text);
  }

  const pattern = new RegExp(terms.join('|'), 'gi');
  let html = '';
  let offset = 0;

  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    html += `${escapeHtml(text.slice(offset, start))}<mark>${escapeHtml(match[0])}</mark>`;
    offset = start + match[0].length;
  }

  return html + escapeHtml(text.slice(offset));
};
