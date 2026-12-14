/**
 * The Command Center's information architecture (FL-71), ported from the design template's
 * `settings-catalog.mjs` areas. One Command Center serves every account (`/user-settings`); an
 * area or section an account may not use is simply not offered to it. This module decides where
 * each existing settings form lives, which area an older `?isOpen=<key>` link opens, the address of
 * an area or section, and what a search over the Command Center returns.
 */
import type { Component } from 'svelte';
import type { Translations } from 'svelte-i18n';
import { isImportTool } from '$lib/frameleaf/utilities';
import { withBase } from '$lib/utils/base-path';

export type SettingsGroupId = 'command' | 'library' | 'server' | 'personal';

/** One settings page as the Command Center renders it: an existing form with its copy. */
export type SettingsHostSection = {
  key: string;
  title: string;
  subtitle: string;
  icon: string;
  /** The form. Account sections without one are drawn by the host's `sectionBody` snippet. */
  component?: Component;
  /** The form, fetched when the page is first opened (FL-1799). */
  load?: () => Promise<{ default: Component }>;
  /** True for server settings, which only administrators see. */
  admin?: boolean;
  /** Other words the Command Center search finds the section by, such as a setting it holds (FL-168). */
  keywords?: readonly string[];
};

export type SettingsAreaId =
  | 'overview'
  | 'analytics'
  | 'backups'
  | 'storage'
  | 'backup'
  | 'intelligence'
  | 'editing'
  | 'care'
  | 'processing'
  | 'cloud'
  | 'security'
  | 'privacy'
  | 'notifications'
  | 'server'
  | 'sharing'
  | 'maintenance'
  | 'preferences'
  | 'users'
  | 'libraries'
  | 'utilities'
  | 'trash'
  | 'history';

export type SettingsAreaDefinition = {
  id: SettingsAreaId;
  group: SettingsGroupId;
  /** Server settings sections (system-config forms), in display order. Legacy accordion keys, kept for deep links. */
  sections: string[];
  /** Account sections every signed-in account has, in display order after the server sections. */
  personal?: string[];
  /** Areas only an administrator opens (screens of their own, or areas holding only server settings). */
  adminOnly?: boolean;
  /**
   * The display order when the template interleaves server and account sections; otherwise server
   * sections come first. Lists every key of `sections` and `personal`.
   */
  order?: string[];
};

