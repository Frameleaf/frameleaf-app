import {
  getAllAlbums,
  getDevelopPresets,
  getTagById,
  getUserPlaces,
  LibraryViewScope,
  searchTags,
  searchUsers,
} from '@frameleaf/sdk';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';

/** The kinds of identifiers a workflow parameter can pick from (its schema's `uiHint.type`). */
export type WorkflowReferenceKind = 'TagId' | 'AlbumId' | 'UserId' | 'SpaceId' | 'PlaceId' | 'PresetId' | 'BoardId';
export type WorkflowReference = { id: string; label: string };

/** How many matches a picker shows for what was typed. */
export const WORKFLOW_REFERENCE_RESULTS = 20;

const REFERENCE_KINDS: readonly unknown[] = [
  'TagId',
  'AlbumId',
  'UserId',
  'SpaceId',
  'PlaceId',
  'PresetId',
  'BoardId',
] satisfies WorkflowReferenceKind[];
export const isWorkflowReferenceKind = (value: unknown): value is WorkflowReferenceKind =>
  REFERENCE_KINDS.includes(value);

// Names already read on this page, so a saved workflow's choices are resolved once. They are kept per
// account: a lookup is filed under the account that started it, so a response that lands after a
// sign-out or account switch can never answer the next account. A session lock forgets them all
// (an unlocked session can read tags and albums a locked one cannot), and a lookup that was out when
// the lock came neither files nor returns what it read.
const names = new Map<string, string>();
let generation = 0;
let listening = false;
type Scope = { owner: string; generation: number };

/** Forget every name read so far; lookups already out are ignored when they land. */
export const forgetWorkflowReferences = () => {
  generation++;
  names.clear();
};

const scope = (): Scope => {
  if (!listening) {
    listening = true;
    eventManager.on({ SessionLocked: forgetWorkflowReferences, SessionLockedRemote: forgetWorkflowReferences });
  }
  return { owner: authManager.authenticated ? authManager.user.id : '', generation };
};
const current = (from: Scope) => from.generation === generation;
const key = (owner: string, kind: WorkflowReferenceKind, id: string) => `${owner}:${kind}:${id}`;
const remember = (from: Scope, kind: WorkflowReferenceKind, items: WorkflowReference[]) => {
  if (!current(from)) {
    return [];
  }
  for (const item of items) {
    names.set(key(from.owner, kind, item.id), item.label);
  }
  return items;
};

/**
 * FL-647: the tags or albums whose name contains what was typed, read from the server a page at a
 * time instead of loading every tag and album when the designer opens.
 */
export const searchWorkflowReferences = async (
  kind: WorkflowReferenceKind,
  text: string,
  signal?: AbortSignal,
): Promise<WorkflowReference[]> => {
  const from = scope();
  const search = text.trim() || undefined;
  if (kind === 'TagId') {
    const tags = await searchTags({ search, take: WORKFLOW_REFERENCE_RESULTS }, { signal });
    return remember(
      from,
      kind,
      tags.map((tag) => ({ id: tag.id, label: tag.value })),
    );
  }
  if (kind === 'UserId') {
    // FL-1972: the people this account can share with, never itself
    const needle = search?.toLowerCase();
    const users = await searchUsers({}, { signal });
    const self = from.owner;
    remember(
      from,
      kind,
      users.map((user) => ({ id: user.id, label: user.name })),
    );
    return users
      .filter((user) => user.id !== self && (!needle || user.name.toLowerCase().includes(needle)))
      .slice(0, WORKFLOW_REFERENCE_RESULTS)
      .map((user) => ({ id: user.id, label: user.name }));
  }
  if (kind === 'PlaceId' || kind === 'PresetId') {
    // FL-1973: a person has a handful of named places and presets, read whole and matched here
    const needle = search?.toLowerCase();
    const items =
      kind === 'PlaceId'
        ? (await getUserPlaces({ signal })).map((place) => ({ id: place.id, label: place.name }))
        : (await getDevelopPresets({ signal })).map((preset) => ({ id: preset.id, label: preset.name }));
    remember(from, kind, items);
    return items
      .filter((item) => !needle || item.label.toLowerCase().includes(needle))
      .slice(0, WORKFLOW_REFERENCE_RESULTS);
  }
  // a shared space is an album of the kind "space", and a Board an album kept in Boards; the album
  // picker still lists every album
  const albums = await getAllAlbums(
    {
      search,
      take: kind === 'SpaceId' ? 100 : WORKFLOW_REFERENCE_RESULTS,
      ...(kind === 'BoardId' && { libraryScope: LibraryViewScope.Design }),
    },
    { signal },
  );
  return remember(
    from,
    kind,
    albums
      .filter((album) => kind !== 'SpaceId' || album.kind === 'space')
      .slice(0, WORKFLOW_REFERENCE_RESULTS)
      .map((album) => ({ id: album.id, label: album.albumName })),
  );
};

/** The names of chosen identifiers; one that cannot be read (deleted, not the caller's) is left out. */
export const resolveWorkflowReferences = async (
  kind: WorkflowReferenceKind,
  ids: readonly string[],
): Promise<WorkflowReference[]> => {
  const from = scope();
  const unknown = [...new Set(ids)].filter((id) => !names.has(key(from.owner, kind, id)));
  if (unknown.length > 0) {
    if (kind === 'PlaceId' || kind === 'PresetId') {
      try {
        await searchWorkflowReferences(kind, '');
      } catch {
        // shown as an unavailable selection
      }
    } else if (kind === 'UserId') {
      try {
        const users = await searchUsers({});
        remember(
          from,
          kind,
          users.map((user) => ({ id: user.id, label: user.name })),
        );
      } catch {
        // shown as an unavailable selection
      }
    } else {
      await Promise.all(
        unknown.map(async (id) => {
          try {
            if (kind === 'TagId') {
              const tag = await getTagById({ id });
              remember(from, kind, [{ id: tag.id, label: tag.value }]);
            } else {
              const [album] = await getAllAlbums({ id });
              if (album) {
                remember(from, kind, [{ id: album.id, label: album.albumName }]);
              }
            }
          } catch {
            // shown as an unavailable selection
          }
        }),
      );
    }
  }
  if (!current(from)) {
    return [];
  }
  return ids.flatMap((id) => {
    const label = names.get(key(from.owner, kind, id));
    return label === undefined ? [] : [{ id, label }];
  });
};

/** Tests: forget the names read so far. */
export const clearWorkflowReferenceNames = forgetWorkflowReferences;
