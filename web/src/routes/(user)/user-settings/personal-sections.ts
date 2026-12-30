import {
  mdiArchiveLockOutline,
  mdiBroom,
  mdiClipboardCheckOutline,
  mdiCalendarClock,
  mdiCloudOutline,
  mdiCloudSyncOutline,
  mdiDeleteOutline,
  mdiFileAlertOutline,
  mdiFileClockOutline,
  mdiImageMultipleOutline,
  mdiImageSearchOutline,
  mdiImport,
  mdiMapMarkerOutline,
  mdiMessageImageOutline,
  mdiScreenRotation,
  mdiTools,
  mdiTwoFactorAuthentication,
} from '@mdi/js';
import type { MessageFormatter, Translations } from 'svelte-i18n';
import { offeredSettingsAreas } from '$lib/frameleaf/command-index';
import type { SettingsHostSection } from '$lib/frameleaf/settings-areas';

/**
 * The account's own Command Center sections (FL-71), drawn by `UserSettingsList.svelte`: the old
 * personal settings groups, the sign-in provider when the server offers one, and the per-account
 * imports and preservation (FL-65, FL-74) that sit in "Import & protection" for every account,
 * Library care's Things to fix, its damaged and missing files (every account) and
 * the account's Trash.
 */
export const personalSections = ($t: MessageFormatter, options: { oauth: boolean }): SettingsHostSection[] => [
  ...offeredSettingsAreas().map((area) =>
    // Partner sharing is the template's People & sharing → "Partners & recipient groups".
    area.key === 'sharing'
      ? {
          key: area.key,
          title: $t('frameleaf_cc_section_sharing'),
          subtitle: $t('frameleaf_cc_section_sharing_description'),
          icon: area.icon,
        }
      : {
          key: area.key,
          title: $t(area.titleKey as Translations),
          subtitle: $t(area.descriptionKey as Translations),
          icon: area.icon,
        },
  ),
  ...(options.oauth
    ? [
        {
          key: 'oauth',
          title: $t('frameleaf_access_provider_title'),
          subtitle: $t('frameleaf_access_provider_description'),
          icon: mdiTwoFactorAuthentication,
        },
      ]
    : []),
  {
    key: 'takeout',
    title: $t('frameleaf_takeout_settings_title'),
    subtitle: $t('frameleaf_takeout_settings_subtitle'),
    icon: mdiImport,
  },
  // FL-1016: a cloud drive's own page names the drive in its heading.
  {
    key: 'cloud-drive',
    title: $t('frameleaf_drive_page_title'),
    subtitle: $t('frameleaf_drive_page_description'),
    icon: mdiCloudSyncOutline,
  },
  // FL-1045, FL-1048: an uploaded export's own page names the source in its heading.
  {
    key: 'flickr',
    title: $t('frameleaf_flickr_page_title'),
    subtitle: $t('frameleaf_flickr_page_description'),
    icon: mdiImageMultipleOutline,
  },
  {
    key: 'chat-export',
    title: $t('frameleaf_chat_page_title'),
    subtitle: $t('frameleaf_chat_page_description'),
    icon: mdiMessageImageOutline,
  },
  {
    key: 'preservation',
    title: $t('frameleaf_preservation_section_title'),
    subtitle: $t('frameleaf_preservation_section_description'),
    icon: mdiArchiveLockOutline,
  },
  // FL-362: every account chooses what Cloud Backup keeps of its own library.
  {
    key: 'cloud-backup-choice',
    title: $t('frameleaf_backup_keeps_title'),
    subtitle: $t('frameleaf_backup_keeps_subtitle'),
    icon: mdiCloudOutline,
  },
  // FL-2467: Library care → Same Photo?, for every account's own missing photos and found files.
  {
    key: 'same-photo',
    title: $t('frameleaf_same_photo_title'),
    subtitle: $t('frameleaf_cc_section_same_photo_description'),
    icon: mdiImageSearchOutline,
  },
  // Library care → Things to fix, for every account (FL-2053): a member sees their own findings; the
  // suggestion switches on it are server settings, shown to administrators only.
  {
    key: 'repair',
    title: $t('frameleaf_cc_section_repair'),
    subtitle: $t('frameleaf_cc_section_repair_description'),
    icon: mdiTools,
  },
  // FL-1338: Library care → Damaged and missing files, for every account: a member sees their own files, an
  // administrator also the household's, without their pictures.
  {
    key: 'files',
    title: $t('frameleaf_cc_section_files'),
    subtitle: $t('frameleaf_cc_section_files_description'),
    icon: mdiFileAlertOutline,
  },
  // FL-862: Library care → Couldn't process, for every account: a member sees their own files, an
  // administrator also the household's, without their pictures.
  {
    key: 'couldnt-process',
    title: $t('frameleaf_cc_section_couldnt_process'),
    subtitle: $t('frameleaf_cc_section_couldnt_process_description'),
    icon: mdiFileClockOutline,
  },
  // FL-943: Library care → Dates that look wrong (the Date & Time Doctor), for every account's own photos.
  {
    key: 'dates',
    title: $t('frameleaf_date_doctor_title'),
    subtitle: $t('frameleaf_cc_section_date_doctor_description'),
    icon: mdiCalendarClock,
  },
  // FL-958: Library care → Sideways photos, for every account's own photos.
  {
    key: 'rotation',
    title: $t('frameleaf_rotation_title'),
    subtitle: $t('frameleaf_page_rotation_description'),
    icon: mdiScreenRotation,
  },
  // FL-1470: Library care → Tidy up and its review, for every account's own photos.
  {
    key: 'tidy-up',
    title: $t('frameleaf_tidy_title'),
    subtitle: $t('frameleaf_cc_section_tidy_up_description'),
    icon: mdiBroom,
  },
  {
    key: 'tidy-up-review',
    title: $t('frameleaf_tidy_review_title'),
    subtitle: $t('frameleaf_cc_section_tidy_up_review_description'),
    icon: mdiBroom,
  },
  // FL-940: Library care → Nothing lost, every account's own originals and where each one is now.
  {
    key: 'nothing-lost',
    title: $t('frameleaf_ledger_title'),
    subtitle: $t('frameleaf_cc_section_nothing_lost_description'),
    icon: mdiClipboardCheckOutline,
  },
  // Library care → Identify photo locations, for every account (its own library).
  {
    key: 'location-scan',
    title: $t('frameleaf_location_scan_title'),
    subtitle: $t('frameleaf_cc_section_location_scan_description'),
    icon: mdiMapMarkerOutline,
  },
  {
    key: 'contents',
    title: $t('frameleaf_cc_section_contents'),
    subtitle: $t('frameleaf_cc_section_contents_description'),
    icon: mdiDeleteOutline,
  },
];
