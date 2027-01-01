import {
  getAllPeople,
  searchPerson,
  SearchSuggestionType,
  type AlbumRailItemDto,
  type PersonResponseDto,
} from '@frameleaf/sdk';
import {
  mdiAccountChildOutline,
  mdiAccountGroupOutline,
  mdiAccountMultipleOutline,
  mdiAccountOutline,
  mdiApi,
  mdiAutoFix,
  mdiBackupRestore,
  mdiBellOutline,
  mdiBookshelf,
  mdiBroom,
  mdiClipboardCheckOutline,
  mdiCalendarClock,
  mdiCellphoneKey,
  mdiClockOutline,
  mdiCogOutline,
  mdiContentDuplicate,
  mdiDevices,
  mdiPuzzleOutline,
  mdiDownload,
  mdiFeatureSearchOutline,
  mdiFileAlertOutline,
  mdiFileClockOutline,
  mdiFileCheckOutline,
  mdiImageSearchOutline,
  mdiFileDocumentOutline,
  mdiFolderOutline,
  mdiFingerprint,
  mdiFormTextboxPassword,
  mdiHistory,
  mdiHomeOutline,
  mdiImageAlbum,
  mdiImageEditOutline,
  mdiImageMultipleOutline,
  mdiImageOutline,
  mdiImageSizeSelectLarge,
  mdiImport,
  mdiKeyOutline,
  mdiLockOutline,
  mdiLockSmart,
  mdiMapMarkerOutline,
  mdiMemory,
  mdiMovieEditOutline,
  mdiPaletteOutline,
  mdiRobotOutline,
  mdiServerOutline,
  mdiShieldKeyOutline,
  mdiShieldLockOutline,
  mdiSync,
  mdiTextBoxSearchOutline,
  mdiTrashCanOutline,
  mdiUpdate,
  mdiVideoOutline,
  mdiWrench,
  mdiCloudOutline,
  mdiCloudSyncOutline,
  mdiCloudUploadOutline,
  mdiEarth,
  mdiExportVariant,
  mdiShieldAccountOutline,
  mdiCertificateOutline,
  mdiCreditCardOutline,
  mdiLinkVariant,
  mdiPawOutline,
  mdiMapOutline,
  mdiCameraOutline,
} from '@mdi/js';
import type { MessageFormatter, Translations } from 'svelte-i18n';
import { searchAlbums } from '$lib/frameleaf/album-tree';
import { isChildAccount } from '$lib/frameleaf/child-account';
import type { CommandIndexInput, CommandInput } from '$lib/frameleaf/command-palette';
import { buildPrimaryDestinations, buildRailSections, type RailCapabilities } from '$lib/frameleaf/navigation';
import { railSession } from '$lib/frameleaf/rail-session.svelte';
import { sharedSearchSuggestions } from '$lib/frameleaf/search-options';
import { areaForPersonalSection, areaForSection, commandCenterUrl } from '$lib/frameleaf/settings-areas';
import type { SettingsSearchWords } from '$lib/frameleaf/settings-search-words';
import { Route } from '$lib/route';
import { withBase } from '$lib/utils/base-path';

/**
 * The live command index for the Frameleaf palette (FL-49).
 *
 * The prototype's `command-palette.mjs` is fed sample arrays. Production feeds it real
 * destinations only:
 *
 * - **Pages** come from `buildPrimaryDestinations` (the top bar's Library, Studio and Activity) and
 *   `buildRailSections`, the same tables the shell renders, plus the admin pages, so the palette can
 *   never offer a route that does not exist.
 * - **Settings areas** are the section keys that `UserSettingsList.svelte` and
 *   `user-settings/SystemSettings.svelte` actually declare. Choosing one opens that section of
 *   the Command Center (`?isOpen=<key>` for an account section, `?area=&section=` for a server one).
 * - **People**, **albums** and **places** come from `/search/person`, `/people`, `/albums`
 *   and `/search/suggestions`. Each one is access scoped by the server for the signed-in
 *   account, so the palette shows exactly what that account can reach; nothing is derived
 *   from a local cache of somebody else's library.
 *
 * Feature preferences hide destinations here the way they hide them in the rail. That is a
 * display choice, not an access control — the underlying routes and APIs are unchanged.
 */

