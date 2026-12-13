import type { UtilitiesSummaryResponseDto } from '@frameleaf/sdk';
import {
  mdiCellphone,
  mdiCloudOutline,
  mdiCompare,
  mdiDeleteOutline,
  mdiDevices,
  mdiFolderSearchOutline,
  mdiHarddisk,
  mdiMapMarker,
  mdiMapMarkerPath,
  mdiMovieOpenOutline,
  mdiShieldCheckOutline,
  mdiTuneVariant,
} from '@mdi/js';
import type { Translations } from 'svelte-i18n';
import { withBase } from '$lib/utils/base-path';

export type UtilityGroup = 'organize' | 'repair' | 'import' | 'automate' | 'connect';
export const UTILITY_GROUPS: UtilityGroup[] = ['organize', 'repair', 'import', 'automate', 'connect'];
export type UtilityId =
  | 'duplicates'
  | 'large-files'
  | 'live-photos'
  | 'geolocation'
  | 'location-history'
  | 'icloud'
  | 'missing-media'
  | 'corrupt-media'
  | 'workflows'
  | 'downloads'
  | 'phones'
  | 'upload-skips';
export type UtilityTool = {
  id: UtilityId;
  group: UtilityGroup;
  icon: string;
  titleKey: Translations;
  descriptionKey: Translations;
  adminOnly?: boolean;
  /** Opened from another tool, not listed in the directory (Phones opens from Mobile apps). */
  unlisted?: boolean;
  /** The tool this page is opened from; its heading leads back there. */
  parent?: UtilityId;
};
export const UTILITY_TOOLS: UtilityTool[] = [
  {
    id: 'duplicates',
    group: 'organize',
    icon: mdiCompare,
    titleKey: 'library_care_tool_duplicates',
    descriptionKey: 'library_care_tool_duplicates_description',
  },
  {
    id: 'large-files',
    group: 'organize',
    icon: mdiHarddisk,
    titleKey: 'library_care_tool_large_files',
    descriptionKey: 'library_care_tool_large_files_description',
  },
  {
    id: 'geolocation',
    group: 'organize',
    icon: mdiMapMarker,
    titleKey: 'library_care_tool_geolocation',
    descriptionKey: 'library_care_tool_geolocation_description',
  },
  {
    // FL-999: opened from the "Use your location history" section of Fix locations.
    id: 'location-history',
    group: 'organize',
    icon: mdiMapMarkerPath,
    titleKey: 'frameleaf_location_history_title',
    descriptionKey: 'frameleaf_location_history_description',
    unlisted: true,
    parent: 'geolocation',
  },
  {
    id: 'live-photos',
    group: 'repair',
    icon: mdiMovieOpenOutline,
    titleKey: 'library_care_tool_live_photos',
    descriptionKey: 'library_care_tool_live_photos_description',
  },
  {
    id: 'missing-media',
    group: 'repair',
    icon: mdiFolderSearchOutline,
    titleKey: 'library_care_tool_missing',
    descriptionKey: 'library_care_tool_missing_description',
    adminOnly: true,
  },
  {
    id: 'corrupt-media',
    group: 'repair',
    icon: mdiShieldCheckOutline,
    titleKey: 'library_care_tool_damaged',
    descriptionKey: 'library_care_tool_damaged_description',
    adminOnly: true,
  },
  {
    id: 'icloud',
    group: 'import',
    icon: mdiCloudOutline,
    titleKey: 'library_care_tool_icloud',
    descriptionKey: 'library_care_tool_icloud_description',
  },

  {
    id: 'workflows',
    group: 'automate',
    icon: mdiTuneVariant,
    titleKey: 'library_care_tool_workflows',
    descriptionKey: 'library_care_tool_workflows_description',
  },
  {
    id: 'downloads',
    group: 'connect',
    icon: mdiDevices,
    titleKey: 'library_care_tool_downloads',
    descriptionKey: 'library_care_tool_downloads_description',
  },
  {
    // FL-792: each phone's backup receipt, opened from Mobile apps › Your phones.
    id: 'phones',
    group: 'connect',
    icon: mdiCellphone,
    titleKey: 'frameleaf_phones_label',
    descriptionKey: 'frameleaf_phones_page_description',
    unlisted: true,
  },
  {
    // FL-1625: what "Don't upload photos I deleted in Frameleaf again" keeps out, opened from Phones.
    id: 'upload-skips',
    group: 'connect',
    icon: mdiDeleteOutline,
    titleKey: 'frameleaf_upload_skips_title',
    descriptionKey: 'frameleaf_upload_skips_description',
    unlisted: true,
    parent: 'phones',
  },
];

/** What the Utilities summary says about one tool: how many are waiting, and whether that needs a look. */
export type UtilityState = { count: number; waiting: boolean };

/**
 * FL-519: each tool's state from `GET /utilities/summary`. Duplicates, missing and damaged files
 * wait for a decision; photos with no place are only described.
 */
export const utilityStates = (summary: UtilitiesSummaryResponseDto): Partial<Record<UtilityId, UtilityState>> => {
  const states: Partial<Record<UtilityId, UtilityState>> = {
    duplicates: { count: summary.duplicateGroups, waiting: summary.duplicateGroups > 0 },
    geolocation: { count: summary.withoutPlace, waiting: false },
  };
  if (summary.missingFiles !== null) {
    states['missing-media'] = { count: summary.missingFiles, waiting: summary.missingFiles > 0 };
  }
  if (summary.damagedFiles !== null) {
    states['corrupt-media'] = { count: summary.damagedFiles, waiting: summary.damagedFiles > 0 };
  }
  return states;
};

export const utilityToolsFor = (isAdmin: boolean) =>
  UTILITY_TOOLS.filter((tool) => !tool.unlisted && (isAdmin || !tool.adminOnly));
/**
 * The repair tools the Library care area lists beside health, repairs and duplicates
 * (`CARE_TOOLS` in CommandCenter.jsx): Library Care is the hub for fixing things. Listed in the
 * Utilities order, as the template filters its utilities list.
 */
export const LIBRARY_CARE_TOOLS: readonly UtilityId[] = Object.freeze([
  'duplicates',
  'missing-media',
  'corrupt-media',
  'live-photos',
]);
export const libraryCareToolsFor = (isAdmin: boolean) =>
  utilityToolsFor(isAdmin).filter((tool) => LIBRARY_CARE_TOOLS.includes(tool.id));
/** FL-1808: the tools that bring photos in. Their home is Import, not Library care. */
export const IMPORT_TOOLS: readonly UtilityId[] = Object.freeze(['icloud', 'downloads', 'phones', 'upload-skips']);
export const isImportTool = (id: string | null | undefined) => IMPORT_TOOLS.includes(id as UtilityId);
export const utilityTool = (id: string | null) => UTILITY_TOOLS.find((tool) => tool.id === id);
/** A Library care tool's address without the base path (FL-962); `Route` adds it. Use `utilitiesUrl` elsewhere. */
export const utilitiesPath = (section?: UtilityId, params: Record<string, string | number | undefined> = {}) => {
  const search = new URLSearchParams({ area: 'utilities' });
  if (section) {
    search.set('section', section);
  }
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      search.set(key, String(value));
    }
  }
  return `/user-settings?${search}`;
};

/** A Library care tool's address, as the browser opens it (under the base path, FL-962). */
export const utilitiesUrl = (...args: Parameters<typeof utilitiesPath>) => withBase(utilitiesPath(...args));
