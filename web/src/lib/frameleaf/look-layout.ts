import {
  LookFeature,
  type LookLayoutResponse,
  type LookListsResponse,
  LookView,
  type LookWorkspace,
  SidebarSection,
  type UserPreferencesResponseDto,
} from '@frameleaf/sdk';
import {
  mdiAccountMultipleOutline,
  mdiBriefcaseOutline,
  mdiExportVariant,
  mdiLockOutline,
  mdiMapMarkerOutline,
  mdiMovieEditOutline,
  mdiProgressClock,
  mdiViewDashboardOutline,
} from '@mdi/js';
import type { Translations } from 'svelte-i18n';
import {
  buildRailSections,
  defaultRailCapabilities,
  type RailDestination,
  type RailSection,
} from '$lib/frameleaf/navigation';
import { Route } from '$lib/route';
import { withBase } from '$lib/utils/base-path';

/**
 * Frameleaf 2.0 (FL-2481): where each page appears in the sidebar and the top bar, per view. The account keeps the
 * layout (`look.layouts`) and the server puts it right (server/src/utils/look-layout.ts); this reads and changes it.
 */
export type LookLayout = LookLayoutResponse;
export type LookSpot = keyof LookListsResponse;

/** Library is always there too. More than this pushes the search box off a laptop's top bar. */
export const LOOK_BAR_MAX = 5;

export const LOOK_SPOTS: readonly { id: LookSpot; labelKey: Translations }[] = [
  { id: 'main', labelKey: 'frameleaf_look_spot_main' },
  { id: 'shared', labelKey: 'shared' },
  { id: 'explore', labelKey: 'frameleaf_look_explore_and_tools' },
  { id: 'foot', labelKey: 'frameleaf_look_spot_foot' },
  { id: 'bar', labelKey: 'frameleaf_look_spot_bar' },
  { id: 'used', labelKey: 'frameleaf_look_spot_used' },
  { id: 'hidden', labelKey: 'frameleaf_look_spot_hidden' },
];

export const LOOK_BLOCKS: Record<SidebarSection, Translations> = {
  [SidebarSection.Albums]: 'albums',
  [SidebarSection.Shared]: 'shared',
  [SidebarSection.Explore]: 'frameleaf_look_explore_and_tools',
};

export const LOOK_WORKSPACES = [
  LookFeature.Boards,
  LookFeature.Studio,
  LookFeature.Clients,
] as const satisfies readonly LookFeature[];
export const isWorkspace = (id: LookFeature): boolean => (LOOK_WORKSPACES as readonly LookFeature[]).includes(id);

const LISTS = {
  main: [
    LookFeature.Favorites,
    LookFeature.BestPhotos,
    LookFeature.RecentlyAdded,
    LookFeature.Memories,
    LookFeature.People,
    LookFeature.Places,
  ],
  shared: [LookFeature.Feed, LookFeature.AllShared, LookFeature.SharedLinks],
  explore: [
    LookFeature.Explore,
    LookFeature.Tidy,
    LookFeature.Create,
    LookFeature.Prints,
    LookFeature.Documents,
    LookFeature.Tags,
    LookFeature.Folders,
    LookFeature.LibraryCare,
    LookFeature.Activity,
    LookFeature.Automations,
    LookFeature.SentOut,
    LookFeature.Support,
  ],
  foot: [LookFeature.Locked, LookFeature.Archive, LookFeature.Trash],
  hidden: [],
};
const SECTION_ORDER = [SidebarSection.Albums, SidebarSection.Shared, SidebarSection.Explore];

/** The server's own usual layouts (`USUAL_LOOK_LAYOUTS`), for "Back to the usual layout". */
export const USUAL_LOOK_LAYOUTS: Record<LookView, LookLayout> = {
  [LookView.Everyday]: {
    lists: { ...LISTS, bar: [], used: [...LOOK_WORKSPACES] },
    sectionOrder: SECTION_ORDER,
    albumsCount: 5,
    recentAlbumsCount: 0,
    spacesCount: 5,
    allAlbums: true,
  },
  [LookView.Advanced]: {
    lists: { ...LISTS, bar: [...LOOK_WORKSPACES], used: [] },
    sectionOrder: SECTION_ORDER,
    albumsCount: 10,
    recentAlbumsCount: 5,
    spacesCount: 5,
    allAlbums: true,
  },
};

