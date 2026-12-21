<script lang="ts">
  import { t, type Translations } from 'svelte-i18n';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import OwnPreferencesForm from '$lib/components/frameleaf/settings/OwnPreferencesForm.svelte';
  import Amount from '$lib/components/frameleaf/settings/kit/Amount.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import {
    archiveSizeToGb,
    gbToArchiveSize,
    isArchiveSizePreset,
    type AccountPreferenceKey,
  } from '$lib/frameleaf/account-preferences';
  import { DOWNLOAD_FORMATS } from '$lib/frameleaf/download-format';
  import { createOwnPreferencesDraft } from '$lib/frameleaf/own-preferences-draft';

  const PRESET_GB_VALUES = [2, 4, 10] as const;
  const RECOMMENDED_GB = 4;
  const CUSTOM_VALUE = 'custom';
  const INITIAL_CUSTOM_GB = 6;
  const SAMPLE_ALBUM_GB = 25;

  const DOWNLOAD_PREF_KEYS: AccountPreferenceKey[] = [
    'download.defaultFormat',
    'download.includeEmbeddedVideos',
    'download.includeSidecar',
    'download.archiveSize',
  ];

  const prefs = createOwnPreferencesDraft(DOWNLOAD_PREF_KEYS);
  const currentDraft = $derived(prefs.draft);

  const selectedFormat = $derived(
    DOWNLOAD_FORMATS.find((fmt) => fmt === currentDraft['download.defaultFormat']) ?? DOWNLOAD_FORMATS[0],
  );
  const formatChoices = $derived(
    DOWNLOAD_FORMATS.map((fmt) => ({
      value: fmt,
      label: $t(
        fmt === 'web' ? 'frameleaf_download_format_web_short' : (`frameleaf_download_format_${fmt}` as Translations),
      ),
    })),
  );

  const findMatchingPreset = (bytes: number | null) => PRESET_GB_VALUES.find((gb) => isArchiveSizePreset(bytes, gb));

  const archiveBytes = $derived(currentDraft['download.archiveSize']);
  let customModeSelected = $state(false);

  $effect(() => {
    if (!prefs.dirty) {
      customModeSelected = false;
    }
  });

  const matchedPreset = $derived(findMatchingPreset(archiveBytes));
  const selectedSplitOption = $derived(
    customModeSelected || matchedPreset === undefined ? CUSTOM_VALUE : String(gbToArchiveSize(matchedPreset)),
  );
  const customSizeGb = $derived(Math.max(1, Math.round(archiveSizeToGb(archiveBytes) ?? INITIAL_CUSTOM_GB)));

  const splitChoices = $derived([
    ...PRESET_GB_VALUES.map((gb) => ({
      value: String(gbToArchiveSize(gb)),
      label: $t(
        gb === RECOMMENDED_GB ? 'frameleaf_prefs_downloads_size_recommended' : 'frameleaf_prefs_downloads_size_gb',
        { values: { size: gb } },
      ),
    })),
    { value: CUSTOM_VALUE, label: $t('frameleaf_prefs_downloads_size_custom') },
  ]);

  function handleSplitChoice(value: string) {
    customModeSelected = value === CUSTOM_VALUE;
    if (value !== CUSTOM_VALUE) {
      prefs.set('download.archiveSize', Number(value));
    } else if (findMatchingPreset(archiveBytes) !== undefined) {
      prefs.set('download.archiveSize', gbToArchiveSize(INITIAL_CUSTOM_GB));
    }
  }

  const estimatedParts = $derived(
    archiveBytes
      ? Math.max(1, Math.ceil(SAMPLE_ALBUM_GB / (archiveSizeToGb(archiveBytes) || SAMPLE_ALBUM_GB)))
      : undefined,
  );
</script>

<OwnPreferencesForm store={prefs}>
  <KitPage>
    <Section title={$t('frameleaf_prefs_downloads_contains')}>
      <Row
        label={$t('frameleaf_prefs_downloads_format')}
        help={$t('frameleaf_prefs_downloads_format_help', {
          values: { note: $t(`frameleaf_download_format_${selectedFormat}_note` as Translations) },
        })}
      >
        <SegmentedControl
          label={$t('frameleaf_prefs_downloads_format')}
          options={formatChoices}
          value={selectedFormat}
          onChange={(val) => prefs.set('download.defaultFormat', val)}
        />
      </Row>

      <Row label={$t('frameleaf_prefs_downloads_motion')} help={$t('frameleaf_prefs_downloads_motion_help')}>
        <Switch
          label={$t('frameleaf_prefs_downloads_motion_label')}
          checked={currentDraft['download.includeEmbeddedVideos']}
          onChange={(val) => prefs.set('download.includeEmbeddedVideos', val)}
        />
      </Row>

      <Row label={$t('frameleaf_prefs_downloads_details')} help={$t('frameleaf_prefs_downloads_details_help')}>
        <Switch
          label={$t('frameleaf_prefs_downloads_details_label')}
          checked={currentDraft['download.includeSidecar']}
          onChange={(val) => prefs.set('download.includeSidecar', val)}
        />
      </Row>
    </Section>

    <Section title={$t('frameleaf_prefs_downloads_big')} description={$t('frameleaf_prefs_downloads_big_description')}>
      <Row
        label={$t('frameleaf_prefs_downloads_split')}
        help={estimatedParts === undefined
          ? undefined
          : $t('frameleaf_prefs_downloads_split_help', { values: { count: estimatedParts } })}
      >
        {#if selectedSplitOption === CUSTOM_VALUE}
          <Amount
            label={$t('frameleaf_prefs_downloads_size_label')}
            unit={$t('frameleaf_prefs_downloads_size_unit')}
            min={1}
            max={100}
            value={customSizeGb}
            onChange={(gb) => prefs.set('download.archiveSize', gbToArchiveSize(gb))}
          />
        {/if}
        <SegmentedControl
          label={$t('frameleaf_prefs_downloads_split')}
          options={splitChoices}
          value={selectedSplitOption}
          onChange={handleSplitChoice}
        />
      </Row>
    </Section>
  </KitPage>
</OwnPreferencesForm>
