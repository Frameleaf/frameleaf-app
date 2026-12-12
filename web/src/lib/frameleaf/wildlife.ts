import type { WildlifeNameDto } from '@frameleaf/sdk';
import type { Translations } from 'svelte-i18n';

/**
 * Wildlife names (FL-1002): the rules the Info panel's Wildlife row, the chips in Explore and Pets
 * and the results page share, kept free of Svelte so they can be tested on their own.
 *
 * The names themselves come from the server's list and stay as they are; only the groups (Birds,
 * Mammals…) are said in the reader's language.
 */

/** How many photos the results page asks for at a time. */
export const WILDLIFE_PAGE_SIZE = 60;

/** How many names the "Not right?" list shows at once. */
export const WILDLIFE_CHOICE_LIMIT = 6;

const GROUP_KEYS = new Map<string, Translations>([
  ['Birds', 'wildlife_group_birds'],
  ['Mammals', 'wildlife_group_mammals'],
  ['Reptiles', 'wildlife_group_reptiles'],
  ['Amphibians', 'wildlife_group_amphibians'],
  ['Insects', 'wildlife_group_insects'],
]);

/** A group in the reader's language; a group this list doesn't know keeps the server's word. */
export const wildlifeGroupLabel = (group: string, translate: (key: Translations) => string): string => {
  const key = GROUP_KEYS.get(group);
  return key ? translate(key) : group;
};

/**
 * What the picker lists: with nothing typed, the closest names for this photo (best first); with
 * something typed, the names from the whole list that start with it first, then those that contain it.
 * The name the photo already has is never offered.
 */
export const wildlifeChoices = (
  closest: WildlifeNameDto[],
  all: WildlifeNameDto[],
  typed: string,
  current: string | null,
  limit = WILDLIFE_CHOICE_LIMIT,
): WildlifeNameDto[] => {
  const text = typed.trim().toLowerCase();
  const others = (list: WildlifeNameDto[]) => list.filter((item) => item.name !== current);
  if (!text) {
    return others(closest).slice(0, limit);
  }
  const starts: WildlifeNameDto[] = [];
  const contains: WildlifeNameDto[] = [];
  for (const item of others(all)) {
    const name = item.name.toLowerCase();
    if (name.startsWith(text) || name.includes(` ${text}`)) {
      starts.push(item);
    } else if (name.includes(text)) {
      contains.push(item);
    }
  }
  return [...starts, ...contains].slice(0, limit);
};
