<script lang="ts" module>
  import { look } from '$lib/frameleaf/look.svelte';
  import type { SettingsAreaId as AreaId } from '$lib/frameleaf/settings-areas';
  import type { Component } from 'svelte';

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each page declares its own props
  type Page = () => Promise<{ default: Component<any> }>;

  // FL-1799: an area's page is fetched when the area is first opened, not with the Command Center.
  const loadAnalytics: Page = () => import('$lib/components/frameleaf/analytics/AnalyticsArea.svelte');
  const loadUtilities: Page = () => import('$lib/components/frameleaf/settings/UtilitiesArea.svelte');
  const loadHouseholds: Page = () => import('$lib/components/frameleaf/households/LinkedHouseholds.svelte');
  const loadFrames: Page = () => import('$lib/components/frameleaf/frames/FramesSettings.svelte');
  const loadOverview: Page = () => import('$lib/components/frameleaf/settings/overview/Overview.svelte');
  const loadBackupArea: Page = () => import('$lib/components/frameleaf/backup/BackupArea.svelte');
  const loadCloudTour: Page = () => import('$lib/components/frameleaf/cloud/CloudTourHost.svelte');
  /** Landing pages that list the area's sections. */
  const SECTION_LANDINGS: Partial<Record<AreaId, Page>> = {
    notifications: () => import('$lib/components/frameleaf/settings/notifications/NotificationsLanding.svelte'),
    server: () => import('$lib/components/frameleaf/settings/server-settings/ServerLanding.svelte'),
    preferences: () => import('$lib/components/frameleaf/settings/preferences/PreferencesLanding.svelte'),
    intelligence: () => import('$lib/components/frameleaf/settings/intelligence/SearchLanding.svelte'),
    editing: () => import('$lib/components/frameleaf/settings/editing/EditingLanding.svelte'),
    privacy: () => import('$lib/components/frameleaf/settings/security/YourSignInLanding.svelte'),
  };
  /** Landing pages that take nothing. */
  const PLAIN_LANDINGS: Partial<Record<AreaId, Page>> = {
    care: () => import('$lib/components/frameleaf/settings/care/LibraryCareLanding.svelte'),
    storage: () => import('$lib/components/frameleaf/settings/storage/StorageLanding.svelte'),
    backup: () => import('$lib/components/frameleaf/settings/imports/ImportLanding.svelte'),
    maintenance: () => import('$lib/components/frameleaf/settings/care/MaintenanceLanding.svelte'),
    security: () => import('$lib/components/frameleaf/settings/security/WhoCanSignInLanding.svelte'),
    cloud: () => import('$lib/components/frameleaf/settings/cloud/CloudLanding.svelte'),
  };
</script>

