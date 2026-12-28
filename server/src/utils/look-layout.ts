import {
  DeepPartial,
  LOOK_FEATURES,
  LOOK_SPOTS,
  LOOK_VIEWS,
  LOOK_WORKSPACES,
  LookFeature,
  LookLayout,
  LookSpot,
  SIDEBAR_SECTIONS,
  UserPreferences,
} from 'src/types.js';

/** The most features the top bar takes, beside Library. */
export const LOOK_BAR_MAX = 5;

type LookView = (typeof LOOK_VIEWS)[number];

const USUAL_LISTS: Pick<LookLayout['lists'], 'main' | 'shared' | 'explore' | 'foot' | 'hidden'> = {
  main: ['favorites', 'bestPhotos', 'recentlyAdded', 'memories', 'people', 'places'],
  shared: ['feed', 'allShared', 'sharedLinks'],
  explore: [
    'explore',
    'tidy',
    'create',
    'prints',
    'documents',
    'tags',
    'folders',
    'libraryCare',
    'activity',
    'automations',
    'sentOut',
    'support',
  ],
  foot: ['locked', 'archive', 'trash'],
  hidden: [],
};

/** How each view is arranged until the account changes it. */
export const USUAL_LOOK_LAYOUTS: Record<LookView, LookLayout> = {
  everyday: {
    lists: { ...USUAL_LISTS, bar: [], used: [...LOOK_WORKSPACES] },
    sectionOrder: ['albums', 'shared', 'explore'],
    albumsCount: 5,
    recentAlbumsCount: 0,
    spacesCount: 5,
    allAlbums: true,
  },
  advanced: {
    lists: { ...USUAL_LISTS, bar: [...LOOK_WORKSPACES], used: [] },
    sectionOrder: ['albums', 'shared', 'explore'],
    albumsCount: 10,
    recentAlbumsCount: 5,
    spacesCount: 5,
    allAlbums: true,
  },
};

/**
 * A saved arrangement put right: every feature in one place and once, at most `LOOK_BAR_MAX` in the top bar, only
 * workspaces waiting to be used, unknown names dropped. A feature the arrangement does not name (one from a later
 * release) goes to its place in `usual`.
 */
export const tidyLookLayout = (
  saved: DeepPartial<Omit<LookLayout, 'lists' | 'sectionOrder'>> & {
    lists?: Partial<Record<LookSpot, string[]>>;
    sectionOrder?: string[];
  },
  usual: LookLayout,
): LookLayout => {
  const lists = Object.fromEntries(LOOK_SPOTS.map((spot) => [spot, [] as LookFeature[]])) as LookLayout['lists'];
  const waiting = new Set<string>(LOOK_FEATURES);
  const place = (feature: string, spot: LookSpot) => {
    const isFull = spot === 'bar' && lists.bar.length >= LOOK_BAR_MAX;
    const isRefused = spot === 'used' && !LOOK_WORKSPACES.some((workspace) => workspace === feature);
    if (!isFull && !isRefused && waiting.delete(feature)) {
      lists[spot].push(feature as LookFeature);
    }
  };

  for (const from of [saved.lists, usual.lists]) {
    for (const spot of LOOK_SPOTS) {
      for (const feature of from?.[spot] ?? []) {
        place(feature, spot);
      }
    }
  }
  // Its usual place was a full top bar: search still opens it.
  for (const feature of waiting) {
    place(feature, 'hidden');
  }

  const sections = new Set([...(saved.sectionOrder ?? []), ...usual.sectionOrder]);
  return {
    lists,
    sectionOrder: [...sections].filter((section) => SIDEBAR_SECTIONS.some((known) => known === section)) as never,
    albumsCount: saved.albumsCount ?? usual.albumsCount,
    recentAlbumsCount: saved.recentAlbumsCount ?? usual.recentAlbumsCount,
    spacesCount: saved.spacesCount ?? usual.spacesCount,
    allAlbums: saved.allAlbums ?? usual.allAlbums,
  };
};

/** The pages this account took out of the classic sidebar and top bar. Library care and Automations start out of it. */
const hiddenInClassic = (preferences: UserPreferences): LookFeature[] => {
  const { sidebar, topNav } = preferences;
  const shown: Partial<Record<LookFeature, boolean>> = {
    favorites: sidebar.favorites,
    bestPhotos: preferences.bestPhotos.sidebarWeb,
    recentlyAdded: preferences.recentlyAdded.sidebarWeb,
    memories: preferences.memories.sidebarWeb,
    people: preferences.people.sidebarWeb || preferences.pets.sidebarWeb,
    places: sidebar.places,
    explore: sidebar.explore,
    documents: sidebar.documents,
    tags: preferences.tags.sidebarWeb,
    folders: preferences.folders.sidebarWeb,
    feed: sidebar.feed,
    allShared: sidebar.allShared,
    sharedLinks: preferences.sharedLinks.sidebarWeb,
    boards: topNav.boards,
    studio: topNav.studio,
    // Out of the top bar until Clients is started, which is not somebody's choice.
    clients: topNav.clients || !preferences.clients.enabled,
    create: sidebar.create,
    tidy: sidebar.tidy,
    support: sidebar.support,
    locked: sidebar.locked,
    archive: sidebar.archive,
    trash: sidebar.trash,
  };
  return LOOK_FEATURES.filter((feature) => shown[feature] === false);
};

/** How `view` is arranged: as saved, or the usual way with what the classic look hides under Search Only. */
export const lookLayoutOf = (preferences: UserPreferences, view: LookView): LookLayout => {
  const saved = preferences.look.layouts[view];
  const usual = USUAL_LOOK_LAYOUTS[view];
  if (saved?.lists) {
    return tidyLookLayout(saved, usual);
  }
  const { sidebar } = preferences;
  return tidyLookLayout(
    {
      lists: { hidden: hiddenInClassic(preferences) },
      ...(!sidebar.allAlbums && { allAlbums: false }),
      ...(!sidebar.sharedSpaces && { spacesCount: 0 }),
      ...(!sidebar.recentAlbums && { recentAlbumsCount: 0 }),
      ...saved,
    },
    usual,
  );
};