/* -------------------------------------------------------------------------- */
/* Pages                                                                       */
/* -------------------------------------------------------------------------- */

export interface CommandIndexContext {
  capabilities: RailCapabilities;
  /** The server has the map. The rail reaches it through Places (FL-1806); the palette names it. */
  map?: boolean;
  isAdmin: boolean;
  /** Frameleaf 2.0, whose menus also hold Edits in Another App; the classic look reaches it from Activity. */
  look2?: boolean;
}

/**
 * The top bar's primary destinations first (Library, Studio, Activity), then the rail in rail order,
 * then the admin pages for an administrator. Library is both a primary destination and the rail's
 * first entry; it is offered once, as the primary one.
 */
export const buildPageCommands = ($t: MessageFormatter, context: CommandIndexContext): CommandInput[] => {
  const pages: CommandInput[] = Array.from(buildPrimaryDestinations(), (item) => ({
    id: `primary:${item.id}`,
    title: $t(item.labelKey),
    subtitle: $t('frameleaf_search_subtitle_page'),
    icon: item.icon,
    href: item.href,
  }));
  const primaryHrefs = new Set(pages.map((page) => page.href));

  for (const section of buildRailSections(context.capabilities)) {
    for (const item of section.destinations) {
      if (primaryHrefs.has(item.href)) {
        continue;
      }
      pages.push({
        id: `rail:${item.id}`,
        title: $t(item.labelKey),
        subtitle: $t('frameleaf_search_subtitle_page'),
        icon: item.icon,
        href: item.href,
      });
    }
  }

  // Destinations that are not rail entries but are real pages the palette should resolve.
  const extras: CommandInput[] = [
    { id: 'memories', title: $t('memories'), icon: mdiClockOutline, href: Route.memories() },
    // FL-1806: no longer rail entries of their own, but still pages the palette opens directly.
    ...(context.capabilities.pets
      ? [{ id: 'pets', title: $t('frameleaf_pets_title'), icon: mdiPawOutline, href: Route.pets() }]
      : []),
    ...(context.map ? [{ id: 'map', title: $t('map'), icon: mdiMapOutline, href: Route.map() }] : []),
    { id: 'raw-support', title: $t('frameleaf_raw_support_nav'), icon: mdiCameraOutline, href: Route.rawSupport() },
    ...(context.look2
      ? [
          {
            id: 'sent-out',
            title: $t('frameleaf_look_name_sent_out'),
            icon: mdiExportVariant,
            href: withBase('/develop-batches'),
          },
        ]
      : []),
    { id: 'duplicates', title: $t('review_duplicates'), icon: mdiContentDuplicate, href: Route.duplicatesUtility() },
    {
      id: 'large-files',
      title: $t('review_large_files'),
      icon: mdiImageSizeSelectLarge,
      href: Route.largeFileUtility(),
    },
    {
      id: 'live-photos',
      title: $t('relink_live_photos'),
      icon: mdiImageMultipleOutline,
      href: Route.livePhotosUtility(),
    },
    { id: 'geolocation', title: $t('manage_geolocation'), icon: mdiMapMarkerOutline, href: Route.geolocationUtility() },
    // FL-1886: Import is in Settings, not on the rail, and still a page the palette opens.
    { id: 'import', title: $t('frameleaf_settings_area_backup'), icon: mdiImport, href: Route.importPlace() },
    { id: 'takeout', title: $t('frameleaf_takeout_title'), icon: mdiImport, href: Route.takeout() },
    // FL-1338: Library care's Damaged and missing files, every account's own list.
    {
      id: 'care-files',
      title: $t('frameleaf_cc_section_files'),
      icon: mdiFileAlertOutline,
      href: commandCenterUrl('care', 'files'),
    },
    // FL-862: Library care's Couldn't process, every account's own list.
    {
      id: 'care-couldnt-process',
      title: $t('frameleaf_cc_section_couldnt_process'),
      icon: mdiFileClockOutline,
      href: commandCenterUrl('care', 'couldnt-process'),
    },
    // FL-943: Library care's Date & Time Doctor, every account's own photos.
    {
      id: 'care-dates',
      title: $t('frameleaf_date_doctor_title'),
      icon: mdiCalendarClock,
      href: commandCenterUrl('care', 'dates'),
    },
    // FL-1470: Library care's Tidy up, every account's own photos.
    {
      id: 'care-tidy-up',
      title: $t('frameleaf_tidy_title'),
      icon: mdiBroom,
      href: commandCenterUrl('care', 'tidy-up'),
    },
    // FL-940: Library care's Nothing lost, every account's own originals.
    {
      id: 'care-nothing-lost',
      title: $t('frameleaf_ledger_title'),
      icon: mdiClipboardCheckOutline,
      href: commandCenterUrl('care', 'nothing-lost'),
      // Every account has this page, so its search words go on the command, not only on the
      // administrators' settings sections.
      keywords: [$t('frameleaf_ledger_search_keywords')],
    },
  ];
  for (const extra of extras) {
    pages.push({ ...extra, subtitle: $t('frameleaf_search_subtitle_page') });
  }

  if (context.isAdmin) {
    const adminPages: CommandInput[] = [
      {
        id: 'admin:users',
        title: $t('frameleaf_settings_area_users'),
        icon: mdiAccountMultipleOutline,
        href: Route.users(),
      },
      { id: 'admin:settings', title: $t('admin.system_settings'), icon: mdiCogOutline, href: Route.systemSettings() },
      // 2.0 has one page for the computers and their work (FL-2542); its old names still find it.
      ...(context.look2
        ? [
            {
              id: 'admin:work',
              title: $t('frameleaf_server2_title'),
              icon: mdiMemory,
              href: Route.queues(),
              keywords: [$t('frameleaf_computers_page_queues'), $t('frameleaf_workruns_who')],
            },
          ]
        : [
            { id: 'admin:queues', title: $t('frameleaf_computers_page_queues'), icon: mdiSync, href: Route.queues() },
            // FL-364: Workers & endpoints and Render workers are one page, Computers.
            {
              id: 'admin:workers',
              title: $t('frameleaf_computers_page_computers'),
              icon: mdiMemory,
              href: Route.computers(),
            },
          ]),
      { id: 'admin:libraries', title: $t('external_libraries'), icon: mdiBookshelf, href: Route.libraries() },
      {
        id: 'admin:status',
        title: $t('frameleaf_analytics_title'),
        icon: mdiServerOutline,
        href: Route.libraryAnalytics(),
      },
      {
        id: 'admin:maintenance',
        title: $t('admin.maintenance_settings'),
        icon: mdiWrench,
        href: Route.systemMaintenance(),
      },
    ];
    for (const page of adminPages) {
      pages.push({ ...page, subtitle: $t('frameleaf_search_subtitle_admin_page') });
    }
  }

  return pages;
};

