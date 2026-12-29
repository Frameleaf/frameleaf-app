/**
 * Settings' pages in Frameleaf 2.0 (FL-2492): what each is called, which view lists it, and which one an address
 * belongs to. The addresses, the pages behind them and who may open them stay `settings-areas.ts`'s.
 */
import { LookView } from '@frameleaf/sdk';
import {
  mdiAccountGroupOutline,
  mdiAccountLockOutline,
  mdiAccountMultipleOutline,
  mdiAccountOutline,
  mdiBackupRestore,
  mdiBellOutline,
  mdiChartTimelineVariant,
  mdiCloudOutline,
  mdiCogOutline,
  mdiDesktopTowerMonitor,
  mdiFolderOutline,
  mdiHarddisk,
  mdiHistory,
  mdiImageSearchOutline,
  mdiMovieOpenOutline,
  mdiProgressClock,
  mdiRobotOutline,
  mdiServerOutline,
  mdiShieldCheckOutline,
  mdiShieldLockOutline,
  mdiTrayArrowDown,
  mdiWeatherNight,
} from '@mdi/js';
import type { Translations } from 'svelte-i18n';
import { commandCenterUrl, isBackupSection, type SettingsAreaId } from '$lib/frameleaf/settings-areas';
import { isImportTool } from '$lib/frameleaf/utilities';
import { Route } from '$lib/route';

export type SettingsPageId =
  | 'home'
  | 'look'
  | 'signIn'
  | 'notifications'
  | 'import'
  | 'storage'
  | 'libraries'
  | 'search'
  | 'editing'
  | 'care'
  | 'automations'
  | 'analytics'
  | 'sharing'
  | 'users'
  | 'who'
  | 'backup'
  | 'cloud'
  | 'work'
  | 'computers'
  | 'night'
  | 'server'
  | 'history';

export type SettingsPlace = { area: SettingsAreaId; section?: string };
export type SettingsPage = SettingsPlace & {
  id: SettingsPageId;
  name: Translations;
  icon: string;
  /** The line under its name in the list Settings opens on. */
  about?: Translations;
  /** Pages of another area that belong with this one, listed at its foot. */
  also?: readonly SettingsPlace[];
};

const PAGES: Readonly<Record<SettingsPageId, Omit<SettingsPage, 'id'>>> = {
  home: { area: 'overview', name: 'frameleaf_settings_area_overview', icon: mdiCogOutline },
  look: {
    area: 'preferences',
    name: 'frameleaf_settings2_page_look',
    icon: mdiAccountOutline,
    about: 'frameleaf_settings2_about_look',
  },
  signIn: {
    area: 'privacy',
    name: 'frameleaf_settings2_page_sign_in',
    icon: mdiAccountLockOutline,
    about: 'frameleaf_settings2_about_sign_in',
  },
  notifications: {
    area: 'notifications',
    name: 'frameleaf_settings_area_notifications',
    icon: mdiBellOutline,
    about: 'frameleaf_settings2_about_notifications',
  },
  import: {
    area: 'backup',
    name: 'frameleaf_settings2_page_import',
    icon: mdiTrayArrowDown,
    about: 'frameleaf_settings2_about_import',
  },
  storage: {
    area: 'storage',
    name: 'frameleaf_settings2_page_storage',
    icon: mdiHarddisk,
    about: 'frameleaf_settings2_about_storage',
  },
  libraries: { area: 'libraries', name: 'frameleaf_settings_area_libraries', icon: mdiFolderOutline },
  search: {
    area: 'intelligence',
    name: 'frameleaf_settings2_page_search',
    icon: mdiImageSearchOutline,
    about: 'frameleaf_settings2_about_search',
    also: [{ area: 'care', section: 'enrichment-care' }],
  },
  editing: { area: 'editing', name: 'frameleaf_settings2_page_editing', icon: mdiMovieOpenOutline },
  care: { area: 'care', name: 'frameleaf_library_care', icon: mdiShieldCheckOutline },
  // A page of its own (`Route.automations()`), listed here.
  automations: { area: 'utilities', section: 'workflows', name: 'automation_title', icon: mdiRobotOutline },
  analytics: { area: 'analytics', name: 'frameleaf_settings_area_analytics', icon: mdiChartTimelineVariant },
  sharing: {
    area: 'sharing',
    name: 'frameleaf_cc_group_sharing',
    icon: mdiAccountMultipleOutline,
    about: 'frameleaf_settings2_about_sharing',
    also: [{ area: 'preferences', section: 'shared-link-defaults' }],
  },
  users: { area: 'users', name: 'frameleaf_settings_area_users', icon: mdiAccountGroupOutline },
  who: { area: 'security', name: 'frameleaf_settings_area_security', icon: mdiShieldLockOutline },
  backup: {
    area: 'backups',
    name: 'frameleaf_settings_area_backups',
    icon: mdiBackupRestore,
    about: 'frameleaf_settings2_about_backup',
  },
  cloud: {
    area: 'cloud',
    name: 'frameleaf_settings_area_cloud',
    icon: mdiCloudOutline,
    about: 'frameleaf_settings2_about_cloud',
  },
  work: { area: 'processing', section: 'queues', name: 'frameleaf_computers_page_queues', icon: mdiProgressClock },
  computers: {
    area: 'processing',
    section: 'computers',
    name: 'frameleaf_computers_page_computers',
    icon: mdiDesktopTowerMonitor,
  },
  night: {
    area: 'processing',
    section: 'nightly-tasks',
    name: 'frameleaf_computers_page_overnight',
    icon: mdiWeatherNight,
  },
  server: {
    area: 'server',
    name: 'frameleaf_settings2_page_server',
    icon: mdiServerOutline,
    also: [{ area: 'maintenance', section: 'mode' }],
  },
  history: { area: 'history', name: 'frameleaf_settings_area_history', icon: mdiHistory },
};