/** What the server and the account make available. A page that is off leaves the sidebar, the top bar and search. */
export interface LookAvailability {
  search: boolean;
  map: boolean;
  trash: boolean;
  prints: boolean;
  /** The server or the person has a licence, so there is nothing left to ask. */
  supporter: boolean;
  use: {
    bestPhotos: boolean;
    folders: boolean;
    memories: boolean;
    people: boolean;
    sharedLinks: boolean;
    tags: boolean;
  };
}

export const lookUseOf = (preferences: UserPreferencesResponseDto | undefined): LookAvailability['use'] => ({
  bestPhotos: preferences?.bestPhotos?.enabled ?? true,
  folders: preferences?.folders.enabled ?? false,
  memories: preferences?.memories.enabled ?? false,
  people: preferences?.people.enabled ?? false,
  sharedLinks: preferences?.sharedLinks.enabled ?? false,
  tags: preferences?.tags.enabled ?? false,
});

/** 2.0 names a page as a name ("People and Pets"), and draws a few with another icon. */
const IN_LOOK2: Partial<Record<LookFeature, Partial<Pick<RailDestination, 'labelKey' | 'icon'>>>> = {
  [LookFeature.RecentlyAdded]: { labelKey: 'frameleaf_look_name_recently_added' },
  [LookFeature.People]: { labelKey: 'frameleaf_look_name_people_pets', icon: mdiAccountMultipleOutline },
  [LookFeature.Places]: { labelKey: 'frameleaf_look_name_places_map', icon: mdiMapMarkerOutline },
  [LookFeature.Feed]: { labelKey: 'frameleaf_look_name_feed' },
  [LookFeature.AllShared]: { labelKey: 'frameleaf_look_name_all_shared' },
  [LookFeature.SharedLinks]: { labelKey: 'frameleaf_look_name_shared_links' },
  [LookFeature.Prints]: { labelKey: 'frameleaf_look_name_prints' },
  [LookFeature.LibraryCare]: { labelKey: 'frameleaf_look_name_library_care' },
  [LookFeature.Locked]: { icon: mdiLockOutline },
};

type LookDestination = RailDestination & { id: LookFeature };

/**
 * Every page this account can open, by feature.
 */
export const lookDestinations = ({
  use,
  supporter,
  ...server
}: LookAvailability): Map<LookFeature, LookDestination> => {
  const pages = buildRailSections({ ...server, ...use, pets: true, recentlyAdded: true }).flatMap(
    ({ destinations }) => destinations,
  );
  const workspaces: RailDestination[] = [
    { id: 'boards', labelKey: 'frameleaf_pro_title', icon: mdiViewDashboardOutline, href: withBase('/pro') },
    { id: 'studio', labelKey: 'frameleaf_studio_title', icon: mdiMovieEditOutline, href: Route.studioProjects() },
    { id: 'clients', labelKey: 'frameleaf_photography', icon: mdiBriefcaseOutline, href: Route.photography() },
    { id: 'activity', labelKey: 'activity', icon: mdiProgressClock, href: Route.activity() },
    {
      id: 'sentOut',
      labelKey: 'frameleaf_look_name_sent_out',
      icon: mdiExportVariant,
      href: withBase('/develop-batches'),
    },
  ];
  const known = new Set<string>(Object.values(LookFeature));
  const shown = [...pages, ...workspaces].filter(
    ({ id }) => known.has(id) && (id !== 'bestPhotos' || use.bestPhotos) && !(id === 'support' && supporter),
  ) as LookDestination[];
  return new Map(
    shown.map((page) => {
      const names: Partial<RailDestination> = { ...IN_LOOK2[page.id] };
      if (page.id === LookFeature.People && !use.people) {
        names.labelKey = 'frameleaf_pets_title';
      }
      if (page.id === LookFeature.Places && !server.map) {
        delete names.labelKey;
      }
      return [page.id, { ...page, ...names } as LookDestination];
    }),
  );
};

type Pages = ReadonlyMap<LookFeature, unknown>;

export const listed = (layout: LookLayout, pages: Pages, spot: LookSpot) =>
  layout.lists[spot].filter((id) => pages.has(id));