/* -------------------------------------------------------------------------- */
/* Settings areas                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Accordion keys declared by `UserSettingsList.svelte`. `accordionManager` reads the
 * `isOpen` query parameter as a space-separated set of these keys, so the link opens the
 * area directly. The keys are repeated here rather than imported because the settings list
 * is a component, not a table; the spec asserts the two stay in step.
 */
export const USER_SETTINGS_AREAS: readonly {
  key: string;
  titleKey: Translations;
  descriptionKey: Translations;
  icon: string;
}[] = [
  // FL-368: the pages of Your preferences are named for what they hold.
  {
    key: 'app-settings',
    titleKey: 'frameleaf_prefs_look_title',
    descriptionKey: 'frameleaf_prefs_look_description',
    icon: mdiCogOutline,
  },
  {
    key: 'account',
    titleKey: 'frameleaf_access_profile_title',
    descriptionKey: 'frameleaf_access_profile_description',
    icon: mdiAccountOutline,
  },
  // FL-2515: guardians manage their own children's settings and password from their account.
  {
    key: 'children',
    titleKey: 'frameleaf_children_title',
    descriptionKey: 'frameleaf_children_description',
    icon: mdiAccountChildOutline,
  },
  {
    key: 'user-usage-info',
    titleKey: 'frameleaf_prefs_numbers_title',
    descriptionKey: 'frameleaf_prefs_numbers_description',
    icon: mdiServerOutline,
  },
  {
    key: 'api-keys',
    titleKey: 'frameleaf_access_keys_title',
    descriptionKey: 'frameleaf_access_keys_description',
    icon: mdiApi,
  },
  {
    key: 'authorized-devices',
    titleKey: 'frameleaf_access_devices_title',
    descriptionKey: 'frameleaf_access_devices_description',
    icon: mdiDevices,
  },
  // FL-860: AI assistants, Home Assistant and other apps you allowed (OAuth, FL-803).
  {
    key: 'connected-apps',
    titleKey: 'frameleaf_apps_title',
    descriptionKey: 'frameleaf_apps_row_description',
    icon: mdiPuzzleOutline,
  },
  // FL-824: your own sign-ins and account changes (FL-808), opened from Your sign-in & privacy.
  {
    key: 'account-activity',
    titleKey: 'frameleaf_account_activity_title',
    descriptionKey: 'frameleaf_account_activity_row_description',
    icon: mdiHistory,
  },
  {
    key: 'download-settings',
    titleKey: 'frameleaf_prefs_downloads_title',
    descriptionKey: 'frameleaf_prefs_downloads_description',
    icon: mdiDownload,
  },
  // FL-922: how long new shared links last by default.
  {
    key: 'shared-link-defaults',
    titleKey: 'frameleaf_link_expiry_page_title',
    descriptionKey: 'frameleaf_link_expiry_page_description',
    icon: mdiLinkVariant,
  },
  // FL-1484: whether AI work on your own photos may use Frameleaf Cloud.
  {
    key: 'cloud-processing',
    titleKey: 'frameleaf_prefs_processing_title',
    descriptionKey: 'frameleaf_prefs_processing_description',
    icon: mdiHomeOutline,
  },
  {
    key: 'feature',
    titleKey: 'frameleaf_prefs_tools_title',
    descriptionKey: 'frameleaf_prefs_tools_description',
    icon: mdiFeatureSearchOutline,
  },
  {
    // The older personal settings page called this group `notifications`; that link still works.
    key: 'email-preferences',
    titleKey: 'frameleaf_notify_yours_title',
    descriptionKey: 'frameleaf_notify_yours_description',
    icon: mdiBellOutline,
  },
  {
    key: 'password',
    titleKey: 'frameleaf_how_title',
    descriptionKey: 'frameleaf_how_description',
    icon: mdiFormTextboxPassword,
  },
  // FL-859: passkeys, opened from How you sign in (FL-767 prototype `Passkeys.jsx`).
  {
    key: 'passkeys',
    titleKey: 'frameleaf_passkey_title',
    descriptionKey: 'frameleaf_passkey_subtitle',
    icon: mdiFingerprint,
  },
  // FL-831: two-step sign-in, opened from How you sign in (FL-776 prototype `TwoStep.jsx`).
  {
    key: 'two-step',
    titleKey: 'frameleaf_two_step_title',
    descriptionKey: 'frameleaf_two_step_subtitle',
    icon: mdiCellphoneKey,
  },
  {
    key: 'user-pin-code-settings',
    titleKey: 'frameleaf_access_pin_title',
    descriptionKey: 'frameleaf_access_pin_group_description',
    icon: mdiLockSmart,
  },
  {
    key: 'suppressed-content',
    titleKey: 'frameleaf_locked_rules_section_title',
    descriptionKey: 'frameleaf_locked_rules_section_description',
    icon: mdiShieldLockOutline,
  },
  // FL-721: optional per-person encryption of Locked files (prototype PR 20).
  {
    key: 'locked-encryption',
    titleKey: 'frameleaf_le_title',
    descriptionKey: 'frameleaf_le_subtitle',
    icon: mdiShieldKeyOutline,
  },
  // FL-833: legacy contact for emergency access to a library after a waiting period.
  {
    key: 'legacy-contact',
    titleKey: 'frameleaf_legacy_title',
    descriptionKey: 'frameleaf_legacy_subtitle',
    icon: mdiShieldAccountOutline,
  },
  // FL-158: Your preferences → Frameleaf account (settings-catalog.mjs:1815-1828).
  {
    key: 'frameleaf-account',
    titleKey: 'frameleaf_personal_title',
    descriptionKey: 'frameleaf_personal_description',
    icon: mdiCloudOutline,
  },
  {
    key: 'user-purchase-settings',
    titleKey: 'frameleaf_access_supporter_title',
    descriptionKey: 'frameleaf_access_supporter_group_description',
    icon: mdiKeyOutline,
  },
  {
    key: 'sharing',
    titleKey: 'sharing',
    descriptionKey: 'manage_sharing_with_other_users',
    icon: mdiAccountGroupOutline,
  },
] as const;