/** The template's area order (`settingsAreas` in settings-catalog.mjs); the rail groups them by `group`. */
export const SETTINGS_AREAS: readonly SettingsAreaDefinition[] = Object.freeze([
  // The Overview (status, storage and what needs attention) heads the list on its own. FL-1806
  // (approved 2026-11-26): Library analytics is with the library and Backup with the server.
  // Overview, analytics and backups are screens of their own rather than section directories.
  { id: 'overview', group: 'command', sections: [], adminOnly: true },
  { id: 'analytics', group: 'library', sections: [], adminOnly: true },
  { id: 'backups', group: 'server', sections: [], adminOnly: true },
  // FL-75: `migration` is the template's "Move or export your library", last in this area. FL-71:
  // physical deduplication (the old /admin/physical-deduplication page) is the template's
  // `deduplication` section, after the folder layout.
  {
    id: 'storage',
    group: 'library',
    // FL-365: Deleted items (`trash`) holds deleted accounts too; the area opens on its landing page.
    sections: ['storage-template', 'trash', 'migration'],
  },
  // FL-74 / FL-65: imports and "Originals & preservation" belong to every account; database backups
  // are the server's. One mount of each, in the template's order.
  // Imports first, then protection, as the template lists them (settings-catalog.mjs `backup`).
  {
    id: 'backup',
    group: 'library',
    // FL-540: Phones, the prototype's "See phones" (devices-backup)
    sections: ['backup', 'devices-backup'],
    // FL-362: "What Cloud Backup keeps" is each account's own choice, beside its preservation.
    // FL-1016: one cloud drive's page, opened from the Import page's tiles and rows.
    // FL-1045, FL-1048: a Flickr export's page and a chat export's page, opened from the Import page.
    personal: ['takeout', 'cloud-drive', 'flickr', 'chat-export', 'preservation', 'cloud-backup-choice'],
    order: ['takeout', 'cloud-drive', 'flickr', 'chat-export', 'backup', 'preservation', 'cloud-backup-choice'],
  },
  // FL-366: one page per feature, opened from the area's own landing page (the old Search &
  // recognition page, Photo details and the eleven tuning pages are folded into them; see
  // `SERVER_ALIASES`).
  {
    id: 'intelligence',
    group: 'library',
    sections: ['smart-search', 'faces', 'documents', 'sensitive-detection', 'descriptions', 'smart-albums'],
  },
  // FL-422: the Editing group (Edited masters, AI restoration, Studio & Dolby Vision) after Viewing.
  {
    id: 'editing',
    group: 'library',
    sections: ['image', 'video-transcoding', 'masters', 'restoration', 'studio'],
  },
  // The template's People & sharing: partner sharing moved out of the personal settings list.
  { id: 'sharing', group: 'library', sections: [], personal: ['sharing'] },
  // Library care (FL-366): File checks (the one checker), Things to fix, Duplicates, and Search and
  // recognition progress, under a landing page that says how the library is. FL-416: Unused files (the
  // old File trash) is a page here too, offered only to the server owner (the first administrator).
  {
    id: 'care',
    group: 'library',
    // FL-413: identical files merge automatically; the per-account Merge older copies is retired
    // FL-1533: Photos found on the drive, opened from File checks and kept out of the navigation
    sections: ['integrity-checks', 'found-files', 'duplicates', 'enrichment-care', 'unused-files'],
    // Identify photo locations (prototype `care/location-scan.jsx`): its own page, opened from the landing's
    // Place names row and kept out of the navigation, as the prototype does. FL-1338: Damaged and missing
    // files (prototype `care/files.jsx`) is every account's own list, opened from Things to fix and File checks.
    // FL-862: Couldn't process, every account's own list, opened from Things to fix and the landing page.
    // FL-943: the Date & Time Doctor, every account's own photos, opened from Things to fix.
    // FL-1470: Tidy up, every account's own photos, opened from the landing; its review page stays out of the navigation.
    // FL-940: Nothing lost, every account's own originals and where each one is now.
    personal: [
      'repair',
      'files',
      'couldnt-process',
      'dates',
      'tidy-up',
      'tidy-up-review',
      'nothing-lost',
      'location-scan',
    ],
    order: [
      'integrity-checks',
      'found-files',
      'repair',
      'files',
      'couldnt-process',
      'dates',
      'tidy-up',
      'tidy-up-review',
      'nothing-lost',
      'duplicates',
      'enrichment-care',
      'unused-files',
      'location-scan',
    ],
  },
  // Computers & background work (FL-364; before it "Compute & jobs", FL-71). Approved design
  // (2026-11-04): two pages, Background work and Computers, each with Everyday and Advanced; the area
  // opens on Background work (`DIRECT_SECTION`). Where work runs is part of Computers, and the landing
  // page is retired: what it said is on the two pages. Graphics card check and the overnight settings
  // stay listed with them. The pages it replaced (Workers & endpoints, Render workers, Where work runs)
  // open Computers; see `SERVER_ALIASES`.
  {
    id: 'processing',
    group: 'server',
    sections: ['queues', 'computers', 'hardware', 'nightly-tasks'],
  },
  // FL-154 and FL-159 (handoff §3.1): the template's Frameleaf Cloud area (settings-catalog.mjs:125-131,
  // 1711-1799), after Compute & jobs in "Your server": Account & link, Plan, Licence, Remote access
  // (FL-161) and Cloud processing; backup joins it with its story. Optional: the server works fully
  // without it.
  {
    id: 'cloud',
    group: 'server',
    sections: ['cloud-account', 'cloud-plan', 'cloud-license', 'cloud-remote', 'cloud-processing', 'cloud-backup'],
    adminOnly: true,
  },
  // FL-367 (owner, 2026-10-10): Access & security is two entries. "Who can sign in" holds what an
  // administrator sets for everyone; FL-158: Sign in with Frameleaf sits beside the server's own
  // sign-in methods.
  {
    id: 'security',
    group: 'server',
    sections: ['authentication', 'frameleaf-signin'],
    adminOnly: true,
  },
  // The account's own email notifications sit with the server's email delivery, as in the template.
  // FL-368: "Emails you receive" comes first, because every account has it. FL-421: an
  // administrator's "What needs your attention" (`signals`, the prototype's key) comes next.
  {
    id: 'notifications',
    group: 'server',
    sections: ['notifications', 'signals'],
    personal: ['email-preferences'],
    order: ['email-preferences', 'signals', 'notifications'],
  },
  // FL-368: the three household pages first, then the ones behind "Advanced" (`ADVANCED_SECTIONS`).
  {
    id: 'server',
    group: 'server',
    sections: ['version-check', 'after-update', 'server', 'location', 'logging', 'logs', 'theme', 'configuration'],
  },
  // FL-71: the old /admin/maintenance page (Maintenance.jsx): mode, database backups, integrity.
  { id: 'maintenance', group: 'server', sections: ['mode', 'backups', 'integrity'] },
  // The signed-in account's own settings (the template's "Your preferences").
  {
    id: 'preferences',
    group: 'personal',
    sections: [],
    // Profile, appearance, downloads and library features, as in the template. Usage and supporter
    // status have no other home in the template yet.
    // FL-368: everyday pages first, then the account's own.
    personal: [
      'account',
      'app-settings',
      'feature',
      'download-settings',
      // FL-922: what new shared links start with.
      'shared-link-defaults',
      'cloud-processing',
      'frameleaf-account',
      'user-usage-info',
      'user-purchase-settings',
    ],
  },
  // FL-367: "Your sign-in & privacy", what belongs to the person signed in: how they sign in, their
  // devices and API keys, and their Locked PIN and Always Locked rules. FL-721: Locked encryption.
  {
    id: 'privacy',
    group: 'personal',
    sections: [],
    personal: [
      'password',
      'passkeys',
      'two-step',
      'oauth',
      'authorized-devices',
      'connected-apps',
      'account-activity',
      'legacy-contact',
      'api-keys',
      'user-pin-code-settings',
      'suppressed-content',
      'locked-encryption',
    ],
  },
  // FL-71: the old /admin/users pages; one account opens inside the section (`?user=<id>`).
  { id: 'users', group: 'server', sections: ['accounts'] },
  // FL-78: the template moves external library settings out of "Import & protection" into their own
  // area, where the Libraries manager sits above them (`moveSection("backup", "libraries", "sources")`).
  { id: 'libraries', group: 'library', sections: ['external-library'], adminOnly: true },
  // FL-69: utilities belong to every account; the area draws its own tool directory.
  { id: 'utilities', group: 'library', sections: [] },
  // FL-71: the account's Trash (the old /trash page); the rail's Trash opens it.
  { id: 'trash', group: 'library', sections: [], personal: ['contents'] },
  // FL-66: the template's "Change history" area. It holds no settings form; the host shows the
  // saved settings changes there.
  // FL-71 (CC-10): every account has its own preference history here; administrators also see the settings history.
  { id: 'history', group: 'personal', sections: [] },
]);

