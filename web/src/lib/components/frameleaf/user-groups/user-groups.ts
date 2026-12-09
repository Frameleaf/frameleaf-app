import { AlbumUserRole, UserGroupRole, type UserResponseDto } from '@frameleaf/sdk';
import type { MessageFormatter } from 'svelte-i18n';

/**
 * FL-805: household groups (FL-777) on the web. Helpers the Users settings and the share sheets share.
 *
 * A group's colour is stored by name ("green"); the eight are the prototype's `GROUP_COLOURS`
 * (household-data.mjs). A hex value saved by another client is used as it is.
 */
export const GROUP_COLOURS = [
  ['green', '#3f8f5f'],
  ['blue', '#3b7dd8'],
  ['purple', '#8a63d2'],
  ['pink', '#d6619b'],
  ['red', '#d9534f'],
  ['orange', '#e08a3c'],
  ['yellow', '#d9b23c'],
  ['grey', '#7a8088'],
] as const;

export type GroupColour = (typeof GROUP_COLOURS)[number][0];

export const DEFAULT_GROUP_COLOUR: GroupColour = 'green';

export const groupColourValue = (color?: string | null) => {
  const known = GROUP_COLOURS.find(([name]) => name === color?.toLowerCase());
  if (known) {
    return known[1];
  }
  return color && /^#[\da-f]{3,8}$/i.test(color) ? color : GROUP_COLOURS[0][1];
};

/** The swatch a stored colour picks in the form; an unknown value starts on the default. */
export const groupColourName = (color?: string | null): GroupColour =>
  GROUP_COLOURS.find(([name]) => name === color?.toLowerCase())?.[0] ?? DEFAULT_GROUP_COLOUR;

/** The mock's "Viewer" and "Contributor": a contributor is the album role `editor`. */
export const GROUP_ROLES = [UserGroupRole.Viewer, UserGroupRole.Editor] as const;
export type GroupRole = (typeof GROUP_ROLES)[number];

type Translate = MessageFormatter;

export const groupRoleLabel = ($t: Translate, role: string) =>
  role === AlbumUserRole.Editor ? $t('user_group_role_contributor') : $t('user_group_role_viewer');

export const groupRoleHelp = ($t: Translate, role: string) =>
  role === AlbumUserRole.Editor ? $t('user_group_role_contributor_help') : $t('user_group_role_viewer_help');

/**
 * "Taylor", "Taylor and Morgan", "Taylor, Morgan and Emma", "Taylor, Morgan and 2 others" (the mock's
 * `namesOf`): up to three names in the language's own list, more as two names and a count.
 */
export const groupNames = ($t: Translate, names: string[], locale?: string | null) => {
  const list = (items: string[]) => {
    try {
      return new Intl.ListFormat(locale ?? undefined, { style: 'long', type: 'conjunction' }).format(items);
    } catch {
      return items.join(', ');
    }
  };
  if (names.length <= 3) {
    return list(names);
  }
  return $t('user_group_names_others', { values: { names: names.slice(0, 2).join(', '), count: names.length - 2 } });
};

/** Someone who has an album or a space through a group, for the rows under it. */
export type GroupPerson = { user: UserResponseDto; role: AlbumUserRole | string; pending?: boolean };