<script lang="ts">
  /**
   * The Frameleaf Command Center (FL-71), ported from the design template's `CommandCenter.jsx`
   * shell (lines 568-852): one full-screen settings screen for every account. The navigation has
   * the "Settings" title with its collapse control, "Back to library", the areas grouped as in
   * `settings-catalog.mjs` and the account foot; the context bar names the server, the "Viewing"
   * scope and the settings search; the page shows one area's section directory, or one section
   * with its breadcrumb. An area or section the account may not use is not offered at all: server
   * settings are only in the section list the page passes for an administrator.
   *
   * URL contract (`commandCenterUrl`): `?area=<id>&section=<key>`. Older `?isOpen=<key>` (and
   * `?open=oauth`) links still open the section that key names (nested groups keep reading `isOpen` through the accordion
   * manager), and `?scope=` carries the "Viewing" choice between areas.
   *
   * FL-66: every server section edits one settings draft (`system-config-draft.svelte.ts`), so
   * changes made in one area are kept while another is open. Areas with unsaved changes are marked
   * in the navigation, the draft's messages sit under the heading, and the settings bar saves every
   * page together. "Change history" lists the saved settings changes the server recorded.
   */
  import { searchShortcutHintKey } from '$lib/frameleaf/search-shortcuts';
  import { beforeNavigate, goto } from '$app/navigation';
  import { gotoWithFocusAndScroll } from '$lib/utils/navigation';
  import { page } from '$app/state';
  import { BACKUP_PLACE_COPY } from '$lib/components/frameleaf/backup/backup-places';
  import BackLink from '$lib/components/frameleaf/settings/kit/BackLink.svelte';
  import type { KitTone } from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import { ownPreferencesPending } from '$lib/components/frameleaf/settings/own-preferences-pending.svelte';
  import Lazy from '$lib/components/frameleaf/settings/Lazy.svelte';
  import { insidePageMain } from '$lib/components/layouts/user-shell.svelte';
  import SettingsChangeHistory from '$lib/components/frameleaf/settings/SettingsChangeHistory.svelte';
  import SettingsDirectory, { type DirectoryRow } from '$lib/components/frameleaf/settings/SettingsDirectory.svelte';
  import SettingsDraftNotices from '$lib/components/frameleaf/settings/SettingsDraftNotices.svelte';
  import SettingsOverline from '$lib/components/frameleaf/settings/SettingsOverline.svelte';
  import SettingsSaveBar from '$lib/components/frameleaf/settings/SettingsSaveBar.svelte';
  import { foldName, headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import {
    areaForPersonalSection,
    areaForSection,
    backupPageFor,
    commandCenterUrl,
    DIRECT_SECTION,
    NAV_HIDDEN_SECTIONS,
    hasLandingPage,
    honoursScope,
    isBackupSection,
    presentedArea,
    presentedAreaForSection,
    directoryGroup,
    isAreaAvailable,
    isPlainArea,
    defaultSettingsArea,
    isPlaceArea,
    navAreaOf,
    isScreenArea,
    PAGE_DESCRIPTIONS,
    resolveSettingsArea,
    resolveSettingsSection,
    sectionScope,
    sectionsForArea,
    SETTINGS_AREAS,
    SETTINGS_GROUP_ORDER,
    type SettingsAreaId,
    type SettingsGroupId,
    type SettingsHostSection,
  } from '$lib/frameleaf/settings-areas';
  import { searchHintWords, searchSettings } from '$lib/frameleaf/settings-search';
  import type { SettingsPage } from '$lib/frameleaf/look2-settings-pages';
  import { menuName } from '$lib/frameleaf/menu-name';
  import { motionFade, motionScrollBehavior, motionSlide, reveal } from '$lib/frameleaf/motion';
  import { DURATION } from '$lib/frameleaf/tokens';
  import { sectionForConfigPath } from '$lib/frameleaf/system-config-draft';
  import { getSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { isImportTool, LIBRARY_CARE_TOOLS, utilityTool, utilityToolsFor } from '$lib/frameleaf/utilities';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { mediaQueryManager } from '$lib/stores/media-query-manager.svelte';
  import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
  import { Route } from '$lib/route';
  import { locale, sidebarCollapsed } from '$lib/stores/preferences.store';
  import { sidebarStore } from '$lib/stores/sidebar.svelte';
  import {
    AnalyticsScopeKind,
    LookView,
    getAdminConfigHistory,
    getMyPreferenceHistory,
    getAnalyticsScopes,
    type AnalyticsScopeOptionDto,
    type SystemConfigHistoryEntryDto,
    type UserPreferenceHistoryEntryDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAccountLockOutline,
    mdiAccountMultipleOutline,
    mdiAccountOutline,
    mdiDeleteOutline,
    mdiViewDashboardOutline,
    mdiWrenchOutline,
    mdiArrowLeft,
    mdiBackupRestore,
    mdiBellOutline,
    mdiChartTimelineVariant,
    mdiChevronDoubleLeft,
    mdiChevronDoubleRight,
    mdiChevronRight,
    mdiClose,
    mdiCloudOutline,
    mdiDesktopTowerMonitor,
    mdiFolderOutline,
    mdiHarddisk,
    mdiHistory,
    mdiImageSearchOutline,
    mdiKeyboardOutline,
    mdiMagnify,
    mdiTrayArrowDown,
    mdiMovieOpenOutline,
    mdiServerOutline,
    mdiShieldCheckOutline,
    mdiShieldLockOutline,
    mdiTools,
    mdiRobotOutline,
  } from '@mdi/js';
  import { tick, untrack, type Snippet } from 'svelte';
  import { t } from '$lib/frameleaf/american';
  import { type Translations } from 'svelte-i18n';

  let {
    sections: given,
    disabled = false,
    areaPanel,
    sectionBody,
  }: {
    sections: SettingsHostSection[];
    disabled?: boolean;
    /** An area's own manager inside the command center (the Libraries manager). */
    areaPanel?: Snippet<[SettingsAreaId]>;
    /** Draws an account section that has no `component` of its own. */
    sectionBody?: Snippet<[SettingsHostSection]>;
  } = $props();

  const isAdmin = $derived(authManager.user.isAdmin);
  /** FL-196: "Take the tour again …" after the linked-server tour was skipped. */
  let tourNotice = $state('');
  const settingsDraft = getSystemConfigDraft();

  /** Frameleaf 2.0 (FL-2492): its own list of pages over the same addresses, pages and permissions. */
  let parts = $state.raw<typeof import('$lib/frameleaf/look2-settings')>();
  $effect(() => {
    if (look.isV2 && !parts) {
      import('$lib/frameleaf/look2-settings')
        .then((loaded) => (parts = loaded))
        // Offline, or an update replaced the file: the classic Settings has every page too.
        .catch(() => {});
    }
  });
  const loaded = $derived(look.isV2 ? parts : undefined);
  const sections = $derived(
    loaded ? given.map((section) => ({ ...section, title: $headingName(section.title) })) : given,
  );

  type AreaCopy = { title: string; description: string; icon: string };
  const classicCopy: Record<SettingsAreaId, AreaCopy> = $derived({
    overview: {
      title: $t('frameleaf_settings_area_overview'),
      description: $t('frameleaf_settings_area_overview_description'),
      icon: mdiViewDashboardOutline,
    },
    analytics: {
      title: $t('frameleaf_settings_area_analytics'),
      description: $t('frameleaf_settings_area_analytics_description'),
      icon: mdiChartTimelineVariant,
    },
    backups: {
      title: $t('frameleaf_settings_area_backups'),
      description: $t('frameleaf_settings_area_backups_description'),
      icon: mdiBackupRestore,
    },
    storage: {
      title: $t('frameleaf_settings_area_storage'),
      description: $t('frameleaf_settings_area_storage_description'),
      icon: mdiHarddisk,
    },
    backup: {
      title: $t('frameleaf_settings_area_backup'),
      description: $t('frameleaf_settings_area_backup_description'),
      // Not Backup's icon: this area is imports and preservation (design review finding 66).
      icon: mdiTrayArrowDown,
    },
    intelligence: {
      title: $t('frameleaf_settings_area_intelligence'),
      description: $t('frameleaf_settings_area_intelligence_description'),
      icon: mdiImageSearchOutline,
    },
    editing: {
      title: $t('frameleaf_settings_area_editing'),
      description: $t('frameleaf_settings_area_editing_description'),
      icon: mdiMovieOpenOutline,
    },
    care: {
      title: $t('frameleaf_settings_area_care'),
      description: $t('frameleaf_settings_area_care_description'),
      icon: mdiShieldCheckOutline,
    },
    processing: {
      title: $t('frameleaf_computers_area'),
      description: $t('frameleaf_computers_area_description'),
      icon: mdiDesktopTowerMonitor,
    },
    // FL-154: the template's Frameleaf Cloud area (settings-catalog.mjs:125-131).
    cloud: {
      title: $t('frameleaf_settings_area_cloud'),
      description: $t('frameleaf_settings_area_cloud_description'),
      icon: mdiCloudOutline,
    },
    security: {
      title: $t('frameleaf_settings_area_security'),
      description: $t('frameleaf_settings_area_security_description'),
      icon: mdiShieldLockOutline,
    },
    // FL-367: a person's own sign-in, devices, keys and Locked photos.
    privacy: {
      title: $t('frameleaf_settings_area_privacy'),
      description: $t('frameleaf_settings_area_privacy_description'),
      icon: mdiAccountLockOutline,
    },
    notifications: {
      title: $t('frameleaf_settings_area_notifications'),
      description: $t('frameleaf_settings_area_notifications_description'),
      icon: mdiBellOutline,
    },
    server: {
      title: $t('frameleaf_settings_area_server'),
      description: $t('frameleaf_settings_area_server_description'),
      icon: mdiServerOutline,
    },
    sharing: {
      title: $t('frameleaf_settings_area_sharing'),
      description: $t('frameleaf_settings_area_sharing_description'),
      icon: mdiAccountMultipleOutline,
    },
    maintenance: {
      title: $t('frameleaf_settings_area_maintenance'),
      description: $t('frameleaf_settings_area_maintenance_description'),
      icon: mdiWrenchOutline,
    },
    users: {
      title: $t('frameleaf_settings_area_users'),
      description: $t('frameleaf_settings_area_users_description'),
      icon: mdiAccountMultipleOutline,
    },
    trash: {
      title: $t('frameleaf_settings_area_trash'),
      description: $t('frameleaf_settings_area_trash_description'),
      icon: mdiDeleteOutline,
    },
    preferences: {
      title: $t('frameleaf_settings_area_preferences'),
      description: $t('frameleaf_settings_area_preferences_description'),
      icon: mdiAccountOutline,
    },
    libraries: {
      title: $t('frameleaf_settings_area_libraries'),
      description: $t('frameleaf_settings_area_libraries_description'),
      icon: mdiFolderOutline,
    },
    // FL-1807: the tools' pages belong to Library care; the Tools directory is gone.
    utilities: {
      title: $t('frameleaf_library_care'),
      description: $t('frameleaf_settings_area_care_description'),
      icon: mdiTools,
    },
    history: {
      title: $t('frameleaf_settings_area_history'),
      // A member sees only their own changes, and the description says so (FL-368).
      description: settingsDraft
        ? $t('frameleaf_settings_area_history_description')
        : $t('frameleaf_words_history_description_own'),
      icon: mdiHistory,
    },
  });
  /** An area is called what the page that shows it is called. */
  const areaCopy = $derived.by(() => {
    if (!loaded) {
      return classicCopy;
    }
    const named = Object.entries(classicCopy).map(([id, copy]) => {
      const owner = loaded.pageAt(id as SettingsAreaId);
      const isOwn = owner?.area === id && owner.id !== 'home';
      return [id, { ...copy, title: isOwn ? $menuName(owner.name) : $headingName(copy.title) }];
    });
    return Object.fromEntries(named) as typeof classicCopy;
  });

  /** Backup's pages that hold settings, by their tab or the place they are for. */
  const BACKUP_PAGE_NAMES: Record<string, Translations> = {
    schedule: 'frameleaf_backup_tab_schedule',
    cloud: BACKUP_PLACE_COPY.cloud.name,
    local: BACKUP_PLACE_COPY.local.name,
  };
  /** A settings page as the navigation names it ("Server & updates › Updates"), for Change history. */
  const pageTitleOf = (target: { area: SettingsAreaId; section?: string }) => {
    const key =
      target.area === 'utilities'
        ? utilityTool(target.section ?? null)?.titleKey
        : target.area === 'backups'
          ? BACKUP_PAGE_NAMES[target.section ?? '']
          : undefined;
    const title = key ? $t(key) : sections.find((section) => section.key === target.section)?.title;
    const owner = loaded?.pageAt(target.area, target.section);
    const areaTitle = owner ? $menuName(owner.name) : areaCopy[navAreaOf(target.area, target.section)].title;
    return title && title !== areaTitle ? `${areaTitle} › ${title}` : areaTitle;
  };

  const groupCopy: Record<SettingsGroupId, string> = $derived({
    command: $t('frameleaf_settings_group_command'),
    library: $t('frameleaf_settings_group_library'),
    server: $t('frameleaf_settings_group_server'),
    personal: $t('frameleaf_settings_group_personal'),
  });

  /** Areas this account may open: every area with a section it is offered, or a screen of its own. */
  const visibleAreas = $derived(
    SETTINGS_AREAS.filter(
      (item) =>
        isAreaAvailable(item, isAdmin) &&
        (isScreenArea(item.id) ||
          item.id === 'libraries' ||
          // Library care always lists the repair tools the account may run.
          item.id === 'care' ||
          sectionsForArea(sections, item.id).length > 0),
    ),
  );

  // Older links name a section with `isOpen`; the sign-in provider section also answers `?open=oauth`
  // and the provider's own return to this page (FL-67).
  const legacyOpen = $derived(
    [
      page.url.searchParams.get('isOpen'),
      page.url.searchParams.get('open'),
      !page.url.searchParams.has('area') && (page.url.searchParams.has('code') || page.url.searchParams.has('error'))
        ? 'oauth'
        : null,
    ]
      .filter(Boolean)
      .join(' '),
  );
  const requestedArea = $derived(
    resolveSettingsArea({
      area: page.url.searchParams.get('area'),
      section: page.url.searchParams.get('section'),
      isOpen: legacyOpen,
      isAdmin,
    }),
  );
  // An area this account may not open falls back to the first one it may. This is the area the
  // address names; `area` below is the one the page is shown in.
  const addressArea = $derived(
    visibleAreas.some((item) => item.id === requestedArea) ? requestedArea : defaultSettingsArea(isAdmin),
  );
  const selectedKey = $derived(
    resolveSettingsSection(addressArea, { section: page.url.searchParams.get('section'), isOpen: legacyOpen }),
  );
  const selected = $derived(sectionsForArea(sections, addressArea).find((section) => section.key === selectedKey));
  /** A repair tool opened from Library care stays under Library care (`&from=care`). */
  const careTool = $derived.by(() => {
    if (addressArea !== 'utilities' || page.url.searchParams.get('from') !== 'care') {
      return;
    }
    const tool = utilityTool(page.url.searchParams.get('section'));
    return tool && LIBRARY_CARE_TOOLS.includes(tool.id) && visibleAreas.some((item) => item.id === 'care')
      ? tool
      : undefined;
  });
  /**
   * The area the page is shown in: the one its address names, except that every backup page is part
   * of Backup (design review finding 66) and a repair tool opened from Library care stays there.
   */
  const area = $derived(careTool ? 'care' : presentedArea(addressArea, selected?.key));
  /** FL-1806: Trash is a place beside the library rail, not Settings. */
  const place = $derived(isPlaceArea(area));
  /** FL-1886, FL-2069: Utilities' tools show as part of Import (iCloud Photos, the phone apps) or Library care. */
  const navArea = $derived(navAreaOf(area, page.url.searchParams.get('section')));
  /**
   * 2.0 has the search, the way around and the page's frame of its own; Trash is not one of its Settings pages, so it
   * takes only the frame, beside the library's own sidebar and search.
   */
  const two = $derived(place ? undefined : loaded);
  const isAdvanced = $derived(look.isAdvanced);
  /** Everyday is short enough to keep its names, and a drawer has the room: only Advanced on a wide page narrows. */
  const canNarrow = $derived(isAdvanced && mediaQueryManager.isFullSidebar);
  const narrow = $derived($sidebarCollapsed && (!two || canNarrow));
  /** Settings opens on its list of pages: under the Overview, and for everyone who has no Overview. */
  const isHome = $derived(
    !!two &&
      (area === 'overview' ||
        requestedArea === 'overview' ||
        (!isAdmin && !legacyOpen && !selectedKey && !page.url.searchParams.has('area'))),
  );
  // Utilities' tools are not sections, so only its address says which one it is.
  const pagePlace = $derived(
    two && !isHome
      ? two.pageAt(addressArea, addressArea === 'utilities' ? page.url.searchParams.get('section') : selectedKey)
      : undefined,
  );
  const here = $derived(pagePlace?.id ?? 'home');
  const openAreas = $derived(new Set(visibleAreas.map(({ id }) => id)));
  const openPage = (target: SettingsPage) =>
    target.id === 'home' && !isAdmin ? navigate() : navigate(target.area, target.section);
  /** FL-998: Linked households is a page of People & sharing, for administrators (`section=households`). */
  const householdsPage = $derived(
    area === 'sharing' && isAdmin && page.url.searchParams.get('section') === 'households',
  );
  /** FL-2021: Frames is a page of People & sharing, for everyone (`section=frames`). */
  const framesPage = $derived(area === 'sharing' && page.url.searchParams.get('section') === 'frames');
  /** Pages of other areas that 2.0 lists at the foot of this one, for an account that has them. */
  const alsoHere = $derived(
    two &&
      !isHome &&
      !householdsPage &&
      !framesPage &&
      pagePlace?.area === area &&
      (!selectedKey || DIRECT_SECTION[area] === selectedKey)
      ? (pagePlace.also ?? []).flatMap((also) => {
          const section = sections.find(({ key }) => key === also.section);
          return section && openAreas.has(also.area) ? [{ area: also.area, section }] : [];
        })
      : [],
  );
  /** `?view=advanced` opens one page with everything on it; choosing a view for the app takes its place. */
  let viewSeen = look.view;
  $effect(() => {
    if (look.view === viewSeen) {
      return;
    }
    viewSeen = look.view;
    const url = untrack(() => new URL(page.url.href));
    if (url.searchParams.has('view')) {
      url.searchParams.delete('view');
      void goto(url.pathname + url.search, { replace: true, reset: false });
    }
  });
  /** The Settings list: no row for Utilities, whose tools belong to other rows, nor for Trash. */
  const navAreas = $derived(visibleAreas.filter((item) => item.id !== 'utilities' && !isPlaceArea(item.id)));
  const sectionLanding = $derived(SECTION_LANDINGS[area]);
  const plainLanding = $derived(PLAIN_LANDINGS[area]);
  const backupPage = $derived(
    area === 'backups'
      ? backupPageFor(addressArea, selected?.key, {
          section: page.url.searchParams.get('section'),
          backupView: page.url.searchParams.get('backupView'),
        })
      : undefined,
  );
  const areaDefinition = $derived(SETTINGS_AREAS.find((item) => item.id === area));
  /** The sections listed under the shown area: Backup's pages are listed only under Backup. */
  const areaSections = $derived(
    sectionsForArea(sections, area).filter((section) => !isBackupSection(area, section.key)),
  );
  /**
   * Sections that are managers or administration tools with their own grouped containers, rather
   * than one grouped list of settings: they take the page width without a card around their cards
   * (command-center.css:1710-1717). Section D of the Sept 24 port plan: render workers, workers and
   * ML destinations, deduplication, maintenance, enrichment and repair queues.
   */
  const MANAGER_SECTIONS = [
    'accounts',
    // Libraries › Folder checks draws its own kit cards (LibrarySettings), under the Libraries manager.
    'external-library',
    'contents',
    'queues',
    'computers',
    'cloud-processing',
    'hardware',
    // FL-365: the Storage & originals pages draw their own kit cards.
    'storage-template',
    'trash',
    'migration',
    // FL-363: the Overnight schedule draws its own kit cards.
    'nightly-tasks',
    // FL-155..FL-158: the Frameleaf Cloud pages draw their own cards (frameleaf-cloud.css:3-7).
    'cloud-account',
    'cloud-plan',
    'cloud-license',
    'cloud-remote',
    'cloud-backup',
    'frameleaf-signin',
    'mode',
    'backups',
    'integrity',
    'enrichment-care',
    'repair',
    // ACCOUNT-P6: the Google Photos import page draws its own kit cards (status, steps, imports).
    'takeout',
    // FL-1016: a cloud drive's page draws its own heading, steps and kit cards.
    'cloud-drive',
    // FL-1045, FL-1048: a Flickr or chat export's page draws its own heading, steps and kit cards.
    'flickr',
    'chat-export',
    // FL-362: "What Cloud Backup keeps" is a kit Section of its own.
    'cloud-backup-choice',
  ];
  /** Pages opened from another page of their area, and that page (`settings-v2/care/duplicates.jsx`). */
  // Approved design (2026-11-04): Graphics card check is opened from Computers and goes back there.
  // FL-1338: Damaged and missing files goes back to Things to fix (`care/files.jsx`), for an account that has it.
  const PARENT_PAGES: Readonly<Record<string, string>> = {
    deduplication: 'duplicates',
    hardware: 'computers',
    files: 'repair',
  };
  /** Pages that go back to their parent page but keep their area's name above the title (`care/files.jsx`). */
  const AREA_OVERLINE_PAGES: ReadonlySet<string> = new Set(['files']);
  /** File checks, whose pages open one check's list in place (`?report=<type>`). */
  const SECTION_REPORTS = new Set(['integrity-checks', 'integrity']);
  /** One check's list names itself in the heading ("Missing files report"), not "File checks". */
  const REPORT_NAMES: Readonly<Record<string, Translations>> = {
    missing_file: 'frameleaf_care_fc_missing_name',
    checksum_mismatch: 'frameleaf_care_fc_damaged_name',
    untracked_file: 'frameleaf_care_fc_stray_name',
  };
  const reportName = $derived.by(() => {
    const key = page.url.searchParams.get('report');
    return selected && SECTION_REPORTS.has(selected.key) && key && Object.hasOwn(REPORT_NAMES, key)
      ? $t('admin.frameleaf_maintenance_report_title', { values: { title: $t(REPORT_NAMES[key]) } })
      : undefined;
  });
  // A page named like its area does not repeat the name as a breadcrumb (CommandCenter.jsx:721-731):
  // the overline names the area's group instead. Backup is one screen under one heading, whichever
  // of its pages (or older addresses) is open; People & sharing is one page under its area's name.
  const titled = $derived(area === 'backups' || area === 'sharing' ? undefined : selected);
  const breadcrumb = $derived(titled !== undefined && titled.title !== areaCopy[area].title);
  /** ADMIN-P6: the prototype's description under the page heading, where the page has one. */
  const pageDescription = $derived(
    titled && Object.hasOwn(PAGE_DESCRIPTIONS, titled.key) ? PAGE_DESCRIPTIONS[titled.key] : undefined,
  );
  // Pages opened from a landing page (FL-364) or a plain-words landing page (FL-361) go back with
  // "‹ Area" under the heading and name only the area in the overline, as `settings-v2/kit.jsx` Page does.
  const backToArea = $derived(
    // Libraries › Folder checks goes back to the Libraries page (prototype folders.jsx FolderChecks).
    area === 'libraries' ||
      hasLandingPage(area) ||
      (isPlainArea(area) && breadcrumb) ||
      (selected !== undefined && Object.hasOwn(PARENT_PAGES, selected.key)),
  );
  /**
   * Computers & background work has no landing page: each of its pages names the area in the
   * overline (settings-v2 `Page`), as a crumb back to the area would only reopen Background work.
   */
  const areaOverline = $derived(area === 'processing');
  /**
   * Where that "‹" goes (ADMIN-P9): back to the page it was opened from, as the prototype's `back`
   * does. A page opened from another page of its area goes back there (Merge older copies is opened
   * from Duplicates), one check's list (`?report=`) goes back to File checks, and every other page
   * goes back to its area's landing page. The overline names the same page as the link.
   */
  const GROUP_OVERLINE_AREAS: ReadonlySet<SettingsAreaId> = new Set(['cloud', 'security', 'privacy']);
  const backTarget = $derived.by((): { href: string; label: string; overline: string } => {
    // A page 2.0 lists under another page than its area's goes back there.
    if (pagePlace && pagePlace.area !== area) {
      const label = $menuName(pagePlace.name);
      return { href: commandCenterUrl(pagePlace.area, pagePlace.section), label, overline: label };
    }
    if (selected && SECTION_REPORTS.has(selected.key) && page.url.searchParams.has('report')) {
      return { href: commandCenterUrl(area, selected.key), label: selected.title, overline: areaCopy[area].title };
    }
    const parent = selected ? areaSections.find((section) => section.key === PARENT_PAGES[selected.key]) : undefined;
    // The prototype's Frameleaf Cloud, Who can sign in and Your sign-in & privacy pages name their
    // group ("Your server", "Personal") above the title; every other area names itself.
    const overline = GROUP_OVERLINE_AREAS.has(area)
      ? groupCopy[areaDefinition?.group ?? 'server']
      : areaCopy[area].title;
    return parent
      ? {
          href: commandCenterUrl(area, parent.key),
          label: parent.title,
          overline: selected && AREA_OVERLINE_PAGES.has(selected.key) ? overline : parent.title,
        }
      : { href: commandCenterUrl(area), label: areaCopy[area].title, overline };
  });
  /** 2.0 has the way back above the title, on every page that is opened from another. */
  const goesBack = $derived(backToArea || (!!pagePlace && pagePlace.area !== area));
  // As in the template, the Users manager carries its own heading. Background work keeps the area's
  // heading on every view, one task's screen (`?queue=`) included: the task names itself under Advanced.
  // FL-1016: a cloud drive's page names the drive, with its Beta label, in a heading of its own.
  const ownHeading = $derived(
    area === 'users' || (!!selected && ['cloud-drive', 'flickr', 'chat-export'].includes(selected.key)),
  );

  /** The navigation's pages under the current area: its sections. */
  const utilityTools = $derived(utilityToolsFor(isAdmin));
  type NavPage = { key: string; title: string; area: SettingsAreaId; section?: string };
  const children = $derived.by((): NavPage[] => {
    // Backup's pages are side by side in the page itself, as in the prototype; Tools lists its tools
    // on its own page, so the rail shows none under it (prototype); an area with a landing page
    // (FL-364) or a plain-words area (FL-368) lists its pages on its own landing page.
    if (['libraries', 'trash', 'backups', 'utilities'].includes(area) || hasLandingPage(area) || isPlainArea(area)) {
      return [];
    }
    return areaSections
      .filter((section) => !NAV_HIDDEN_SECTIONS[area]?.includes(section.key))
      .map((section) => ({ key: section.key, title: section.title, area, section: section.key }));
  });
  /** The area directory's rows: its sections. Library care lists its tools on its own landing page (FL-366). */
  const directoryRows = $derived.by((): DirectoryRow[] => {
    const group = (key: string) => {
      const id = directoryGroup(area, key);
      return id ? $t(`frameleaf_cc_group_${id}` as Translations) : undefined;
    };
    const rows: DirectoryRow[] = areaSections.map((section) => ({
      id: `${section.admin ? 'server' : 'account'}:${section.key}`,
      title: section.title,
      description: section.subtitle,
      group: group(section.key),
      scope: sectionScope(section),
      // FL-168: every section row carries its icon, as the prototype's SectionDirectory draws it
      icon: section.icon,
      onSelect: () => void navigate(area, section.key),
    }));
    return rows;
  });
  // A page kept out of the rail (Graphics card check) marks the page it opens from (Computers).
  const activeChild = $derived(
    careTool
      ? undefined
      : selected && NAV_HIDDEN_SECTIONS[area]?.includes(selected.key)
        ? (PARENT_PAGES[selected.key] ?? selected.key)
        : selected?.key,
  );

  /**
   * FL-2129: keeps the current page's entry in view in the sidebar's own scrolling list. Not
   * `scrollIntoView`, which would also drag the page towards the phone's closed, off-screen drawer.
   */
  const revealCurrent = (nav: HTMLElement) => {
    const current = [...nav.querySelectorAll('[aria-current="page"]')].at(-1)?.getBoundingClientRect();
    const view = nav.getBoundingClientRect();
    if (current && current.top < view.top) {
      nav.scrollTop += current.top - view.top;
    } else if (current && current.bottom > view.bottom) {
      nav.scrollTop += current.bottom - view.bottom;
    }
  };
  /** Runs again for each page opened, once its entry is marked. */
  const currentInView = (nav: HTMLElement) => {
    void [navArea, activeChild, here, two];
    revealCurrent(nav);
  };

  let query = $state('');
  const searching = $derived(query.trim().length > 0);
  const areaOfSection = (section: SettingsHostSection) =>
    SETTINGS_AREAS.find((item) =>
      section.admin ? item.sections.includes(section.key) : item.personal?.includes(section.key),
    )?.id;

  type SearchResult = {
    id: string;
    area: SettingsAreaId;
    section?: string;
    overline: string;
    title: string;
    subtitle: string;
    /** What the classic look calls it, which still finds it in 2.0. */
    was?: string;
    /** The setting that matched, as its page draws it (FL-2110). */
    setting?: string;
  };
  const overlineOf = (owner: SettingsAreaId, key: string) => {
    const found = loaded?.pageAt(owner, key);
    return found && $menuName(found.name);
  };
  /** Every page this account can open from search, in the order the navigation has them. */
  const searchable = $derived.by((): SearchResult[] => {
    if (!searching) {
      return [];
    }
    const areaPages = visibleAreas
      // The tools' area has no page of its own (FL-1807); each tool is found by its own name.
      .filter((item) => item.id !== 'utilities')
      .map((item) => ({
        id: `area:${item.id}`,
        area: item.id,
        overline: loaded ? $t('settings') : groupCopy[item.group],
        title: areaCopy[item.id].title,
        subtitle: areaCopy[item.id].description,
        was: classicCopy[item.id].title,
      }));
    const sectionPages = sections.flatMap((section): SearchResult[] => {
      const owner = areaOfSection(section);
      return owner && visibleAreas.some((item) => item.id === owner)
        ? [
            {
              id: `${owner}:${section.key}`,
              area: owner,
              section: section.key,
              overline: overlineOf(owner, section.key) ?? areaCopy[presentedArea(owner, section.key)].title,
              title: section.title,
              subtitle: section.subtitle,
              was: given.find(({ key, admin }) => key === section.key && admin === section.admin)?.title,
            },
          ]
        : [];
    });
    const toolPages = utilityTools.map((tool) => ({
      id: `utilities:${tool.id}`,
      area: 'utilities' as const,
      section: tool.id,
      overline: isImportTool(tool.id) ? areaCopy.backup.title : areaCopy.utilities.title,
      title: $headingName($t(tool.titleKey)),
      subtitle: $t(tool.descriptionKey),
    }));
    return [...areaPages, ...sectionPages, ...toolPages];
  });
  const results = $derived.by(() => {
    const found = searchSettings($t, searchable, query, isAdmin);
    // An area that opens straight on its one page (Users, Trash) is that page, listed once.
    return found.filter((result) => {
      const only = DIRECT_SECTION[result.area];
      return result.section || !only || found.every((other) => other.area !== result.area || other.section !== only);
    });
  });

  /** The list of keyboard shortcuts is no page of its own, so 2.0's search opens the list itself. */
  const foundShortcuts = $derived(
    !!two &&
      query.trim().length > 2 &&
      [$t('keyboard_shortcuts'), 'keyboard shortcuts'].some((words) =>
        words.toLowerCase().includes(query.trim().toLowerCase()),
      ),
  );
  let shortcutsOpen = $state(false);
  const foundCount = $derived(results.length + (foundShortcuts ? 1 : 0));

  // FL-2244: "No settings found" suggests only words that find a page for this account.
  const searchHint = $derived.by(() => {
    if (!query.trim() || results.length > 0) {
      return '';
    }
    const words = searchHintWords($t, searchable, isAdmin).map((word) =>
      $t('frameleaf_cc_search_quoted', { values: { word } }),
    );
    return words.length > 0
      ? $t('frameleaf_cc_search_try', {
          values: { words: new Intl.ListFormat($locale, { style: 'long', type: 'disjunction' }).format(words) },
        })
      : '';
  });

  /** Settings pages (by section) holding unsaved changes of the settings draft. */
  const pendingSections = $derived(
    new Set((settingsDraft?.changes ?? []).flatMap((change) => sectionForConfigPath(change.path) ?? [])),
  );
  /**
   * Areas holding unsaved changes: the settings draft's, and the page on screen while one of the
   * account's own preference forms has changes (design review finding 70).
   */
  const pendingAreas = $derived.by(() => {
    const areas = new Set<SettingsAreaId>();
    for (const key of pendingSections) {
      const owner = presentedAreaForSection(key);
      if (owner) {
        areas.add(owner);
      }
    }
    if (ownPreferencesPending.dirty) {
      areas.add(area);
    }
    return areas;
  });
  const pendingPages = $derived.by(() => {
    const pages = new Set<SettingsPage['id']>();
    for (const key of two ? pendingSections : []) {
      const owner = areaForSection(key) ?? areaForPersonalSection(key);
      const found = owner && two?.pageAt(owner, key);
      if (found) {
        pages.add(found.id);
      }
    }
    if (ownPreferencesPending.dirty) {
      pages.add(here);
    }
    return pages;
  });
  const isChildPending = (child: NavPage) =>
    (child.section !== undefined && pendingSections.has(child.section)) ||
    (ownPreferencesPending.dirty && activeChild === child.key);

  // The settings change history, loaded with the page, after every save and when its area opens.
  let history = $state<SystemConfigHistoryEntryDto[] | null>(null);
  let historyError = $state(false);
  let historyRequest = 0;

  const loadHistory = async () => {
    const request = ++historyRequest;
    try {
      const { entries } = await getAdminConfigHistory();
      if (request === historyRequest) {
        history = entries;
        historyError = false;
      }
    } catch {
      if (request === historyRequest) {
        historyError = true;
      }
    }
  };

  // The settings change history, loaded when its area opens and reloaded after saves while open.
  $effect(() => {
    if (!settingsDraft || area !== 'history') {
      return;
    }
    void settingsDraft.revision;
    untrack(() => void loadHistory());
  });

  // FL-71 (CC-10): every account's own preference history, read when the area opens.
  let preferenceHistory = $state<UserPreferenceHistoryEntryDto[] | null>(null);
  let preferenceHistoryError = $state(false);
  const loadPreferenceHistory = async () => {
    try {
      preferenceHistory = (await getMyPreferenceHistory()).entries;
      preferenceHistoryError = false;
    } catch {
      preferenceHistoryError = true;
    }
  };
  $effect(() => {
    if (area === 'history') {
      untrack(() => void loadPreferenceHistory());
    }
  });

  // The "Viewing" choices an administrator has: the server, each account and each library.
  let scopes = $state<AnalyticsScopeOptionDto[]>([]);
  $effect(() => {
    if (!isAdmin) {
      return;
    }
    let cancelled = false;
    void getAnalyticsScopes()
      .then((result) => {
        if (!cancelled) {
          scopes = result.scopes;
        }
      })
      .catch(() => {
        if (!cancelled) {
          scopes = [];
        }
      });
    return () => {
      cancelled = true;
    };
  });
  const scope = $derived(page.url.searchParams.get('scope') ?? 'all');
  const SCOPE_GROUPS = [AnalyticsScopeKind.Host, AnalyticsScopeKind.Account, AnalyticsScopeKind.Library] as const;
  const scopeGroups = $derived(
    SCOPE_GROUPS.map((kind) => ({ kind, options: scopes.filter((option) => option.kind === kind) })).filter(
      (group) => group.options.length > 0,
    ),
  );

  // CC-4: the template's `settings.serverName` (CommandCenter.jsx:657), which an administrator sets in
  // Server identity; saved drafts apply at once. An unnamed server reads "This server", never its
  // host and port (design review, section 1 item 4).
  const serverName = $derived(
    settingsDraft?.baseline?.server?.name?.trim() ||
      serverConfigManager.value.serverName?.trim() ||
      $t('frameleaf_cc_this_server'),
  );

  /**
   * The "Viewing" picker is offered only where the page reads it: Overview, Library analytics,
   * Library care and the Job manager (design review finding 65). Elsewhere a quiet label says who
   * the page applies to.
   */
  const scoped = $derived(isAdmin && scopeGroups.length > 0 && honoursScope(addressArea, selected?.key));
  const appliesToAccount = $derived(
    careTool || addressArea === 'utilities'
      ? true
      : selected
        ? !selected.admin
        : (areaDefinition?.sections.length ?? 0) === 0 && !areaDefinition?.adminOnly,
  );

  // The template's library-scope note (CommandCenter.jsx:772-779): queues filter by account, not library.
  const libraryScope = $derived(
    scopes.find((option) => option.kind === AnalyticsScopeKind.Library && option.value === scope),
  );
  const libraryScopeOwner = $derived(
    libraryScope
      ? scopes.find((option) => option.kind === AnalyticsScopeKind.Account && option.userId === libraryScope.userId)
          ?.label
      : undefined,
  );

  const areaTitles = $derived(
    Object.fromEntries(Object.entries(areaCopy).map(([id, copy]) => [id, copy.title])) as Record<string, string>,
  );
  // Some server settings are on a page every account has (People & sharing), so the review names those pages too.
  const savedSections = $derived([
    ...sections.filter((section) => section.admin),
    ...sections.filter((section) => !section.admin),
  ]);

  let main = $state<HTMLElement>();
  /** Inside the library shell the layout's main landmark holds the settings; standalone, this is the main (FL-2258). */
  const mainTag = insidePageMain() ? 'div' : 'main';

  /** Moves focus to the page's heading, so a keyboard or screen reader hears that the page changed. */
  const focusHeading = async () => {
    await tick();
    const focus = () => {
      const heading = main?.querySelector('h1');
      if (!(heading instanceof HTMLElement)) {
        return false;
      }
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
      return true;
    };
    if (focus() || !main) {
      return;
    }
    // FL-1799: a page fetched on demand draws its own heading a moment later; focus it when it appears.
    const observer = new MutationObserver(() => focus() && stop());
    const timer = setTimeout(() => stop(), 5000);
    const stop = () => {
      observer.disconnect();
      clearTimeout(timer);
    };
    observer.observe(main, { childList: true, subtree: true });
  };

  // The question about unsaved changes is asked on the page that holds them, so the search gives way to it.
  beforeNavigate(() => {
    if (ownPreferencesPending.dirty) {
      query = '';
    }
  });

  /** Opens an area, or one of its sections, keeping the "Viewing" scope. */
  const navigate = async (next?: SettingsAreaId, section?: string, params: Record<string, string> = {}) => {
    sidebarStore.isOpen = false;
    const currentScope = page.url.searchParams.get('scope') ?? undefined;
    try {
      await gotoWithFocusAndScroll(commandCenterUrl(next, section, { ...params, scope: currentScope }), {
        keepFocus: true,
      });
    } finally {
      // Clear the search only once the new page is in place: clearing it first shows the page the
      // search started from until the navigation lands.
      query = '';
    }
    await focusHeading();
  };

  const seeAll = async () => {
    void look.set({ view: LookView.Advanced });
    if (main) {
      main.scrollTop = 0;
    }
    await focusHeading();
  };

  // The page scrolls inside `.cc-main`, which the router does not reset: a new page starts at its top
  // (design review finding 71). Also covers Back and Forward.
  const pageKey = $derived(
    `${isHome ? 'home' : addressArea}:${selectedKey ?? ''}:${householdsPage ? 'households' : framesPage ? 'frames' : ''}`,
  );
  /**
   * The page something was typed or chosen on. Most forms keep that to themselves until it is saved, and still lose it
   * when another page is opened.
   */
  let touchedPage = $state<string>();
  $effect(() => {
    void pageKey;
    touchedPage = undefined;
  });
  /** Marks the page for what somebody could lose: not for a search or a filter, which only narrow a list. */
  const touch = ({ target, type }: Event) => {
    const on = target as Element;
    if (
      !on.closest('[type="search"],[data-filter]') &&
      (type !== 'click' || on.closest('[role="switch"],[role="radio"],[aria-pressed]'))
    ) {
      touchedPage = pageKey;
    }
  };
  /** Never a tool: some decide about photos on keys pressed anywhere. */
  const keepsPage = $derived(addressArea !== 'utilities' && (ownPreferencesPending.dirty || touchedPage === pageKey));
  const scrollKey = $derived(
    `${pageKey}:${addressArea === 'utilities' || addressArea === 'backups' ? page.url.searchParams.get('section') : ''}:${two && selectedKey === 'computers' ? page.url.searchParams.get('view') : ''}`,
  );
  $effect(() => {
    void scrollKey;
    if (main) {
      main.scrollTop = 0;
    }
  });

  /** The setting as its page draws it: by its text, else by the name of its control or button. */
  const settingLabelled = (setting: string) => {
    // the page itself, not a notice above it that names the same setting
    const body = main?.querySelector('.cc-page');
    const all = (selector: string) => [...(body?.querySelectorAll<HTMLElement>(selector) ?? [])];
    // 2.0 may write a heading or a closed group its own way
    const written = new Set([setting, $headingName(setting), $foldName(setting)]);
    // a label may hold its field and a hint too
    const ownText = (element: HTMLElement) =>
      [...element.childNodes].map((node) => (node.nodeType === Node.TEXT_NODE ? node.textContent : '')).join('');
    return (
      all('strong, b, h2, h3, h4, label, legend, summary').find(
        (element) => written.has(element.textContent?.trim() ?? '') || written.has(ownText(element).trim()),
      ) ??
      all('[aria-label]').find((element) => element.getAttribute('aria-label') === setting) ??
      all('button, a').find((element) => element.textContent?.trim() === setting)
    );
  };

  /** Only the result chosen last takes the focus. */
  let latestResult = 0;

  /** Opens a search result at the setting that matched, once its page has drawn it (FL-2110). */
  const openResult = async (result: SearchResult, params: Record<string, string> = {}) => {
    const chosen = ++latestResult;
    await navigate(result.area, result.section, params);
    const address = page.url.href;
    const focused = document.activeElement;
    // Someone who has gone on to another field by now keeps it. A page's own heading takes the focus when it arrives.
    const undisturbed = () => document.activeElement === focused || !!document.activeElement?.matches('h1, body');
    let tries = 0;
    while (result.setting && tries < 30 && chosen === latestResult && page.url.href === address && undisturbed()) {
      const found = settingLabelled(result.setting);
      // A control that is turned off cannot take focus, so its row does.
      const label = found?.matches(':disabled') ? found.parentElement : found;
      if (label) {
        // Expert settings are behind a closed "Advanced".
        for (
          let details = label.closest('details');
          details;
          details = details.parentElement?.closest('details') ?? null
        ) {
          details.open = true;
        }
        label.focus({ preventScroll: true });
        // Plain text takes focus only with a tabindex; a control or a summary keeps its place in the Tab order.
        if (document.activeElement !== label) {
          label.tabIndex = -1;
          label.focus({ preventScroll: true });
        }
        label.scrollIntoView?.({ behavior: motionScrollBehavior(), block: 'center' });
        return;
      }
      await new Promise((done) => setTimeout(done, 100));
      // A page still fetching its code or data has not had its chance to draw the setting.
      if (!main?.querySelector(':scope .cc-page [role="status"][aria-busy="true"]')) {
        tries++;
      }
      // Background Work and Computers keep some settings for Advanced, which Everyday opens for this one page.
      if (tries === 5 && two && !isAdvanced && result.area === 'processing' && !params.view) {
        if (chosen === latestResult && page.url.href === address && undisturbed()) {
          await openResult(result, { view: 'advanced' });
        }
        return;
      }
    }
  };

  // Search keyboard path: Down from the field moves into the results, Enter opens the first one, and
  // the arrow keys walk the list.
  let resultList = $state<HTMLElement>();
  const resultButtons = () => [...(resultList?.querySelectorAll<HTMLElement>('button') ?? [])];
  const onSearchKeydown = (event: KeyboardEvent) => {
    if (!searching || foundCount === 0) {
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      resultButtons()[0]?.focus();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (results.length > 0) {
        void openResult(results[0]);
      } else {
        shortcutsOpen = true;
      }
    }
  };
  const onResultsKeydown = (event: KeyboardEvent) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {
      return;
    }
    const buttons = resultButtons();
    const index = buttons.indexOf(document.activeElement as HTMLElement);
    event.preventDefault();
    if (event.key === 'ArrowUp' && index <= 0) {
      document.querySelector<HTMLElement>('#settings-search')?.focus();
      return;
    }
    buttons[Math.min(buttons.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1))]?.focus();
  };

  const changeScope = async (value: string) => {
    const url = new URL(page.url.href);
    if (value === 'all') {
      url.searchParams.delete('scope');
    } else {
      url.searchParams.set('scope', value);
    }
    await goto(`${url.pathname}${url.search}`, { replace: true, reset: false });
  };