/** Server settings section keys declared by `user-settings/SystemSettings.svelte`. */
export const ADMIN_SETTINGS_AREAS: readonly {
  key: string;
  titleKey: Translations;
  descriptionKey: Translations;
  icon: string;
}[] = [
  // FL-154: Frameleaf Cloud → Account & link, Plan and Licence (settings-catalog.mjs:1713-1752).
  {
    key: 'cloud-account',
    titleKey: 'frameleaf_cc_section_cloud_account',
    descriptionKey: 'frameleaf_cc_section_cloud_account_description',
    icon: mdiLinkVariant,
  },
  {
    key: 'cloud-plan',
    titleKey: 'frameleaf_cc_section_cloud_plan',
    descriptionKey: 'frameleaf_cc_section_cloud_plan_description',
    icon: mdiCreditCardOutline,
  },
  {
    key: 'cloud-license',
    titleKey: 'frameleaf_cc_section_cloud_license',
    descriptionKey: 'frameleaf_cc_section_cloud_license_description',
    icon: mdiCertificateOutline,
  },
  // FL-161: Frameleaf Cloud → Remote access.
  {
    key: 'cloud-remote',
    titleKey: 'frameleaf_cc_section_cloud_remote',
    descriptionKey: 'frameleaf_cc_section_cloud_remote_description',
    icon: mdiEarth,
  },
  // FL-159: Frameleaf Cloud → Cloud processing.
  {
    key: 'cloud-processing',
    titleKey: 'frameleaf_cc_section_cloud_processing',
    descriptionKey: 'frameleaf_cc_section_cloud_processing_description',
    icon: mdiCloudSyncOutline,
  },
  // FL-160: Frameleaf Cloud → Cloud backup.
  {
    key: 'cloud-backup',
    titleKey: 'frameleaf_cc_section_cloud_backup',
    descriptionKey: 'frameleaf_cc_section_cloud_backup_description',
    icon: mdiCloudUploadOutline,
  },
  // FL-158: Access & security → Sign in with Frameleaf (settings-catalog.mjs:1801-1813).
  {
    key: 'frameleaf-signin',
    titleKey: 'frameleaf_cc_section_frameleaf_signin',
    descriptionKey: 'frameleaf_cc_section_frameleaf_signin_description',
    icon: mdiShieldAccountOutline,
  },
  {
    key: 'authentication',
    titleKey: 'frameleaf_cc_section_signin',
    descriptionKey: 'frameleaf_cc_section_signin_description',
    icon: mdiLockOutline,
  },
  {
    key: 'backup',
    titleKey: 'frameleaf_cc_section_database_backup',
    descriptionKey: 'frameleaf_cc_section_database_backup_description',
    icon: mdiBackupRestore,
  },
  {
    key: 'image',
    titleKey: 'frameleaf_cc_section_previews',
    descriptionKey: 'frameleaf_cc_section_previews_description',
    icon: mdiImageOutline,
  },
  {
    key: 'integrity-checks',
    titleKey: 'frameleaf_cc_section_health',
    descriptionKey: 'frameleaf_cc_section_health_description',
    icon: mdiFileCheckOutline,
  },
  // FL-1533: Library care → Photos found on the drive.
  {
    key: 'found-files',
    titleKey: 'frameleaf_cc_section_found_files',
    descriptionKey: 'frameleaf_cc_section_found_files_description',
    icon: mdiImageSearchOutline,
  },
  // FL-366: Library care → Duplicates (look-alike matching and exact copies).
  {
    key: 'duplicates',
    titleKey: 'frameleaf_cc_section_duplicates',
    descriptionKey: 'frameleaf_cc_section_duplicates_description',
    icon: mdiContentDuplicate,
  },
  {
    key: 'external-library',
    titleKey: 'frameleaf_checks_label',
    descriptionKey: 'frameleaf_checks_description',
    icon: mdiBookshelf,
  },
  {
    key: 'logging',
    titleKey: 'frameleaf_cc_section_diagnostics',
    descriptionKey: 'frameleaf_cc_section_diagnostics_description',
    icon: mdiFileDocumentOutline,
  },
  // FL-893: Server & updates › Advanced › Server logs.
  {
    key: 'logs',
    titleKey: 'frameleaf_cc_section_logs',
    descriptionKey: 'frameleaf_cc_section_logs_description',
    icon: mdiTextBoxSearchOutline,
  },
  // FL-366: Search & intelligence is one page per feature.
  {
    key: 'smart-search',
    titleKey: 'frameleaf_cc_section_visual_search',
    descriptionKey: 'frameleaf_cc_section_visual_search_description',
    icon: mdiFeatureSearchOutline,
  },
  {
    key: 'faces',
    titleKey: 'frameleaf_cc_section_faces',
    descriptionKey: 'frameleaf_cc_section_faces_description',
    icon: mdiAccountGroupOutline,
  },
  {
    key: 'documents',
    titleKey: 'frameleaf_cc_section_documents',
    descriptionKey: 'frameleaf_cc_section_documents_description',
    icon: mdiFileDocumentOutline,
  },
  {
    key: 'sensitive-detection',
    titleKey: 'frameleaf_cc_section_locked_detection',
    descriptionKey: 'frameleaf_cc_section_locked_detection_description',
    icon: mdiLockSmart,
  },
  {
    key: 'descriptions',
    titleKey: 'frameleaf_cc_section_descriptions',
    descriptionKey: 'frameleaf_cc_section_descriptions_description',
    icon: mdiRobotOutline,
  },
  {
    key: 'location',
    titleKey: 'frameleaf_cc_section_maps',
    descriptionKey: 'frameleaf_cc_section_maps_description',
    icon: mdiMapMarkerOutline,
  },
  {
    key: 'nightly-tasks',
    titleKey: 'frameleaf_cc_section_schedules',
    descriptionKey: 'frameleaf_cc_section_schedules_description',
    icon: mdiClockOutline,
  },
  {
    key: 'notifications',
    titleKey: 'frameleaf_cc_section_email',
    descriptionKey: 'frameleaf_cc_section_email_description',
    icon: mdiBellOutline,
  },
  {
    key: 'server',
    titleKey: 'frameleaf_cc_section_identity',
    descriptionKey: 'frameleaf_cc_section_identity_description',
    icon: mdiServerOutline,
  },
  {
    key: 'smart-albums',
    titleKey: 'frameleaf_cc_section_smart_albums',
    descriptionKey: 'frameleaf_cc_section_smart_albums_description',
    icon: mdiImageMultipleOutline,
  },
  {
    key: 'storage-template',
    titleKey: 'frameleaf_cc_section_organization',
    descriptionKey: 'frameleaf_cc_section_organization_description',
    icon: mdiFolderOutline,
  },
  {
    key: 'theme',
    titleKey: 'frameleaf_cc_section_branding',
    descriptionKey: 'frameleaf_cc_section_branding_description',
    icon: mdiPaletteOutline,
  },
  {
    key: 'trash',
    titleKey: 'frameleaf_cc_section_retention',
    descriptionKey: 'frameleaf_cc_section_retention_description',
    icon: mdiTrashCanOutline,
  },
  {
    key: 'version-check',
    titleKey: 'frameleaf_cc_section_versions',
    descriptionKey: 'frameleaf_cc_section_versions_description',
    icon: mdiUpdate,
  },
  // FL-2032: the library check after the last update.
  {
    key: 'after-update',
    titleKey: 'frameleaf_after_update_title',
    descriptionKey: 'frameleaf_after_update_description',
    icon: mdiUpdate,
  },
  {
    key: 'video-transcoding',
    titleKey: 'frameleaf_cc_section_playback',
    descriptionKey: 'frameleaf_cc_section_playback_description',
    icon: mdiVideoOutline,
  },
  // FL-422: Editing & playback's Editing group.
  {
    key: 'masters',
    titleKey: 'frameleaf_cc_section_masters',
    descriptionKey: 'frameleaf_cc_section_masters_description',
    icon: mdiImageEditOutline,
  },
  {
    key: 'restoration',
    titleKey: 'frameleaf_cc_section_restoration',
    descriptionKey: 'frameleaf_cc_section_restoration_description',
    icon: mdiAutoFix,
  },
  {
    key: 'studio',
    titleKey: 'frameleaf_cc_section_studio',
    descriptionKey: 'frameleaf_cc_section_studio_description',
    icon: mdiMovieEditOutline,
  },
] as const;

