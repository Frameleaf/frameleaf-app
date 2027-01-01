<script lang="ts" module>
  const importAuth = () => import('../../admin/system-settings/AuthSettings.svelte');
  const importPhones = () => import('$lib/components/frameleaf/settings/PhonesList.svelte');
  const importImage = () => import('../../admin/system-settings/ImageSettings.svelte');
  const importFileChecks = () => import('$lib/components/frameleaf/settings/care/FileChecks.svelte');
  const importFoundFiles = () => import('$lib/components/frameleaf/settings/care/FoundFiles.svelte');
  const importLibrary = () => import('../../admin/system-settings/LibrarySettings.svelte');
  const importLogging = () => import('../../admin/system-settings/LoggingSettings.svelte');
  const importLogViewer = () => import('$lib/components/frameleaf/settings/server-settings/LogViewer.svelte');
  const importVisualSearch = () => import('$lib/components/frameleaf/settings/intelligence/VisualSearch.svelte');
  const importFaces = () => import('$lib/components/frameleaf/settings/intelligence/Faces.svelte');
  const importTextInPhotos = () => import('$lib/components/frameleaf/settings/intelligence/TextInPhotos.svelte');
  const importLockedDetection = () => import('$lib/components/frameleaf/settings/intelligence/LockedDetection.svelte');
  const importDescriptions = () => import('$lib/components/frameleaf/settings/intelligence/Descriptions.svelte');
  const importDuplicates = () => import('$lib/components/frameleaf/settings/care/Duplicates.svelte');
  const importUnusedFiles = () => import('$lib/components/frameleaf/settings/care/UnusedFiles.svelte');
  const importMaps = () => import('../../admin/system-settings/MapSettings.svelte');
  const importMoveOrExport = () => import('$lib/components/frameleaf/settings/storage/MoveOrExport.svelte');
  const importOvernight = () => import('$lib/components/frameleaf/settings/overnight/OvernightSchedule.svelte');
  const importNotifications = () => import('../../admin/system-settings/NotificationSettings.svelte');
  const importServer = () => import('../../admin/system-settings/ServerSettings.svelte');
  const importSmartAlbums = () => import('$lib/components/frameleaf/settings/intelligence/SmartAlbums.svelte');
  const importFolderLayout = () => import('$lib/components/frameleaf/settings/storage/FolderLayout.svelte');
  const importTheme = () => import('../../admin/system-settings/ThemeSettings.svelte');
  const importDeletedItems = () => import('$lib/components/frameleaf/settings/storage/DeletedItems.svelte');
  const importAfterUpdate = () => import('$lib/components/frameleaf/settings/server-settings/AfterUpdate.svelte');
  const importVersionCheck = () => import('../../admin/system-settings/NewVersionCheckSettings.svelte');
  const importFFmpeg = () => import('../../admin/system-settings/FFmpegSettings.svelte');
  const importEditedMasters = () => import('$lib/components/frameleaf/settings/editing/EditedMasters.svelte');
  const importAiRestoration = () => import('$lib/components/frameleaf/settings/editing/AiRestoration.svelte');
  const importStudioStatus = () => import('$lib/components/frameleaf/settings/editing/StudioStatus.svelte');
  const importConfigTransfer = () => import('$lib/components/frameleaf/settings/ConfigurationTransferSection.svelte');
</script>