/** FL-1806: Settings reads You, Library, Server, after the Overview. */
export const SETTINGS_GROUP_ORDER: readonly SettingsGroupId[] = Object.freeze([
  'command',
  'personal',
  'library',
  'server',
]);

/**
 * FL-1806 (approved 2026-11-26): areas that are places, not preferences. They keep their Command
 * Center addresses but open beside the library rail, which has an entry for each (now Trash only),
 * and the Settings list leaves them out.
 *
 * FL-1886 (owner, 2026-12-01): Import is seldom used, so it is back in Settings and off the rail.
 * Its tools kept under Utilities (iCloud Photos, the phone apps) go with it.
 *
 * FL-2069 (approved 2026-12-12): so is Library care, with its tools (the rest of Utilities).
 */
export const PLACE_AREAS: readonly SettingsAreaId[] = Object.freeze(['trash']);
export const isPlaceArea = (area: string | null | undefined): boolean => PLACE_AREAS.includes(area as SettingsAreaId);

/** The area the Settings list marks for an area it has no row for: Utilities' tools are Import's or Library care's. */
export const navAreaOf = (area: SettingsAreaId, section?: string | null): SettingsAreaId =>
  area === 'utilities' ? (isImportTool(section) ? 'backup' : 'care') : area;

/** Where the Command Center opens without an area: the first area the account can use. */
export const defaultSettingsArea = (isAdmin: boolean): SettingsAreaId => (isAdmin ? 'overview' : 'preferences');

export const isSettingsAreaId = (value: string | null | undefined): value is SettingsAreaId =>
  SETTINGS_AREAS.some((area) => area.id === value);

/** Areas that are screens of their own rather than directories of settings sections (FL-79). */
export const SCREEN_AREAS: readonly SettingsAreaId[] = Object.freeze([
  'overview',
  'analytics',
  'backups',
  'utilities',
  'history',
]);

/** Areas whose one section opens directly, as the template's `navigate()` does for them. */
export const DIRECT_SECTION: Partial<Record<SettingsAreaId, string>> = Object.freeze({
  users: 'accounts',
  trash: 'contents',
  // FL-368: People & sharing opens straight on its one page.
  sharing: 'sharing',
  // Approved design (2026-11-04): Computers & background work opens on Background work.
  processing: 'queues',
});

export const isScreenArea = (area: SettingsAreaId) => SCREEN_AREAS.includes(area);

/**
 * Pages an area keeps out of the settings navigation, reached from inside the area instead (approved
 * design, 2026-11-04): Graphics card check opens from This server's card and from Set somewhere else.
 * They still open by address and from settings search.
 */
export const NAV_HIDDEN_SECTIONS: Partial<Record<SettingsAreaId, readonly string[]>> = Object.freeze({
  processing: ['hardware'],
  care: ['location-scan', 'couldnt-process', 'dates', 'tidy-up-review', 'found-files'],
  // FL-1016: a cloud drive's page is opened for one drive, from the Import page.
  backup: ['cloud-drive', 'flickr', 'chat-export'],
  // FL-2032: opened from the Overview and from Updates.
  server: ['after-update'],
});