const settingsHref = (base: string, key: string) => `${base}?isOpen=${encodeURIComponent(key)}`;
/** A server settings section opens in its Command Center area (FL-71). */
const serverSettingsHref = (key: string) => commandCenterUrl(areaForSection(key), key);

/** The server refuses these to a child account (FL-814), so its settings and its search leave them out. */
const NOT_FOR_A_CHILD: ReadonlySet<string> = new Set([
  'shared-link-defaults',
  'legacy-contact',
  'frameleaf-account',
  'children',
]);

/** The account's own settings pages, without those this account can't use. */
export const offeredSettingsAreas = () =>
  isChildAccount() ? USER_SETTINGS_AREAS.filter(({ key }) => !NOT_FOR_A_CHILD.has(key)) : USER_SETTINGS_AREAS;

/** `words` is large and every page has the search entry, so it is loaded when search opens (the page names work before). */
export const buildSettingsCommands = (
  $t: MessageFormatter,
  context: CommandIndexContext,
  words: SettingsSearchWords = {},
): CommandInput[] => {
  const otherWords = (area: string | undefined, key: string) =>
    (words[`${area}/${key}`] ?? words[key] ?? [])
      .filter(({ server }) => context.isAdmin || !server)
      .flatMap(({ name, words }) => [name, words])
      .flatMap((message) => (message ? [$t(message)] : []));
  const areas: CommandInput[] = offeredSettingsAreas().map((area) => ({
    id: `user:${area.key}`,
    title: $t(area.titleKey as Translations),
    subtitle: $t('frameleaf_search_subtitle_settings'),
    icon: area.icon,
    keywords: [
      $t(area.descriptionKey as Translations),
      $t('settings'),
      ...otherWords(areaForPersonalSection(area.key), area.key),
    ],
    href: settingsHref(Route.userSettings(), area.key),
  }));

  if (!context.isAdmin) {
    return areas;
  }

  return [
    ...areas,
    ...ADMIN_SETTINGS_AREAS.map((area) => ({
      id: `admin:${area.key}`,
      title: $t(area.titleKey as Translations),
      subtitle: $t('frameleaf_search_subtitle_admin_settings'),
      icon: area.icon,
      keywords: [
        $t(area.descriptionKey as Translations),
        $t('admin.system_settings'),
        ...otherWords(areaForSection(area.key), area.key),
      ],
      href: serverSettingsHref(area.key),
    })),
    // OPS-14: the Public server URL opens on Server & updates, which every server has.
    {
      id: 'admin:public-server-url',
      title: $t('frameleaf_remote_public_url_title'),
      subtitle: $t('frameleaf_search_subtitle_admin_settings'),
      icon: mdiLinkVariant,
      keywords: [$t('frameleaf_remote_public_url_description'), $t('frameleaf_cc_section_cloud_remote')],
      href: serverSettingsHref('server'),
    },
  ];
};