<script lang="ts">
  import { look } from '$lib/frameleaf/look.svelte';
  import { CommandPaletteDefaultProvider } from '@frameleaf/ui';
  import {
    mdiAccountMultipleOutline,
    mdiAutoFix,
    mdiBackupRestore,
    mdiBellAlertOutline,
    mdiBellOutline,
    mdiBookshelf,
    mdiCellphoneArrowDown,
    mdiCertificateOutline,
    mdiClockOutline,
    mdiCloudSyncOutline,
    mdiCloudUploadOutline,
    mdiContentCopy,
    mdiCreditCardOutline,
    mdiDatabaseOutline,
    mdiDesktopTowerMonitor,
    mdiEarth,
    mdiExpansionCard,
    mdiFaceRecognition,
    mdiFileCheckOutline,
    mdiFileDocumentOutline,
    mdiFolderOutline,
    mdiImageEditOutline,
    mdiImageMultipleOutline,
    mdiImageOutline,
    mdiImageSearchOutline,
    mdiLinkVariant,
    mdiLockOutline,
    mdiMapMarkerOutline,
    mdiMovieEditOutline,
    mdiPaletteOutline,
    mdiRobotOutline,
    mdiServerOutline,
    mdiShieldAccountOutline,
    mdiSwapVertical,
    mdiTextBoxSearchOutline,
    mdiTextRecognition,
    mdiTrashCanOutline,
    mdiTrayFull,
    mdiTruckOutline,
    mdiUpdate,
    mdiVideoOutline,
    mdiWrench,
  } from '@mdi/js';
  import { onMount, type Snippet } from 'svelte';
  import { t } from '$lib/frameleaf/american';
  import { type Translations } from 'svelte-i18n';
  import LibrariesArea from '$lib/components/frameleaf/LibrariesArea.svelte';
  import SettingsHost from '$lib/components/frameleaf/settings/SettingsHost.svelte';
  import type { SettingsHostSection } from '$lib/frameleaf/settings-areas';
  import type { SystemConfigDraftStore } from '$lib/frameleaf/system-config-draft.svelte';
  import { unusedFilesAccess } from '$lib/frameleaf/unused-files.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { getSystemConfigActions } from '$lib/services/system-config.service';

  interface SystemSettingsProps {
    settingsDraft: SystemConfigDraftStore;
    personal: SettingsHostSection[];
    sectionBody: Snippet<[SettingsHostSection]>;
  }

  const HOSTED_SECTION_ENTRIES = [
    ['enrichment-care', 'frameleaf_cc_section_enrichment', mdiAutoFix],
    ['signals', 'frameleaf_cc_section_signals', mdiBellAlertOutline],
    ['computers', 'frameleaf_computers_page_computers', mdiDesktopTowerMonitor],
    ['queues', 'frameleaf_computers_page_queues', mdiTrayFull],
    ['hardware', 'frameleaf_computers_page_hardware', mdiExpansionCard],
    ['cloud-processing', 'frameleaf_cc_section_cloud_processing', mdiCloudSyncOutline],
    ['cloud-account', 'frameleaf_cc_section_cloud_account', mdiLinkVariant],
    ['cloud-plan', 'frameleaf_cc_section_cloud_plan', mdiCreditCardOutline],
    ['cloud-license', 'frameleaf_cc_section_cloud_license', mdiCertificateOutline],
    ['cloud-remote', 'frameleaf_cc_section_cloud_remote', mdiEarth],
    ['cloud-backup', 'frameleaf_cc_section_cloud_backup', mdiCloudUploadOutline],
    ['frameleaf-signin', 'frameleaf_cc_section_frameleaf_signin', mdiShieldAccountOutline],
    ['mode', 'frameleaf_cc_section_mode', mdiWrench],
    ['backups', 'frameleaf_cc_section_backups', mdiDatabaseOutline],
    ['integrity', 'frameleaf_cc_section_integrity', mdiFileCheckOutline],
    ['accounts', 'frameleaf_cc_section_accounts', mdiAccountMultipleOutline],
  ] as const;

  const { settingsDraft, personal, sectionBody }: SystemSettingsProps = $props();

  onMount(() => {
    void unusedFilesAccess.loadForCurrentUser();
  });

  const adminSections = $derived<SettingsHostSection[]>([
    {
      admin: true,
      load: importAuth,
      title: $t('frameleaf_cc_section_signin'),
      subtitle: $t('frameleaf_cc_section_signin_description'),
      key: 'authentication',
      icon: mdiLockOutline,
    },
    {
      admin: true,
      title: $t('frameleaf_cc_section_database_backup'),
      subtitle: $t('frameleaf_cc_section_database_backup_description'),
      key: 'backup',
      icon: mdiBackupRestore,
    },
    {
      admin: true,
      load: importPhones,
      title: $t('frameleaf_cc_section_phones'),
      subtitle: $t('frameleaf_cc_section_phones_description'),
      key: 'devices-backup',
      icon: mdiCellphoneArrowDown,
    },
    {
      admin: true,
      load: importImage,
      title: $t('frameleaf_cc_section_previews'),
      subtitle: $t('frameleaf_cc_section_previews_description'),
      key: 'image',
      icon: mdiImageOutline,
    },
    {
      admin: true,
      load: importFileChecks,
      title: $t('frameleaf_cc_section_health'),
      subtitle: $t('frameleaf_cc_section_health_description'),
      key: 'integrity-checks',
      icon: mdiFileCheckOutline,
    },
    {
      admin: true,
      load: importFoundFiles,
      title: $t('frameleaf_cc_section_found_files'),
      subtitle: $t('frameleaf_cc_section_found_files_description'),
      key: 'found-files',
      icon: mdiImageSearchOutline,
    },
    {
      admin: true,
      load: importLibrary,
      title: $t('frameleaf_checks_label'),
      subtitle: $t('frameleaf_checks_description'),
      key: 'external-library',
      icon: mdiBookshelf,
    },
    {
      admin: true,
      load: importLogging,
      title: $t('frameleaf_cc_section_diagnostics'),
      subtitle: $t('frameleaf_cc_section_diagnostics_description'),
      key: 'logging',
      icon: mdiFileDocumentOutline,
    },
    {
      admin: true,
      load: importLogViewer,
      title: $t('frameleaf_cc_section_logs'),
      subtitle: $t('frameleaf_cc_section_logs_description'),
      key: 'logs',
      icon: mdiTextBoxSearchOutline,
    },
    {
      admin: true,
      load: importVisualSearch,
      title: $t('frameleaf_cc_section_visual_search'),
      subtitle: $t('frameleaf_cc_section_visual_search_description'),
      key: 'smart-search',
      icon: mdiImageSearchOutline,
    },
    {
      admin: true,
      load: importFaces,
      title: $t('frameleaf_cc_section_faces'),
      subtitle: $t('frameleaf_cc_section_faces_description'),
      key: 'faces',
      icon: mdiFaceRecognition,
    },
    {
      admin: true,
      load: importTextInPhotos,
      title: $t('frameleaf_cc_section_documents'),
      subtitle: $t('frameleaf_cc_section_documents_description'),
      key: 'documents',
      icon: mdiTextRecognition,
    },
    {
      admin: true,
      load: importLockedDetection,
      title: $t('frameleaf_cc_section_locked_detection'),
      subtitle: $t('frameleaf_cc_section_locked_detection_description'),
      key: 'sensitive-detection',
      icon: mdiLockOutline,
    },
    {
      admin: true,
      load: importDescriptions,
      title: $t('frameleaf_cc_section_descriptions'),
      subtitle: $t('frameleaf_cc_section_descriptions_description'),
      key: 'descriptions',
      icon: mdiRobotOutline,
    },
    {
      admin: true,
      load: importDuplicates,
      title: $t('frameleaf_cc_section_duplicates'),
      subtitle: $t('frameleaf_cc_section_duplicates_description'),
      key: 'duplicates',
      icon: mdiContentCopy,
    },
    ...(unusedFilesAccess.isOwner
      ? [
          {
            admin: true,
            load: importUnusedFiles,
            title: $t('frameleaf_cc_section_unused_files'),
            subtitle: $t('frameleaf_cc_section_unused_files_description'),
            key: 'unused-files',
            icon: mdiTrashCanOutline,
          },
        ]
      : []),
    {
      admin: true,
      load: importMaps,
      title: $t('frameleaf_cc_section_maps'),
      subtitle: $t('frameleaf_cc_section_maps_description'),
      key: 'location',
      icon: mdiMapMarkerOutline,
    },
    {
      admin: true,
      load: importMoveOrExport,
      title: $t('admin.frameleaf_migration_settings_title'),
      subtitle: $t('admin.frameleaf_migration_settings_subtitle'),
      key: 'migration',
      icon: mdiTruckOutline,
    },
    {
      admin: true,
      load: importOvernight,
      title: $t('frameleaf_computers_page_overnight'),
      subtitle: $t('frameleaf_computers_page_overnight_description'),
      key: 'nightly-tasks',
      icon: mdiClockOutline,
    },
    {
      admin: true,
      load: importNotifications,
      title: $t('frameleaf_cc_section_email'),
      subtitle: $t('frameleaf_cc_section_email_description'),
      key: 'notifications',
      icon: mdiBellOutline,
    },
    {
      admin: true,
      load: importServer,
      title: $t('frameleaf_cc_section_identity'),
      subtitle: $t('frameleaf_cc_section_identity_description'),
      key: 'server',
      icon: mdiServerOutline,
    },
    {
      admin: true,
      load: importSmartAlbums,
      title: $t('frameleaf_cc_section_smart_albums'),
      subtitle: $t('frameleaf_cc_section_smart_albums_description'),
      key: 'smart-albums',
      icon: mdiImageMultipleOutline,
    },
    {
      admin: true,
      load: importFolderLayout,
      title: $t('frameleaf_cc_section_organization'),
      subtitle: $t('frameleaf_cc_section_organization_description'),
      key: 'storage-template',
      icon: mdiFolderOutline,
    },
    {
      admin: true,
      load: importTheme,
      title: $t('frameleaf_cc_section_branding'),
      subtitle: $t('frameleaf_cc_section_branding_description'),
      key: 'theme',
      icon: mdiPaletteOutline,
    },
    {
      admin: true,
      load: importDeletedItems,
      title: $t('frameleaf_cc_section_retention'),
      subtitle: $t('frameleaf_cc_section_retention_description'),
      key: 'trash',
      icon: mdiTrashCanOutline,
    },
    {
      admin: true,
      load: importVersionCheck,
      title: $t('frameleaf_cc_section_versions'),
      subtitle: $t('frameleaf_cc_section_versions_description'),
      key: 'version-check',
      icon: mdiUpdate,
    },
    {
      admin: true,
      load: importAfterUpdate,
      title: $t('frameleaf_after_update_title'),
      subtitle: $t('frameleaf_after_update_description'),
      key: 'after-update',
      icon: mdiUpdate,
    },
    {
      admin: true,
      load: importFFmpeg,
      title: $t('frameleaf_cc_section_playback'),
      subtitle: $t('frameleaf_cc_section_playback_description'),
      key: 'video-transcoding',
      icon: mdiVideoOutline,
    },
    {
      admin: true,
      load: importEditedMasters,
      title: $t('frameleaf_cc_section_masters'),
      subtitle: $t('frameleaf_cc_section_masters_description'),
      key: 'masters',
      icon: mdiImageEditOutline,
    },
    {
      admin: true,
      load: importAiRestoration,
      title: $t('frameleaf_cc_section_restoration'),
      subtitle: $t('frameleaf_cc_section_restoration_description'),
      key: 'restoration',
      icon: mdiAutoFix,
    },
    {
      admin: true,
      load: importStudioStatus,
      title: $t('frameleaf_cc_section_studio'),
      subtitle: $t('frameleaf_cc_section_studio_description'),
      key: 'studio',
      icon: mdiMovieEditOutline,
    },
    {
      admin: true,
      load: importConfigTransfer,
      title: $t('frameleaf_cc_config_transfer_title'),
      subtitle: $t('frameleaf_cc_config_transfer_description'),
      key: 'configuration',
      icon: mdiSwapVertical,
    },
    ...HOSTED_SECTION_ENTRIES.map(([key, name, icon]) => {
      // 2.0 has one page for the computers and their work (FL-2542)
      const titleKey = look.isV2 && (key === 'computers' || key === 'queues') ? 'frameleaf_server2_title' : name;
      return { admin: true, key, title: $t(titleKey), subtitle: $t(`${titleKey}_description` as Translations), icon };
    }),
  ]);

  const combinedSections = $derived([...adminSections, ...personal]);

  const paletteActions = $derived(
    getSystemConfigActions($t, featureFlagsManager.value, settingsDraft.baseline, {
      onImport: (text) => settingsDraft.importFile(text),
    }),
  );
</script>

<CommandPaletteDefaultProvider
  name={$t('admin.system_settings')}
  actions={[paletteActions.CopyToClipboard, paletteActions.Upload, paletteActions.Download]}
/>

<SettingsHost sections={combinedSections} {sectionBody} disabled={featureFlagsManager.value.configFile}>
  {#snippet areaPanel(area)}
    {#if area === 'libraries'}
      <LibrariesArea />
    {/if}
  {/snippet}
</SettingsHost>