/**
 * Areas that open on a page of their own (a status and where to go) instead of a directory, and
 * list their pages there rather than in the navigation: Computers & background work (FL-364).
 */
export const LANDING_AREAS: readonly SettingsAreaId[] = Object.freeze([]);
export const hasLandingPage = (area: SettingsAreaId) => LANDING_AREAS.includes(area);

/**
 * The plain-words settings pages (FL-361). An area listed here opens on a landing page of its own
 * that answers a question first and then lists its pages, each saying its current state, so the
 * navigation does not repeat them. Its pages bring their own cards (the settings kit).
 */
export const PLAIN_AREAS: readonly SettingsAreaId[] = Object.freeze([
  'notifications',
  'server',
  'preferences',
  'sharing',
  // FL-366
  'care',
  'intelligence',
  'editing',
  'maintenance',
  // FL-365
  'storage',
  'backup',
  // FL-367
  'cloud',
  'security',
  'privacy',
]);
export const isPlainArea = (area: SettingsAreaId) => PLAIN_AREAS.includes(area);

/**
 * The sentence under a page's own heading where the prototype words it differently from the short
 * line (`subtitle`) that lists the page on its landing page and in search (ADMIN-P6), by section key.
 */
export const PAGE_DESCRIPTIONS: Readonly<Record<string, Translations>> = Object.freeze({
  'smart-search': 'frameleaf_page_smart_search_description',
  faces: 'frameleaf_page_faces_description',
  documents: 'frameleaf_page_documents_description',
  'sensitive-detection': 'frameleaf_page_locked_detection_description',
  descriptions: 'frameleaf_page_descriptions_description',
  'smart-albums': 'frameleaf_page_smart_albums_description',
  image: 'frameleaf_page_previews_description',
  'video-transcoding': 'frameleaf_page_playback_description',
  restoration: 'frameleaf_page_restoration_description',
  studio: 'frameleaf_page_studio_description',
  'integrity-checks': 'frameleaf_page_file_checks_description',
  integrity: 'frameleaf_page_file_checks_description',
  repair: 'frameleaf_page_repair_description',
  files: 'frameleaf_page_files_description',
  'found-files': 'frameleaf_page_found_files_description',
  'couldnt-process': 'frameleaf_page_couldnt_process_description',
  dates: 'frameleaf_page_date_doctor_description',
  'tidy-up': 'frameleaf_page_tidy_up_description',
  'tidy-up-review': 'frameleaf_page_tidy_up_review_description',
  'nothing-lost': 'frameleaf_page_nothing_lost_description',
  'enrichment-care': 'frameleaf_page_enrichment_description',
  duplicates: 'frameleaf_page_duplicates_description',
  'unused-files': 'frameleaf_page_unused_files_description',
  notifications: 'frameleaf_page_email_description',
  'email-preferences': 'frameleaf_page_email_preferences_description',
  signals: 'frameleaf_page_signals_description',
  'version-check': 'frameleaf_page_versions_description',
  'after-update': 'frameleaf_after_update_description',
  server: 'frameleaf_page_identity_description',
  logging: 'frameleaf_page_diagnostics_description',
  logs: 'frameleaf_page_logs_description',
  theme: 'frameleaf_page_branding_description',
  'locked-encryption': 'frameleaf_le_page_description',
  // "How you sign in" (Personal.jsx MySignIn): the password, Frameleaf account and provider on one page.
  password: 'frameleaf_how_page_description',
  passkeys: 'frameleaf_passkey_page_description',
  'two-step': 'frameleaf_two_step_page_description',
  // FL-824: Account activity (AccountActivity.jsx).
  'account-activity': 'frameleaf_account_activity_page_description',
  // FL-833: Legacy contact.
  'legacy-contact': 'frameleaf_legacy_page_description',
  // Sign-in methods (SignInMethods.jsx): "How people may sign in to this server, and how to get back in."
  authentication: 'frameleaf_signin_page_description',
  'frameleaf-signin': 'frameleaf_signin_frameleaf_page_description',
});

/** Pages a landing page keeps behind "Advanced": kept, and closed until asked for. */
export const ADVANCED_SECTIONS: Partial<Record<SettingsAreaId, readonly string[]>> = Object.freeze({
  // FL-893: Server logs sits under Advanced beside Troubleshooting, as in the prototype (FL-798).
  server: ['logging', 'logs', 'theme', 'configuration'],
});

/**
 * The one Backup area's pages (FL-362, after design review finding 66). Backup is one screen with
 * three pages side by side (Overview, Schedule, Restore) and a page for each place a backup is kept
 * (Cloud Backup, Buddy Backup, On this server), opened from the Overview. Each is addressed as
 * `?area=backups&section=<page>`.
 *
 * Backups used to be reached from four places: the Backup screen, a "Database backups" form under
 * Import & protection, a second manager under Maintenance, and Cloud backup under Frameleaf Cloud.
 * Those addresses still open, on the Backup page that took their place, so older links, the old
 * administration redirects and the command palette keep working.
 */