/** What the top bar shows beside Library: its own features, then the workspaces that wait until they are used. */
export const barOf = (layout: LookLayout, pages: Pages, used: readonly LookWorkspace[]): LookFeature[] => [
  ...listed(layout, pages, 'bar'),
  ...listed(layout, pages, 'used').filter((id) => (used as readonly string[]).includes(id)),
];

/** The sidebar's sections, in the shape the rail draws. Settings stays first at the foot. */
export const look2RailSections = (
  layout: LookLayout,
  pages: ReadonlyMap<LookFeature, LookDestination>,
): RailSection[] => {
  const fixed = buildRailSections(defaultRailCapabilities()).flatMap(({ destinations }) => destinations);
  const page = (id: RailDestination['id']) => fixed.find((entry) => entry.id === id)!;
  const inSpot = (spot: LookSpot) => listed(layout, pages, spot).map((id) => pages.get(id)!);
  return [
    { id: 'library', destinations: [page('library'), ...inSpot('main')] },
    ...layout.sectionOrder.map((id): RailSection => ({
      id,
      labelKey: LOOK_BLOCKS[id],
      destinations:
        id === SidebarSection.Albums
          ? [{ ...page('allAlbums'), labelKey: 'frameleaf_look_name_all_albums' }]
          : inSpot(id),
    })),
    { id: 'footer', destinations: [page('settings'), ...inSpot('foot')] },
  ].filter(({ id, destinations }) => id !== 'explore' || destinations.length > 0) as RailSection[];
};

export const spotOf = (layout: LookLayout, id: LookFeature): LookSpot =>
  LOOK_SPOTS.find((spot) => layout.lists[spot.id].includes(id))?.id ?? 'hidden';

/** `id` put in `spot`, before `beforeId` or last. The same layout back when the top bar is full. */
export const putFeature = (
  layout: LookLayout,
  id: LookFeature,
  spot: LookSpot,
  beforeId?: LookFeature | null,
): LookLayout => {
  const { bar } = layout.lists;
  if (id === beforeId || (spot === 'bar' && !bar.includes(id) && bar.length >= LOOK_BAR_MAX)) {
    return layout;
  }
  const lists = Object.fromEntries(
    Object.entries(layout.lists).map(([key, ids]) => [key, ids.filter((other) => other !== id)]),
  ) as LookListsResponse;
  const at = beforeId ? lists[spot].indexOf(beforeId) : -1;
  lists[spot].splice(at === -1 ? lists[spot].length : at, 0, id);
  return { ...layout, lists };
};

/** `id` one place along among `ids`; the same list back at either end. */
export const step = <T>(ids: readonly T[], id: T, by: -1 | 1): T[] => {
  const to = ids.indexOf(id) + by;
  if (!ids.includes(id) || to < 0 || to >= ids.length) {
    return [...ids];
  }
  const next = ids.filter((other) => other !== id);
  next.splice(to, 0, id);
  return next;
};

/** `id` dropped on `targetId`, landing before or after it. */
export const dropFeature = (
  layout: LookLayout,
  id: LookFeature,
  targetId: LookFeature,
  where: 'before' | 'after',
): LookLayout => {
  if (id === targetId) {
    return layout;
  }
  const spot = spotOf(layout, targetId);
  const ids = layout.lists[spot].filter((other) => other !== id);
  return putFeature(layout, id, spot, where === 'before' ? targetId : ids[ids.indexOf(targetId) + 1]);
};

/** One place up or down among the pages that show. Ones that do not show are skipped, and go last. */
export const stepFeature = (layout: LookLayout, pages: Pages, id: LookFeature, by: -1 | 1): LookLayout => {
  const spot = spotOf(layout, id);
  const shown = step(listed(layout, pages, spot), id, by);
  return {
    ...layout,
    lists: { ...layout.lists, [spot]: [...shown, ...layout.lists[spot].filter((other) => !pages.has(other))] },
  };
};

/** This layout for the other view, which keeps its own rule for Boards, Studio and Clients. */
export const forView = (layout: LookLayout, view: LookView): LookLayout => {
  const { bar, used, hidden } = layout.lists;
  if (view === LookView.Everyday || used.length === 0) {
    return layout;
  }
  const next = [...bar, ...used].slice(0, LOOK_BAR_MAX);
  return {
    ...layout,
    lists: {
      ...layout.lists,
      bar: next,
      hidden: [...hidden, ...used.filter((id) => !next.includes(id))],
      used: [],
    },
  };
};