export const settingsPage = (id: SettingsPageId): SettingsPage => ({ id, ...PAGES[id] });
export const SETTINGS_PAGES: readonly SettingsPage[] = (Object.keys(PAGES) as SettingsPageId[]).map((id) =>
  settingsPage(id),
);

/** The address a row leads to, with the "Viewing" scope a plain click keeps, so a new tab shows the same. */
export const settingsPageUrl = (
  { id, area, section }: SettingsPage,
  at: { searchParams: Pick<URLSearchParams, 'get'> },
) =>
  id === 'automations'
    ? Route.automations()
    : commandCenterUrl(area, section, { scope: at.searchParams.get('scope') ?? undefined });

/** Opens a row's page without leaving Settings; Automations is outside it, and a click with a modifier opens a tab. */
export const openHere = (event: MouseEvent, page: SettingsPage, onOpen: (page: SettingsPage) => void) => {
  if (page.id !== 'automations' && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
    event.preventDefault();
    onOpen(page);
  }
};

type Group = { id: string; name: Translations; pages: readonly SettingsPageId[] };
const YOU: Group = {
  id: 'you',
  name: 'frameleaf_settings_group_personal',
  pages: ['look', 'signIn', 'notifications'],
};
const SAFE: Group = { id: 'safe', name: 'frameleaf_settings2_group_safe', pages: ['backup', 'cloud'] };
const GROUPS: Readonly<Record<LookView, readonly Group[]>> = {
  [LookView.Everyday]: [
    YOU,
    { id: 'photos', name: 'frameleaf_cc_group_photos', pages: ['import', 'storage', 'search', 'sharing'] },
    SAFE,
  ],
  [LookView.Advanced]: [
    YOU,
    {
      id: 'library',
      name: 'frameleaf_settings_group_library',
      pages: ['import', 'storage', 'libraries', 'search', 'editing', 'care', 'automations', 'analytics'],
    },
    { id: 'people', name: 'frameleaf_account_prefs_feature_people', pages: ['sharing', 'users', 'who'] },
    SAFE,
    {
      id: 'server',
      name: 'frameleaf_settings_group_server',
      pages: ['work', 'computers', 'night', 'server', 'history'],
    },
  ],
};

export type SettingsGroup = { id: string; name: Translations; pages: SettingsPage[] };

/** The list a view shows, holding only pages in `areas`: the areas this account may open (the caller decides). */
export const settingsGroups = (
  view: LookView,
  areas: ReadonlySet<SettingsAreaId>,
  isAdmin: boolean,
): SettingsGroup[] => {
  const groups = GROUPS[view].map(({ id, name, pages }) => ({
    id,
    name,
    pages: pages.filter((page) => areas.has(PAGES[page].area)).map((page) => settingsPage(page)),
  }));
  if (!isAdmin && view === LookView.Advanced) {
    // Someone who is not an administrator has only their own changes, and no server pages to put them with.
    const server = groups.at(-1)!;
    groups[0].pages.push(...server.pages.splice(0));
  }
  return groups.filter(({ pages }) => pages.length > 0);
};

/** Areas whose sections are pages of their own in the list. */
const PROCESSING: Readonly<Record<string, SettingsPageId>> = {
  queues: 'work',
  computers: 'computers',
  hardware: 'computers',
  'nightly-tasks': 'night',
};

const OWNERS: Readonly<Record<Exclude<SettingsAreaId, 'processing' | 'utilities'>, SettingsPageId>> = {
  overview: 'home',
  analytics: 'analytics',
  backups: 'backup',
  storage: 'storage',
  backup: 'import',
  intelligence: 'search',
  editing: 'editing',
  care: 'care',
  cloud: 'cloud',
  security: 'who',
  privacy: 'signIn',
  notifications: 'notifications',
  server: 'server',
  sharing: 'sharing',
  maintenance: 'server',
  preferences: 'look',
  users: 'users',
  libraries: 'libraries',
  trash: 'storage',
  history: 'history',
};

/** The page of the list an address belongs to; none for an address no page has taken in, which the tests refuse. */
export const pageAt = (area: SettingsAreaId, section?: string | null): SettingsPage | undefined => {
  if (section && isBackupSection(area, section)) {
    return settingsPage('backup');
  }
  if (area === 'processing') {
    const id = section ? PROCESSING[section] : 'work';
    return id && settingsPage(id);
  }
  if (area === 'utilities') {
    return settingsPage(section === 'workflows' ? 'automations' : isImportTool(section) ? 'import' : 'care');
  }
  const adopted = SETTINGS_PAGES.find((page) =>
    page.also?.some((also) => also.area === area && also.section === section),
  );
  const owner = OWNERS[area];
  return adopted ?? (owner && settingsPage(owner));
};