export const BACKUP_TABS = Object.freeze(['overview', 'schedule', 'restore'] as const);
export const BACKUP_PLACE_PAGES = Object.freeze(['cloud', 'buddy', 'local'] as const);
export type BackupPageId = (typeof BACKUP_TABS)[number] | (typeof BACKUP_PLACE_PAGES)[number];

const isBackupPageId = (value: string | null | undefined): value is BackupPageId =>
  [...BACKUP_TABS, ...BACKUP_PLACE_PAGES].includes(value as BackupPageId);

/** Addresses in other areas that are shown as part of Backup, as `<area>:<section>`. */
const BACKUP_ADDRESSES: Readonly<Record<string, BackupPageId>> = Object.freeze({
  // The old schedule form, and the saved snapshots with their restore.
  'backup:backup': 'schedule',
  'maintenance:backups': 'local',
  'cloud:cloud-backup': 'cloud',
});

/** The views of the Backup screen this one replaced (`?backupView=`), for links written to them. */
const BACKUP_VIEWS: Readonly<Record<string, BackupPageId>> = Object.freeze({
  status: 'overview',
  compare: 'overview',
  cloud: 'cloud',
  controls: 'buddy',
  restore: 'restore',
});

/**
 * The Backup page an address shows, if it is one. `params` are the address's own: the page inside
 * Backup (`section`), or the view an older link names (`backupView`).
 */
export const backupPageFor = (
  area: SettingsAreaId,
  section?: string | null,
  params: { section?: string | null; backupView?: string | null } = {},
): BackupPageId | undefined => {
  if (area !== 'backups') {
    return BACKUP_ADDRESSES[`${area}:${section ?? ''}`];
  }
  if (isBackupPageId(params.section)) {
    return params.section;
  }
  return BACKUP_VIEWS[params.backupView ?? ''] ?? 'overview';
};

/** The address of a Backup page. */
export const backupPageUrl = (page: BackupPageId = 'overview', params: Record<string, string | undefined> = {}) =>
  commandCenterUrl('backups', page === 'overview' ? undefined : page, params);

/** Whether a section is listed under Backup instead of the area its address names. */
export const isBackupSection = (area: SettingsAreaId, section: string) =>
  Object.hasOwn(BACKUP_ADDRESSES, `${area}:${section}`);

/** The area a page is shown in: Backup for its pages, otherwise the area of its address. */
export const presentedArea = (area: SettingsAreaId, section?: string | null): SettingsAreaId =>
  section && isBackupSection(area, section) ? 'backups' : area;

/** The area a server section is shown in (its address may name another; see `BACKUP_PAGES`). */
export const presentedAreaForSection = (sectionKey: string): SettingsAreaId | undefined => {
  const area = SETTINGS_AREAS.find((item) => item.sections.includes(sectionKey))?.id;
  return area ? presentedArea(area, sectionKey) : undefined;
};

/**
 * Areas whose pages read the "Viewing" scope (`?scope=`): Library analytics, Library care and the Job
 * manager. Everywhere else a setting applies to the whole server, so the picker is not offered there
 * (design review finding 65). The Overview (FL-363) answers for the whole server only.
 */
export const SCOPED_AREAS: readonly SettingsAreaId[] = Object.freeze(['analytics', 'care']);
export const honoursScope = (area: SettingsAreaId, section?: string | null) =>
  SCOPED_AREAS.includes(area) || (area === 'processing' && section === 'queues');

/** Whether an account may open an area at all. Section-level gating is the caller's section list. */
export const isAreaAvailable = (area: SettingsAreaDefinition, isAdmin: boolean) =>
  isAdmin ||
  (!area.adminOnly && ((area.personal?.length ?? 0) > 0 || (isScreenArea(area.id) && area.sections.length === 0)));

/** The one address of the Command Center (FL-71), for an area and optionally one of its sections. */
export const COMMAND_CENTER_PATH = '/user-settings';

/** The Command Center address without the base path (FL-962); `Route` adds it. Use `commandCenterUrl` elsewhere. */
export const commandCenterPath = (
  area?: SettingsAreaId,
  section?: string,
  params: Record<string, string | number | undefined> = {},
) => {
  const search = new URLSearchParams();
  if (area) {
    search.set('area', area);
  }
  if (section) {
    search.set('section', section);
  }
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      search.set(key, String(value));
    }
  }
  const query = search.toString();
  return query ? `${COMMAND_CENTER_PATH}?${query}` : COMMAND_CENTER_PATH;
};

/** The one address of the Command Center (FL-71), as the browser opens it (under the base path, FL-962). */
export const commandCenterUrl = (...args: Parameters<typeof commandCenterPath>) => withBase(commandCenterPath(...args));

