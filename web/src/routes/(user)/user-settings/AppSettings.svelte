<script lang="ts">
  import { AssetOrder } from '@frameleaf/sdk';
  import { ThemePreference, themeManager } from '@frameleaf/ui';
  import { onMount } from 'svelte';
  import { locale as activeI18nLocale, t } from 'svelte-i18n';
  import { invalidateAll } from '$app/navigation';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import OwnPreferencesForm from '$lib/components/frameleaf/settings/OwnPreferencesForm.svelte';
  import TileBadgesSettings from '$lib/components/frameleaf/settings/TileBadgesSettings.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Select from '$lib/components/frameleaf/settings/kit/Select.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import { fallbackLocale, locales } from '$lib/constants';
  import { formatDateTime, type DisplayFormat } from '$lib/frameleaf/date-format';
  import {
    DEFAULT_LIBRARY_LAYOUT,
    LIBRARY_LAYOUTS,
    libraryPreferenceKey,
    type LibraryLayout,
  } from '$lib/frameleaf/library-session';
  import { libraryView } from '$lib/frameleaf/library-view.svelte';
  import { saveNotificationLanguage } from '$lib/frameleaf/notification-language';
  import { createOwnPreferencesDraft } from '$lib/frameleaf/own-preferences-draft';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import {
    alwaysLoadOriginalFile,
    alwaysLoadOriginalVideo,
    autoPlayVideo,
    lang,
    libraryStartLayout,
    locale,
    loopVideo,
    playVideoThumbnailOnHover,
    showDeleteModal,
  } from '$lib/stores/preferences.store';
  import { reduceMotion } from '$lib/stores/reduce-motion.store';
  import { systemFont } from '$lib/stores/system-font.store';
  import { createDateFormatter, findLocale } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import { convertBCP47, languageChoices, languageCodeFor, setLanguage } from '$lib/utils/i18n';

  const REUPLOAD_DURATION_MS = 24 * 60 * 60 * 1000;

  let clockNow = $state(new Date());
  let updatingLanguage = $state(false);

  onMount(() => {
    const tickHandle = setInterval(() => {
      clockNow = new Date();
    }, 1000);
    return () => clearInterval(tickHandle);
  });

  const normalizedLang = $derived(languageCodeFor($lang));
  const languageOptionList = $derived(
    languageChoices(normalizedLang).map((item) => ({
      label: item.name,
      value: convertBCP47(item.code),
    })),
  );
  let selectedLanguage = $derived(
    languageOptionList.some((opt) => opt.value === normalizedLang) ? (normalizedLang ?? 'en') : 'en',
  );

  async function handleLanguageChange(nextCode: string) {
    if (updatingLanguage) {
      return;
    }
    const prior = selectedLanguage;
    selectedLanguage = nextCode;
    updatingLanguage = true;
    try {
      await saveNotificationLanguage(nextCode);
      $lang = nextCode;
      await setLanguage(nextCode);
      await invalidateAll();
    } catch (error) {
      selectedLanguage = normalizedLang ?? prior;
      handleError(error, $t('errors.unable_to_save_settings'));
    } finally {
      updatingLanguage = false;
    }
  }

  const regionOptionList = $derived.by(() => {
    const displayNames = new Intl.DisplayNames([convertBCP47(languageCodeFor($lang) ?? 'en')], {
      type: 'language',
    });
    return locales
      .filter(({ code }) => Intl.NumberFormat.supportedLocalesOf(code).length > 0)
      .map(({ name, code }) => ({ label: displayNames.of(code) ?? name, value: code }));
  });

  const activeRegionCode = $derived(findLocale($locale).code);
  const formattedPreview = $derived(createDateFormatter(activeRegionCode).formatDateTime(clockNow));
  const selectedRegion = $derived(findLocale(activeRegionCode).code || fallbackLocale.code);

  const accountPrefs = createOwnPreferencesDraft([
    'albums.defaultAssetOrder',
    'develop.importXmpEdits',
    'search.includeArchived',
    'search.classic',
    'search.cloudConsent',
    'boards.showInPhotos',
    'trash.reuploadUntil',
    'display.dateFormat',
    'display.hourCycle',
  ]);

  const reuploadExpiryMs = $derived(Date.parse(accountPrefs.draft['trash.reuploadUntil']));
  const reuploadActive = $derived(reuploadExpiryMs > clockNow.getTime());

  const rememberedLayout = $derived.by((): LibraryLayout => {
    try {
      const parsed = JSON.parse(localStorage.getItem(libraryPreferenceKey(authManager.user.id)) ?? 'null');
      return LIBRARY_LAYOUTS.includes(parsed?.layout) ? parsed.layout : DEFAULT_LIBRARY_LAYOUT;
    } catch {
      return DEFAULT_LIBRARY_LAYOUT;
    }
  });