/* -------------------------------------------------------------------------- */
/* Live catalogue: people, albums, places                                      */
/* -------------------------------------------------------------------------- */

/** How many of each kind the palette offers. The ranking decides which ones survive. */
const PEOPLE_LIMIT = 40;
const ALBUM_LIMIT = 60;
const PLACE_LIMIT = 40;

export interface CommandCatalogue {
  people: PersonResponseDto[];
  albums: AlbumRailItemDto[];
  places: { field: 'city' | 'state' | 'country'; value: string }[];
}

export const emptyCommandCatalogue = (): CommandCatalogue => ({ people: [], albums: [], places: [] });

/**
 * Load the catalogue for a query term. Every request carries the caller's `AbortSignal`, so a
 * superseded keystroke's response is discarded by `fetch` before it can reach the palette: an
 * out-of-order answer can never overwrite a newer one.
 *
 * The albums are the list the sidebar keeps, read again when the palette opens and never for a keystroke; the ones whose name
 * holds the term come first, so the limit never cuts off a match.
 *
 * A failing group yields an empty list rather than failing the whole load, so the palette keeps
 * ranking pages and settings when, say, the people endpoint is unavailable.
 */
export const loadCommandCatalogue = async (term: string, signal?: AbortSignal): Promise<CommandCatalogue> => {
  const trimmed = term.trim();

  const settle = async <T>(work: Promise<T>, fallback: T): Promise<T> => {
    try {
      // an empty body during a server hiccup resolves to null rather than rejecting
      return (await work) ?? fallback;
    } catch (error) {
      if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
        throw error;
      }
      return fallback;
    }
  };

  const [people, albums, city, state, country] = await Promise.all([
    settle<PersonResponseDto[]>(
      trimmed
        ? searchPerson({ name: trimmed, withHidden: false }, { signal })
        : getAllPeople({ withHidden: false, page: 1, size: PEOPLE_LIMIT }, { signal }).then(
            (response) => response.people,
          ),
      [],
    ),
    settle<AlbumRailItemDto[]>(railSession.loadAlbums(undefined, { refresh: !trimmed }), []),
    settle<string[]>(sharedSearchSuggestions(SearchSuggestionType.City, signal), []),
    settle<string[]>(sharedSearchSuggestions(SearchSuggestionType.State, signal), []),
    settle<string[]>(sharedSearchSuggestions(SearchSuggestionType.Country, signal), []),
  ]);

  const places = [
    ...city.map((value) => ({ field: 'city' as const, value })),
    ...state.map((value) => ({ field: 'state' as const, value })),
    ...country.map((value) => ({ field: 'country' as const, value })),
  ].filter((place) => !!place.value);

  return {
    people: people.slice(0, PEOPLE_LIMIT),
    albums: [...new Set([...searchAlbums(albums, trimmed), ...albums])].slice(0, ALBUM_LIMIT),
    places: places.slice(0, PLACE_LIMIT),
  };
};