/** Library analytics in the command center, without the base path; `Route` adds it. */
export const analyticsAreaPath = (params: { scope?: string; range?: string } = {}) =>
  commandCenterPath('analytics', undefined, { scope: params.scope, range: params.range });

/** The address of Library analytics in the command center, optionally for one scope and range. */
export const analyticsAreaUrl = (params: { scope?: string; range?: string } = {}) =>
  withBase(analyticsAreaPath(params));

/**
 * Server section keys older links use for a section that now has another key. Workers & endpoints
 * and Render workers are one page, Computers (FL-364).
 */
const SERVER_ALIASES: Record<string, string> = {
  // FL-365: Deleted items is one page for deleted photos and deleted accounts; the prototype's addresses.
  // FL-539: the prototype's address of Folder checks, and the older settings' names for its parts,
  // so a link to them opens Folder checks now that it is a page of its own under Libraries.
  checking: 'external-library',
  library: 'external-library',
  'library-scan': 'external-library',
  'library-watch': 'external-library',
  'user-settings': 'trash',
  'deleted-items': 'trash',
  retention: 'trash',
  'retention-policy': 'trash',
  organization: 'storage-template',
  job: 'queues',
  workers: 'computers',
  'render-workers': 'computers',
  // Approved design (2026-11-04): Where work runs is part of Computers.
  routing: 'computers',
  // FL-366: the prototype's addresses, and the pages folded into another one. File checks is one
  // checker; Duplicates holds look-alike matching; the tuning pages are closed "Advanced" sections.
  health: 'integrity-checks',
  'advanced-integrity-budget': 'integrity-checks',
  'integrity-schedules': 'integrity-checks',
  'advanced-duplicate-matching': 'duplicates',
  'exact-copies': 'duplicates',
  deduplication: 'duplicates',
  // FL-416: File trash is Unused files now
  'file-trash': 'unused-files',
  metadata: 'faces',
  pets: 'faces',
  'advanced-recognition-models': 'faces',
  classification: 'smart-albums',
  'advanced-travel-album': 'smart-albums',
  'smart-album-documents': 'smart-albums',
  'smart-album-food': 'smart-albums',
  'smart-album-nature': 'smart-albums',
  'smart-album-pets': 'smart-albums',
  'smart-album-screenshots': 'smart-albums',
  'advanced-description-runtime': 'descriptions',
  'advanced-description-prompt': 'descriptions',
  'advanced-description-identity': 'descriptions',
  'advanced-search-labels': 'descriptions',
  previews: 'image',
  'image-thumbnails': 'image',
  'image-fullsize': 'image',
  'advanced-image-output': 'image',
  playback: 'video-transcoding',
  'advanced-playback-compatibility': 'video-transcoding',
  'advanced-hls': 'video-transcoding',
  'video-encoder-tuning': 'video-transcoding',
};

/**
 * Keys of pages that became an area's landing page (FL-366): older links name the area, and open on
 * its landing page instead of a section.
 */
const LANDING_KEYS: Record<string, SettingsAreaId> = { 'machine-learning': 'intelligence' };

/** The server section a legacy key names. */
export const serverSectionKey = (key: string) => SERVER_ALIASES[key] ?? key;

/** The area that owns a server settings section key, for `?isOpen=` links written before the areas existed. */
export const areaForSection = (sectionKey: string): SettingsAreaId | undefined =>
  SETTINGS_AREAS.find((area) => area.sections.includes(serverSectionKey(sectionKey)))?.id ?? LANDING_KEYS[sectionKey];

/** Account section keys the older personal settings page used under another name. */
const PERSONAL_ALIASES: Record<string, string> = { notifications: 'email-preferences' };

/** The account section a legacy key names. */
export const personalSectionKey = (key: string) => PERSONAL_ALIASES[key] ?? key;

/** The area that owns an account section key (or its older name). */
export const areaForPersonalSection = (sectionKey: string): SettingsAreaId | undefined =>
  SETTINGS_AREAS.find((area) => area.personal?.includes(personalSectionKey(sectionKey)))?.id;

/** Orders an area's keys as it displays them: its `order`, else server sections first. */
const inDisplayOrder = <T>(area: SettingsAreaDefinition, items: T[], key: (item: T) => string): T[] =>
  area.order ? [...items].sort((a, b) => area.order!.indexOf(key(a)) - area.order!.indexOf(key(b))) : items;

/** Every section key of an area, in display order (server sections first unless the area orders them). */
export const areaSectionKeys = (areaId: SettingsAreaId): string[] => {
  const area = SETTINGS_AREAS.find((item) => item.id === areaId);
  return area ? inDisplayOrder(area, [...area.sections, ...(area.personal ?? [])], (key) => key) : [];
};