</script>

<OwnPreferencesForm store={accountPrefs}>
  <KitPage>
    <Section
      title={$t('frameleaf_prefs_look_appearance')}
      description={$t('frameleaf_prefs_look_appearance_description')}
    >
      <Row
        label={$t('frameleaf_prefs_look_theme')}
        help={themeManager.preference === ThemePreference.System
          ? $t('frameleaf_prefs_look_theme_help_device')
          : $t('frameleaf_prefs_look_theme_help_chosen')}
      >
        <SegmentedControl
          label={$t('frameleaf_prefs_look_theme')}
          options={[
            { value: ThemePreference.System, label: $t('frameleaf_prefs_look_theme_device') },
            { value: ThemePreference.Light, label: $t('frameleaf_prefs_look_theme_light') },
            { value: ThemePreference.Dark, label: $t('frameleaf_prefs_look_theme_dark') },
          ]}
          value={themeManager.preference}
          onChange={(val) => themeManager.setPreference(val as ThemePreference)}
        />
      </Row>

      <Row
        label={$t('frameleaf_prefs_look_language')}
        help={$t('frameleaf_prefs_look_language_help')}
        link={{
          text: $t('frameleaf_prefs_look_language_help_translate'),
          href: `https://frameleaf.app/help/translate?lang=${encodeURIComponent(selectedLanguage)}`,
          external: true,
        }}
      >
        <Select
          label={$t('frameleaf_prefs_look_language')}
          value={selectedLanguage}
          options={languageOptionList}
          disabled={updatingLanguage}
          onChange={handleLanguageChange}
        />
      </Row>

      <Row
        label={$t('frameleaf_prefs_look_dates')}
        help={$t('frameleaf_prefs_look_dates_help', { values: { sample: formattedPreview } })}
      >
        <SegmentedControl
          label={$t('frameleaf_prefs_look_dates')}
          options={[
            { value: 'device', label: $t('frameleaf_prefs_look_dates_device') },
            { value: 'region', label: $t('frameleaf_prefs_look_dates_region') },
          ]}
          value={$locale === 'default' ? 'device' : 'region'}
          onChange={(val) => ($locale = val === 'device' ? 'default' : fallbackLocale.code)}
        />
        {#if $locale !== 'default'}
          <Select
            label={$t('frameleaf_prefs_look_region')}
            value={selectedRegion}
            options={regionOptionList}
            onChange={(val) => ($locale = val)}
          />
        {/if}
      </Row>

      <Row label={$t('frameleaf_prefs_look_date_format')} help={$t('frameleaf_prefs_look_date_format_help')}>
        <Select
          label={$t('frameleaf_prefs_look_date_format')}
          value={accountPrefs.draft['display.dateFormat']}
          options={[
            { value: 'auto', label: $t('frameleaf_prefs_look_format_auto') },
            { value: 'iso', label: '2026-11-01' },
            { value: 'dmy', label: '01/11/2026' },
            { value: 'mdy', label: '11/01/2026' },
          ]}
          onChange={(val) => accountPrefs.set('display.dateFormat', val as DisplayFormat['dateFormat'])}
        />
      </Row>

      <Row label={$t('frameleaf_prefs_look_time_format')} help={$t('frameleaf_prefs_look_time_format_help')}>
        <Select
          label={$t('frameleaf_prefs_look_time_format')}
          value={accountPrefs.draft['display.hourCycle']}
          options={[
            { value: 'auto', label: $t('frameleaf_prefs_look_format_auto') },
            { value: 'h12', label: $t('frameleaf_prefs_look_time_format_h12') },
            { value: 'h23', label: $t('frameleaf_prefs_look_time_format_h23') },
          ]}
          onChange={(val) => accountPrefs.set('display.hourCycle', val as DisplayFormat['hourCycle'])}
        />
      </Row>

      <Row label={$t('frameleaf_prefs_look_system_font')} help={$t('frameleaf_prefs_look_system_font_help')}>
        {#snippet details()}
          <span class="font-samples" aria-hidden="true">
            <span class="font-sample is-frameleaf" class:is-on={!$systemFont}>
              <small>{$t('frameleaf_prefs_look_system_font_frameleaf')}</small>
              {$t('frameleaf_prefs_look_system_font_sample')}
            </span>
            <span class="font-sample is-system" class:is-on={$systemFont}>
              <small>{$t('frameleaf_prefs_look_system_font_system')}</small>
              {$t('frameleaf_prefs_look_system_font_sample')}
            </span>
          </span>
        {/snippet}
        <Switch
          label={$t('frameleaf_prefs_look_system_font')}
          checked={$systemFont}
          onChange={(val) => ($systemFont = val)}
        />
      </Row>

      <Row label={$t('frameleaf_prefs_look_motion')} help={$t('frameleaf_prefs_look_motion_help')}>
        <Switch
          label={$t('frameleaf_prefs_look_motion')}
          checked={$reduceMotion}
          onChange={(val) => ($reduceMotion = val)}
        />
      </Row>
    </Section>

    <Section title={$t('frameleaf_prefs_look_browsing')}>
      <Row label={$t('frameleaf_prefs_look_start')} help={$t('frameleaf_prefs_look_start_help')}>
        <SegmentedControl
          label={$t('frameleaf_prefs_look_start')}
          options={[
            { value: 'timeline', label: $t('frameleaf_library_layout_timeline') },
            { value: 'browse', label: $t('frameleaf_library_layout_browse') },
            { value: 'work', label: $t('frameleaf_library_layout_work') },
          ]}
          value={$libraryStartLayout ?? rememberedLayout}
          onChange={(val) => ($libraryStartLayout = val as LibraryLayout)}
        />
      </Row>

      <Row label={$t('frameleaf_prefs_look_albums')} help={$t('frameleaf_prefs_look_albums_help')}>
        <SegmentedControl
          label={$t('frameleaf_prefs_look_albums')}
          options={[
            { value: AssetOrder.Desc, label: $t('newest_first') },
            { value: AssetOrder.Asc, label: $t('oldest_first') },
          ]}
          value={accountPrefs.draft['albums.defaultAssetOrder']}
          onChange={(val) => accountPrefs.set('albums.defaultAssetOrder', val as AssetOrder)}
        />
      </Row>

      <Row label={$t('frameleaf_prefs_look_quick_filters')} help={$t('frameleaf_prefs_look_quick_filters_help')}>
        <Switch
          label={$t('frameleaf_prefs_look_quick_filters')}
          checked={libraryView.value.quickFilters}
          onChange={(quickFilters) => libraryView.set({ quickFilters })}
        />
      </Row>

      <Row label={$t('frameleaf_prefs_look_file_names')} help={$t('frameleaf_prefs_look_file_names_help')}>
        <Switch
          label={$t('frameleaf_prefs_look_file_names')}
          checked={libraryView.value.workNames}
          onChange={(workNames) => libraryView.set({ workNames })}
        />
      </Row>

      <Row label={$t('frameleaf_prefs_look_archived')} help={$t('frameleaf_prefs_look_archived_help')}>
        <Switch
          label={$t('frameleaf_prefs_look_archived')}
          checked={accountPrefs.draft['search.includeArchived']}
          onChange={(val) => accountPrefs.set('search.includeArchived', val)}
        />
      </Row>

      {#if featureFlagsManager.value.assistant}
        <Row
          label={$t('frameleaf_prefs_look_classic_search')}
          help={$t('frameleaf_prefs_look_classic_search_help', { values: { name: $t('frameleaf_assistant_name') } })}
        >
          <Switch
            label={$t('frameleaf_prefs_look_classic_search')}
            checked={accountPrefs.draft['search.classic']}
            onChange={(val) => accountPrefs.set('search.classic', val)}
          />
        </Row>
        <Row label={$t('frameleaf_prefs_look_assistant_cloud')} help={$t('frameleaf_prefs_look_assistant_cloud_help')}>
          <Switch
            label={$t('frameleaf_prefs_look_assistant_cloud')}
            checked={accountPrefs.draft['search.cloudConsent']}
            onChange={(val) => accountPrefs.set('search.cloudConsent', val)}
          />
        </Row>
      {/if}
    </Section>

    <Section title={$t('frameleaf_pro_title')}>
      <Row
        label={$t('frameleaf_prefs_look_boards_in_photos')}
        help={$t(
          accountPrefs.draft['boards.showInPhotos']
            ? 'frameleaf_prefs_look_boards_in_photos_on_help'
            : 'frameleaf_prefs_look_boards_in_photos_help',
        )}
      >
        <Switch
          label={$t('frameleaf_prefs_look_boards_in_photos')}
          checked={accountPrefs.draft['boards.showInPhotos']}
          held={accountPrefs.saving}
          onChange={(val) => accountPrefs.set('boards.showInPhotos', val)}
        />
      </Row>
    </Section>

    <TileBadgesSettings />

    <Section title={$t('frameleaf_prefs_look_media')}>
      <Row label={$t('frameleaf_prefs_look_full_quality')} help={$t('frameleaf_prefs_look_full_quality_help')}>
        <Switch
          label={$t('frameleaf_prefs_look_full_quality')}
          checked={$alwaysLoadOriginalFile}
          onChange={(val) => ($alwaysLoadOriginalFile = val)}
        />
      </Row>
      <Row label={$t('frameleaf_prefs_look_hover')} help={$t('frameleaf_prefs_look_hover_help')}>
        <Switch
          label={$t('frameleaf_prefs_look_hover')}
          checked={$playVideoThumbnailOnHover}
          onChange={(val) => ($playVideoThumbnailOnHover = val)}
        />
      </Row>
      <Row label={$t('frameleaf_prefs_look_auto_play')} help={$t('frameleaf_prefs_look_auto_play_help')}>
        <Switch
          label={$t('frameleaf_prefs_look_auto_play')}
          checked={$autoPlayVideo}
          onChange={(val) => ($autoPlayVideo = val)}
        />
      </Row>
      <Row label={$t('frameleaf_prefs_look_loop')} help={$t('frameleaf_prefs_look_loop_help')}>
        <Switch label={$t('frameleaf_prefs_look_loop')} checked={$loopVideo} onChange={(val) => ($loopVideo = val)} />
      </Row>
      <Row label={$t('frameleaf_prefs_look_original_video')} help={$t('frameleaf_prefs_look_original_video_help')}>
        <Switch
          label={$t('frameleaf_prefs_look_original_video')}
          checked={$alwaysLoadOriginalVideo}
          onChange={(val) => ($alwaysLoadOriginalVideo = val)}
        />
      </Row>
    </Section>

    <Section title={$t('frameleaf_prefs_look_safety')}>
      <Row label={$t('frameleaf_develop_import_setting')} help={$t('frameleaf_develop_import_description')}>
        <Switch
          label={$t('frameleaf_develop_import_setting')}
          checked={accountPrefs.draft['develop.importXmpEdits']}
          onChange={(val) => accountPrefs.set('develop.importXmpEdits', val)}
        />
      </Row>

      <Row label={$t('frameleaf_prefs_look_ask_delete')} help={$t('frameleaf_prefs_look_ask_delete_help')}>
        <Switch
          label={$t('frameleaf_prefs_look_ask_delete')}
          checked={$showDeleteModal}
          onChange={(val) => ($showDeleteModal = val)}
        />
      </Row>

      <Row
        label={$t('frameleaf_prefs_look_reupload')}
        help={reuploadActive
          ? $t('frameleaf_prefs_look_reupload_help_on', {
              values: {
                until: formatDateTime(
                  new Date(reuploadExpiryMs),
                  { weekday: 'short', hour: 'numeric', minute: '2-digit' },
                  $activeI18nLocale ?? 'default',
                ),
              },
            })
          : $t('frameleaf_prefs_look_reupload_help')}
      >
        <Switch
          label={$t('frameleaf_prefs_look_reupload')}
          checked={reuploadActive}
          onChange={(enabled) =>
            accountPrefs.set(
              'trash.reuploadUntil',
              enabled ? new Date(Date.now() + REUPLOAD_DURATION_MS).toISOString() : '',
            )}
        />
      </Row>
    </Section>
  </KitPage>
</OwnPreferencesForm>

<style>
  .font-samples {
    display: grid;
    gap: var(--fl-space-2);
    margin-top: var(--fl-space-3);
  }

  .font-sample {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--fl-space-1) var(--fl-space-3);
    padding: var(--fl-space-2) var(--fl-space-3);
    color: var(--fl-text);
    font-size: var(--fl-font-size);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }

  .font-sample.is-on {
    border-color: var(--fl-accent);
  }

  .font-sample small {
    min-width: 72px;
    color: var(--fl-muted);
    font-family: var(--fl-family-ui);
    font-size: var(--fl-font-small);
  }

  .font-sample.is-frameleaf {
    font-family: 'Inter', sans-serif;
  }

  .font-sample.is-system {
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, system-ui, sans-serif;
  }
</style>