const countLabel = ($t: MessageFormatter, count: number) => $t('items_count', { values: { count } });

export const buildCatalogueCommands = (
  $t: MessageFormatter,
  catalogue: CommandCatalogue,
): Required<Pick<CommandIndexInput, 'people' | 'collections' | 'places'>> => ({
  people: catalogue.people.map((person) => ({
    id: person.id,
    title: person.name || $t('no_name'),
    subtitle: $t('person'),
    icon: mdiAccountOutline,
    keywords: [$t('people')],
    href: Route.viewPerson({ id: person.id }),
  })),
  collections: catalogue.albums.map((album) => ({
    id: album.id,
    title: album.albumName,
    subtitle: [albumKindLabel($t, album), countLabel($t, album.assetCount)].filter(Boolean).join(' · '),
    icon: album.kind === 'space' ? mdiAccountMultipleOutline : mdiImageAlbum,
    href: Route.viewAlbum({ id: album.id }),
  })),
  places: catalogue.places.map((place) => ({
    id: `${place.field}:${place.value}`,
    title: place.value,
    subtitle: $t(PLACE_FIELD_LABELS[place.field]),
    icon: mdiMapMarkerOutline,
    keywords: [$t('places')],
    // A place opens the search results for that field, which is exactly the filter a chip
    // would carry, so the destination and the filter stay one thing.
    href: placeHref(place.field, place.value),
  })),
});

const PLACE_FIELD_LABELS = { city: 'city', state: 'state', country: 'country' } as const;

/** `city`, `state` and `country` are real `MetadataSearchDto` fields, so the link is a real search. */
const placeHref = (field: 'city' | 'state' | 'country', value: string) => {
  switch (field) {
    case 'state': {
      return Route.search({ state: value });
    }
    case 'country': {
      return Route.search({ country: value });
    }
    default: {
      return Route.search({ city: value });
    }
  }
};

const albumKindLabel = ($t: MessageFormatter, album: AlbumRailItemDto) => {
  switch (album.kind) {
    case 'collection': {
      return $t('frameleaf_search_kind_collection');
    }
    case 'space': {
      return $t('frameleaf_search_kind_space');
    }
    default: {
      return $t('album');
    }
  }
};