</script>

{#snippet everydayPages(status: Record<string, { tone: KitTone; words: string }>)}
  {#if two}
    <two.SettingsPages
      areas={openAreas}
      {isAdmin}
      {status}
      onOpen={(target) => void openPage(target)}
      onSeeAll={() => void seeAll()}
    />
  {/if}
{/snippet}

{#snippet viewing()}
  <div class="fl2-set-scope">
    {@render scopeChoice()}
    <small>{serverName}</small>
  </div>
{/snippet}

{#snippet scopeChoice()}
  {#if scoped}
    <label class="cc-account-scope">
      <span>{$t('frameleaf_cc_viewing')}</span>
      <select
        aria-label={$t('frameleaf_cc_scope')}
        value={scope}
        onchange={(event) => changeScope(event.currentTarget.value)}
      >
        {#each scopeGroups as group (group.kind)}
          <optgroup label={$t(`frameleaf_cc_scope_group_${group.kind}` as Translations)}>
            {#each group.options as option (option.value)}
              <option value={option.value}
                >{option.kind === AnalyticsScopeKind.Host ? $t('frameleaf_cc_server') : option.label}</option
              >
            {/each}
          </optgroup>
        {/each}
      </select>
    </label>
  {:else if !isAdmin}
    <div class="cc-account-scope">
      <span>{$t('frameleaf_cc_viewing')}</span>
      <span>{$t('frameleaf_cc_own_library', { values: { name: authManager.user.name } })}</span>
    </div>
  {:else}
    <!-- An administrator outside the scoped pages: say who the page applies to instead of offering a picker it ignores. -->
    <p class="cc-account-scope cc-scope-fixed">
      <!-- Change history lists the whole server's saves, so it says so in the words every other page uses. -->
      {addressArea === 'history'
        ? $t('frameleaf_cc_scope_applies_server')
        : appliesToAccount
          ? $t('frameleaf_cc_scope_applies_account')
          : $t('frameleaf_cc_scope_applies_server')}
    </p>
  {/if}
{/snippet}

<svelte:window
  onkeydown={(event) => {
    if (
      event.key === 'Escape' &&
      !event.defaultPrevented &&
      !place &&
      !mediaQueryManager.isFullSidebar &&
      sidebarStore.isOpen
    ) {
      event.preventDefault();
      const focusInsideDrawer =
        document.activeElement instanceof Element && document.activeElement.closest('.cc-nav') !== null;
      sidebarStore.isOpen = false;
      if (focusInsideDrawer) {
        const trigger = document.querySelector('#top-menu-button');
        if (trigger instanceof HTMLElement) {
          trigger.focus();
        }
      }
    }
  }}
/>

<div
  class="command-center"
  class:cc-collapsed={narrow}
  class:cc-nav-open={sidebarStore.isOpen}
  class:fl2-settings={!!loaded}
>
  {#if !place}
    <aside class="cc-nav">
      {#if two}
        <two.SettingsNav
          {here}
          areas={openAreas}
          {isAdmin}
          pending={pendingPages}
          small={narrow}
          {canNarrow}
          onOpen={(target) => void openPage(target)}
          {currentInView}
        >
          {#if !narrow}{@render viewing()}{/if}
        </two.SettingsNav>
      {:else}
        <div class="cc-nav-title">
          <span>{$t('settings')}</span>
          <button
            type="button"
            aria-label={$sidebarCollapsed ? $t('frameleaf_cc_expand') : $t('frameleaf_cc_collapse')}
            title={$sidebarCollapsed ? $t('frameleaf_cc_expand') : $t('frameleaf_cc_collapse')}
            onclick={() => ($sidebarCollapsed = !$sidebarCollapsed)}
          >
            <Icon icon={$sidebarCollapsed ? mdiChevronDoubleRight : mdiChevronDoubleLeft} size="1.125rem" aria-hidden />
          </button>
        </div>
        <a class="cc-back" href={Route.photos()} title={$t('frameleaf_cc_back')}>
          <Icon icon={mdiArrowLeft} size="1.125rem" aria-hidden />
          <span>{$t('frameleaf_cc_back')}</span>
        </a>
        <nav id="settings-navigation" aria-label={$t('frameleaf_settings_nav_label')} {@attach currentInView}>
          {#each SETTINGS_GROUP_ORDER.filter((group) => navAreas.some((item) => item.group === group)) as group (group)}
            <div class="cc-nav-group">
              <p>{groupCopy[group]}</p>
              {#each navAreas.filter((item) => item.group === group) as item (item.id)}
                <button
                  type="button"
                  class="area"
                  class:selected={item.id === navArea}
                  aria-label={areaCopy[item.id].title}
                  title={areaCopy[item.id].title}
                  aria-current={item.id === navArea ? 'page' : undefined}
                  onclick={() => navigate(item.id)}
                >
                  <!-- UI review 2026-10-30 P3: a plain icon, as in the main rail (green when selected or hovered). -->
                  <span class="tile">
                    <Icon icon={areaCopy[item.id].icon} size="16" aria-hidden />
                  </span>
                  <span>{areaCopy[item.id].title}</span>
                  {#if pendingAreas.has(item.id)}
                    <span class="pending" title={$t('unsaved_change')}></span>
                  {/if}
                </button>
                <!-- FL-1870: a sub-menu with a single entry only repeats the area above it, so it is not drawn. -->
                {#if item.id === area && !$sidebarCollapsed && children.length > 1}
                  <div
                    class="cc-nav-children"
                    role="group"
                    aria-label={$t('frameleaf_settings_nav_pages', { values: { area: areaCopy[item.id].title } })}
                    transition:motionSlide={{ duration: DURATION.base }}
                    onintroend={(event) => revealCurrent(event.currentTarget.closest('nav')!)}
                  >
                    {#each children as child (child.key)}
                      <button
                        type="button"
                        aria-current={activeChild === child.key ? 'page' : undefined}
                        class:has-pending={isChildPending(child)}
                        onclick={() => navigate(child.area, child.section)}>{child.title}</button
                      >
                    {/each}
                  </div>
                {/if}
                <!-- FL-2069: Automations is a page of its own, listed under Library care. -->
                {#if item.id === 'care'}
                  <a class="area" href={Route.automations()} title={$t('automation_title')}>
                    <span class="tile"><Icon icon={mdiRobotOutline} size="16" aria-hidden /></span>
                    <span>{$t('automation_title')}</span>
                  </a>
                {/if}
              {/each}
            </div>
          {/each}
        </nav>
        <div class="cc-nav-foot">
          <Icon icon={isAdmin ? mdiShieldCheckOutline : mdiAccountOutline} size="1.125rem" aria-hidden />
          <span>
            {isAdmin ? $t('frameleaf_cc_administrator') : authManager.user.name}
            <small>{isAdmin ? serverName : $t('frameleaf_cc_own')}</small>
          </span>
        </div>
      {/if}
    </aside>
  {/if}
  {#if sidebarStore.isOpen && !place}
    <button
      type="button"
      class="cc-nav-scrim"
      aria-label={$t('frameleaf_cc_close')}
      transition:motionFade={{ duration: DURATION.fade }}
      onclick={() => (sidebarStore.isOpen = false)}
    ></button>
  {/if}

  <div class="cc-body">
    {#if !(place && loaded)}
      <div class="cc-context-bar">
        {#if !two}
          <span class="cc-context">
            <Icon icon={mdiServerOutline} size="1rem" aria-hidden />
            {serverName}
            <span class="cc-context-divider">/</span>
            {place ? areaCopy[area].title : $t('settings')}
          </span>
          {@render scopeChoice()}
        {/if}
        <label class="cc-search" {@attach two?.inTopBar}>
          <Icon icon={mdiMagnify} size="1rem" aria-hidden />
          <input
            id="settings-search"
            type="search"
            aria-label={$t('frameleaf_settings_search_label')}
            placeholder={$t('frameleaf_cc_search')}
            aria-controls={searching && foundCount > 0 ? 'settings-search-results' : undefined}
            bind:value={query}
            onkeydown={onSearchKeydown}
          />
          <kbd>{$t(searchShortcutHintKey())}</kbd>
        </label>
      </div>
    {/if}

    {#if two && narrow}{@render viewing()}{/if}
    <svelte:element this={mainTag} class="cc-main" bind:this={main}>
      {#if searching}
        <header class="cc-page-heading" class:fl2-head={place}>
          {#if !two}<SettingsOverline>{$t('frameleaf_cc_search_overline')}</SettingsOverline>{/if}
          <h1>{$t('frameleaf_cc_search_title')}</h1>
          <p>{$t('frameleaf_settings_search_results', { values: { count: foundCount } })}</p>
        </header>
        {#if foundCount > 0}
          <!-- svelte-ignore a11y_no_static_element_interactions (arrow keys walk the result buttons inside) -->
          <div
            class="cc-search-results"
            id="settings-search-results"
            bind:this={resultList}
            onkeydown={onResultsKeydown}
          >
            {#each results as result (result.id)}
              <button type="button" onclick={() => openResult(result)}>
                <Icon icon={areaCopy[result.area].icon} size="1.25rem" aria-hidden />
                <span>
                  <small>{result.overline}</small>
                  <strong>{result.title}</strong>
                  <span>{result.setting && result.setting !== result.title ? result.setting : result.subtitle}</span>
                </span>
                <Icon icon={mdiChevronRight} size="1.125rem" aria-hidden />
              </button>
            {/each}
            {#if foundShortcuts}
              <button type="button" aria-haspopup="dialog" onclick={() => (shortcutsOpen = true)}>
                <Icon icon={mdiKeyboardOutline} size="1.25em" aria-hidden />
                <span>
                  <small>{$t('frameleaf_help_panel_open')}</small>
                  <strong>{$headingName($t('keyboard_shortcuts'))}</strong>
                </span>
                <Icon icon={mdiChevronRight} size="1.125rem" aria-hidden />
              </button>
            {/if}
          </div>
        {:else}
          <EmptyState
            icon={mdiMagnify}
            title={$t('frameleaf_cc_no_results')}
            message={searchHint}
            action={{ label: $t('frameleaf_cc_clear'), onClick: () => (query = '') }}
          />
        {/if}
      {:else}
        {#if settingsDraft && disabled}
          <p class="cc-notice" role="alert">{$t('admin.config_set_by_file')}</p>
        {/if}
        {#if settingsDraft}
          <SettingsDraftNotices store={settingsDraft} />
        {/if}
        {#if libraryScopeOwner && addressArea === 'processing' && selected?.key === 'queues'}
          <p class="cc-subtle">{$t('frameleaf_cc_library_scope_note', { values: { name: libraryScopeOwner } })}</p>
        {/if}
      {/if}
      <!-- A page somebody has changed something on stays while searching, out of sight and reach, so nothing is lost.
        Other pages go, and so does every tool. -->
      {#if !searching || keepsPage}
        {#key pageKey}
          <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
          <div
            class="cc-page"
            hidden={searching}
            inert={searching}
            oninput={touch}
            onchange={touch}
            onclick={touch}
            in:reveal
          >
            {#if area === 'analytics'}
              <!-- As in the template, Library analytics carries its own heading instead of the area's. -->
              <Lazy load={loadAnalytics} props={{ initialScopes: scopes.length > 0 ? scopes : undefined }} />
            {:else if addressArea === 'utilities'}
              <Lazy load={loadUtilities} />
            {:else if area === 'libraries' && !selected}
              <!-- The Libraries manager carries its own heading; Folder checks is a page of its own
                   (`section=checking`), opened from "Keeping folders up to date" (prototype folders.jsx). -->
              {@render areaPanel?.(area)}
            {:else}
              {#if two && !isHome && !ownHeading && (householdsPage || framesPage)}
                <div class="cc-back-to-area">
                  <BackLink href={commandCenterUrl('sharing')} label={areaCopy.sharing.title} />
                </div>
              {:else if two && !isHome && !ownHeading && goesBack && (selected || pagePlace?.area !== area)}
                <div class="cc-back-to-area">
                  <BackLink href={backTarget.href} label={backTarget.label} />
                </div>
              {/if}
              {#if !ownHeading}
                <header class="cc-page-heading" class:fl2-head={place}>
                  {#if !loaded}
                    <SettingsOverline>
                      {#if framesPage || (titled && breadcrumb && areaOverline)}
                        {areaCopy[area].title}
                      {:else if titled && breadcrumb && backToArea}
                        <!-- The way back is the link under the heading, as in the prototype. -->
                        {backTarget.overline}
                      {:else if titled && breadcrumb}
                        <button type="button" onclick={() => navigate(area)}>{areaCopy[area].title}</button>
                        <Icon icon={mdiChevronRight} size="0.875rem" aria-hidden />
                        {titled.title}
                      {:else}
                        {groupCopy[areaDefinition?.group ?? 'library']}
                      {/if}
                    </SettingsOverline>
                  {/if}
                  <h1>
                    {isHome
                      ? isAdmin && isAdvanced
                        ? areaCopy.overview.title
                        : $t('settings')
                      : householdsPage
                        ? $headingName($t('frameleaf_households_title'))
                        : framesPage
                          ? $t('frameleaf_frames_title')
                          : (reportName ?? titled?.title ?? areaCopy[area].title)}
                  </h1>
                  <p>
                    {#if isHome && !isAdmin}
                      {$t('frameleaf_settings2_home_description')}
                    {:else if householdsPage}
                      {$t('frameleaf_households_description')}
                    {:else if framesPage}
                      {$t('frameleaf_frames_lead')}
                    {:else}
                      {titled ? (pageDescription ? $t(pageDescription) : titled.subtitle) : areaCopy[area].description}
                    {/if}
                  </p>
                  {#if place && loaded}{@render scopeChoice()}{/if}
                </header>
              {/if}
              {#if tourNotice}
                <div class="cc-tour-notice" role="status">
                  <p>{tourNotice}</p>
                  <button
                    type="button"
                    aria-label={$t('frameleaf_cloud_tour_dismiss')}
                    onclick={() => (tourNotice = '')}
                  >
                    <Icon icon={mdiClose} size="1rem" aria-hidden />
                  </button>
                </div>
              {/if}
              {#if two && isHome && !isAdmin}
                {@render everydayPages({})}
              {:else if householdsPage}
                {#if !two}
                  <div class="cc-back-to-area">
                    <BackLink href={commandCenterUrl('sharing')} label={areaCopy.sharing.title} />
                  </div>
                {/if}
                <Lazy load={loadHouseholds} />
              {:else if framesPage}
                {#if !two}
                  <div class="cc-back-to-area">
                    <BackLink href={commandCenterUrl('sharing')} label={areaCopy.sharing.title} />
                  </div>
                {/if}
                <Lazy load={loadFrames} />
              {:else if area === 'overview'}
                <Lazy load={loadOverview} props={{ pages: two && !isAdvanced ? everydayPages : undefined }} />
              {:else if area === 'backups' && backupPage}
                <Lazy load={loadBackupArea} props={{ page: backupPage }} />
              {:else if area === 'history'}
                <SettingsChangeHistory
                  entries={settingsDraft ? history : undefined}
                  preferences={preferenceHistory}
                  ownName={authManager.user.name}
                  pageTitle={pageTitleOf}
                  error={historyError || preferenceHistoryError}
                  onRetry={() => {
                    if (settingsDraft) {
                      void loadHistory();
                    }
                    void loadPreferenceHistory();
                  }}
                />
              {:else if selected}
                <div class="cc-settings-content">
                  {#if backToArea && !ownHeading && !two}
                    <div class="cc-back-to-area">
                      <BackLink href={backTarget.href} label={backTarget.label} />
                    </div>
                  {/if}
                  <section
                    class="cc-section fl-continuous-corners"
                    class:cc-manager={MANAGER_SECTIONS.includes(selected.key) || isPlainArea(area)}
                    id="setting-{selected.key}"
                  >
                    {#if selected.load}
                      <Lazy load={selected.load} />
                    {:else if selected.component}
                      <selected.component />
                    {:else}
                      {@render sectionBody?.(selected)}
                    {/if}
                  </section>
                </div>
              {:else if sectionLanding}
                <Lazy load={sectionLanding} props={{ sections: areaSections }} />
              {:else if plainLanding}
                <Lazy load={plainLanding} />
              {:else}
                <div class="cc-settings-content">
                  <SettingsDirectory rows={directoryRows} areaTitle={areaCopy[area].title} />
                </div>
              {/if}
              {#if two && alsoHere.length > 0}<two.SettingsAlso sections={alsoHere} />{/if}
            {/if}
          </div>
        {/key}
      {/if}

      {#if settingsDraft}
        <SettingsSaveBar store={settingsDraft} sections={savedSections} {areaTitles} {disabled} />
      {/if}
    </svelte:element>
  </div>
</div>

{#if isAdmin}
  <!-- No placeholder: the tour draws nothing until it has something to show. -->
  {#await loadCloudTour() then { default: CloudTourHost }}
    <CloudTourHost {navigate} onNotice={(text: string) => (tourNotice = text)} />
  {/await}
{/if}

{#if shortcutsOpen}
  {#await import('$lib/components/frameleaf/ShortcutsHelp.svelte') then { default: ShortcutsHelp }}
    <ShortcutsHelp onClose={() => (shortcutsOpen = false)} />
  {/await}
{/if}

<style>
  /* The template's `command-center.css` shell. */
  .command-center {
    display: flex;
    width: 100%;
    height: 100%;
    min-width: 0;
    min-height: 0;
    color: var(--fl-text);
    background: var(--fl-canvas);
  }
  button,
  a,
  input,
  select {
    font: inherit;
  }
  button {
    cursor: pointer;
    color: inherit;
  }
  button:focus-visible,
  a:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  /*
   * One settings search (design review, section 1 item 4): the field in the context bar below is
   * the search, and Ctrl/Cmd+K focuses it. The top bar's "Search settings" entry only focused this
   * same field, so it is not shown beside it. It keeps its place so the top bar does not shift.
   */
  :global(body:has(.command-center) .search-entry) {
    visibility: hidden;
  }
  .cc-nav {
    display: flex;
    flex-direction: column;
    flex-shrink: 0;
    /* P3: wide enough that "Computers & background work" stays on one line at the rail's 14px. */
    width: 280px;
    padding: var(--fl-space-4) 0 0;
    overflow: hidden;
    white-space: nowrap;
    background: var(--fl-panel);
    border-inline-end: 1px solid var(--fl-border);
    transition: width var(--fl-duration) var(--fl-snappy);
  }
  /* Labels fade while the rail changes width; the icon tiles do not move. */
  .cc-nav-title > span,
  .cc-back > span,
  .cc-nav-group > p,
  .area > span:not(.tile, .pending),
  .cc-nav-foot > span {
    transition: opacity var(--fl-motion-fast) var(--fl-ease);
  }
  .cc-nav-title {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 var(--fl-space-4) var(--fl-space-1) var(--fl-space-6);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .cc-nav-title button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: var(--fl-space-2);
    background: none;
    border: 0;
    border-radius: var(--fl-radius-control);
  }
  .cc-nav-title button:hover {
    background: var(--fl-raised);
    color: var(--fl-text);
  }
  .cc-back {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    margin: 0 var(--fl-space-3) var(--fl-space-2);
    padding: var(--fl-space-2) var(--fl-space-3);
    color: var(--fl-muted);
    text-decoration: none;
    border-radius: var(--fl-radius-control);
  }
  .cc-back:hover {
    background: var(--fl-raised);
    color: var(--fl-text);
  }
  /* The list scrolls under the footer; the footer never shrinks into it (design review). */
  .cc-nav nav {
    flex: 1;
    min-height: 0;
    padding-bottom: var(--fl-space-2);
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-width: thin;
  }
  .cc-nav-group {
    margin-top: var(--fl-space-2);
    padding-bottom: var(--fl-space-2);
    border-top: 1px solid var(--fl-border);
  }
  /*
   * The rendered template keeps the uppercase group labels: command-center.css:62-69 loads after
   * apple-style.css:641-648 and wins the cascade, so the running prototype shows them this way.
   */
  .cc-nav-group > p {
    margin: var(--fl-space-3) var(--fl-space-6) var(--fl-space-2);
    color: var(--fl-muted);
    /* P5: explanatory text is at least 12px. */
    font-size: 12px;
    font-weight: 500;
    letter-spacing: 1.1px;
    text-transform: uppercase;
  }
  .area {
    position: relative;
    display: flex;
    text-decoration: none;
    align-items: center;
    gap: var(--fl-space-2);
    /* command-center.css: an inset rounded row, 10px in from each side of the rail. */
    width: calc(100% - 2 * var(--fl-space-2) - 2px);
    min-height: 34px;
    margin: 1px calc(var(--fl-space-2) + var(--fl-space-half)); /* fl-tokens-allow: hairline under the 2px step */
    /* FL-1870: a tighter end and gap, so the longest area name ("Computers & background work", a few
       pixels too wide, more when it is the current page and bold) fits the rail on one line instead
       of clipping to "background w…". */
    padding: var(--fl-space-2) var(--fl-space-1) var(--fl-space-2) var(--fl-space-3);
    line-height: 1.3;
    text-align: start;
    color: var(--fl-muted);
    background: none;
    border: 0;
    border-radius: var(--fl-radius-control);
  }
  /*
   * FL-1390: with a mouse a row is the prototype's 31px (command-center.css `.cc-nav-group > button`
   * at this window height): the 24px icon and what is left shared above and below it.
   */
  @media (pointer: fine) {
    .area {
      min-height: var(--fl-nav-row-height);
      padding-block: calc((var(--fl-nav-row-height) - var(--fl-space-6)) / 2);
    }
  }
  .area:hover {
    background: var(--fl-raised);
    color: var(--fl-text);
  }
  .area.selected {
    background: color-mix(in srgb, var(--fl-accent) 14%, var(--fl-panel));
    color: var(--fl-text);
    font-weight: 500;
  }
  /* P3 (review-1030-shell.css): plain icons like the main rail, green when selected or hovered. */
  .tile {
    display: grid;
    flex: none;
    place-items: center;
    width: 24px;
    height: 24px;
    color: var(--fl-muted);
  }
  .area:hover .tile,
  .area.selected .tile {
    color: var(--fl-accent);
  }
  .pending {
    flex-shrink: 0;
    width: 6px;
    height: 6px;
    margin-inline-start: auto;
    background: var(--fl-warning);
    border-radius: 50%;
  }
  .cc-nav-children {
    display: flex;
    flex-direction: column;
    padding: var(--fl-space-half) var(--fl-space-3) var(--fl-space-2) var(--fl-space-12);
  }
  /* A page with unsaved changes carries the area's pending dot at its end (finding 70). */
  .cc-nav-children button.has-pending {
    position: relative;
    padding-inline-end: var(--fl-space-6);
  }
  .cc-nav-children button.has-pending::after {
    content: '';
    position: absolute;
    inset-block-start: calc(50% - 3px);
    inset-inline-end: 8px;
    width: 6px;
    height: 6px;
    background: var(--fl-warning);
    border-radius: 50%;
  }
  .cc-nav-children button {
    min-height: 32px;
    padding: var(--fl-space-1) var(--fl-space-2);
    text-align: start;
    color: var(--fl-muted);
    background: none;
    border: 0;
    border-radius: var(--fl-radius-control);
    font-size: var(--fl-font-micro);
  }
  /* The rail keeps labels on one line so they clip cleanly while it changes width. */
  .area > span:not(.tile, .pending),
  .cc-nav-children button,
  .cc-nav-foot > span {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .cc-nav-children button:hover,
  .cc-nav-children button[aria-current='page'] {
    color: var(--fl-text);
    background: var(--fl-raised);
  }
  .cc-nav-foot {
    display: flex;
    flex-shrink: 0;
    gap: var(--fl-space-3);
    padding: var(--fl-space-4) var(--fl-space-6);
    color: var(--fl-muted);
    background: var(--fl-panel);
    border-top: 1px solid var(--fl-border);
    font-size: 12px;
  }
  .cc-nav-foot small {
    display: block;
    margin-top: var(--fl-space-1);
    font-size: 12px;
  }
  .cc-nav-scrim {
    display: none;
  }
  .cc-body {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }
  .cc-context-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    /* command-center.css:1609: 18px between the breadcrumb, the scope and the search. */
    gap: var(--fl-space-5);
    min-height: 53px;
    /* The search is a 44px control, so the bar keeps the prototype's 56px with 6px above and below it. */
    padding: var(--fl-space-2) var(--fl-space-8);
    background: var(--fl-panel);
    border-bottom: 1px solid var(--fl-border);
    font-size: 12px;
  }
  .cc-context {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    color: var(--fl-muted);
    white-space: nowrap;
  }
  .cc-context-divider {
    padding: 0 var(--fl-space-2);
  }
  .cc-account-scope {
    display: flex;
    /* Its caption sits beside the select, not over it as the base.css field labels do. */
    flex-direction: row;
    align-items: center;
    gap: var(--fl-space-2);
    /* Beside the search at the end of the bar, not adrift in the middle (command-center.css:1589). */
    margin-inline-start: auto;
    color: var(--fl-muted);
    white-space: nowrap;
  }
  .cc-account-scope select {
    min-width: 120px;
    max-width: 210px;
    padding: 0 var(--fl-space-2);
    color: var(--fl-text);
    background: var(--fl-canvas);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .cc-account-scope > span:last-child {
    color: var(--fl-text);
  }
  .cc-scope-fixed {
    margin-block: 0;
  }
  /* The heading takes focus when the page changes so it is announced; it is not a control. */
  .cc-main :global(h1[tabindex='-1']:focus) {
    outline: none;
  }
  /* One control, as tall as the scope select beside it: the field is the label, not the input in it. */
  .cc-search {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    gap: var(--fl-space-3);
    width: min(340px, 35%);
    min-height: var(--fl-control-height);
    padding: 0 var(--fl-space-3);
    color: var(--fl-muted);
    background: var(--fl-canvas);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .cc-search:focus-within {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .cc-search input {
    width: 100%;
    min-width: 0;
    min-height: 0;
    margin: 0;
    padding: 0;
    color: var(--fl-text);
    background: none;
    border: 0;
    outline: 0;
    font-size: var(--fl-font-small);
  }
  @media (pointer: coarse) {
    .cc-search {
      min-height: 48px;
    }
    .cc-search input {
      min-height: 0;
      min-width: 0;
    }
  }
  .cc-search kbd {
    font-size: 10px;
    white-space: nowrap;
  }
  .cc-main {
    /* The containing block of the hidden screen-reader labels inside: without it they are placed on
       the body, grow the document past the window and Manage or a long scroll moves the whole shell. */
    position: relative;
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding: var(--fl-space-8) var(--fl-space-8) var(--fl-space-3);
    scrollbar-width: thin;
    /* Counts, sizes, times and table columns line up everywhere in settings (apple-style.css:59-69). */
    font-variant-numeric: var(--fl-numeric);
  }
  /* Not a dialog: the review and confirmation sheets mount here and keep their own width. */
  .cc-main > :global(*:not(dialog)) {
    max-width: 1480px;
    margin-inline: auto;
  }
  .cc-page-heading {
    margin-bottom: var(--fl-space-6);
  }
  /*
   * command-center.css:202-213. The same rules are in kit/PageHeading.svelte, LibraryAnalytics.svelte
   * and UtilitiesArea.svelte, which draw their own heading: change them together.
   */
  .cc-page-heading h1 {
    margin: 0;
    font-size: var(--fl-font-display);
    font-weight: 600;
    letter-spacing: -0.9px;
    line-height: 1.3;
  }
  .cc-page-heading > p:last-child {
    max-width: 72ch;
    margin: var(--fl-space-2) 0 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  /* "‹ Area" sits 24px above the page's first card, the gap of the prototype's `.backup-v2` grid. */
  .cc-back-to-area {
    margin-bottom: var(--fl-space-6);
  }
  /*
   * apple-style.css:1014-1045: a settings page is one calm grouped list in a single column. The
   * shared Setting* fields lay themselves out as compact rows with right-aligned controls inside
   * this `settings` container, and stack on a narrow one.
   */
  .cc-section {
    container: settings / inline-size;
    min-width: 0;
    max-width: 820px;
    padding: var(--fl-space-1) var(--fl-space-5);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  @supports (corner-shape: squircle) {
    .cc-section {
      border-radius: calc(var(--fl-radius-card) * 1.8);
    }
  }
  /* Managers and administration tools carry their own grouped containers (command-center.css:1710-1717). */
  .cc-section.cc-manager {
    max-width: none;
    padding: 0;
    background: none;
    border: 0;
  }
  /* The ported forms still carry the legacy inset; keep them flush inside the card. */
  .cc-section :global(.ms-4) {
    margin-inline-start: 0;
  }
  /*
   * They also space their rows with a 16px column gap and draw their own rules between them, from
   * when a row had neither padding nor a divider. Each Setting row now carries both, so the gap
   * doubled the space above every divider and the rules doubled the dividers. Rows sit flush
   * against rows, as on the pages written for this layout; anything else keeps its gap.
   */
  .cc-section :global(.flex.flex-col.gap-4 > :is(.field, .group) + :is(.field, .group, .page-tools)),
  .cc-section :global(.flex.flex-col.gap-4 > :is(.field, .group) + hr + :is(.field, .group, .page-tools)) {
    margin-top: calc(-1 * var(--fl-space-4));
  }
  .cc-section :global(hr:has(+ :is(.field, .group, .page-tools))) {
    display: none;
  }
  /* command-center.css `.cc-subtle`. */
  .cc-subtle {
    color: var(--fl-muted);
    font-size: 12px;
    line-height: 1.65;
    margin: var(--fl-space-3) 0 0;
  }
  /* FL-196: the prototype's notice after skipping the tour (SettingsDraftNotices' look). */
  .cc-tour-notice {
    display: flex;
    align-items: flex-start;
    gap: 0.625rem;
    margin: 0 0 var(--fl-space-4);
    padding: 0.75rem 0.875rem;
    background: var(--fl-raised);
    border-inline-start: 2px solid var(--fl-accent);
    font-size: var(--fl-font-small);
    line-height: 1.6;
  }
  .cc-tour-notice p {
    margin: 0;
  }
  .cc-tour-notice button {
    margin-inline-start: auto;
    display: inline-flex;
    padding: 0.25rem;
    color: var(--fl-muted);
    background: transparent;
    border: 0;
    border-radius: var(--fl-radius);
  }
  .cc-tour-notice button:hover {
    color: var(--fl-text);
    background: var(--fl-panel);
  }
  .cc-notice {
    margin: 0 0 var(--fl-space-4);
    padding: var(--fl-space-3) var(--fl-space-4);
    color: var(--fl-text);
    background: color-mix(in srgb, var(--fl-warning) 12%, var(--fl-panel));
    border: 1px solid color-mix(in srgb, var(--fl-warning) 40%, var(--fl-border));
    border-radius: var(--fl-radius-card);
    font-size: var(--fl-font-small);
  }
  .cc-search-results {
    display: grid;
    overflow: hidden;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .cc-search-results button {
    display: flex;
    align-items: center;
    gap: var(--fl-space-4);
    padding: var(--fl-space-5);
    text-align: start;
    color: var(--fl-text);
    background: var(--fl-panel);
    border: 0;
    border-bottom: 1px solid var(--fl-border);
  }
  .cc-search-results button:last-child {
    border-bottom: 0;
  }
  .cc-search-results button:hover {
    background: var(--fl-raised);
  }
  .cc-search-results button > span {
    display: grid;
    flex: 1;
    gap: var(--fl-space-1);
  }
  .cc-search-results small,
  .cc-search-results button > span > span {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .cc-search-results button:focus-visible {
    outline-offset: var(--fl-focus-inset);
  }
  @media (min-width: 701px) {
    /*
     * Collapsing keeps every icon where it is and fades the labels out, so the rail narrows as one
     * move instead of snapping (design review finding 72). The 24px tiles sit centred in 64px.
     */
    .cc-collapsed .cc-nav {
      width: 64px;
    }
    .cc-collapsed .cc-nav-title {
      padding-inline: var(--fl-space-5);
    }
    .cc-collapsed .cc-nav-title > span {
      display: none;
    }
    .cc-collapsed .cc-back > span,
    .cc-collapsed .cc-nav-group > p,
    .cc-collapsed .area > span:not(.tile, .pending),
    .cc-collapsed .cc-nav-foot > span {
      opacity: 0;
    }
    .cc-collapsed .cc-back {
      margin-inline: 0;
      padding-inline: var(--fl-space-6);
    }
    .cc-collapsed .area {
      padding-inline: var(--fl-space-3);
    }
    .cc-collapsed .cc-nav-foot {
      padding-inline: var(--fl-space-6);
    }
    /* The unsaved-changes dot rides the tile's corner when there is no label to follow. */
    .cc-collapsed .pending {
      position: absolute;
      top: 6px;
      inset-inline-start: 40px;
      margin: 0;
    }
  }
  /* command-center.css:1754-1764: a narrower bar drops the breadcrumb and keeps the scope and the search. */
  @media (max-width: 1200px) {
    .cc-context {
      display: none;
    }
    .cc-account-scope {
      margin-inline-start: 0;
    }
    .cc-search {
      width: min(410px, 50%);
      margin-inline-start: auto;
    }
  }
  @media (max-width: 1000px) {
    .cc-main {
      padding: var(--fl-space-6);
    }
    /* command-center.css:1229: a page title one step smaller beside the open rail and on a phone. */
    .cc-page-heading h1 {
      font-size: 24px;
    }
  }
  @media (max-width: 700px) {
    /*
     * The phone drawer stays mounted and slides in on the spring; closed, it is hidden from the
     * keyboard and assistive technology once it has left (design review finding 72). Under Reduce
     * Motion the shared clamp makes the move instant.
     */
    .cc-nav {
      position: fixed;
      top: var(--fl-topbar-height-phone);
      bottom: 0;
      inset-inline-start: 0;
      z-index: 60;
      width: min(280px, 85vw);
      padding-top: var(--fl-space-3);
      visibility: hidden;
      transform: translateX(-100%);
      box-shadow: var(--fl-shadow-4);
      transition:
        transform var(--fl-duration-dock-out) var(--fl-snappy),
        visibility 0s linear var(--fl-duration-dock-out);
    }
    :global([dir='rtl']) .cc-nav {
      transform: translateX(100%);
    }
    .cc-nav-open .cc-nav {
      visibility: visible;
      transform: none;
      transition:
        transform var(--fl-duration) var(--fl-spring),
        visibility 0s;
    }
    .cc-nav-open .cc-nav-scrim {
      display: block;
      position: fixed;
      inset: var(--fl-topbar-height-phone) 0 0;
      z-index: 59;
      background: var(--fl-scrim);
      border: 0;
    }
    .area {
      min-height: 44px;
    }
    /* command-center.css:1765-1781: the scope on its own line above a full-width search. */
    .cc-context-bar {
      flex-wrap: wrap;
      gap: var(--fl-space-3);
      padding: var(--fl-space-3) var(--fl-space-4);
    }
    .cc-account-scope {
      justify-content: space-between;
      width: 100%;
    }
    .cc-account-scope select {
      width: 75%;
      max-width: 260px;
    }
    .cc-search {
      flex-basis: 100%;
      width: 100%;
      margin-inline-start: 0;
    }
    .cc-search kbd {
      display: none;
    }
    /* The phone gutter the Library and Albums use. */
    .cc-main {
      padding: var(--fl-space-5) var(--fl-space-4) var(--fl-space-3);
    }
  }
</style>