/**
 * Which area and section a Command Center address shows. An explicit `area` wins; otherwise the
 * first `isOpen` key that names a known section picks its area (account sections first: the older
 * personal settings page used the bare `/user-settings?isOpen=` form, the old administrator page's
 * links are rewritten with an explicit area when they redirect); otherwise the account's default.
 */
export const resolveSettingsArea = (params: {
  area?: string | null;
  section?: string | null;
  isOpen?: string | null;
  isAdmin?: boolean;
}): SettingsAreaId => {
  if (isSettingsAreaId(params.area)) {
    // FL-367: a person's own sign-in pages moved from Access & security to "Your sign-in & privacy";
    // addresses written before still open them.
    if (params.area === 'security' && params.section && areaForPersonalSection(params.section) === 'privacy') {
      return 'privacy';
    }
    return params.area;
  }
  for (const key of (params.isOpen ?? '').split(' ')) {
    const area = areaForPersonalSection(key) ?? areaForSection(key);
    if (area) {
      return area;
    }
  }
  return defaultSettingsArea(params.isAdmin ?? true);
};

/** The section a Command Center address opens inside `area`: `section`, else the first matching `isOpen` key. */
/** The settings page an address shows; a change of anything else keeps a form on it on screen. */
export const settingsPageOf = (url: URL) => {
  const isOpen = url.searchParams.get('isOpen');
  const area = resolveSettingsArea({ area: url.searchParams.get('area'), isOpen });
  const section = resolveSettingsSection(area, { section: url.searchParams.get('section'), isOpen });
  return [url.pathname, area, section].join('|');
};

export const resolveSettingsSection = (
  area: SettingsAreaId,
  params: { section?: string | null; isOpen?: string | null },
): string | undefined => {
  const keys = areaSectionKeys(area);
  if (params.section && keys.includes(params.section)) {
    return params.section;
  }
  // An address written for a page that has since been folded into another one.
  if (params.section && keys.includes(serverSectionKey(params.section))) {
    return serverSectionKey(params.section);
  }
  const area_ = SETTINGS_AREAS.find((item) => item.id === area);
  // A bare legacy key names the account's section first, as `resolveSettingsArea` reads it; server
  // links (`Route.systemSettings`) name their section explicitly.
  for (const key of (params.isOpen ?? '').split(' ')) {
    if (area_?.personal?.includes(personalSectionKey(key))) {
      return personalSectionKey(key);
    }
    if (area_?.sections.includes(serverSectionKey(key))) {
      return serverSectionKey(key);
    }
  }
  return DIRECT_SECTION[area];
};

export type SearchableSection = { key: string; title: string; subtitle?: string; keywords?: readonly string[] };

export const normalizeSettingsQuery = (query: string | null | undefined) => (query ?? '').trim().toLowerCase();

/** Sections whose title, help or keywords mention the query, in their area order. Empty query matches nothing. */
export const searchSettingsSections = <T extends SearchableSection>(sections: readonly T[], query: string): T[] => {
  const needle = normalizeSettingsQuery(query);
  if (!needle) {
    return [];
  }
  return sections.filter(
    (section) =>
      section.title.toLowerCase().includes(needle) ||
      (section.subtitle ?? '').toLowerCase().includes(needle) ||
      (section.keywords ?? []).some((keyword) => keyword.toLowerCase().includes(needle)),
  );
};

/** Sections of one area that the caller offers, in the area's display order; unknown keys are ignored. */
export const sectionsForArea = <T extends { key: string; admin?: boolean }>(
  sections: readonly T[],
  areaId: SettingsAreaId,
): T[] => {
  const area = SETTINGS_AREAS.find((item) => item.id === areaId);
  if (!area) {
    return [];
  }
  const pick = (keys: readonly string[], admin: boolean) =>
    keys
      .map((key) => sections.find((section) => section.key === key && Boolean(section.admin) === admin))
      .filter((section): section is T => section !== undefined);
  return inDisplayOrder(area, [...pick(area.sections, true), ...pick(area.personal ?? [], false)], ({ key }) => key);
};

// ── Area directories (FL-71, FL-10) ─────────────────────────────────────────

/**
 * Who a section applies to. Most areas are server-wide, so a directory tags only the rows whose
 * scope differs from the rest of their area (the template's `SectionDirectory` and
 * `directoryScope`, CommandCenter.jsx:2586-2757).
 */
export type SectionScope = 'server' | 'account' | 'device';

/** Account sections stored in this browser rather than on the server (the template's `device` scope). */
const DEVICE_SECTIONS: ReadonlySet<string> = new Set(['app-settings']);

export const sectionScope = (section: { key: string; admin?: boolean }): SectionScope =>
  section.admin ? 'server' : DEVICE_SECTIONS.has(section.key) ? 'device' : 'account';

/** The scope most rows of a directory share; ties go to the first row's scope. */
export const usualScope = (scopes: readonly SectionScope[]): SectionScope | undefined => {
  let usual: SectionScope | undefined;
  let most = 0;
  for (const scope of scopes) {
    const count = scopes.filter((item) => item === scope).length;
    if (count > most) {
      usual = scope;
      most = count;
    }
  }
  return usual;
};

/** Directory group headings (`frameleaf_cc_group_<id>`), the template's `directoryGroups` and `sectionGroup`. */
export type DirectoryGroupId =
  | 'storage'
  | 'identical_files'
  | 'trash'
  | 'import'
  | 'protection'
  | 'search'
  | 'smart_albums'
  | 'recognition'
  | 'photos'
  | 'video_playback'
  | 'editing'
  | 'sharing'
  | 'health'
  | 'repairs'
  | 'tools'
  | 'workers'
  | 'job_management'
  | 'schedules'
  | 'sign_in'
  | 'locked_content'
  | 'devices'
  | 'email'
  | 'alerts'
  | 'this_server'
  | 'updates'
  | 'maps'
  | 'account'
  | 'library'
  | 'downloads'
  | 'account_link'
  | 'licensing'
  | 'remote'
  | 'cloud_services'
  | 'more';

const DIRECTORY_GROUPS: Partial<Record<SettingsAreaId, Record<string, DirectoryGroupId>>> = {
  storage: {
    'storage-template': 'storage',
    migration: 'storage',
    trash: 'trash',
  },
  backup: {
    takeout: 'import',
    'cloud-drive': 'import',
    flickr: 'import',
    'chat-export': 'import',
    'devices-backup': 'import',
    backup: 'protection',
    preservation: 'protection',
    'cloud-backup-choice': 'protection',
  },
  intelligence: {
    'smart-search': 'search',
    descriptions: 'search',
    faces: 'recognition',
    documents: 'recognition',
    'sensitive-detection': 'recognition',
    'smart-albums': 'smart_albums',
  },
  editing: {
    image: 'photos',
    'video-transcoding': 'video_playback',
    masters: 'editing',
    restoration: 'editing',
    studio: 'editing',
  },
  sharing: { sharing: 'sharing' },
  care: {
    'integrity-checks': 'health',
    'found-files': 'health',
    repair: 'repairs',
    files: 'repairs',
    'couldnt-process': 'repairs',
    dates: 'repairs',
    'tidy-up': 'repairs',
    'tidy-up-review': 'repairs',
    'nothing-lost': 'health',
    duplicates: 'identical_files',
    deduplication: 'identical_files',
    'unused-files': 'identical_files',
    'enrichment-care': 'repairs',
    'location-scan': 'repairs',
  },
  processing: {
    computers: 'workers',
    routing: 'workers',
    hardware: 'workers',
    queues: 'job_management',
    'nightly-tasks': 'schedules',
  },
  cloud: {
    'cloud-account': 'account_link',
    'cloud-plan': 'licensing',
    'cloud-license': 'licensing',
    'cloud-remote': 'remote',
    'cloud-processing': 'cloud_services',
    'cloud-backup': 'cloud_services',
  },
  security: {
    authentication: 'sign_in',
    'frameleaf-signin': 'sign_in',
  },
  privacy: {
    password: 'sign_in',
    passkeys: 'sign_in',
    'two-step': 'sign_in',
    oauth: 'sign_in',
    'user-pin-code-settings': 'locked_content',
    'suppressed-content': 'locked_content',
    'locked-encryption': 'locked_content',
    'authorized-devices': 'devices',
    'api-keys': 'devices',
    'connected-apps': 'devices',
    'account-activity': 'devices',
    'legacy-contact': 'sign_in',
  },
  // FL-421: the prototype's "Alerts" group (CommandCenter.jsx `signals: "Alerts"`).
  notifications: { notifications: 'email', 'email-preferences': 'email', signals: 'alerts' },
  server: {
    server: 'this_server',
    theme: 'this_server',
    'version-check': 'updates',
    'after-update': 'updates',
    logging: 'updates',
    logs: 'updates',
    configuration: 'updates',
    location: 'maps',
  },
  preferences: {
    account: 'account',
    'user-usage-info': 'account',
    'user-purchase-settings': 'account',
    'frameleaf-account': 'account',
    'app-settings': 'library',
    feature: 'library',
    'download-settings': 'downloads',
    'shared-link-defaults': 'library',
    'cloud-processing': 'library',
  },
};

/**
 * The group heading a section sits under in its area's directory. Areas without groups (Maintenance)
 * have none; an unlisted section of a grouped area goes under "More".
 */
export const directoryGroup = (area: SettingsAreaId, key: string): DirectoryGroupId | undefined => {
  const groups = DIRECTORY_GROUPS[area];
  return groups ? (groups[key] ?? 'more') : undefined;
};
